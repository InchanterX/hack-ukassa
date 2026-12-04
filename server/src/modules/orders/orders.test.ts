import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { Product } from '../../generated/store-tools.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { GUEST_COOKIE, type Identity } from '../../platform/security/primitives.js';
import { PostgresOrdersPolicy } from '../executor/orders-policy.js';
import { executionFingerprint, type CartOrigin, type PolicyRequest } from '../executor/policy.js';
import { createExecutorModule } from '../executor/entrypoints.js';
import type { BoundStoreTools } from '../executor/service.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { createSessionsModule } from '../sessions/index.js';
import { createOrdersModule } from './index.js';
import type { OrdersService, OrdersTools } from './service.js';
import { ownerContext, type Preparation } from './repository.js';
import type { RequestPolicy } from './policy.js';

const origin = 'https://app.test';
const money = (minor: string) => ({ minor, currency: 'RUB' });
const products = (): Product[] => [
  { product_id: 'soup', name: 'Овощной суп', price: money('40000'), availability: 'available', ingredients: ['картофель', 'морковь'], url: 'https://store.invalid/soup' },
  { product_id: 'mors', name: 'Морс', price: money('20000'), availability: 'available', ingredients: ['вода', 'клюква'], url: 'https://store.invalid/mors' },
];
const policy = (): RequestPolicy => ({ items: [{ product_id: 'soup', quantity: 2 }, { product_id: 'mors', quantity: 3 }],
  excluded_ingredients: ['сельдерей'], fulfillment: { method: 'delivery', details: { address: 'Тестовая 1' } }, budget: money('180000') });
const attemptInput = (versionId: string, key = 'payment-A') => ({ id: randomUUID(), versionId, provider: 'synthetic', operationKey: key, correlation: key, argsFingerprint: key, minimumReserveMs: 1000 });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
let app: FastifyInstance, service: OrdersService, owner: Identity, strangerOwner: Identity, cookie: string, otherCookie: string;
let cartId: string, selected: { selected_snapshot_id: string; quantity: number }[], currentProducts: Product[], storeOrder: any;
let calls: string[], effects: number, beforePrepare: (() => Promise<void>) | undefined, beforeRead: (() => Promise<void>) | undefined;
let total: string, expiry: string;
let policyAuthority: PostgresOrdersPolicy, persistence: PostgresPersistence;

// External tool seam only. Intent preparation/completion, version persistence,
// financial guards and every transaction run against the production PG classes.
function bound(identity = owner, cart?: CartOrigin): BoundStoreTools {
  return { async execute(tool, input) {
    calls.push(tool); const args = input as any;
    if (tool === 'get_product') return { product: structuredClone(currentProducts.find(p => p.product_id === args.product_id)!), checked_at: new Date().toISOString() };
    if (tool === 'get_order') { const result = structuredClone(storeOrder); if (beforeRead) await beforeRead(); return result; }
    if (!['prepare_order', 'cancel_order'].includes(tool)) throw new Error('Unsupported synthetic seam');
    const request: PolicyRequest = { operation: tool, input: args, principal: ownerContext(identity), storeId: identity.storeId, integrationVersionId: 'integration', argsFingerprint: executionFingerprint(args, cart), ...(cart ? { cart } : {}) };
    const guard = await policyAuthority.prepare(request);
    if (guard.intent.status === 'completed') return guard.intent.result;
    const intent = await persistence.fenceIntent(ownerContext(identity), guard.intent.logical_order_id, guard.intent);
    const result: any = tool === 'cancel_order' ? { external_order_id: args.external_order_id, canceled: true, reservation_status: 'released' } : {
      local_order_id: intent.logical_order_id, logical_order_id: intent.logical_order_id, version_id: intent.id,
      external_order_id: `external-${intent.id}`, integration_version_id: 'integration', fulfillment: args.fulfillment,
      lines: args.items.map((item: any) => { const p = currentProducts.find(p => p.product_id === item.product_id)!; return { product_id: p.product_id, name: p.name,
        quantity: item.quantity, unit_price: p.price, line_total: money((BigInt(p.price.minor) * BigInt(item.quantity)).toString()), ingredients: p.ingredients }; }),
      total: money(total), reservation: { reservation_id: `reserve-${intent.id}`, status: 'active', expires_at: expiry }, store_version: '1', prepared_at: new Date().toISOString(),
    };
    if (tool === 'prepare_order' && beforePrepare) await beforePrepare();
    effects++;
    await persistence.saveStep(ownerContext(identity), intent.logical_order_id, intent, { id: randomUUID(), stepId: 'synthetic', derivedKey: args.operation_key, argsFingerprint: fingerprint(args), status: 'completed', result });
    await policyAuthority.complete(request, guard, intent, result);
    if (tool === 'prepare_order') storeOrder = { external_order_id: result.external_order_id, store_status: 'reserved', lines: structuredClone(result.lines), fulfillment: result.fulfillment,
      total: result.total, reservation: result.reservation, store_version: result.store_version, checked_at: new Date().toISOString() };
    return result;
  } };
}
const tools = (): OrdersTools => ({ bind: cart => bound(owner, cart) });
const prepare = (key = 'prepare-A') => service.prepare(owner, { cart_id: cartId, cart_revision: 1, operation_key: key, fulfillment: policy().fulfillment }, tools());
const confirm = (order: any) => service.consent(owner, order.id, order.version_id, 'confirm', bound());
const edit = () => service.editCart(owner, cartId, 1, selected, policy());
const rows = async (table: string) => (await pool.query(`SELECT * FROM ${table}`)).rows;
async function seededB(orderId: string) {
  const saved = await service.repository.read(owner, orderId), snapshot = structuredClone(saved.snapshot);
  snapshot.version_id = 'B'; snapshot.external_order_id = 'external-B'; snapshot.reservation.reservation_id = 'reserve-B';
  await persistence.saveVersion(ownerContext(owner), orderId, saved.order.revision, { id: 'B', externalOrderId: snapshot.external_order_id, integrationVersionId: 'integration', lines: snapshot.lines,
    fulfillment: snapshot.fulfillment, total: snapshot.total, storeVersion: snapshot.store_version, reservationId: snapshot.reservation.reservation_id,
    reservationExpiresAt: new Date(snapshot.reservation.expires_at), fingerprint: fingerprint(snapshot) });
  const prep = (await rows('orders_preparations'))[0] as Preparation;
  const latest = await service.repository.read(owner, orderId);
  await service.repository.prepared(owner, prep, latest.snapshot, currentProducts);
  storeOrder = { external_order_id: snapshot.external_order_id, store_status: 'reserved', lines: snapshot.lines, total: snapshot.total, fulfillment: snapshot.fulfillment,
    reservation: snapshot.reservation, store_version: snapshot.store_version, checked_at: new Date().toISOString() };
  return service.view(owner, orderId);
}

describe('orders authority with PostgreSQL 17 and substituted external tools; no live checkout', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `orders_${randomUUID().replaceAll('-', '')}`; await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    const options = { pool, storeId: 'store', env: {}, redis: { eval: async () => 1 } };
    app = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [createSessionsModule(options), createExecutorModule(options), createOrdersModule(options)]);
    service = app.orders; persistence = new PostgresPersistence(pool); policyAuthority = new PostgresOrdersPolicy(pool);
    const guest = await app.security.repository.create('guest', 86400, 2592000), stranger = await app.security.repository.create('guest', 86400, 2592000);
    owner = guest.identity; strangerOwner = stranger.identity; cookie = `${GUEST_COOKIE}=${guest.token}`; otherCookie = `${GUEST_COOKIE}=${stranger.token}`;
    cartId = (await pool.query('SELECT id FROM carts WHERE principal_id=$1', [owner.principalId])).rows[0].id;
    await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid','checksum','1','{}','digest','active')`);
    for (const name of ['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order', 'deliver_event']) await pool.query(`INSERT INTO integration_capabilities(integration_version_id,capability,status) VALUES ('integration',$1,'supported')`, [name]);
    currentProducts = products(); selected = [];
    for (const [index, product] of currentProducts.entries()) {
      const id = randomUUID(); selected.push({ selected_snapshot_id: id, quantity: policy().items[index].quantity });
      await pool.query(`INSERT INTO selected_snapshots(id,store_id,principal_id,conversation_id,product_id,detail)
        SELECT $1,store_id,principal_id,conversation_id,$3,$4 FROM carts WHERE id=$2`, [id, cartId, product.product_id, JSON.stringify({ product, checked_at: new Date().toISOString(), integration_version_id: 'integration' })]);
    }
    calls = []; effects = 0; beforeRead = undefined; beforePrepare = undefined; total = '170000'; expiry = '2100-01-01T00:00:00.000Z';
    app.storeTools = { forAgent: req => bound(app.security.guest(req)), forBrowser: (req, cart) => bound(app.security.guest(req), cart), forMachine: req => bound(app.security.machine(req)) };
    await service.editCart(owner, cartId, 0, selected, policy());
  });
  afterEach(async () => { await app?.close(); await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('saves CartItem display data, immutable snapshot and 7200 request TTL; idempotent replay makes no calls', async () => {
    const cart = (await rows('carts')).find(c => c.id === cartId);
    expect(cart.items).toEqual([
      { product_id: 'soup', selected_snapshot_id: selected[0].selected_snapshot_id, name: 'Овощной суп', quantity: 2, unit_price: money('40000') },
      { product_id: 'mors', selected_snapshot_id: selected[1].selected_snapshot_id, name: 'Морс', quantity: 3, unit_price: money('20000') },
    ]);
    const order = await prepare();
    expect(order).toMatchObject({ id: order.logical_order_id, version_id: order.current_version_id, paid_version_id: null, consent: 'none', status: 'awaiting_confirmation', snapshot: { total: money('170000'), fulfillment: policy().fulfillment } });
    expect((await rows('orders_preparations'))[0].input.requested_ttl_seconds).toBe(7200);
    expect(await rows('payment_attempts')).toEqual([]);
    const before = [...calls]; expect(await prepare()).toEqual(order); expect(calls).toEqual(before); expect(effects).toBe(1);
    expect((await confirm(order)).consent).toBe('confirmed'); expect(await rows('payment_attempts')).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/api/session/state', headers: { cookie } })).json().cart.items).toEqual(cart.items);
    await expect(pool.query('UPDATE order_versions SET total_minor=1 WHERE id=$1', [order.version_id])).rejects.toMatchObject({ code: '23514' });
  });
  it('edits through the owner service port and rejects foreign, stale and inconsistent edits atomically', async () => {
    const revised = policy(); revised.items[0].quantity = 1;
    const selection = [{ ...selected[0], quantity: 1 }, selected[1]];
    const result = await service.editCart(owner, cartId, 1, selection, revised);
    expect(result.revision).toBe(2);
    expect(result.items.map(item => item.quantity)).toEqual([1, 3]);
    const tables = ['carts', 'logical_orders', 'orders_cart_bindings', 'order_versions', 'orders_decisions', 'payment_attempts'];
    const snapshot = async () => Promise.all(tables.map(rows));
    const before = await snapshot();
    await expect(service.editCart(strangerOwner, cartId, 2, selection, revised)).rejects.toMatchObject({ code: 'not_found' });
    expect(await snapshot()).toEqual(before);
    await expect(service.editCart(owner, cartId, 1, selection, revised)).rejects.toBeDefined();
    expect(await snapshot()).toEqual(before);
    await expect(service.editCart(owner, cartId, 2, selected, revised)).rejects.toBeDefined();
    expect(await snapshot()).toEqual(before);
    expect(calls).toEqual([]); expect(effects).toBe(0);
  });
  it('same key with different cart revision conflicts before any tool', async () => {
    await prepare(); const before = [...calls];
    await expect(service.prepare(owner, { cart_id: cartId, cart_revision: 2, operation_key: 'prepare-A', fulfillment: policy().fulfillment }, tools())).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(calls).toEqual(before); expect(effects).toBe(1);
  });
  it.each(['unknown', 'over_budget', 'inactive', 'expiry'])('denies %s without payment', async reason => {
    if (reason === 'unknown') currentProducts[0].ingredients = null;
    if (reason === 'over_budget') total = '180001';
    if (reason === 'inactive') await pool.query("UPDATE integration_versions SET status='rejected'");
    if (reason === 'expiry') expiry = '2020-01-01T00:00:00.000Z';
    await expect(prepare()).rejects.toBeDefined(); expect(await rows('payment_attempts')).toEqual([]); expect(await rows('consents')).toEqual([]);
    if (reason === 'unknown' || reason === 'inactive') expect(effects).toBe(0);
  });
  it('decline after confirm persists, makes no store call and blocks direct shared-persistence begin', async () => {
    const order = await confirm(await prepare()), before = [...calls];
    expect((await service.consent(owner, order.id, order.version_id, 'decline', bound())).consent).toBe('declined');
    expect(calls).toEqual(before); expect(await rows('consents')).toHaveLength(1);
    const saved = await service.repository.read(owner, order.id);
    await expect(persistence.beginAttempt(ownerContext(owner), order.id, { ...attemptInput(order.version_id), revision: saved.order.revision, fingerprint: saved.fingerprint, total: saved.snapshot.total })).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(service.beginAttempt(owner, order.id, attemptInput(order.version_id), bound())).rejects.toMatchObject({ reason: 'confirmation_required' });
    expect(calls).toEqual(before); expect(await rows('payment_attempts')).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/api/session/state', headers: { cookie } })).json().orders[0].consent).toBe('declined');
  });
  it('edit creates a version, invalidates consent and conflicts on old button until fresh prepare', async () => {
    const order = await confirm(await prepare()); await edit(); const edited = await service.view(owner, order.id);
    expect(edited.version_id).not.toBe(order.version_id); expect(edited.consent).toBe('none'); expect(edited.snapshot.total).toEqual(money('170000'));
    await expect(service.consent(owner, order.id, order.version_id, 'confirm', bound())).rejects.toMatchObject({ code: 'stale_version' });
    await expect(service.consent(owner, order.id, edited.version_id, 'confirm', bound())).rejects.toMatchObject({ reason: 'reprepare_required' });
    const fresh = await service.prepare(owner, { cart_id: cartId, cart_revision: 2, operation_key: 'prepare-B', fulfillment: policy().fulfillment }, tools());
    expect(fresh.version_id).not.toBe(edited.version_id); expect((await confirm(fresh)).consent).toBe('confirmed');
  });
  it.each([['before', 'composition'], ['after', 'composition'], ['before', 'price'], ['after', 'price']])('%s consent %s drift needs new prepare/consent', async (timing, change) => {
    const order = await prepare(); if (timing === 'after') await confirm(order); if (change === 'composition') storeOrder.lines[0].ingredients = ['картофель', 'капуста']; else storeOrder.total.minor = '170001';
    const invoke = () => timing === 'before' ? confirm(order) : service.beginAttempt(owner, order.id, attemptInput(order.version_id), bound());
    await expect(invoke()).rejects.toMatchObject({ reason: 'store_changed' }); storeOrder.lines[0].ingredients = ['картофель', 'морковь']; storeOrder.total.minor = '170000';
    await expect(invoke()).rejects.toMatchObject({ reason: 'reprepare_required' }); expect(await rows('payment_attempts')).toEqual([]);
    const fresh = await prepare('new-key'); expect(fresh.version_id).not.toBe(order.version_id); expect(fresh.consent).toBe('none');
  });
  it.each(['price', 'store_version', 'ingredients', 'reserve'])('denies %s drift after consent', async drift => {
    const order = await confirm(await prepare());
    if (drift === 'price') storeOrder.total.minor = '170001';
    if (drift === 'store_version') storeOrder.store_version = '2';
    if (drift === 'ingredients') currentProducts[0].ingredients = ['картофель', 'капуста'];
    if (drift === 'reserve') storeOrder.reservation.status = 'expired';
    await expect(service.beginAttempt(owner, order.id, attemptInput(order.version_id), bound())).rejects.toMatchObject({ reason: 'store_changed' }); expect(await rows('payment_attempts')).toEqual([]);
  });
  it('PG reservation expiry denies payment independently of requested TTL', async () => {
    const order = await confirm(await prepare()); await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE logical_order_id=$1", [order.id]);
    await expect(service.beginAttempt(owner, order.id, attemptInput(order.version_id), bound())).rejects.toMatchObject({ code: 'reservation_invalid' }); expect(await rows('payment_attempts')).toEqual([]);
  });
  it('late revalidation cannot accept a concurrently declined version', async () => {
    const order = await confirm(await prepare()), started = deferred(), release = deferred(); beforeRead = async () => { started.resolve(); await release.promise; };
    const pending = service.beginAttempt(owner, order.id, attemptInput(order.version_id), bound()); await started.promise;
    await service.consent(owner, order.id, order.version_id, 'decline', bound()); release.resolve(); await expect(pending).rejects.toBeDefined(); expect(await rows('payment_attempts')).toEqual([]);
  });
  it('durable prepare intent blocks edit/confirm/begin; late result is fenced', async () => {
    const order = await confirm(await prepare()), started = deferred(), release = deferred(); beforePrepare = async () => { started.resolve(); await release.promise; };
    const pending = prepare('reprepare'); await started.promise;
    await expect(edit()).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(service.beginAttempt(owner, order.id, attemptInput(order.version_id), bound())).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(confirm(order)).rejects.toMatchObject({ code: 'state_conflict' });
    const intent = (await rows('operation_intents')).find(i => i.operation_key === 'reprepare'); await persistence.fenceIntent(ownerContext(owner), order.id, intent);
    release.resolve(); await expect(pending).rejects.toMatchObject({ code: 'stale_version' }); expect((await service.view(owner, order.id)).version_id).toBe(order.version_id);
  });
  it.each(['created', 'pending', 'unknown', 'succeeded'])('reserve A reprepare and cancel at %s conflict before any tool', async status => {
    const order = await confirm(await prepare()), input = attemptInput(order.version_id);
    await service.repository.preflight(owner, cartId, 1, 'staged', policy().fulfillment, 7200);
    const { attempt } = await service.beginAttempt(owner, order.id, input, bound());
    if (status === 'succeeded') await persistence.applyVerifiedSuccess(ownerContext(owner), order.id, { attemptId: attempt.id, providerPaymentId: 'provider-A', correlation: attempt.correlation, amount: money('170000'), evidenceRef: 'synthetic' });
    else if (status !== 'created') await pool.query('UPDATE payment_attempts SET status=$2 WHERE id=$1', [attempt.id, status]);
    const before = [...calls], original = (await rows('payment_attempts'))[0];
    await expect(prepare('reprepare')).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(prepare('staged')).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(service.cancel(owner, order.id, { operation_key: 'cancel', reason: 'buyer' }, bound())).rejects.toMatchObject({ code: 'state_conflict' });
    expect(calls).toEqual(before); expect((await rows('reservations'))[0].status).toBe('active'); expect((await rows('payment_attempts'))[0]).toEqual(original);
    expect((await service.beginAttempt(owner, order.id, input, bound())).inserted).toBe(false); expect(calls).toEqual(before);
  });
  it.each(['created', 'pending', 'unknown'])('cart edit preserves awaiting_payment and attempt A at %s', async status => {
    const a = await confirm(await prepare());
    const { attempt } = await service.beginAttempt(owner, a.id, attemptInput(a.version_id), bound());
    if (status !== 'created') await pool.query('UPDATE payment_attempts SET status=$2 WHERE id=$1', [attempt.id, status]);
    const original = (await rows('payment_attempts'))[0];
    const reserve = (await rows('reservations')).find(r => r.order_version_id === a.version_id);
    expect((await service.view(owner, a.id)).status).toBe('awaiting_payment');
    await edit();
    const edited = await service.view(owner, a.id);
    expect(edited.status).toBe('awaiting_payment');
    expect(edited.version_id).not.toBe(a.version_id);
    expect(edited.consent).toBe('none');
    expect((await rows('payment_attempts'))[0]).toEqual(original);
    expect((await rows('reservations')).find(r => r.order_version_id === a.version_id)).toEqual(reserve);
    const before = [...calls];
    await expect(service.consent(owner, a.id, a.version_id, 'confirm', bound())).rejects.toBeDefined();
    await expect(prepare('edit-reprepare')).rejects.toMatchObject({ code: 'state_conflict' });
    expect(calls).toEqual(before);
  });
  it('B consent preserves unknown attempt A; late success keeps current B / paid A and reserve/outbox A', async () => {
    const a = await confirm(await prepare()), { attempt } = await service.beginAttempt(owner, a.id, attemptInput(a.version_id), bound()); await pool.query("UPDATE payment_attempts SET status='unknown' WHERE id=$1", [attempt.id]);
    const original = (await rows('payment_attempts'))[0], b = await confirm(await seededB(a.id)); expect(b.version_id).toBe('B'); expect(b.consent).toBe('confirmed'); expect((await rows('payment_attempts'))[0]).toEqual(original);
    const before = [...calls]; await expect(service.beginAttempt(owner, a.id, attemptInput('B', 'payment-B'), bound())).rejects.toMatchObject({ code: 'state_conflict' }); expect(calls).toEqual(before);
    await persistence.applyVerifiedSuccess(ownerContext(owner), a.id, { attemptId: attempt.id, providerPaymentId: 'provider-A', correlation: attempt.correlation, amount: money('170000'), evidenceRef: 'synthetic' });
    const paid = await service.view(owner, a.id);
    expect(paid).toMatchObject({ current_version_id: 'B', paid_version_id: a.version_id, status: 'paid_pending_business', snapshot: { version_id: 'B', external_order_id: 'external-B' }, paid_snapshot: { version_id: a.version_id, external_order_id: a.snapshot.external_order_id } });
    expect((await rows('outbox'))[0].payload).toMatchObject({ order_version_id: a.version_id, external_order_id: a.snapshot.external_order_id, amount: money('170000') });
    expect((await rows('reservations')).find(r => r.order_version_id === a.version_id).reservation_id).toBe(a.snapshot.reservation.reservation_id);
    await service.consent(owner, a.id, 'B', 'decline', bound()); await edit(); const after = await service.view(owner, a.id);
    expect(after.status).toBe('paid_pending_business'); expect(after.paid_snapshot).toEqual(paid.paid_snapshot); expect(after.paid_version_id).toBe(a.version_id);
    expect((await rows('payment_attempts'))[0]).toMatchObject({ operation_key: original.operation_key, expected_minor: original.expected_minor, order_version_id: a.version_id, status: 'succeeded' });
  });
  it('decline and revalidation block do not regress an unresolved attempt', async () => {
    const a = await confirm(await prepare());
    const { attempt } = await service.beginAttempt(owner, a.id, attemptInput(a.version_id), bound());
    await pool.query("UPDATE payment_attempts SET status='unknown' WHERE id=$1", [attempt.id]);
    const original = (await rows('payment_attempts'))[0];
    await edit();
    const b = await service.view(owner, a.id);
    await service.consent(owner, a.id, b.version_id, 'decline', bound());
    expect((await service.view(owner, a.id)).status).toBe('awaiting_payment');
    const saved = await service.repository.read(owner, a.id);
    await service.repository.block(owner, saved, 'store_changed');
    expect((await service.view(owner, a.id)).status).toBe('awaiting_payment');
    expect((await rows('payment_attempts'))[0]).toEqual(original);
  });
  it('independent purchase requires explicit intent and never inherits consent', async () => {
    const a = await confirm(await prepare()), { attempt } = await service.beginAttempt(owner, a.id, attemptInput(a.version_id), bound()); await pool.query("UPDATE payment_attempts SET status='unknown' WHERE id=$1", [attempt.id]);
    await expect(service.prepare(owner, { local_order_id: 'made-up', cart_id: cartId, cart_revision: 1, operation_key: 'bypass', fulfillment: policy().fulfillment }, tools())).rejects.toMatchObject({ code: 'state_conflict' });
    const id = await service.startPurchase(owner, cartId, 1, { kind: 'new_purchase', operation_key: 'explicit' }); expect(id).not.toBe(a.id);
    expect(await service.startPurchase(owner, cartId, 1, { kind: 'new_purchase', operation_key: 'explicit' })).toBe(id);
    await service.editCart(owner, cartId, 2, selected, policy());
    const b = await service.prepare(owner, { cart_id: cartId, cart_revision: 3, operation_key: 'new-purchase', fulfillment: policy().fulfillment }, tools()); expect(b.id).toBe(id); expect(b.consent).toBe('none');
    await expect(service.beginAttempt(owner, id, attemptInput(b.version_id, 'payment-B'), bound())).rejects.toMatchObject({ reason: 'confirmation_required' }); expect(await rows('payment_attempts')).toHaveLength(1);
  });
  it('verified unpaid cancel releases reserve', async () => {
    const order = await prepare(), canceled = await service.cancel(owner, order.id, { operation_key: 'cancel', reason: 'buyer' }, bound());
    expect(canceled.status).toBe('canceled'); expect(canceled.snapshot.reservation.status).toBe('released'); expect(await rows('payment_attempts')).toEqual([]);
  });
  it('terminates the existing cancellation route after its guarded response', async () => {
    const order = await prepare();
    const response = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/cancel`, headers: { cookie, origin }, payload: { operation_key: 'route-cancel', reason: 'buyer' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'canceled', snapshot: { reservation: { status: 'released' } } });
    expect(calls.filter(call => call === 'cancel_order')).toHaveLength(1);
    expect(await rows('payment_attempts')).toEqual([]);
  });
  it('read projection preserves unauthenticated and foreign-resource errors', async () => {
    const order = await prepare();
    expect((await app.inject({ method: 'GET', url: '/api/session/state' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/orders/${order.id}` })).statusCode).toBe(401);
    const foreign = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: { cookie: otherCookie } });
    expect(foreign.statusCode).toBe(404); expect(foreign.json()).not.toHaveProperty('snapshot');
  });
  it('browser routes enforce origin and owner before effects; decline never pays', async () => {
    const body = { cart_id: cartId, cart_revision: 1, operation_key: 'route-key', fulfillment: policy().fulfillment };
    const request = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/api/orders/prepare', headers, payload: body });
    expect((await request({ cookie, origin: 'https://evil.invalid' })).statusCode).toBe(403); expect((await request({ cookie })).statusCode).toBe(403);
    expect((await request({ cookie: otherCookie, origin })).statusCode).toBe(404); expect(effects).toBe(0);
    const response = await request({ cookie, origin }); expect(response.statusCode).toBe(201); const order = response.json(); expect(order.snapshot.total).toEqual(money('170000'));
    const stolen = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/consent`, headers: { cookie: otherCookie, origin }, payload: { version_id: order.version_id, decision: 'confirm' } }); expect(stolen.statusCode).toBe(404);
    const decline = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/consent`, headers: { cookie, origin }, payload: { version_id: order.version_id, decision: 'decline' } }); expect(decline.statusCode).toBe(200); expect(decline.json().consent).toBe('declined'); expect(await rows('payment_attempts')).toEqual([]);
  });
});
