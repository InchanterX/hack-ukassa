# S5 offline component failure matrix

The latest continuation is [attempt-5/RESULTS.md](attempt-5/RESULTS.md).
The earlier pinned execution remains in [attempt-4/RESULTS.md](attempt-4/RESULTS.md).
Root-level logs and metadata retain the first local run; its missing-Docker
limitation is historical.

These are **offline fixture/component observations, never Live proof**. No browser
or `tests/e2e` is created or run. Real model compatibility, actual ЮKassa MCP
create/status/refund/authenticity mapping, public HTTPS, Helm/PVC cluster execution
and final release acceptance remain mandatory later work (`not_verified`).

## Reproduction and reset

Configured checks (unaltered):

```sh
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
```

The component command discovers `tests/component/*.test.ts` automatically. With
Node 24.11.1, lockfile dependencies, PostgreSQL 17 tools and a real Redis installed:

```sh
npm ci
npm exec tsc -- -p tests/component/tsconfig.json
npm exec vitest run tests/component
```

Tests create private PostgreSQL schemas/clusters, fixture state directories and
child processes; cleanup runs on failure too. Do not configure production/shared
databases. Default local PG restart owns only a `testDatabase()` cluster. Setting
`PERSISTENCE_TEST_DATABASE_URL`/`DATABASE_URL` prohibits direct `pg_ctl`; use the
orchestrated Compose command for its restart handshake. `COMPONENT_REDIS_URL`
must name an isolated disposable Redis database: the recovery scenario flushes it.
Unconfigured Redis is an owned local process. Alpine checks bootstrap PG17/Redis
packages; their resolved versions are not claimed to be the pinned Compose ones.

Pinned Node 24.11.1, PostgreSQL 17.6 and Redis 7.4.5 image digests are in
`scripts/scenarios/compose.yaml` (same upstream refs as the root Compose).
Run the private scenario stack, including actual container restarts on its same
named PostgreSQL volume:

```sh
sh scripts/scenarios/compose.sh > /tmp/ukassa-component-compose.log 2>&1
node scripts/scenarios/collect.mjs /tmp/ukassa-component-compose.log
```

For focused diagnosis in the same pinned stack (these selections do not run the
complete matrix):

```sh
sh scripts/scenarios/compose.sh tabs
sh scripts/scenarios/compose.sh crash
```

`tabs` selects the two A/B insert-before-I/O/tab replay cases; `crash` selects
the two before/after-effect SIGKILL cases and still orchestrates real PG restarts.
The runner records the selection and `complete_matrix` explicitly. The default
`all` runs every batch and propagates mapping/limiter failures. Unknown selections
exit 2 before creating a stack. Focused passes do not erase a failed full run.

The runner streams source instead of mounting the checkout, uses a unique project,
starts no public ports, and removes only its own containers/volumes on exit.
Recovery runs separately so PG restarts cannot disrupt other test batches. The
host driver observes a UUID checkpoint, restarts PostgreSQL, waits for readiness,
and acknowledges it; the test checks the unchanged PG system identifier and saved
financial IDs/history. The same private driver stops the Redis service at an
explicit outage checkpoint and restarts it during scenario cleanup. Financial
reconciliation/delivery complete while that service is stopped. A Redis URL alone
never enables service control: only this stack supplies `COMPONENT_REDIS_CONTROL`.
A rerun starts clean; no global Docker/Redis/PG reset is used.
All waits are bounded condition/checkpoint waits. No Docker socket enters a container.
The script propagates failed batches; a prepared command is not execution evidence.
The driver streams complete scenario log lines during execution and flushes remaining
diagnostics on failure or SIGTERM while preserving the original exit status. Its
stub-Docker probe establishes control flow only, not real service execution.
The tabs scenario uses a 15-second checkout deadline to coordinate its deliberately
held HTTP request, with a five-second barrier arrival bound and unconditional
release. Lost-reply scenarios retain their separate two-second checkout deadline.
The disposable crash process arms IPC before announcing insertion; fixed failure
stages and 15-second checkpoints distinguish insertion/dispatch/transport failures
without serializing exceptions or credentials. DB states, original payment fields
and actual SIGKILL are asserted on the relevant sides of dispatch.

## Test boundaries and limitations

The supplied `dev/fixtures/data/store-{a,b}.plan.json` **do not pass production
DSL validation** against their exact supplied OpenAPI. `mapping.test.ts` asserts
that requirement and currently fails. It is not skipped or marked expected-failure.
The other scenario files explicitly use `fixture-transport.ts`, a typed HTTP seam
in place of DSL execution/selection. It retains the real `PostgresOrdersPolicy`,
durable step/intent fencing and real session/store/agent/orders/payment/refund/
outbox modules, with real PostgreSQL and fixture HTTP/MCP. Its passing results
cannot establish production DSL integration success. Existing executor/integration
module tests remain separate evidence; no original source/schema/assertion was
weakened to hide this integration failure. This task cannot repair application or
fixture implementation outside its owned paths.

The successful pizza case uses an independent explicit flour/water recipe seed;
the original supplied opaque `тесто` seed is separately required to deny checkout
with `composition_unknown`. The request text, expected quantities and independent
110000/150000 RUB-minor totals are unchanged. Extra misleading catalogue candidates
require configured `TURN_MAX_STEPS=20` for these scenarios; default-12 success is
not claimed. The model fixture is scripted over real HTTP and is not a Live model.

The late-A/current-B scenario publishes B through the real repository interface
without touching reserve A; its confirmation is a repository guard check, not
proof of a publicly prepared B card. The ordinary agent edit scenario exercises
public current-card consent invalidation. The financial barrier still denies B
and reserve-A reprepare before HTTP, and late settlement keeps current B/paid A.
`recovery.test.ts` additionally repeats that repository-level A/B timeline across
an actual PostgreSQL restart on the same Compose volume, then races independent
tab begins, replica reconciliation and outbox delivery. It asserts the unchanged
cluster identity, immutable attempt/event payload and one provider/stock effect.

Redis flush also exposes a retained failing no-bypass assertion: an exhausted
bucket is reset to a fresh burst. PG financial barriers and model budgets survive;
that passing evidence does not make the rate-limit requirement pass. See
`RESULTS.md` for exact commands, counts, retained failures and environment limits.

## Observable contracts

| Requirements | Executable scenario | Assertions / plausible fault detected |
| --- | --- | --- |
| R09 + MCP authority | `authority.test.ts`: issuance, all five official SDK calls, expiry/revoke/logout, foreign IDs/Origin/operator | Required readable token/expiry/scope, request password writeOnly; SHA-256-only storage, no re-read/log token; initialize/list/call reauthenticate. Forged authority cannot reach store HTTP. |
| R12, R17–R18 | `authority.test.ts`, `purchase.test.ts` | Both requests traverse agent/store/orders, change products/quantities/budget/fulfillment, exact fee-inclusive totals; unknown/overbudget, separate consent/decline/stale/price drift/reserve expiry forbid create. Reload preserves structured history. |
| R19–R21, R24–R25 | `purchase.test.ts` | Commit attempt/key/correlation/Money/job before MCP; independent SQL NOWAIT lock proves no network transaction. Tabs/replicas share one attempt/effect. Synthetic create uses official HTTP MCP; real R24 remains not_verified. Fake/mismatched callback cannot settle; outbox-insert fault rolls success back atomically. |
| R17–R20, R29 | `purchase.test.ts`: in-flight reprepare | A real store HTTP barrier holds committed reprepare intent while another replica tries edit/confirm/begin/reprepare. All conflict without additional HTTP or attempts. After release B needs fresh consent and produces one payment/stock effect. |
| R20, R25, R27, R29 | `purchase.test.ts`: lost A/current B/late A | Unknown A, reserve-A reprepare conflict before HTTP, confirm B/barrier, replica/reconcile races, fixture restart; current B, paid/event/reserve A, one provider and stock effect. Late expired reserve preserves paid success and delivered/requires_review. |
| R19, R21, R23, R26 | `delivery.test.ts` A/B matrix | fulfilled+committed confirms existing reserve once; cannot_fulfill+released/expired+reason terminates delivered/review with succeeded/paid A. Preseen event already_processed, outage/lost ack retry same event/payload. Malformed/foreign/contradictory ack, missing refusal reason and RefundAck supplied for payment never confirm. Inventory/HTTP/DB counters distinguish delivery and stock effects. |
| R23 | `delivery.test.ts`: lease expiry | Same event reclaimed with higher token; old ack/retry rejected, deduplicated store effect once. |
| R22, R28 | `refunds.test.ts` A/B | External full/partial, missed callbacks, concurrent scans, duplicates and overcap; real PG serializes excessive writers. RefundAck delivers without committing purchase reserve; immutable refund payload/IDs remain paid A. |
| R20, R29 | `recovery.test.ts` | SIGKILL checkout before/after effect; immediate real PG restart uses same cluster/data. Attempts/keys/history retained; no recovery create. Redis flush retains PG attempts/history/usage; shared limiter/outage fails closed; expired session/dialogue cleanup leaves financial delivery/reconciliation running. |
| Production fixture integration prerequisite | `mapping.test.ts` | Exact static A/B plans must pass real DSL validation; retained failing regression exposes invalid request/output semantics instead of claiming full integration. |

`component-evidence` log records contain only synthetic state aliases, exact Money,
status/outcome, DB/HTTP/stock counters and boolean identity comparisons. The collector
rejects credential/cookie/URL fields. Full test stdout is retained separately; the
summary does not convert a failing test, setup failure or missing environment into
pass. Tests were added after implementation; no prior behavioral RED is claimed.
