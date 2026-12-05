import { createPaymentProvider, type PaymentAttempt, type PaymentSnapshot } from '../payment-provider/index.js';

/** Internal port, not an asserted mapping of the external MCP. Only trusted
 * server construction can supply this port; no request/env selects an adapter.
 * Implementations must not retry create implicitly. Recovery is read-only.
 */
export interface CheckoutProvider {
  readonly name: string;
  readonly profile: 'unverified-mcp' | 'offline-test';
  readonly available: boolean;
  readonly currencies: readonly string[];
  readonly paymentHosts: readonly string[];
  readonly minimumReserveMs: number;
  create(attempt: PaymentAttempt, signal: AbortSignal): Promise<CreateResult>;
  read(attempt: PaymentAttempt, signal: AbortSignal): Promise<PaymentSnapshot | null>;
  /** Authenticate the ORIGINAL bounded bytes. A cookie/body claim is no proof.
   * A wakeup is deliberately not a financial snapshot.
   */
  notification(bytes: Uint8Array, headers: Record<string, string | undefined>): Promise<
    { kind: 'rejected' } | { kind: 'verified'; snapshot: PaymentSnapshot }>;
}
export type CreateResult = { kind: 'snapshot'; snapshot: PaymentSnapshot }
  | { kind: 'unknown' }
  | { kind: 'not_created'; proof: {
    /** A terminal, authenticated rejection of THIS create, never timeout/absence. */
    method: 'authenticated_create_rejection'; evidenceRef: string;
    correlation: string; requestFingerprint: string;
  } };

/** No setting can enable real creation before reviewed T03 mapping exists. The
 * existing provider remains the authority for the missing live evidence.
 */
export function unavailableMcp(publicOrigin: string): CheckoutProvider {
  const provider = createPaymentProvider({ publicOrigin });
  return Object.freeze({
    name: 'yookassa-mcp', profile: 'unverified-mcp' as const,
    available: provider.capabilities().checkout, currencies: ['RUB'],
    paymentHosts: [] as string[], minimumReserveMs: 0,
    async create(): Promise<CreateResult> { return { kind: 'unknown' }; },
    async read() { return null; },
    async notification(bytes: Uint8Array, headers: Record<string, string | undefined>) {
      await provider.verifyNotification({ rawBody: bytes, headers });
      return { kind: 'rejected' as const };
    },
  });
}
