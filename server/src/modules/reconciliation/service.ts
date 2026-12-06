import type { OwnerContext } from '../../platform/persistence/ports.js';
import { retryDelayMs } from '../../platform/persistence/jobs.js';
import { bounded, isProviderMismatch, type PaymentsService } from '../payments/service.js';
import { ReconciliationRepository } from './repository.js';

export interface ReconciliationOptions { leaseMs?: number; timeoutMs?: number; retryMs?: number; maxRetryMs?: number; random?: () => number }

/** Cancellation may expedite a DUE read; it cannot bypass durable backoff or a
 * replica's lease. Periodic recovery remains the existing payment worker's job.
 * All financial results go through the payment owner's validated settlement.
 */
export class ReconciliationService {
  readonly repository: ReconciliationRepository;
  private readonly options: Required<ReconciliationOptions>;
  constructor(readonly payments: PaymentsService, options: ReconciliationOptions = {}) {
    this.repository = new ReconciliationRepository(payments.repository.pool, payments.provider.name);
    this.options = { leaseMs: 30000, timeoutMs: 10000, retryMs: 1000, maxRetryMs: 300000, random: Math.random, ...options };
    const o = this.options;
    if (![o.leaseMs, o.timeoutMs, o.retryMs, o.maxRetryMs].every(n => Number.isSafeInteger(n) && n > 0)
      || o.leaseMs > 3600000 || o.timeoutMs >= o.leaseMs || o.maxRetryMs < o.retryMs) throw new TypeError('Invalid cancellation recovery bounds');
  }

  async beforeCancel(ctx: OwnerContext, orderId: string): Promise<void> {
    const lease = await this.repository.claimForCancel(ctx, orderId, this.options.leaseMs);
    if (lease) {
      const { repository, context, provider } = this.payments;
      const delay = Math.max(1, retryDelayMs((lease.payload as { attempts: number }).attempts - 1,
        this.options.retryMs, this.options.maxRetryMs, this.options.random));
      try {
        let row = await repository.prepareRecovery(context, lease);
        if (provider.available && ['created', 'pending', 'unknown'].includes(row.status)) {
          const snapshot = await bounded(provider.read(repository.request(row), AbortSignal.timeout(this.options.timeoutMs)), this.options.timeoutMs);
          if (snapshot) {
            try { await repository.apply(context, row.id, orderId, { kind: 'snapshot', snapshot }, { kind: 'read', lease }); }
            catch (error) { if (isProviderMismatch(error)) await repository.incident(context, row); throw error; }
          }
          row = await repository.read(context, orderId, row.id);
        }
        await repository.finishRecovery(context, lease, ['succeeded', 'canceled', 'failed_to_create'].includes(row.status), delay);
      } catch {
        // DB failure/stale lease cannot release a successor's work. Its retained
        // processing claim is recoverable after expiry even if retry fails.
        await repository.finishRecovery(context, lease, false, delay).catch(() => undefined);
      }
    }
    await this.repository.assertUnpaid(ctx, orderId);
  }

  async beforeExternalCancel(ctx: OwnerContext, externalId: string): Promise<void> {
    await this.beforeCancel(ctx, await this.repository.externalOrder(ctx, externalId));
  }
}
