/** Test-only typed transport: supplied DSL plans currently fail validation.
 * This seam does NOT prove the production DSL/executor path. It keeps real
 * OrdersPolicy, PG intent/step fencing, store/agent/orders/payment and HTTP/MCP.
 * The separate mapping regression remains failing until its owner repairs it.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { PostgresPersistence } from '../../server/src/platform/persistence/repository.js';
import { PostgresOrdersPolicy } from '../../server/src/modules/executor/orders-policy.js';
import { executionFingerprint, type CartOrigin } from '../../server/src/modules/executor/policy.js';
import { fingerprint } from '../../server/src/domain/fingerprint.js';
import { validateInput, validateOutput } from '../../server/src/modules/executor/runtime.js';
import type { OrderContext } from '../../server/src/platform/persistence/ports.js';
import type { OperationName } from '../../server/src/modules/plan/types.js';

export function fixtureTransport(pool: Pool, base: string, role: string, integrationId: string) {
  const policy = new PostgresOrdersPolicy(pool), persistence = new PostgresPersistence(pool);
  return async (operation: OperationName, input: any, principal: OrderContext, signal?: AbortSignal, cart?: CartOrigin): Promise<any> => {
    validateInput(operation, input);
    const request = { operation, input, principal, storeId: principal.storeId, integrationVersionId: integrationId,
      argsFingerprint: executionFingerprint(input, cart), ...(cart ? { cart } : {}) };
    const get = async (path: string) => {
      const r = await fetch(base + path, { signal: signal ?? AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error('Synthetic store read unavailable'); return r.json();
    };
    if (operation === 'search_products') {
      const raw = await get(role === 'store-a' ? '/products' : '/catalog');
      const products = role === 'store-a' ? raw.products : raw.items.map(({ sku, title, composition, amount, ...rest }: any) => ({ ...rest, product_id: sku, name: title, ingredients: composition, price: amount }));
      // Same wire shape as the static fixture mapping; StoreService owns query/limit.
      return { result_id: 'synthetic-search', expires_at: '2099-01-01T00:00:00Z', products };
    }
    if (operation === 'get_product') return get((role === 'store-a' ? '/products/' : '/catalog/') + encodeURIComponent(input.product_id));
    if (operation === 'price_history') return get((role === 'store-a' ? '/products/' : '/catalog/') + encodeURIComponent(input.product_id) + '/history');
    const normalizeOrder = (v: any) => ({ external_order_id: v.external_order_id, store_status: v.store_status, lines: v.lines, total: v.total,
      fulfillment: v.fulfillment, reservation: { reservation_id: v.reservation_id, status: v.reservation_status, expires_at: v.expires_at }, store_version: v.store_version, checked_at: v.checked_at });
    if (operation === 'get_order') { await policy.authorizeRead(request); return normalizeOrder(await get('/orders/' + encodeURIComponent(input.external_order_id))); }
    const guard = await policy.prepare(request);
    if (guard.intent.status === 'completed') return guard.intent.result;
    const token = await persistence.fenceIntent(principal, guard.intent.logical_order_id, guard.intent);
    const post = async (path: string, body: unknown) => {
      const stepId = path.slice(1), prior = guard.steps.find(step => step.stepId === stepId);
      if (prior?.status === 'completed') return prior.result;
      const step = { id: prior?.id ?? randomUUID(), stepId, derivedKey: String(guard.context.operation_key), argsFingerprint: fingerprint(body) };
      await persistence.saveStep(principal, token.logical_order_id, token, { ...step, status: 'prepared', result: null });
      const r = await fetch(base + path, { method: 'POST', signal: signal ?? AbortSignal.timeout(5000), headers: {
        'content-type': 'application/json', 'idempotency-key': step.derivedKey }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error('Synthetic store mutation unavailable');
      const value = await r.json();
      if (operation === 'deliver_event') validateOutput(operation, value, input, guard.context, integrationId);
      await persistence.saveStep(principal, token.logical_order_id, token, { ...step, status: 'completed', result: value }); return value;
    };
    let output: any;
    if (operation === 'prepare_order') {
      const body = { logical_order_id: guard.context.logical_order_id, version_id: guard.context.order_version_id, operation_key: guard.context.operation_key,
        items: input.items, fulfillment: input.fulfillment, requested_ttl_seconds: input.requested_ttl_seconds };
      let raw = await post(role === 'store-a' ? '/prepare' : '/calculate', body);
      if (role === 'store-b') raw = await post('/allocate', { estimate_key: raw.estimate_key, operation_key: body.operation_key, logical_order_id: body.logical_order_id, version_id: body.version_id });
      output = { local_order_id: raw.local_order_id, logical_order_id: raw.logical_order_id, version_id: raw.version_id, external_order_id: raw.external_order_id,
        integration_version_id: integrationId, lines: raw.lines, fulfillment: raw.fulfillment, total: raw.total, store_version: raw.store_version, prepared_at: raw.prepared_at,
        reservation: { reservation_id: raw.reservation_id, status: raw.reservation_status, expires_at: raw.expires_at } };
    } else output = await post(operation === 'cancel_order' ? '/cancel' : '/events', input);
    validateOutput(operation, output, input, guard.context, integrationId);
    await policy.complete(request, guard, token, output); return output;
  };
}
