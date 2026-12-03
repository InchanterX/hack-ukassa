import type { Intent, IntentStep, IntentToken, OrderContext } from '../../platform/persistence/ports.js';
import type { OperationName } from '../plan/types.js';

export interface PolicyRequest {
  operation: OperationName;
  input: unknown;
  argsFingerprint: string;
  storeId: string;
  integrationVersionId: string;
  /** Authenticated owner/worker, constructed by server entrypoints. Never model arguments. */
  principal: OrderContext;
}
export interface GuardedIntent {
  intent: Intent;
  steps: IntentStep[];
  context: Readonly<Record<string, unknown>>;
}
/** Shared orders owner, used identically by browser, agent, MCP and workers.
 * prepare MUST authorize owner/store/version/reservation, persist/retrieve immutable
 * key+args under the logical-order lock, and reject payment barriers before HTTP.
 * context IDs come from that intent; worker events come from immutable outbox data.
 * complete MUST atomically recheck intent revision/fence and apply its own original
 * snapshot/reservation + saved result + completed status. It must not use current
 * version in place of the intent's version. No network inside either transaction.
 * A missing port always fails closed; executor exposes no browser/MCP HTTP route.
 */
export interface OrdersPolicy {
  prepare(request: PolicyRequest): Promise<GuardedIntent>;
  authorizeRead(request: PolicyRequest): Promise<Readonly<Record<string, unknown>>>;
  complete(request: PolicyRequest, guard: GuardedIntent, token: IntentToken, result: unknown): Promise<void>;
}
