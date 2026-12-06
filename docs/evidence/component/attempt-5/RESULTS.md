# Attempt 5 — checkpoint repairs and resumed execution

**Offline real-PG/fixture HTTP/MCP evidence only; not Live or acceptance.**
Published work through `83b8a32` is preserved. The conductor feedback checked
`0723d68`, before the checkpoint/timeout repairs below. No application, fixture
implementation or contract was changed. No browser or `tests/e2e` was created/run.
No push/remotes/config/delegation.

## Changes and source identity

`23ec478` arms crash-process IPC before announcing insertion, bounds checkpoint
waits and reports only fixed safe failure stages. The test asserts
created/undispatched versus unknown/dispatched, original HTTP key/correlation/Money,
actual SIGKILL and no second create across same-cluster PG restart.

`f509be1` gives held HTTP barrier arrivals explicit five-second bounds. The tabs
scenario uses a 15-second checkout deadline and unconditional release/request
cleanup; lost-reply scenarios retain their two-second deadline. Compose accepts
explicit `all|tabs|crash` selections and reports `complete_matrix`; default `all`
still runs every batch after failures. Unknown arguments fail before stack startup.
No state, payload, forbidden-effect, limiter or mapping assertion was weakened.

`e81f9c7` streams complete Compose log lines while scenarios run and preserves
remaining diagnostics, including a partial final line, after failure or SIGTERM.
A temporary stub-Docker driver probe verified output before runner exit,
exactly-once diagnostics, project cleanup and true exit 7/143 propagation. This
is **script control-flow evidence**, not Docker/PostgreSQL execution evidence;
see `resumed-driver-probe.json`. It does not explain the earlier broad-check 143.

Historical `baseline-source.sha256.json` identifies `23ec478`; `source.sha256.json`
identifies `f509be1`. Their running containers were compared against 356 inputs.
`runtime.json`/`image-references.json` belong to historical pinned Compose runs:
Node24.11.1/PG17.6/Redis7.4.5 on linux/arm64. Upstream image refs are not app digests.

The resumed session has **no Docker socket**. Local checks used a fresh `npm ci`
and an isolated source snapshot with Node24.11.1, real PG17.12 and Redis8.0.2 on
linux/x86_64 (`resumed-runtime.json`). These runs are not pinned Compose proof.
`resumed-source.sha256.json` identifies validation input `83b8a32`;
`resumed-final-source.sha256.json` identifies matrix/broad input `e81f9c7`.
The latter compares all 415 tracked non-evidence inputs with zero differences.
The corrected broad snapshot additionally includes the tracked test dependency
`docs/evidence/integration/live-runner.mjs`; `resumed-broad-source*.json` compares
all 416 inputs without changing any source bytes.
The earlier snapshot comparison intentionally shows the one subsequent driver
edit; application, fixture, contract and test inputs are identical between them.
Build/generation stayed in the disposable snapshot, outside the owned checkout.

## Executed commands

| Command / source | Actual outcome | Evidence |
| --- | --- | --- |
| Historical `sh scripts/checks/run.sh validate`, `23ec478` | Exit 0; build/typecheck/generated contracts/schema compile | `validate.log.gz`, `validate.exit` |
| Historical `sh scripts/checks/run.sh component`, `23ec478` | No completed log/exit was saved; **outcome unknown** | Only source comparison remains; no pass inferred |
| Historical `sh scripts/scenarios/compose.sh`, `23ec478` | Exit 1; **82 passed, 4 failed / 86**; component tsc exit 0 | `baseline-compose.log.gz`, `.exit` |
| Historical `sh scripts/scenarios/compose.sh tabs`, `f509be1` | Exit 0; **2 passed**, 26 unrelated cases explicitly filtered; tsc exit 0 | `tabs.log.gz`, `.exit` |
| Historical full Compose, `f509be1` | No completed log/exit was saved; **outcome unknown** | Source comparison alone is not a test result |
| Historical invalid selection, host/inside runner | Both exit 2 with usage; no test batch started | `invalid-selection.exit`, `invalid-inside-selection.exit` |
| Resumed configured `sh scripts/checks/run.sh validate` and `component` | Each exit 1 **before checks**: missing Docker socket | `resumed-wrapper-{validate,component}.log.gz`, `.exit` |
| Resumed `sh scripts/scenarios/compose.sh` | Exit 1 **before services**: missing Docker socket | `resumed-compose.log.gz`, `.exit` |
| Resumed `docker compose -p ukassa-component-config -f scripts/scenarios/compose.yaml config --quiet` | Exit 0; static configuration only | `resumed-compose-config.log.gz`, `.exit` |
| Local `npm run validate`, `83b8a32` isolated snapshot | Exit 0; generated contracts, build/typecheck/schema compile | `resumed-validate.log.gz`, `.exit` |
| Local `node scripts/scenarios/inside-compose.mjs all`, `e81f9c7` snapshot | Exit 1; **83 passed, 3 failed / 86**; component tsc exit 0 | `resumed-matrix.log.gz`, `.exit` |
| Draft local `npm run component`, initial snapshot | Exit 1; **1186 passed, 10 failed, 56 setup-skipped / 1252**, 1 unhandled error; snapshot omission and other setup/timeout failures | `resumed-draft-component.log.gz`, `.exit` |
| Corrected local `npm run component -- --maxWorkers=1`, `e81f9c7` + exact restored runner dependency | Exit 1; **1249 passed, 3 failed / 1252**, 56 files; no skipped cases or unhandled errors | `resumed-component-serial.log.gz`, `.exit`, `resumed-component-summary.json` |
| Collector on local matrix stdout | Exit 0; **35** sanitized fixture observations | `resumed-observations.json` |
| `sh -n scripts/scenarios/compose.sh`; driver probe | Exit 0; syntax plus failure/TERM log control-flow only | `resumed-driver-probe.json` |

Tests were added/adjusted after implementation. No prior product behavioral RED
is claimed. Historical baseline A-tab checkpoint failure remains in its full log;
its focused pass does not erase it. That failure occurred before the pending-result
assertion; the underlying scheduling delay was not measured. The baseline recovery
batch passed both SIGKILL phases, A/B late-A restart races and cleanup with Redis
actually stopped; four PG restarts retained cluster identity, IDs/history and one
provider/stock effect. Its flush-limiter failure remains separate.

The resumed matrix passed all 78 purchase/delivery/authority/refund cases and five
recovery cases. All four **local PG process restarts** retained cluster identity,
original attempt/key/correlation/history, current B/paid A/event+reserve A and one
provider/stock effect. Local outage kills the owned Redis process; financial
workers completed after session/dialogue cleanup. These observations do not add
new evidence of container-volume or Kubernetes PVC restarts.

The draft broad snapshot omitted `docs/evidence/integration/live-runner.mjs`,
causing two ENOENT setup errors in existing integration-runner tests. That is a
snapshot mistake, not product behavioral RED. The same run also had failed initdb
commands in delivery/refund/outbox/shutdown setup (56 cases could not run), two
five-second dialogue timeouts, an existing fixture-barrier poll failure with an
unhandled socket rejection, and an orders-policy allocation assertion failure.
The initdb errors retained no detailed cause; concurrency/resource contention is
not proven. All failures remain in the full draft log. Restoring the exact tracked
runner script and scheduling the corrected diagnostic run with one worker changes
no application/test source, assertion or timeout. A later serial result cannot
erase this failed default-scheduling run or establish default-suite stability.

The corrected serial suite executed every case: 54 files passed, two failed;
only the original A/B mapping and post-flush limiter assertions failed. The
previously setup-blocked and other previously failing cases passed with one
worker. This does not classify the default-run discrepancies as proven flakes
or establish the default configured check's stability. That check still requires
an actual Docker-enabled rerun; its current local wrapper stopped before tests.

All nine resumed stdout artifacts were scanned for bearer values, opaque session
values and Authorization header fields: zero matching patterns
(`resumed-log-scan.json`). This is a bounded pattern scan, not proof of absence of
all possible secrets. The collector retained 35 sanitized fixture observations.
Adjacent `artifacts.sha256` lists bind the saved evidence; commands and true exits
are retained even for setup failures. Source comparisons passed after execution.

## Retained product failures and limits

1. Exact supplied A/B fixture plans fail production DSL semantic validation.
   `tests/component/mapping.test.ts:11` still requires valid reports and both fail
   with `invalid_semantics`. Fixture/integration owners must align wire guarantees
   and mappings with the normalized schema before HTTP. A's catalogue output
   constraints and B's non-guaranteed search field, plus both plans' request
   constraints, remain unproven. Passing typed HTTP seam scenarios cannot prove
   the rejected production DSL path.
2. Redis FLUSHDB grants an exhausted principal a fresh limiter burst.
   `tests/component/recovery.test.ts` still requires rejection and fails.
   `server/src/platform/security/limiter.ts` restores a missing bucket to full
   capacity. Security/persistence owners must preserve limit authority/recovery
   across cache loss. PG attempts, history and model budgets surviving do not
   establish that the limiter cannot be bypassed.

Both fixes are outside this task's file ownership. Neither assertion was skipped,
xfailed or changed to accept the defect. The typed HTTP seam, known-recipe pizza
seed, 20-step fixture model budget and repository-level B publication/confirmation
in late-A cases remain disclosed in the parent README.

Reproduce/reset using the parent README's configured wrappers or private pinned
Compose command. The private stack removes only its own containers/volumes; local
runs use isolated PG clusters/schemas, Redis processes and fixture directories.
No global reset or shared-service stop is authorized by a URL alone.

Mandatory Live model generation/dialogue, actual ЮKassa MCP create/status/refund/
authenticity, public HTTPS and cluster Helm/PVC/release evidence remain
**not_verified**. No fixture/component result closes those requirements.
