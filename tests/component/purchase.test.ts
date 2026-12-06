import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtures, testDatabase, world, money, emit, type World } from './harness.js';

let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => { build = await buildFixtures(); db = await testDatabase(); }, 120000);
afterEach(async () => { await w?.close(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

describe.each(['store-a', 'store-b'] as const)('real PG + fixture HTTP/MCP %s (offline)', role => {
  it('in-flight HTTP reprepare fences edit/confirm/begin and another replica reprepare before further effects', async () => {
    w = await world(role, build.directory, db.url);
    const a = await w.prepare(); expect((await w.consent(a)).statusCode).toBe(200);
    const replica = await w.makeApp(), state = await w.state();
    const policy = (await w.pool.query('SELECT policy FROM orders_cart_bindings WHERE cart_id=$1', [state.cart.id])).rows[0].policy;
    const selections = state.cart.items.map((item: any) => ({ ...item, ...(policy.constraint_version === 1
      ? { request_item_id: policy.items.find((requested: any) => requested.product_id === item.product_id).request_item_id } : {}) }));
    const machine = await w.connect((await w.request('POST', '/api/session/mcp-tokens', {})).json().token, replica);
    await w.store.control('barriers', { id: 'reprepare', path: role === 'store-a' ? '/prepare' : '/allocate', phase: 'before_effect' });
    const pending = w.request('POST', '/api/orders/prepare', { cart_id: state.cart.id, cart_revision: state.cart.revision,
      local_order_id: a.id, operation_key: 'held-reprepare', fulfillment: { method: 'delivery' } });
    try {
      await expect.poll(async () => (await w.store.get('/__fixtures/state')).barriers.reprepare.arrivals, { timeout: 5000, interval: 20 }).toBe(1);
      expect((await w.pool.query("SELECT scope,status FROM operation_intents WHERE operation_key='held-reprepare'")).rows).toEqual([{ scope: 'reprepare', status: 'processing' }]);
      // The intent is committed, and the shared order lock is free during HTTP.
      await w.pool.query('SELECT id FROM logical_orders WHERE id=$1 FOR UPDATE NOWAIT', [a.id]);
      const before = await w.store.get('/__fixtures/state');
      const [consent, begin, reprepare] = await Promise.all([
        w.consent(a, 'confirm', replica), w.begin(a, 'racing-tab', replica),
        machine.callTool({ name: 'prepare_order', arguments: { local_order_id: a.id, operation_key: 'competing-reprepare',
          items: [{ product_id: 'mors', quantity: 1 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 } }),
        expect(replica.orders.editCart(w.guest.identity, state.cart.id, state.cart.revision, selections, policy)).rejects.toMatchObject({ code: 'state_conflict' }),
      ]);
      expect([consent.statusCode, begin.statusCode]).toEqual([409, 409]);
      expect(reprepare.isError).toBe(true); expect(JSON.stringify(reprepare.content)).toContain('state_conflict');
      expect((await w.store.get('/__fixtures/state')).journal).toEqual(before.journal);
      expect((await w.pool.query('SELECT id FROM payment_attempts')).rows).toEqual([]);
      expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toEqual([]);
      expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(0);
    } finally { await w.store.control('barriers/reprepare/release', {}); await pending; }
    const result = await pending; expect(result.statusCode).toBe(201);
    const b = (await w.state(replica)).orders[0];
    expect(b.id).toBe(a.id); expect(b.current_version_id).not.toBe(a.current_version_id); expect(b.consent).toBe('none');
    expect((await w.consent(a)).statusCode).toBe(409);
    expect((await w.begin(b, 'B-before-consent')).statusCode).toBe(409);
    expect((await w.consent(b)).statusCode).toBe(200);
    expect((await w.begin(b, 'B-after-consent', replica)).json().status).toBe('succeeded');
    expect(await replica.outbox.runOnce()).toEqual(['delivered']);
    expect((await w.pool.query('SELECT order_version_id FROM payment_attempts')).rows).toEqual([{ order_version_id: b.current_version_id }]);
    expect((await w.pool.query('SELECT payload FROM outbox')).rows[0].payload).toMatchObject({ order_version_id: b.current_version_id, external_order_id: b.snapshot.external_order_id });
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
    expect((await w.store.get('/__fixtures/state')).counters).toMatchObject({ reserve: 2, stock: 1, stock_units: 5 });
    emit('inflight-reprepare-guards', { role, blocked: ['edit', 'confirm', 'begin', 'reprepare'], attempts: 1, provider_effects: 1, stock_effects: 1, paid: 'B' });
  }, 30000);

  it('R17/R18/R21/R24: independent tabs/replicas insert before I/O, replay one pending attempt and reload', async () => {
    // This test holds a live provider request while a second tab inspects SQL.
    // Allow coordination within a bounded checkout deadline; lost-reply tests
    // keep their separate two-second timeout and unknown-state assertions.
    w = await world(role, build.directory, db.url, true, { paymentTimeoutMs: 15000 });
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
    try {
      await expect.poll(async () => (await w.payment.get('/__fixtures/state')).barriers.tab.arrivals, { timeout: 5000, interval: 20 }).toBe(1);
      const held = await w.begin(order, 'tab-B', replica); expect(held.statusCode).toBe(200);
      expect(held.json()).toMatchObject({ status: 'unknown', version_id: order.current_version_id });
    } finally { await w.payment.control('barriers/tab/release', {}); await first; }
    const response = await first; expect(response.statusCode).toBe(200);
    const attempt = response.json();
    expect(attempt).toMatchObject({ status: 'pending', amount: money('150000'), version_id: order.current_version_id });
    expect((await w.begin(order, 'reload', replica)).json()).toEqual(attempt);
    expect((await w.state(replica)).orders[0].attempt).toMatchObject({ id: attempt.id, status: 'pending' });
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
  }, 30000);

  it.each(['price-before-consent', 'price-after-consent', 'decline', 'expired', 'stale'])('R17/R18: %s never creates a provider effect', async fault => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare();
    if (fault === 'price-before-consent') {
      await w.store.control('faults', { price_after_consent: true });
      expect((await w.consent(order)).statusCode).toBe(409);
    } else {
      expect((await w.consent(order)).statusCode).toBe(200);
      if (fault === 'price-after-consent') await w.store.control('faults', { price_after_consent: true });
      if (fault === 'decline') expect((await w.consent(order, 'decline')).statusCode).toBe(200);
      if (fault === 'expired') await w.store.control('faults', { reserve_expired: true });
      if (fault === 'stale') {
        const changed = await w.prepare('pizza');
        expect(changed.id).toBe(order.id); expect(changed.current_version_id).not.toBe(order.current_version_id);
        expect(changed.consent).toBe('none');
        expect((await w.consent(order)).statusCode).toBe(409);
      }
    }
    expect((await w.begin(order)).statusCode).toBe(409);
    expect((await w.pool.query('SELECT id FROM payment_attempts')).rows).toEqual([]);
    expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toEqual([]);
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(0);
  }, 30000);

  it('R20/R25/R27/R29: lost A, edit/confirm B, denied reprepare/begin, late A and concurrent recovery preserve identities', async () => {
    w = await world(role, build.directory, db.url);
    const a = await w.prepare(); expect((await w.consent(a)).statusCode).toBe(200);
    await w.payment.control('barriers', { id: 'late-A', path: '/payments', phase: 'after_effect', hide_until_release: true });
    const lost = w.begin(a, 'pay-A');
    await expect.poll(async () => (await w.payment.get('/__fixtures/state')).barriers['late-A'].arrivals, { timeout: 5000, interval: 20 }).toBe(1);
    expect((await lost).json()).toMatchObject({ status: 'unknown' });
    const attempt = (await w.pool.query('SELECT * FROM payment_attempts')).rows[0];
    const before = await w.store.get('/__fixtures/state');
    const token = (await w.request('POST', '/api/session/mcp-tokens', {})).json().token;
    const machine = await w.connect(token);
    const reprepare = await machine.callTool({ name: 'prepare_order', arguments: { local_order_id: a.id, operation_key: 'mutate-reserve-A',
      items: [{ product_id: 'mors', quantity: 1 }], fulfillment: { method: 'pickup' }, requested_ttl_seconds: 7200 } });
    expect(reprepare.isError).toBe(true); expect(JSON.stringify(reprepare.content)).toContain('state_conflict');
    expect((await w.store.get('/__fixtures/state')).journal).toEqual(before.journal);
    // Internal repository boundary deliberately publishes B without mutating A's store reserve.
    // Public edited drafts are separately tested; they correctly require reprepare.
    const current = await w.persistence.readOrder(w.owner, a.id), b = 'B-' + a.current_version_id;
    await w.persistence.saveVersion(w.owner, a.id, current.revision, { id: b, externalOrderId: 'external-B', integrationVersionId: a.snapshot.integration_version_id,
      lines: [{ product_id: 'mors', name: 'Морс', quantity: 1, unit_price: money('20000'), line_total: money('20000') }],
      fulfillment: { method: 'pickup' }, total: money('20000'), reservationId: 'reserve-B', reservationExpiresAt: new Date('2100-01-01'), fingerprint: 'fingerprint-B' });
    const edited = await w.persistence.readOrder(w.owner, a.id);
    await w.persistence.confirmVersion(w.owner, a.id, edited.revision, b, 'fingerprint-B');
    const replica = await w.makeApp();
    const denied = await Promise.all([w.begin({ ...a, current_version_id: b }, 'B-tab-1'), w.begin({ ...a, current_version_id: b }, 'B-tab-2', replica)]);
    expect(denied.map(r => r.statusCode)).toEqual([409, 409]);
    await expect(w.persistence.beginAttempt(w.owner, a.id, { id: 'B-attempt', versionId: b, revision: edited.revision, fingerprint: 'fingerprint-B',
      provider: w.provider.name, operationKey: 'B-direct', correlation: 'B-correlation', argsFingerprint: 'B-args', total: money('20000'), minimumReserveMs: 0 })).rejects.toMatchObject({ code: 'state_conflict' });
    const cancellation = await w.request('POST', `/api/orders/${a.id}/cancel`, { operation_key: 'cancel-unknown', reason: 'cancel' });
    expect(cancellation.statusCode).toBe(409);
    // Fixture process stop after effect preserves the hidden outcome and original key.
    await w.payment.restart();
    await w.payment.control('barriers/late-A/release', {});
    await w.due();
    await Promise.all([w.app.paymentRecovery.runOnce(), replica.paymentRecovery.runOnce()]);
    const order = await w.persistence.readOrder(w.owner, a.id);
    expect(order).toMatchObject({ current_version_id: b, paid_version_id: a.current_version_id, status: 'paid_pending_business' });
    const events = (await w.pool.query('SELECT * FROM outbox')).rows;
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ logical_order_id: a.id, order_version_id: a.current_version_id, external_order_id: a.snapshot.external_order_id, amount: money('150000') });
    expect(await w.app.outbox.runOnce()).toEqual(['delivered']);
    expect(await w.persistence.readOrder(w.owner, a.id)).toMatchObject({ current_version_id: b, paid_version_id: a.current_version_id, status: 'paid_confirmed' });
    expect((await w.pool.query('SELECT reservation_id,status FROM reservations ORDER BY reservation_id')).rows).toEqual([
      { reservation_id: a.snapshot.reservation.reservation_id, status: 'committed' }, { reservation_id: 'reserve-B', status: 'active' },
    ]);
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
    expect((await w.store.get('/__fixtures/state')).counters).toMatchObject({ reserve: 1, stock: 1, stock_units: 5 });
    expect((await w.pool.query('SELECT id,operation_key,correlation FROM payment_attempts')).rows).toEqual([{ id: attempt.id, operation_key: 'pay-A', correlation: attempt.correlation }]);
    const reload = (await w.state(replica)).orders[0]; expect(reload).toMatchObject({ current_version_id: b, paid_version_id: a.current_version_id });
    expect(reload.paid_snapshot.version_id).toBe(a.current_version_id);
    emit('lost-A-current-B-late-A', { role, current: 'B', paid: 'A', event: 'A', reserve: 'A', attempts: 1, events: events.length, provider_effects: (await w.payment.get('/__fixtures/state')).counters.provider, store: (await w.store.get('/__fixtures/state')).counters });
  }, 30000);

  it.each(['forged', 'money', 'currency', 'correlation', 'provider-id'])('R25: rejects %s callback and permits only verified read settlement', async fault => {
    w = await world(role, build.directory, db.url);
    const order = await w.prepare(); await w.consent(order);
    await w.payment.control('faults', { payment_pending: true });
    const pending = await w.begin(order); expect(pending.statusCode).toBe(200);
    const payment = Object.values((await w.payment.get('/__fixtures/state')).payments)[0] as any;
    expect((await w.payment.post('/payments/settle', { payment_id: payment.id }, 'settle')).status).toBe(200);
    const notification = (await w.payment.get('/callbacks')).notifications[0];
    if (fault === 'forged') notification.marker = 'forged';
    else w.provider.transform = snapshot => ({ ...snapshot,
      ...(fault === 'money' ? { money: money('149999') } : fault === 'currency' ? { money: { minor: '150000', currency: 'USD' } }
        : fault === 'correlation' ? { correlation: 'foreign' } : { providerPaymentId: 'foreign' }) });
    const result = await w.request('POST', '/api/provider/notifications', notification);
    expect(result.statusCode).toBeGreaterThanOrEqual(400);
    expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'pending' }]);
    expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toEqual([]);
    w.provider.transform = undefined; await w.due(); await w.app.paymentRecovery.runOnce();
    expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
    await w.request('POST', '/api/provider/notifications', (await w.payment.get('/callbacks')).notifications[0]);
    expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toHaveLength(1);
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
  }, 30000);
});

it('verified settlement/outbox is atomic even when PG rejects event insertion', async () => {
  w = await world('store-a', build.directory, db.url);
  const order = await w.prepare(); await w.consent(order); await w.payment.control('faults', { payment_pending: true }); await w.begin(order);
  const payment = Object.values((await w.payment.get('/__fixtures/state')).payments)[0] as any;
  await w.payment.post('/payments/settle', { payment_id: payment.id }, 'settle');
  await w.pool.query(`CREATE FUNCTION component_reject_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected event failure'; END $$;
    CREATE TRIGGER component_reject BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION component_reject_event()`);
  await w.due(); await w.app.paymentRecovery.runOnce();
  expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'pending' }]);
  expect((await w.pool.query('SELECT paid_version_id FROM logical_orders')).rows).toEqual([{ paid_version_id: null }]);
  expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toEqual([]);
  await w.pool.query('DROP TRIGGER component_reject ON outbox'); await w.due(); await w.app.paymentRecovery.runOnce();
  expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
  expect((await w.pool.query('SELECT event_id FROM outbox')).rows).toHaveLength(1);
}, 30000);

it('late verified success after reserve expiry remains paid and terminates delivered/requires_review', async () => {
  w = await world('store-b', build.directory, db.url);
  const order = await w.prepare(); await w.consent(order); await w.payment.control('faults', { lost_reply: true });
  expect((await w.begin(order)).json().status).toBe('unknown');
  await w.store.control('faults', { reserve_expired: true });
  await w.due(); await w.app.paymentRecovery.runOnce();
  expect((await w.pool.query('SELECT status FROM payment_attempts')).rows).toEqual([{ status: 'succeeded' }]);
  expect(await w.app.outbox.runOnce()).toEqual(['delivered']);
  expect(await w.persistence.readOrder(w.owner, order.id)).toMatchObject({ status: 'requires_review', paid_version_id: order.current_version_id });
  expect((await w.pool.query('SELECT ack FROM outbox')).rows[0].ack).toMatchObject({ fulfillment_outcome: 'cannot_fulfill', reservation_status: 'expired', reason: 'reserve_expired' });
  expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(1);
  expect((await w.store.get('/__fixtures/state')).counters).toMatchObject({ reserve: 1, stock: 0, release: 1 });
}, 30000);
