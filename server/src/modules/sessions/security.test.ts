import { randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chown, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import argon2 from 'argon2';
import pg from 'pg';
import { createClient } from 'redis';
import { buildApp } from '../../app.js';
import { runMigrations } from '../../platform/persistence/migrations.js';
import { PostgresPersistence } from '../../platform/persistence/repository.js';
import { credentialHash, scopedKey, type Identity } from '../../platform/security/primitives.js';
import { DistributedLimiter } from '../../platform/security/limiter.js';
import { createOperatorModule } from '../operator/index.js';
import { createSessionsModule } from './index.js';

const execute = promisify(execFile);
const origin = 'https://shop.example.test';
const config = { publicOrigin: origin, port: 8080, host: '127.0.0.1' };
const password = randomBytes(32).toString('base64url');
let hash: string;
let schema: string;
let databaseUrl: string;
let admin: pg.Pool;
let pool: pg.Pool;
let pool2: pg.Pool;
let cache: ReturnType<typeof createClient>;
let cache2: ReturnType<typeof createClient>;
let redisProcess: ChildProcess | undefined;
let stopPostgres: (() => Promise<void>) | undefined;
let directory: string;
let apps: FastifyInstance[] = [];
let storeId: string;
let redisUnavailable = false;
const keys = new Set<string>();

async function port(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const number = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return number;
}
async function installed(binary: string, version: string[]): Promise<boolean> {
  try { await execute(binary, version, { timeout: 5000 }); return true; } catch { return false; }
}
async function bootstrap(): Promise<void> {
  // Reuse a configured PostgreSQL only within a new disposable schema. Local
  // fallbacks own their processes/directories; no shared DB/cache is flushed.
  databaseUrl = process.env.PERSISTENCE_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
  if (!databaseUrl || !await (async () => {
    const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
    try { await client.connect(); return true; } catch { return false; } finally { await client.end(); }
  })()) {
    if (!await installed('pg_ctl', ['--version'])) {
      const alpine = await readFile('/etc/os-release', 'utf8');
      if (process.getuid?.() !== 0 || !/^ID=alpine$/m.test(alpine)) throw new Error('Security tests require PostgreSQL 17');
      await execute('apk', ['add', '--no-cache', 'postgresql17'], { timeout: 90000 });
    }
    const { stdout } = await execute('pg_ctl', ['--version'], { timeout: 5000 });
    if (!/\b17\./.test(stdout)) throw new Error('Security tests require PostgreSQL 17');
    const data = join(directory, 'pg');
    let user: { uid?: number; gid?: number } = {};
    if (process.getuid?.() === 0) {
      const uid = await execute('id', ['-u', 'postgres'], { timeout: 5000 });
      const gid = await execute('id', ['-g', 'postgres'], { timeout: 5000 });
      user = { uid: Number(uid.stdout.trim()), gid: Number(gid.stdout.trim()) };
      await chown(directory, user.uid!, user.gid!);
    }
    const run = (binary: string, args: string[]) => execute(binary, args, { ...user, timeout: 20000 });
    await run('initdb', ['-D', data, '--auth=trust', '--username=ukassa', '--no-locale', '--encoding=UTF8']);
    const pgPort = await port();
    stopPostgres = async () => { await run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', '-t', '10', 'stop']); };
    await run('pg_ctl', ['-D', data, '-l', join(directory, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${pgPort} -k ${directory}`, '-w', '-t', '15', 'start']);
    databaseUrl = `postgres://ukassa@127.0.0.1:${pgPort}/postgres`;
  }
  if (!await installed('redis-server', ['--version'])) {
    const alpine = await readFile('/etc/os-release', 'utf8');
    if (process.getuid?.() !== 0 || !/^ID=alpine$/m.test(alpine)) throw new Error('Security tests require Redis');
    await execute('apk', ['add', '--no-cache', 'redis'], { timeout: 90000 });
  }
  const redisPort = await port();
  redisProcess = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(redisPort), '--save', '', '--appendonly', 'no', '--dir', directory], { stdio: 'ignore' });
  redisProcess.on('error', () => undefined);
  const url = `redis://127.0.0.1:${redisPort}`;
  cache = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 500, reconnectStrategy: false } });
  cache2 = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 500, reconnectStrategy: false } });
  cache.on('error', () => undefined); cache2.on('error', () => undefined);
  const deadline = Date.now() + 10000;
  for (;;) {
    try { await cache.connect(); break; }
    catch { if (Date.now() >= deadline) throw new Error('Test Redis readiness deadline exceeded'); await delay(20); }
  }
  await cache2.connect();
}
function redisAdapter(client = cache) {
  return { async eval(script: string, args: { keys: string[]; arguments: string[] }) {
    if (redisUnavailable) throw new Error('Injected Redis outage');
    args.keys.forEach(key => keys.add(key));
    return client.eval(script, args);
  } };
}
async function replica(second = false, overrides: NodeJS.ProcessEnv = {}, store = storeId) {
  const options = { pool: second ? pool2 : pool, redis: redisAdapter(second ? cache2 : cache), storeId: store,
    env: { OPERATOR_PASSWORD_HASH: hash, RATE_BURST: '1000', RATE_REQUESTS_PER_MINUTE: '1000', ...overrides } };
  // Operator registers first in real discovery too. A single shared runtime must
  // protect routes registered by other modules, including MCP transport sessions.
  const app = await buildApp(config, [createOperatorModule(options), createSessionsModule(options), {
    name: 'test-consumers', async register(server) {
      server.get('/api/operator/review', async request => ({ role: server.security.operator(request).kind }));
      for (const [prefix, field] of [['conversations', 'conversation_id'], ['results', 'result_id'], ['carts', 'cart_id'], ['orders', 'order_id'], ['payments', 'attempt_id'], ['refunds', 'refund_id']]) {
        server.get(`/api/${prefix}/:${field}`, async () => ({ allowed: true }));
      }
      server.post('/api/chat/runs', async request => ({ principal: server.security.owner(request).principalId }));
      server.post('/mcp', async request => ({ jsonrpc: '2.0', id: 1, result: { kind: server.security.machine(request).kind } }));
      server.get('/mcp', async request => ({ kind: server.security.machine(request).kind }));
    },
  }]);
  await app.ready(); apps.push(app); return app;
}
async function guest(app: FastifyInstance) {
  const response = await app.inject({ method: 'POST', url: '/api/session', headers: { origin } });
  expect(response.statusCode).toBe(201);
  const cookie = (response.headers['set-cookie'] as string).split(';')[0];
  const token = cookie.slice(cookie.indexOf('=') + 1);
  const identity = await app.security.repository.authenticate('guest', token);
  return { cookie, token, identity, state: response.json(), response };
}
async function machine(app: FastifyInstance, cookie: string) {
  const response = await app.inject({ method: 'POST', url: '/api/session/mcp-tokens', headers: { origin, cookie } });
  expect(response.statusCode).toBe(201); return response.json() as { token: string; scope: string; expires_at: string };
}
async function finances(app: FastifyInstance, owner: Identity, conversationId: string) {
  const repo = new PostgresPersistence(pool);
  const ctx = { kind: 'owner' as const, storeId: owner.storeId, principalId: owner.principalId };
  const orderId = randomUUID(), attemptId = randomUUID(), refundId = randomUUID(), versionId = randomUUID(), integrationId = randomUUID();
  await pool.query(`INSERT INTO integration_versions(id,store_id,source_url,source_checksum,api_version,plan,plan_digest,status)
    VALUES ($1,$2,'https://store.example/openapi','checksum','1','{}',$3,'active')`, [integrationId, owner.storeId, randomUUID()]);
  await repo.createOrder(ctx, orderId, conversationId);
  await repo.saveVersion(ctx, orderId, '0', {
    id: versionId, externalOrderId: `external-${orderId}`, integrationVersionId: integrationId,
    lines: [{ product_id: 'p', name: 'Synthetic item', quantity: 1, unit_price: { minor: '1000', currency: 'RUB' }, line_total: { minor: '1000', currency: 'RUB' } }],
    fulfillment: { method: 'pickup' }, total: { minor: '1000', currency: 'RUB' }, charges: [],
    reservationId: randomUUID(), reservationExpiresAt: new Date('2100-01-01T00:00:00Z'), fingerprint: 'fixture-fingerprint',
  });
  await repo.confirmVersion(ctx, orderId, '1', versionId, 'fixture-fingerprint');
  await repo.beginAttempt(ctx, orderId, { id: attemptId, versionId, revision: '1', fingerprint: 'fixture-fingerprint', provider: 'test',
    operationKey: randomUUID(), correlation: attemptId, argsFingerprint: 'fixture-args', total: { minor: '1000', currency: 'RUB' }, minimumReserveMs: 1 });
  await repo.applyVerifiedSuccess(ctx, orderId, { attemptId, providerPaymentId: randomUUID(), correlation: attemptId, amount: { minor: '1000', currency: 'RUB' }, evidenceRef: 'synthetic-evidence' });
  await repo.applyVerifiedRefund(ctx, orderId, { id: refundId, attemptId, providerRefundId: randomUUID(), amount: { minor: '100', currency: 'RUB' }, status: 'succeeded', evidenceRef: 'synthetic-refund' });
  return { repo, ctx, orderId, versionId, attemptId, refundId };
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ukassa-security-'));
  await bootstrap();
  hash = await argon2.hash(password, { type: argon2.argon2id });
  admin = new pg.Pool({ connectionString: databaseUrl });
  schema = `security_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await runMigrations({ connectionString: databaseUrl, schema });
  pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  pool2 = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
}, 120000);
beforeEach(() => { storeId = randomUUID(); redisUnavailable = false; });
afterEach(async () => {
  await Promise.all(apps.map(app => app.close())); apps = [];
  if (keys.size && cache?.isReady) await cache.del([...keys]); keys.clear();
});
afterAll(async () => {
  await Promise.allSettled([pool?.end(), pool2?.end()]);
  if (admin) { if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end(); }
  if (cache?.isOpen) cache.destroy(); if (cache2?.isOpen) cache2.destroy();
  if (redisProcess && redisProcess.exitCode === null) {
    const stopped = new Promise<void>(resolve => redisProcess!.once('exit', () => resolve()));
    redisProcess.kill('SIGTERM'); await stopped;
  }
  await stopPostgres?.();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

describe('guest/operator/machine trust boundaries with real PostgreSQL and Redis', () => {
  it('creates only a secure host cookie and hash-only durable credentials, with independent TTLs', async () => {
    const app = await replica();
    const g = await guest(app);
    const cookieHeader = g.response.headers['set-cookie'] as string;
    for (const attribute of ['__Host-ukassa-guest=', 'Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=86400']) expect(cookieHeader.includes(attribute)).toBe(true);
    expect(cookieHeader.includes('Domain=')).toBe(false);
    expect(g.response.body.includes(g.token)).toBe(false);
    expect(g.state.session.dialogue_retention_days).toBe(30);
    const row = (await pool.query(`SELECT credential_hash,extract(epoch from (expires_at-issued_at)) AS ttl FROM guest_sessions WHERE id=$1`, [g.identity.sessionId])).rows[0];
    expect(row.credential_hash === credentialHash(g.token)).toBe(true);
    expect(Number(row.ttl)).toBeGreaterThanOrEqual(86400);
    expect(Number(row.ttl)).toBeLessThan(86402);
    const dialogue = (await pool.query(`SELECT extract(epoch from (expires_at-created_at)) AS ttl FROM conversations WHERE id=$1`, [g.state.conversation.id])).rows[0];
    expect(Number(dialogue.ttl)).toBeGreaterThanOrEqual(30 * 86400);
  });

  it('denies missing/foreign/null/near-match Origins before every cookie or credential mutation, ignoring forwarded headers', async () => {
    const app = await replica(); const g = await guest(app);
    for (const url of ['/api/session', '/api/session/logout', '/api/session/mcp-tokens', '/api/operator/login', '/api/operator/logout']) {
      for (const candidate of [undefined, 'https://foreign.test', 'null', `${origin}/`, `${origin}:443`, `${origin}, https://foreign.test`]) {
        const response = await app.inject({ method: 'POST', url, headers: { ...(candidate ? { origin: candidate } : {}), cookie: g.cookie,
          forwarded: `host=shop.example.test;proto=https`, 'x-forwarded-host': 'shop.example.test', 'x-forwarded-proto': 'https', 'x-forwarded-origin': origin },
          ...(url.endsWith('/login') ? { payload: { password } } : {}) });
        expect(response.statusCode).toBe(403); expect(response.headers['set-cookie']).toBeUndefined();
      }
    }
    expect((await pool.query('SELECT count(*) FROM mcp_credentials WHERE store_id=$1', [storeId])).rows[0].count).toBe('0');
    expect((await app.inject({ method: 'GET', url: '/api/session/state', headers: { cookie: g.cookie } })).statusCode).toBe(200);
  });

  it('authenticates local Argon2id login with a distinct cookie; guests and forged IDs cannot become operators', async () => {
    const app = await replica(); const g = await guest(app);
    for (const cookie of [g.cookie, `__Host-ukassa-operator=${g.token}`, `__Host-ukassa-operator=${g.identity.principalId}`]) {
      expect((await app.inject({ url: '/api/operator/review', headers: { cookie } })).statusCode).toBe(401);
    }
    const bad = await app.inject({ method: 'POST', url: '/api/operator/login', headers: { origin }, payload: { password: randomUUID() } });
    expect(bad.statusCode).toBe(401); expect(bad.headers['set-cookie']).toBeUndefined();
    const login = await app.inject({ method: 'POST', url: '/api/operator/login', headers: { origin }, payload: { password } });
    expect(login.statusCode).toBe(200); expect(login.json().role).toBe('operator');
    const cookie = (login.headers['set-cookie'] as string).split(';')[0];
    expect(cookie.startsWith('__Host-ukassa-operator=o_')).toBe(true);
    expect(login.body.includes(password)).toBe(false);
    expect(Object.keys(login.json()).sort()).toEqual(['expires_at', 'role']);
    expect((await app.inject({ url: '/api/operator/review', headers: { cookie: `${g.cookie}; ${cookie}` } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/session/state', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/operator/logout', headers: { origin, cookie } })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/operator/review', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/session/state', headers: { cookie: g.cookie } })).statusCode).toBe(200);
  });

  it('shares login limits across replicas and cannot change buckets via forwarded IPs', async () => {
    const env = { OPERATOR_LOGIN_BURST: '2', OPERATOR_LOGIN_REQUESTS_PER_MINUTE: '1' };
    const a = await replica(false, env), b = await replica(true, env);
    for (const app of [a, b]) expect((await app.inject({ method: 'POST', url: '/api/operator/login', headers: { origin, 'x-forwarded-for': randomUUID() }, payload: { password: randomUUID() } })).statusCode).toBe(401);
    const limited = await a.inject({ method: 'POST', url: '/api/operator/login', headers: { origin, 'x-forwarded-for': 'different' }, payload: { password } });
    expect(limited.statusCode).toBe(429); expect(limited.headers['set-cookie']).toBeUndefined();
    expect((await pool.query('SELECT count(*) FROM operator_sessions WHERE store_id=$1', [storeId])).rows[0].count).toBe('0');
  });

  it('issues a machine token once with scope/expiry, accepts it on every replica and stores only its hash', async () => {
    const a = await replica(), b = await replica(true); const g = await guest(a); const m = await machine(a, g.cookie);
    expect(m.scope).toBe('store:buyer'); expect(m.expires_at).toBe(g.state.session.expires_at);
    expect(m.token.startsWith('m_')).toBe(true);
    const row = (await pool.query('SELECT credential_hash,expires_at,scope FROM mcp_credentials WHERE guest_session_id=$1', [g.identity.sessionId])).rows[0];
    expect(row.credential_hash === credentialHash(m.token)).toBe(true); expect(row.scope).toEqual(['store:buyer']);
    for (const method of ['initialize', 'tools/list', 'tools/call']) {
      const response = await b.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${m.token}`, 'mcp-session-id': randomUUID() }, payload: { jsonrpc: '2.0', id: 1, method } });
      expect(response.statusCode).toBe(200); expect(response.json().result.kind).toBe('machine');
    }
    const state = await b.inject({ url: '/api/session/state', headers: { cookie: g.cookie } });
    expect(state.statusCode).toBe(200); expect(state.body.includes(m.token)).toBe(false); expect(state.body.includes('credential_hash')).toBe(false);
    for (const headers of [{ cookie: g.cookie }, { authorization: `Bearer ${g.token}` }, { 'mcp-session-id': randomUUID() }]) {
      expect((await b.inject({ method: 'POST', url: '/mcp', headers, payload: { method: 'tools/list' } })).statusCode).toBe(401);
    }
    expect((await b.inject({ url: `/mcp?token=${encodeURIComponent(m.token)}` })).statusCode).toBe(401);
  });

  it('rejects duplicate guest cookies and caller-selected principals, including nested MCP arguments', async () => {
    const app = await replica(); const g = await guest(app); const m = await machine(app, g.cookie);
    expect((await app.inject({ url: '/api/session/state', headers: { cookie: `${g.cookie}; ${g.cookie}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/session/mcp-tokens', headers: { origin, cookie: g.cookie }, payload: { principal_id: g.identity.principalId } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${m.token}` }, payload: { method: 'tools/call', params: { arguments: { principal_id: randomUUID() } } } })).statusCode).toBe(400);
  });

  it.each(['credential-expiry', 'credential-revoke', 'session-expiry', 'session-revoke', 'logout'] as const)('removes machine access after %s, even with an established transport ID', async cause => {
    const a = await replica(), b = await replica(true); const g = await guest(a); const m = await machine(a, g.cookie);
    if (cause === 'credential-expiry') await pool.query("UPDATE mcp_credentials SET issued_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' WHERE guest_session_id=$1", [g.identity.sessionId]);
    if (cause === 'credential-revoke') {
      const id = (await pool.query('SELECT id FROM mcp_credentials WHERE guest_session_id=$1', [g.identity.sessionId])).rows[0].id;
      await a.security.repository.revokeMachine(g.identity, id);
    }
    if (cause === 'session-expiry') await pool.query("UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' WHERE id=$1", [g.identity.sessionId]);
    if (cause === 'session-revoke') await a.security.repository.revoke(g.identity);
    if (cause === 'logout') {
      redisUnavailable = true;
      const response = await a.inject({ method: 'POST', url: '/api/session/logout', headers: { origin, cookie: g.cookie } });
      expect(response.statusCode).toBe(204); expect((response.headers['set-cookie'] as string).includes('Max-Age=0')).toBe(true);
    }
    const response = await b.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${m.token}`, 'mcp-session-id': randomUUID() }, payload: { method: 'tools/list' } });
    expect(response.statusCode).toBe(401);
    if (cause.startsWith('session') || cause === 'logout') expect((await b.inject({ url: '/api/session/state', headers: { cookie: g.cookie } })).statusCode).toBe(401);
  });

  it('enforces owner/store checks for conversations/results/carts/orders/attempts/refunds and machine external IDs', async () => {
    const a = await replica(), b = await replica(true), otherStore = await replica(true, {}, randomUUID());
    const g = await guest(a), stranger = await guest(b); const foreignStoreGuest = await guest(otherStore);
    const f = await finances(a, g.identity, g.state.conversation.id);
    const resultId = randomUUID();
    await pool.query(`INSERT INTO tool_results(id,store_id,principal_id,conversation_id,result,expires_at)
      VALUES ($1,$2,$3,$4,'{}',clock_timestamp()+interval '1 hour')`, [resultId, storeId, g.identity.principalId, g.state.conversation.id]);
    const paths = [`/api/conversations/${g.state.conversation.id}`, `/api/results/${resultId}`, `/api/carts/${g.state.cart.id}`, `/api/orders/${f.orderId}`, `/api/payments/${f.attemptId}`, `/api/refunds/${f.refundId}`];
    for (const url of paths) {
      expect((await b.inject({ url, headers: { cookie: g.cookie } })).statusCode).toBe(200);
      expect((await b.inject({ url, headers: { cookie: stranger.cookie } })).statusCode).toBe(404);
      expect((await otherStore.inject({ url, headers: { cookie: foreignStoreGuest.cookie } })).statusCode).toBe(404);
    }
    expect((await otherStore.inject({ url: paths[3], headers: { cookie: g.cookie } })).statusCode).toBe(401);
    const m = await machine(b, stranger.cookie);
    for (const args of [{ local_order_id: f.orderId }, { external_order_id: `external-${f.orderId}` }, { result_id: resultId }]) {
      expect((await b.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${m.token}` }, payload: { method: 'tools/call', params: { arguments: args } } })).statusCode).toBe(404);
    }
  });

  it('restores active-owner history/cart and current/paid financial state consistently after a replica reload', async () => {
    const a = await replica(), b = await replica(true); const g = await guest(a);
    const f = await finances(a, g.identity, g.state.conversation.id);
    await pool.query(`INSERT INTO messages(id,conversation_id,role,content) VALUES ($1,$2,'user',$3),($4,$2,'tool','{"internal":"hidden"}')`, [randomUUID(), g.state.conversation.id, JSON.stringify({ text: 'Persisted buyer request' }), randomUUID()]);
    await pool.query('UPDATE carts SET revision=7 WHERE id=$1', [g.state.cart.id]);
    const response = await b.inject({ url: '/api/session/state', headers: { cookie: g.cookie } });
    expect(response.statusCode).toBe(200); const state = response.json();
    expect(state.conversation).toMatchObject({ id: g.state.conversation.id, messages: [{ role: 'user', text: 'Persisted buyer request' }] });
    expect(state.cart).toMatchObject({ id: g.state.cart.id, revision: 7 });
    expect(state.orders).toHaveLength(1);
    expect(state.orders[0]).toMatchObject({ id: f.orderId, current_version_id: f.versionId, paid_version_id: f.versionId, status: 'paid_pending_business', consent: 'confirmed',
      snapshot: { total: { minor: '1000', currency: 'RUB' } }, paid_snapshot: { version_id: f.versionId },
      attempt: { id: f.attemptId, status: 'succeeded', amount: { minor: '1000', currency: 'RUB' } }, refunds: [{ id: f.refundId, amount: { minor: '100', currency: 'RUB' }, status: 'succeeded' }] });
    expect(response.body.includes('credential_hash')).toBe(false); expect(response.body.includes('synthetic-evidence')).toBe(false);
    const newcomer = await guest(b);
    expect(newcomer.state.orders).toEqual([]); expect(newcomer.state.conversation.messages).toEqual([]);
    expect((await b.inject({ url: `/api/orders/${f.orderId}`, headers: { cookie: newcomer.cookie } })).statusCode).toBe(404);
  });

  it('keeps dialogue independent from session expiry and never restores an expired owner from public IDs', async () => {
    const app = await replica(); const g = await guest(app);
    await pool.query("UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' WHERE id=$1", [g.identity.sessionId]);
    await app.security.repository.cleanup();
    expect((await pool.query('SELECT 1 FROM conversations WHERE id=$1', [g.state.conversation.id])).rowCount).toBe(1);
    expect((await app.inject({ url: '/api/session/state', headers: { cookie: g.cookie } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/session/state', headers: { cookie: `__Host-ukassa-guest=${g.identity.sessionId}` } })).statusCode).toBe(401);
    const newcomer = await guest(app);
    expect((await app.inject({ url: `/api/conversations/${g.state.conversation.id}`, headers: { cookie: newcomer.cookie } })).statusCode).toBe(404);
  });

  it('cleans expired dialogue/results but preserves finances/jobs and serializes dialogue recreation', async () => {
    const a = await replica(), b = await replica(true); const g = await guest(a); const f = await finances(a, g.identity, g.state.conversation.id);
    const tables = ['logical_orders', 'order_versions', 'payment_attempts', 'refunds', 'outbox', 'reconciliation_jobs'];
    const counts = await Promise.all(tables.map(async table => (await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count));
    await pool.query("UPDATE conversations SET expires_at=clock_timestamp()-interval '1 day' WHERE id=$1", [g.state.conversation.id]);
    expect((await a.inject({ url: `/api/carts/${g.state.cart.id}`, headers: { cookie: g.cookie } })).statusCode).toBe(404);
    await a.security.repository.cleanup();
    expect((await pool.query('SELECT 1 FROM carts WHERE id=$1', [g.state.cart.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT conversation_id FROM logical_orders WHERE id=$1', [f.orderId])).rows[0].conversation_id).toBeNull();
    const states = await Promise.all([a, b, a, b].map(app => app.inject({ url: '/api/session/state', headers: { cookie: g.cookie } })));
    expect(states.map(state => state.statusCode)).toEqual([200, 200, 200, 200]);
    expect(new Set(states.map(state => state.json().conversation.id)).size).toBe(1);
    expect(states[0].json().orders[0].attempt.status).toBe('succeeded');
    expect(await Promise.all(tables.map(async table => (await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count))).toEqual(counts);
  });

  it('atomically limits concurrent replicas, isolates store/integration/principal keys and fails closed on malformed Redis replies', async () => {
    const a = new DistributedLimiter(redisAdapter()), b = new DistributedLimiter(redisAdapter(cache2));
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).consume('race', storeId, 'buyer', 1, 3).then(() => 200, error => error.statusCode)));
    expect(results.filter(code => code === 200)).toHaveLength(3); expect(results.filter(code => code === 429)).toHaveLength(7);
    await expect(a.consume('race', storeId, 'other-buyer', 1, 3)).resolves.toBeUndefined();
    await expect(a.consume('race', `${storeId}-other`, 'buyer', 1, 3)).resolves.toBeUndefined();
    await expect(a.consume('race', storeId, 'buyer', 1, 3, 'other-integration')).resolves.toBeUndefined();
    const cacheKeys = [scopedKey('result', storeId, 'A', 'one', 'r'), scopedKey('result', storeId, 'B', 'one', 'r'), scopedKey('result', storeId, 'A', 'two', 'r'), scopedKey('result', `${storeId}-other`, 'A', 'one', 'r')];
    expect(new Set(cacheKeys).size).toBe(4);
    await expect(new DistributedLimiter({ eval: async () => null }).consume('x', storeId, 'buyer')).rejects.toMatchObject({ statusCode: 503 });
  });

  it('fails closed for new actions/login during Redis loss while reads/logout/financial jobs continue', async () => {
    const a = await replica(), b = await replica(true); const g = await guest(a); const f = await finances(a, g.identity, g.state.conversation.id);
    redisUnavailable = true;
    for (const [url, payload, cookie] of [['/api/session', undefined, undefined], ['/api/operator/login', { password }, undefined], ['/api/session/mcp-tokens', undefined, g.cookie], ['/api/chat/runs', { conversation_id: g.state.conversation.id }, g.cookie]] as const) {
      const response = await b.inject({ method: 'POST', url, headers: { origin, ...(cookie ? { cookie } : {}) }, payload });
      expect(response.statusCode).toBe(503); expect(response.headers['set-cookie']).toBeUndefined();
    }
    expect((await b.inject({ url: '/api/session/state', headers: { cookie: g.cookie } })).statusCode).toBe(200);
    await a.security.repository.revoke(g.identity); await a.security.repository.cleanup();
    const worker = { kind: 'financial-worker' as const, storeId };
    const jobs = await f.repo.claim(worker, 'outbox', 10, 30000);
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map(job => job.logicalOrderId))).toEqual(new Set([f.orderId]));
    expect((await pool.query('SELECT status FROM payment_attempts WHERE id=$1', [f.attemptId])).rows[0].status).toBe('succeeded');
  });
});
