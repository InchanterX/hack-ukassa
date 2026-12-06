import { randomUUID } from 'node:crypto';
import type {} from '../model/index.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { PrepareOutput, Product } from '../../generated/store-tools.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { GUEST_COOKIE, OPERATOR_COOKIE, type Identity } from '../../platform/security/primitives.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { createExecutorModule } from '../executor/entrypoints.js';
import type { BoundStoreTools } from '../executor/service.js';
import { createSessionsModule } from '../sessions/index.js';
import { createOrdersModule } from '../orders/index.js';
import { ownerContext } from '../orders/repository.js';
import type { RequestPolicy } from '../orders/policy.js';
import type { PaymentAttempt, PaymentSnapshot } from '../payment-provider/index.js';
import { createPaymentsModule, PaymentRecovery, PaymentsService, type CheckoutProvider, type CreateResult } from '../payments/index.js';

import type { ServerModule } from '../../ports.js';
import type { OrderContext } from '../../platform/persistence/ports.js';
import { PostgresOrdersPolicy } from '../executor/orders-policy.js';
import { executionFingerprint, type PolicyRequest } from '../executor/policy.js';
import { createMcpModule } from '../mcp/index.js';
import { OutboxRepository, OutboxWorker, type DeliverEvent } from '../outbox/index.js';
import { createReconciliationModule, ReconciliationService } from './index.js';

const origin = 'https://app.test', ref = `sha256:${'a'.repeat(64)}#offline`;
const money = (minor = '120000') => ({ minor, currency: 'RUB' });
const product: Product = { product_id: 'p001', name: 'Тестовый товар', ingredients: ['вода'], price: money('60000'), availability: 'available', url: 'https://store.invalid/p001' };
const policy: RequestPolicy = { items: [{ product_id: 'p001', quantity: 2 }], excluded_ingredients: ['сельдерей'], fulfillment: { method: 'pickup' }, budget: money() };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }

/** This is a deterministic INTERNAL test protocol. These auth fields, hosts,
 * identities and rejection proof are not an observed external MCP contract.
 */
class OfflineProvider implements CheckoutProvider {
  readonly name = 'offline-only'; readonly profile = 'offline-test' as const;
  available = true; currencies = ['RUB']; paymentHosts = ['pay.synthetic.invalid']; minimumReserveMs = 1000;
  creates: PaymentAttempt[] = []; reads = 0;
  snapshots = new Map<string, PaymentSnapshot>();
  mode: 'pending' | 'lost' = 'pending';
  onRead?: () => Promise<void>;
  transform?: (snapshot: PaymentSnapshot) => PaymentSnapshot;
  snapshot(attempt: PaymentAttempt): PaymentSnapshot {
    return { providerPaymentId: `payment-${attempt.attemptId}`, correlation: attempt.correlation,
      money: structuredClone(attempt.money), status: 'pending', paymentUrl: 'https://pay.synthetic.invalid/checkout',
      expiresAt: '2100-01-01T00:00:00Z', verification: { method: 'authenticated_read', evidenceRef: ref } };
  }
  async create(attempt: PaymentAttempt): Promise<CreateResult> {
    this.creates.push(structuredClone(attempt));
    const snapshot = this.snapshot(attempt);
    this.snapshots.set(attempt.correlation, snapshot);
    if (this.mode === 'lost') throw new Error('synthetic lost reply after effect');
    return { kind: 'snapshot', snapshot: this.transform ? this.transform(snapshot) : snapshot };
  }
  async read(attempt: PaymentAttempt): Promise<PaymentSnapshot | null> {
    this.reads++;
    const snapshot = structuredClone(this.snapshots.get(attempt.correlation) ?? null);
    await this.onRead?.();
    return snapshot && this.transform ? this.transform(snapshot) : snapshot;
  }
  async notification(bytes: Uint8Array, headers: Record<string, string | undefined>) {
    if (headers['x-offline-proof'] !== 'synthetic-only') return { kind: 'rejected' as const };
    const snapshot = JSON.parse(Buffer.from(bytes).toString('utf8')) as PaymentSnapshot;
    return { kind: 'verified' as const, snapshot };
  }
}

let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
let app: FastifyInstance, owner: Identity, foreign: Identity, cookie: string, foreignCookie: string;
let provider: OfflineProvider, persistence: PostgresPersistence, orderId: string, version: string;
let store: Map<string, PrepareOutput>, calls: string[], onStore: (() => Promise<void>) | undefined;
let changedProduct: Product;
let cancelEffects: number, beforeCancelAck: (() => Promise<void>) | undefined;
let cancelMode: 'ack' | 'lost' | 'malformed', adapter: 'static' | 'dynamic';
let operatorCookie: string;
let workers: OutboxWorker[];

const rows = async (table: string) => (await pool.query(`SELECT * FROM ${table}`)).rows;
const bound: BoundStoreTools = { async execute(tool, args) {
  calls.push(tool);
  if (tool === 'get_product') return { product: structuredClone(changedProduct), checked_at: new Date().toISOString() };
  if (tool === 'get_order') {
    const saved = structuredClone(store.get((args as { external_order_id: string }).external_order_id)!);
    if (onStore) await onStore();
    return { external_order_id: saved.external_order_id, lines: saved.lines, total: saved.total, fulfillment: saved.fulfillment,
      reservation: saved.reservation, store_version: saved.store_version, store_status: 'reserved', checked_at: new Date().toISOString() };
  }
  if (tool === 'cancel_order') return cancelAtStore(owner, args);
  throw new Error('unexpected mutating store tool');
} };
async function seedVersion() {
  const id = randomUUID(), externalOrderId = `store-${id}`, reservationId = `reserve-${id}`;
  const order = await persistence.readOrder(ownerContext(owner), orderId);
  const lines = [{ product_id: 'p001', name: product.name, quantity: 2, unit_price: money('60000'), line_total: money(), ingredients: ['вода'] }];
  await persistence.saveVersion(ownerContext(owner), orderId, order.revision, { id, externalOrderId, integrationVersionId: 'integration',
    lines, fulfillment: { ...policy.fulfillment }, total: money(), storeVersion: '1', reservationId,
    reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: fingerprint([id, lines, policy.fulfillment, money(), reservationId]) });
  await pool.query(`INSERT INTO orders_version_proofs(logical_order_id,version_id,policy,products) VALUES ($1,$2,$3,$4)`, [orderId, id, JSON.stringify(policy), JSON.stringify([product])]);
  const saved = await app.orders.repository.read(owner, orderId);
  store.set(externalOrderId, saved.snapshot);
  return id;
}
const confirm = (id = version) => app.orders.consent(owner, orderId, id, 'confirm', bound);
const begin = (key = 'pay-A', id = version, instance = app.payments) => instance.begin(owner, orderId, { version_id: id, operation_key: key }, bound);
async function notify(snapshot: PaymentSnapshot, authentic = true) {
  return app.inject({ method: 'POST', url: '/api/provider/notifications', headers: { 'content-type': 'application/json', ...(authentic ? { 'x-offline-proof': 'synthetic-only' } : {}) },
    payload: JSON.stringify({ ...snapshot, verification: { ...snapshot.verification, method: 'authenticated_callback' } }) });
}
const latest = () => app.payments.repository.locate(app.payments.context, provider.creates.at(-1)!.correlation);
async function due() { await pool.query(`UPDATE reconciliation_jobs SET next_at='2000-01-01' WHERE status IN ('pending','needs_retry')`); }

// Store/provider seams are synthetic; all intents, settlement, leases and typed
// acknowledgement transitions use the production PostgreSQL owners.
async function cancelAtStore(identity: Identity, input: unknown) {
  const args = input as { external_order_id: string; operation_key: string; reason: string };
  const principal = ownerContext(identity), authority = new PostgresOrdersPolicy(pool);
  const request: PolicyRequest = { operation: 'cancel_order', input, principal, storeId: identity.storeId,
    integrationVersionId: 'integration', argsFingerprint: executionFingerprint(input) };
  const guard = await authority.prepare(request);
  if (guard.intent.status === 'completed') return guard.intent.result;
  const token = await persistence.fenceIntent(principal, guard.intent.logical_order_id, guard.intent);
  // There is no SQL transaction held across the external seam.
  await pool.query('SELECT id FROM logical_orders WHERE id=$1 FOR UPDATE NOWAIT', [orderId]);
  cancelEffects++;
  if (beforeCancelAck) await beforeCancelAck();
  if (cancelMode === 'lost') {
    await persistence.finishIntent(principal, orderId, token, 'unknown', null);
    throw new Error('synthetic store lost ack after cancel');
  }
  const result = { external_order_id: args.external_order_id, canceled: true, reservation_status: cancelMode === 'malformed' ? 'committed' : 'released' };
  await persistence.saveStep(principal, orderId, token, { id: randomUUID(), stepId: 'cancel', derivedKey: args.operation_key,
    argsFingerprint: fingerprint(args), status: 'completed', result });
  await authority.complete(request, guard, token, result);
  return result;
}

const cancel = (key = 'cancel', identity = cookie) => app.inject({ method: 'POST', url: `/api/orders/${orderId}/cancel`,
  headers: { cookie: identity, origin }, payload: { operation_key: key, reason: 'Покупатель отменяет заказ' } });
const order = () => persistence.readOrder(ownerContext(owner), orderId);
const reserved = async (id = version) => (await pool.query('SELECT * FROM reservations WHERE order_version_id=$1', [id])).rows[0];
const job = async () => (await pool.query('SELECT * FROM reconciliation_jobs WHERE logical_order_id=$1', [orderId])).rows[0];
const event = async () => (await pool.query('SELECT * FROM outbox WHERE logical_order_id=$1', [orderId])).rows[0];
const state = async () => (await app.inject({ url: '/api/session/state', headers: { cookie } })).json();
const review = (identity = operatorCookie) => app.inject({ url: '/api/operator/review', headers: { cookie: identity } });
const terminal = async (status: 'canceled' | 'succeeded') => {
  const snapshot = provider.snapshots.get(provider.creates[0].correlation)!; snapshot.status = status;
  return snapshot;
};
const worker = (deliver: DeliverEvent) => {
  const instance = new OutboxWorker(new OutboxRepository(pool), app.payments.context, deliver, { random: () => 0, baseDelayMs: 10000 });
  workers.push(instance); return instance;
};
const eventDue = async () => { await pool.query(`UPDATE outbox SET next_at='2000-01-01' WHERE status='needs_retry'`); };

// Models both the static adapters and integration's adapter closed over by its
// own SDK handler. Integration execution is an external seam here, not evidence
// for Live plan generation; cancel itself still uses the real shared SQL policy.
const seam: ServerModule = { name: 'synthetic-tools', async register(server) {
  const bind = (request: FastifyRequest, machine: boolean): BoundStoreTools => {
    const identity = machine ? server.security.machine(request) : server.security.guest(request);
    return { async execute(tool, input) {
      if (tool !== 'cancel_order') return bound.execute(tool, input);
      if (adapter === 'dynamic') return server.integration.execute('integration', tool, input, ownerContext(identity));
      return cancelAtStore(identity, input);
    } };
  };
  server.storeTools = { forAgent: request => bind(request, false), forMachine: request => bind(request, true), forBrowser: request => bind(request, false) };
  server.decorate('integration', { async execute(_id: string, operation: string, input: unknown, principal: OrderContext) {
    if (operation !== 'cancel_order' || principal.kind !== 'owner') throw new Error('unexpected synthetic integration call');
    const identity = principal.principalId === owner.principalId ? owner : foreign;
    return cancelAtStore(identity, input);
  } } as typeof server.integration);
} };

describe('composed payment reconciliation, cancellation and paid-version review (offline, PostgreSQL 17)', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `reconciliation_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    provider = new OfflineProvider(); workers = [];
    const options = { pool, storeId: 'store', env: {}, redis: { eval: async () => 1 } };
    app = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [
      createSessionsModule(options), createExecutorModule(options), createMcpModule(options), createOrdersModule(options),
      createPaymentsModule({ ...options, provider, autoStart: false, timeoutMs: 100 }), seam,
      createReconciliationModule({ random: () => 0, retryMs: 10000, maxRetryMs: 40000 }),
    ]);
    const guest = await app.security.repository.create('guest', 86400, 2592000), stranger = await app.security.repository.create('guest', 86400, 2592000);
    owner = guest.identity; foreign = stranger.identity; cookie = `${GUEST_COOKIE}=${guest.token}`; foreignCookie = `${GUEST_COOKIE}=${stranger.token}`;
    const operator = await app.security.repository.create('operator', 86400, 2592000); operatorCookie = `${OPERATOR_COOKIE}=${operator.token}`;
    await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid','checksum','1','{}','digest','active')`);
    for (const name of ['get_product', 'prepare_order', 'get_order', 'search_products', 'cancel_order', 'deliver_event']) await pool.query(`INSERT INTO integration_capabilities(integration_version_id,capability,status) VALUES ('integration',$1,'supported')`, [name]);
    store = new Map(); calls = []; onStore = undefined; changedProduct = structuredClone(product);
    cancelEffects = 0; beforeCancelAck = undefined; cancelMode = 'ack'; adapter = 'static';
    persistence = new PostgresPersistence(pool); orderId = randomUUID();
    await persistence.createOrder(ownerContext(owner), orderId); version = await seedVersion();
  });
  afterEach(async () => {
    await Promise.all(workers.map(w => w.stop())); await app?.close(); await pool?.end();
    if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('cancel reconciles unknown first and releases only after verified unpaid AND the store ack', async () => {
    await confirm(); provider.mode = 'lost'; const attempt = await begin(); await terminal('canceled');
    const entered = deferred<void>(), release = deferred<void>();
    beforeCancelAck = async () => { entered.resolve(); await release.promise; };
    const work = cancel();
    try {
      await entered.promise;
      expect(provider.reads).toBe(1); expect((await latest()).status).toBe('canceled');
      expect((await reserved()).status).toBe('active'); expect((await order()).status).toBe('awaiting_payment');
      expect((await state()).orders[0].status).toBe('awaiting_payment');
      expect((await job()).status).toBe('delivered');
    } finally { release.resolve(); await work; }
    expect((await work).json()).toMatchObject({ status: 'canceled', snapshot: { reservation: { status: 'released' } } });
    expect((await reserved()).status).toBe('released'); expect(cancelEffects).toBe(1);
    expect(provider.creates).toHaveLength(1); expect((await latest()).id).toBe(attempt.id);
  });

  it.each(['pending', 'empty', 'wrong-correlation', 'wrong-id', 'wrong-money', 'unauthenticated', 'outage', 'expired'])('cancel never claims unpaid from %s; retained job/backoff and reserve stay safe', async fault => {
    await confirm(); provider.mode = 'lost'; await begin();
    if (fault === 'empty') provider.snapshots.clear();
    if (fault === 'expired') {
      await pool.query(`UPDATE reservations SET expires_at='2000-01-01',status='expired'`);
      provider.snapshots.clear();
    }
    if (fault === 'outage') provider.onRead = async () => { throw new Error('synthetic read outage'); };
    provider.transform = snapshot => {
      if (fault === 'wrong-correlation') snapshot.correlation = 'equal-amount-unrelated';
      if (fault === 'wrong-id') snapshot.providerPaymentId = 'wrong-id'; // bind an ID below first
      if (fault === 'wrong-money') snapshot.money.minor = '120001';
      if (fault === 'unauthenticated') snapshot.verification.method = 'authenticated_callback';
      return snapshot;
    };
    if (fault === 'wrong-id') {
      const snap = provider.snapshots.get(provider.creates[0].correlation)!;
      await notify(snap); // synthetic authenticated callback binds original ID
    }
    const before = Date.now(), response = await cancel();
    expect(response.statusCode).toBe(409); expect(response.json()).toMatchObject({ error: { code: 'state_conflict' } });
    expect(['unknown', 'pending']).toContain((await latest()).status);
    expect((await reserved()).status).toBe(fault === 'expired' ? 'expired' : 'active');
    expect((await order()).paid_version_id).toBeNull(); expect((await order()).status).toBe('awaiting_payment');
    expect((await job())).toMatchObject({ status: 'needs_retry', attempts: 1, last_error: 'payment_unresolved' });
    expect((await job()).next_at.getTime()).toBeGreaterThanOrEqual(before + 5000);
    expect(provider.reads).toBe(1); expect(cancelEffects).toBe(0); expect(await rows('outbox')).toEqual([]);
    // Repeated buyer clicks cannot bypass the saved retry deadline.
    expect((await cancel('another-click')).statusCode).toBe(409); expect(provider.reads).toBe(1);
    expect(provider.creates).toHaveLength(1);
  });

  it('cancel discovers success and keeps paid A pending business instead of returning canceled', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('succeeded');
    expect((await cancel()).statusCode).toBe(409);
    expect(await order()).toMatchObject({ paid_version_id: version, status: 'paid_pending_business' });
    expect((await latest()).status).toBe('succeeded'); expect((await event()).order_version_id).toBe(version);
    expect((await reserved()).status).toBe('active'); expect(cancelEffects).toBe(0); expect(provider.creates).toHaveLength(1);
    expect((await state()).orders[0].status).toBe('paid_pending_business');
  });

  it.each(['lost', 'malformed'] as const)('verified unpaid plus %s store ack cannot release reserve or report cancellation', async mode => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('canceled'); cancelMode = mode;
    expect((await cancel()).statusCode).not.toBe(200);
    expect((await latest()).status).toBe('canceled'); expect((await reserved()).status).toBe('active');
    expect((await order()).status).toBe('awaiting_payment'); expect((await state()).orders[0].status).toBe('awaiting_payment');
    expect(cancelEffects).toBe(1); expect(provider.creates).toHaveLength(1);
  });

  it.each(['foreign', 'origin', 'expired-session'])('rejects %s cancellation before any provider read or store effect', async fault => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('canceled');
    if (fault === 'expired-session') await app.security.repository.revoke(owner);
    const response = fault === 'origin' ? await app.inject({ method: 'POST', url: `/api/orders/${orderId}/cancel`,
      headers: { cookie, origin: 'https://foreign.invalid' }, payload: { operation_key: 'cancel', reason: 'buyer' } }) : await cancel('cancel', fault === 'foreign' ? foreignCookie : cookie);
    expect(response.statusCode).toBe(fault === 'foreign' ? 404 : fault === 'origin' ? 403 : 401);
    expect(provider.reads).toBe(0); expect(cancelEffects).toBe(0); expect((await reserved()).status).toBe('active');
  });

  it.each(['static', 'dynamic'])('authenticated %s MCP cancel uses the same reconciliation before store effect', async selected => {
    adapter = selected as typeof adapter;
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('canceled');
    const machine = await app.security.repository.issueMachine(owner);
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${machine.token}`,
      'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1,
      method: 'tools/call', params: { name: 'cancel_order', arguments: { external_order_id: [...store.values()][0].external_order_id, operation_key: 'mcp-cancel', reason: 'buyer' } } } });
    expect(response.statusCode).toBe(200); expect(response.json().result.isError).not.toBe(true);
    expect(response.json().result.structuredContent).toMatchObject({ canceled: true, reservation_status: 'released' });
    expect(provider.reads).toBe(1); expect(cancelEffects).toBe(1); expect((await order()).status).toBe('canceled');
  });

  it('crash before dispatch holds the original send lease then recovers as unknown without create/cancel', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const begun = await app.payments.repository.begin(owner, saved, { version_id: version, operation_key: 'before-send' });
    if (!begun.inserted) throw new Error('expected dispatch lease');
    expect((await cancel()).statusCode).toBe(409); expect(provider.reads).toBe(0); expect((await job()).lease_token).toBe('1');
    await pool.query(`UPDATE reconciliation_jobs SET lease_until='2000-01-01' WHERE id=$1`, [begun.claim.id]);
    expect((await cancel()).statusCode).toBe(409);
    expect((await job())).toMatchObject({ status: 'needs_retry', lease_token: '2' });
    expect((await rows('payment_attempts'))[0].status).toBe('unknown'); expect(provider.reads).toBe(1);
    expect(provider.creates).toEqual([]); expect(cancelEffects).toBe(0); expect((await reserved()).status).toBe('active');
    await expect(app.payments.repository.dispatch(owner, saved, begun.row.id, begun.claim)).rejects.toMatchObject({ code: 'state_conflict' });
  });

  it('cancel and recovery replicas cannot steal a live lease; reclaimed token fences an old unpaid read', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('canceled');
    const entered = deferred<void>(), release = deferred<void>();
    provider.onRead = async () => { entered.resolve(); await release.promise; };
    const first = cancel();
    try {
      await entered.promise; const active = await job();
      expect((await cancel('replica-cancel')).statusCode).toBe(409);
      await new PaymentRecovery(new PaymentsService(app.orders, provider, origin)).runOnce();
      expect(provider.reads).toBe(1); expect(await job()).toEqual(active);
      await pool.query(`UPDATE reconciliation_jobs SET lease_until='2000-01-01' WHERE id=$1`, [active.id]);
      provider.onRead = undefined; await terminal('succeeded');
      await new PaymentRecovery(new PaymentsService(app.orders, provider, origin)).runOnce();
    } finally { release.resolve(); await first; }
    expect((await first).statusCode).toBe(409); expect((await latest()).status).toBe('succeeded');
    expect((await job()).status).toBe('delivered'); expect(cancelEffects).toBe(0); expect((await reserved()).status).toBe('active');
    expect(await rows('outbox')).toHaveLength(1); expect(provider.creates).toHaveLength(1);
  });

  it('success racing the store cancel ack wins the settlement guard and prevents an unpaid status', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); const snapshot = await terminal('canceled');
    beforeCancelAck = async () => {
      snapshot.status = 'succeeded'; expect((await notify(snapshot)).statusCode).toBe(202);
    };
    expect((await cancel()).statusCode).not.toBe(200);
    expect(await order()).toMatchObject({ status: 'paid_pending_business', paid_version_id: version });
    expect((await latest()).status).toBe('succeeded'); expect((await reserved()).status).toBe('active');
    expect((await event()).order_version_id).toBe(version); expect(provider.creates).toHaveLength(1);
  });

  it('verified unpaid allows another attempt only after consent, current reserve and store revalidation', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('canceled');
    await app.reconciliation.beforeCancel(ownerContext(owner), orderId);
    await app.orders.consent(owner, orderId, version, 'decline', bound);
    await expect(begin('retry')).rejects.toMatchObject({ reason: 'confirmation_required' });
    expect(provider.creates).toHaveLength(1);
    await confirm(); changedProduct.price = money('61000');
    await expect(begin('retry')).rejects.toBeDefined(); expect(provider.creates).toHaveLength(1);
    changedProduct = structuredClone(product); const b = await seedVersion(); await confirm(b); provider.mode = 'pending';
    expect((await begin('retry', b)).status).toBe('pending'); expect(provider.creates).toHaveLength(2);
    expect(provider.creates[1].orderVersionId).toBe(b);
  });

  it.each(['fulfilled', 'released', 'expired'])('A unknown → B confirmed → begin denied → parallel late A → %s uses event/reserve/paid A', async outcome => {
    await confirm(); provider.mode = 'lost'; await begin(); const a = version, reserveA = await reserved(a);
    const b = await seedVersion(); await confirm(b);
    await expect(begin('pay-B', b)).rejects.toMatchObject({ code: 'state_conflict' });
    await pool.query(`UPDATE reservations SET status='expired',expires_at='2000-01-01' WHERE order_version_id=$1`, [a]);
    const snapshot = await terminal('succeeded');
    const results = await Promise.all([cancel(), notify(snapshot), new PaymentRecovery(new PaymentsService(app.orders, provider, origin)).runOnce()]);
    expect(results[0].statusCode).toBe(409); expect(results[1].statusCode).toBe(202);
    const original = await event(); expect(await rows('outbox')).toHaveLength(1);
    let effects = 0;
    const delivery = worker(async supplied => {
      expect(supplied.reservationId).toBe(reserveA.reservation_id);
      expect(supplied.event).toEqual(original.payload);
      expect(supplied.event).toMatchObject({ order_version_id: a, external_order_id: [...store.values()][0].external_order_id, amount: money() });
      effects++;
      return outcome === 'fulfilled' ? { event_id: supplied.event.event_id, result: 'already_processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' }
        : { event_id: supplied.event.event_id, result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: outcome, reason: 'Резерв оплаченной версии недоступен' };
    });
    expect(await delivery.runOnce()).toEqual(['delivered']);
    expect(await order()).toMatchObject({ current_version_id: b, paid_version_id: a, status: outcome === 'fulfilled' ? 'paid_confirmed' : 'requires_review' });
    expect((await latest()).status).toBe('succeeded'); expect((await reserved(a)).status).toBe(outcome === 'fulfilled' ? 'committed' : outcome);
    expect((await reserved(b)).status).toBe('active'); expect((await event())).toMatchObject({ event_id: original.event_id, payload_hash: original.payload_hash, status: 'delivered' });
    expect(await delivery.runOnce()).toEqual([]); expect(effects).toBe(1); expect(provider.creates).toHaveLength(1); expect(cancelEffects).toBe(0);
    expect((await state()).orders[0]).toMatchObject({ current_version_id: b, paid_version_id: a, paid_snapshot: { version_id: a } });
    const cases = (await review()).json().cases;
    expect(cases).toEqual(outcome === 'fulfilled' ? [] : [{ order_id: orderId, logical_order_id: orderId, version_id: a, paid_version_id: a,
      status: 'requires_review', amount: money(), reason: 'Резерв оплаченной версии недоступен' }]);
    expect(await rows('refunds')).toEqual([]);
  });

  it.each(['outage', 'lost-ack', 'missing', 'contradictory', 'foreign-event', 'foreign-version', 'blank-reason'])('paid A delivery %s retries stable event and never confirms/claims unpaid', async fault => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('succeeded'); await app.paymentRecovery.runOnce();
    const original = await event(); const sent: unknown[] = []; let effects = 0, saved: unknown;
    let broken = true;
    const delivery = worker(async supplied => {
      sent.push(supplied.event);
      const good = { event_id: supplied.event.event_id, result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' };
      if (broken && fault === 'outage') throw new Error('synthetic outage');
      if (!saved) { saved = good; effects++; }
      if (!broken) return { ...good, result: 'already_processed' };
      if (fault === 'lost-ack') throw new Error('synthetic lost ack');
      if (fault === 'missing') return { event_id: good.event_id, result: 'processed' };
      if (fault === 'contradictory') return { ...good, reservation_status: 'released' };
      if (fault === 'foreign-event') return { ...good, event_id: 'unrelated' };
      if (fault === 'foreign-version') return { ...good, order_version_id: 'B' };
      return { event_id: good.event_id, result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: '  ' };
    });
    expect(await delivery.runOnce()).toEqual(['needs_retry']);
    expect(await order()).toMatchObject({ status: 'paid_pending_business', paid_version_id: version });
    expect((await latest()).status).toBe('succeeded'); expect((await reserved()).status).toBe('active');
    expect((await event())).toMatchObject({ status: 'needs_retry', event_id: original.event_id, payload_hash: original.payload_hash });
    expect((await review()).json()).toEqual({ cases: [] });
    expect((await cancel()).statusCode).toBe(409); expect(cancelEffects).toBe(0);
    broken = false; await eventDue(); expect(await delivery.runOnce()).toEqual(['delivered']);
    expect(sent).toEqual([original.payload, original.payload]); expect(effects).toBe(1);
    expect((await order()).status).toBe('paid_confirmed'); expect(provider.creates).toHaveLength(1);
  });

  it('session/tab/cache loss leaves persisted read-only recovery and business delivery running', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('succeeded');
    await app.security.repository.revoke(owner);
    app.security.limiter.consume = async () => { throw new Error('synthetic Redis loss'); };
    onStore = async () => { throw new Error('store unavailable'); };
    const replica = new PaymentsService(app.orders, provider, origin);
    await new PaymentRecovery(replica).runOnce();
    expect((await latest()).status).toBe('succeeded'); expect((await job()).status).toBe('delivered');
    expect(await worker(async supplied => ({ event_id: supplied.event.event_id, result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: 'Резерв истёк' })).runOnce()).toEqual(['delivered']);
    expect((await order()).status).toBe('requires_review'); expect(provider.creates).toHaveLength(1);
    expect((await review()).json().cases[0].version_id).toBe(version);
    expect((await app.inject({ url: '/api/session/state', headers: { cookie } })).statusCode).toBe(401);
  });

  it('review requires separate operator auth, scopes store, and never returns pending/malformed decisions', async () => {
    expect((await review()).json()).toEqual({ cases: [] });
    expect((await review(cookie)).statusCode).toBe(401); expect((await review(foreignCookie)).statusCode).toBe(401);
    await confirm(); provider.mode = 'lost'; await begin(); await terminal('succeeded'); await app.paymentRecovery.runOnce();
    await worker(async supplied => ({ event_id: supplied.event.event_id, result: 'processed', fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released', reason: 'Недоступен оплаченный резерв' })).runOnce();
    expect((await review()).json().cases).toHaveLength(1);
    expect(await app.reconciliation.repository.review('another-store')).toEqual({ cases: [] });
    const operator = await app.security.repository.authenticate('operator', operatorCookie.split('=')[1]);
    await app.security.repository.revoke(operator); expect((await review()).statusCode).toBe(401);
    expect(await rows('refunds')).toEqual([]);
  });

  it('no payment attempt is unpaid, but still needs a store cancellation acknowledgement', async () => {
    const response = await cancel();
    expect(response.statusCode).toBe(200); expect(response.json().status).toBe('canceled');
    expect((await reserved()).status).toBe('released'); expect(cancelEffects).toBe(1);
    expect(provider.reads).toBe(0); expect(provider.creates).toEqual([]); expect(await rows('reconciliation_jobs')).toEqual([]);
  });

  it('late success after completed unpaid cancellation is retained and ends in terminal staff review', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); const snapshot = await terminal('canceled');
    expect((await cancel()).statusCode).toBe(200); expect((await reserved()).status).toBe('released');
    snapshot.status = 'succeeded'; expect((await notify(snapshot)).statusCode).toBe(202);
    expect(await order()).toMatchObject({ status: 'paid_pending_business', paid_version_id: version });
    const delivery = worker(async supplied => ({ event_id: supplied.event.event_id, result: 'already_processed',
      fulfillment_outcome: 'cannot_fulfill', reservation_status: 'released', reason: 'Оплата после отмены резерва' }));
    expect(await delivery.runOnce()).toEqual(['delivered']);
    expect((await order()).status).toBe('requires_review'); expect((await latest()).status).toBe('succeeded');
    expect((await event()).status).toBe('delivered'); expect((await review()).json().cases[0].reason).toBe('Оплата после отмены резерва');
    expect(await delivery.runOnce()).toEqual([]); expect(await rows('refunds')).toEqual([]);
    expect(provider.creates).toHaveLength(1); expect(cancelEffects).toBe(1);
  });

  it('provider read timeout leaves durable unknown, bounded retry and reserve intact', async () => {
    await confirm(); provider.mode = 'lost'; await begin();
    const release = deferred<void>(); provider.onRead = () => release.promise;
    const service = new ReconciliationService(app.payments, { timeoutMs: 20, leaseMs: 10000, random: () => 0 });
    try {
      await expect(service.beforeCancel(ownerContext(owner), orderId)).rejects.toMatchObject({ code: 'state_conflict' });
      expect((await job()).status).toBe('needs_retry'); expect((await latest()).status).toBe('unknown');
      expect((await reserved()).status).toBe('active'); expect(cancelEffects).toBe(0);
    } finally { release.resolve(); }
    expect(provider.creates).toHaveLength(1);
  });

  it('unresolved cancellation recovery persists exponential retry and its cap across service instances', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); provider.snapshots.clear();
    for (const [index, minimumDelay] of [5000, 10000, 20000, 20000].entries()) {
      const service = new ReconciliationService(new PaymentsService(app.orders, provider, origin), {
        retryMs: 10000, maxRetryMs: 40000, random: () => 0 });
      const start = Date.now();
      await expect(service.beforeCancel(ownerContext(owner), orderId)).rejects.toMatchObject({ code: 'state_conflict' });
      const saved = await job();
      expect(saved).toMatchObject({ status: 'needs_retry', attempts: index + 1 });
      expect(saved.next_at.getTime()).toBeGreaterThanOrEqual(start + minimumDelay);
      expect(saved.next_at.getTime()).toBeLessThanOrEqual(Date.now() + minimumDelay);
      await due();
    }
    expect(provider.reads).toBe(4); expect(provider.creates).toHaveLength(1);
    expect((await latest()).status).toBe('unknown'); expect((await reserved()).status).toBe('active');
  });

});
