import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import YAML from 'yaml';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildFixtures, testDatabase, world, pizza, soup, money, origin, type World } from './harness.js';
let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => { build = await buildFixtures(); db = await testDatabase(); }, 120000);
afterEach(async () => { await w?.close(); vi.restoreAllMocks(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

describe.each(['store-a', 'store-b'] as const)('owner authority and current request over HTTP/MCP %s', role => {
  it('R09: readable one-time token -> standard initialize/list/all five calls -> hash-only storage and no reread/logs', async () => {
    w = await world(role, build.directory, db.url);
    const logs: string[] = [], original = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any, ...rest: any[]) => {
      logs.push(String(chunk)); return original(chunk, ...rest);
    }) as any);
    const issued = await w.request('POST', '/api/session/mcp-tokens', {}); expect(issued.statusCode).toBe(201);
    const credential = issued.json();
    expect(credential).toEqual({ token: expect.any(String), expires_at: expect.any(String), scope: 'store:buyer' });
    expect(Date.parse(credential.expires_at)).toBeGreaterThan(Date.now());
    const contract = YAML.parse(await readFile('contracts/browser-api.yaml', 'utf8'), { maxAliasCount: 10000 });
    const schema = contract.components.schemas.MachineCredential;
    expect(schema.required).toEqual(expect.arrayContaining(['token', 'expires_at', 'scope']));
    expect(schema.properties.token.writeOnly).not.toBe(true);
    expect(contract.components.schemas.OperatorLogin.properties.password.writeOnly).toBe(true);
    const stored = (await w.pool.query('SELECT credential_hash,scope,expires_at FROM mcp_credentials')).rows;
    expect(stored).toHaveLength(1);
    expect(stored[0].credential_hash).toBe(createHash('sha256').update(credential.token).digest('hex'));
    expect(JSON.stringify(stored)).not.toContain(credential.token);
    const c = await w.connect(credential.token);
    expect((await c.listTools()).tools.map(t => t.name)).toEqual(['search_products', 'get_product', 'prepare_order', 'get_order', 'cancel_order']);
    const search = await c.callTool({ name: 'search_products', arguments: { query: 'суп', limit: 6 } }); expect(search.isError).not.toBe(true);
    expect((search.structuredContent as Record<string, any>).products).toEqual(expect.arrayContaining([expect.objectContaining({ product_id: 'soup-vegetable' })]));
    const detail = await c.callTool({ name: 'get_product', arguments: { product_id: 'soup-vegetable' } }); expect(detail.isError).not.toBe(true);
    const args = { operation_key: 'original-prepare', items: [{ product_id: 'soup-vegetable', quantity: 2 }], fulfillment: { method: 'delivery' }, requested_ttl_seconds: 7200 };
    const prepared = await c.callTool({ name: 'prepare_order', arguments: args }); expect(prepared.isError).not.toBe(true);
    const order = prepared.structuredContent as Record<string, any>;
    const replay = await c.callTool({ name: 'prepare_order', arguments: args }); expect(replay.structuredContent).toEqual(order);
    expect((await c.callTool({ name: 'prepare_order', arguments: { ...args, items: [{ product_id: 'soup-vegetable', quantity: 3 }] } })).isError).toBe(true);
    const status = await c.callTool({ name: 'get_order', arguments: { external_order_id: order.external_order_id } }); expect(status.isError).not.toBe(true);
    expect(status.structuredContent).toMatchObject({ total: money('90000'), fulfillment: { method: 'delivery' } });
    const cancellation = { external_order_id: order.external_order_id, operation_key: 'cancel-once', reason: 'Changed plans' };
    expect((await c.callTool({ name: 'cancel_order', arguments: cancellation })).structuredContent).toMatchObject({ canceled: true, reservation_status: 'released' });
    expect((await c.callTool({ name: 'cancel_order', arguments: cancellation })).isError).not.toBe(true);
    const state = await w.store.get('/__fixtures/state');
    expect(state.counters).toMatchObject({ reserve: 1, release: 1, stock: 0 });
    const preparePosts = state.journal.filter((entry: any) => entry.action === 'received' && ['/prepare', '/calculate', '/allocate'].includes(entry.path));
    expect(preparePosts.map((entry: any) => entry.path)).toEqual(role === 'store-a' ? ['/prepare'] : ['/calculate', '/allocate']);
    for (const entry of preparePosts) { expect(entry.key).toBe(args.operation_key); expect(entry.input.operation_key).toBe(args.operation_key); }
    const steps = (await w.pool.query("SELECT derived_key,status,result FROM operation_steps WHERE step_id IN ('prepare','calculate','allocate') ORDER BY step_id")).rows;
    expect(steps).toHaveLength(role === 'store-a' ? 1 : 2);
    for (const step of steps) expect(step).toMatchObject({ derived_key: args.operation_key, status: 'completed' });
    if (role === 'store-b') {
      const calculated = steps.find(step => step.result.estimate_key && !step.result.external_order_id);
      expect(calculated).toBeDefined();
      expect(preparePosts[1].input.estimate_key).toBe(calculated.result.estimate_key);
      expect(preparePosts[1].input.logical_order_id).toBe(preparePosts[0].input.logical_order_id);
      expect(preparePosts[1].input.version_id).toBe(preparePosts[0].input.version_id);
    }
    expect((await w.request('GET', '/api/session/mcp-tokens')).statusCode).toBe(404);
    expect(JSON.stringify(await w.state())).not.toContain(credential.token);
    expect(logs.join('')).not.toContain(credential.token);
    expect(logs.join('')).not.toContain(w.cookie.split('=')[1]);
  }, 30000);

  it.each(['credential-expiry', 'credential-revoke', 'session-expiry', 'session-revoke', 'logout'])('rejects initialize/list/call after %s', async fault => {
    w = await world(role, build.directory, db.url);
    const token = (await w.request('POST', '/api/session/mcp-tokens', {})).json().token, c = await w.connect(token);
    await c.listTools();
    if (fault === 'credential-expiry') await w.pool.query("UPDATE mcp_credentials SET issued_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second'");
    if (fault === 'credential-revoke') await w.pool.query('UPDATE mcp_credentials SET revoked_at=clock_timestamp()');
    if (fault === 'session-expiry') await w.pool.query("UPDATE guest_sessions SET issued_at=clock_timestamp()-interval '2 seconds',expires_at=clock_timestamp()-interval '1 second'");
    if (fault === 'session-revoke') await w.pool.query('UPDATE guest_sessions SET revoked_at=clock_timestamp()');
    if (fault === 'logout') expect((await w.request('POST', '/api/session/logout')).statusCode).toBe(204);
    await expect(c.listTools()).rejects.toThrow();
    await expect(c.callTool({ name: 'search_products', arguments: { query: 'суп', limit: 3 } })).rejects.toThrow();
    await expect(w.connect(token)).rejects.toThrow();
    expect((await w.store.get('/__fixtures/state')).counters.reserve).toBe(0);
  }, 30000);

  it('foreign result/order IDs, Origin/forwarded headers and operator/cookie authority cannot create effects', async () => {
    w = await world(role, build.directory, db.url); const order = await w.prepare();
    const stranger = await w.app.security.repository.create('guest', 86400, 2592000), foreignCookie = w.cookie.split('=')[0] + '=' + stranger.token;
    const state = await w.state(), resultId = (await w.pool.query('SELECT id FROM tool_results LIMIT 1')).rows[0].id;
    expect((await w.request('GET', '/api/results/' + resultId, undefined, w.app, { cookie: foreignCookie })).statusCode).toBe(404);
    expect((await w.request('GET', '/api/orders/' + order.id, undefined, w.app, { cookie: foreignCookie })).statusCode).toBe(404);
    for (const wrongOrigin of ['', 'https://foreign.invalid']) {
      const denied = await w.request('POST', '/api/session/mcp-tokens', {}, w.app, { origin: wrongOrigin, 'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https' });
      expect(denied.statusCode).toBe(403);
    }
    expect((await w.request('GET', '/api/operator/integration/versions')).statusCode).toBe(401);
    const token = (await w.request('POST', '/api/session/mcp-tokens', {})).json().token;
    expect((await w.app.inject({ method: 'POST', url: '/mcp', headers: { cookie: w.cookie }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).statusCode).toBe(401);
    expect((await w.app.inject({ url: '/api/session/state', headers: { authorization: 'Bearer ' + token } })).statusCode).toBe(401);
    const c = await w.connect((await w.app.security.repository.issueMachine(stranger.identity)).token);
    const before = await w.store.get('/__fixtures/state');
    for (const name of ['get_order', 'cancel_order']) expect((await c.callTool({ name, arguments: { external_order_id: order.snapshot.external_order_id,
      ...(name === 'cancel_order' ? { operation_key: 'foreign-cancel', reason: 'attempt' } : {}) } })).isError).toBe(true);
    expect((await w.store.get('/__fixtures/state')).journal).toEqual(before.journal);
    const restored = await w.state(await w.makeApp()); expect(restored.conversation.messages).toEqual(state.conversation.messages); expect(restored.cart).toEqual(state.cart);
  }, 30000);

  it('both required requests change products, quantities, budget and fulfillment through agent/store/orders', async () => {
    w = await world(role, build.directory, db.url);
    const a = await w.prepare('pizza'); expect(a.snapshot).toMatchObject({ lines: [{ product_id: 'pizza-vegetable', quantity: 1 }, { product_id: 'kvass', quantity: 2 }], total: money('110000'), fulfillment: { method: 'pickup' } });
    const b = await w.prepare('soup'); expect(b.id).toBe(a.id); expect(b.current_version_id).not.toBe(a.current_version_id);
    expect(b.snapshot).toMatchObject({ lines: [{ product_id: 'soup-vegetable', quantity: 2 }, { product_id: 'mors', quantity: 3 }], total: money('150000'), fulfillment: { method: 'delivery' } });
    const binding = (await w.pool.query('SELECT policy FROM orders_cart_bindings')).rows[0].policy;
    expect(binding.budget).toEqual(money('180000'));
    expect(binding.items.map((item: any) => [item.product_id, item.quantity])).toEqual([['soup-vegetable', 2], ['mors', 3]]);
    expect((await w.pool.query('SELECT * FROM consents')).rows).toEqual([]);
    expect((await w.pool.query('SELECT * FROM payment_attempts')).rows).toEqual([]);
    const modelState = await w.model.get('/__fixtures/state'); expect(modelState.counters.model).toBe(4);
    const restored = await w.state(await w.makeApp()); expect(restored.orders[0].current_version_id).toBe(b.current_version_id);
    const messages = restored.conversation.messages; expect(messages.some((m: any) => m.product_view)).toBe(true);
    // Conditional history authority: owner + membership + TTL + deployment flag.
    const result = await w.app.store.search(w.guest.identity, { query: 'суп', limit: 6 });
    expect((await w.request('GET', `/api/results/${result.result_id}/products/soup-vegetable/price-history`)).statusCode).toBe(200);
    const off = await w.makeApp(false);
    expect((await w.request('GET', `/api/results/${result.result_id}/products/soup-vegetable/price-history`, undefined, off)).statusCode).toBe(422);
    expect((await w.request('GET', `/api/results/${result.result_id}/products/kvass/price-history`)).statusCode).toBe(404);
    await w.pool.query("UPDATE tool_results SET expires_at='2000-01-01'");
    expect((await w.request('GET', '/api/results/' + result.result_id)).statusCode).toBe(404);
    expect((await w.state()).conversation.messages).toEqual(messages);
  }, 30000);

  it.each(['opaque-dough', 'overbudget'])('unknown/current-overbudget request %s denies payment', async fault => {
    w = await world(role, build.directory, db.url, fault !== 'opaque-dough');
    const response = fault === 'opaque-dough'
      ? await w.chat(pizza, [{ query: 'пицца', source: 'пицца без грибов', quantity: 1 }, { query: 'квас', source: 'по квасу каждому', quantity: 2 }])
      : await w.chat(soup.replace('1800', '1000'), [{ query: 'суп', source: 'Два овощных супа', quantity: 2 }, { query: 'морс', source: 'три морса', quantity: 3 }]);
    expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({ status: 'stopped', reason: fault === 'opaque-dough' ? 'composition_unknown' : 'over_budget' });
    expect((await w.pool.query('SELECT id FROM payment_attempts')).rows).toEqual([]);
    expect((await w.pool.query('SELECT order_version_id FROM consents')).rows).toEqual([]);
    expect((await w.payment.get('/__fixtures/state')).counters.provider).toBe(0);
  }, 30000);
});
