# Local payment boundary checks — not real MCP evidence

Recorded 2026-12-03. Current implementation revision:
`b40c11f8a5b4ff502780a63ccdd9090ba4c35fee`.
These checks validate local code and deliberate fake seams. No real provider
bundle/endpoint/runner/profile/credential mount was supplied and no external
payment was attempted. T03 remains open, T16 blocked and R04 a blocker.

The current continuation closes the status/recovery source-check gap. Tests
were added with/after implementation; no preimplementation behavioral RED is
claimed. The new cases detect these faults and forbidden effects:

- Status ID/correlation/Money/status must share a successful result of the
  mapped reconcile tool. Recovery ID/correlation must also share one successful
  result of that tool. Detached summaries, failed results, wrong mapped tools,
  create results and request fields cannot substitute for those read records.
- Duplicate role references and values split across otherwise successful reads
  are rejected even with matching values and recomputed hashes/receipts.
- References into the original MCP text JSON still resolve status and recovery
  fields structurally; the SDK envelope is retained and checkout remains false.

Earlier regressions remain in the focused/component suite:

- An operator summary, failed tool result, missing envelope, HTTP authentication
  failure or a different mapped tool cannot stand in for the actual refund MCP
  read. Each partial/full refund record must retain its ID, original payment
  link, exact Money and separate status in that successful result.
- Wrong payment linkage, missing statuses, mixed currencies, duplicate roles
  and request fields masquerading as returned statuses are rejected even with
  recomputed hashes and unchanged correlated values.
- Linked records from one result or separate pages are accepted structurally.
  Explicit `jsonPointer` references address fields inside the original MCP text
  JSON; malformed JSON/pointers and absent fields are rejected. No detached
  normalized event replaces the raw SDK result.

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
name to a task-owned volume, avoiding other tasks' npm ci. Source is
streamed exactly as in the configured check dispatcher. No repository
manifest/configuration, shared dependency volume or shared network is changed.

| Executed command | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` after `npm ci` in the configured check service | Focused provider/evidence regressions, pinned Node 24 | PASS, exit 0: 2 files, 90 tests (64 evidence, 26 provider). Start 21:39:58 UTC; duration 4.43s. |
| `sh scripts/checks/run.sh validate` with temporary volume-only COMPOSE_FILE override | All workspaces build/typecheck and schema compilation | PASS, exit 0. |
| `sh scripts/checks/run.sh component` with the same volume-only override | Full configured component suite, pinned Node 24 | PASS, exit 0: 10 files, 109 tests, including 90 payment tests. Start 21:41:48 UTC; duration 24.88s. |
| `node --check scripts/payment-probe/bundle.mjs` | Host Node 22 script syntax only | PASS, exit 0. Supported-runtime behavior is covered by the pinned Node 24 checks above. |
| Prior `909db85`: `node --check scripts/payment-probe/<file>.mjs` for probe, runner, bundle, seal, redact, ingest | Host Node 22 script syntax only | PASS for all six files. |
| Prior `909db85`: direct Node assert regression for plain/embedded secret overlap and unchanged identity/Money | Redaction helper only | PASS. Supported-runtime coverage is included in focused/component checks. |
| Prior `909db85`: `node scripts/payment-probe/ingest.mjs /run/payment/not-provided /run/payment/no-receipt.json` | Explicit missing-access path | Expected exit 2 with sanitized diagnostic and no checkout capability. |
| `git diff --check` | Patch whitespace | PASS. |

Prior `10bf32e` verification passed configured validate/component (97 total
tests, 78 payment tests) and the focused suite (78 tests). Prior `909db85`
verification passed configured validate and component (79 total
tests, 60 payment tests). Prior implementation verification at `ba8f2ed` passed
configured validate and component (63 total tests, 44 payment tests). That run encountered a shared-volume
npm ci ENOTEMPTY setup failure; it passed using an isolated volume. The current
run uses isolation from the start. Historical details remain in Git at `c17b0b7`.
Compose emits pre-existing network/volume-label warnings; those shared resources
are left untouched. Focused tests also emit Fastify's existing logging-option
deprecation. Neither is evidence about payment behavior.

This attempt also inspected exposed MCP resources and resource templates: both
were empty, and no payment runner tool or operator attachment/profile/mount was
supplied. No external payment or Kubernetes Secret operation was attempted.

No local pass establishes actual MCP correlation/idempotency/recovery, upstream
retry behavior, status/refund authentication, callback authenticity or payment
expiry. Supply the artifacts listed in [status.json](status.json) and follow the
[probe runbook](../../../scripts/payment-probe/README.md).
