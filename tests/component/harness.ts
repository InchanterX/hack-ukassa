/** Offline component seams only. No production MCP mapping or Live evidence. */
import { randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { createClient } from 'redis';
import { expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixtureTransport } from './fixture-transport.js';
import { buildApp } from '../../server/src/app.js';
import { runMigrations } from '../../server/src/platform/persistence/migrations.js';
import { PostgresPersistence } from '../../server/src/platform/persistence/repository.js';
import { GUEST_COOKIE } from '../../server/src/platform/security/primitives.js';
import { testDatabase } from '../../server/src/modules/executor/postgres-fixture.js';
import { createExecutorModule } from '../../server/src/modules/executor/entrypoints.js';
import { canonicalPlan, sha256, validatePlan, type ValidationContext } from '../../server/src/modules/plan/index.js';
import { createSessionsModule } from '../../server/src/modules/sessions/index.js';
import { createOrdersModule } from '../../server/src/modules/orders/index.js';
import { createStoreModule } from '../../server/src/modules/store/index.js';
import { createAgentModule } from '../../server/src/modules/agent/index.js';
import { createModelModule } from '../../server/src/modules/model/index.js';
import { createMcpModule } from '../../server/src/modules/mcp/index.js';
import { createPaymentsModule, type CheckoutProvider } from '../../server/src/modules/payments/index.js';
import { createRefundsModule, type RefundProvider } from '../../server/src/modules/refunds/index.js';
import { createReconciliationModule } from '../../server/src/modules/reconciliation/index.js';
import { createOutboxModule } from '../../server/src/modules/outbox/index.js';
import type { PaymentAttempt, PaymentSnapshot } from '../../server/src/modules/payment-provider/index.js';

export const execute = promisify(execFile);
export const emit = (scenario: string, data: Record<string, unknown>) => process.stdout.write(JSON.stringify({ kind: 'component-evidence', scenario, offline: true, production_dsl: false, live: false, ...data }) + '\n');
export const origin = 'https://component.invalid';
export const evidenceRef = `sha256:${'a'.repeat(64)}#synthetic-component`;
export const money = (minor: string) => ({ minor, currency: 'RUB' });
export const pizza = 'Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и по квасу каждому. Самовывоз.';
export const soup = 'Два овощных супа без сельдерея и три морса, доставка, до 1800 ₽.';
export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())); return port;
}
export async function kill(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL') {
  if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, 'exit'); child.kill(signal); await stopped; }
}
let redisSetup: Promise<void> | undefined;
async function ensureRedis() {
  redisSetup ??= (async () => {
    try { await execute('redis-server', ['--version'], { timeout: 5000 }); return; } catch { /* bootstrap only owned Alpine checks */ }
    if (process.getuid?.() !== 0 || !/^ID=alpine$/m.test(await readFile('/etc/os-release', 'utf8'))) throw new Error('Real Redis required: install redis-server or set COMPONENT_REDIS_URL to a disposable database');
    // Other Vitest workers may hold apk's lock. Readiness, not a sleep, decides.
    await expect.poll(async () => {
      try { await execute('redis-server', ['--version'], { timeout: 5000 }); return true; } catch { /* absent */ }
      await execute('apk', ['add', '--no-cache', 'redis'], { timeout: 90000 }).catch(() => undefined);
      try { await execute('redis-server', ['--version'], { timeout: 5000 }); return true; } catch { return false; }
    }, { timeout: 100000, interval: 100 }).toBe(true);
  })();
  await redisSetup;
}
export async function buildFixtures() {
  if (!process.env.COMPONENT_REDIS_URL) await ensureRedis();
  const directory = await mkdtemp(join(tmpdir(), 's5-build-'));
  try {
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await symlink(resolve('node_modules'), join(directory, 'node_modules'), 'dir');
    await execute(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'dev/fixtures/tsconfig.json', '--outDir', join(directory, 'dist')], { timeout: 60000 });
    return { directory, stop: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
export async function fixture(build: string, role: string, cleanups: (() => Promise<unknown>)[], seedPath?: string) {
  const directory = await mkdtemp(join(tmpdir(), 's5-fixture-')), port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child: ChildProcess;
  const stop = async () => { if (child) await kill(child); };
  cleanups.push(async () => { await stop(); await rm(directory, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, [join(build, 'dist/index.js')], { env: { ...process.env, ROLE: role, PORT: String(port),
      FIXTURE_STATE_PATH: join(directory, 'state.json'), ...(seedPath ? { FIXTURE_SEED_PATH: seedPath } : {}) }, stdio: 'ignore' });
    await expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(`Synthetic ${role} exited before readiness`);
      return fetch(base + '/health').then(r => r.status).catch(() => 0);
    }, { timeout: 10000, interval: 20 }).toBe(200);
  }
  await start();
  const post = (path: string, body: unknown, key = 'control') => fetch(base + path, { method: 'POST', headers: {
    'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const get = async (path: string): Promise<any> => (await fetch(base + path, { signal: AbortSignal.timeout(10000) })).json();
  const control = async (path: string, body: unknown) => { const r = await post('/__fixtures/' + path, body); expect(r.status).toBe(200); return r.json(); };
  await control('time', { now: new Date().toISOString() });
  return { base, post, get, control, stop, restart: async () => { await stop(); await start(); } };
}

export async function realRedis(cleanups: (() => Promise<unknown>)[]) {
  let child: ChildProcess | undefined;
  // Only the private Compose driver opts in to service control. A supplied
  // Redis URL alone never authorizes stopping someone else's service.
  const controlPath = process.env.COMPONENT_REDIS_URL ? process.env.COMPONENT_REDIS_CONTROL : undefined;
  let serviceStopped = false;
  const control = async (action: 'stop' | 'start') => {
    const request = randomUUID();
    await writeFile(`${controlPath}-${action}.request`, request);
    await expect.poll(() => readFile(`${controlPath}-${action}.done`, 'utf8').catch(() => ''), { timeout: 15000, interval: 100 }).toBe(request);
  };
  const port = await freePort(), url = process.env.COMPONENT_REDIS_URL ?? `redis://127.0.0.1:${port}`;
  if (!process.env.COMPONENT_REDIS_URL) {
    await ensureRedis();
    child = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    child.on('error', () => {});
    cleanups.push(() => kill(child!));
  }
  const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 1000, reconnectStrategy: false } });
  client.on('error', () => {});
  cleanups.push(async () => { if (client.isOpen) client.destroy(); });
  if (controlPath) cleanups.push(async () => { if (serviceStopped) await control('start'); });
  await expect.poll(async () => {
    try { if (!client.isOpen) await client.connect(); return await client.ping(); } catch { return ''; }
  }, { timeout: 10000, interval: 20 }).toBe('PONG');
  return { client, url, disconnect: async () => {
    if (controlPath) { serviceStopped = true; await control('stop'); }
    if (child) await kill(child); // actual scenario-owned Redis server outage
    if (client.isOpen) client.destroy(); // URL without private control: sever only this client's link
  } };
}

/** An official SDK client for our deliberately invented fixture payment schema. */
export class FixtureProvider implements CheckoutProvider {
  readonly name = 'component-synthetic-mcp'; readonly profile = 'offline-test' as const;
  readonly available = true; readonly currencies = ['RUB']; readonly paymentHosts = ['payment.fixture.invalid']; readonly minimumReserveMs = 100;
  beforeCreate?: (attempt: PaymentAttempt) => Promise<void>;
  transform?: (snapshot: PaymentSnapshot) => PaymentSnapshot;
  constructor(readonly service: Awaited<ReturnType<typeof fixture>>) {}
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const client = new Client({ name: 'component-synthetic-adapter', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', this.service.base)));
      const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 10000 });
      if (result.isError) throw new Error('Synthetic MCP tool failed');
      return result.structuredContent;
    } finally { await client.close(); }
  }
  snapshot(value: any, method: 'authenticated_read' | 'authenticated_callback' = 'authenticated_read'): PaymentSnapshot {
    const snapshot = { providerPaymentId: value.id, correlation: value.correlation, money: value.amount,
      status: value.status, paymentUrl: value.payment_url, expiresAt: value.expires_at, verification: { method, evidenceRef } };
    return this.transform ? this.transform(snapshot) : snapshot;
  }
  async create(attempt: PaymentAttempt, signal: AbortSignal) {
    await this.beforeCreate?.(attempt);
    const value = await this.call('synthetic_create_payment', { attempt_id: attempt.attemptId, logical_order_id: attempt.logicalOrderId,
      order_version_id: attempt.orderVersionId, operation_key: attempt.idempotencyKey, correlation: attempt.correlation, amount: attempt.money }, signal);
    return { kind: 'snapshot' as const, snapshot: this.snapshot(value) };
  }
  async read(attempt: PaymentAttempt, signal: AbortSignal) {
    const value = await this.call('synthetic_get_payment', { correlation: attempt.correlation }, signal);
    return value.status === 'unresolved' ? null : this.snapshot(value);
  }
  async notification(bytes: Uint8Array) {
    let input: any; try { input = JSON.parse(Buffer.from(bytes).toString()); } catch { return { kind: 'rejected' as const }; }
    const reply = await this.service.post('/callbacks/verify', input, randomUUID());
    if (!reply.ok) return { kind: 'rejected' as const };
    const value = (await reply.json()).snapshot;
    return { kind: 'verified' as const, snapshot: this.snapshot(value, 'authenticated_callback') };
  }
  // Refund provider uses a separate object because its callback result is typed differently.
  refundPort(): RefundProvider {
    return { name: this.name, profile: this.profile, available: true, currencies: this.currencies,
      refunds: async (payment, _cursor, signal) => {
        const page = await this.call('synthetic_list_refunds', { payment_id: payment.providerPaymentId }, signal);
        return { verified: true, complete: page.complete, snapshots: page.refunds.map((r: any) => ({ providerRefundId: r.id,
          providerPaymentId: r.payment_id, correlation: r.correlation, amount: r.amount, status: r.status, occurredAt: r.occurred_at,
          verification: { method: 'authenticated_read', evidenceRef } })) };
      }, notification: async () => ({ kind: 'rejected' }) };
  }
}

export async function world(role: 'store-a' | 'store-b', build: string, databaseUrl: string, knownRecipe = true, timing: { paymentTimeoutMs?: number } = {}) {
  const cleanups: (() => Promise<unknown>)[] = [];
  const close = async () => {
    const failures: unknown[] = [];
    while (cleanups.length) { try { await cleanups.pop()!(); } catch (error) { failures.push(error); } }
    if (failures.length) throw new AggregateError(failures, 'Component cleanup failed');
  };
  try {
    const schema = `component_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: databaseUrl });
    cleanups.push(() => admin.end());
    await admin.query(`CREATE SCHEMA "${schema}"`); cleanups.push(() => admin.query(`DROP SCHEMA "${schema}" CASCADE`));
    await runMigrations({ connectionString: databaseUrl, schema });
    const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}`, max: 12 });
    admin.on('error', () => {}); pool.on('error', () => {});
    cleanups.push(() => pool.end());
    const seed = JSON.parse(await readFile('dev/checks/fixtures-seed.json', 'utf8'));
    // Independent known recipe; the original opaque dough seed is also tested.
    if (knownRecipe) seed.products[0].ingredients = ['мука', 'вода', 'томат', 'сыр', 'перец'];
    const seedDir = await mkdtemp(join(tmpdir(), 's5-recipe-')); cleanups.push(() => rm(seedDir, { recursive: true, force: true }));
    const seedPath = join(seedDir, 'seed.json'); await writeFile(seedPath, JSON.stringify(seed));
    const store = await fixture(build, role, cleanups, seedPath), payment = await fixture(build, 'payment-mcp', cleanups), model = await fixture(build, 'model', cleanups);
    const redis = await realRedis(cleanups), provider = new FixtureProvider(payment);
    const integrationId = `synthetic-${role}-v1`;
    const openapi = await readFile(`dev/fixtures/openapi/${role}.json`), docs = await readFile('dev/fixtures/openapi/README.md');
    const plan = JSON.parse(await readFile(`dev/fixtures/data/${role}.plan.json`, 'utf8'));
    const policy: ValidationContext['operationPolicy'] = {};
    const purpose = { search_products: 'search', get_product: 'detail', prepare_order: 'prepare', get_order: 'get', cancel_order: 'cancel', deliver_event: 'events', price_history: 'history' } as const;
    for (const [name, operation] of Object.entries(plan.operations) as [keyof typeof purpose, any][]) for (const step of operation.steps) {
      policy[step.operation_id] = { purposes: [purpose[name]], ...(step.idempotency ? { idempotency: [{ location: 'header', field: 'Idempotency-Key', evidence: 'dev/fixtures/openapi/README.md synthetic replay guarantee' }] } : {}) };
      if (name === 'deliver_event') policy[step.operation_id].acknowledgements = {
        payment: Object.fromEntries(['event_id', 'result', 'fulfillment_outcome', 'reservation_status', 'reason'].map(field => [field, { path: '/' + field, evidence: 'fixture typed outcome protocol' }])),
        refund: Object.fromEntries(['event_id', 'result'].map(field => [field, { path: '/' + field, evidence: 'fixture refund delivery protocol' }])) };
    }
    const validation = { openapi, docs, operationPolicy: policy, dependencies: { prepare_order: ['get_product'] as ['get_product'] } };
    const report = validatePlan(JSON.stringify(plan), validation);
    const config = { storeId: 'store', integrationVersionId: integrationId, serverUrl: store.base,
      destinations: { allowlist: [{ origin: store.base, internal: { operatorPermission: 'isolated component fixture only' } }], timeoutMs: 2000, maxRequestBytes: 262144, maxResponseBytes: 2097152 },
      replay: Object.fromEntries(Object.keys(policy).filter(id => policy[id].idempotency).map(id => [id, { evidence: 'fixture reviewed replay', originalKey: true as const, sameResult: true as const, concurrentSafe: true as const }])) };
    await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status)
      VALUES ($1,'store',$2,$3,'1',$4,$5,'active')`, [integrationId, store.base, sha256(openapi), plan, sha256(canonicalPlan(plan))]);
    for (const name of Object.keys(plan.operations)) await pool.query(`INSERT INTO integration_capabilities(integration_version_id,capability,status) VALUES ($1,$2,'supported')`, [integrationId, name]);
    const replicas: Awaited<ReturnType<typeof buildApp>>[] = [], clients: Client[] = [];
    cleanups.push(async () => { for (const c of clients) await c.close().catch(() => {}); for (const a of replicas) await a.close(); });
    const makeApp = async (history = true) => {
      const options = { pool, storeId: 'store', redis: redis.client, env: { RATE_BURST: '1000', RATE_REQUESTS_PER_MINUTE: '1000', TURN_MAX_STEPS: '20', MODEL_URL: model.base,
        TARIFF_INPUT_USD_PER_MILLION: '0.28', TARIFF_OUTPUT_USD_PER_MILLION: '0.42', MODEL_API_KEY_ENV: 'COMPONENT_MODEL_KEY', COMPONENT_MODEL_KEY: randomUUID(), RESERVATION_TTL_SECONDS: '7200' } };
      const transport = fixtureTransport(pool, store.base, role, integrationId);
      const app = await buildApp({ publicOrigin: origin, port: 8080, host: '127.0.0.1' }, [createSessionsModule(options),
        createExecutorModule(options),
        { name: 'static-fixture-plan-selection', async register(instance) {
          // Substitute ONLY integration selection; execution/policy/store/agent/orders are real.
          instance.storeTools = Object.fromEntries(['forAgent', 'forBrowser', 'forMachine'].map(kind => [kind, (request: any, cart: any) => {
            const identity = kind === 'forMachine' ? instance.security.machine(request) : instance.security.guest(request);
            return { execute: async (operation: any, args: any, signal: AbortSignal) => {
              await instance.security.repository.liveGuest(pool, identity);
              return transport(operation, args, { kind: 'owner', storeId: identity.storeId, principalId: identity.principalId }, signal, cart);
            } };
          }])) as any;
          instance.decorate('integration', { execute: async (_id: string, operation: any, args: unknown, principal: any, _trusted: unknown, signal: AbortSignal) => transport(operation, args, principal, signal),
            repository: { drift: async () => {} } } as any);
        } }, createOrdersModule(options), createPaymentsModule({ ...options, provider, autoStart: false, timeoutMs: timing.paymentTimeoutMs ?? 2000 }),
        createReconciliationModule(), createStoreModule({ ...options, execution: config, priceHistoryEnabled: history }),
        createModelModule(options), createAgentModule(options), createMcpModule(options),
        createRefundsModule({ ...options, provider: provider.refundPort(), autoStart: false }),
        createOutboxModule({ pool, storeId: 'store', autoStart: false, deliver: (delivery, ctx, signal) => transport('deliver_event', delivery.event, ctx, signal) })]);
      replicas.push(app); await app.ready(); return app;
    };
    const app = await makeApp();
    const guest = await app.security.repository.create('guest', 86400, 2592000), cookie = `${GUEST_COOKIE}=${guest.token}`;
    const request = (method: any, url: string, payload?: any, instance = app, headers: Record<string, string> = {}) => instance.inject({ method, url, headers: { origin, cookie, ...headers }, ...(payload === undefined ? {} : { payload }) });
    const state = async (instance = app) => { const r = await request('GET', '/api/session/state', undefined, instance); expect(r.statusCode).toBe(200); return r.json(); };
    const connect = async (token: string, instance = app) => {
      if (!instance.server.listening) await instance.listen({ host: '127.0.0.1', port: 0 });
      const c = new Client({ name: 'component-store-buyer', version: '1' }); clients.push(c);
      await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', instance.listeningOrigin), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return c;
    };
    const script = async (items: { query: string; source: string; quantity: number }[]) => model.control('model', { messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: randomUUID(), type: 'function', function: { name: 'resolve_request', arguments: JSON.stringify({ items }) } }] },
      { role: 'assistant', content: '{"done":true}' } ] });
    const chat = async (text: string, items?: { query: string; source: string; quantity: number }[]) => {
      if (items) await script(items);
      return request('POST', '/api/chat/runs', { conversation_id: (await state()).conversation.id, operation_key: randomUUID(), text });
    };
    const prepare = async (which: 'pizza' | 'soup' = 'soup') => {
      const response = await chat(which === 'soup' ? soup : pizza, which === 'soup' ? [
        { query: 'суп', source: 'Два овощных супа', quantity: 2 }, { query: 'морс', source: 'три морса', quantity: 3 },
      ] : [{ query: 'пицца', source: 'пицца без грибов', quantity: 1 }, { query: 'квас', source: 'по квасу каждому', quantity: 2 }]);
      expect(response.statusCode).toBe(200); expect(response.json(), JSON.stringify(response.json())).toMatchObject({ status: 'completed' });
      const order = (await state()).orders[0]; expect(order).toBeDefined(); return order;
    };
    const consent = (order: any, decision = 'confirm', instance = app) => request('POST', `/api/orders/${order.id}/consent`, { version_id: order.current_version_id, decision }, instance);
    const begin = (order: any, key: string = randomUUID(), instance = app) => request('POST', `/api/orders/${order.id}/payment`, { version_id: order.current_version_id, operation_key: key }, instance);
    const due = async () => pool.query(`UPDATE reconciliation_jobs SET next_at='2000-01-01' WHERE status IN ('pending','needs_retry'); UPDATE outbox SET next_at='2000-01-01' WHERE status='needs_retry'`);
    return { app, pool, schema, close, report, validation, plan, store, payment, model, redis, provider, makeApp, guest, cookie, request, state, connect, prepare, chat, script, consent, begin, due,
      persistence: new PostgresPersistence(pool), ctx: { kind: 'financial-worker' as const, storeId: 'store' },
      owner: { kind: 'owner' as const, storeId: 'store', principalId: guest.identity.principalId } };
  } catch (error) { await close(); throw error; }
}
export { testDatabase };
export type World = Awaited<ReturnType<typeof world>>;
