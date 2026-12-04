# Payments: T16 blocked by T03

Checkout implementation has not been retained. The prerequisite in
[the payment contract](../../../../contracts/payment-mcp.md#evidence-prerequisite-q1-r04),
[Q1](../../../../DECISIONS.md) and T16's first acceptance criterion requires
sufficient real T03 evidence **before checkout implementation begins**.
A runtime capability check alone does not satisfy this ordering requirement.

## Observed prerequisite state

Inspected on 2026-12-04 against task base
`4c5678f8368dfd0a86a44df07b01eefb064e863c`:

- [T03 status](../../../../docs/evidence/payment/status.json) records
  `status: open`, `requirementStatus: blocker`, `checkout: false`,
  `T16: blocked`, zero live payment calls, no real evidence bundle and no
  authorized network runner supplied to the authoring environment.
- [Observed mapping](../../../../docs/contracts/payment-observed.md) explicitly
  records no observed external wire mapping. Configured endpoint, test profile,
  Secret reference and notification URL do not establish verified MCP behavior.
- `payment-provider/index.ts` exposes only unverified capabilities and
  unavailable create/reconcile/notification methods. No payment URL host,
  callback authentication method, safe retry or definitive absence semantics
  have been established.

The existing [operator runbook](../../../../scripts/payment-probe/k8s-node1.md)
and artifact channel are the next step for T03's owner. No Secret lookup,
external payment call, substitute provider or direct API call was performed by
this task. No new approval gate is added.

## Attempt 2 dependency recheck

On 2026-12-04, starting from `7e9da82`, the supplied human answer confirmed that
T03 merged at `d61c589b89bbebf5fd227559e17c974475f34105`, but the operator
live-probe had not run and no verified bundle had been provided. The instruction
was to keep T16 open and use the current
[payment-probe README](../../../../scripts/payment-probe/README.md) for execution
instructions. A merged probe implementation does not establish its live results.

The checked-in status still records `checkout: false`, `T16: blocked`, and
`realEvidenceBundle: null`; the observed mapping remains unavailable and the
provider methods remain unverified/unavailable. No checkout code or synthetic
replacement was added during this continuation. There is no unanswered design
choice to resolve before the existing operator evidence dependency.

The supplied attempt-1 component feedback reports failures in
`executor/orders-policy.test.ts` (first-order concurrent allocation) and
`store/store.test.ts` (history validation timeout). Both are outside this task's
owned files. They must be reported separately from the missing T03 evidence;
repairing them or passing local checks cannot close Q1/R04.

Attempt-2 local checks used the pinned Node 24.11.1 check image with the source
streamed into a disposable workspace. The standard `validate` dispatcher first
failed during shared dependency setup (`TAR_ENTRY_ERROR`, then missing
`openapi-typescript`). Retrying with private dependencies and `npm ci` passed
`npm run validate`. Then `npm run component --
server/src/modules/executor/orders-policy.test.ts
server/src/modules/store/store.test.ts` passed both files, all 70 tests, against
real PostgreSQL 17, including the two previously failing cases. The full component
suite was not rerun; these results neither establish its pass nor satisfy T03.

## Evidence required before resuming implementation

T03 must supply real test-shop discovery/create and source-linked observations
of stable key/correlation, identical replay and lost-response recovery with one
independently observed effect; SDK/transport/proxy retry boundaries; authenticated
status/refund discovery and completeness; authentic/fake/mismatched notifications;
and separate payment expiry. The reviewed actual field/authentication mapping
must be bound to the evidence and implemented by the provider owner. A checksum,
synthetic fixture or structurally complete bundle awaiting mapping review cannot
close this prerequisite.

After that dependency is satisfied, implement within this directory using the
existing `OrdersService.beginAttempt` revalidation boundary and
`PostgresPersistence` logical-order guard/atomic financial bundle. Preserve
same-version state/link replay, the order-wide PostgreSQL barrier, original
attempt identity/Money and late settlement of A while current B survives. Add
provider-protocol and real-PostgreSQL regressions for the task's ordering,
unknown/restart, mismatch, race and rollback scenarios using the verified mapping.
Do not invent a wider provider interface by casting the currently unavailable
adapter, reconstruct raw callback bytes from parsed JSON, or infer financial
proof from request data.

T16 remains incomplete. Product Live R24 remains a separate later observation;
it cannot replace mandatory early Q1 evidence or be claimed from local checks.

## Attempt 3 dependency recheck

On 2026-12-04, the checked-in T03 evidence was re-read before any payment
implementation work. The prerequisite remains unsatisfied: `status.json` still
records `status: open`, `requirementStatus: blocker`, `checkout: false`,
`T16: blocked`, `livePaymentCallsAttempted: 0`, and
`realEvidenceBundle: null`. The operator channel and runbook are specified, but
no operator execution receipt or scoped evidence bundle is attached.

No checkout, create-payment, callback verification, reconciliation, or
settlement code was added. This is deliberate: the frozen Q1 decision requires
real `tools/list` and test-shop `tools/call` observations and reviewed field,
authentication, correlation, replay/recovery, notification, refund, and expiry
mapping before T16 may begin. Local tests or a merged probe source cannot
substitute for those observations. The next action remains the T03 operator
runbook on `k8s-node1`, followed by an independently trusted, redacted artifact
bundle and adapter mapping review.
