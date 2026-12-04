# Durable store delivery

`createOutboxModule()` is auto-discovered and starts one PostgreSQL worker in each
replica at Fastify readiness. It publishes no buyer tool or HTTP mutation route.
It uses the shared PostgreSQL schema and order-first `SKIP LOCKED` claim helper.
Expired processing is reclaimable with a higher fence; there is no retry limit,
job TTL, Redis dependency or payment capability prerequisite.

`OutboxRepository.prepare/acknowledge/retry` accept only a store-scoped financial
service context and a committed lease. They re-read authoritative rows instead
of trusting the lease payload. Event/hash, equal logical/local IDs, succeeded
attempt, paid version, external order/payment/refund, Money and existing reserve
must agree. Network calls run after SQL commits. Acknowledgment rechecks the
deadline at its final write, atomically saving the typed ack and order/reserve
outcome; a stale token cannot ack or reschedule.

- `fulfilled + committed`: delivered / paid_confirmed; commit the existing paid
  version's reserve, without touching stock or the current version.
- `cannot_fulfill + released|expired + nonblank reason`: terminal delivered /
  requires_review, retaining succeeded and paid version.
- Missing decision, outage, lost reply, malformed/foreign ack: durable retry;
  financial success remains paid_pending_business. `processed` and
  `already_processed` alone cannot establish fulfillment.
- RefundAck delivers only its refund. It cannot change purchase fulfillment.

The worker selects the **retained paid version's** integration binding via
`app.integration.execute`, including health/activation validation. A standalone
mount can use reviewed `EXECUTOR_BINDINGS_FILE` when integration is absent.
Missing/unsafe replay bindings leave work retryable. The executor owns bounded
HTTP, server credentials, durable per-step results and proven replay. It can
reuse a completed result after a local ack failure; a lost network reply requires
the store's reviewed idempotency guarantee with the original event ID/payload.

`enqueueEvent(client, serviceContext, input)` is the SQL-only enqueue port for
financial owners. Call it in the **same transaction** as verified attempt success,
paid_version/paid_pending_business, or refund success, while using the shared
logical-order guard. Supply a stable eventId and paymentAttemptId (and local
refundId for refunds). Payloads derive from persisted immutable records; optional
providerOccurredAt is retained, and refunds default to their persisted provider
time. Exact replay returns the prior event; changed identity/payload conflicts.
Database deferred constraints reject financial success without an event. This
function does not authenticate provider evidence or authorize settlement.

Existing shared `PostgresPersistence.applyVerifiedSuccess/applyVerifiedRefund`
already atomically enqueue events consumed by this worker. They currently omit
provider time. In particular, `applyVerifiedRefund` persists the supplied
`providerOccurredAt` and then inserts a refund payload without `occurred_at`.
The transaction-local port above does **not** fix that existing settlement path:
the shared method never calls it. This is an open acceptance blocker, reproduced
by the A/B shared-refund regression in `outbox.test.ts` (direct success and
pending-to-success, including lost reply, retry and deduplication).

The shared persistence owner must include the verified provider timestamp in the
refund event **before** computing its hash and inserting it, in the same settlement
transaction. The existing provider-time schema/contract need no change. Both
logical/local IDs, paid version A at current B, Money and provider IDs must stay
unchanged. A regression also checks refund/job/event rollback on enqueue failure.
`VerifiedPayment` currently has no provider timestamp field; extending that
shared interface is a separate ownership concern. These shared files are outside
this module's allowed paths; no fix to their settlement behavior is claimed.
Do not try to enrich a payload after enqueue: hashes and event identity are
immutable.

Configuration (positive integers, validated at startup):

| Environment | Default |
| --- | ---: |
| OUTBOX_BATCH_SIZE | 10 (maximum 100) |
| OUTBOX_LEASE_MS | 60000 (maximum 3600000) |
| OUTBOX_TIMEOUT_MS | 45000 (less than lease) |
| OUTBOX_POLL_MS | 1000 |
| OUTBOX_BASE_DELAY_MS | 1000 |
| OUTBOX_CAP_DELAY_MS | 300000 |

Backoff is capped exponential with equal jitter and database-clock next_at. Only
safe error codes are persisted/logged, never upstream bodies or exception text.
Shutdown aborts HTTP and drains claimed work before releasing an owned pool.
Injected `DeliverEvent` collaborators must honor the supplied AbortSignal.

Co-located tests use real PostgreSQL 17 and HTTP. `outbox.test.ts` exercises two
independently mapped wire profiles through the production executor, all typed
outcomes, current B / paid A, claim recovery, stale and late replies, atomic ack
rollback, transaction-local enqueue, provider time and session-independent polling.
`fixtures.test.ts` starts the existing store-a/store-b processes, prepares actual
reserves (both B POSTs use the same key), and compares persisted outcomes with
their event journals, stock units, available/reserved/committed inventory and
effect counters after success, both refusals, duplicate delivery, outage and lost
or contradictory replies. Fixture compilation uses a private temporary directory
to avoid interference with other suites.

These are component observations, not live provider/store evidence. No external
payment prerequisite is claimed complete.

Historical checks before the attempt-2 shared-refund regressions, executed in the
repository's pinned Node 24 Docker check environment:

- `sh scripts/checks/run.sh validate`: passed on `6dbd4bc` (the implementation is
  unchanged in subsequent test/documentation commits).
- `sh scripts/checks/run.sh component`: passed on `897e360`, 34 files / 836 tests,
  zero skips, including all 59 outbox checks.
- Focused `vitest run server/src/modules/outbox/outbox.test.ts`: initially 41
  passed; the final full run covers its expanded 45 cases. Focused
  `vitest run server/src/modules/outbox/fixtures.test.ts`: 14 passed.

Tests were added after implementation. No prior behavioral RED run is claimed.
