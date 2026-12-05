import type { Identity } from '../../platform/security/primitives.js';
import type { ServiceContext } from '../../platform/persistence/ports.js';
import type { BoundStoreTools } from '../executor/service.js';
import { ExecutorError } from '../executor/errors.js';
import { DomainError } from '../../domain/errors.js';
import { PaymentContractError } from '../payment-provider/index.js';
import type { OrdersService } from '../orders/service.js';
import { PaymentsRepository, type PaymentRequest, type RecordAttempt } from './repository.js';
import type { CheckoutProvider, CreateResult } from './provider.js';

/** Deadline does not cancel financial reality. The original task is retained;
 * callers explicitly attach late-result handling before racing the timeout.
 */
export async function bounded<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ExecutorError('operation_unknown')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
export const isProviderMismatch = (error: unknown): boolean => error instanceof PaymentContractError
  || error instanceof DomainError && error.code === 'idempotency_conflict';
export class PaymentsService {
  readonly repository: PaymentsRepository;
  readonly context: ServiceContext;
  constructor(readonly orders: OrdersService, readonly provider: CheckoutProvider, publicOrigin: string, readonly timeoutMs = 10000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(provider.minimumReserveMs) || provider.minimumReserveMs < 0) throw new TypeError('Invalid payment bounds');
    this.repository = new PaymentsRepository(orders.repository, publicOrigin, provider);
    this.context = { kind: 'financial-worker', storeId: orders.repository.sessions.storeId };
  }
  async begin(owner: Identity, orderId: string, input: PaymentRequest, tools: BoundStoreTools) {
    // Fail closed before storing an unusable live attempt. Test injection is
    // explicit server construction, never PAYMENT_PROFILE or a browser flag.
    if (!this.provider.available) throw new ExecutorError('dependency_unavailable');
    const replay = await this.repository.replay(owner, orderId, input);
    if (replay) return this.repository.view(replay);
    const saved = await this.orders.revalidate(owner, orderId, input.version_id, tools, true, this.provider.minimumReserveMs);
    const begun = await this.repository.begin(owner, saved, input);
    const { row } = begun;
    if (!begun.inserted) return this.repository.view(row);
    let sent: RecordAttempt;
    try { sent = await this.repository.dispatch(owner, saved, row.id, begun.claim); }
    catch {
      // Durable job owns an interrupted dispatch. No implicit resend, even when
      // another tab edited/declined after the attempt was committed.
      return this.repository.view(await this.repository.interrupted(this.context, orderId, row.id, begun.claim));
    }
    const task = Promise.resolve().then(() => this.provider.create(this.repository.request(sent), AbortSignal.timeout(this.timeoutMs)))
      .then(async result => {
        try { await this.repository.apply(this.context, sent.id, orderId, result, { kind: 'create', fence: sent.dispatch_fence }); }
        catch (error) {
          if (isProviderMismatch(error)) await this.repository.incident(this.context, sent);
          throw error;
        }
      });
    // Retain a handler after timeout/client disconnect; no unhandled rejection,
    // no rollback of a later verified success, no second create on replay.
    void task.catch(() => undefined);
    try { await bounded(task, this.timeoutMs); } catch { /* remains unknown + job */ }
    return this.repository.view(await this.repository.read(this.context, orderId, sent.id));
  }
  async get(owner: Identity, attemptId: string) { return this.repository.view(await this.repository.owned(owner, attemptId)); }
  async notification(bytes: Uint8Array, headers: Record<string, string | undefined>): Promise<void> {
    if (bytes.byteLength > 65536) throw new ExecutorError('invalid_request');
    const result = await this.provider.notification(bytes, headers);
    if (result.kind !== 'verified') throw new ExecutorError('upstream_invalid');
    const row = await this.repository.locate(this.context, result.snapshot.correlation);
    try {
      await this.repository.apply(this.context, row.id, row.logical_order_id,
        { kind: 'snapshot', snapshot: result.snapshot }, { kind: 'notification' });
    } catch (error) { if (isProviderMismatch(error)) await this.repository.incident(this.context, row); throw error; }
  }
}
export type { CreateResult };
