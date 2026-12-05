import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { components } from '../../generated/browser-api.js';
import { DomainError } from '../../domain/errors.js';
import { fingerprint } from '../../domain/fingerprint.js';
import { Money } from '../../domain/money.js';
import type { Attempt, Lease, LogicalOrder, OrderContext, ServiceContext } from '../../platform/persistence/ports.js';
import { requireServiceContext, transaction, withLogicalOrder } from '../../platform/persistence/transaction.js';
import type { Identity } from '../../platform/security/primitives.js';
import { OrdersRepository, ownerContext, type SavedOrder } from '../orders/repository.js';
import { requestPolicy, verifySnapshot } from '../orders/policy.js';
import { enqueueEvent } from '../outbox/repository.js';
import { fingerprintAttempt, PaymentContractError, validateAttempt, validatePaymentSnapshot, type PaymentAttempt, type PaymentSnapshot } from '../payment-provider/index.js';
import type { CheckoutProvider, CreateResult } from './provider.js';

export type PaymentRequest = components['schemas']['PaymentRequest'];
export interface RecordAttempt extends Attempt {
  payment_url: string | null; return_url: string; begin_revision: string;
  dispatched: boolean; dispatch_fence: string; expires_at: Date | null;
}
export type ResultSource = { kind: 'create'; fence: string } | { kind: 'read'; lease: Lease } | { kind: 'notification' };
type BeginResult = { row: RecordAttempt; inserted: false } | { row: RecordAttempt; inserted: true; claim: Lease };
const dispatchLeaseMs = 30000;
const conflict = (): never => { throw new DomainError('state_conflict'); };
const terminal = (state: string) => ['succeeded', 'canceled', 'failed_to_create'].includes(state);
const evidence = (ref: string) => /^sha256:[a-f0-9]{64}#[A-Za-z0-9_.:-]+$/.test(ref);

/** SQL-only financial state owner. Every writer locks logical order, then
 * attempt, then request/job. External I/O never runs in these callbacks.
 */
export class PaymentsRepository {
  readonly pool;
  constructor(readonly orders: OrdersRepository, readonly publicOrigin: string, readonly provider: CheckoutProvider) {
    this.pool = orders.pool;
  }
  async install(): Promise<void> {
    await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(1743394241)');
      await client.query(`CREATE TABLE IF NOT EXISTS payments_requests (
        attempt_id text PRIMARY KEY REFERENCES payment_attempts(id), return_url text NOT NULL,
        begin_revision bigint NOT NULL, dispatched boolean NOT NULL DEFAULT false,
        dispatch_fence bigint NOT NULL DEFAULT 0, expires_at timestamptz);
        CREATE OR REPLACE FUNCTION payments_guard_request() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF TG_OP='DELETE' THEN RAISE EXCEPTION 'financial_retention' USING ERRCODE='23514'; END IF;
          IF NEW.attempt_id<>OLD.attempt_id OR NEW.return_url<>OLD.return_url OR NEW.begin_revision<>OLD.begin_revision
            OR OLD.dispatched AND NEW IS DISTINCT FROM OLD AND
              (NEW.dispatched IS DISTINCT FROM OLD.dispatched OR NEW.dispatch_fence<>OLD.dispatch_fence)
            OR NEW.dispatch_fence<OLD.dispatch_fence THEN RAISE EXCEPTION 'payment_request_conflict' USING ERRCODE='23514'; END IF;
          RETURN NEW;
        END $$;
        DROP TRIGGER IF EXISTS payments_request_history ON payments_requests;
        CREATE TRIGGER payments_request_history BEFORE UPDATE OR DELETE ON payments_requests
          FOR EACH ROW EXECUTE FUNCTION payments_guard_request();
        CREATE TABLE IF NOT EXISTS payments_incidents (
          id text PRIMARY KEY, attempt_id text NOT NULL REFERENCES payment_attempts(id),
          code text NOT NULL CHECK(code='provider_result_mismatch'), created_at timestamptz NOT NULL DEFAULT clock_timestamp());`);
    });
  }
  private async row(client: PoolClient, orderId: string, attemptId: string, lock = false): Promise<RecordAttempt> {
    const row = (await client.query<RecordAttempt>(`SELECT a.*,m.return_url,m.begin_revision,m.dispatched,m.dispatch_fence,m.expires_at
      FROM payment_attempts a JOIN payments_requests m ON m.attempt_id=a.id
      WHERE a.logical_order_id=$1 AND a.id=$2 ${lock ? 'FOR UPDATE OF a,m' : ''}`, [orderId, attemptId])).rows[0];
    if (!row || row.provider !== this.provider.name) throw new DomainError('not_found');
    return row;
  }
  request(row: RecordAttempt): PaymentAttempt {
    const request: PaymentAttempt = {
      attemptId: row.id, logicalOrderId: row.logical_order_id, orderVersionId: row.order_version_id,
      idempotencyKey: row.operation_key, correlation: row.correlation,
      money: { minor: row.expected_minor, currency: row.currency }, returnUrl: row.return_url,
      requestFingerprint: row.args_fingerprint,
      ...(row.provider_payment_id ? { providerPaymentId: row.provider_payment_id } : {}),
    };
    validateAttempt(request, this.publicOrigin, this.provider.currencies);
    return request;
  }
  view(row: RecordAttempt): components['schemas']['Attempt'] {
    return { id: row.id, order_id: row.logical_order_id, logical_order_id: row.logical_order_id,
      version_id: row.order_version_id, order_version_id: row.order_version_id, status: row.status,
      amount: { minor: row.expected_minor, currency: row.currency },
      ...(row.payment_url ? { payment_url: row.payment_url } : {}),
      ...(row.expires_at ? { expires_at: row.expires_at.toISOString() } : {}) };
  }
  private async replayLocked(client: PoolClient, order: LogicalOrder, input: PaymentRequest): Promise<RecordAttempt | undefined> {
    const keyed = (await client.query<Attempt>(`SELECT * FROM payment_attempts WHERE store_id=$1 AND provider=$2 AND operation_key=$3`,
      [order.store_id, this.provider.name, input.operation_key])).rows[0];
    if (keyed && (keyed.logical_order_id !== order.id || keyed.order_version_id !== input.version_id)) throw new DomainError('idempotency_conflict');
    const barrier = (await client.query<Attempt>(`SELECT * FROM payment_attempts WHERE logical_order_id=$1
      AND status IN ('created','pending','unknown','succeeded')`, [order.id])).rows[0];
    if (barrier && (barrier.order_version_id !== input.version_id || barrier.provider !== this.provider.name)) conflict();
    const previous = barrier ?? keyed;
    return previous ? this.row(client, order.id, previous.id) : undefined;
  }
  async replay(owner: Identity, orderId: string, input: PaymentRequest): Promise<RecordAttempt | undefined> {
    return withLogicalOrder(this.pool, ownerContext(owner), orderId, async (client, order) => {
      await this.orders.sessions.liveGuest(client, owner);
      return this.replayLocked(client, order, input);
    });
  }
  private async guard(client: PoolClient, owner: Identity, order: LogicalOrder, saved: SavedOrder): Promise<void> {
    await this.orders.sessions.liveGuest(client, owner, true);
    if (order.revision !== saved.order.revision || order.current_version_id !== saved.snapshot.version_id
      || order.status !== saved.order.status || order.paid_version_id !== saved.order.paid_version_id || order.status === 'canceled') throw new DomainError('stale_version');
    if (await this.orders.pendingLocked(client, order)) conflict();
    await this.orders.noMutation(client, order.id);
    const latest = await this.orders.readLocked(client, order);
    if (!latest.proof || latest.proof.checkout_block || latest.decision !== 'confirm') throw new DomainError('confirmation_required');
    if (latest.fingerprint !== saved.fingerprint || fingerprint(latest.snapshot) !== fingerprint(saved.snapshot)
      || !Money.fromJSON(latest.snapshot.total).equals(Money.fromJSON(saved.snapshot.total))) throw new DomainError('stale_version');
    if (!(await client.query(`SELECT 1 FROM consents WHERE logical_order_id=$1 AND order_version_id=$2
      AND store_id=$3 AND principal_id=$4 AND fingerprint=$5`, [order.id, latest.snapshot.version_id, owner.storeId, owner.principalId, latest.fingerprint])).rowCount) throw new DomainError('confirmation_required');
    if (latest.proof.cart_id && !(await client.query(`SELECT 1 FROM carts WHERE id=$1 AND revision=$2 AND store_id=$3 AND principal_id=$4`,
      [latest.proof.cart_id, latest.proof.cart_revision, owner.storeId, owner.principalId])).rowCount) throw new DomainError('stale_version');
    // Keep an activation change from invalidating this final SQL decision
    // before commit. No integration/order lock is held during provider I/O.
    await client.query(`SELECT id FROM integration_versions WHERE id=$1 AND store_id=$2 FOR SHARE`, [latest.snapshot.integration_version_id, owner.storeId]);
    await this.orders.active(client, owner, latest.snapshot.integration_version_id);
    verifySnapshot(requestPolicy(latest.proof.policy), latest.snapshot, latest.proof.products, Date.now() + this.provider.minimumReserveMs);
    if (!(await client.query(`SELECT 1 FROM reservations WHERE logical_order_id=$1 AND order_version_id=$2 AND reservation_id=$3
      AND status='active' AND expires_at>clock_timestamp()+($4::bigint*interval '1 millisecond') FOR UPDATE`,
      [order.id, latest.snapshot.version_id, latest.snapshot.reservation.reservation_id, this.provider.minimumReserveMs])).rowCount) throw new DomainError('reservation_invalid');
  }
  async begin(owner: Identity, saved: SavedOrder, input: PaymentRequest): Promise<BeginResult> {
    return withLogicalOrder(this.pool, ownerContext(owner), saved.order.id, async (client, order) => {
      await this.orders.sessions.liveGuest(client, owner);
      const previous = await this.replayLocked(client, order, input);
      if (previous) return { row: previous, inserted: false };
      if (input.version_id !== saved.snapshot.version_id) throw new DomainError('stale_version');
      await this.guard(client, owner, order, saved);
      await this.orders.noBarrier(client, order.id);
      const id = randomUUID(), correlation = randomUUID();
      const request = { attemptId: id, logicalOrderId: order.id, orderVersionId: input.version_id,
        idempotencyKey: input.operation_key, correlation, money: saved.snapshot.total,
        returnUrl: `${this.publicOrigin}/?payment_attempt=${id}` };
      const argsFingerprint = fingerprintAttempt(request);
      validateAttempt({ ...request, requestFingerprint: argsFingerprint }, this.publicOrigin, this.provider.currencies);
      await client.query(`INSERT INTO payment_attempts(id,logical_order_id,order_version_id,store_id,principal_id,provider,
        operation_key,correlation,args_fingerprint,expected_minor,currency) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, order.id, input.version_id, owner.storeId, owner.principalId, this.provider.name, input.operation_key, correlation, argsFingerprint, request.money.minor, request.money.currency]);
      await client.query(`INSERT INTO payments_requests(attempt_id,return_url,begin_revision) VALUES ($1,$2,$3)`, [id, request.returnUrl, order.revision]);
      // The inserting request owns the initial send until lease expiry. A
      // recovery replica must not turn created into unknown before dispatch.
      const job = (await client.query(`INSERT INTO reconciliation_jobs(id,logical_order_id,payment_attempt_id,kind,status,lease_token,lease_until)
        VALUES ($1,$2,$3,'payment','processing',1,clock_timestamp()+($4::bigint*interval '1 millisecond')) RETURNING *`,
      [randomUUID(), order.id, id, dispatchLeaseMs])).rows[0];
      return { row: await this.row(client, order.id, id), inserted: true,
        claim: { id: job.id, logicalOrderId: order.id, leaseToken: job.lease_token,
          leaseUntil: job.lease_until, payload: { attemptId: id } } };
    });
  }
  /** Commit uncertainty before sending. A crash on either side is recoverable,
   * and no replica can acquire another create authorization for this attempt.
   */
  async dispatch(owner: Identity, saved: SavedOrder, id: string, claim: Lease): Promise<RecordAttempt> {
    return withLogicalOrder(this.pool, ownerContext(owner), saved.order.id, async (client, order) => {
      const row = await this.row(client, order.id, id, true);
      if (row.dispatched || row.status !== 'created') conflict();
      await this.lease(client, claim, id);
      await this.guard(client, owner, order, saved);
      await client.query(`UPDATE payments_requests SET dispatched=true,dispatch_fence=$2 WHERE attempt_id=$1`, [id, claim.leaseToken]);
      await client.query(`UPDATE payment_attempts SET status='unknown' WHERE id=$1`, [id]);
      // Check expiry again after guards. Releasing this claim and authorizing
      // the one send are atomic; recovery after commit is read-only and cannot
      // revoke that send or authorize another one.
      if (!await this.releaseDispatch(client, claim, id)) conflict();
      return this.row(client, order.id, id);
    });
  }
  private async releaseDispatch(client: PoolClient, claim: Lease, id: string): Promise<boolean> {
    return (await client.query(`UPDATE reconciliation_jobs SET status='pending',lease_until=NULL,next_at=clock_timestamp()
      WHERE id=$1 AND logical_order_id=$2 AND payment_attempt_id=$3 AND kind='payment'
      AND status='processing' AND lease_token=$4 AND lease_until>clock_timestamp()`,
    [claim.id, claim.logicalOrderId, id, claim.leaseToken])).rowCount === 1;
  }
  async interrupted(ctx: ServiceContext, orderId: string, id: string, claim: Lease): Promise<RecordAttempt> {
    return withLogicalOrder(this.pool, ctx, orderId, async client => {
      const row = await this.row(client, orderId, id, true);
      // A stale request may observe its successor, but cannot change its state
      // or reschedule/release the successor's job.
      if (!await this.releaseDispatch(client, claim, id)) return row;
      if (row.status === 'created') await client.query(`UPDATE payment_attempts SET status='unknown' WHERE id=$1`, [id]);
      return this.row(client, orderId, id);
    });
  }
  async read(ctx: OrderContext, orderId: string, id: string): Promise<RecordAttempt> {
    return withLogicalOrder(this.pool, ctx, orderId, client => this.row(client, orderId, id));
  }
  async owned(owner: Identity, id: string): Promise<RecordAttempt> {
    await this.orders.sessions.liveGuest(this.pool, owner);
    const orderId = (await this.pool.query(`SELECT logical_order_id FROM payment_attempts WHERE id=$1 AND store_id=$2 AND principal_id=$3`, [id, owner.storeId, owner.principalId])).rows[0]?.logical_order_id;
    if (!orderId) throw new DomainError('not_found');
    return this.read(ownerContext(owner), orderId, id);
  }
  async locate(ctx: ServiceContext, correlation: string): Promise<RecordAttempt> {
    const row = (await this.pool.query(`SELECT id,logical_order_id FROM payment_attempts WHERE store_id=$1 AND provider=$2 AND correlation=$3`, [ctx.storeId, this.provider.name, correlation])).rows[0];
    if (!row) throw new DomainError('not_found');
    return this.read(ctx, row.logical_order_id, row.id);
  }
  private async lease(client: PoolClient, lease: Lease, attemptId: string): Promise<void> {
    if (!(await client.query(`SELECT 1 FROM reconciliation_jobs WHERE id=$1 AND logical_order_id=$2 AND payment_attempt_id=$3
      AND kind='payment' AND status='processing' AND lease_token=$4 AND lease_until>clock_timestamp() FOR UPDATE`,
      [lease.id, lease.logicalOrderId, attemptId, lease.leaseToken])).rowCount) conflict();
  }
  async apply(ctx: ServiceContext, id: string, orderId: string, result: CreateResult, source: ResultSource): Promise<void> {
    await withLogicalOrder(this.pool, ctx, orderId, async (client, order) => {
      const row = await this.row(client, order.id, id, true);
      if (source.kind === 'create' && (!row.dispatched || row.dispatch_fence !== source.fence)) conflict();
      if (source.kind === 'read') await this.lease(client, source.lease, id);
      if (result.kind === 'unknown') {
        if (!terminal(row.status)) await client.query(`UPDATE payment_attempts SET status='unknown' WHERE id=$1`, [id]);
        return;
      }
      if (result.kind === 'not_created') {
        const proof = result.proof;
        if (source.kind !== 'create' || proof.method !== 'authenticated_create_rejection' || !evidence(proof.evidenceRef)
          || proof.correlation !== row.correlation || proof.requestFingerprint !== row.args_fingerprint || row.provider_payment_id) throw new PaymentContractError('invalid_payment_data');
        if (!terminal(row.status)) await client.query(`UPDATE payment_attempts SET status='failed_to_create',evidence_ref=$2 WHERE id=$1`, [id, proof.evidenceRef]);
        return;
      }
      const snapshot: PaymentSnapshot = validatePaymentSnapshot(result.snapshot, this.request(row), this.provider);
      if (source.kind === 'read' && snapshot.verification.method !== 'authenticated_read'
        || source.kind === 'notification' && snapshot.verification.method !== 'authenticated_callback') throw new PaymentContractError('invalid_payment_data');
      // Older pending/cancel replies cannot erase financial success. Validate
      // identity first, so a mismatched "duplicate" is still an incident.
      if (row.status === 'succeeded' || terminal(row.status) && snapshot.status !== 'succeeded') return;
      await client.query(`UPDATE payment_attempts SET status=$2,provider_payment_id=$3,
        payment_url=COALESCE($4,payment_url),evidence_ref=$5 WHERE id=$1`,
      [id, snapshot.status, snapshot.providerPaymentId, snapshot.paymentUrl ?? null, snapshot.verification.evidenceRef]);
      if (snapshot.expiresAt) await client.query(`UPDATE payments_requests SET expires_at=$2 WHERE attempt_id=$1`, [id, snapshot.expiresAt]);
      if (snapshot.status === 'succeeded') {
        await client.query(`UPDATE logical_orders SET paid_version_id=$2,status='paid_pending_business' WHERE id=$1`, [order.id, row.order_version_id]);
        await enqueueEvent(client, ctx, { eventId: randomUUID(), logicalOrderId: order.id, paymentAttemptId: id });
      }
      if (source.kind === 'read') await this.lease(client, source.lease, id);
    });
  }
  async incident(ctx: ServiceContext, row: RecordAttempt): Promise<void> {
    await withLogicalOrder(this.pool, ctx, row.logical_order_id, async client => {
      await this.row(client, row.logical_order_id, row.id, true);
      await client.query(`INSERT INTO payments_incidents(id,attempt_id,code) VALUES ($1,$2,'provider_result_mismatch')`, [randomUUID(), row.id]);
    });
  }
  async claim(ctx: ServiceContext, limit: number, leaseMs: number): Promise<Lease[]> {
    requireServiceContext(ctx);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3600000) throw new TypeError('Invalid recovery bounds');
    return transaction(this.pool, async client => {
      const orders = (await client.query(`SELECT o.id FROM logical_orders o WHERE o.store_id=$1 AND EXISTS (
        SELECT 1 FROM reconciliation_jobs j JOIN payments_requests m ON m.attempt_id=j.payment_attempt_id
        JOIN payment_attempts a ON a.id=m.attempt_id WHERE j.logical_order_id=o.id AND j.kind='payment' AND a.provider=$2
        AND (j.status IN ('pending','needs_retry') AND j.next_at<=clock_timestamp()
          OR j.status='processing' AND j.lease_until<=clock_timestamp()))
        ORDER BY o.id LIMIT $3 FOR UPDATE OF o SKIP LOCKED`, [ctx.storeId, this.provider.name, limit])).rows;
      const leases: Lease[] = [];
      for (const order of orders) {
        const jobs = (await client.query(`WITH selected AS (
          SELECT j.id FROM reconciliation_jobs j JOIN payments_requests m ON m.attempt_id=j.payment_attempt_id
          JOIN payment_attempts a ON a.id=m.attempt_id WHERE j.logical_order_id=$1 AND j.kind='payment' AND a.provider=$2
          AND (j.status IN ('pending','needs_retry') AND j.next_at<=clock_timestamp()
            OR j.status='processing' AND j.lease_until<=clock_timestamp())
          ORDER BY j.id LIMIT $3 FOR UPDATE OF j SKIP LOCKED)
          UPDATE reconciliation_jobs j SET status='processing',attempts=attempts+1,lease_token=lease_token+1,
          lease_until=clock_timestamp()+($4::bigint*interval '1 millisecond') FROM selected s WHERE j.id=s.id RETURNING j.*`,
        [order.id, this.provider.name, limit - leases.length, leaseMs])).rows;
        for (const job of jobs) leases.push({ id: job.id, logicalOrderId: order.id, leaseToken: job.lease_token,
          leaseUntil: job.lease_until, payload: { attemptId: job.payment_attempt_id, attempts: job.attempts } });
      }
      return leases;
    });
  }
  async prepareRecovery(ctx: ServiceContext, lease: Lease): Promise<RecordAttempt> {
    return withLogicalOrder(this.pool, ctx, lease.logicalOrderId, async client => {
      const id = (lease.payload as { attemptId: string }).attemptId;
      const row = await this.row(client, lease.logicalOrderId, id, true);
      await this.lease(client, lease, id);
      // A restart cannot distinguish a crash before send from a lost reply.
      if (row.status === 'created') await client.query(`UPDATE payment_attempts SET status='unknown' WHERE id=$1`, [id]);
      return this.row(client, lease.logicalOrderId, id);
    });
  }
  async finishRecovery(ctx: ServiceContext, lease: Lease, complete: boolean, delayMs: number): Promise<void> {
    await withLogicalOrder(this.pool, ctx, lease.logicalOrderId, async client => {
      const id = (lease.payload as { attemptId: string }).attemptId;
      await this.row(client, lease.logicalOrderId, id, true);
      await this.lease(client, lease, id);
      const updated = await client.query(`UPDATE reconciliation_jobs SET status=$3,lease_until=NULL,
        next_at=clock_timestamp()+($4::bigint*interval '1 millisecond'),result=$5,last_error=$6
        WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
      [lease.id, lease.leaseToken, complete ? 'delivered' : 'needs_retry', delayMs,
        complete ? JSON.stringify({ verified: true }) : null, complete ? null : 'payment_unresolved']);
      if (updated.rowCount !== 1) conflict();
    });
  }
}
