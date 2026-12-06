import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { DistributedLimiter } from '../../server/src/platform/security/limiter.js';
import { buildFixtures, testDatabase, world, realRedis, money, emit, execute, kill, type World } from './harness.js';
let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => {
  build = await buildFixtures(); db = await testDatabase();
  await mkdir(join(build.directory, 'server'), { recursive: true });
  await symlink(resolve('contracts'), join(build.directory, 'contracts'), 'dir');
  await execute(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'server/tsconfig.json', '--outDir', join(build.directory, 'server/dist')], { timeout: 60000 });
}, 120000);
afterEach(async () => { await w?.close(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

async function restartDatabase() {
  if (process.env.PERSISTENCE_TEST_DATABASE_URL || process.env.DATABASE_URL) {
    const directory = process.env.COMPONENT_RESTART_MARKER;
    if (!directory) throw new Error('Configured PG is never restarted by tests: use scripts/scenarios/compose.sh for restart orchestration');
    const request = randomUUID();
    await writeFile(join(directory, 'request'), request);
    await expect.poll(() => readFile(join(directory, 'done'), 'utf8').catch(() => ''), { timeout: 60000, interval: 100 }).toBe(request);
    return;
  }
  // testDatabase created this private cluster. Never stop a configured/shared PG.
  const data = (await w.pool.query('SHOW data_directory')).rows[0].data_directory;
  const identity = await stat(data), opts = process.getuid?.() === 0 ? { uid: identity.uid, gid: identity.gid } : {};
  await execute('pg_ctl', ['-D', data, '-m', 'immediate', '-l', join(data, 'restart.log'), '-w', '-t', '15', 'restart'], { ...opts, timeout: 20000 });
}

it.each(['before', 'after'] as const)('R20/R29: SIGKILL checkout %s provider effect; PG restarts on same data; recovery never creates', async phase => {
  w = await world('store-b', build.directory, db.url);
  const order = await w.prepare(); await w.consent(order);
  const history = (await w.state()).conversation.messages;
  await w.payment.control('barriers', { id: 'crash', path: '/payments', phase: 'after_effect', hide_until_release: true });
  const child = fork(resolve('scripts/scenarios/attempt-process.mjs'), [], { env: { ...process.env,
    COMPONENT_SERVER_ROOT: join(build.directory, 'server/dist'), COMPONENT_DATABASE_URL: db.url, COMPONENT_SCHEMA: w.schema,
    COMPONENT_OWNER: JSON.stringify(w.guest.identity), COMPONENT_ORDER: order.id, COMPONENT_PAYMENT_URL: w.payment.base }, silent: true });
  const checkpoints = new Set<string>();
  let failure: string | undefined;
  child.on('message', (message: any) => {
    if (['inserted', 'dispatched', 'reply-received'].includes(message?.checkpoint)) checkpoints.add(message.checkpoint);
    if (message?.checkpoint === 'failed') failure = ['begin', 'dispatch', 'mcp-initialize', 'mcp-create'].includes(message.stage) ? message.stage : 'unknown-stage';
  });
  child.on('error', () => { failure = 'spawn'; });
  child.on('exit', () => { failure ??= 'child-exit'; });
  const checkpoint = async (name: string) => {
    await expect.poll(() => ({ reached: checkpoints.has(name), failure }), { timeout: 15000, interval: 20 })
      .toEqual({ reached: true, failure: undefined });
  };
  try {
    await checkpoint('inserted');
    const attempt = (await w.pool.query('SELECT id,operation_key,correlation,expected_minor,currency FROM payment_attempts')).rows[0];
    expect((await w.pool.query('SELECT status,dispatched FROM payment_attempts JOIN payments_requests ON attempt_id=id')).rows)
      .toEqual([{ status: 'created', dispatched: false }]);
    if (phase === 'after') {
      child.send({ go: true });
      await checkpoint('dispatched');
      // HTTP MCP initialization can exceed Vitest's default one-second poll
      // window in the broad check. Wait for the actual persisted effect.
      await expect.poll(async () => ({ arrivals: (await w.payment.get('/__fixtures/state')).barriers.crash.arrivals, failure }),
        { timeout: 15000, interval: 20 }).toEqual({ arrivals: 1, failure: undefined });
      expect((await w.pool.query('SELECT status,dispatched FROM payment_attempts JOIN payments_requests ON attempt_id=id')).rows)
        .toEqual([{ status: 'unknown', dispatched: true }]);
      const received = (await w.payment.get('/__fixtures/state')).journal.filter((entry: any) => entry.action === 'received' && entry.path === '/payments');
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ key: attempt.operation_key, input: { attempt_id: attempt.id,
        logical_order_id: order.id, order_version_id: order.current_version_id, operation_key: attempt.operation_key,
        correlation: attempt.correlation, amount: money('150000') } });
    }
    await kill(child);
    expect(child.signalCode).toBe('SIGKILL');
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(phase === 'after' ? 1 : 0);
    const cluster = (await w.pool.query('SELECT system_identifier::text AS id FROM pg_control_system()')).rows[0].id;
    await restartDatabase();
    await expect.poll(async () => w.pool.query('SELECT 1').then(() => true).catch(() => false), { timeout: 15000 }).toBe(true);
    expect((await w.pool.query('SELECT system_identifier::text AS id FROM pg_control_system()')).rows[0].id).toBe(cluster);
    expect((await w.pool.query('SELECT id,operation_key,correlation,expected_minor,currency FROM payment_attempts')).rows).toEqual([attempt]);
    expect((await w.state()).conversation.messages).toEqual(history);
    await w.payment.restart(); await w.payment.control('barriers/crash/release', {});
    await w.pool.query("UPDATE reconciliation_jobs SET lease_until=CASE WHEN status='processing' THEN '2000-01-01'::timestamptz ELSE NULL END,next_at='2000-01-01'");
    const replica = await w.makeApp(); await replica.paymentRecovery.runOnce();
    expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: phase === 'after' ? 'succeeded' : 'unknown' }]);
    expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toHaveLength(phase === 'after' ? 1 : 0);
    if (phase === 'after') expect(await replica.outbox.runOnce()).toEqual(['delivered']);
    await w.begin(order, 'another-tab', replica);
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(phase === 'after' ? 1 : 0);
    expect((await w.pool.query('SELECT id FROM payment_attempts')).rows).toEqual([{ id: attempt.id }]);
    emit('process-crash-' + phase, { same_pg_cluster: true, attempt_id_preserved: true, history_preserved: true, attempts: 1, status: phase === 'after' ? 'succeeded' : 'unknown', provider_effects: phase === 'after' ? 1 : 0 });
  } finally { await kill(child); }
}, 90000);

it.each(['store-a', 'store-b'] as const)('R20/R29 %s: lost A/current B survives same-volume PG restart and concurrent replica recovery', async role => {
  w = await world(role, build.directory, db.url);
  const a = await w.prepare(); expect((await w.consent(a)).statusCode).toBe(200);
  await w.payment.control('faults', { lost_reply: true });
  expect((await w.begin(a, 'restart-A')).json()).toMatchObject({ status: 'unknown' });
  const attempt = (await w.pool.query('SELECT id,operation_key,correlation,order_version_id,expected_minor,currency FROM payment_attempts')).rows[0];
  const history = (await w.state()).conversation.messages;
  // As in purchase.test.ts, publish/confirm B at the repository boundary: public
  // reserve-A reprepare must remain forbidden while A's result is unknown.
  const current = await w.persistence.readOrder(w.owner, a.id), b = 'restart-B-' + a.current_version_id;
  await w.persistence.saveVersion(w.owner, a.id, current.revision, { id: b, externalOrderId: 'external-restart-B', integrationVersionId: a.snapshot.integration_version_id,
    lines: [{ product_id: 'mors', name: 'Морс', quantity: 1, unit_price: money('20000'), line_total: money('20000') }],
    fulfillment: { method: 'pickup' }, total: money('20000'), reservationId: 'reserve-restart-B', reservationExpiresAt: new Date('2100-01-01'), fingerprint: 'restart-B-fingerprint' });
  const edited = await w.persistence.readOrder(w.owner, a.id);
  await w.persistence.confirmVersion(w.owner, a.id, edited.revision, b, 'restart-B-fingerprint');
  const cluster = (await w.pool.query('SELECT system_identifier::text AS id FROM pg_control_system()')).rows[0].id;
  await restartDatabase();
  await expect.poll(async () => w.pool.query('SELECT 1').then(() => true).catch(() => false), { timeout: 15000 }).toBe(true);
  expect((await w.pool.query('SELECT system_identifier::text AS id FROM pg_control_system()')).rows[0].id).toBe(cluster);
  expect((await w.pool.query('SELECT id,operation_key,correlation,order_version_id,expected_minor,currency FROM payment_attempts')).rows).toEqual([attempt]);
  const replica = await w.makeApp();
  expect((await w.state(replica)).conversation.messages).toEqual(history);
  expect(await w.persistence.readOrder(w.owner, a.id)).toMatchObject({ current_version_id: b, paid_version_id: null });
  const token = (await w.request('POST', '/api/session/mcp-tokens', {})).json().token;
  const machine = await w.connect(token, replica), before = await w.store.get('/__fixtures/state');
  const reprepare = await machine.callTool({ name: 'prepare_order', arguments: { local_order_id: a.id, operation_key: 'restart-reprepare-A',
    items: [{ product_id: 'mors', quantity: 1 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 } });
  expect(reprepare.isError).toBe(true); expect(JSON.stringify(reprepare.content)).toContain('state_conflict');
  expect((await w.store.get('/__fixtures/state')).journal).toEqual(before.journal);
  await w.payment.control('faults', {}); await w.due();
  const [beginOne, beginTwo] = await Promise.all([
    w.begin({ ...a, current_version_id: b }, 'restart-B-tab-1'),
    w.begin({ ...a, current_version_id: b }, 'restart-B-tab-2', replica),
    w.app.paymentRecovery.runOnce(), replica.paymentRecovery.runOnce(),
  ]);
  expect([beginOne.statusCode, beginTwo.statusCode]).toEqual([409, 409]);
  expect(await w.persistence.readOrder(w.owner, a.id)).toMatchObject({ current_version_id: b, paid_version_id: a.current_version_id, status: 'paid_pending_business' });
  const [event] = (await w.pool.query('SELECT event_id,payload,payload_hash FROM outbox')).rows;
  expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toHaveLength(1);
  expect(event.payload).toMatchObject({ logical_order_id: a.id, order_version_id: a.current_version_id, external_order_id: a.snapshot.external_order_id, amount: money('150000') });
  const delivered = (await Promise.all([w.app.outbox.runOnce(), replica.outbox.runOnce()])).flat();
  expect(delivered).toEqual(['delivered']);
  expect(await w.persistence.readOrder(w.owner, a.id)).toMatchObject({ current_version_id: b, paid_version_id: a.current_version_id, status: 'paid_confirmed' });
  expect((await w.pool.query('SELECT reservation_id,status FROM reservations ORDER BY reservation_id')).rows).toEqual([
    { reservation_id: a.snapshot.reservation.reservation_id, status: 'committed' }, { reservation_id: 'reserve-restart-B', status: 'active' },
  ]);
  expect((await w.pool.query('SELECT event_id,payload,payload_hash FROM outbox')).rows).toEqual([event]);
  expect((await w.pool.query('SELECT id,operation_key,correlation,order_version_id,expected_minor,currency FROM payment_attempts')).rows).toEqual([attempt]);
  expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
  expect((await w.store.get('/__fixtures/state')).counters).toMatchObject({ reserve: 1, stock: 1, stock_units: 5 });
  expect((await w.state(replica)).orders[0]).toMatchObject({ current_version_id: b, paid_version_id: a.current_version_id });
  emit('lost-A-current-B-pg-restart', { role, same_pg_cluster: true, current: 'B', paid: 'A', event: 'A', reserve: 'A', attempts: 1, provider_effects: 1, stock_effects: 1, history_preserved: true });
}, 90000);

it('Redis flush/outage keeps attempts, IDs, history and PG budgets; limiter fails closed and expired-dialogue financial workers continue', async () => {
  w = await world('store-a', build.directory, db.url);
  const order = await w.prepare(); await w.consent(order);
  await w.payment.control('faults', { lost_reply: true });
  expect((await w.begin(order)).json().status).toBe('unknown');
  const history = (await w.state()).conversation.messages, attempts = (await w.pool.query('SELECT id,operation_key,correlation FROM payment_attempts')).rows;
  const usage = (await w.pool.query('SELECT * FROM agent_usage')).rows;
  const budget = (await w.pool.query('SELECT * FROM model_budget_accounts')).rows;
  await w.redis.client.flushDb();
  expect((await w.state()).conversation.messages).toEqual(history);
  expect((await w.pool.query('SELECT id,operation_key,correlation FROM payment_attempts')).rows).toEqual(attempts);
  expect((await w.pool.query('SELECT * FROM agent_usage')).rows).toEqual(usage);
  expect((await w.pool.query('SELECT * FROM model_budget_accounts')).rows).toEqual(budget);
  await w.pool.query('UPDATE model_budget_accounts SET tokens=100001');
  const modelBefore = (await w.model.get('/__fixtures/state')).counters.model;
  expect((await w.chat('Два овощных супа без сельдерея и три морса, доставка, до 1800 ₽.')).json()).toMatchObject({ status: 'stopped', reason: 'session_tokens' });
  expect((await w.model.get('/__fixtures/state')).counters.model).toBe(modelBefore);
  const limiter = new DistributedLimiter(w.redis.client), replicaLimiter = new DistributedLimiter(w.redis.client);
  await limiter.consume('component-probe', 'store', 'shared', 1, 1);
  await expect(replicaLimiter.consume('component-probe', 'store', 'shared', 1, 1)).rejects.toMatchObject({ code: 'limit_exceeded' });
  await w.redis.disconnect();
  await expect(limiter.consume('component-probe', 'store', 'shared', 1, 1)).rejects.toMatchObject({ code: 'dependency_unavailable' });
  expect((await w.consent(order)).statusCode).toBe(503);
  await w.pool.query("UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second'; UPDATE conversations SET expires_at=clock_timestamp()-interval '1 second'");
  await w.app.security.repository.cleanup();
  expect((await w.pool.query('SELECT id FROM conversations')).rows).toEqual([]);
  expect((await w.request('GET', '/api/session/state')).statusCode).toBe(401);
  await w.payment.control('faults', {}); await w.due(); await w.app.paymentRecovery.runOnce();
  expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
  expect(await w.app.outbox.runOnce()).toEqual(['delivered']);
  expect(await w.persistence.readOrder(w.owner, order.id)).toMatchObject({ paid_version_id: order.current_version_id, status: 'paid_confirmed' });
  expect((await w.pool.query('SELECT id,operation_key,correlation FROM payment_attempts')).rows).toEqual(attempts);
  expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
  emit('redis-outage-expired-dialogue', { limiter: 'fail-closed', outage: process.env.COMPONENT_REDIS_CONTROL ? 'compose-service-stopped' : 'owned-process-or-client-link', attempts: 1, id_preserved: true, history_preserved_after_flush: true, worker_status: 'paid_confirmed', provider_effects: 1 });
}, 30000);

// Retain the task's flush/non-bypass requirement. Redis currently loses the
// bucket on FLUSHDB; a fresh replica is granted another burst. This is a real
// negative regression, not an expected failure or a reason to weaken the test.
it('R29: flushing Redis must not grant an exhausted principal a fresh limiter burst', async () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    const redis = await realRedis(cleanups);
    const first = new DistributedLimiter(redis.client), replica = new DistributedLimiter(redis.client);
    await first.consume('flush-barrier', 'store', 'same-principal', 1, 1);
    await expect(replica.consume('flush-barrier', 'store', 'same-principal', 1, 1)).rejects.toMatchObject({ code: 'limit_exceeded' });
    await redis.client.flushDb();
    await expect(replica.consume('flush-barrier', 'store', 'same-principal', 1, 1)).rejects.toMatchObject({ code: 'limit_exceeded' });
  } finally { while (cleanups.length) await cleanups.pop()!(); }
}, 30000);
