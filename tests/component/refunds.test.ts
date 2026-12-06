import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtures, testDatabase, world, money, emit, evidenceRef, type World } from './harness.js';
let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => { build = await buildFixtures(); db = await testDatabase(); }, 120000);
afterEach(async () => { await w?.close(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

describe.each(['store-a', 'store-b'] as const)('R22/R28 external refunds via HTTP MCP %s', role => {
  it.each(['full', 'partial'])('%s missed-callback discovery, duplicate/concurrent scans and RefundAck preserve purchase reserve', async kind => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare(); await w.consent(order); await w.begin(order);
    const attempt = (await w.pool.query('SELECT * FROM payment_attempts')).rows[0];
    await w.payment.control('faults', { missed_callback: true });
    const amounts = kind === 'full' ? ['150000'] : ['50000', '100000'];
    for (const [i, amount] of amounts.entries()) {
      const args = { payment_id: attempt.provider_payment_id, refund_id: 'external-' + i, amount: money(amount) };
      expect((await w.payment.post('/refunds', args, 'external-' + i)).status).toBe(200);
      expect((await w.payment.post('/refunds', args, 'duplicate-' + i)).status).toBe(200);
    }
    expect((await w.payment.post('/refunds', { payment_id: attempt.provider_payment_id, refund_id: 'overcap', amount: money('1') }, 'overcap')).status).toBe(409);
    const replica = await w.makeApp();
    await Promise.all([w.app.refunds.runOnce(), replica.refunds.runOnce()]);
    const refunds = (await w.pool.query('SELECT provider_refund_id,amount_minor,status FROM refunds ORDER BY provider_refund_id')).rows;
    expect(refunds).toEqual(amounts.map((amount, i) => ({ provider_refund_id: 'external-' + i, amount_minor: amount, status: 'succeeded' })));
    expect((await w.pool.query("SELECT sum(amount_minor) AS total FROM refunds WHERE status='succeeded'")).rows[0].total).toBe('150000');
    const refundEvents = (await w.pool.query("SELECT * FROM outbox WHERE type='refund.succeeded' ORDER BY event_id")).rows;
    expect(refundEvents).toHaveLength(amounts.length);
    for (const event of refundEvents) expect(event.payload).toMatchObject({ order_version_id: order.current_version_id, external_order_id: order.snapshot.external_order_id, payment_id: attempt.provider_payment_id });
    // Deliver refunds first. RefundAck must never commit the unpaid business reserve.
    await w.pool.query("UPDATE outbox SET next_at='2100-01-01' WHERE type='payment.succeeded'");
    // Concurrent events on one order can contend on its mutating-intent guard.
    // Retry only rejected delivery, retaining immutable event/key and stock effects.
    const first = await w.app.outbox.runOnce();
    expect(first.filter(s => s === 'delivered').length).toBeGreaterThanOrEqual(1);
    await w.due(); await replica.outbox.runOnce();
    expect((await w.pool.query("SELECT status FROM outbox WHERE type='refund.succeeded'")).rows).toEqual(amounts.map(() => ({ status: 'delivered' })));
    expect((await w.pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'active' }]);
    expect(await w.persistence.readOrder(w.owner, order.id)).toMatchObject({ paid_version_id: order.current_version_id, status: 'paid_pending_business' });
    expect((await w.store.get('/__fixtures/state')).counters).toMatchObject({ stock: 0, reserve: 1, delivery: amounts.length });
    await w.pool.query("UPDATE refunds_scans SET next_at='2000-01-01'");
    await replica.refunds.runOnce();
    expect((await w.pool.query("SELECT event_id,payload,payload_hash FROM outbox WHERE type='refund.succeeded' ORDER BY event_id")).rows).toEqual(refundEvents.map(({ event_id, payload, payload_hash }) => ({ event_id, payload, payload_hash })));
    const replay = await w.begin(order); expect(replay.statusCode).toBe(200); expect(replay.json()).toMatchObject({ id: attempt.id, status: 'succeeded' });
    expect((await w.payment.get('/__fixtures/state')).counters).toMatchObject({ provider: 1, refund: amounts.length, refunded_minor: '150000' });
    const state = await w.state(); expect(state.orders[0].refunds).toHaveLength(amounts.length);
    emit('refund-' + kind, { role, captured: '150000', refunded: refunds.map(r => r.amount_minor), events: refundEvents.length, reserve_status: 'active', order_status: 'paid_pending_business', provider: (await w.payment.get('/__fixtures/state')).counters, store: (await w.store.get('/__fixtures/state')).counters });
  }, 30000);

  it('real PostgreSQL serializes independent excessive verified refund writers', async () => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare(); await w.consent(order); await w.begin(order);
    const attempt = (await w.pool.query('SELECT id FROM payment_attempts')).rows[0];
    const refund = (id: string) => ({ id, attemptId: attempt.id, providerRefundId: id, amount: money('100000'), status: 'succeeded' as const, evidenceRef });
    const results = await Promise.allSettled([w.persistence.applyVerifiedRefund(w.ctx, order.id, refund('r1')), w.persistence.applyVerifiedRefund(w.ctx, order.id, refund('r2'))]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    const [saved] = (await w.pool.query('SELECT id FROM refunds')).rows;
    await w.persistence.applyVerifiedRefund(w.ctx, order.id, refund(saved.id));
    expect((await w.pool.query("SELECT sum(amount_minor) AS total FROM refunds WHERE status='succeeded'")).rows[0].total).toBe('100000');
    expect((await w.pool.query("SELECT event_id FROM outbox WHERE type='refund.succeeded'")).rows).toHaveLength(1);
  }, 30000);
});
