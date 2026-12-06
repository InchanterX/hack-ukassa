import type { MoneyJSON } from '../../domain/money.js';
import { Money } from '../../domain/money.js';
import { PaymentContractError } from '../payment-provider/index.js';

/** Internal authenticated seam, NOT a claimed external MCP tools mapping.
 * Start without a cursor means a fresh enumeration, including existing pending
 * refunds. A completed page resets the cursor so later status changes and missed
 * notifications are found. Implementations must bound I/O and honor cancellation.
 */
export interface RefundPayment {
  attemptId: string; logicalOrderId: string; orderVersionId: string;
  providerPaymentId: string; correlation: string; amount: MoneyJSON;
}
export interface RefundSnapshot {
  providerRefundId: string; providerPaymentId: string; correlation: string;
  amount: MoneyJSON; status: 'pending' | 'succeeded' | 'canceled'; occurredAt?: string;
  verification: { method: 'authenticated_read' | 'authenticated_callback'; evidenceRef: string };
}
export interface RefundPage {
  verified: boolean; snapshots: readonly RefundSnapshot[]; complete: boolean; nextCursor?: string;
}
export interface RefundProvider {
  readonly name: string;
  readonly profile: 'unverified-mcp' | 'offline-test';
  readonly available: boolean;
  readonly currencies: readonly string[];
  refunds(payment: RefundPayment, cursor: string | undefined, signal: AbortSignal): Promise<RefundPage>;
  notification(bytes: Uint8Array, headers: Record<string, string | undefined>, signal: AbortSignal): Promise<
    { kind: 'rejected' } | { kind: 'verified'; snapshot: RefundSnapshot } | { kind: 'wakeup'; correlation: string }>;
}
export const invalidRefund = (): never => { throw new PaymentContractError('invalid_payment_data'); };
function id(value: unknown): void {
  // IDs are opaque: validate bounds, never trim, normalize or coerce.
  if (typeof value !== 'string' || value.length < 1 || value.length > 200 || /[\u0000-\u001f]/.test(value)) invalidRefund();
}
export function validateRefund(snapshot: RefundSnapshot, payment: RefundPayment, currencies: readonly string[], source: 'read' | 'callback'): RefundSnapshot {
  if (!snapshot || typeof snapshot !== 'object') invalidRefund();
  id(snapshot.providerRefundId); id(snapshot.providerPaymentId); id(snapshot.correlation);
  if (snapshot.providerPaymentId !== payment.providerPaymentId || snapshot.correlation !== payment.correlation) invalidRefund();
  if (!snapshot.amount || Object.keys(snapshot.amount).sort().join(',') !== 'currency,minor') invalidRefund();
  const amount = Money.fromJSON(snapshot.amount);
  if (amount.minor === 0n || amount.currency !== payment.amount.currency || !currencies.includes(amount.currency)
    || amount.minor > BigInt(payment.amount.minor) || !['pending', 'succeeded', 'canceled'].includes(snapshot.status)) invalidRefund();
  if (!snapshot.verification || snapshot.verification.method !== (source === 'read' ? 'authenticated_read' : 'authenticated_callback')
    || typeof snapshot.verification.evidenceRef !== 'string' || !/^sha256:[a-f0-9]{64}#[A-Za-z0-9_.:-]+$/.test(snapshot.verification.evidenceRef)) invalidRefund();
  if (snapshot.occurredAt !== undefined && (typeof snapshot.occurredAt !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(snapshot.occurredAt)
    || !Number.isFinite(Date.parse(snapshot.occurredAt))
    || new Date(snapshot.occurredAt).toISOString().slice(0, 19) !== snapshot.occurredAt.slice(0, 19))) invalidRefund();
  return structuredClone(snapshot);
}
export function validatePage(page: RefundPage, cursor?: string): void {
  if (!page || page.verified !== true || typeof page.complete !== 'boolean' || !Array.isArray(page.snapshots)
    || page.snapshots.length > 100) invalidRefund();
  if (page.complete) { if (page.nextCursor !== undefined) invalidRefund(); }
  else if (typeof page.nextCursor !== 'string' || page.nextCursor.length < 1 || page.nextCursor.length > 2048 || page.nextCursor === cursor) invalidRefund();
}
/** T25 owns reviewed production mapping. Environment/body claims cannot enable it. */
export function unavailableRefundProvider(): RefundProvider {
  return Object.freeze({ name: 'yookassa-mcp', profile: 'unverified-mcp' as const, available: false, currencies: ['RUB'],
    async refunds() { return { verified: false, snapshots: [], complete: false }; },
    async notification() { return { kind: 'rejected' as const }; },
  });
}
