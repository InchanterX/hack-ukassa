import type { Lease } from '../../platform/persistence/ports.js';
import { retryDelayMs } from '../../platform/persistence/jobs.js';
import { bounded, isProviderMismatch, type PaymentsService } from './service.js';

export interface RecoveryOptions { leaseMs?: number; timeoutMs?: number; pollMs?: number; retryMs?: number; maxRetryMs?: number; batchSize?: number; random?: () => number }
/** Durable, read-only recovery, independent of sessions, Redis, store, or browser.
 * Expired leases may be reclaimed by another replica; late readers are fenced.
 */
export class PaymentRecovery {
  private readonly options: Required<RecoveryOptions>;
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  constructor(readonly payments: PaymentsService, options: RecoveryOptions = {}) {
    this.options = { leaseMs: 30000, timeoutMs: 10000, pollMs: 1000, retryMs: 1000, maxRetryMs: 300000, batchSize: 10, random: Math.random, ...options };
    const o = this.options;
    if (![o.leaseMs,o.timeoutMs,o.pollMs,o.retryMs,o.maxRetryMs,o.batchSize].every(n => Number.isSafeInteger(n) && n > 0)
      || o.batchSize > 100 || o.leaseMs > 3600000 || o.timeoutMs >= o.leaseMs || o.maxRetryMs < o.retryMs) throw new TypeError('Invalid payment recovery bounds');
  }
  runOnce(): Promise<void> {
    this.active ??= this.tick().finally(() => { this.active = undefined; });
    return this.active;
  }
  private async tick(): Promise<void> {
    const { repository, context } = this.payments;
    const leases = await repository.claim(context, this.options.batchSize, this.options.leaseMs);
    await Promise.all(leases.map(lease => this.process(lease)));
  }
  private async process(lease: Lease): Promise<void> {
    const { repository, context, provider } = this.payments;
    const delay = Math.max(1, retryDelayMs((lease.payload as { attempts: number }).attempts - 1,
      this.options.retryMs, this.options.maxRetryMs, this.options.random));
    try {
      let row = await repository.prepareRecovery(context, lease);
      if (!['succeeded', 'canceled', 'failed_to_create'].includes(row.status) && provider.available) {
        const snapshot = await bounded(provider.read(repository.request(row), AbortSignal.timeout(this.options.timeoutMs)), this.options.timeoutMs);
        if (snapshot) {
          try { await repository.apply(context, row.id, row.logical_order_id, { kind: 'snapshot', snapshot }, { kind: 'read', lease }); }
          catch (error) { if (isProviderMismatch(error)) await repository.incident(context, row); throw error; }
        }
        row = await repository.read(context, row.logical_order_id, row.id);
      }
      await repository.finishRecovery(context, lease, ['succeeded', 'canceled', 'failed_to_create'].includes(row.status), delay);
    } catch {
      // A stale lease must not reschedule or settle work held by its successor.
      // A database outage leaves the processing job durable until lease expiry.
      await repository.finishRecovery(context, lease, false, delay).catch(() => undefined);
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
  async stop(): Promise<void> { this.running = false; clearTimeout(this.timer); await this.active; }
}
