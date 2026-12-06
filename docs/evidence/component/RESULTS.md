# Executed results — 2026-12-06

This is the historical local run. The resumed task's actual pinned Compose and
Docker-wrapper results are in [attempt-4/RESULTS.md](attempt-4/RESULTS.md).

**Partial offline verification; not acceptance.** Real local PostgreSQL 17.12,
Redis 8.0.2 and Node 24.11.1 were used. The pinned Compose PG17.6/Redis7.4.5
run remains blocked by the absent Docker daemon socket. All Live and cluster/PVC
requirements remain `not_verified`; no production payment was created.

| Executed command | Actual outcome | Evidence |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate` | Exit 1 before checks: missing Docker socket | `wrapper-validate.txt`, `.exit` |
| `sh scripts/checks/run.sh component` | Exit 1 before checks: missing Docker socket | `wrapper-component.txt`, `.exit` |
| `npm run validate` in isolated source copy | Exit 0: generated contracts, build/typecheck and schema validation | `validate.log.gz`, `.exit` |
| `npm exec tsc -- -p tests/component/tsconfig.json` | Exit 0: component harness/tests typecheck | `typecheck.log.gz`, `.exit` |
| `npm run component` in isolated source copy | Exit 1: 56 files; **1241 passed, 3 failed / 1244 tests** | `component.log.gz`, `.exit` |
| `npm exec vitest run tests/component` | Exit 1: **75 passed, 3 failed / 78 tests**; 27 sanitized observations | `focused.log.gz`, `.exit`, `observations.json` |
| `docker compose -p ukassa-component-config -f scripts/scenarios/compose.yaml config --quiet` | Exit 0: static Compose configuration only | `compose-config.txt`, `.exit` |
| `sh scripts/scenarios/compose.sh` | Exit 1 before services: missing Docker socket | `compose-attempt.txt`, `.exit` |
| `sh -n scripts/scenarios/compose.sh` | Exit 0: shell syntax only | Recorded here; no runtime claim |

Dependencies were reused from an existing isolated installation with an identical
lockfile. Build/generation ran under `/tmp/ukassa-s5-check`; no generated files in
the owned checkout were changed. `source.sha256.json` binds the final scenario and
application/fixture/contract inputs, byte-compared with that isolated copy.
The broad run used test code at `07dc4e3`; subsequent changes only improve Compose
cleanup and print sanitized evidence directly to stdout. Final focused code is
`c2c8773`. These source SHAs are not registry digests or Live evidence.

## Retained failures requiring other owners

1. **Production fixture DSL integration is blocked for both A and B.**
   `tests/component/mapping.test.ts:11` validates the exact supplied static plan,
   exact OpenAPI and reviewed synthetic operation policy through `validatePlan`.
   Both return `valid:false` with `invalid_semantics`. For example, an unbounded
   normalized `get_product.product_id` is mapped into an HTTP ID schema capped at
   256 characters; A's catalogue array has no guaranteed normalized maxItems 100;
   B's search output also references a field not guaranteed by the source schema.
   Prepare/cancel/event/history input mappings also fail semantic proof. The
   reachable production executor cannot execute these plans, so the passing typed
   transport scenarios do **not** close the production integration criterion.
   Smallest corrective action: the fixture/integration owner must align its
   actual wire guarantees, OpenAPI and plan mappings with the frozen normalized
   contract, then rerun the unchanged mapping assertion. No source/schema is
   relaxed by this task.

2. **Redis loss resets the distributed rate-limit bucket.**
   `tests/component/recovery.test.ts` consumes a one-token bucket, verifies that
   a replica is denied, flushes only its disposable Redis database, then requires
   the same replica/principal to remain denied. It is allowed instead. The run
   takes milliseconds, excluding a legitimate one-minute refill. The Lua bucket
   in `server/src/platform/security/limiter.ts` defaults an absent key to full
   capacity. This violates this task's explicit no-limiter-bypass-after-flush
   requirement. Financial PG barriers/IDs/history and PG model budgets still
   survive; this is a rate-limit reset, not evidence of duplicate payment.
   Smallest corrective action belongs to the security/persistence owner: retain
   the required limit authority/recovery behavior across Redis loss, then rerun.

Tests were added after implementation. Early runs exposed test setup/expectation
errors (missing model tariffs, YAML alias parsing limit, fixture query budget,
lease fixture constraints and `pg_ctl start` options); these were corrected before
the final runs. They are not represented as historical product behavioral RED.
The two retained causes above were observed against unchanged application/fixture
code; none is silently skipped, xfailed or converted to a passing expectation.

## Scope of passing component evidence

The new scenarios exercise real PG locks/barriers, atomic payment/event rollback,
HTTP/MCP insert-before-I/O, lost replies, typed A/B business outcomes and per-item
stock counters, external refunds/cap races, credential/session expiry/revoke,
authoritative reload, process kills before/after effect and same-cluster PG
restarts. Redis PG-budget retention and fail-closed outage are distinct from the
failing post-flush rate-limit requirement. Local outage kills the scenario-owned
Redis process; configured Compose uses a disconnected client link instead of
stopping a service supplied via environment.

The known-recipe seed, configured 20-step model budget, static typed transport seam
and repository-level B publication are explicitly described in `README.md`.
No rendered widget, Live model, real ЮKassa MCP, public HTTPS or Kubernetes PVC
behavior is inferred from this evidence. Conductor retains review and acceptance.
