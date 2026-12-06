# Payments — offline implementation, live creation disabled

The operator clarification in `DECISIONS.md` permits T16 continuation and offline
verification with a deterministic test adapter and real PostgreSQL. Existing
execution leasing, dispatch fencing and read-only recovery are retained.
`contracts/payment-mcp.md` requires verified evidence before enabling real
checkout. Production mapping and live evidence belong to separate unfinished
T25; this module does **not** claim production acceptance or completion of Live
R24. Historical attempt-4/5 results below are not evidence for this continuation.

## Implemented

- `index.ts` is discovered by the existing module loader after orders. It adds
  owner-authenticated POST `/api/orders/:order_id/payment` and GET
  `/api/payments/:attempt_id`, and a separate bounded raw notification endpoint.
  Existing orders consent remains a separate action; begin accepts only version
  and operation key. Origin, session, ownership and limiter hooks remain active.
- `service.ts` uses orders' current product/composition/get_order revalidation
  outside SQL, then `repository.ts` reacquires the shared logical-order lock.
  It rechecks owner/session, current version/revision, consent, fingerprint,
  exact saved Money, integration/store version, reserve, draft and mutation
  intents. Attempt, immutable return URL/request fingerprint/key/correlation,
  and reconciliation job commit before provider I/O.
- Begin atomically claims its reconciliation job with a 30-second PostgreSQL
  execution lease and fencing token. Recovery cannot claim that job while the
  lease is active. Dispatch requires that live claim, rechecks the guarded state
  and reserve deadline, then atomically commits `unknown`, the one-use send fence
  and release of the job for read-only recovery. It rechecks lease expiry after
  the guards; expiry rolls back send authorization. Only the inserting request
  receives the claim. Another tab/key reuses a same-version barrier/link; a
  different version conflicts. No create retries are implemented, including
  after timeout.
- Provider ID, exact correlation/Money/status, evidence reference and HTTPS URL
  host are validated before storage. A failed/lost response remains unknown;
  the original asynchronous response may still settle its original attempt.
  A new attempt requires authenticated terminal cancellation or a bound terminal
  create rejection, a new key and complete current-state revalidation.
- Verified settlement locks logical order then attempt and atomically writes
  succeeded, original paid version, paid_pending_business and the existing
  outbox module's original-version event. Current B is preserved; no store call
  is needed. Duplicate/stale status replies cannot erase success. Mismatches
  leave finances unchanged and write a protected, payload-free incident.
- `recovery.ts` runs in every replica, claims retained PostgreSQL payment jobs
  with leases/fencing and performs read-only recovery, independent of sessions,
  Redis and the store. After a pre-send owner's lease expires, recovery advances
  the token and treats the attempt as uncertain. Expired/stale dispatch is denied
  even before recovery changes `created`; an interrupted stale request cannot
  release or rewrite its successor's job. Recovery after send authorization
  cannot revoke the one authorized send. Empty reads never establish absence.
  Recovery never creates a payment. The shared partial unique
  barrier survives restart and refund. Unresolved jobs use durable capped
  exponential backoff with jitter and no retry-count cutoff.
- Co-located schema installation uses the existing migration advisory lock, as
  the orders/integration modules do. No unowned migration/manifests changed.

## Offline evidence

Attempt 5 first reproduced the review's begin/recovery race against PostgreSQL:
recovery changed the paused active attempt from `created` to `unknown`. The
regression passed after execution leasing was implemented. Additional controlled
interleavings cover recovery before dispatch, expiry before takeover, reclaimed
token with a still-created attempt, late begin during a successor's read, and
recovery after dispatch commit but before create. An injected deadline expiry
inside dispatch checks atomic rollback. Database deadlines are advanced directly;
promise gates control interleaving without arbitrary sleeps. Tests assert attempt
and job state/fences, zero or exactly one create, retained barriers, and eventual
verified settlement. Production MCP remains disabled throughout.

`payments.test.ts` supplies an explicit deterministic internal provider through
server construction. Its synthetic callback proof/hosts/rejection semantics are
**not** assertions about the real MCP. Original checkout tests were added after
implementation; the attempt-5 race regression preceded its fix, with additional
expiry/takeover/rollback coverage added afterward.
PostgreSQL 17 owns all tested transactions, constraints and competing writers;
only external store/provider seams are substituted.

Attempt-4 focused run: 39/40 passed; the remaining failure was an expired-session
fixture that violated `expires_at > issued_at`, before recovery was exercised.
After correcting the fixture: 40/40 passed; the expanded suite subsequently
passed **57/57** using the pinned Node 24.11.1 Alpine check image and real
PostgreSQL 17. Tests assert consent → store guard →
committed attempt/job → provider ordering, exact Money, forbidden effects,
unknown/restart recovery, cross-version/tab barriers, late A settlement with
prepared immutable B, refund retention, rejected fake/mismatched notifications,
unsafe URLs, terminal retry boundaries, rollback and stale recovery fencing.
Further checks cover final locked cart/proof/session/integration/reserve guards,
dispatch interrupted by an edit, malformed terminal rejection proof, raw-byte
callback limits, mismatched authenticated reads, reserve expiry and backoff.
The production-default registration check also passed with sessions loaded
after payments, matching their production discovery order. The payment test
source passes an explicit strict TypeScript check as well.
Prepared A/B snapshots are seeded through shared persistence; this is not browser
or real store preparation evidence. The orders module separately rejects an
unprepared B draft; these tests do not certify its full browser edit workflow.

Attempt-4 checks (historical baseline):

- `sh scripts/checks/run.sh validate`: passed (build, typecheck, contract schemas).
- `sh scripts/checks/run.sh component`: **35 files / 903 tests passed**, including
  all 57 payment tests; 222.15 seconds in the configured check environment.
- `npm run validate` on final production sources in the isolated pinned check
  image: passed; explicit strict TypeScript checking of payment test source also
  passed. The strengthened production module-order test passed separately.
- `git diff --check`: passed. Changes are confined to this payments directory;
  the root `HANDOFF.md` is git-excluded and remains uncommitted.

Attempt-5 checks:

- The targeted race regression failed before the fix with `unknown` instead of
  `created`. After the fix, focused runs passed 58/58, then 61/61; the final added
  deadline-expiry rollback test passed separately.
- `sh scripts/checks/run.sh validate`: passed (build, typecheck, contract schemas).
- `sh scripts/checks/run.sh component`: **35 files / 908 tests passed**, including
  **62/62 payment tests**, in 254.61 seconds using the configured pinned check image.
- Explicit strict TypeScript checking of `payments.test.ts`: passed. The first
  attempt overlapped validation's `npm ci` on the shared dependency volume and
  failed with missing library files; the sequential rerun passed.
- `git diff --check`: passed. Only owned payments files changed; no new schema,
  dependency or production provider binding. The temporary helper was removed;
  configured check containers auto-removed. `HANDOFF.md` stays excluded.

## Offline continuation verification (2026-12-05)

The inherited implementation is preserved. Its 62 payment tests passed first;
nine additional regressions then passed with the full **71/71** payment suite
using the pinned Node 24.11.1 Alpine check image and real PostgreSQL **17.12**:

- Revoked session, expired database reserve, inactive integration and declined
  consent after the attempt commits all prevent dispatch. The attempt/job remain
  durable, the send fence stays unused, and replay cannot authorize a create.
- Dispatch authorization is one use. A result without dispatch or with the wrong
  persisted send fence cannot settle. A newer recovery lease does not invalidate
  the original authorized send/result; verified success still commits one outbox.
- Proven non-creation permits a retry only after full revalidation. Changed
  product price, reserve data or store version blocks the old card, and restoring
  upstream data does not silently restore its consent.
- A wrong correlation in an authenticated read leaves the attempt unchanged and
  the job retryable, records a protected incident, and never creates again.

These are tests added after implementation, not a claimed pre-fix RED. The first
expanded run passed 70/71: the new expired-reserve test expected expiry instead
of the earlier `get_order` changed-data rejection. Correcting that expectation
retained assertions for blocked consent, unchanged finances and no new effect.
An explicit strict TypeScript check of `payments.test.ts` also passed after
correcting an extra argument to the concrete test adapter. The final focused run
completed in 66.04 seconds. Existing lease/takeover/rollback/read-only recovery
regressions remain intact.

Configured checks from that continuation:

- `sh scripts/checks/run.sh validate`: passed, exit 0 (contract generation,
  workspace typecheck/builds and schema compilation).
- `sh scripts/checks/run.sh component`: passed, exit 0, **48 files / 1095 tests**
  in 619.80 seconds, including **71/71** payment tests and shared PostgreSQL
  constraint/race/rollback and outbox checks.
- `git diff --check`: passed; changes are confined to this payment module.

Both first configured invocations stopped during `npm ci` with a registry TLS
certificate error, before build/tests. Unchanged retries passed with TLS
verification enabled. Those setup failures are not behavioral failures or
evidence of a payment defect.

Restart coverage here uses new service/connection instances against retained
PostgreSQL state; the API limiter uses a test Redis port. Physical PostgreSQL/PVC
restart, Redis flush and browser/store preparation remain integration evidence,
separate from these real-SQL and deterministic-adapter checks.

### Resumed attempt 3 environment

The continuation at `5c3c4a2` retains the implementation and all 71 payment
regressions. Source inspection and `git diff 3d1110b..HEAD --check` found no
remaining change needed within this offline task's ownership.

Fresh invocations of both `sh scripts/checks/run.sh validate` and
`sh scripts/checks/run.sh component` exited **1 before setup**: the Docker client
could not connect to `/var/run/docker.sock` because the socket is absent. No
build or behavioral tests ran in this resumed environment. The earlier passing
results above are prior-run evidence; their `/tmp` logs are absent here and
were not revalidated. Fresh sanitized setup diagnostics are in
`/tmp/ukassa-payments-5aa91f88-a3-validate.log` and
`/tmp/ukassa-payments-5aa91f88-a3-component.log`. A runner with a Docker daemon
must repeat the configured checks for fresh behavioral evidence. No check,
dependency, infrastructure or trust configuration was changed.

## Attempt 4: checked-SHA failure diagnosis (2026-12-06)

This checkout started at `db0cda1d9356456df70af47ceeed97c9c64d6bb2`, exactly
the SHA checked by `chk-5aa91f88-cc64-5144-8013-a9966220b4c2-a3-prereview-30f572`.
The supplied archive's `kubernetes.checks.snapshot.stdout` records:

- Configured validate: **exit 0**.
- Payments: **71/71 passed**, 88.334 seconds, using the existing PostgreSQL 17
  fixture and explicit offline provider.
- Configured component: **exit 1**, 47 files passed / 1 failed, 1091 tests
  passed / 4 failed, 752.10 seconds. All four failures are 5000 ms timeouts in
  `server/src/modules/agent/dialogue.test.ts`: onion forms `лук` and `onions`,
  unknown composition for `лука`, and retained exclusion aliases during consent.

The downloaded archive is bounded to 1048576 bytes; these results appear in its
included check snapshot. This is inspected runner evidence, not a local rerun or
a passing full component check. The dialogue fixture explicitly registers its
modules without payments, and `buildApp` loads only the supplied modules. Its
timeouts therefore do not demonstrate a payment runtime failure; their cause
and any agent/check-runner correction remain unresolved outside owned paths.
No assertion, deadline, fixture, shared module or runner setting was changed.
The inherited payment implementation and all lease/fencing regressions remain.

Fresh invocations of `sh scripts/checks/run.sh validate` and
`sh scripts/checks/run.sh component` each exited **1 before setup** because
`/var/run/docker.sock` is absent. No build or test ran locally. Diagnostics are
saved in `/tmp/ukassa-payments-5aa91f88-a4-validate.log` and
`/tmp/ukassa-payments-5aa91f88-a4-component.log`. There is no local Docker daemon
or PostgreSQL executable for a supported rerun. The configured full-suite
failure remains open; previous passing evidence does not supersede it.

## Live limitations

Default `unavailableMcp` remains permanently fail-closed. No environment setting,
profile, fixture URL, body or model response enables create. A real request
returns dependency_unavailable before an attempt is inserted; notifications are
rejected and readiness reports payment_contract_unverified. No direct REST API,
credential access, real payment call or implicit fallback was introduced.

T25 still has no verified production mapping/evidence bundle. Actual MCP create/read,
correlation, idempotency/recovery, callback authenticity, safe retries, expiry and
refund discovery remain unverified and disabled. A reviewed real adapter will
require an explicit code change and evidence-bound configuration; this port does
not promise those capabilities. Product Live R24 remains a separate mandatory
operator observation after T25. See `scripts/payment-probe/README.md` for the
existing operator runbook; no new evidence request or approval gate is added.
