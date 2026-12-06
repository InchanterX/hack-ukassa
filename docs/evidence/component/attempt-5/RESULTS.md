# Attempt 5 — checkpoint repairs and repeated component execution

**Offline real-PG/fixture HTTP/MCP evidence only; not Live or acceptance.**
Published work through `0723d68` and the Musician snapshot `945e40e` is preserved.
No application, fixture implementation, contract or forbidden path was changed.
No browser or `tests/e2e` was created/run. No push/remotes/config/delegation.

## Changes and source identity

`23ec478` hardens the disposable checkout process: arm IPC before announcing
insertion, bound checkpoint waits, report only fixed safe failure stages, and
assert created/undispatched versus unknown/dispatched, original HTTP key/
correlation/Money and actual SIGKILL. This retains both no-second-create and
same-cluster restart requirements.

The first pinned execution exposed another one-second poll timeout in the A tab
case (`purchase.test.ts:74`, zero observed barrier arrivals). `f509be1` gives HTTP
barrier arrivals an explicit five-second bound. Only the deliberately held tab
scenario uses a 15-second checkout deadline, with unconditional release and
request cleanup. Lost-reply scenarios retain their two-second deadline. No
state, payload, forbidden-effect or limiter/mapping assertion was removed.

The Compose runner now accepts explicit `all|tabs|crash` selections. Default `all`
still runs every batch after failures. Selection and `complete_matrix` are printed;
unknown arguments fail before a stack starts. Focused passes are not full passes.

`source.sha256.json` identifies final `f509be1` inputs. The baseline manifest
identifies `23ec478`, used by both configured wrappers and the first Compose run.
Each running scenario/broad container was byte-compared against its 356 inputs.
Evidence/documentation are outside those source manifests. Node 24.11.1, PG17.6,
Redis7.4.5 on linux/arm64 were observed in both pinned runs. Upstream image refs
are pinned in `compose.yaml`; they are not app release digests.

## Executed commands

| Command / source | Actual outcome | Evidence |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate`, `23ec478` | Exit 0; build/typecheck/generated contracts/schema compile | `validate.log.gz`, `validate.exit` |
| `sh scripts/checks/run.sh component`, `23ec478` | Running; no final result yet | Full log/true exit being captured |
| `sh scripts/scenarios/compose.sh`, `23ec478` | Exit 1; **82 passed, 4 failed / 86**; component tsc exit 0 | `baseline-compose.log.gz`, `.exit` |
| `sh scripts/scenarios/compose.sh tabs`, `f509be1` | Exit 0; **2 passed**, 26 unrelated cases explicitly filtered; component tsc exit 0 | Focused log/exit being collected |
| `sh scripts/scenarios/compose.sh`, `f509be1` | Running; no final result yet | Full log/true exit being captured |
| Invalid selection, host and inside runner | Both exit 2 with usage; no test batch started | Diagnostic logs/exits being collected |

Tests were added/adjusted after implementation. No prior product behavioral RED
is claimed. The first run's tab failure is retained, not replaced by its later
focused pass. Its failure was the checkpoint assertion before any pending-result
assertion; the underlying scheduling delay was not measured.

## Retained product failures and limits

- Exact supplied A/B fixture plans fail production DSL semantic validation.
  `mapping.test.ts` still requires valid reports. Fixture/DSL owners must align
  actual wire guarantees and mappings with the normalized schema before HTTP.
- Redis FLUSHDB grants an exhausted principal a fresh limiter burst.
  `recovery.test.ts` still requires rejection. Security/persistence owners must
  preserve limit authority across cache loss; PG financial/budget persistence
  does not establish that the rate limiter cannot be bypassed.

These implementation fixes are outside this task's file ownership. Typed fixture
HTTP transport is explicitly substituted in the financial scenarios, so its
passes cannot prove the rejected production DSL path. Known-recipe pizza seed,
20-step fixture model budget and repository-level B publication/confirmation in
late-A tests retain the limitations documented in the parent README.

The first pinned recovery batch passed before/after-effect SIGKILL, both A/B
late-A/current-B restart races and cleanup with Redis actually stopped. Its four
PG restarts retained cluster identity, attempts/keys/history and one provider/
stock effect. Financial workers ran after session/dialogue cleanup. The failed
flush limiter assertion remains a separate requirement.

Mandatory Live model generation/dialogue, actual ЮKassa MCP create/status/refund/
authenticity, public HTTPS and cluster Helm/PVC/release evidence remain
**not_verified**. No fixture/component result closes those requirements.
