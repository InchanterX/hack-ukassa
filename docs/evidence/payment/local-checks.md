# Local payment boundary checks — not real MCP evidence

Recorded 2026-12-03. Current implementation revision:
`909db8578320c25857b646d11920f981becedfa1`.
These checks validate local code and deliberate fake seams. No real provider
bundle/endpoint/runner/profile/credential mount was supplied and no external
payment was attempted. T03 remains open, T16 blocked and R04 a blocker.

The continuation adds regressions for embedded JSON redaction and protocol
completeness. Tests were added with/after implementation; no preimplementation
behavioral RED is claimed. They detect these faults and forbidden effects:

- A known credential embedded in an ID/key/Money field inside MCP text JSON
  must abort capture, rather than silently rewriting correlation evidence.
  Ordinary token redaction still preserves unrelated identity and exact Money.
- Discovery must form one connected chain starting without a cursor and ending
  without nextCursor. Missing/skipped/repeated/empty cursors, duplicate tools,
  disconnected terminal pages and calls before discovery finishes are rejected.
- SDK discovery must match HTTP cursor requests and successful HTTP responses.
  Successful tool calls require the MCP content envelope and an HTTP success
  response; an errored read cannot serve as recovered financial proof.
- A response-loss fault from another call cannot establish recovery of the
  unknown create. Intact recomputed hashes/receipts do not bypass these checks.
- Existing provider/validation tests retain no-network behavior, no forged
  verified snapshots, exact Money/IDs/correlation/expiry/destinations and no
  failed_to_create inference from missing/incomplete evidence.

Current verification uses the repository's pinned Node 24.11.1 image through
Compose. A temporary COMPOSE_FILE override changes only the dependency volume
name to a unique task-owned volume, avoiding other tasks' npm ci. Source is
streamed exactly as in the configured check dispatcher. No repository
manifest/configuration, shared dependency volume or shared network is changed.

| Executed command | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` after `npm ci` in the configured check service | Focused provider/evidence regressions, pinned Node 24 | PASS, exit 0: 2 files, 60 tests (34 evidence, 26 provider). Start 21:22:25 UTC; duration 2.34s. |
| `sh scripts/checks/run.sh validate` with temporary volume-only COMPOSE_FILE override | All workspaces build/typecheck and schema compilation | PASS, exit 0. |
| `sh scripts/checks/run.sh component` with the same volume-only override | Full configured component suite, pinned Node 24 | PASS, exit 0: 10 files, 79 tests, including 60 payment tests. Start 21:24:35 UTC; duration 23.29s. |
| `node --check scripts/payment-probe/<file>.mjs` for probe, runner, bundle, seal, redact, ingest | Host Node 22 script syntax only | PASS for all six files. |
| Direct Node assert regression for plain/embedded secret overlap and unchanged identity/Money | Redaction helper only | PASS. Supported-runtime coverage is included in focused/component checks. |
| `node scripts/payment-probe/ingest.mjs /run/payment/not-provided /run/payment/no-receipt.json` | Explicit missing-access path | Expected exit 2 with sanitized diagnostic and no checkout capability. |
| `git diff --check` | Patch whitespace | PASS. |

Prior implementation verification at `ba8f2ed` passed configured validate and
component (63 total tests, 44 payment tests). That run encountered a shared-volume
npm ci ENOTEMPTY setup failure; it passed using an isolated volume. The current
run uses isolation from the start. Historical details remain in Git at `c17b0b7`.
Compose emits pre-existing network/volume-label warnings; those shared resources
are left untouched. Focused tests also emit Fastify's existing logging-option
deprecation. Neither is evidence about payment behavior.

No local pass establishes actual MCP correlation/idempotency/recovery, upstream
retry behavior, status/refund authentication, callback authenticity or payment
expiry. Supply the artifacts listed in [status.json](status.json) and follow the
[probe runbook](../../../scripts/payment-probe/README.md).
