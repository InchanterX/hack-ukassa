import type {} from '../integration/index.js';
import { DomainError } from '../../domain/errors.js';
import type { FastifyRequest } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { protectedHandler } from '../../platform/security/runtime.js';
import { ownerContext } from '../orders/repository.js';
import type { CartOrigin } from '../executor/policy.js';
import type { BoundStoreTools, StoreTools } from '../executor/service.js';
import { validateInput } from '../executor/runtime.js';
import { ReconciliationService, type ReconciliationOptions } from './service.js';

export { ReconciliationService } from './service.js';
export { ReconciliationRepository } from './repository.js';
export type { ReconciliationOptions } from './service.js';
declare module 'fastify' { interface FastifyInstance { reconciliation: ReconciliationService } }

/** Composition only: no new transport, financial state owner or periodic worker.
 * Discovery loads this after integration/orders/payments and before store.
 */
export function createReconciliationModule(options: ReconciliationOptions = {}): ServerModule {
  return { name: 'reconciliation', async register(app) {
    if (!app.hasDecorator('payments') || !app.hasDecorator('orders')) throw new Error('Reconciliation requires payments and orders');
    const service = new ReconciliationService(app.payments, options);
    app.decorate('reconciliation', service);
    const sessions = app.payments.orders.repository.sessions;
    const cancel = app.orders.cancel.bind(app.orders);
    app.orders.cancel = async (owner, orderId, input, tools, signal) => {
      await sessions.liveGuest(sessions.pool, owner);
      await service.beforeCancel(ownerContext(owner), orderId);
      return cancel(owner, orderId, input, tools, signal);
    };

    // Agent and static executor/MCP adapters bind through this facade. Existing
    // executor validation, durable cancellation intent and final guard still own
    // the store mutation and verified ack; a read never releases a reservation.
    if (app.hasDecorator('storeTools')) {
      const source = app.storeTools;
      const bind = (request: FastifyRequest, machine: boolean, cart?: CartOrigin): BoundStoreTools => {
        const owner = machine ? app.security.machine(request) : app.security.guest(request);
        const underlying = machine ? source.forMachine(request) : cart ? source.forBrowser(request, cart) : source.forAgent(request);
        return { async execute(tool, input, signal) {
          if (tool === 'cancel_order') {
            validateInput(tool, input);
            await sessions.liveGuest(sessions.pool, owner);
            await service.beforeExternalCancel(ownerContext(owner), (input as { external_order_id: string }).external_order_id);
          }
          return underlying.execute(tool, input, signal);
        } };
      };
      const tools: StoreTools = {
        forAgent: request => bind(request, false),
        forBrowser: (request, cart) => bind(request, false, cart),
        forMachine: request => bind(request, true),
      };
      app.storeTools = tools;
    }

    // Dynamic integration's SDK handler closes over its adapter, so its execute
    // boundary must also compose recovery. The principal is server-authenticated
    // by that adapter; external IDs are resolved in owner/store scope again.
    if (app.hasDecorator('integration')) {
      const execute = app.integration.execute.bind(app.integration);
      app.integration.execute = async (versionId, operation, input, principal, trusted, signal, cart) => {
        if (operation === 'cancel_order') {
          validateInput(operation, input);
          if (principal.kind !== 'owner') throw new DomainError('state_conflict');
          await service.beforeExternalCancel(principal, (input as { external_order_id: string }).external_order_id);
        }
        return execute(versionId, operation, input, principal, trusted, signal, cart);
      };
    }

    app.get('/api/operator/review', protectedHandler(async request => {
      const operator = app.security.operator(request);
      return service.repository.review(operator.storeId);
    }));
  } };
}
export default createReconciliationModule();
