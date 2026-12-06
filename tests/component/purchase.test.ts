import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtures, testDatabase, world, money, type World } from './harness.js';

let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => { build = await buildFixtures(); db = await testDatabase(); }, 120000);
afterEach(async () => { await w?.close(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

describe.each(['store-a', 'store-b'] as const)('real PG + fixture HTTP/MCP %s (offline)', role => {
  it('R17/R18/R21/R24: independent tabs/replicas insert before I/O, replay one pending attempt and reload', async () => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare();
    expect((await w.begin(order)).statusCode).toBe(409);
    expect((await w.pool.query('SELECT id FROM payment_attempts')).rows).toEqual([]);
    expect((await w.consent(order)).statusCode).toBe(200);
    await w.payment.control('faults', { payment_pending: true });
    w.provider.beforeCreate = async attempt => {
      const rows = (await w.pool.query('SELECT * FROM payment_attempts')).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: attempt.attemptId, status: 'unknown', order_version_id: order.current_version_id,
        operation_key: attempt.idempotencyKey, correlation: attempt.correlation, expected_minor: '150000', currency: 'RUB' });
      expect((await w.pool.query('SELECT id FROM reconciliation_jobs')).rows).toHaveLength(1);
      // Independent connection proves no SQL lock crosses provider HTTP.
      await w.pool.query('SELECT id FROM logical_orders WHERE id=$1 FOR UPDATE NOWAIT', [order.id]);
    };
    const replica = await w.makeApp();
    await w.payment.control('barriers', { id: 'tab', path: '/payments', phase: 'before_effect' });
    const first = w.begin(order, 'tab-A');
    await expect.poll(async () => (await w.payment.get('/__fixtures/state')).barriers.tab.arrivals).toBe(1);
    expect((await w.begin(order, 'tab-B', replica)).statusCode).toBe(409);
    await w.payment.control('barriers/tab/release', {});
    const response = await first; expect(response.statusCode).toBe(200);
    const attempt = response.json();
    expect(attempt).toMatchObject({ status: 'pending', amount: money('150000'), version_id: order.current_version_id });
    expect((await w.begin(order, 'reload', replica)).json()).toEqual(attempt);
    expect((await w.state(replica)).orders[0].attempt).toMatchObject({ id: attempt.id, status: 'pending' });
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
  }, 30000);
});
