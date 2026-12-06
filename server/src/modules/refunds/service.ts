import type { ServiceContext } from '../../platform/persistence/ports.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { invalidRefund, validatePage, validateRefund, type RefundProvider } from './provider.js';
import { RefundsRepository, type ScanLease } from './repository.js';

/** Read-only provider tasks may ignore cancellation; their late results must not
 * reach persistence after this deadline (or prevent graceful shutdown).
 */
async function untilAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('refund_read_interrupted'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([task, interrupted]); }
  finally { signal.removeEventListener('abort', abort); }
}

export interface RefundOptions {
  batchSize?: number; leaseMs?: number; timeoutMs?: number; pollMs?: number;
  scanIntervalMs?: number; retryMs?: number; maxRetryMs?: number;
}
/** Financial recovery uses no guest cookie, Redis, store call or buyer tool.
 * Only a verified page advances the durable cursor; replay after interruption is
 * safe through provider refund uniqueness and immutable one-event-per-refund.
 */
export class RefundsService {
  private readonly options: Required<RefundOptions>;
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private readonly controller = new AbortController();
  constructor(readonly repository: RefundsRepository, readonly context: ServiceContext, options: RefundOptions = {}) {
    this.options = { batchSize: 10, leaseMs: 30000, timeoutMs: 10000, pollMs: 1000, scanIntervalMs: 60000, retryMs: 1000, maxRetryMs: 300000, ...options };
    const o = this.options;
    if (context.kind !== 'financial-worker' || !context.storeId
      || ![o.batchSize, o.leaseMs, o.timeoutMs, o.pollMs, o.scanIntervalMs, o.retryMs, o.maxRetryMs].every(n => Number.isSafeInteger(n) && n > 0)
      || o.batchSize > 100 || o.leaseMs > 3600000 || o.timeoutMs >= o.leaseMs || o.maxRetryMs < o.retryMs) throw new TypeError('Invalid refund scan bounds');
  }
  get provider(): RefundProvider { return this.repository.provider; }
  async notification(bytes: Uint8Array, headers: Record<string, string | undefined>): Promise<void> {
    if (!this.provider.available || bytes.byteLength > 65536) throw new SecurityError(403, 'forbidden');
    const signal = AbortSignal.timeout(this.options.timeoutMs);
    const result = await untilAborted(this.provider.notification(bytes, headers, signal), signal);
    signal.throwIfAborted();
    if (!result || result.kind === 'rejected') throw new SecurityError(403, 'forbidden');
    const correlation = result.kind === 'verified' ? result.snapshot?.correlation : result.kind === 'wakeup' ? result.correlation : undefined;
    if (typeof correlation !== 'string' || correlation.length < 1 || correlation.length > 200) return invalidRefund();
    const payment = await this.repository.byCorrelation(this.context, correlation);
    if (result.kind === 'verified') await this.repository.apply(this.context, payment, result.snapshot, 'callback');
    else if (result.kind !== 'wakeup') invalidRefund();
    await this.repository.wakeup(this.context, payment);
  }
  runOnce(): Promise<void> {
    this.active ??= this.tick().finally(() => { this.active = undefined; });
    return this.active;
  }
  private async tick(): Promise<void> {
    // Real mapping remains unavailable. No fixture or direct API runtime fallback.
    if (!this.provider.available || this.controller.signal.aborted) return;
    const leases = await this.repository.claim(this.context, this.options.batchSize, this.options.leaseMs);
    await Promise.all(leases.map(lease => this.scan(lease)));
  }
  private async scan(lease: ScanLease): Promise<void> {
    try {
      const payment = await this.repository.readPayment(this.context, lease.attemptId);
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.options.timeoutMs)]);
      signal.throwIfAborted();
      const page = await untilAborted(this.provider.refunds(structuredClone(payment), lease.cursor ?? undefined, signal), signal);
      signal.throwIfAborted();
      validatePage(page, lease.cursor ?? undefined);
      // Reject malformed pages before persisting any of their entries. Check the
      // same guards again under the payment lock after all external I/O completes.
      const snapshots = page.snapshots.map(snapshot => validateRefund(snapshot, payment, this.provider.currencies, 'read'));
      for (const snapshot of snapshots) {
        signal.throwIfAborted();
        await this.repository.apply(this.context, payment, snapshot, 'read', lease);
      }
      await this.repository.finish(this.context, lease, { cursor: page.nextCursor ?? null,
        delayMs: page.complete ? this.options.scanIntervalMs : 1, failed: false });
    } catch {
      // Error text/cursors/snapshots never enter diagnostics. If PG is down, the
      // durable expired lease is reclaimed by another replica.
      const delayMs = Math.min(this.options.maxRetryMs, this.options.retryMs * 2 ** Math.min(lease.attempts - 1, 30));
      await this.repository.finish(this.context, lease, { cursor: lease.cursor, delayMs, failed: true }).catch(() => undefined);
    }
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    const poll = async () => {
      await this.runOnce().catch(() => undefined);
      if (this.running) { this.timer = setTimeout(() => { void poll(); }, this.options.pollMs); this.timer.unref(); }
    };
    void poll();
  }
  async stop(): Promise<void> {
    this.running = false; clearTimeout(this.timer); this.controller.abort();
    await this.active?.catch(() => undefined);
  }
}
