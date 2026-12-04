import type { Lease } from '../../platform/persistence/ports.js';
import { bounded, type PaymentsService } from './service.js';

export interface RecoveryOptions { leaseMs?: number; timeoutMs?: number; pollMs?: number; retryMs?: number; batchSize?: number }
/** Durable, read-only recovery, independent of sessions, Redis, store, or browser.
 * Expired leases may be reclaimed by another replica; late readers are fenced.
 */
export class PaymentRecovery {
  private readonly options: Required<RecoveryOptions>;
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  constructor(readonly payments: PaymentsService, options: RecoveryOptions = {}) {
    this.options = { leaseMs: 30000, timeoutMs: 10000, pollMs: 1000, retryMs: 30000, batchSize: 10, ...options };
    const o = this.options;
    if (!Object.values(o).every(n => Number.isSafeInteger(n) && n > 0) || o.batchSize > 100 || o.leaseMs > 3600000 || o.timeoutMs >= o.leaseMs) throw new TypeError('Invalid payment recovery bounds');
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
    try {
      let row = await repository.prepareRecovery(context, lease);
      if (!['succeeded', 'canceled', 'failed_to_create'].includes(row.status) && provider.available) {
        const snapshot = await bounded(provider.read(repository.request(row), AbortSignal.timeout(this.options.timeoutMs)), this.options.timeoutMs);
        if (snapshot) {
          try { await repository.apply(context, row.id, row.logical_order_id, { kind: 'snapshot', snapshot }, { kind: 'read', lease }); }
          catch (error) { await repository.incident(context, row); throw error; }
        }
        row = await repository.read(context, row.logical_order_id, row.id);
      }
      await repository.finishRecovery(context, lease, ['succeeded', 'canceled', 'failed_to_create'].includes(row.status), this.options.retryMs);
    } catch {
      // A stale lease must not reschedule or settle work held by its successor.
      // A database outage leaves the processing job durable until lease expiry.
      await repository.finishRecovery(context, lease, false, this.options.retryMs).catch(() => undefined);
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
