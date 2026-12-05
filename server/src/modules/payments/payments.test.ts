import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { PrepareOutput, Product } from '../../generated/store-tools.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { GUEST_COOKIE, type Identity } from '../../platform/security/primitives.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { createExecutorModule } from '../executor/entrypoints.js';
import type { BoundStoreTools } from '../executor/service.js';
import { createSessionsModule } from '../sessions/index.js';
import { createOrdersModule } from '../orders/index.js';
import { ownerContext } from '../orders/repository.js';
import type { RequestPolicy } from '../orders/policy.js';
import type { PaymentAttempt, PaymentSnapshot } from '../payment-provider/index.js';
import { createPaymentsModule, PaymentRecovery, PaymentsService, type CheckoutProvider, type CreateResult } from './index.js';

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
  mode: 'pending' | 'lost' | 'deferred' | 'reject' | 'unknown' = 'pending';
  gate = deferred<CreateResult>();
  onCreate?: (attempt: PaymentAttempt) => Promise<void>;
  onRead?: () => Promise<void>;
  transform?: (snapshot: PaymentSnapshot) => PaymentSnapshot;
  snapshot(attempt: PaymentAttempt): PaymentSnapshot {
    return { providerPaymentId: `payment-${attempt.attemptId}`, correlation: attempt.correlation,
      money: structuredClone(attempt.money), status: 'pending', paymentUrl: 'https://pay.synthetic.invalid/checkout',
      expiresAt: '2100-01-01T00:00:00Z', verification: { method: 'authenticated_read', evidenceRef: ref } };
  }
  async create(attempt: PaymentAttempt): Promise<CreateResult> {
    this.creates.push(structuredClone(attempt));
    await this.onCreate?.(attempt);
    if (this.mode === 'reject') return { kind: 'not_created', proof: { method: 'authenticated_create_rejection', evidenceRef: ref, correlation: attempt.correlation, requestFingerprint: attempt.requestFingerprint } };
    if (this.mode === 'unknown') return { kind: 'unknown' };
    const snapshot = this.snapshot(attempt);
    this.snapshots.set(attempt.correlation, snapshot);
    if (this.mode === 'lost') throw new Error('synthetic lost reply after effect');
    if (this.mode === 'deferred') return this.gate.promise;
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
const post = (body: unknown, identityCookie = cookie, requestOrigin: string | undefined = origin) => app.inject({ method: 'POST', url: `/api/orders/${orderId}/payment`,
  headers: { cookie: identityCookie, ...(requestOrigin ? { origin: requestOrigin } : {}) }, payload: body as any });
async function notify(snapshot: PaymentSnapshot, authentic = true) {
  return app.inject({ method: 'POST', url: '/api/provider/notifications', headers: { 'content-type': 'application/json', ...(authentic ? { 'x-offline-proof': 'synthetic-only' } : {}) },
    payload: JSON.stringify({ ...snapshot, verification: { ...snapshot.verification, method: 'authenticated_callback' } }) });
}
const latest = () => app.payments.repository.locate(app.payments.context, provider.creates.at(-1)!.correlation);
async function succeed() {
  const snapshot = provider.snapshots.get(provider.creates.at(-1)!.correlation)!; snapshot.status = 'succeeded';
  return snapshot;
}
async function due() { await pool.query(`UPDATE reconciliation_jobs SET next_at=clock_timestamp()-interval '1 second' WHERE status IN ('pending','needs_retry')`); }

describe('checkout with PostgreSQL 17 and explicit offline provider (no live MCP evidence)', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `payments_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    provider = new OfflineProvider();
    const options = { pool, storeId: 'store', env: {}, redis: { eval: async () => 1 } };
    app = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [createSessionsModule(options), createExecutorModule(options), createOrdersModule(options), createPaymentsModule({ ...options, provider, autoStart: false, timeoutMs: 100 })]);
    const guest = await app.security.repository.create('guest', 86400, 2592000), stranger = await app.security.repository.create('guest', 86400, 2592000);
    owner = guest.identity; foreign = stranger.identity; cookie = `${GUEST_COOKIE}=${guest.token}`; foreignCookie = `${GUEST_COOKIE}=${stranger.token}`;
    await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid','checksum','1','{}','digest','active')`);
    for (const name of ['get_product', 'prepare_order', 'get_order', 'search_products', 'cancel_order', 'deliver_event']) await pool.query(`INSERT INTO integration_capabilities(integration_version_id,capability,status) VALUES ('integration',$1,'supported')`, [name]);
    store = new Map(); calls = []; onStore = undefined; changedProduct = structuredClone(product);
    app.storeTools = { forAgent: () => bound, forBrowser: () => bound, forMachine: () => bound };
    persistence = new PostgresPersistence(pool); orderId = randomUUID();
    await persistence.createOrder(ownerContext(owner), orderId); version = await seedVersion();
  });
  afterEach(async () => { await app?.close(); await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('requires separate consent, rechecks store then commits Money/key/job before provider I/O; reload/replay reuses link', async () => {
    await expect(begin()).rejects.toMatchObject({ reason: 'confirmation_required' });
    expect(await rows('payment_attempts')).toEqual([]); expect(provider.creates).toEqual([]);
    await confirm(); expect(await rows('payment_attempts')).toEqual([]);
    calls = [];
    provider.onCreate = async request => {
      expect(calls).toEqual(['get_order', 'get_product']);
      const attempts = await rows('payment_attempts');
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ id: request.attemptId, logical_order_id: orderId, order_version_id: version,
        status: 'unknown', expected_minor: '120000', currency: 'RUB', operation_key: 'pay-A', correlation: request.correlation, args_fingerprint: request.requestFingerprint });
      expect(request.money).toEqual({ minor: '120000', currency: 'RUB' });
      expect(await rows('reconciliation_jobs')).toHaveLength(1);
      expect((await rows('orders_decisions'))[0].decision).toBe('confirm');
      // Separate connection can lock the order now: provider is outside SQL.
      await pool.query('SELECT id FROM logical_orders WHERE id=$1 FOR UPDATE NOWAIT', [orderId]);
    };
    const response = await post({ version_id: version, operation_key: 'pay-A' });
    expect(response.statusCode).toBe(200);
    const result = response.json(); expect(result).toMatchObject({ status: 'pending', amount: money(), payment_url: 'https://pay.synthetic.invalid/checkout', version_id: version });
    const before = [...calls];
    const replica = new PaymentsService(app.orders, provider, origin);
    expect(await begin('another-tab-key', version, replica)).toEqual(result);
    expect(await begin()).toEqual(result); expect(calls).toEqual(before); expect(provider.creates).toHaveLength(1);
    expect((await app.inject({ url: `/api/payments/${result.id}`, headers: { cookie } })).json()).toEqual(result);
    const state = (await app.inject({ url: '/api/session/state', headers: { cookie } })).json();
    expect(state.orders[0].attempt).toMatchObject({ id: result.id, status: 'pending', amount: money(), payment_url: result.payment_url });
    expect((await app.inject({ url: `/api/payments/${result.id}`, headers: { cookie: foreignCookie } })).statusCode).toBe(404);
  });

  it.each(['decline', 'expired', 'released', 'price', 'ingredients', 'store-version', 'money', 'inactive', 'intent', 'foreign', 'revoked'])('denies %s before provider effects', async fault => {
    await confirm();
    const snapshot = [...store.values()][0];
    if (fault === 'decline') await app.orders.consent(owner, orderId, version, 'decline', bound);
    if (fault === 'expired') { snapshot.reservation.expires_at = '2000-01-01T00:00:00Z'; await pool.query(`UPDATE reservations SET expires_at='2000-01-01'`); }
    if (fault === 'released') await pool.query(`UPDATE reservations SET status='released'`);
    if (fault === 'price') changedProduct.price = money('61000');
    if (fault === 'ingredients') changedProduct.ingredients = ['сельдерей'];
    if (fault === 'store-version') snapshot.store_version = '2';
    if (fault === 'money') snapshot.total = money('119999');
    if (fault === 'inactive') await pool.query(`UPDATE integration_versions SET status='rejected'`);
    if (fault === 'intent') {
      const order = await persistence.readOrder(ownerContext(owner), orderId);
      await persistence.prepareIntent(ownerContext(owner), orderId, { id: randomUUID(), versionId: version, integrationVersionId: 'integration', tool: 'cancel_order', operationKey: 'cancel', argsFingerprint: 'cancel', scope: 'cancel', mutates: true, revision: order.revision });
    }
    if (fault === 'revoked') await pool.query(`UPDATE guest_sessions SET revoked_at=clock_timestamp() WHERE id=$1`, [owner.sessionId]);
    await expect(fault === 'foreign' ? app.payments.begin(foreign, orderId, { version_id: version, operation_key: 'pay-A' }, bound) : begin()).rejects.toBeDefined();
    expect(provider.creates).toEqual([]); expect(await rows('payment_attempts')).toEqual([]); expect(await rows('outbox')).toEqual([]);
  });

  it.each(['decline', 'edit', 'intent', 'reserve'])('fences a %s racing get_order, without HTTP create', async fault => {
    await confirm(); const entered = deferred<void>(), release = deferred<void>();
    onStore = async () => { entered.resolve(); await release.promise; };
    const work = begin(); await entered.promise;
    if (fault === 'decline') await app.orders.consent(owner, orderId, version, 'decline', bound);
    if (fault === 'edit') await seedVersion();
    if (fault === 'intent') {
      const order = await persistence.readOrder(ownerContext(owner), orderId);
      await persistence.prepareIntent(ownerContext(owner), orderId, { id: randomUUID(), versionId: version, integrationVersionId: 'integration', tool: 'cancel_order', operationKey: 'cancel', argsFingerprint: 'cancel', scope: 'cancel', mutates: true, revision: order.revision });
    }
    if (fault === 'reserve') await pool.query(`UPDATE reservations SET status='released' WHERE order_version_id=$1`, [version]);
    release.resolve(); await expect(work).rejects.toBeDefined();
    expect(provider.creates).toHaveLength(0); expect(await rows('payment_attempts')).toEqual([]);
  });

  it('rechecks consent under the final insertion lock after completed external validation', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    await app.orders.consent(owner, orderId, version, 'decline', bound);
    await expect(app.payments.repository.begin(owner, saved, { version_id: version, operation_key: 'late' })).rejects.toMatchObject({ code: 'stale_version' });
    expect(await rows('payment_attempts')).toEqual([]); expect(provider.creates).toEqual([]);
  });

  it.each(['proof', 'cart', 'integration', 'reserve', 'session', 'fingerprint', 'money'])('final locked insertion also rejects changed %s after get_order', async fault => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    if (fault === 'proof') await pool.query(`UPDATE orders_version_proofs SET checkout_block='changed' WHERE version_id=$1`, [version]);
    if (fault === 'cart') await pool.query(`UPDATE orders_version_proofs SET cart_id=(SELECT id FROM carts WHERE principal_id=$1 LIMIT 1),cart_revision=999 WHERE version_id=$2`, [owner.principalId, version]);
    if (fault === 'integration') await pool.query(`UPDATE integration_versions SET status='rejected'`);
    if (fault === 'reserve') await pool.query(`UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second'`);
    if (fault === 'session') await pool.query(`UPDATE guest_sessions SET revoked_at=clock_timestamp() WHERE id=$1`, [owner.sessionId]);
    if (fault === 'fingerprint') saved.fingerprint = 'substituted';
    if (fault === 'money') saved.snapshot.total = money('1');
    await expect(app.payments.repository.begin(owner, saved, { version_id: version, operation_key: 'late' })).rejects.toBeDefined();
    expect(await rows('payment_attempts')).toEqual([]); expect(await rows('reconciliation_jobs')).toEqual([]);
    expect(provider.creates).toEqual([]);
  });

  it('final dispatch refuses an edited card and an interrupted attempt remains durable unknown', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const begun = await app.payments.repository.begin(owner, saved, { version_id: version, operation_key: 'crash' });
    if (!begun.inserted) throw new Error('expected initial dispatch claim');
    const { row, claim } = begun;
    await seedVersion();
    await expect(app.payments.repository.dispatch(owner, saved, row.id, claim)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await app.payments.repository.interrupted(app.payments.context, orderId, row.id, claim)).status).toBe('unknown');
    expect(provider.creates).toEqual([]); expect(await rows('reconciliation_jobs')).toHaveLength(1);
  });

  it.each(['session', 'reserve', 'integration', 'decline'])('final dispatch rejects %s changes after the attempt committed', async fault => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const repo = app.payments.repository;
    const begun = await repo.begin(owner, saved, { version_id: version, operation_key: 'paused-send' });
    if (!begun.inserted) throw new Error('expected initial dispatch claim');
    const { row, claim } = begun;
    if (fault === 'session') await pool.query(`UPDATE guest_sessions SET revoked_at=clock_timestamp() WHERE id=$1`, [owner.sessionId]);
    if (fault === 'reserve') await pool.query(`UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE order_version_id=$1`, [version]);
    if (fault === 'integration') await pool.query(`UPDATE integration_versions SET status='rejected' WHERE id='integration'`);
    if (fault === 'decline') await app.orders.consent(owner, orderId, version, 'decline', bound);
    const expected = fault === 'session' ? { code: 'unauthenticated' }
      : fault === 'reserve' ? { code: 'reservation_invalid' }
      : fault === 'integration' ? { code: 'dependency_unavailable', reason: 'integration_inactive' }
      : { code: 'stale_version' };
    await expect(repo.dispatch(owner, saved, row.id, claim)).rejects.toMatchObject(expected);
    expect((await rows('payments_requests'))[0]).toMatchObject({ dispatched: false, dispatch_fence: '0' });
    expect((await repo.interrupted(app.payments.context, orderId, row.id, claim)).status).toBe('unknown');
    expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'pending', lease_until: null });
    expect(provider.creates).toEqual([]); expect(await rows('outbox')).toEqual([]);
    // Neither another key nor a valid guest replay may authorize a second send.
    if (fault !== 'session') expect((await begin('another-tab')).id).toBe(row.id);
    else await expect(begin('another-tab')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(provider.creates).toEqual([]);
  });

  it('dispatch authorization is one use and create results require its persisted fence', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const repo = app.payments.repository, ctx = app.payments.context;
    const begun = await repo.begin(owner, saved, { version_id: version, operation_key: 'one-send' });
    if (!begun.inserted) throw new Error('expected initial dispatch claim');
    const { row, claim } = begun;
    const snapshot = { ...provider.snapshot(repo.request(row)), status: 'succeeded' as const };
    await expect(repo.apply(ctx, row.id, orderId, { kind: 'snapshot', snapshot }, { kind: 'create', fence: '0' }))
      .rejects.toMatchObject({ code: 'state_conflict' });
    expect((await rows('payment_attempts'))[0].status).toBe('created');
    const sent = await repo.dispatch(owner, saved, row.id, claim);
    await expect(repo.dispatch(owner, saved, row.id, claim)).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(repo.apply(ctx, row.id, orderId, { kind: 'snapshot', snapshot }, { kind: 'create', fence: '0' }))
      .rejects.toMatchObject({ code: 'state_conflict' });
    expect((await rows('payment_attempts'))[0].status).toBe('unknown');
    expect((await persistence.readOrder(ownerContext(owner), orderId)).paid_version_id).toBeNull();
    expect(await rows('outbox')).toEqual([]);
    // A newer recovery token does not revoke the already committed single send.
    const [lease] = await repo.claim(ctx, 1, 30000);
    expect(lease.leaseToken).not.toBe(sent.dispatch_fence);
    const result = await provider.create(repo.request(sent));
    await repo.apply(ctx, row.id, orderId, result, { kind: 'create', fence: sent.dispatch_fence });
    expect(provider.creates).toHaveLength(1);
    expect((await rows('payment_attempts'))[0].status).toBe('pending');
    await repo.apply(ctx, row.id, orderId, { kind: 'snapshot', snapshot }, { kind: 'create', fence: sent.dispatch_fence });
    expect((await rows('payment_attempts'))[0].status).toBe('succeeded'); expect(await rows('outbox')).toHaveLength(1);
  });

  it('A lost reply → confirm B → denied begin → late success preserves current B and paid/reserve/outbox A, one effect', async () => {
    await confirm(); provider.mode = 'lost';
    const attempt = await begin(); expect(attempt.status).toBe('unknown');
    const a = version, reserveA = [...store.values()][0].reservation;
    const b = await seedVersion(); await confirm(b);
    await expect(begin('pay-B', b)).rejects.toMatchObject({ code: 'state_conflict' });
    const snapshot = await succeed();
    // Store outage cannot stop financial settlement of the original version.
    onStore = async () => { throw new Error('store unavailable'); };
    const response = await notify(snapshot); expect(response.statusCode).toBe(202);
    const order = await persistence.readOrder(ownerContext(owner), orderId);
    expect(order).toMatchObject({ current_version_id: b, paid_version_id: a, status: 'paid_pending_business' });
    expect((await latest()).status).toBe('succeeded');
    const events = await rows('outbox'); expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ type: 'payment.succeeded', order_version_id: a,
      external_order_id: [...store.values()][0].external_order_id, payment_id: snapshot.providerPaymentId, amount: money() });
    expect((await pool.query('SELECT * FROM reservations WHERE order_version_id=$1', [a])).rows[0]).toMatchObject({ reservation_id: reserveA.reservation_id, status: 'active' });
    const state = (await app.inject({ url: '/api/session/state', headers: { cookie } })).json();
    expect(state.orders[0]).toMatchObject({ current_version_id: b, paid_version_id: a, snapshot: { version_id: b }, paid_snapshot: { version_id: a, reservation: reserveA } });
    expect(provider.creates).toHaveLength(1);
    expect((await notify(snapshot)).statusCode).toBe(202); expect(await rows('outbox')).toHaveLength(1);
    await expect(begin('bypass-key', b)).rejects.toBeDefined(); expect(provider.creates).toHaveLength(1);
  });

  it('real PG uniqueness rejects conflicting reserve reprepare before store HTTP and survives refund', async () => {
    await confirm(); await begin();
    const order = await persistence.readOrder(ownerContext(owner), orderId), before = [...calls];
    await expect(persistence.prepareIntent(ownerContext(owner), orderId, { id: randomUUID(), versionId: version, reservationVersionId: version,
      integrationVersionId: 'integration', tool: 'prepare_order', operationKey: 'reprepare', argsFingerprint: 'different', scope: 'reprepare', mutates: true, revision: order.revision })).rejects.toMatchObject({ code: 'state_conflict' });
    expect(calls).toEqual(before);
    await notify(await succeed()); const row = await latest();
    await persistence.applyVerifiedRefund(app.payments.context, orderId, { id: randomUUID(), attemptId: row.id, providerRefundId: 'external-refund', amount: money(), status: 'succeeded', evidenceRef: ref });
    const b = await seedVersion(); await confirm(b);
    await expect(begin('pay-B', b)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(provider.creates).toHaveLength(1); expect((await latest()).status).toBe('succeeded');
  });

  it('recovers unknown after restart with an authenticated read, even after guest expiry/Redis/store outage; never recreates', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); await succeed();
    await pool.query(`UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 second'`);
    onStore = async () => { throw new Error('store unavailable'); };
    const restart = new PaymentsService(app.orders, provider, origin);
    await new PaymentRecovery(restart).runOnce();
    expect((await latest()).status).toBe('succeeded'); expect(await rows('outbox')).toHaveLength(1);
    expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'delivered', result: { verified: true } });
    expect(provider.reads).toBe(1); expect(provider.creates).toHaveLength(1);
  });

  it('crash between persistence and send becomes unknown with a durable unresolved job, never a blind replay', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const begun = await app.payments.repository.begin(owner, saved, { version_id: version, operation_key: 'crash' });
    if (!begun.inserted) throw new Error('expected initial dispatch claim');
    const { row, claim } = begun;
    // Controlled database time: no wall-clock sleep and no recovery takeover yet.
    await pool.query(`UPDATE reconciliation_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [claim.id]);
    const restart = new PaymentsService(app.orders, provider, origin), repo = restart.repository;
    await expect(repo.dispatch(owner, saved, row.id, claim)).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await repo.interrupted(restart.context, orderId, row.id, claim)).status).toBe('created');
    expect((await rows('payments_requests'))[0]).toMatchObject({ dispatched: false, dispatch_fence: '0' });
    await new PaymentRecovery(restart).runOnce();
    expect((await rows('payment_attempts'))[0].status).toBe('unknown');
    expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'needs_retry', lease_token: '2', attempts: 1 });
    expect(provider.creates).toHaveLength(0); expect(provider.reads).toBe(1);
    await due(); await app.paymentRecovery.runOnce(); expect(provider.creates).toHaveLength(0);
    expect((await begin('new-key')).id).toBe(row.id);
    const b = await seedVersion(); await confirm(b);
    await expect(begin('pay-B', b)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(await rows('payment_attempts')).toHaveLength(1); expect(await rows('outbox')).toEqual([]);
  });

  it('recovery between committed begin and dispatch cannot steal the active send across replicas', async () => {
    await confirm();
    const entered = deferred<void>(), release = deferred<void>();
    const repo = app.payments.repository, dispatch = repo.dispatch.bind(repo);
    repo.dispatch = async (...args) => {
      entered.resolve(); await release.promise;
      return dispatch(...args);
    };
    const work = begin();
    try {
      await entered.promise;
      const [attempt] = await rows('payment_attempts');
      expect(attempt.status).toBe('created');
      const [job] = await rows('reconciliation_jobs');
      expect(job).toMatchObject({ status: 'processing', lease_token: '1', attempts: 0 });
      const replica = new PaymentsService(app.orders, provider, origin);
      await new PaymentRecovery(replica).runOnce();
      expect((await rows('payment_attempts'))[0].status).toBe('created');
      expect(await rows('reconciliation_jobs')).toEqual([job]);
      expect(provider.reads).toBe(0); expect(provider.creates).toHaveLength(0);
      expect((await begin('other-tab', version, replica)).id).toBe(attempt.id);
    } finally { release.resolve(); await work; }
    expect((await work).status).toBe('pending');
    expect(provider.creates).toHaveLength(1);
    expect((await begin('reload')).id).toBe(provider.creates[0].attemptId);
    expect(provider.creates).toHaveLength(1);
  });

  it('reclaimed initial lease fences an old dispatch even while the attempt is still created', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const begun = await app.payments.repository.begin(owner, saved, { version_id: version, operation_key: 'crash' });
    if (!begun.inserted) throw new Error('expected initial dispatch claim');
    const { row, claim } = begun;
    await pool.query(`UPDATE reconciliation_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [claim.id]);
    const restart = new PaymentsService(app.orders, provider, origin), repo = restart.repository, ctx = restart.context;
    const [fresh] = await repo.claim(ctx, 1, 30000);
    expect(fresh.id).toBe(claim.id); expect(fresh.leaseToken).toBe('2');
    const [job] = await rows('reconciliation_jobs');
    // Restoring the old owner's local deadline cannot bypass the DB fence.
    const stale = { ...claim, leaseUntil: fresh.leaseUntil };
    await expect(repo.dispatch(owner, saved, row.id, stale)).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await repo.interrupted(ctx, orderId, row.id, stale)).status).toBe('created');
    expect(await rows('reconciliation_jobs')).toEqual([job]);
    expect((await rows('payments_requests'))[0]).toMatchObject({ dispatched: false, dispatch_fence: '0' });
    const recovered = await repo.prepareRecovery(ctx, fresh);
    expect(recovered.status).toBe('unknown');
    expect(await provider.read(repo.request(recovered))).toBeNull();
    await repo.finishRecovery(ctx, fresh, false, 1);
    await expect(repo.dispatch(owner, saved, row.id, stale)).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'needs_retry', lease_token: '2' });
    expect(provider.creates).toHaveLength(0); expect(provider.reads).toBe(1);
  });

  it('lease expiry during dispatch rolls back send authorization and uncertainty together', async () => {
    await confirm(); const saved = await app.orders.revalidate(owner, orderId, version, bound);
    const repo = app.payments.repository;
    const begun = await repo.begin(owner, saved, { version_id: version, operation_key: 'expiry' });
    if (!begun.inserted) throw new Error('expected initial dispatch claim');
    const { row, claim } = begun, [job] = await rows('reconciliation_jobs');
    // Move the deadline inside the transaction, after its first lease check.
    await pool.query(`CREATE FUNCTION payments_test_expire_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE reconciliation_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE payment_attempt_id=NEW.attempt_id;
        RETURN NEW;
      END $$;
      CREATE TRIGGER payments_test_expire_dispatch BEFORE UPDATE ON payments_requests
        FOR EACH ROW WHEN (NEW.dispatched AND NOT OLD.dispatched) EXECUTE FUNCTION payments_test_expire_dispatch()`);
    await expect(repo.dispatch(owner, saved, row.id, claim)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(await rows('reconciliation_jobs')).toEqual([job]);
    expect((await rows('payment_attempts'))[0].status).toBe('created');
    expect((await rows('payments_requests'))[0]).toMatchObject({ dispatched: false, dispatch_fence: '0' });
    expect(provider.creates).toHaveLength(0); expect(await rows('outbox')).toEqual([]);
    await pool.query('DROP TRIGGER payments_test_expire_dispatch ON payments_requests');
    expect((await repo.interrupted(app.payments.context, orderId, row.id, claim)).status).toBe('unknown');
    expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'pending', lease_until: null });
  });

  it('a delayed begin cannot interrupt or release recovery owned by a newer replica claim', async () => {
    await confirm();
    const entered = deferred<void>(), release = deferred<void>(), reading = deferred<void>(), finishRead = deferred<void>();
    const repo = app.payments.repository, dispatch = repo.dispatch.bind(repo);
    repo.dispatch = async (...args) => { entered.resolve(); await release.promise; return dispatch(...args); };
    const work = begin(); let recovery: Promise<void> | undefined;
    try {
      await entered.promise;
      await pool.query(`UPDATE reconciliation_jobs SET lease_until=clock_timestamp()-interval '1 second'`);
      provider.onRead = async () => { reading.resolve(); await finishRead.promise; };
      const restart = new PaymentsService(app.orders, provider, origin);
      recovery = new PaymentRecovery(restart).runOnce();
      await reading.promise;
      const [job] = await rows('reconciliation_jobs');
      expect(job).toMatchObject({ status: 'processing', lease_token: '2' });
      release.resolve();
      expect((await work).status).toBe('unknown');
      expect(await rows('reconciliation_jobs')).toEqual([job]);
      expect(provider.creates).toHaveLength(0);
    } finally { release.resolve(); finishRead.resolve(); await work; await recovery; }
    expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'needs_retry', lease_token: '2' });
    expect((await rows('payments_requests'))[0].dispatched).toBe(false);
    expect((await begin('new-key')).status).toBe('unknown'); expect(provider.creates).toHaveLength(0);
  });

  it('recovery after dispatch commit cannot revoke the one send; a lost reply stays unknown until verified read', async () => {
    await confirm(); provider.mode = 'lost';
    const entered = deferred<void>(), release = deferred<void>();
    const repo = app.payments.repository, dispatch = repo.dispatch.bind(repo);
    repo.dispatch = async (...args) => {
      const sent = await dispatch(...args);
      entered.resolve(); await release.promise;
      return sent;
    };
    const work = begin();
    try {
      await entered.promise;
      expect((await rows('payment_attempts'))[0].status).toBe('unknown');
      expect((await rows('payments_requests'))[0]).toMatchObject({ dispatched: true, dispatch_fence: '1' });
      expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'pending', lease_until: null });
      await new PaymentRecovery(new PaymentsService(app.orders, provider, origin)).runOnce();
      expect((await rows('reconciliation_jobs'))[0]).toMatchObject({ status: 'needs_retry', lease_token: '2' });
      expect(provider.creates).toHaveLength(0); expect(provider.reads).toBe(1);
    } finally { release.resolve(); await work; }
    expect((await work).status).toBe('unknown'); expect(provider.creates).toHaveLength(1);
    expect((await begin('new-key')).id).toBe((await work).id); expect(provider.creates).toHaveLength(1);
    await succeed(); await due(); await app.paymentRecovery.runOnce();
    expect((await latest()).status).toBe('succeeded'); expect(await rows('outbox')).toHaveLength(1);
    expect((await rows('reconciliation_jobs'))[0].status).toBe('delivered');
    expect(provider.creates).toHaveLength(1); expect(provider.reads).toBe(2);
  });

  it('timeout keeps unknown and applies the original late create success after an edit without a resend', async () => {
    await confirm(); provider.mode = 'deferred';
    const result = await begin(); expect(result.status).toBe('unknown');
    const b = await seedVersion(); await confirm(b);
    await expect(begin('pay-B', b)).rejects.toBeDefined();
    const snapshot = await succeed(); provider.gate.resolve({ kind: 'snapshot', snapshot });
    await expect.poll(async () => (await latest()).status).toBe('succeeded');
    expect(await persistence.readOrder(ownerContext(owner), orderId)).toMatchObject({ current_version_id: b, paid_version_id: version });
    expect(await rows('outbox')).toHaveLength(1); expect(provider.creates).toHaveLength(1);
  });

  it('concurrent tabs and a fresh service instance authorize one provider create', async () => {
    await confirm();
    const replica = new PaymentsService(app.orders, provider, origin);
    const outcomes = await Promise.allSettled([begin(), begin('tab-B', version, replica), begin('tab-C')]);
    expect(outcomes.some(result => result.status === 'fulfilled')).toBe(true);
    expect(await rows('payment_attempts')).toHaveLength(1); expect(await rows('reconciliation_jobs')).toHaveLength(1);
    expect(provider.creates).toHaveLength(1);
    expect((await begin('reload')).id).toBe((await rows('payment_attempts'))[0].id);
  });

  it.each(['fake', 'id', 'correlation', 'minor', 'currency', 'status', 'method', 'url'])('rejects %s callback without financial state and records mismatches', async fault => {
    await confirm(); await begin(); const snapshot = structuredClone(await succeed());
    if (fault === 'id') snapshot.providerPaymentId = 'other-id';
    if (fault === 'correlation') snapshot.correlation = 'other-correlation';
    if (fault === 'minor') snapshot.money.minor = '120001';
    if (fault === 'currency') snapshot.money.currency = 'USD';
    if (fault === 'status') (snapshot as any).status = 'paid';
    if (fault === 'method') snapshot.verification.evidenceRef = 'model-says-paid';
    if (fault === 'url') snapshot.paymentUrl = 'http://pay.synthetic.invalid/unsafe';
    const response = await notify(snapshot, fault !== 'fake');
    expect(response.statusCode).not.toBe(202);
    expect((await latest()).status).toBe('pending'); expect(await rows('outbox')).toEqual([]);
    expect((await persistence.readOrder(ownerContext(owner), orderId)).paid_version_id).toBeNull();
    if (!['fake', 'correlation'].includes(fault)) expect(await rows('payments_incidents')).toHaveLength(1);
  });

  it.each(['http:', 'https://evil.invalid/pay', 'https://user@pay.synthetic.invalid/pay'])('rejects unsafe create URL %s and keeps unknown', async url => {
    await confirm(); provider.transform = snapshot => ({ ...snapshot, paymentUrl: url });
    expect((await begin()).status).toBe('unknown');
    expect((await latest()).provider_payment_id).toBeNull(); expect(await rows('payments_incidents')).toHaveLength(1);
    expect(await rows('outbox')).toEqual([]);
  });

  it('requires proven terminal rejection or authenticated cancellation before a new key and full revalidation', async () => {
    await confirm(); provider.mode = 'reject';
    expect((await begin()).status).toBe('failed_to_create');
    expect((await begin()).status).toBe('failed_to_create'); expect(provider.creates).toHaveLength(1);
    provider.mode = 'pending'; calls = [];
    expect((await begin('new-key')).status).toBe('pending'); expect(calls).toEqual(['get_order', 'get_product']);
    const snapshot = provider.snapshots.get(provider.creates.at(-1)!.correlation)!; snapshot.status = 'canceled';
    expect((await notify(snapshot)).statusCode).toBe(202);
    await app.orders.consent(owner, orderId, version, 'decline', bound);
    await expect(begin('third-key')).rejects.toMatchObject({ reason: 'confirmation_required' });
    expect(provider.creates).toHaveLength(2);
    await confirm(); expect((await begin('third-key')).status).toBe('pending'); expect(provider.creates).toHaveLength(3);
  });

  it.each(['price', 'expired', 'store-version'])('proven non-creation still requires a new card and consent after %s drift', async fault => {
    await confirm(); provider.mode = 'reject';
    expect((await begin()).status).toBe('failed_to_create');
    provider.mode = 'pending';
    if (fault === 'price') changedProduct.price = money('61000');
    if (fault === 'expired') {
      [...store.values()][0].reservation.expires_at = '2000-01-01T00:00:00Z';
      await pool.query(`UPDATE reservations SET expires_at='2000-01-01' WHERE order_version_id=$1`, [version]);
    }
    if (fault === 'store-version') [...store.values()][0].store_version = '2';
    await expect(begin('retry-key')).rejects.toMatchObject({ reason: fault === 'price' ? 'price_changed' : 'store_changed' });
    expect(provider.creates).toHaveLength(1); expect(await rows('payment_attempts')).toHaveLength(1);
    expect((await rows('payment_attempts'))[0].status).toBe('failed_to_create');
    expect((await rows('orders_version_proofs'))[0].checkout_block).toBeTruthy();
    // Restoring the upstream data cannot silently restore the old consent/card.
    changedProduct = structuredClone(product);
    [...store.values()][0].store_version = '1';
    [...store.values()][0].reservation.expires_at = '2100-01-01T00:00:00Z';
    await pool.query(`UPDATE reservations SET expires_at='2100-01-01' WHERE order_version_id=$1`, [version]);
    await expect(begin('retry-key')).rejects.toMatchObject({ reason: 'reprepare_required' });
    expect(provider.creates).toHaveLength(1); expect(await rows('outbox')).toEqual([]);
  });

  it('rolls back succeeded, paid_version and outbox together when enqueue fails; retry repairs one bundle', async () => {
    await confirm(); await begin(); const snapshot = await succeed();
    await pool.query(`CREATE FUNCTION payments_test_outbox_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER payments_test_outbox_fail BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION payments_test_outbox_fail()`);
    expect((await notify(snapshot)).statusCode).not.toBe(202);
    expect((await latest()).status).toBe('pending'); expect(await rows('outbox')).toEqual([]);
    expect((await persistence.readOrder(ownerContext(owner), orderId)).paid_version_id).toBeNull();
    await pool.query('DROP TRIGGER payments_test_outbox_fail ON outbox');
    expect((await notify(snapshot)).statusCode).toBe(202); expect(await rows('outbox')).toHaveLength(1);
  });

  it('settlement and duplicate callbacks racing a read/edit produce one original-version outbox', async () => {
    await confirm(); await begin(); const snapshot = await succeed();
    const outcomes = await Promise.allSettled([notify(snapshot), notify(snapshot), app.paymentRecovery.runOnce(), seedVersion()]);
    expect(outcomes.every(outcome => outcome.status === 'fulfilled')).toBe(true);
    expect((await latest()).status).toBe('succeeded'); expect(await rows('outbox')).toHaveLength(1);
    expect((await persistence.readOrder(ownerContext(owner), orderId)).paid_version_id).toBe(version);
    expect(provider.creates).toHaveLength(1);
    // A delayed pending read/reply cannot downgrade success.
    const pending = { ...snapshot, status: 'pending' as const };
    expect((await notify(pending)).statusCode).toBe(202); expect((await latest()).status).toBe('succeeded');
  });

  it('late verified success survives an expired reserve and a store outage without pretending business completion', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); const snapshot = await succeed();
    await pool.query(`UPDATE reservations SET status='expired',expires_at=clock_timestamp()-interval '1 second'`);
    const before = [...calls]; onStore = async () => { throw new Error('store outage'); };
    expect((await notify(snapshot)).statusCode).toBe(202); expect(calls).toEqual(before);
    expect((await latest()).status).toBe('succeeded');
    expect(await persistence.readOrder(ownerContext(owner), orderId)).toMatchObject({ paid_version_id: version, status: 'paid_pending_business' });
    expect((await rows('reservations'))[0].status).toBe('expired');
    expect((await rows('outbox'))[0]).toMatchObject({ order_version_id: version, status: 'pending', ack: null });
    expect(provider.creates).toHaveLength(1);
  });

  it('expired recovery lease cannot apply a stale result or finish its successor job', async () => {
    await confirm(); provider.mode = 'lost'; await begin(); await succeed();
    const repo = app.payments.repository, ctx = app.payments.context;
    const [old] = await repo.claim(ctx, 1, 30000); const row = await repo.prepareRecovery(ctx, old);
    await pool.query(`UPDATE reconciliation_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [old.id]);
    const [fresh] = await repo.claim(ctx, 1, 30000);
    expect(BigInt(fresh.leaseToken)).toBeGreaterThan(BigInt(old.leaseToken));
    const snapshot = await provider.read(repo.request(row));
    await expect(repo.apply(ctx, row.id, orderId, { kind: 'snapshot', snapshot: snapshot! }, { kind: 'read', lease: old })).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await latest()).status).toBe('unknown'); expect(await rows('outbox')).toEqual([]);
    await expect(repo.finishRecovery(ctx, old, true, 1)).rejects.toBeDefined();
    await repo.apply(ctx, row.id, orderId, { kind: 'snapshot', snapshot: snapshot! }, { kind: 'read', lease: fresh });
    await repo.finishRecovery(ctx, fresh, true, 1);
    expect((await latest()).status).toBe('succeeded'); expect(await rows('outbox')).toHaveLength(1);
  });

  it.each(['id', 'correlation', 'minor', 'currency', 'status', 'method'])('authenticated read rejects mismatched %s and leaves the job retryable', async fault => {
    await confirm(); await begin(); await succeed();
    provider.transform = snapshot => {
      if (fault === 'id') snapshot.providerPaymentId = 'wrong-payment';
      if (fault === 'correlation') snapshot.correlation = 'wrong-correlation';
      if (fault === 'minor') snapshot.money.minor = '120001';
      if (fault === 'currency') snapshot.money.currency = 'USD';
      if (fault === 'status') (snapshot as any).status = 'paid';
      if (fault === 'method') snapshot.verification.method = 'authenticated_callback';
      return snapshot;
    };
    await app.paymentRecovery.runOnce();
    expect((await latest()).status).toBe('pending'); expect(await rows('outbox')).toEqual([]);
    expect((await rows('reconciliation_jobs'))[0].status).toBe('needs_retry');
    expect(await rows('payments_incidents')).toHaveLength(1); expect(provider.creates).toHaveLength(1);
  });

  it('rejects an unbound absence/rejection proof and cannot release the unknown barrier with a new key', async () => {
    await confirm();
    provider.create = async attempt => {
      provider.creates.push(attempt);
      return { kind: 'not_created', proof: { method: 'authenticated_create_rejection', evidenceRef: ref,
        correlation: attempt.correlation, requestFingerprint: 'changed-fingerprint' } };
    };
    const attempt = await begin(); expect(attempt.status).toBe('unknown');
    expect((await begin('new-key')).id).toBe(attempt.id); expect(provider.creates).toHaveLength(1);
    expect(await rows('payments_incidents')).toHaveLength(1);
    await app.paymentRecovery.runOnce();
    expect((await latest()).status).toBe('unknown'); expect((await rows('reconciliation_jobs'))[0].status).toBe('needs_retry');
  });

  it('preserves bounded original notification bytes; cookies and oversized callbacks grant no financial authority', async () => {
    await confirm(); await begin(); const snapshot = await succeed();
    const raw = `  ${JSON.stringify({ ...snapshot, verification: { method: 'authenticated_callback', evidenceRef: ref } }, null, 2)}\n`;
    const original = provider.notification.bind(provider);
    let received: Uint8Array | undefined;
    provider.notification = async (bytes, headers) => { received = bytes; return original(bytes, headers); };
    const fake = await app.inject({ method: 'POST', url: '/api/provider/notifications', headers: { cookie, 'content-type': 'application/json' }, payload: raw });
    expect(fake.statusCode).not.toBe(202); expect(Buffer.from(received!)).toEqual(Buffer.from(raw));
    expect((await latest()).status).toBe('pending');
    const oversized = await app.inject({ method: 'POST', url: '/api/provider/notifications', headers: { 'content-type': 'application/json', 'x-offline-proof': 'synthetic-only' }, payload: 'x'.repeat(65537) });
    expect(oversized.statusCode).toBe(413); expect(await rows('outbox')).toEqual([]);
  });

  it('unresolved jobs back off durably with a capped delay and never retry create', async () => {
    await confirm(); provider.mode = 'unknown'; await begin();
    const worker = new PaymentRecovery(app.payments, { retryMs: 2000, maxRetryMs: 4000, random: () => 0 });
    const before = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    await worker.runOnce();
    const [job] = await rows('reconciliation_jobs');
    expect(job.status).toBe('needs_retry'); expect(job.attempts).toBe(1);
    const now = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    expect(job.next_at.getTime()).toBeGreaterThanOrEqual(before + 1000); expect(job.next_at.getTime()).toBeLessThanOrEqual(now + 1000);
    await pool.query(`UPDATE reconciliation_jobs SET attempts=30,next_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [job.id]);
    const beforeCapped = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    await worker.runOnce();
    const [again] = await rows('reconciliation_jobs');
    const later = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    expect(again.status).toBe('needs_retry'); expect(again.attempts).toBe(31);
    expect(again.next_at.getTime()).toBeGreaterThanOrEqual(beforeCapped + 2000); expect(again.next_at.getTime()).toBeLessThanOrEqual(later + 2000);
    expect(provider.creates).toHaveLength(1); expect((await latest()).status).toBe('unknown');
  });

  it('rejects client Money/status/identity, foreign origin and foreign owner on the HTTP boundary', async () => {
    await confirm();
    expect((await post({ version_id: version, operation_key: 'key', amount: money(), status: 'succeeded' })).statusCode).toBe(400);
    expect((await post({ version_id: version, operation_key: 'key' }, foreignCookie)).statusCode).toBe(404);
    expect((await post({ version_id: version, operation_key: 'key' }, cookie, 'https://evil.invalid')).statusCode).toBe(403);
    expect(provider.creates).toEqual([]); expect(await rows('payment_attempts')).toEqual([]);
  });

  it('production default stays fail-closed despite test profile environment and does not persist attempts', async () => {
    await confirm();
    const options = { pool, storeId: 'store', env: { PAYMENT_PROFILE: 'test', PAYMENT_MCP_URL: 'https://fake.invalid' }, redis: { eval: async () => 1 } };
    // Sessions is discovered after payments by the production module loader.
    const liveApp = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [createOrdersModule(options), createPaymentsModule({ ...options, autoStart: false }), createSessionsModule(options)]);
    try {
      const response = await liveApp.inject({ method: 'POST', url: `/api/orders/${orderId}/payment`, headers: { cookie, origin }, payload: { version_id: version, operation_key: 'live' } });
      expect(response.statusCode).toBe(503); expect(await rows('payment_attempts')).toEqual([]);
      const state = (await liveApp.inject({ url: '/api/session/state', headers: { cookie } })).json();
      expect(state.capabilities).toMatchObject({ checkout_available: false, checkout_reason: 'payment_contract_unverified' });
      expect((await liveApp.inject({ method: 'POST', url: '/api/provider/notifications', headers: { 'content-type': 'application/json' }, payload: '{"status":"succeeded"}' })).statusCode).not.toBe(202);
    } finally { await liveApp.close(); }
    expect(provider.creates).toEqual([]);
  });
});
