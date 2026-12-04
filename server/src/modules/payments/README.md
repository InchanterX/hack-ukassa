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
