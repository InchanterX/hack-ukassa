# Local payment boundary checks — not real MCP evidence

Recorded 2026-12-03. Current implementation revision:
`763cb802c02313ef42e24c33281be4ad8d6f94ca`.
These checks validate local code and deliberate fake seams. No real provider
bundle/endpoint/runner/profile/credential mount was supplied and no external
payment was attempted. T03 remains open, T16 blocked and R04 a blocker.

This continuation closes source-linkage gaps in create/repeat/conflict evidence.
The 26 new regressions were added with/after implementation; no preimplementation
behavioral RED is claimed. They exercise these observable contracts and faults:

- The caller key and `inputCorrelation` belong to one successful actual
  `create_payment` request; returned correlation/ID/Money/status must share its
  actual result. Input-only echoes, detached summaries, wrong mapped tools and
  missing caller correlation cannot establish returned payment identity.
- Original and repeated keys identify distinct ordered create calls with equal
  whole arguments. The original ID comes from the original successful result
  or, after response loss, its mapped recovery read before replay. A single
  repeated result, an ID copied into a request, a status read used as the repeated
  create, changed repeat arguments and duplicate roles are rejected.
- Recovery must follow the actual lost create and reference its input key.
  Reordered recovery, a key borrowed from replay and duplicate loss outcomes fail.
- Whole changed arguments/key and the zero-network `local_conflict` outcome must
  reference actual source events. Partial argument objects, detached conflict
  summaries, outcomes from a different event and duplicate network-count roles
  cannot substitute, even when values, SHA-256 inventory and receipt agree.
- Valid original-success and lost-original/recovery/repeat scenarios still pass
  structural ingestion. Original MCP text JSON is retained and can supply the
  returned create fields. The best result remains `complete_for_mapping_review`,
  with `checkout:false`; source checks do not prove authentication or safe replay.

Earlier regressions remain in the focused/component suite: complete correlated
tools/list pagination and HTTP results; actual source-linked status/recovery and
partial/full refund records with payment links, exact Money and separate statuses;
redaction preserving IDs/keys/Money (including embedded JSON) and failing on secret
overlap; safe bundle inventory/paths/receipt binding; probe argument guard and
transport replay/redirect boundary; unavailable provider, forged notification
rejection, exact IDs/Money/currency/correlation/expiry/destinations and no inference
of failed_to_create from missing or incomplete evidence.

Verification uses the repository's pinned Node 24.11.1 image through Compose.
A temporary COMPOSE_FILE override changes only the dependency volume name to
`t03-payment-check-kdw1mg`, avoiding other tasks' npm ci. Source is streamed as in
the configured dispatcher. No repository manifest/configuration, shared dependency
volume or shared network was changed. The task-owned dependency volume and
temporary archive/override/logs were removed after checks.

| Executed command | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` after `npm ci` in the configured check service | Focused provider/evidence regressions, pinned Node 24 | PASS, exit 0: 2 files, 116 tests (90 evidence, 26 provider). Start 21:49:40 UTC; duration 7.20s. |
| `sh scripts/checks/run.sh validate` with temporary volume-only COMPOSE_FILE override | All workspaces build/typecheck and schema compilation | PASS, exit 0. |
| `sh scripts/checks/run.sh component` with the same volume-only override | Full configured component suite, pinned Node 24; includes final original-success test refinement | PASS, exit 0: 10 files, 135 tests, including 116 payment tests. Start 21:51:59 UTC; duration 25.52s. |
| `node --check scripts/payment-probe/bundle.mjs` | Host Node 22 script syntax only | PASS, exit 0. Supported-runtime behavior is covered by the pinned Node 24 checks above. |
| `git diff --check` | Patch whitespace | PASS. |

Prior `b40c11f` checks passed configured validate/component (109 total tests,
90 payment tests) and focused checks (90 payment tests). Earlier check history
is retained in Git at `5536509`. Compose emits pre-existing network/volume-label
warnings; those shared resources were left untouched. Tests emit Fastify's existing
logging-option deprecation. These warnings do not establish payment behavior.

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
