import assert from 'node:assert/strict';

const base = 'http://app:8080';
const origin = 'https://app.ukassa.test:8443';
async function request(path, options = {}) {
  return fetch(`${base}${path}`, { ...options, signal: AbortSignal.timeout(10000) });
}
assert.deepEqual(await (await request('/health/ready')).json(), { status: 'ready' });
assert.equal((await request('/api/session', { method: 'POST' })).status, 403);
const session = await request('/api/session', { method: 'POST', headers: { origin } });
assert.equal(session.status, 201);
const state = await session.json();
assert.equal(state.capabilities.checkout_available, false);
assert.match(state.capabilities.checkout_reason, /unavailable/i);
assert.deepEqual(state.orders, []);
const cookies = session.headers.getSetCookie();
assert.ok(cookies.some(cookie => /Secure/i.test(cookie) && /HttpOnly/i.test(cookie)));
const cookie = cookies.map(value => value.split(';')[0]).join('; ');
const issued = await request('/api/session/mcp-tokens', { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: '{}' });
assert.equal(issued.status, 201);
const { token } = await issued.json();
assert.equal(typeof token, 'string');
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
const call = (payload, authenticated = true) => request('/mcp', {
  method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...(authenticated ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload),
});
assert.equal((await call(rpc('tools/list'), false)).status, 401);
const initialized = await call(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'packaging', version: '1' } }));
assert.equal(initialized.status, 200);
assert.equal((await initialized.json()).result.protocolVersion, '2025-03-26');
const listed = await call(rpc('tools/list'));
assert.equal(listed.status, 200);
assert.deepEqual((await listed.json()).result.tools.map(tool => tool.name).sort(), ['cancel_order', 'get_order', 'get_product', 'prepare_order', 'search_products']);
for (const path of ['/', '/operator']) {
  const ui = await request(path);
  assert.equal(ui.status, 200);
  assert.match(ui.headers.get('content-type'), /text\/html/);
  const html = await ui.text();
  assert.match(html, /id="root"/);
  const scripts = [...html.matchAll(/src="(\/assets\/[^" ]+\.js)"/g)];
  assert.ok(scripts.length > 0);
  for (const [, asset] of scripts) {
    const response = await request(asset);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /javascript/);
  }
}
for (const role of ['store-a', 'store-b', 'model', 'payment-mcp']) {
  const health = await fetch(`http://${role}:8080/health`).then(response => response.json());
  assert.equal(health.status, 'ready');
  assert.equal(health.role, role);
  assert.equal(health.seed, 'ukassa-synthetic-v1');
}
console.log('Packaged UI/assets, API/session, authenticated MCP and all fixture roles pass; checkout explicitly unavailable');
