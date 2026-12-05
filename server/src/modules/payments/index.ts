import type { RouteHandlerMethod } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import { DomainError } from '../../domain/errors.js';
import { compile } from '../executor/runtime.js';
import { executionError } from '../executor/service.js';
import { ExecutorError } from '../executor/errors.js';
import { OrdersError } from '../orders/policy.js';
import { PaymentsService } from './service.js';
import { PaymentRecovery, type RecoveryOptions } from './recovery.js';
import { unavailableMcp, type CheckoutProvider } from './provider.js';
import type { PaymentRequest } from './repository.js';

export { PaymentsService } from './service.js';
export { PaymentsRepository } from './repository.js';
export { PaymentRecovery } from './recovery.js';
export { unavailableMcp } from './provider.js';
export type { CheckoutProvider, CreateResult } from './provider.js';
export interface PaymentsModuleOptions extends SecurityOptions {
  /** Explicit code-level offline seam only. Production default cannot create. */
  provider?: CheckoutProvider; timeoutMs?: number; autoStart?: boolean; recovery?: RecoveryOptions;
}
declare module 'fastify' { interface FastifyInstance { payments: PaymentsService; paymentRecovery: PaymentRecovery } }
const id = { type: 'string', minLength: 1, maxLength: 200 };
const paymentRequest = compile({ type: 'object', additionalProperties: false, required: ['version_id', 'operation_key'], properties: { version_id: id, operation_key: id } });
const safely = (handler: RouteHandlerMethod): RouteHandlerMethod => async function(request, reply) {
  try { return await handler.call(this, request, reply); }
  catch (error) {
    const safe = executionError(error, request.id);
    if (error instanceof OrdersError || error instanceof DomainError && ['confirmation_required', 'reservation_invalid'].includes(error.code)) {
      safe.status = error instanceof OrdersError && error.code === 'dependency_unavailable' ? 503 : 409;
      safe.body.error.code = error.code;
      safe.body.error.message = error instanceof OrdersError ? error.reason : error.code; safe.body.error.retryable = false;
    }
    return reply.code(safe.status).header('cache-control', 'no-store').send(safe.body);
  }
};
export function createPaymentsModule(options: PaymentsModuleOptions = {}): ServerModule {
  return { name: 'payments', async register(app, config) {
    const security = installSecurity(app, config, options);
    if (!app.hasDecorator('orders')) throw new Error('Payments requires orders module');
    const provider = options.provider ?? unavailableMcp(config.publicOrigin);
    if (options.provider && provider.profile !== 'offline-test') throw new Error('Only explicit offline test injection supported until T25 mapping is verified');
    const payments = new PaymentsService(app.orders, provider, config.publicOrigin, options.timeoutMs);
    await payments.repository.install();
    const recovery = new PaymentRecovery(payments, options.recovery);
    app.decorate('payments', payments); app.decorate('paymentRecovery', recovery);
    security.checkoutReadiness = async () => ({ available: provider.available, reason: provider.available ? '' : 'payment_contract_unverified' });
    app.post('/api/orders/:order_id/payment', safely(async request => {
      if (!paymentRequest(request.body)) throw new ExecutorError('invalid_request');
      return payments.begin(security.guest(request), (request.params as { order_id: string }).order_id,
        request.body as PaymentRequest, { execute: async (tool, args, signal) => {
          if (!app.hasDecorator('storeTools')) throw new ExecutorError('dependency_unavailable');
          return app.storeTools.forAgent(request).execute(tool, args, signal);
        } });
    }));
    app.get('/api/payments/:attempt_id', safely(async request => payments.get(security.guest(request), (request.params as { attempt_id: string }).attempt_id)));
    // Encapsulation preserves original notification bytes without changing JSON
    // parsers for buyer APIs. Authentication belongs only to the provider port.
    await app.register(async callback => {
      callback.removeAllContentTypeParsers();
      callback.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 65536 }, (_request, body, done) => done(null, body));
      callback.post('/api/provider/notifications', { bodyLimit: 65536 }, safely(async (request, reply) => {
        const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, typeof value === 'string' ? value : undefined]));
        await payments.notification(request.body as Buffer, headers);
        return reply.code(202).send({ accepted: true });
      }));
    });
    if (options.autoStart !== false) app.addHook('onReady', async () => { recovery.start(); });
    app.addHook('onClose', async () => { await recovery.stop(); });
  } };
}
export default createPaymentsModule();
