# Attempt 4 — resumed component execution, 2026-12-06

**Offline fixture/component evidence only; not acceptance or Live proof.**
Docker is available in this continuation. The earlier missing-socket limitation
is historical. Pinned Node 24.11.1, PostgreSQL 17.6 and Redis 7.4.5 actually ran;
`runtime.txt` and `image-references.jsonl` record observed versions and pulled
upstream references. These are upstream images, not application release digests.

## Changes and observable contracts

- Preserved the published work through `1b4cf9d`, including both restart A/B cases
  and missing-reason/RefundAck payment negatives.
- `435f16d` adds a deterministic A/B race: a committed reprepare intent is held
  inside real fixture HTTP while another replica tries edit, consent, begin and
  reprepare. Every contender conflicts before additional HTTP/payment effects;
  the SQL order lock remains available. Releasing the request publishes B with
  no inherited consent; only fresh B consent permits one payment and stock effect.
  B's allocate request is also checked against the durable calculate result and
  original logical-order/version context, with the original key on both POSTs.
- `605e698` adds opt-in stop/start control of this private Compose Redis service.
  Only this stack supplies `COMPONENT_REDIS_CONTROL`; a configured Redis URL alone
  cannot stop a service. Cleanup restores Redis before later tests. The recovery
  assertion still requires PG attempts/keys/history/budgets to survive flush,
  limiter outage to fail closed, and expired-dialogue financial workers to run.

`source.sha256.json` identifies the final scenario/application/fixture/contract
inputs. `source-comparison.json` byte-compares all 356 inputs against the running
Compose `/workspace`. Evidence/documentation files are excluded from that source
manifest. No application, fixture implementation or frozen contract was edited.

## Executed commands

| Command / source | Actual outcome | Evidence |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate` at `1b4cf9d` | Exit 0; build/typecheck/generated contracts/schema compile | `wrapper-validate.log.gz`, `.exit` |
| `sh scripts/checks/run.sh component` at `1b4cf9d` | Exit 1; **1246 passed, 4 failed / 1250**, 56 files | `wrapper-component.log.gz`, `.exit` |
| `sh scripts/scenarios/compose.sh` at `1b4cf9d` | Exit 1; **81 passed, 3 failed / 84** | `baseline-compose.log.gz`, `.exit` |
| Draft full Compose (new race before its input correction) | Exit 1; **80 passed, 6 failed / 86**: 3 retained failures, 2 invalid test selections, 1 fixture startup failure | `draft-compose.log.gz`, `.exit` |
| Selected fixed A/B race, `vitest run tests/component/purchase.test.ts --testNamePattern 'in-flight HTTP reprepare'` in isolated copy | Exit 0; **2 passed**, 26 unrelated cases filtered | `focused-race.log.gz`, `.exit` |
| `vitest run server/src/modules/payments/payments.test.ts --testNamePattern 'authenticated read rejects mismatched'` in the same wrapper container, independent test-owned PG cluster | Exit 0; **6 passed**, 65 unrelated cases filtered; no source changes | `payment-read.log.gz`, `.exit` |
| Final `sh scripts/scenarios/compose.sh`, exact `605e698` inputs | Exit 1; **83 passed, 3 failed / 86**; component TypeScript exit 0 | `compose.log.gz`, `.exit`, source manifest/comparison |
| `node scripts/scenarios/collect.mjs /tmp/ukassa-s5-a4-service-compose.log` | Exit 0; **35** sanitized fixture observations | `observations.json` |
| `docker compose -p ukassa-component-config -f scripts/scenarios/compose.yaml config --quiet` | Exit 0; configuration only | `compose-config.txt`, `.exit` |
| `sh -n scripts/scenarios/compose.sh`; `git diff --check` | Exit 0; syntax/whitespace only | Recorded here |
| `sha256sum -c artifacts.sha256` in both evidence directories | Exit 0; artifact integrity only | Adjacent checksum lists |

The baseline wrappers and first pinned run streamed `1b4cf9d`; the final pinned
run streamed the exact files now committed at `605e698`. Validate inputs are
unchanged by the new component tests/service-control changes.

The reproducible final commands are:

```sh
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
sh scripts/scenarios/compose.sh > /tmp/ukassa-component-compose.log 2>&1
node scripts/scenarios/collect.mjs /tmp/ukassa-component-compose.log
```

Compose uses a unique project, no host ports, and disposable PG/source/control
volumes. It restarts PG on the same volume at UUID checkpoints, stops Redis only
at the explicit scenario checkpoint, and removes only its own resources on exit.
No global database/Redis reset is used. Recovery runs alone so PG restarts cannot
interrupt the other component batches. See the parent README for local commands.

## Retained blockers and boundaries

The exact supplied A/B DSL semantic validation and post-FLUSHDB limiter
non-bypass assertions remain mandatory tests. Their previously observed failures
are explained in the parent `RESULTS.md`; they are not skipped, xfailed or changed
to accepting invalid plans or a renewed limiter burst. Fixes belong to fixture/
integration and security/persistence owners, outside this assignment's paths.

The final pinned run's 78 purchase/delivery/authority/refund cases all passed.
Five recovery cases passed: both process-stop phases, both lost-A/current-B
same-volume restart races, and Redis service outage with expired-session/dialogue
cleanup. The sixth recovery case reproduced the fresh limiter burst after flush.
Both exact static DSL mapping cases reproduced `invalid_semantics`. No draft
startup failure or corrected selection-input failure occurred in this final run.
Compose logs contain explicit Redis stopped/started acknowledgements and four
actual PG container restarts; each test also checks the unchanged cluster ID.

The broad wrapper also failed the existing
`server/src/modules/payments/payments.test.ts:628` correlation-read case: the
reconciliation job was `pending`, expected `needs_retry`. The preceding assertions
that the attempt stayed pending and outbox stayed empty passed. The six-case
mismatched-read family then passed in isolation without changing source. The
cause of the broad-run discrepancy is **unresolved**; the selected pass does not
erase the failed broad run or establish suite stability. Application/test fixes
in that payment-module path are outside this task's ownership.

The broad run passed all three existing widget component suites (32 product/
conditional rendering, 14 checkout, 13 history cases). These are component
observations, not browser/viewport/keyboard or public HTTPS evidence. The broad
wrapper predates the two new race cases and service-control wiring; the final
pinned Compose run verifies those exact changes. No full-suite pass is claimed.

The typed fixture HTTP seam, explicit known-recipe pizza seed, configured 20-step
model budget, and repository-level B publication for the late-A scenario remain
as documented in the parent README. A passing fixture case cannot prove the
rejected production DSL path or real model compatibility. The new in-flight
race uses public browser prepare and MCP reprepare, with edit through the real
orders service port; it does not claim a browser-rendered flow.

A draft race initially omitted `request_item_id` from orders-service selections;
that was a test-input error, corrected using the stored scoped request policy.
A separate temporary source copy initially lacked tsconfig/migrations; those were
setup errors, never product behavioral failures. A draft full run also observed
one store-b fixture process exiting before readiness; its startup cause was not
captured and is not classified as a product regression or a proven flake.
The complete draft log is preserved. The later selected race passed on both A/B
(2 selected cases; 26 unrelated cases filtered by `--testNamePattern`). Tests were
added after implementation; no earlier product RED is claimed.

Live deepseek generation/dialogue, actual ЮKassa MCP create/status/refund and
callback authenticity, public HTTPS, Kubernetes/Helm/PVC and release acceptance
remain mandatory **not_verified**. No browser tests or `tests/e2e` were created
or run, and no production payment was created.
