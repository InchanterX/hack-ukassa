import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OutboxRepository, OutboxWorker } from '../../server/src/modules/outbox/index.js';
import { buildFixtures, testDatabase, world, emit, type World } from './harness.js';
let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => { build = await buildFixtures(); db = await testDatabase(); }, 120000);
afterEach(async () => { await w?.close(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

describe.each(['store-a', 'store-b'] as const)('R19/R21/R23/R26 HTTP and stock outcomes %s', role => {
  it.each(['fulfilled', 'released', 'expired', 'already_processed', 'outage', 'lost_ack', 'contradictory_ack', 'malformed', 'foreign', 'missing_reason', 'refund_ack'])('%s keeps delivery, financial success and stock decisions distinct', async outcome => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare(); await w.consent(order); expect((await w.begin(order)).json().status).toBe('succeeded');
    const original = (await w.pool.query('SELECT * FROM outbox')).rows[0];
    const reserved = await w.store.get('/__fixtures/state');
    expect(reserved.counters).toMatchObject({ reserve: 1, stock: 0, stock_units: 0, delivery: 0 });
    expect(reserved.inventory['soup-vegetable']).toEqual({ available: 18, reserved: 2, committed: 0 });
    expect(reserved.inventory.mors).toEqual({ available: 27, reserved: 3, committed: 0 });
    if (['released', 'missing_reason'].includes(outcome)) await w.store.control('faults', { cannot_fulfill: true });
    if (outcome === 'expired') await w.store.control('faults', { reserve_expired: true });
    if (['outage', 'lost_ack', 'contradictory_ack'].includes(outcome)) await w.store.control('faults', { [outcome]: true });
    if (outcome === 'already_processed') expect((await w.store.post('/events', original.payload, 'earlier-transport')).status).toBe(200);
    let worker = w.app.outbox;
    if (['malformed', 'foreign', 'missing_reason', 'refund_ack'].includes(outcome)) worker = new OutboxWorker(new OutboxRepository(w.pool), w.ctx, async delivery => {
      const response = await w.store.post('/events', delivery.event, delivery.event.event_id); expect(response.status).toBe(200);
      const ack = await response.json();
      if (outcome === 'missing_reason') { const { reason: _reason, ...withoutReason } = ack; return withoutReason; }
      if (outcome === 'refund_ack') return { event_id: ack.event_id, result: ack.result };
      return outcome === 'malformed' ? { event_id: ack.event_id, result: ack.result, order_status: 'fulfilled' } : { ...ack, event_id: 'foreign' };
    });
    const retryable = ['outage', 'lost_ack', 'contradictory_ack', 'malformed', 'foreign', 'missing_reason', 'refund_ack'].includes(outcome);
    expect(await worker.runOnce()).toEqual([retryable ? 'needs_retry' : 'delivered']);
    await worker.stop();
    if (retryable) {
      const row = (await w.pool.query('SELECT * FROM outbox')).rows[0];
      expect(row).toMatchObject({ event_id: original.event_id, payload: original.payload, payload_hash: original.payload_hash, ack: null });
      expect(await w.persistence.readOrder(w.owner, order.id)).toMatchObject({ status: 'paid_pending_business', paid_version_id: order.current_version_id });
      expect((await w.pool.query('SELECT status FROM reservations')).rows).toEqual([{ status: 'active' }]);
      await w.store.control('faults', {}); await w.due();
      // A separate replica claims durable work, including a lost store acknowledgement.
      const replica = await w.makeApp(); expect(await replica.outbox.runOnce()).toEqual(['delivered']);
    }
    const refused = ['released', 'expired', 'missing_reason'].includes(outcome), reservation = outcome === 'missing_reason' ? 'released' : outcome;
    const final = (await w.pool.query('SELECT * FROM outbox')).rows[0];
    expect(final).toMatchObject({ event_id: original.event_id, payload: original.payload, payload_hash: original.payload_hash, status: 'delivered', attempts: retryable ? 2 : 1 });
    expect(final.ack).toMatchObject({ fulfillment_outcome: refused ? 'cannot_fulfill' : 'fulfilled', reservation_status: refused ? reservation : 'committed' });
    if (refused) expect(final.ack.reason).toMatch(/.+/);
    expect(await w.persistence.readOrder(w.owner, order.id)).toMatchObject({ status: refused ? 'requires_review' : 'paid_confirmed', paid_version_id: order.current_version_id });
    expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
    expect((await w.pool.query('SELECT reservation_id,status FROM reservations')).rows).toEqual([{ reservation_id: order.snapshot.reservation.reservation_id, status: refused ? reservation : 'committed' }]);
    const observed = await w.store.get('/__fixtures/state');
    expect(observed.counters).toMatchObject({ reserve: 1, stock: refused ? 0 : 1, stock_units: refused ? 0 : 5, release: refused ? 1 : 0, delivery: 1 });
    expect(observed.inventory['soup-vegetable']).toEqual({ available: refused ? 20 : 18, reserved: 0, committed: refused ? 0 : 2 });
    expect(observed.inventory.mors).toEqual({ available: refused ? 30 : 27, reserved: 0, committed: refused ? 0 : 3 });
    const sends = observed.journal.filter((entry: any) => entry.action === 'received' && entry.path === '/events');
    expect(sends).toHaveLength(retryable || outcome === 'already_processed' ? 2 : 1);
    for (const send of sends) { expect(send.key).toBe(outcome === 'already_processed' && send === sends[0] ? 'earlier-transport' : original.event_id); expect(send.input).toEqual(original.payload); }
    expect(await (await w.makeApp()).outbox.runOnce()).toEqual([]);
    emit('business-' + outcome, { role, status: final.status, order_status: refused ? 'requires_review' : 'paid_confirmed', attempt_status: 'succeeded', amount: original.payload.amount, current: 'A', paid: 'A', reserve_status: final.ack.reservation_status, ack: { result: final.ack.result, fulfillment_outcome: final.ack.fulfillment_outcome, reservation_status: final.ack.reservation_status }, counters: observed.counters, inventory: observed.inventory, sends: sends.map((send: any) => ({ path: send.path, same_event_payload: JSON.stringify(send.input) === JSON.stringify(original.payload) })) });
  }, 30000);

  it('lease expiry fences an old ack/retry after another replica commits the same event', async () => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare(); await w.consent(order); await w.begin(order);
    const [old] = await w.persistence.claim(w.ctx, 'outbox', 1, 60000);
    const response = await w.store.post('/events', old.payload, 'old-transport'); expect(response.status).toBe(200); const ack = await response.json();
    await w.pool.query("UPDATE outbox SET lease_until='2000-01-01' WHERE event_id=$1", [old.id]);
    const [fresh] = await w.persistence.claim(w.ctx, 'outbox', 1, 60000);
    expect(fresh.id).toBe(old.id); expect(BigInt(fresh.leaseToken)).toBe(BigInt(old.leaseToken) + 1n);
    await expect(w.persistence.acknowledge(w.ctx, old, ack)).rejects.toMatchObject({ code: 'state_conflict' });
    const replay = await w.store.post('/events', fresh.payload, fresh.id); expect(replay.status).toBe(200);
    expect((await replay.clone().json()).result).toBe('already_processed');
    await w.persistence.acknowledge(w.ctx, fresh, await replay.json());
    await expect(w.persistence.retry(w.ctx, 'outbox', old, new Date(), 'late')).rejects.toMatchObject({ code: 'state_conflict' });
    expect((await w.store.get('/__fixtures/state')).counters).toMatchObject({ stock: 1, delivery: 1 });
  }, 30000);
});
