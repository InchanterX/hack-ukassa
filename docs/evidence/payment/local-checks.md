# Local payment boundary checks — not real MCP evidence

Recorded 2026-12-03. Implementation revision:
`ba8f2edb7a29074306972c4dc10649c62debde0c`.
These checks validate local code and deliberate fake seams. No real provider
bundle/endpoint/runner/profile/credential mount was supplied and no external
payment was attempted. T03 remains open, T16 blocked and R04 a blocker.

| Executed command | Scope | Actual outcome |
| --- | --- | --- |
| `npx vitest run server/src/modules/payment-provider` | Focused provider/evidence regressions, host Node 22 | PASS: 2 files, 44 tests. Authoritative supported-runtime result is below. |
| `npx tsc -p server/tsconfig.json --noEmit` | Server types | PASS. |
| `node --check scripts/payment-probe/<file>.mjs` for probe, runner, bundle, seal, redact, ingest | Script syntax | PASS for all six entrypoints/helpers. |
| `sh scripts/checks/run.sh validate` | Configured pinned Node 24.11.1 check image; all workspaces build/typecheck and schema compilation | PASS, exit 0. First run passed on `0280e3b`; final implementation rerun passed with isolated dependency-volume override. |
| `sh scripts/checks/run.sh component` | Same configured Node 24 check environment, repository component suite | PASS, exit 0: 10 files, 63 tests, including 44 owned payment tests. Final Vitest start 2026-12-03T21:13:47Z, duration 24.51s. |
| `node scripts/payment-probe/ingest.mjs /run/payment/not-provided /run/payment/no-receipt.json` | Explicit missing-access path | Expected exit 2 with sanitized missing-artifact diagnostic and no checkout capability. |
| `node scripts/payment-probe/probe.mjs` | Missing explicit runner profile/mount | Expected exit 2; no network or no-effect claim. |
| `git diff --check` | Patch whitespace | PASS. |

Tests were added with/after implementation; no preimplementation behavioral RED
is claimed. They exercise these faults and forbidden effects:

- Money precision/coercion/overflow/unknown currency; changed persisted arguments;
  mismatched correlation/provider IDs/Money/status; invalid expiry calendar;
  unsafe payment schemes/hosts/userinfo/ports; no raw sensitive validation errors.
- Missing evidence yields no create network effect, no verified callback snapshot,
  no complete refund result and no `failed_to_create` inference. Registering the
  unavailable provider preserves independent application liveness.
- Redaction covers credentials/cookies/signatures/token fields, embedded JSON and
  sensitive URLs while preserving IDs/keys/Money/status; repeated redaction is
  stable and known-secret overlap with correlation fails.
- Bundle integrity, receipt mismatch, direct-API/fixture-origin profiles,
  missing properties, unsafe paths/symlinks and unmanifested attachments fail.
  Recomputed hashes cannot conceal contradictory referenced values, a second
  effect, different-key “conflict”, mismatched wire input or accepted fake callback.
- Probe canonical binding rejects changed same-key input before the fake network.
  The fetch boundary records response discard, blocks an implicit second tool
  POST, rejects uninspectable POST bodies/target escapes and forces redirect refusal.
- Even structurally complete synthetic unit input returns only
  `complete_for_mapping_review`, `checkout:false`; it is never live evidence.

Environment failures and limits are separate from behavioral outcomes. Initial
host `npm ci --ignore-scripts` failed EBADENGINE because host Node is 22 and the
repository requires 24. Local dependencies were installed using the command-only
`--engine-strict=false` override; no npm config/manifest was changed. Supported
runtime verification used the repository's pinned check image.

After an initial passing validate/component run (61 tests before the last two
regressions), a final repeat stopped during shared-volume `npm ci` with
`ENOTEMPTY` for `/workspace/node_modules/@types/lodash` (exit 217), before tests.
The successful final retry used the unchanged check dispatch with a temporary
`COMPOSE_FILE` override changing only `volumes.check_node_modules.name` to a
unique task-owned volume. It ran validate then component serially and cleaned up
that volume and temporary override. Shared dependencies/resources were not removed.
Existing Compose network/volume-label warnings and Fastify's logging-option
deprecation were emitted; final commands exited 0.

No local pass establishes actual MCP correlation/idempotency/recovery, upstream
retry behavior, status/refund authentication, callback authenticity or payment
expiry. Supply the artifacts listed in [status.json](status.json) and follow the
[probe runbook](../../../scripts/payment-probe/README.md).
