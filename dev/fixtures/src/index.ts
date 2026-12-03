/** Disposable synthetic fixture; not a provider or a real MCP implementation. */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const role = process.env.ROLE ?? '';
if (!['store-a', 'store-b', 'model', 'payment-mcp'].includes(role)) throw new Error('Unsupported fixture ROLE');
const seed = JSON.parse(readFileSync(process.env.FIXTURE_SEED_PATH ?? 'dev/checks/fixtures-seed.json', 'utf8'));
const extra = JSON.parse(readFileSync('dev/fixtures/data/scenarios.json', 'utf8'));
type RecordValue = Record<string, any>;
let state: RecordValue;
function reset() {
  state = { seed: structuredClone(seed), now: seed.now, faults: {}, effects: [], journal: [], orders: {}, estimates: {}, events: {}, keys: {}, counters: { reserve: 0, stock: 0, delivery: 0, provider: 0, refund: 0 } };
  state.seed.products.push(...structuredClone(extra.edge_products));
}
reset();
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const server = createServer(async (req, res) => {
  const send = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  try {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname;
    if (req.method === 'GET' && path === '/health') return send(200, { status: 'ready', role, seed: seed.id, implementation: 'synthetic-internal' });
    if (req.method === 'GET' && path === '/__fixtures/state') return send(200, { role, ...state });
    if (req.method === 'GET' && path === '/__fixtures/seed') return send(200, { ...seed, ...extra });
    let body: RecordValue = {};
    if (req.method === 'POST') {
      let text = '';
      for await (const chunk of req) { text += chunk; if (text.length > 65536) return send(413, { error: 'body_too_large' }); }
      body = text ? JSON.parse(text) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'invalid_body' });
    }
    if (req.method === 'POST' && path === '/__fixtures/reset') { reset(); return send(200, { role, ...state }); }
    if (req.method === 'POST' && path === '/__fixtures/time') {
      if (typeof body.now !== 'string' || !Number.isFinite(Date.parse(body.now))) return send(400, { error: 'invalid_time' });
      state.now = new Date(body.now).toISOString(); return send(200, { role, ...state });
    }
    if (req.method === 'POST' && path === '/__fixtures/faults') {
      if (Object.values(body).some(v => typeof v !== 'boolean')) return send(400, { error: 'invalid_faults' });
      state.faults = body; return send(200, { role, ...state });
    }
    if (state.faults.outage) return send(503, { error: 'synthetic_outage' });
    if (req.method === 'GET' && role === 'store-a' && path === '/products') return send(200, { products: state.seed.products });
    if (req.method === 'GET' && role === 'store-b' && path === '/catalog') return send(200, { items: state.seed.products.map((p: RecordValue) => ({ sku: p.id, title: p.name, composition: p.ingredients, amount: p.price, available: p.stock })) });
    if (req.method === 'GET' && path.startsWith('/orders/')) {
      const order = state.orders[decodeURIComponent(path.slice('/orders/'.length))];
      return order ? send(200, order) : send(404, { error: 'not_found' });
    }
    const mutations = role === 'store-a' ? ['/prepare', '/cancel', '/events'] : role === 'store-b' ? ['/calculate', '/allocate', '/cancel', '/events'] : role === 'payment-mcp' ? ['/payments', '/refunds'] : [];
    if (req.method !== 'POST' || !mutations.includes(path)) return send(501, { error: 'fixture_feature_not_implemented', role });
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key) return send(400, { error: 'idempotency_key_required' });
    const scope = `${path}:${key}`, fingerprint = canonical(body), previous = state.keys[scope];
    if (previous) return previous.fingerprint === fingerprint ? send(200, previous.result) : send(409, { error: 'idempotency_conflict' });
    let result: RecordValue;
    if (path === '/calculate') {
      const id = `estimate-${Object.keys(state.estimates).length + 1}`;
      result = { estimate_id: id, operation_key: key, input: body };
      state.estimates[id] = result;
    } else if (path === '/prepare' || path === '/allocate') {
      if (path === '/allocate' && (!state.estimates[body.estimate_id] || state.estimates[body.estimate_id].operation_key !== key)) return send(409, { error: 'estimate_or_key_mismatch' });
      const id = `order-${Object.keys(state.orders).length + 1}`;
      state.counters.reserve++;
      result = { order_id: id, logical_order_id: body.logical_order_id ?? body.local_order_id ?? id, version_id: body.version_id ?? `version-${state.counters.reserve}`, reservation_id: `reserve-${state.counters.reserve}`, reservation_status: 'active', status: 'reserved', operation_key: key, estimate_id: body.estimate_id ?? null, items: body.items ?? state.estimates[body.estimate_id]?.input.items ?? [] };
      state.orders[id] = result;
    } else if (path === '/cancel') {
      const order = state.orders[body.order_id];
      if (!order) return send(404, { error: 'not_found' });
      if (order.reservation_status === 'committed') return send(409, { error: 'already_committed' });
      order.reservation_status = 'released'; order.status = 'canceled';
      result = { order_id: body.order_id, canceled: true, released: true };
    } else if (path === '/events') {
      if (typeof body.event_id !== 'string' || !body.event_id) return send(400, { error: 'event_id_required' });
      const order = state.orders[body.order_id];
      if (!order) return send(404, { error: 'not_found' });
      const prior = state.events[body.event_id];
      if (prior) {
        if (prior.fingerprint !== fingerprint) return send(409, { error: 'event_conflict' });
        result = { ...prior.result, result: 'already_processed' };
      } else if (body.type === 'refund.succeeded') {
        result = { event_id: body.event_id, result: 'processed' };
        state.events[body.event_id] = { fingerprint, result };
        state.counters.delivery++;
      } else if (body.type === 'payment.succeeded') {
        state.counters.delivery++;
        const fulfilled = order.reservation_status === 'active' && !state.faults.reserve_expired && !state.faults.cannot_fulfill;
        order.reservation_status = fulfilled ? 'committed' : state.faults.reserve_expired ? 'expired' : 'released';
        if (fulfilled) state.counters.stock++;
        result = { event_id: body.event_id, result: 'processed', fulfillment_outcome: fulfilled ? 'fulfilled' : 'cannot_fulfill', reservation_status: order.reservation_status, ...(fulfilled ? {} : { reason: 'synthetic_unavailable' }) };
        state.events[body.event_id] = { fingerprint, result };
      } else return send(400, { error: 'unsupported_event' });
    } else {
      const refund = path === '/refunds';
      state.counters[refund ? 'refund' : 'provider']++;
      result = { id: `${refund ? 'refund' : 'payment'}-${state.counters[refund ? 'refund' : 'provider']}`, status: 'succeeded', synthetic: true, ...body };
    }
    state.keys[scope] = { fingerprint, result: structuredClone(result) };
    state.effects.push({ path, key });
    state.journal.push({ path, key, logical_order_id: result.logical_order_id ?? null, version_id: result.version_id ?? null, reservation_id: result.reservation_id ?? null, event_id: result.event_id ?? null, counters: { ...state.counters } });
    if (state.faults.lost_reply) { res.destroy(); return; }
    return send(200, result);
  } catch { if (!res.headersSent) send(400, { error: 'invalid_fixture_request' }); else res.destroy(); }
});
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close());
