import type { Pool } from 'pg';
import type { components } from '../../generated/browser-api.js';
import { DomainError } from '../../domain/errors.js';
import type { Lease, OwnerContext } from '../../platform/persistence/ports.js';
import { requireOwnerContext, withLogicalOrder } from '../../platform/persistence/transaction.js';

/** SQL-only composition with the payment owner's retained jobs. Claiming a
 * cancellation read never creates a job/attempt or steals an active send/read.
 */
export class ReconciliationRepository {
  constructor(readonly pool: Pool, readonly provider: string) {}

  async externalOrder(ctx: OwnerContext, externalId: string): Promise<string> {
    requireOwnerContext(ctx);
    const rows = (await this.pool.query(`SELECT DISTINCT o.id FROM logical_orders o
      JOIN order_versions v ON (v.store_id,v.logical_order_id)=(o.store_id,o.id)
      WHERE o.store_id=$1 AND o.principal_id=$2 AND v.external_order_id=$3 LIMIT 2`,
    [ctx.storeId, ctx.principalId, externalId])).rows;
    if (!rows.length) throw new DomainError('not_found');
    if (rows.length !== 1) throw new DomainError('state_conflict');
    return rows[0].id;
  }

  async claimForCancel(ctx: OwnerContext, orderId: string, leaseMs: number): Promise<Lease | undefined> {
    return withLogicalOrder(this.pool, ctx, orderId, async client => {
      const attempt = (await client.query(`SELECT id FROM payment_attempts WHERE logical_order_id=$1
        AND provider=$2 AND status IN ('created','pending','unknown') FOR UPDATE`, [orderId, this.provider])).rows[0];
      if (!attempt) return;
      const job = (await client.query(`UPDATE reconciliation_jobs SET status='processing',attempts=attempts+1,
        lease_token=lease_token+1,lease_until=clock_timestamp()+($3::bigint*interval '1 millisecond')
        WHERE logical_order_id=$1 AND payment_attempt_id=$2 AND kind='payment'
        AND (status IN ('pending','needs_retry') AND next_at<=clock_timestamp()
          OR status='processing' AND lease_until<=clock_timestamp()) RETURNING *`,
      [orderId, attempt.id, leaseMs])).rows[0];
      if (!job) return;
      return { id: job.id, logicalOrderId: orderId, leaseToken: job.lease_token,
        leaseUntil: job.lease_until, payload: { attemptId: attempt.id, attempts: job.attempts } };
    });
  }

  /** A time limit, empty read or store status is never unpaid proof. The store
   * policy must recheck this barrier again when reserving/applying its intent.
   */
  async assertUnpaid(ctx: OwnerContext, orderId: string): Promise<void> {
    await withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      if (order.paid_version_id || (await client.query(`SELECT 1 FROM payment_attempts WHERE logical_order_id=$1
        AND (status NOT IN ('canceled','failed_to_create') OR evidence_ref IS NULL)`, [orderId])).rowCount) {
        throw new DomainError('state_conflict');
      }
    });
  }

  /** Caller must have an authenticated operator identity. Store scope comes from
   * that identity, never query parameters; amounts/reasons concern paid A.
   */
  async review(storeId: string): Promise<components['schemas']['ReviewList']> {
    const rows = (await this.pool.query(`SELECT o.id,o.paid_version_id,p.expected_minor,p.currency,e.reason
      FROM logical_orders o JOIN payment_attempts p ON (p.logical_order_id,p.order_version_id)=(o.id,o.paid_version_id)
      JOIN outbox e ON e.payment_attempt_id=p.id AND e.logical_order_id=o.id AND e.order_version_id=o.paid_version_id
      WHERE o.store_id=$1 AND o.status='requires_review' AND p.status='succeeded'
      AND e.type='payment.succeeded' AND e.status='delivered' AND e.fulfillment_outcome='cannot_fulfill'
      AND e.reason IS NOT NULL ORDER BY o.id`, [storeId])).rows;
    return { cases: rows.map(row => ({ order_id: row.id, logical_order_id: row.id,
      version_id: row.paid_version_id, paid_version_id: row.paid_version_id, status: 'requires_review',
      amount: { minor: row.expected_minor, currency: row.currency }, reason: row.reason })) };
  }
}
