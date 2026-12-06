# Reconciliation, cancellation and staff review

This module composes the existing financial owners. `payments/PaymentRecovery`
continues polling durable PostgreSQL jobs in each replica independently of
sessions, tabs, Redis and store availability. `PaymentsRepository` validates
provider correlation, immutable request Money/provider ID and authenticated
read/callback evidence, then settles under the shared logical-order guard.
`OutboxRepository` and `OutboxWorker` retain responsibility for immutable event
payloads, delivery leases and typed business outcomes. No additional poller,
payment create, provider cancellation or refund creation is introduced.

## Cancellation

The discovered module registers after orders/payments/integration. It composes
`orders.cancel`, the request-bound store tools, and integration's execution
boundary because the latter's SDK handler closes over its own adapter. Browser,
agent and machine cancellation therefore use the same reconciliation step.
Existing credential, owner/store, origin and rate-limit checks still apply.

A due unresolved attempt is claimed under the logical-order lock, then read
outside SQL using its original authenticated provider correlation. An active
initial dispatch/recovery lease cannot be stolen; expired claims advance the
fence. The payment owner applies any result with that lease, validates identity
and Money, and atomically preserves succeeded/paid version/outbox. Empty reads,
equal amounts, expired reserves, unavailable providers and malformed responses
never establish unpaid. Unresolved jobs retain capped exponential backoff and
jitter; repeated cancellation clicks respect their saved deadline.

Cancellation proceeds only with no financial barrier and evidence-backed
`canceled`/`failed_to_create` attempts (or no attempt). This read never releases
a reserve. The existing executor persists the cancellation intent, checks the
barrier again before store I/O, validates the store acknowledgement and rechecks
under the same guard before releasing the reserve. Lost/malformed acknowledgements
cannot produce a successful cancellation response. Late success wins settlement
and leaves the paid version for business reconciliation, including after a
previously acknowledged unpaid cancellation.

## Paid-version review

`GET /api/operator/review` implements the existing browser contract with the
separate authenticated operator credential and its server-owned store scope.
Cases require a succeeded payment, delivered payment event and terminal
`cannot_fulfill` outcome. Each case returns paid-version IDs, that payment's
exact Money and the explicit refusal reason. Current B is never substituted for
paid A. Fulfilled+committed confirms A; refusal with released/expired preserves
succeeded/paid A and terminates delivered/requires_review without retrying the
refusal or creating a refund. Outage, lost ack and malformed/foreign outcomes
remain pending business/retry and do not appear as terminal refusal cases.

## Verification

`reconciliation.test.ts` uses real PostgreSQL 17 and a deterministic internal
provider with explicitly synthetic authenticated reads/callbacks. Store transport
is substituted; the shared production SQL cancellation policy, credential/SDK
boundaries, settlement, outbox leases and acknowledgement application are real.
The integration port is a deliberate seam, not Live integration evidence.
Prepared immutable A/B snapshots are seeded through shared persistence.

The 37 added scenarios cover:

- Unknown reconciliation before cancellation, proof plus store ack ordering,
  missing/mismatched provider data and unavailable/expired/timeout cases.
- Authenticated static/dynamic machine cancellation, foreign owner/origin/session
  rejection, retained dispatch leases, crash before send, competing replicas,
  stale unpaid reads, retry backoff/cap and late success racing store cancel ack.
- Terminal proof followed by full consent/store revalidation before a new attempt.
- A lost create reply, confirm B, denied begin B, parallel settlement A and typed
  fulfilled/refused outcomes using immutable event/reserve/paid A and current B.
- Outage/lost/malformed/foreign business acknowledgements, unchanged event payload
  on retry, terminal refusal without loops/refund, expired/revoked session and
  failed Redis port, and operator review authentication/store/paid-version scope.

Tests were added after implementation; no pre-fix RED is claimed. PostgreSQL
lease deadlines and promise gates control races without arbitrary sleeps.

Fresh local results on 2026-12-06:

- Focused reconciliation: **37/37 passed**.
- Affected payments/orders/outbox/executor policy/security/persistence suites:
  **9 files / 375 tests passed**. Existing outbox HTTP A/B tests supply distinct
  store mapping, event deduplication and stock-effect evidence.
- Full isolated `npm run component`: **49 files / 1132 tests passed**, exit 0,
  54.26 seconds. No tests were skipped.
- Strict standalone TypeScript checking of the new test source: passed.
- Isolated `npm run validate`: passed (generation, workspace builds/typechecks,
  contract schema compilation).

These runs use an isolated copy with the exact repository lockfile, Node
24.11.1, PostgreSQL 17.12 and, for the security suite, Redis 8.0.2. The first
security run stopped at setup because Redis was absent; installing isolated
Redis binaries allowed the unchanged suite to pass. It was not a behavioral
failure. Standalone test compilation also exposed missing type augmentations
and literal inference in the new test, which were corrected before passing.

Both configured commands, `sh scripts/checks/run.sh validate` and
`sh scripts/checks/run.sh component`, exited **1 before setup** because
`/var/run/docker.sock` is absent. Local validation is separate evidence and does
not claim the pinned Docker/Redis 7.4 environment passed.

## Evidence boundaries

Production ЮKassa remains fail-closed. Actual authenticated provider behavior,
correlation/recovery and creation require the separate T25 Live evidence; this
synthetic adapter is not a production mapping or a fallback. No provider
credentials, source contract, shared manifest, migration or UI file changed.

The composed tests prove server projections, not rendered UI/accessibility.
Physical PostgreSQL/PVC restart, Redis 7.4 flush and browser-driven A/B preparation
remain integration evidence. Service-instance/lease recovery and a failed Redis
port are narrower, explicitly recorded checks.
