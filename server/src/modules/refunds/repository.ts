import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { components } from '../../generated/browser-api.js';
import { DomainError } from '../../domain/errors.js';
import type { OwnerContext, ServiceContext } from '../../platform/persistence/ports.js';
import { requireOwnerContext, requireServiceContext, transaction, withLogicalOrder } from '../../platform/persistence/transaction.js';
import { enqueueEvent } from '../outbox/repository.js';
import { validateRefund, type RefundPayment, type RefundProvider, type RefundSnapshot } from './provider.js';

type Refund = components['schemas']['Refund'];
export interface ScanLease {
  attemptId: string; orderId: string; token: string; cursor: string | null; attempts: number;
}
const conflict = (): never => { throw new DomainError('state_conflict'); };
/** SQL owner of discovery scheduling. Shared PostgreSQL triggers enforce the cap,
 * terminal states, immutable sources, retention and success/event atomicity.
 */
export class RefundsRepository {
  constructor(readonly pool: Pool, readonly provider: RefundProvider) {}
  async install(): Promise<void> {
    await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(1743394241)');
      await client.query(`CREATE TABLE IF NOT EXISTS refunds_scans (
        attempt_id text PRIMARY KEY REFERENCES payment_attempts(id), cursor text,
        next_at timestamptz NOT NULL DEFAULT clock_timestamp(), attempts integer NOT NULL DEFAULT 0,
        lease_token bigint NOT NULL DEFAULT 0, lease_until timestamptz, last_error text);`);
    });
  }
  private async payment(client: Pool | PoolClient, ctx: ServiceContext, attemptId: string, lock = false): Promise<RefundPayment> {
    requireServiceContext(ctx);
    const row = (await client.query(`SELECT p.* FROM payment_attempts p JOIN logical_orders o ON o.id=p.logical_order_id
      WHERE p.id=$1 AND p.store_id=$2 AND p.provider=$3 AND p.status='succeeded'
      AND o.store_id=p.store_id AND o.paid_version_id=p.order_version_id ${lock ? 'FOR UPDATE OF p' : ''}`,
    [attemptId, ctx.storeId, this.provider.name])).rows[0];
    if (!row?.provider_payment_id) throw new DomainError('not_found');
    return { attemptId: row.id, logicalOrderId: row.logical_order_id, orderVersionId: row.order_version_id,
      providerPaymentId: row.provider_payment_id, correlation: row.correlation,
      amount: { minor: row.expected_minor, currency: row.currency } };
  }
  readPayment(ctx: ServiceContext, attemptId: string): Promise<RefundPayment> { return this.payment(this.pool, ctx, attemptId); }
  async byCorrelation(ctx: ServiceContext, correlation: string): Promise<RefundPayment> {
    requireServiceContext(ctx);
    const row = (await this.pool.query(`SELECT id FROM payment_attempts WHERE store_id=$1 AND provider=$2 AND correlation=$3 AND status='succeeded'`,
      [ctx.storeId, this.provider.name, correlation])).rows[0];
    if (!row) throw new DomainError('not_found');
    return this.readPayment(ctx, row.id);
  }
  async get(ctx: OwnerContext, refundId: string): Promise<Refund> {
    requireOwnerContext(ctx);
    const r = (await this.pool.query(`SELECT r.*,p.provider_payment_id FROM refunds r
      JOIN logical_orders o ON (o.id,o.store_id)=(r.logical_order_id,r.store_id)
      JOIN payment_attempts p ON (p.id,p.logical_order_id)=(r.payment_attempt_id,r.logical_order_id)
      WHERE r.id=$1 AND o.store_id=$2 AND o.principal_id=$3`, [refundId, ctx.storeId, ctx.principalId])).rows[0];
    if (!r) throw new DomainError('not_found');
    return { id: r.id, provider_refund_id: r.provider_refund_id, payment_id: r.provider_payment_id,
      order_id: r.logical_order_id, amount: { minor: r.amount_minor, currency: r.currency }, status: r.status,
      ...(r.provider_occurred_at ? { occurred_at: r.provider_occurred_at.toISOString() } : {}) };
  }
  private async checkLease(client: PoolClient, lease: ScanLease): Promise<void> {
    if (!(await client.query(`SELECT 1 FROM refunds_scans WHERE attempt_id=$1 AND lease_token=$2
      AND lease_until>clock_timestamp() FOR UPDATE`, [lease.attemptId, lease.token])).rowCount) conflict();
  }
  async apply(ctx: ServiceContext, payment: RefundPayment, snapshot: RefundSnapshot, source: 'read' | 'callback', lease?: ScanLease): Promise<void> {
    await withLogicalOrder(this.pool, ctx, payment.logicalOrderId, async client => {
      // Repeat correlation/Money/identity checks against authoritative state after I/O.
      const current = await this.payment(client, ctx, payment.attemptId, true);
      if (current.logicalOrderId !== payment.logicalOrderId) conflict();
      const verified = validateRefund(snapshot, current, this.provider.currencies, source);
      if (lease) {
        if (lease.attemptId !== current.attemptId || lease.orderId !== current.logicalOrderId) conflict();
        await this.checkLease(client, lease);
      }
      const previous = (await client.query(`SELECT * FROM refunds WHERE store_id=$1 AND provider=$2 AND provider_refund_id=$3 FOR UPDATE`,
        [ctx.storeId, this.provider.name, verified.providerRefundId])).rows[0];
      if (previous && (previous.payment_attempt_id !== current.attemptId || previous.logical_order_id !== current.logicalOrderId
        || previous.amount_minor !== verified.amount.minor || previous.currency !== verified.amount.currency)) throw new DomainError('idempotency_conflict');
      // Old authenticated pages/callbacks cannot regress an observed terminal result.
      if (previous?.status === 'succeeded' || previous?.status === 'canceled') {
        if (verified.status !== 'pending' && verified.status !== previous.status) conflict();
        return;
      }
      const id = previous?.id ?? randomUUID();
      const occurredAt = verified.occurredAt ? new Date(verified.occurredAt) : previous?.provider_occurred_at ?? null;
      if (previous) {
        await client.query('UPDATE refunds SET status=$2,evidence_ref=$3,provider_occurred_at=$4 WHERE id=$1',
          [id, verified.status, verified.verification.evidenceRef, occurredAt]);
      } else {
        await client.query(`INSERT INTO refunds(id,logical_order_id,payment_attempt_id,store_id,provider,provider_refund_id,
          amount_minor,currency,status,evidence_ref,provider_occurred_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, current.logicalOrderId, current.attemptId, ctx.storeId, this.provider.name, verified.providerRefundId,
          verified.amount.minor, verified.amount.currency, verified.status, verified.verification.evidenceRef, occurredAt]);
      }
      if (verified.status === 'succeeded') await enqueueEvent(client, ctx, {
        eventId: randomUUID(), logicalOrderId: current.logicalOrderId, paymentAttemptId: current.attemptId, refundId: id,
      });
    });
  }
  async wakeup(ctx: ServiceContext, payment: RefundPayment): Promise<void> {
    requireServiceContext(ctx);
    await this.pool.query(`INSERT INTO refunds_scans(attempt_id) SELECT id FROM payment_attempts
      WHERE id=$1 AND store_id=$2 AND provider=$3 AND status='succeeded'
      ON CONFLICT(attempt_id) DO UPDATE SET next_at=clock_timestamp()`, [payment.attemptId, ctx.storeId, this.provider.name]);
  }
  async claim(ctx: ServiceContext, limit: number, leaseMs: number): Promise<ScanLease[]> {
    requireServiceContext(ctx);
    return transaction(this.pool, async client => {
      // Includes all retained captures, independent of cookie/session/job expiry.
      await client.query(`INSERT INTO refunds_scans(attempt_id) SELECT id FROM payment_attempts
        WHERE store_id=$1 AND provider=$2 AND status='succeeded' ON CONFLICT DO NOTHING`, [ctx.storeId, this.provider.name]);
      const rows = (await client.query(`WITH due AS (
        SELECT s.attempt_id,p.logical_order_id FROM refunds_scans s JOIN payment_attempts p ON p.id=s.attempt_id
        WHERE p.store_id=$1 AND p.provider=$2 AND p.status='succeeded' AND s.next_at<=clock_timestamp()
          AND (s.lease_until IS NULL OR s.lease_until<=clock_timestamp()) ORDER BY s.next_at,s.attempt_id
        FOR UPDATE OF s SKIP LOCKED LIMIT $3)
        UPDATE refunds_scans s SET lease_token=s.lease_token+1,lease_until=clock_timestamp()+($4::bigint*interval '1 millisecond'),attempts=s.attempts+1
        FROM due WHERE s.attempt_id=due.attempt_id RETURNING s.*,due.logical_order_id`,
      [ctx.storeId, this.provider.name, limit, leaseMs])).rows;
      return rows.map(r => ({ attemptId: r.attempt_id, orderId: r.logical_order_id, token: r.lease_token, cursor: r.cursor, attempts: r.attempts }));
    });
  }
  async finish(ctx: ServiceContext, lease: ScanLease, result: { cursor: string | null; delayMs: number; failed: boolean }): Promise<void> {
    requireServiceContext(ctx);
    // One fenced UPDATE avoids order/scan lock inversion with settlement.
    const updated = await this.pool.query(`UPDATE refunds_scans s SET cursor=$3,next_at=clock_timestamp()+($4::bigint*interval '1 millisecond'),
      lease_until=NULL,last_error=$5,attempts=CASE WHEN $5::text IS NULL THEN 0 ELSE s.attempts END
      FROM payment_attempts p WHERE s.attempt_id=$1 AND s.lease_token=$2 AND s.lease_until>clock_timestamp()
      AND p.id=s.attempt_id AND p.store_id=$6 AND p.provider=$7`,
    [lease.attemptId, lease.token, result.cursor, result.delayMs, result.failed ? 'refund_scan_unresolved' : null, ctx.storeId, this.provider.name]);
    if (!updated.rowCount) conflict();
  }
}
