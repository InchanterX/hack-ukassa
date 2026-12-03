# Local payment boundary checks — not real MCP evidence

Recorded 2026-12-03. Current implementation revision:
`eed63f9f20bdf34913612ec6712534b0681bb608`.
These checks validate local code and deliberate fake seams. No real provider
bundle/endpoint/runner/profile/credential mount was supplied and no external
payment was attempted. T03 remains open, T16 blocked and R04 a blocker.

This continuation requires source-linked independent expiry observations.
The 15 new regressions were added before implementation. Two focused runs of
the old implementation reproduced 12 behavioral failures (119 passed / 131
payment tests); the second run isolated expiry identity from status/recovery
observations. The old implementation incorrectly accepted detached/request-only
payment deadlines, split or duplicated references, missing returned payment
identity, deadlines from another payment/correlation/Money, and unsourced or
provider-derived reservation deadlines as structurally complete.

The fix requires returned ID/correlation/exact Money/status/deadline from one
successful actual create or mapped reconcile result, plus one independently
source-referenced store reservation observation. Regressions also preserve
calendar validation, original MCP text JSON support and independent equal
payment/reservation deadlines. These are structural checks; actual authentication
and expiry semantics still require real observations and reviewed mapping.

Earlier create/repeat/conflict/status/recovery/refund, pagination, redaction,
receipt/inventory/path, transport replay/redirect and unavailable-adapter
regressions remain in the focused/component suite. No unknown/incomplete read
can produce failed_to_create. No fake/mismatched callback can produce a verified
snapshot while the contract remains unavailable.

Verification uses the repository's pinned Node 24.11.1 image through Compose.
A temporary COMPOSE_FILE override changes only the dependency volume name to
`t03-payment-check-izveic`, avoiding other tasks' npm ci. Source is streamed as in
the configured dispatcher. No repository manifest/configuration, shared dependency
volume or shared network was changed. The task-owned dependency volume and
exact temporary archive/override/logs were removed after checks.

| Executed command | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` after `npm ci` in the configured check service, before implementation | Payment suite with new expiry regressions | Expected behavioral RED, exit 1: 12 failed, 119 passed. Initial run 21:59:48 UTC; refined identity-isolation run 22:00:30 UTC, duration 7.54s. |
| `npx vitest run server/src/modules/payment-provider` in the same service after implementation | Focused provider/evidence regressions, pinned Node 24 | PASS, exit 0: 2 files, 131 tests (105 evidence, 26 provider). Start 22:01:30 UTC; duration 9.69s. |
| `sh scripts/checks/run.sh validate` with temporary volume-only COMPOSE_FILE override | All workspaces build/typecheck and schema compilation | PASS, exit 0. |
| `sh scripts/checks/run.sh component` with the same volume-only override | Full configured component suite | PASS, exit 0: 10 files, 150 tests, including all 131 payment tests. Start 22:03:26 UTC; duration 27.45s. |
| `node --check scripts/payment-probe/bundle.mjs` | Host Node 22 script syntax only | PASS, exit 0. Supported-runtime behavior is covered by the pinned Node 24 checks above. |
| `git diff --check` | Patch whitespace | PASS. |

Prior `763cb80` checks passed configured validate/component (135 total tests,
116 payment tests) and focused checks (116 payment tests). That continuation
added 26 create/repeat/conflict regressions with/after implementation and did
not claim preimplementation RED. Earlier check history is retained in Git at
`ca745f9`, `5536509` and preceding owned-path commits. Compose emits pre-existing
network/volume-label warnings; those shared resources were left untouched.

Exposed MCP resources and resource templates were empty; no payment runner tool,
operator attachment, explicit permitted test profile or scoped credential mount
was supplied. No credential search, external payment or Kubernetes Secret operation
was attempted. The excluded access question was queued without waiting; the
existing no-access assumption remains. Independent work continues without a new
approval gate or alternate payment route.

No local pass establishes actual MCP correlation/idempotency/recovery, upstream
retry behavior, status/refund authentication, callback authenticity or payment
expiry. Supply the artifacts listed in [status.json](status.json) and follow the
[probe runbook](../../../scripts/payment-probe/README.md).
