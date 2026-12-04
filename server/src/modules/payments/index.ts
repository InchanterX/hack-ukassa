import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest, RouteHandlerMethod } from 'fastify';
import type { Pool } from 'pg';
import type { ServerModule } from '../../ports.js';
import { DomainError } from '../../domain/errors.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { Money } from '../../domain/money.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import type { Identity } from '../../platform/security/primitives.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { withLogicalOrder } from '../../platform/persistence/transaction.js';
import type { Attempt, OwnerContext, ServiceContext } from '../../platform/persistence/ports.js';
import type { BoundStoreTools } from '../executor/service.js';
import { executionError } from '../executor/service.js';
import type { OrdersService } from '../orders/service.js';
import type { PaymentAttempt as ProviderAttempt, PaymentProvider, PaymentSnapshot } from '../payment-provider/index.js';
import { identifier, validateAttempt, validatePaymentSnapshot } from '../payment-provider/index.js';

export type PaymentCreateResult =
  | { kind: 'created'; snapshot: PaymentSnapshot }
  | { kind: 'unknown'; reason: string; sent?: boolean }
  | { kind: 'failed_to_create'; evidenceRef: string };
export type PaymentNotificationResult =
  | { kind: 'snapshot'; attemptId: string; orderId?: string; snapshot: PaymentSnapshot }
  | { kind: 'wakeup'; attemptId?: string }
  | { kind: 'rejected'; reason: string };
export type PaymentProviderBinding = Omit<PaymentProvider, 'create' | 'verifyNotification'> & {
  create(attempt: ProviderAttempt): Promise<PaymentCreateResult>;
  verifyNotification(request: { rawBody: Uint8Array; headers: Record<string, string | undefined> }): Promise<PaymentNotificationResult>;
};

class PaymentError extends Error {
  constructor(readonly code: 'dependency_unavailable' | 'invalid_request' | 'state_conflict' | 'stale_version' | 'confirmation_required' | 'reservation_invalid' | 'unknown_operation', readonly statusCode = code === 'dependency_unavailable' ? 503 : code === 'unknown_operation' ? 504 : code === 'invalid_request' ? 400 : 409) {
    super(code); this.name = 'PaymentError';
  }
}
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
const validBody = (value: unknown): value is { version_id: string; operation_key: string } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  return Object.keys(body).sort().join(',') === 'operation_key,version_id' && id(body.version_id) && id(body.operation_key);
};
const correlationFor = (orderId: string, operationKey: string): string => `attempt_${createHash('sha256').update(`${orderId}\0${operationKey}`).digest('hex').slice(0, 48)}`;
function verified(provider: PaymentProvider): boolean {
  const capabilities = provider.capabilities();
  return capabilities.verified && capabilities.checkout && Object.values(capabilities.guarantees).every(Boolean);
}
function binding(provider: PaymentProvider): PaymentProviderBinding { return provider as unknown as PaymentProviderBinding; }

export interface PaymentsOptions extends SecurityOptions {
  pool?: Pool; provider?: PaymentProvider; orders?: OrdersService; providerName?: string;
  paymentHosts?: readonly string[]; minimumReserveMs?: number; returnUrl?: string;
}

/** Payment orchestration. Store I/O happens before the SQL CAS; provider I/O
 * happens only after the attempt and reconciliation job have committed. */
export class PaymentsService {
  readonly persistence: PostgresPersistence;
  private readonly pool: Pool;
  private readonly provider: PaymentProvider;
  private readonly orders?: OrdersService;
  private readonly publicOrigin: string;
  private readonly providerName: string;
  private readonly paymentHosts: readonly string[];
  private readonly minimumReserveMs: number;
  private readonly returnUrl: string;

  constructor(options: { pool: Pool; publicOrigin: string; provider: PaymentProvider; orders?: OrdersService; providerName?: string; paymentHosts?: readonly string[]; minimumReserveMs?: number; returnUrl?: string }) {
    this.pool = options.pool; this.persistence = new PostgresPersistence(options.pool); this.provider = options.provider;
    this.orders = options.orders; this.publicOrigin = options.publicOrigin; this.providerName = options.providerName ?? 'yookassa';
    this.paymentHosts = options.paymentHosts ?? []; this.minimumReserveMs = options.minimumReserveMs ?? 0;
    this.returnUrl = options.returnUrl ?? `${options.publicOrigin}/`;
    if (!Number.isSafeInteger(this.minimumReserveMs) || this.minimumReserveMs < 0) throw new TypeError('Invalid reserve window');
    const smoke = { attemptId: 'attempt', logicalOrderId: 'order', orderVersionId: 'version', idempotencyKey: 'key', correlation: 'correlation', money: { minor: '1', currency: 'RUB' as const }, returnUrl: this.returnUrl };
    validateAttempt({ ...smoke, requestFingerprint: fingerprint([smoke.attemptId, smoke.logicalOrderId, smoke.orderVersionId, smoke.idempotencyKey, smoke.correlation, smoke.money.minor, smoke.money.currency, smoke.returnUrl]) }, this.publicOrigin, ['RUB', 'USD', 'EUR', 'JPY', 'KWD']);
  }

  readiness(): { available: boolean; reason: string } { return verified(this.provider) ? { available: true, reason: '' } : { available: false, reason: 'Payment contract unavailable' }; }
  capabilities() { return this.provider.capabilities(); }

  private async ownerAttempt(owner: Identity, attemptId: string): Promise<Attempt> {
    const row = (await this.pool.query<Attempt>(`SELECT id,logical_order_id,order_version_id,provider,operation_key,correlation,args_fingerprint,provider_payment_id,expected_minor,currency,status FROM payment_attempts WHERE id=$1 AND store_id=$2 AND principal_id=$3`, [attemptId, owner.storeId, owner.principalId])).rows[0];
    if (!row) throw new DomainError('not_found');
    return row;
  }

  private async setState(owner: OwnerContext, orderId: string, attemptId: string, state: 'pending' | 'unknown' | 'canceled' | 'failed_to_create', fields: { providerPaymentId?: string; paymentUrl?: string; evidenceRef?: string } = {}): Promise<Attempt> {
    return withLogicalOrder(this.pool, owner, orderId, async client => {
      const row = (await client.query<Attempt>('SELECT id,logical_order_id,order_version_id,provider,operation_key,correlation,args_fingerprint,provider_payment_id,expected_minor,currency,status FROM payment_attempts WHERE id=$1 AND logical_order_id=$2 FOR UPDATE', [attemptId, orderId])).rows[0];
      if (!row) throw new DomainError('not_found');
      if (row.provider_payment_id && fields.providerPaymentId && row.provider_payment_id !== fields.providerPaymentId) throw new DomainError('state_conflict');
      if (['succeeded', 'canceled', 'failed_to_create'].includes(row.status) && row.status !== state) throw new DomainError('state_conflict');
      if (state === 'pending' && !fields.providerPaymentId && !row.provider_payment_id) throw new DomainError('state_conflict');
      const next = row.status === 'succeeded' ? row.status : state;
      const saved = (await client.query<Attempt>(`UPDATE payment_attempts SET status=$2,provider_payment_id=COALESCE(provider_payment_id,$3),payment_url=COALESCE(payment_url,$4),evidence_ref=COALESCE(evidence_ref,$5),next_reconcile_at=clock_timestamp() WHERE id=$1 RETURNING id,logical_order_id,order_version_id,provider,operation_key,correlation,args_fingerprint,provider_payment_id,expected_minor,currency,status`, [attemptId, next, fields.providerPaymentId ?? null, fields.paymentUrl ?? null, fields.evidenceRef ?? null])).rows[0];
      if (!saved) throw new DomainError('not_found');
      return saved;
    });
  }

  private providerAttempt(row: Attempt): ProviderAttempt {
    const amount = Money.fromMinor(row.expected_minor, row.currency).toJSON();
    const input = { attemptId: row.id, logicalOrderId: row.logical_order_id, orderVersionId: row.order_version_id, idempotencyKey: row.operation_key, correlation: row.correlation, money: amount, returnUrl: this.returnUrl };
    return { ...input, requestFingerprint: fingerprint([input.attemptId, input.logicalOrderId, input.orderVersionId, input.idempotencyKey, input.correlation, amount.minor, amount.currency, input.returnUrl]) };
  }

  async begin(owner: Identity, orderId: string, versionId: string, operationKey: string, tools: BoundStoreTools, signal?: AbortSignal): Promise<Attempt> {
    if (!id(orderId) || !id(versionId) || !id(operationKey)) throw new PaymentError('invalid_request', 400);
    if (!verified(this.provider) || !this.orders) throw new PaymentError('dependency_unavailable');
    const correlation = correlationFor(orderId, operationKey);
    const argsFingerprint = fingerprint({ orderId, versionId, operationKey, correlation });
    const result = await this.orders.beginAttempt(owner, orderId, { id: randomUUID(), versionId, provider: this.providerName, operationKey, correlation, argsFingerprint, minimumReserveMs: this.minimumReserveMs }, tools, signal);
    if (!result.inserted) {
      if (result.attempt.status === 'unknown') throw new PaymentError('unknown_operation');
      return result.attempt;
    }
    const attempt = result.attempt;
    let created: PaymentCreateResult;
    try { created = await binding(this.provider).create(this.providerAttempt(attempt)); }
    catch { await this.setState({ kind: 'owner', storeId: owner.storeId, principalId: owner.principalId }, orderId, attempt.id, 'unknown'); throw new PaymentError('unknown_operation'); }
    if (created.kind === 'unknown') { await this.setState({ kind: 'owner', storeId: owner.storeId, principalId: owner.principalId }, orderId, attempt.id, 'unknown'); throw new PaymentError('unknown_operation'); }
    if (created.kind === 'failed_to_create') { identifier(created.evidenceRef); return this.setState({ kind: 'owner', storeId: owner.storeId, principalId: owner.principalId }, orderId, attempt.id, 'failed_to_create', { evidenceRef: created.evidenceRef }); }
    const snapshot = validatePaymentSnapshot(created.snapshot, this.providerAttempt(attempt), { currencies: ['RUB', 'USD', 'EUR', 'JPY', 'KWD'], paymentHosts: this.paymentHosts });
    const saved = await this.setState({ kind: 'owner', storeId: owner.storeId, principalId: owner.principalId }, orderId, attempt.id, snapshot.status === 'canceled' ? 'canceled' : 'pending', { providerPaymentId: snapshot.providerPaymentId, paymentUrl: snapshot.paymentUrl, evidenceRef: snapshot.verification.evidenceRef });
    if (snapshot.status === 'succeeded') await this.persistence.applyVerifiedSuccess({ kind: 'financial-worker', storeId: owner.storeId }, orderId, { attemptId: attempt.id, providerPaymentId: snapshot.providerPaymentId, correlation: snapshot.correlation, amount: snapshot.money, evidenceRef: snapshot.verification.evidenceRef });
    return this.ownerAttempt(owner, saved.id);
  }

  async settle(ctx: ServiceContext, orderId: string, attemptId: string, snapshot: PaymentSnapshot): Promise<void> {
    const attempt = (await this.pool.query<Attempt>('SELECT id,logical_order_id,order_version_id,provider,operation_key,correlation,args_fingerprint,provider_payment_id,expected_minor,currency,status FROM payment_attempts WHERE id=$1 AND logical_order_id=$2', [attemptId, orderId])).rows[0];
    if (!attempt) throw new DomainError('not_found');
    const validated = validatePaymentSnapshot(snapshot, this.providerAttempt(attempt), { currencies: ['RUB', 'USD', 'EUR', 'JPY', 'KWD'], paymentHosts: this.paymentHosts });
    if (validated.status !== 'succeeded') throw new DomainError('state_conflict');
    await this.persistence.applyVerifiedSuccess(ctx, orderId, { attemptId, providerPaymentId: validated.providerPaymentId, correlation: validated.correlation, amount: validated.money, evidenceRef: validated.verification.evidenceRef });
  }

  async settleNotification(storeId: string, attemptId: string, snapshot: PaymentSnapshot, orderId?: string): Promise<void> {
    const resolved = orderId ?? (await this.pool.query<{ logical_order_id: string }>('SELECT logical_order_id FROM payment_attempts WHERE id=$1 AND store_id=$2', [attemptId, storeId])).rows[0]?.logical_order_id;
    if (!resolved) throw new DomainError('not_found');
    await this.settle({ kind: 'financial-worker', storeId }, resolved, attemptId, snapshot);
  }

  async notification(request: { rawBody: Uint8Array; headers: Record<string, string | undefined> }): Promise<PaymentNotificationResult> {
    if (request.rawBody.byteLength > 65536) return { kind: 'rejected', reason: 'notification_too_large' };
    try { return await binding(this.provider).verifyNotification(request); } catch { return { kind: 'rejected', reason: 'notification_rejected' }; }
  }

  async readAttempt(owner: Identity, attemptId: string) {
    const row = await this.ownerAttempt(owner, attemptId);
    return { id: row.id, order_id: row.logical_order_id, logical_order_id: row.logical_order_id, version_id: row.order_version_id, order_version_id: row.order_version_id, status: row.status, amount: Money.fromMinor(row.expected_minor, row.currency).toJSON(), ...(row.provider_payment_id ? { provider_payment_id: row.provider_payment_id } : {}) };
  }
}

export function createPaymentsModule(options: PaymentsOptions = {}): ServerModule {
  return { name: 'payments', async register(app, config) {
    const security = installSecurity(app, config, options);
    const provider = options.provider ?? app.paymentProvider;
    if (!provider) throw new Error('Payment provider unavailable');
    const pool = options.pool ?? security.repository.pool;
    const service = new PaymentsService({ pool, publicOrigin: config.publicOrigin, provider, orders: options.orders ?? (app.hasDecorator('orders') ? app.orders : undefined), providerName: options.providerName, paymentHosts: options.paymentHosts ?? ((options.env ?? process.env).PAYMENT_PAYMENT_HOSTS ?? '').split(',').map(value => value.trim()).filter(Boolean), minimumReserveMs: options.minimumReserveMs, returnUrl: options.returnUrl });
    app.decorate('payments', service);
    security.checkoutReadiness = () => Promise.resolve(service.readiness());
    const safely = (handler: RouteHandlerMethod): RouteHandlerMethod => async (request, reply) => {
      try { return await handler.call(app, request, reply); }
      catch (error) {
        if (error instanceof PaymentError) return reply.code(error.statusCode).header('cache-control', 'no-store').send({ error: { code: error.code, message: error.code, request_id: request.id, retryable: error.statusCode >= 500 } });
        const safe = executionError(error, request.id);
        return reply.code(safe.status).header('cache-control', 'no-store').send(safe.body);
      }
    };
    const tools = (request: FastifyRequest): BoundStoreTools => { if (!app.hasDecorator('storeTools')) throw new PaymentError('dependency_unavailable'); return app.storeTools.forAgent(request); };
    app.post('/api/orders/:order_id/payment', safely(async request => {
      if (!validBody(request.body)) throw new PaymentError('invalid_request', 400);
      const params = request.params as { order_id: string };
      return service.begin(security.guest(request), params.order_id, request.body.version_id, request.body.operation_key, tools(request));
    }));
    app.get('/api/payments/:attempt_id', safely(async request => service.readAttempt(security.guest(request), (request.params as { attempt_id: string }).attempt_id)));
    app.post('/api/provider/notifications', { bodyLimit: 65536 }, async (request, reply) => {
      const body = Buffer.isBuffer(request.body) ? request.body : typeof request.body === 'string' ? Buffer.from(request.body) : Buffer.from(JSON.stringify(request.body ?? null));
      const result = await service.notification({ rawBody: body, headers: request.headers as Record<string, string | undefined> });
      if (result.kind === 'rejected') return reply.code(result.reason === 'notification_too_large' ? 413 : 400).send({ error: { code: 'invalid_request', message: 'Invalid request', request_id: request.id, retryable: false } });
      if (result.kind === 'snapshot') await service.settleNotification(security.storeId, result.attemptId, result.snapshot, result.orderId);
      return reply.code(202).send({ accepted: true });
    });
  } };
}

export default createPaymentsModule();
declare module 'fastify' { interface FastifyInstance { payments: PaymentsService } }
