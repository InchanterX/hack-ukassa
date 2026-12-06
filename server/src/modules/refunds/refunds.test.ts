import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { fingerprint } from '../../domain/fingerprint.js';
import type { OwnerContext, ServiceContext, VersionInput } from '../../platform/persistence/ports.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { transaction } from '../../platform/persistence/transaction.js';
import { GUEST_COOKIE } from '../../platform/security/primitives.js';
import { testDatabase } from '../executor/postgres-fixture.js';
import { fixture } from '../plan/test-fixtures.js';
import { OutboxRepository, OutboxWorker } from '../outbox/index.js';
import { SessionRepository } from '../sessions/repository.js';
import { createSessionsModule } from '../sessions/index.js';
import { createRefundsModule, RefundsRepository, RefundsService, unavailableRefundProvider,
  type RefundPage, type RefundPayment, type RefundProvider, type RefundSnapshot } from './index.js';

const context: ServiceContext = { kind: 'financial-worker', storeId: 'store' };
const origin = 'https://app.synthetic.invalid';
const amount = (minor = '1000') => ({ minor, currency: 'RUB' });
const ref = `sha256:${'a'.repeat(64)}#synthetic-refund`;
const version = (id: string): VersionInput => ({ id, externalOrderId: ` 000/${id} `, integrationVersionId: 'integration',
  lines: [{ product_id: 'p', name: 'Synthetic item', quantity: 1, unit_price: amount(), line_total: amount() }],
  fulfillment: { method: 'pickup' }, total: amount(), charges: [], reservationId: ` reserve/${id} `,
  reservationExpiresAt: new Date('2100-01-01'), fingerprint: `fingerprint/${id}` });

/** Deliberately deterministic authenticated seam, never a live MCP mapping.
 * No create operation exists. The HTTP header simulates a verified credential;
 * all persistence, currency/correlation/identity/evidence checks remain real.
 */
class DeterministicRefundProvider implements RefundProvider {
  name = 'synthetic'; profile = 'offline-test' as const; available = true; currencies = ['RUB'];
  snapshots: RefundSnapshot[] = [];
  calls: { payment: RefundPayment; cursor?: string }[] = [];
  pageSize = 2;
  transform?: (page: RefundPage) => RefundPage;
  onRead?: () => Promise<void>;
  received?: Uint8Array;
  async refunds(payment: RefundPayment, cursor: string | undefined, signal: AbortSignal): Promise<RefundPage> {
    this.calls.push({ payment, cursor });
    await this.onRead?.(); signal.throwIfAborted();
    const offset = cursor === undefined ? 0 : Number(cursor);
    const snapshots = structuredClone(this.snapshots.slice(offset, offset + this.pageSize));
    const complete = offset + this.pageSize >= this.snapshots.length;
    const page: RefundPage = { verified: true, snapshots, complete, ...(!complete ? { nextCursor: String(offset + this.pageSize) } : {}) };
    return this.transform ? this.transform(page) : page;
  }
  async notification(bytes: Uint8Array, headers: Record<string, string | undefined>) {
    this.received = bytes;
    if (headers['x-offline-proof'] !== 'synthetic-only') return { kind: 'rejected' as const };
    const body = JSON.parse(Buffer.from(bytes).toString());
    return body.wakeup ? { kind: 'wakeup' as const, correlation: body.wakeup as string }
      : { kind: 'verified' as const, snapshot: body as RefundSnapshot };
  }
}
function snapshot(id = ' refund/0001 ', minor = '400', status: RefundSnapshot['status'] = 'succeeded'): RefundSnapshot {
  return { providerRefundId: id, providerPaymentId: ' pay/0001 ', correlation: 'correlation', amount: amount(minor), status,
    occurredAt: '2026-12-01T10:11:12.123Z', verification: { method: 'authenticated_read', evidenceRef: ref } };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve };
}

describe('external refunds with PostgreSQL 17 and deterministic provider', () => {
  let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, schema: string;
  let app: Awaited<ReturnType<typeof buildApp>>, provider: DeterministicRefundProvider, persistence: PostgresPersistence;
  let owner: OwnerContext, cookie: string, foreignCookie: string;
  let workers: OutboxWorker[];
  const rows = async (table: 'refunds' | 'outbox' | 'refunds_scans' | 'reservations') => (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
  const events = async () => (await rows('outbox')).filter(e => e.type === 'refund.succeeded');
  const due = async () => { await pool.query("UPDATE refunds_scans SET next_at='2000-01-01'"); };
  const notify = (data: unknown, proof = true, extra: Record<string, string> = {}) => app.inject({
    method: 'POST', url: '/provider/refund-notifications', headers: { 'content-type': 'application/json',
      ...(proof ? { 'x-offline-proof': 'synthetic-only' } : {}), ...extra }, payload: typeof data === 'string' ? data : JSON.stringify(data),
  });
  const callback = (s: RefundSnapshot) => ({ ...s, verification: { ...s.verification, method: 'authenticated_callback' } });
  const replica = () => new RefundsService(new RefundsRepository(pool, provider), context, { scanIntervalMs: 60000 });
  const ownerGet = (id: string, credential = cookie) => app.inject({ url: `/api/refunds/${id}`, headers: { cookie: credential } });

  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `refunds_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` });
    provider = new DeterministicRefundProvider(); persistence = new PostgresPersistence(pool); workers = [];
    const sessions = new SessionRepository(pool, 'store');
    const guest = await sessions.create('guest', 86400, 2592000), foreign = await sessions.create('guest', 86400, 2592000);
    owner = { kind: 'owner', storeId: 'store', principalId: guest.identity.principalId };
    cookie = `${GUEST_COOKIE}=${guest.token}`; foreignCookie = `${GUEST_COOKIE}=${foreign.token}`;
    const f = fixture(); f.event();
    await pool.query("INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid',$1,'1',$2,$3,'active')",
      [f.plan.openapi_sha256, JSON.stringify(f.plan), fingerprint(f.plan)]);
    await persistence.createOrder(owner, 'order');
    await persistence.saveVersion(owner, 'order', '0', version('A'));
    await persistence.confirmVersion(owner, 'order', '1', 'A', 'fingerprint/A');
    await persistence.beginAttempt(owner, 'order', { id: 'attempt', versionId: 'A', revision: '1', fingerprint: 'fingerprint/A', provider: provider.name,
      operationKey: 'pay-key', correlation: 'correlation', argsFingerprint: 'pay-args', total: amount(), minimumReserveMs: 0 });
    await pool.query("UPDATE payment_attempts SET status='unknown' WHERE id='attempt'");
    await persistence.saveVersion(owner, 'order', '1', version('B'));
    await persistence.applyVerifiedSuccess(context, 'order', { attemptId: 'attempt', providerPaymentId: ' pay/0001 ', correlation: 'correlation', amount: amount(), evidenceRef: ref });
    const options = { pool, storeId: 'store', redis: { eval: async () => 1 } };
    app = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [
      createRefundsModule({ ...options, provider, autoStart: false }), createSessionsModule(options),
    ]);
    await app.ready();
  });
  afterEach(async () => {
    await Promise.all(workers?.map(w => w.stop()) ?? []); await app?.close();
    await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
  });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('finds missed callbacks across pages/restarts, preserves opaque IDs/time and emits paid A while current is B', async () => {
    provider.pageSize = 1; provider.snapshots = [snapshot(' partial/001 ', '400'), snapshot(' remainder/002 ', '600')];
    // NOWAIT on another connection proves provider I/O runs outside financial SQL locks.
    provider.onRead = async () => { await transaction(pool, async client => {
      await client.query("SELECT id FROM logical_orders WHERE id='order' FOR UPDATE NOWAIT");
      await client.query("SELECT id FROM payment_attempts WHERE id='attempt' FOR UPDATE NOWAIT");
    }); };
    await app.refunds.runOnce();
    expect(await rows('refunds')).toHaveLength(1); expect((await rows('refunds_scans'))[0].cursor).toBe('1');
    await due(); await replica().runOnce();
    expect(provider.calls.map(c => c.cursor)).toEqual([undefined, '1']);
    expect(await rows('refunds')).toHaveLength(2); expect((await rows('refunds_scans'))[0].cursor).toBeNull();
    const payloads = (await events()).map(e => e.payload);
    expect(payloads).toEqual(expect.arrayContaining(provider.snapshots.map(s => expect.objectContaining({
      type: 'refund.succeeded', payment_id: ' pay/0001 ', refund_id: s.providerRefundId, local_order_id: 'order', logical_order_id: 'order',
      order_version_id: 'A', external_order_id: ' 000/A ', amount: s.amount, occurred_at: s.occurredAt,
    }))));
    expect(await persistence.readOrder(owner, 'order')).toMatchObject({ current_version_id: 'B', paid_version_id: 'A', status: 'paid_pending_business' });
    expect((await pool.query('SELECT status,provider_payment_id FROM payment_attempts')).rows).toEqual([{ status: 'succeeded', provider_payment_id: ' pay/0001 ' }]);
    await due(); await replica().runOnce();
    expect(provider.calls.at(-1)!.cursor).toBeUndefined(); expect(await events()).toHaveLength(2);
    await expect(persistence.beginAttempt(owner, 'order', { id: 'second', versionId: 'B', revision: '2', fingerprint: 'fingerprint/B', provider: 'synthetic',
      operationKey: 'bypass', correlation: 'new', argsFingerprint: 'new', total: amount(), minimumReserveMs: 0 })).rejects.toBeDefined();
  });

  it('keeps pending/canceled separate from the successful cap and discovers pending transitions on a fresh scan', async () => {
    provider.pageSize = 100;
    provider.snapshots = [snapshot('pending', '1000', 'pending'), snapshot('canceled', '1000', 'canceled'), snapshot('partial', '400')];
    await app.refunds.runOnce();
    expect((await rows('refunds')).map(r => [r.provider_refund_id, r.status]).sort()).toEqual([['canceled', 'canceled'], ['partial', 'succeeded'], ['pending', 'pending']]);
    expect(await events()).toHaveLength(1);
    provider.snapshots[0].status = 'canceled'; provider.snapshots.push(snapshot('remainder', '600'));
    await due(); await replica().runOnce();
    expect((await pool.query("SELECT sum(amount_minor)::text AS total FROM refunds WHERE status='succeeded'")).rows[0].total).toBe('1000');
    expect(await events()).toHaveLength(2);
    expect((await rows('refunds')).find(r => r.provider_refund_id === 'pending').status).toBe('canceled');
    provider.snapshots = [snapshot('new-pending', '1000', 'pending')]; await due(); await app.refunds.runOnce();
    provider.snapshots[0].status = 'succeeded'; await due(); await app.refunds.runOnce();
    expect((await rows('refunds')).find(r => r.provider_refund_id === 'new-pending').status).toBe('pending');
    expect(await events()).toHaveLength(2); expect((await rows('refunds_scans'))[0].last_error).toBe('refund_scan_unresolved');
  });

  it('discovers one external full refund and deduplicates its later notification', async () => {
    const full = snapshot(' full/0001 ', '1000'); provider.snapshots = [full];
    await app.refunds.runOnce();
    const saved = await rows('refunds'), originalEvents = await events();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ provider_refund_id: ' full/0001 ', amount_minor: '1000', currency: 'RUB', status: 'succeeded' });
    expect(originalEvents).toHaveLength(1);
    expect(originalEvents[0].payload).toMatchObject({ refund_id: ' full/0001 ', payment_id: ' pay/0001 ', amount: amount(), order_version_id: 'A' });
    expect((await notify(callback(full))).statusCode).toBe(202);
    expect(await rows('refunds')).toEqual(saved); expect(await events()).toEqual(originalEvents);
    expect(await persistence.readOrder(owner, 'order')).toMatchObject({ paid_version_id: 'A', status: 'paid_pending_business' });
  });

  it('updates pending to succeeded and exposes current amount/status only to its owner', async () => {
    const s = snapshot(' partial/002 ', '400', 'pending');
    expect((await notify(callback(s))).statusCode).toBe(202);
    const [row] = await rows('refunds');
    expect((await ownerGet(row.id)).json()).toEqual({ id: row.id, provider_refund_id: s.providerRefundId, payment_id: s.providerPaymentId,
      order_id: 'order', amount: amount('400'), status: 'pending', occurred_at: s.occurredAt });
    expect((await ownerGet(row.id, foreignCookie)).statusCode).toBe(404);
    await expect(app.refunds.repository.get({ ...owner, storeId: 'foreign-store' }, row.id)).rejects.toMatchObject({ code: 'not_found' });
    s.status = 'succeeded'; provider.snapshots = [s]; await app.refunds.runOnce();
    expect((await ownerGet(row.id)).json().status).toBe('succeeded'); expect(await events()).toHaveLength(1);
    const reloaded = (await app.inject({ url: '/api/session/state', headers: { cookie } })).json();
    expect(reloaded.orders[0].refunds).toEqual([(await ownerGet(row.id)).json()]);
    expect((await ownerGet('missing')).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/refunds/${row.id}` })).statusCode).toBe(401);
    for (const url of ['/api/refunds', `/api/refunds/${row.id}`]) {
      expect((await app.inject({ method: 'POST', url, headers: { cookie, origin }, payload: { amount: amount() } })).statusCode).toBe(404);
    }
  });

  it('deduplicates concurrent callbacks/scans across replicas and never rewrites the success event', async () => {
    const s = snapshot(); provider.snapshots = [s, s];
    const outcomes = await Promise.all([app.refunds.runOnce(), replica().runOnce(), ...Array.from({ length: 10 }, () => notify(callback(s)))]);
    expect(outcomes.slice(2).every(r => r && 'statusCode' in r && r.statusCode === 202)).toBe(true);
    expect(await rows('refunds')).toHaveLength(1); const [event] = await events(); expect(event.payload.amount).toEqual(amount('400'));
    await notify(callback({ ...s, status: 'pending' }));
    await notify(callback({ ...s, occurredAt: '2026-12-02T00:00:00Z' }));
    expect(await events()).toEqual([event]); expect((await rows('refunds'))[0].status).toBe('succeeded');
    expect((await notify(callback({ ...s, status: 'canceled' }))).statusCode).toBe(409);
    expect((await notify(callback({ ...s, amount: amount('401') }))).statusCode).toBe(409);
    expect(await events()).toEqual([event]);
  });

  it('serializes competing successful sums at the capture while excluding pending and canceled', async () => {
    await notify(callback(snapshot('p', '1000', 'pending'))); await notify(callback(snapshot('c', '1000', 'canceled')));
    const results = await Promise.all([notify(callback(snapshot('one', '600'))), notify(callback(snapshot('two', '600')))]);
    expect(results.map(r => r.statusCode).sort()).toEqual([202, 409]);
    expect((await pool.query("SELECT sum(amount_minor)::text AS total FROM refunds WHERE status='succeeded'")).rows[0].total).toBe('600');
    expect(await rows('refunds')).toHaveLength(3); expect(await events()).toHaveLength(1);
    expect((await notify(callback(snapshot('exact', '400')))).statusCode).toBe(202);
    expect((await notify(callback(snapshot('overflow', '1')))).statusCode).toBe(409);
    expect(await events()).toHaveLength(2);
  });

  it('rejects reusing a provider refund ID for a different captured payment', async () => {
    expect((await notify(callback(snapshot()))).statusCode).toBe(202);
    const saved = await rows('refunds'), originalEvents = await events();
    await persistence.createOrder(owner, 'other-order');
    await persistence.saveVersion(owner, 'other-order', '0', version('C'));
    await persistence.confirmVersion(owner, 'other-order', '1', 'C', 'fingerprint/C');
    await persistence.beginAttempt(owner, 'other-order', { id: 'other-attempt', versionId: 'C', revision: '1', fingerprint: 'fingerprint/C', provider: provider.name,
      operationKey: 'other-key', correlation: 'other-correlation', argsFingerprint: 'other-args', total: amount(), minimumReserveMs: 0 });
    await persistence.applyVerifiedSuccess(context, 'other-order', { attemptId: 'other-attempt', providerPaymentId: ' other/payment ',
      correlation: 'other-correlation', amount: amount(), evidenceRef: ref });
    const attack = { ...snapshot(), providerPaymentId: ' other/payment ', correlation: 'other-correlation' };
    expect((await notify(callback(attack))).statusCode).toBe(409);
    expect(await rows('refunds')).toEqual(saved); expect(await events()).toEqual(originalEvents);
    await expect(app.refunds.repository.apply({ ...context, storeId: 'foreign' },
      await app.refunds.repository.readPayment(context, 'attempt'), snapshot('foreign'), 'read')).rejects.toMatchObject({ code: 'not_found' });
    expect(await rows('refunds')).toEqual(saved);
  });

  it('never infers cancellation from empty scans and keeps canceled terminal without inventing timestamps', async () => {
    const s = snapshot('no-time', '400', 'pending'); delete s.occurredAt;
    expect((await notify(callback(s))).statusCode).toBe(202);
    await app.refunds.runOnce();
    expect((await rows('refunds'))[0]).toMatchObject({ status: 'pending', provider_occurred_at: null });
    expect(await events()).toEqual([]);
    expect((await notify(callback({ ...s, status: 'canceled' }))).statusCode).toBe(202);
    expect((await notify(callback(s))).statusCode).toBe(202);
    expect((await notify(callback({ ...s, status: 'succeeded' }))).statusCode).toBe(409);
    expect((await rows('refunds'))[0].status).toBe('canceled'); expect(await events()).toEqual([]);
    const success = snapshot('success-no-time', '400'); delete success.occurredAt;
    expect((await notify(callback(success))).statusCode).toBe(202);
    expect((await events())[0].payload).not.toHaveProperty('occurred_at');
  });

  it('rolls back refund success when event insertion fails and retries the same page into one bundle', async () => {
    provider.snapshots = [snapshot('pending-success', '400', 'pending')]; await app.refunds.runOnce();
    await pool.query(`CREATE FUNCTION refunds_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.type='refund.succeeded' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refunds_test_fail BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION refunds_test_fail()`);
    provider.snapshots[0].status = 'succeeded'; await due(); await app.refunds.runOnce();
    expect((await rows('refunds'))[0].status).toBe('pending'); expect(await events()).toEqual([]);
    expect((await rows('refunds_scans'))[0]).toMatchObject({ cursor: null, last_error: 'refund_scan_unresolved', attempts: 1 });
    await pool.query('DROP TRIGGER refunds_test_fail ON outbox'); await due(); await replica().runOnce();
    expect((await rows('refunds'))[0].status).toBe('succeeded'); expect(await events()).toHaveLength(1);
    await due(); await app.refunds.runOnce(); expect(await events()).toHaveLength(1);
  });

  const faults = ['payment', 'correlation', 'currency', 'unknown-currency', 'minor', 'zero', 'negative', 'overflow', 'too-much', 'status', 'method', 'evidence', 'time'] as const;
  function corrupt(s: RefundSnapshot, fault: typeof faults[number], source: 'read' | 'callback') {
    if (fault === 'payment') s.providerPaymentId = 'wrong-payment';
    if (fault === 'correlation') s.correlation = 'wrong-correlation';
    if (fault === 'currency') s.amount.currency = 'USD';
    if (fault === 'unknown-currency') s.amount.currency = 'XXX';
    if (fault === 'minor') s.amount.minor = '4.00';
    if (fault === 'zero') s.amount.minor = '0';
    if (fault === 'negative') s.amount.minor = '-1';
    if (fault === 'overflow') s.amount.minor = '9223372036854775808';
    if (fault === 'too-much') s.amount.minor = '1001';
    if (fault === 'status') (s as any).status = 'refunded';
    if (fault === 'method') s.verification.method = source === 'read' ? 'authenticated_callback' : 'authenticated_read';
    if (fault === 'evidence') s.verification.evidenceRef = 'model-says-refunded';
    if (fault === 'time') s.occurredAt = '2026-02-31T10:11:12Z';
    return s;
  }
  it.each(faults)('rejects mismatched %s in both authenticated callbacks and scans without financial effects', async fault => {
    const s = snapshot(); s.verification.method = 'authenticated_callback'; corrupt(s, fault, 'callback');
    expect((await notify(s)).statusCode).not.toBe(202);
    provider.snapshots = [corrupt(snapshot(), fault, 'read')]; await app.refunds.runOnce();
    expect(await rows('refunds')).toEqual([]); expect(await events()).toEqual([]);
    expect((await rows('refunds_scans'))[0]).toMatchObject({ cursor: null, last_error: 'refund_scan_unresolved' });
    expect((await pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
  });

  it.each(['unverified', 'missing-cursor', 'same-cursor', 'false-complete', 'oversized-page', 'provider-outage'])('retains the cursor and retry schedule for %s pages', async fault => {
    provider.snapshots = [snapshot()];
    provider.transform = page => {
      if (fault === 'unverified') return { ...page, verified: false };
      if (fault === 'missing-cursor') return { ...page, complete: false };
      if (fault === 'same-cursor') return { ...page, complete: false, nextCursor: '1' };
      if (fault === 'false-complete') return { ...page, nextCursor: '1' };
      if (fault === 'oversized-page') return { ...page, snapshots: Array.from({ length: 101 }, () => snapshot()) };
      throw new Error('synthetic outage');
    };
    if (fault === 'same-cursor') { await app.refunds.repository.wakeup(context, await app.refunds.repository.readPayment(context, 'attempt')); await pool.query("UPDATE refunds_scans SET cursor='1'"); }
    const before = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    await app.refunds.runOnce();
    expect(await rows('refunds')).toEqual([]); expect(await events()).toEqual([]);
    const [scan] = await rows('refunds_scans');
    expect(scan).toMatchObject({ cursor: fault === 'same-cursor' ? '1' : null, lease_until: null, last_error: 'refund_scan_unresolved' });
    const after = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime();
    expect(scan.next_at.getTime()).toBeGreaterThanOrEqual(before + 1000);
    expect(scan.next_at.getTime()).toBeLessThanOrEqual(after + 1000);
  });

  it('rejects fake/oversized callbacks, preserves original bytes and uses authenticated wakeups only for reads', async () => {
    const raw = `  ${JSON.stringify(callback(snapshot()), null, 2)}\n`;
    expect((await notify(raw, false, { cookie, origin })).statusCode).toBe(403);
    expect(Buffer.from(provider.received!)).toEqual(Buffer.from(raw));
    expect((await notify('x'.repeat(65537))).statusCode).toBe(413);
    expect(await rows('refunds')).toEqual([]);
    provider.snapshots = [snapshot()];
    expect((await notify({ wakeup: 'correlation' })).statusCode).toBe(202);
    expect(await rows('refunds')).toEqual([]);
    await app.refunds.runOnce(); expect(await events()).toHaveLength(1);
    expect((await notify({ wakeup: 'foreign' })).statusCode).not.toBe(202);
  });

  it('fences expired scan readers and preserves the successor cursor/lease', async () => {
    const repo = app.refunds.repository;
    const [old] = await repo.claim(context, 1, 30000); const payment = await repo.readPayment(context, 'attempt');
    await pool.query("UPDATE refunds_scans SET lease_until=clock_timestamp()-interval '1 second'");
    const [fresh] = await new RefundsRepository(pool, provider).claim(context, 1, 30000);
    expect(BigInt(fresh.token)).toBeGreaterThan(BigInt(old.token));
    await expect(repo.apply(context, payment, snapshot(), 'read', old)).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(repo.finish(context, old, { cursor: 'stale', delayMs: 1, failed: false })).rejects.toMatchObject({ code: 'state_conflict' });
    expect(await rows('refunds')).toEqual([]);
    expect((await rows('refunds_scans'))[0]).toMatchObject({ lease_token: fresh.token, cursor: null });
    await repo.apply(context, payment, snapshot(), 'read', fresh);
    await repo.finish(context, fresh, { cursor: null, delayMs: 60000, failed: false }); expect(await events()).toHaveLength(1);
  });

  it('stops without waiting for an uncancellable provider and never persists its late page', async () => {
    const entered = deferred(), release = deferred(), returned = deferred();
    provider.refunds = async () => {
      entered.resolve(); await release.promise; returned.resolve();
      return { verified: true, complete: true, snapshots: [snapshot()] };
    };
    const service = replica(), work = service.runOnce();
    try {
      await entered.promise; await service.stop(); await work;
      expect((await rows('refunds_scans'))[0]).toMatchObject({ lease_until: null, last_error: 'refund_scan_unresolved' });
      release.resolve(); await returned.promise;
      expect(await rows('refunds')).toEqual([]); expect(await events()).toEqual([]);
    } finally { release.resolve(); await service.stop(); }
  });

  it('retries one immutable refund event after store outage/lost acknowledgement and leaves stock to the store', async () => {
    expect((await notify(callback(snapshot()))).statusCode).toBe(202);
    // Existing payment event is deliberately not due: this scenario tests refund delivery.
    await pool.query("UPDATE outbox SET next_at='2100-01-01' WHERE type='payment.succeeded'");
    const before = await rows('reservations'), [event] = await events();
    const journal: unknown[] = [], applied = new Set<string>(); let stock = 9, outage = true, lost = true;
    const worker = new OutboxWorker(new OutboxRepository(pool), context, async delivery => {
      journal.push(delivery.event);
      if (outage) throw new Error('synthetic store unavailable');
      if (!applied.has(delivery.event.event_id)) { applied.add(delivery.event.event_id); stock += 1; } // store decision
      if (lost) { lost = false; throw new Error('synthetic lost acknowledgement after effect'); }
      return { event_id: delivery.event.event_id, result: 'already_processed' };
    }, { random: () => 0 }); workers.push(worker);
    expect(await worker.runOnce()).toEqual(['needs_retry']); expect(stock).toBe(9);
    outage = false; await pool.query("UPDATE outbox SET next_at='2000-01-01' WHERE type='refund.succeeded'");
    expect(await worker.runOnce()).toEqual(['needs_retry']); expect(stock).toBe(10);
    await pool.query("UPDATE outbox SET next_at='2000-01-01' WHERE type='refund.succeeded'");
    expect(await worker.runOnce()).toEqual(['delivered']); expect(stock).toBe(10);
    expect(journal).toEqual([event.payload, event.payload, event.payload]); expect(applied.size).toBe(1);
    expect((await events())[0]).toMatchObject({ event_id: event.event_id, payload: event.payload, status: 'delivered' });
    expect(await rows('reservations')).toEqual(before);
    expect(await persistence.readOrder(owner, 'order')).toMatchObject({ status: 'paid_pending_business', paid_version_id: 'A' });
  });

  it('continues recovery after session expiry and Redis failure', async () => {
    provider.snapshots = [snapshot()];
    await pool.query("UPDATE guest_sessions SET issued_at='1999-12-31',expires_at='2000-01-01'");
    app.security.limiter.consume = async () => { throw new Error('synthetic Redis outage'); };
    await replica().runOnce(); expect(await events()).toHaveLength(1);
    expect((await ownerGet((await rows('refunds'))[0].id)).statusCode).toBe(401);
  });

  it('production default cannot discover or trust refunds via environment/body/profile claims', async () => {
    const unavailable = unavailableRefundProvider();
    expect(unavailable).toMatchObject({ available: false, profile: 'unverified-mcp' });
    const options = { pool, storeId: 'store', redis: { eval: async () => 1 }, env: { PAYMENT_PROFILE: 'test' } };
    const production = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [createRefundsModule({ ...options, autoStart: false })]);
    try {
      await production.refunds.runOnce();
      expect((await production.inject({ method: 'POST', url: '/provider/refund-notifications', headers: { 'content-type': 'application/json', 'x-offline-proof': 'synthetic-only' }, payload: JSON.stringify(callback(snapshot())) })).statusCode).toBe(403);
      expect(await rows('refunds')).toEqual([]); expect(await rows('refunds_scans')).toEqual([]);
    } finally { await production.close(); }
  });
});
