import type { RouteHandlerMethod } from 'fastify';
import type { ServerModule } from '../../ports.js';
import { installSecurity, type SecurityOptions } from '../../platform/security/runtime.js';
import { DomainError } from '../../domain/errors.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { PaymentContractError } from '../payment-provider/index.js';
import { RefundsRepository } from './repository.js';
import { RefundsService, type RefundOptions } from './service.js';
import { unavailableRefundProvider, type RefundProvider } from './provider.js';

export { RefundsRepository } from './repository.js';
export { RefundsService } from './service.js';
export * from './provider.js';
export type { RefundOptions } from './service.js';
export interface RefundsModuleOptions extends SecurityOptions, RefundOptions {
  /** Code-level deterministic seam only; never selected by config/request/env. */
  provider?: RefundProvider; autoStart?: boolean;
}
declare module 'fastify' { interface FastifyInstance { refunds: RefundsService } }
const safely = (handler: RouteHandlerMethod): RouteHandlerMethod => async function(request, reply) {
  try { return await handler.call(this, request, reply); }
  catch (error) {
    const code = error instanceof DomainError || error instanceof SecurityError || error instanceof PaymentContractError ? error.code : 'dependency_unavailable';
    const status = error instanceof SecurityError ? error.statusCode : code === 'not_found' ? 404
      : ['state_conflict', 'idempotency_conflict'].includes(code) ? 409
      : error instanceof PaymentContractError || error instanceof DomainError ? 422 : 503;
    return reply.code(status).header('cache-control', 'no-store').send({ error: {
      code, message: code, request_id: request.id, retryable: status === 503,
    } });
  }
};
export function createRefundsModule(options: RefundsModuleOptions = {}): ServerModule {
  return { name: 'refunds', async register(app, config) {
    const security = installSecurity(app, config, options);
    if (options.provider && options.provider.profile !== 'offline-test') throw new Error('Production refund mapping requires verified T25 evidence');
    const repository = new RefundsRepository(security.repository.pool, options.provider ?? unavailableRefundProvider());
    await repository.install();
    const service = new RefundsService(repository, { kind: 'financial-worker', storeId: security.storeId }, options);
    app.decorate('refunds', service);
    app.get('/api/refunds/:refund_id', safely(async request => {
      const guest = security.guest(request);
      return repository.get({ kind: 'owner', storeId: guest.storeId, principalId: guest.principalId }, (request.params as { refund_id: string }).refund_id);
    }));
    // Outside the cookie API namespace: ONLY authenticated provider bytes confer
    // authority here. No cookie, Origin, Redis limiter or session can authorize it.
    await app.register(async callback => {
      callback.removeAllContentTypeParsers();
      callback.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 65536 }, (_request, body, done) => done(null, body));
      callback.post('/provider/refund-notifications', { bodyLimit: 65536 }, safely(async (request, reply) => {
        const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, typeof value === 'string' ? value : undefined]));
        await service.notification(request.body as Buffer, headers);
        return reply.code(202).header('cache-control', 'no-store').send({ accepted: true });
      }));
    });
    if (options.autoStart !== false) app.addHook('onReady', async () => { service.start(); });
    app.addHook('onClose', async () => { await service.stop(); });
  } };
}
export default createRefundsModule();
