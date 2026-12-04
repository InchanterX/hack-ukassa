# Shared persistence dependency — proposed patch, not applied

The latest attempt-4 human instruction requires removal of this task's inherited
shared persistence changes. Technical ownership remains
`server/src/modules/outbox/**`. Only the persistence owner, or a task whose
technical ownership actually includes the shared file, may apply the patch below.
S5 remains blocked on this dependency; the timestamp criterion is not complete.

Attempt-5 audit (2026-12-04): ownership still permits only outbox files. The
shared persistence blob still equals task base `bf2c0e8`; the seven net changed
paths are all owned. The patch below exactly matches `6fe07bd` and passes
`git apply --check` against the current checkout; it was not applied. The branch
also passes `git diff --check`. Application code and regressions are unchanged,
so the attempt-4 results remain the latest behavioral evidence: validate passed,
component failed with six provider-time failures. No behavioral checks were
rerun in attempt 5. The persistence owner must apply the patch before rerunning
the existing regressions and full wrappers; no permitted outbox change can
restore a timestamp omitted before immutable enqueue.

## Exact minimal proposed patch

Captured before removal from commit `6fe07bd`. At removal, the entire shared-file
diff against the current task base `bf2c0e8` equaled this patch. Remove only these
hunks; preserve all accepted persistence behavior already in that base.

```diff
diff --git a/server/src/platform/persistence/repository.ts b/server/src/platform/persistence/repository.ts
index 7d812df..bf2c542 100644
--- a/server/src/platform/persistence/repository.ts
+++ b/server/src/platform/persistence/repository.ts
@@ -218,13 +218,14 @@ export class PostgresPersistence implements PersistencePort {
       if (attempt.status !== 'succeeded') throw new DomainError('state_conflict');
       amount.sameCurrency(Money.fromMinor(attempt.expected_minor, attempt.currency));
       const previous = (await client.query(`SELECT * FROM refunds WHERE store_id=$1 AND provider=$2 AND provider_refund_id=$3 FOR UPDATE`, [ctx.storeId, attempt.provider, verified.providerRefundId])).rows[0];
+      const providerOccurredAt: Date | undefined = verified.providerOccurredAt ?? previous?.provider_occurred_at;
       if (previous) {
         if (previous.logical_order_id !== orderId || previous.payment_attempt_id !== attempt.id || previous.amount_minor !== amount.minor.toString() || previous.currency !== amount.currency) throw new DomainError('idempotency_conflict');
         if (previous.status === verified.status) return;
-        await client.query('UPDATE refunds SET status=$2,evidence_ref=$3,provider_occurred_at=$4 WHERE id=$1', [previous.id, verified.status, verified.evidenceRef, verified.providerOccurredAt ?? null]);
+        await client.query('UPDATE refunds SET status=$2,evidence_ref=$3,provider_occurred_at=$4 WHERE id=$1', [previous.id, verified.status, verified.evidenceRef, providerOccurredAt ?? null]);
       } else {
         await client.query(`INSERT INTO refunds(id,logical_order_id,payment_attempt_id,store_id,provider,provider_refund_id,amount_minor,currency,status,evidence_ref,provider_occurred_at)
-          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [verified.id, orderId, attempt.id, ctx.storeId, attempt.provider, verified.providerRefundId, amount.minor.toString(), amount.currency, verified.status, verified.evidenceRef, verified.providerOccurredAt ?? null]);
+          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [verified.id, orderId, attempt.id, ctx.storeId, attempt.provider, verified.providerRefundId, amount.minor.toString(), amount.currency, verified.status, verified.evidenceRef, providerOccurredAt ?? null]);
       }
       const refundId = previous?.id ?? verified.id;
       await client.query("INSERT INTO reconciliation_jobs(id,logical_order_id,payment_attempt_id,refund_id,kind) VALUES ($1,$2,$3,$4,'refund') ON CONFLICT DO NOTHING", [randomUUID(), orderId, attempt.id, refundId]);
@@ -233,7 +234,8 @@ export class PostgresPersistence implements PersistencePort {
       const eventId = randomUUID();
       const payload = { event_id: eventId, type: 'refund.succeeded', local_order_id: orderId, logical_order_id: orderId,
         order_version_id: version.id, external_order_id: version.external_order_id, payment_id: attempt.provider_payment_id,
-        refund_id: verified.providerRefundId, amount: amount.toJSON() };
+        refund_id: verified.providerRefundId, amount: amount.toJSON(),
+        ...(providerOccurredAt ? { occurred_at: providerOccurredAt.toISOString() } : {}) };
       await client.query(`INSERT INTO outbox(event_id,logical_order_id,order_version_id,payment_attempt_id,refund_id,type,payload,payload_hash)
         VALUES ($1,$2,$3,$4,$5,'refund.succeeded',$6,$7)`, [eventId, orderId, version.id, attempt.id, refundId, JSON.stringify(payload), fingerprint(payload)]);
     });
```

## Required regression (already present; do not skip or weaken)

`server/src/modules/outbox/outbox.test.ts` contains six real PostgreSQL 17/HTTP
cases named `retains provider time from shared refund settlement`, across both
A/B mappings:

- Direct succeeded refund with provider time.
- Pending -> succeeded with supplied time.
- Pending -> succeeded with omitted time retaining the persisted pending time.

Each compares stored provider time with immutable event `occurred_at`, normalized
from `2026-01-03T06:04:05.123+03:00` to `2026-01-03T03:04:05.123Z`. It checks equal
local/logical IDs, paid A while current B, external order/payment/refund IDs, Money
and hash. Duplicate success with a different time must preserve the refund time,
event ID, payload and hash. Lost HTTP reply and retry must use the same event,
payload and key, return `already_processed`, and produce one business effect and
one successful refund totaling 300. Purchase remains pending and reserve active.

The two A/B cases named `rolls back shared refund settlement and its provider
time if atomic enqueue fails` inject an outbox insert failure and verify refund,
reconciliation job and event rollback with unchanged payment/order/reserve.

After removal, all six timestamp cases are expected to fail honestly. Four
supplied-time cases expose omitted event `occurred_at`; two retained-time cases
first expose clearing the persisted timestamp. Run the full component wrapper
without filtering/skipping these cases. No post-insert enrichment of immutable
events and no outbox workaround are appropriate.

## Reproduction for the authorized owner

Use the pinned Node 24 Docker check environment and real PostgreSQL 17:

```sh
npx vitest run server/src/modules/outbox/outbox.test.ts server/src/modules/outbox/fixtures.test.ts server/src/platform/persistence/postgres.test.ts
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
```

Use a temporary Compose override with a private `check_node_modules` volume
when sharing the Docker daemon. Do not edit Compose or package manifests.
Historical passes with the removed patch do not establish a pass for this branch.
Attempt-4 results on `2066259`: `validate` passed (exit 0); unfiltered `component`
failed (exit 1) with exactly the six timestamp failures described above, 838 tests
passed, zero skipped. All 14 A/B inventory tests, the other 47 outbox tests and
all 36 shared PostgreSQL persistence tests passed. Both wrappers used pinned
Node 24, real PostgreSQL 17/HTTP and a private dependency volume, removed afterward.
README records the same evidence. The proposed patch above remains unapplied.
