import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPostgresExecutor, Executor, PostgresOrdersPolicy, type ExecutorConfig, type PolicyRequest } from './index.js';
import { canonicalPlan, sha256 } from '../plan/index.js';
import { compositeFixture, obj, original, str } from '../plan/test-fixtures.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import type { OwnerContext, VersionInput } from '../../platform/persistence/ports.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { testDatabase } from './postgres-fixture.js';

const owner: OwnerContext = { kind: 'owner', storeId: 'store', principalId: 'guest' };
const worker = { kind: 'financial-worker', storeId: 'store' } as const;
const money = { minor: '1000', currency: 'RUB' };
const input = { local_order_id: 'order', operation_key: 'original-key', items: [{ product_id: ' 001 ', quantity: 2 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 };
const snapshot = () => ({ local_order_id: 'ignored', logical_order_id: 'ignored', version_id: 'ignored', integration_version_id: 'integration', external_order_id: ' 00/order ',
  lines: [{ product_id: ' 001 ', name: 'Synthetic item', quantity: 2, unit_price: { ...money, minor: '500' }, line_total: money }], fulfillment: input.fulfillment, total: money,
  reservation: { reservation_id: ' 00/reserve ', status: 'active', expires_at: '2100-01-01T00:00:00Z' }, prepared_at: '2026-12-03T00:00:00Z' });
const version = (id: string): VersionInput => ({ id, externalOrderId: `external-${id}`, integrationVersionId: 'integration', lines: snapshot().lines,
  fulfillment: input.fulfillment, total: money, reservationId: `reserve-${id}`, reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: `fingerprint-${id}` });
let db: Awaited<ReturnType<typeof testDatabase>>, admin: pg.Pool, pool: pg.Pool, repo: PostgresPersistence, schema: string;
let server: Server, config: ExecutorConfig, f: ReturnType<typeof compositeFixture>;
let journal: { path: string; key?: string; body: any }[], effects: Map<string, number>, replies: Map<string, unknown>;
let beforeReply: ((path: string) => Promise<void>) | undefined, lostReply: boolean;
const request = (args = input): PolicyRequest => ({ operation: 'prepare_order', input: args, argsFingerprint: sha256(canonicalPlan(args)), storeId: 'store', integrationVersionId: 'integration', principal: owner });
const run = () => createPostgresExecutor(JSON.stringify(f.plan), f.context, config, pool);
const intents = async () => (await pool.query('SELECT * FROM operation_intents ORDER BY created_at,id')).rows;
async function seedA() {
  await repo.saveVersion(owner, 'order', '0', version('A'));
  await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
  await repo.beginAttempt(owner, 'order', { id: 'attempt-A', versionId: 'A', revision: '1', fingerprint: 'fingerprint-A', provider: 'synthetic', operationKey: 'pay-key-A', correlation: 'correlation-A', argsFingerprint: 'pay-args-A', total: money, minimumReserveMs: 0 });
}

describe('production shared orders policy with PostgreSQL 17 and HTTP', () => {
  beforeAll(async () => { db = await testDatabase(); admin = new pg.Pool({ connectionString: db.url }); }, 120000);
  beforeEach(async () => {
    schema = `policy_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`); await runMigrations({ connectionString: db.url, schema });
    pool = new pg.Pool({ connectionString: db.url, options: `-c search_path=${schema}` }); repo = new PostgresPersistence(pool);
    await pool.query("INSERT INTO principals(id,store_id,kind) VALUES ('guest','store','guest'),('other','store','guest')");
    await pool.query("INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status) VALUES ('integration','store','https://synthetic.invalid','hash','1','{}','digest','active')");
    await repo.createOrder(owner, 'order');
    f = compositeFixture();
    // Real normalized plans inject local identities from the committed server context.
    f.plan.operations.prepare_order.output = { source: 'object', fields: Object.fromEntries(Object.keys(snapshot()).map(key => [key,
      ['local_order_id', 'logical_order_id', 'version_id'].includes(key) ? { source: 'context', name: key === 'version_id' ? 'order_version_id' : key } : { source: 'step', step_id: 'reserve', path: `/${key}` }])) };
    f.api.paths['/cancel'] = { post: { operationId: 'cancel', requestBody: { required: true, content: { 'application/json': { schema: obj({ external_order_id: str, reason: str, request_key: str }) } } }, responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/CancelOutput' } } } } } } };
    f.context.operationPolicy.cancel = { purposes: ['cancel'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic cancel replay' }] };
    f.plan.operations.cancel_order = { steps: [{ id: 'cancel', operation_id: 'cancel', idempotency: { location: 'body', field: 'request_key', value: original }, request: { body: { source: 'input', path: '' } } }], output: { source: 'step', step_id: 'cancel', path: '' } };
    // operation_key is bound by the executor as request_key, not sent as an extra field.
    f.plan.operations.cancel_order.steps[0].request.body = { source: 'object', fields: { external_order_id: { source: 'input', path: '/external_order_id' }, reason: { source: 'input', path: '/reason' } } };
    f.plan.capabilities.cancel_order = { enabled: true, depends_on: [] };
    f.api.paths['/order'] = { get: { operationId: 'order', parameters: [{ name: 'external_order_id', in: 'query', required: true, schema: str }], responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderOutput' } } } } } } };
    f.context.operationPolicy.order = { purposes: ['get'] };
    f.plan.operations.get_order = { steps: [{ id: 'read', operation_id: 'order', request: { query: { external_order_id: { source: 'input', path: '/external_order_id' } } } }], output: { source: 'step', step_id: 'read', path: '' } };
    f.plan.capabilities.get_order = { enabled: true, depends_on: [] }; f.event(); f.refresh();
    journal = []; effects = new Map(); replies = new Map(); beforeReply = undefined; lostReply = false;
    server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      const path = new URL(req.url!, 'http://synthetic.invalid').pathname;
      const key = `${path}:${body.request_key ?? req.headers['idempotency-key'] ?? ''}`;
      journal.push({ path, key, body });
      if (!replies.has(key)) {
        effects.set(path, (effects.get(path) ?? 0) + 1);
        const out = snapshot();
        replies.set(key, path === '/estimate' ? { estimate_id: ' 00/estimate ' } : path === '/cancel' ? { external_order_id: body.external_order_id, canceled: true, reservation_status: 'released' } : path === '/events' ? { payment: { event_id: body.event_id, result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' }, refund: { event_id: body.event_id, result: 'processed' } } : path === '/order' ? { external_order_id: out.external_order_id, lines: out.lines, fulfillment: out.fulfillment, total: out.total, reservation: out.reservation, store_status: 'reserved', checked_at: out.prepared_at } : out);
      }
      if (beforeReply) await beforeReply(path);
      if (lostReply && path === '/reserve') { lostReply = false; res.destroy(); return; }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(replies.get(key)));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config = { storeId: 'store', integrationVersionId: 'integration', serverUrl: origin, destinations: { allowlist: [{ origin, internal: { operatorPermission: 'explicit synthetic store test permission' } }], timeoutMs: 2000, maxRequestBytes: 65536, maxResponseBytes: 65536 },
      replay: Object.fromEntries(['calculate_estimate', 'allocate_estimate'].map(name => [name, { evidence: 'synthetic reviewed replay', originalKey: true, sameResult: true, concurrentSafe: true }])) };
  });
  afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); });
  afterAll(async () => { await admin?.end(); await db?.stop(); });

  it('atomically saves immutable snapshot, reservation and result; restart replay makes no HTTP', async () => {
    const result = await run().execute('prepare_order', input, owner) as any;
    const intent = (await intents())[0];
    expect(result).toEqual({ ...snapshot(), local_order_id: 'order', logical_order_id: 'order', version_id: intent.id });
    expect(await repo.readOrder(owner, 'order')).toMatchObject({ current_version_id: intent.id, revision: '2', paid_version_id: null, status: 'awaiting_confirmation' });
    expect((await pool.query('SELECT id,external_order_id,lines,total_minor,currency,fingerprint FROM order_versions')).rows).toEqual([{ id: intent.id, external_order_id: ' 00/order ', lines: snapshot().lines, total_minor: '1000', currency: 'RUB', fingerprint: fingerprint(result) }]);
    expect((await pool.query('SELECT order_version_id,reservation_id,status FROM reservations')).rows).toEqual([{ order_version_id: intent.id, reservation_id: ' 00/reserve ', status: 'active' }]);
    expect(intent).toMatchObject({ status: 'completed', result, operation_key: input.operation_key });
    expect(await run().execute('prepare_order', input, owner)).toEqual(result);
    await expect(run().execute('prepare_order', { ...input, requested_ttl_seconds: 30 }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(journal.map(j => j.body)).toEqual([{ items: input.items, request_key: input.operation_key }, { estimate_id: ' 00/estimate ', request_key: input.operation_key }]);
  });

  it('recovers lost reply using persisted estimate and original identity, one reserve effect', async () => {
    lostReply = true;
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    const intent = (await intents())[0];
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
    const result = await run().execute('prepare_order', input, owner) as any;
    expect(result.version_id).toBe(intent.id);
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve', '/reserve']);
    expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
  });

  it('executes A through the same production policy as one POST and saves the real snapshot', async () => {
    f.api.paths['/prepare'] = { post: structuredClone(f.api.paths['/estimate'].post) };
    f.api.paths['/prepare'].post.operationId = 'prepare_one';
    f.api.paths['/prepare'].post.responses = structuredClone(f.api.paths['/reserve'].post.responses);
    f.context.operationPolicy.prepare_one = { purposes: ['prepare'], idempotency: [{ location: 'body', field: 'request_key', evidence: 'synthetic A replay' }] };
    const step = structuredClone(f.plan.operations.prepare_order.steps[0]); step.operation_id = 'prepare_one'; step.id = 'reserve';
    f.plan.operations.prepare_order.steps = [step]; f.refresh();
    const result = await run().execute('prepare_order', input, owner) as any;
    expect(await run().execute('prepare_order', input, owner)).toEqual(result);
    expect(journal).toEqual([{ path: '/prepare', key: '/prepare:original-key', body: { items: input.items, request_key: input.operation_key } }]);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe(result.version_id);
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: result.version_id }]);
    expect([...effects]).toEqual([['/prepare', 1]]);
  });

  it('cannot change keys or arguments to bypass unresolved effects, or replay without proof', async () => {
    config.replay = {}; lostReply = true;
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'operation_unknown' });
    await expect(run().execute('prepare_order', { ...input, requested_ttl_seconds: 30 }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(run().execute('prepare_order', { ...input, operation_key: 'another-key' }, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal.map(j => j.path)).toEqual(['/estimate', '/reserve']);
    expect((await intents()).map(intent => intent.status)).toEqual(['unknown']);
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
  });

  it('rolls back snapshot and reservation together on a completion failure and recovers saved steps', async () => {
    await pool.query(`CREATE FUNCTION fail_reserve() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE='23514'; END $$;
      CREATE TRIGGER injected BEFORE INSERT ON reservations FOR EACH ROW EXECUTE FUNCTION fail_reserve()`);
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBeNull();
    expect((await intents())[0].status).toBe('unknown');
    await pool.query('DROP TRIGGER injected ON reservations');
    config.replay = {};
    await run().execute('prepare_order', input, owner);
    expect(journal).toHaveLength(2); expect((await intents())[0].status).toBe('completed');
  });

  it('rejects late final HTTP response after edit; no stale snapshot/reservation/result applies', async () => {
    beforeReply = async path => { if (path === '/reserve') await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B')); };
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: 'B' }]);
    expect((await pool.query('SELECT order_version_id FROM reservations')).rows).toEqual([{ order_version_id: 'B' }]);
    expect((await intents())[0]).toMatchObject({ status: 'processing', result: null });
    expect((await pool.query("SELECT status,result FROM operation_steps WHERE step_id='reserve'")).rows).toEqual([{ status: 'processing', result: null }]);
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'stale_version' });
    expect(journal).toHaveLength(2);
  });

  it('rejects edit between durable last step and atomic completion using the production policy', async () => {
    class EditedCompletion extends PostgresOrdersPolicy {
      override async complete(...args: Parameters<PostgresOrdersPolicy['complete']>) {
        await repo.saveVersion(owner, 'order', (await repo.readOrder(owner, 'order')).revision, version('B'));
        return super.complete(...args);
      }
    }
    const exec = new Executor(JSON.stringify(f.plan), f.context, config, repo, new EditedCompletion(pool));
    await expect(exec.execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([{ id: 'B' }]);
    expect((await intents())[0]).toMatchObject({ status: 'processing', result: null });
  });

  it('rejects a stale fence at completion without changing state', async () => {
    const policy = new PostgresOrdersPolicy(pool), req = request(), guard = await policy.prepare(req);
    const first = await repo.fenceIntent(owner, 'order', guard.intent);
    await repo.fenceIntent(owner, 'order', first);
    const result = { ...snapshot(), local_order_id: 'order', logical_order_id: 'order', version_id: guard.intent.id };
    await expect(policy.complete(req, guard, first, result)).rejects.toMatchObject({ code: 'stale_version' });
    expect((await pool.query('SELECT id FROM order_versions')).rows).toEqual([]);
  });

  it.each(['created', 'pending', 'unknown', 'succeeded'])('blocks reserve-A reprepare and cancel before HTTP behind %s payment', async status => {
    await seedA();
    if (status === 'succeeded') await repo.applyVerifiedSuccess(worker, 'order', { attemptId: 'attempt-A', providerPaymentId: 'provider-A', correlation: 'correlation-A', amount: money, evidenceRef: 'synthetic evidence' });
    else if (status !== 'created') await pool.query('UPDATE payment_attempts SET status=$1 WHERE id=$2', [status, 'attempt-A']);
    await expect(run().execute('prepare_order', input, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    await expect(run().execute('cancel_order', { external_order_id: 'external-A', operation_key: 'cancel', reason: 'buyer request' }, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    const { local_order_id, ...withoutId } = input;
    await expect(run().execute('prepare_order', withoutId, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toEqual([]); expect([...effects]).toEqual([]); expect(await intents()).toEqual([]);
    expect((await pool.query('SELECT order_version_id,operation_key,status FROM payment_attempts')).rows).toEqual([{ order_version_id: 'A', operation_key: 'pay-key-A', status }]);
  });

  it('blocks begin against a prepared mutation under the same logical-order guard', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A')); await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
    const guard = await new PostgresOrdersPolicy(pool).prepare(request());
    await expect(repo.beginAttempt(owner, 'order', { id: 'attempt', versionId: 'A', revision: guard.intent.revision, fingerprint: 'fingerprint-A', provider: 'synthetic', operationKey: 'payment', correlation: 'correlation', argsFingerprint: 'args', total: money, minimumReserveMs: 0 })).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await pool.query('SELECT id FROM payment_attempts')).rows).toEqual([]); expect(journal).toEqual([]);
  });

  it('cannot bypass shared orders policy by mapping normalized cancel to GET', async () => {
    const operation = structuredClone(f.api.paths['/cancel'].post);
    delete operation.requestBody;
    operation.parameters = ['external_order_id', 'reason'].map(name => ({ name, in: 'query', required: true, schema: str }));
    f.api.paths['/cancel'] = { get: operation };
    const step = f.plan.operations.cancel_order.steps[0]; delete step.idempotency;
    step.request = { query: { external_order_id: { source: 'input', path: '/external_order_id' }, reason: { source: 'input', path: '/reason' } } }; f.refresh();
    await seedA();
    const args = { external_order_id: 'external-A', operation_key: 'cancel', reason: 'buyer request' };
    await expect(run().execute('cancel_order', args, owner)).rejects.toMatchObject({ code: 'state_conflict' });
    const missingPolicy = new Executor(JSON.stringify(f.plan), f.context, config, repo);
    await expect(missingPolicy.execute('cancel_order', args, owner)).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(journal).toEqual([]); expect(await intents()).toEqual([]);
  });

  it('rejects foreign principal/store/worker and foreign external ID before network', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A'));
    for (const principal of [{ ...owner, principalId: 'other' }, { ...owner, storeId: 'foreign' }, worker]) {
      await expect(run().execute('prepare_order', input, principal)).rejects.toBeDefined();
      await expect(run().execute('get_order', { external_order_id: 'external-A' }, principal)).rejects.toBeDefined();
      await expect(run().execute('cancel_order', { external_order_id: 'external-A', operation_key: 'cancel', reason: 'buyer request' }, principal)).rejects.toBeDefined();
    }
    expect(journal).toEqual([]); expect(await intents()).toEqual([]);
  });

  it('reprepare preserves original version/consent, applies a new immutable version, and replays after current changed', async () => {
    await repo.saveVersion(owner, 'order', '0', version('A')); await repo.confirmVersion(owner, 'order', '1', 'A', 'fingerprint-A');
    const result = await run().execute('prepare_order', input, owner) as any;
    expect((await intents())[0]).toMatchObject({ scope: 'reprepare', reservation_version_id: 'A', status: 'completed' });
    expect((await repo.readOrder(owner, 'order'))).toMatchObject({ current_version_id: result.version_id, revision: '3', status: 'awaiting_confirmation' });
    expect((await pool.query('SELECT order_version_id FROM consents')).rows).toEqual([{ order_version_id: 'A' }]);
    await repo.saveVersion(owner, 'order', '3', version('B'));
    expect(await run().execute('prepare_order', input, owner)).toEqual(result); expect(journal).toHaveLength(2);
    expect((await repo.readOrder(owner, 'order')).current_version_id).toBe('B');
  });

  it('cancel atomically releases original reservation and returns its saved result on replay', async () => {
    await run().execute('prepare_order', input, owner);
    const args = { external_order_id: ' 00/order ', operation_key: 'cancel-key', reason: 'buyer request' };
    expect(await run().execute('get_order', { external_order_id: args.external_order_id }, owner)).toMatchObject({ external_order_id: args.external_order_id, total: money });
    const result = await run().execute('cancel_order', args, owner);
    expect(result).toEqual({ external_order_id: args.external_order_id, canceled: true, reservation_status: 'released' });
    expect((await repo.readOrder(owner, 'order')).status).toBe('canceled');
    expect((await pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'released' }]);
    expect(await run().execute('cancel_order', args, owner)).toEqual(result);
    await expect(run().execute('cancel_order', { ...args, reason: 'changed' }, owner)).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(effects.get('/cancel')).toBe(1); expect(journal.filter(j => j.path === '/cancel')).toHaveLength(1);
  });

  it('allocates one first-order identity and replays it across replicas without minting another order', async () => {
    const fresh = { ...owner, principalId: 'other' }, { local_order_id, ...args } = input;
    const outcomes = await Promise.allSettled([run().execute('prepare_order', args, fresh), run().execute('prepare_order', args, fresh)]);
    expect(outcomes.some(outcome => outcome.status === 'fulfilled')).toBe(true);
    const result = await run().execute('prepare_order', args, fresh) as any;
    expect((await repo.readOrder(fresh, result.local_order_id)).current_version_id).toBe(result.version_id);
    expect((await pool.query("SELECT id FROM logical_orders WHERE principal_id='other'")).rows).toEqual([{ id: result.local_order_id }]);
    expect([...effects]).toEqual([['/estimate', 1], ['/reserve', 1]]);
    await expect(run().execute('prepare_order', { ...args, operation_key: 'new-key' }, fresh)).rejects.toMatchObject({ code: 'state_conflict' });
  });

  it('binds worker event to immutable paid A at current B and leaves acknowledgement lease-fenced', async () => {
    await seedA(); await repo.saveVersion(owner, 'order', '1', version('B'));
    await repo.applyVerifiedSuccess(worker, 'order', { attemptId: 'attempt-A', providerPaymentId: 'provider-A', correlation: 'correlation-A', amount: money, evidenceRef: 'synthetic evidence' });
    const event = (await pool.query('SELECT * FROM outbox')).rows[0];
    await expect(run().execute('deliver_event', { ...event.payload, order_version_id: 'B' }, worker)).rejects.toMatchObject({ code: 'state_conflict' });
    expect(journal).toEqual([]);
    expect(await run().execute('deliver_event', event.payload, worker)).toMatchObject({ event_id: event.event_id, fulfillment_outcome: 'fulfilled', reservation_status: 'committed' });
    expect((await intents())[0]).toMatchObject({ order_version_id: 'A', operation_key: event.event_id, status: 'completed' });
    expect((await repo.readOrder(owner, 'order'))).toMatchObject({ current_version_id: 'B', paid_version_id: 'A', status: 'paid_pending_business' });
    expect((await pool.query('SELECT status FROM outbox')).rows).toEqual([{ status: 'pending' }]);
    expect((await pool.query("SELECT status FROM reservations WHERE order_version_id='A'")).rows).toEqual([{ status: 'active' }]);
    await run().execute('deliver_event', event.payload, worker); expect(journal).toHaveLength(1);
  });
});
