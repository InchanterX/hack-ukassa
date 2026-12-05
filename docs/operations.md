# Operations

The pipeline build owns final builds, publication, registry digests and release
manifest rendering; deployment owns cluster installation. Nothing here publishes
or deploys. `deploy/images.yaml` distinguishes production/check upstream images
from app/fixtures build contexts, Dockerfiles and local source-revision refs.
Upstream version+OCI index digests were obtained from Docker Hub/MCR; the
Kubernetes tooling digest was verified on 2026-12-05. Default local refs identify
the source baseline in the inventory. Packaging builds use the current Git revision
as their local tag and OCI revision label; commit changes before recording final
evidence. Release digests remain `pending-build`, never Docker config IDs. T22/T23 repeat verification
against final source, and pipeline build supplies actual release digests.

## Docker-only checks

Use Docker Engine, Compose v2 and POSIX shell/tar utilities:

```sh
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
sh scripts/checks/render.sh
sh scripts/checks/run.sh packaging
```

The first two stream source into a pinned Node container with a temporary
workspace. The wrapper creates a separate dependency volume for each invocation
and removes it after its one-off container exits.
No host Node or daemon-visible workspace bind mount is required. Tests discover
co-located module tests through the locked Vitest configuration.

`render.sh` runs pinned Helm lint for store A/B across every internal/external
DB/Redis combination, negative mode diagnostics, overrides and double-render
drift checks. It then runs `kubectl kustomize` for base/demo and kubeconform
with strict Kubernetes 1.32.3 schemas at a fixed upstream repository commit.
Unknown fields, invalid types and unknown kinds must fail validation; missing
schemas/network errors fail rather than skip.

`packaging` runs the focused deployment/runner checks, rendering, clean builds
of both Dockerfiles, packaged imports, non-root/8080 checks, saved-layer credential
pattern/excluded-file scans, a fresh Compose stack, idempotent migrations,
UI/API/authenticated MCP and four fixture roles, verified Node/Chromium TLS,
and graceful app shutdown. A unique project isolates each invocation's network
and volumes; cleanup removes only that invocation's disposable data and preserves
the original check failure. It disables host port publication for its proxy and
streams the browser workspace, so a remote daemon is supported. Requires Compose
2.24.4+ (`!reset`/`!override`) and network access to pinned images, npm and schemas.
Credential pattern scans detect known forms and excluded files; they are not a
proof against arbitrary undisclosed secrets. Never build with real credentials.

Compose project `ukassa-check` owns its disposable network and volumes. Compose project names isolate concurrent stacks; do not reuse a production project name. PostgreSQL 17,
Redis 7.4 and fixture roles have no published ports. The check DB uses trust auth
and Redis has no password; these isolated synthetic settings never apply to the
chart. CPU/memory constraints cover every service. App starts after successful
migrations, healthy Redis and seeded fixtures. Caddy exposes only loopback
`8443`, with alias `app.ukassa.test` inside the check network; host access needs
that hostname mapped to loopback. Public origin is exactly
`https://app.ukassa.test:8443`. Copy/trust only Caddy's public root certificate;
the CA private key stays in the Caddy data volume. No TLS bypass is used.

```sh
docker compose -p ukassa-check build app store-a
docker compose -p ukassa-check up -d app proxy
# Future integration owner runs this only after supplying tests and lockfile:
docker compose -p ukassa-check --profile check run --build --rm e2e
```

The e2e service mounts the repository, including future `tests/e2e`, and runs
Playwright 1.57.0 from its digest-pinned image. The script rejects a missing
lockfile, missing/empty suite or a lockfile without matching `@playwright/test`;
it never adds dependencies to that lockfile. It installs locked dependencies,
waits up to 120s for the public CA, trusts it in Node/system/NSS, then waits up
to 120s for verified TLS and `/health/ready` before running the suite. NSS tools
are installed in the disposable runner if absent. Playwright's real nonzero
exit code (including no discovered tests) is preserved. The workspace bind mount
for this future integration interface requires the daemon to see the workspace.
This task does not create or run integration e2e tests. The packaging browser
smoke has a separate locked Playwright driver under `dev/checks/browser`; it
checks TLS/rendering and the local API, without replacing integration scenarios.
The proxy configuration is inline to work with remote daemons and is checked
against `dev/proxy/Caddyfile`. Production UI serving is included in the app image;
UI/API/MCP all use the same non-root process on port 8080.

Remove only disposable check data, explicitly:

```sh
docker compose -p ukassa-check --profile check down --volumes --remove-orphans
```

## Synthetic fixture interface

`dev/fixtures/Dockerfile` is the only fixture image; `ROLE` selects `store-a`,
`store-b`, `model` or `payment-mcp`. It prefers feature-owned
`dev/fixtures/dist/index.js` when present. Until then the owned
`dev/checks/fixture-runtime.mjs` fallback starts all four roles with seed
`ukassa-synthetic-v1` from `FIXTURE_SEED_PATH`. Compose explicitly supplies the
image's `dev/checks/fixtures-seed.json`; another synthetic JSON file may be
mounted read-only at that path. The seed includes verified ingredient lists,
stock, integer-string RUB amounts, pickup and delivery for both acceptance
requests. No credentials or real customer data are included.

Internal-only synthetic endpoints:

| Method/path | Behavior |
| --- | --- |
| GET `/health` | Role, seed ID and explicit synthetic implementation |
| GET `/__fixtures/state` | Seed copy, controlled clock, faults and effects |
| POST `/__fixtures/reset` | Restore initial seed/clock; clear faults/effects |
| POST `/__fixtures/time` | JSON `now` RFC3339 timestamp |
| POST `/__fixtures/faults` | JSON boolean flags, e.g. `outage`; control state only |
| GET `/products` (A), `/catalog` (B) | Distinct catalog wire shapes |

Feature-owned fixture sources implement model scripts, payment effects,
reservations and two-step B checkout. Their component and integration scenarios
own that behavior; packaging checks role health/runtime assets. Synthetic output
never establishes Live payment guarantees. Missing implementation uses the
explicit scaffold fallback, whose unknown/business operations return 501.

## Kubernetes configuration

The chart is the sole manifest template authority. Base uses chart defaults;
`charts/ukassa/demo-values.yaml` supplies explicit demo host/TLS/origin, local
image input, retained storage, all resources and test MCP profile/endpoint.
`deploy/overlays/demo` is a chart-generated variant with its own kustomization,
namespace `ukassa-demo`; it does not duplicate handwritten workload templates.
The `.test` hosts are placeholders: the deploy owner must provide public DNS,
verified TLS, endpoints and Secret objects before public acceptance.

```sh
sh scripts/render-deploy.sh > deploy/base/resources.yaml
sh scripts/render-deploy.sh '' demo > deploy/overlays/demo/resources.yaml
# Pipeline build substitutes its actual registry image@sha256 reference:
sh scripts/render-deploy.sh "$UKASSA_RELEASE_IMAGE" base > deploy/base/resources.yaml
sh scripts/render-deploy.sh "$UKASSA_RELEASE_IMAGE" demo > deploy/overlays/demo/resources.yaml
```

The renderer writes deterministic YAML to stdout, accepts image refs as arguments
and uses pinned Helm without daemon bind mounts. Re-render both derivatives after
chart changes; do not hand-edit them. Run `sh scripts/checks/render.sh` before
handoff. Operator install/upgrade commands after namespace, Secret,
TLS and backup provisioning are `helm upgrade --install ukassa charts/ukassa
--namespace ukassa-demo --create-namespace -f charts/ukassa/demo-values.yaml
--set-string image="$UKASSA_RELEASE_IMAGE" --wait --timeout 5m`. Run Helm through
the same pinned tooling in Docker if no host Helm is available. Inspect rollout,
health and existing claim identity; never use uninstall/volume deletion as an
upgrade or recovery method. Back up PostgreSQL before an upgrade and verify
restore separately. Retain is not a backup.

All Secret references are configurable names; `deploy/secrets.yaml` contains
only names/keys, never Secret objects or values:

| Setting | App environment / Secret key |
| --- | --- |
| `store.secret` | `STORE_API_TOKEN` / `api-token` |
| `model.secret` | `MODEL_API_KEY` / `api-key` |
| `payment.secret` | `PAYMENT_MCP_TOKEN` / `mcp-token` |
| `operatorSecret` | `OPERATOR_PASSWORD_HASH` / `password-hash` |
| `postgres.secret` | `PGPASSWORD` / `password` |
| `redis.secret` | `REDIS_PASSWORD` / `password` |
| `tlsSecret` | Ingress TLS / `tls.crt`, `tls.key` |

Passwords are assembled into connection URLs by the image's runtime bootstrap
using URL encoding. PostgreSQL database names containing `?`, `#`, CR or LF
are rejected because the pg URL parser cannot preserve them. Internal Redis quotes/escapes its stdin configuration;
password CR/LF is rejected rather than interpreted as config. Passwords never
appear as literal manifest values or Redis CLI arguments. Migrations receive
only PostgreSQL credentials; app receives the six relevant existing Secrets.
Secret rotations require an operator rollout restart. No real credentials belong
in source, inventory, values, image layers, frontend or logs.

`values.yaml` documents defaults; `values.schema.json` rejects unsupported modes,
unknown fields, invalid types, insecure origins and invalid ports. Required
merged defaults remain available when a partial override file is supplied.
Only `store.mode=openapi_autogenerate`, `widget.embedding.mode=same_origin` and
`payment.profile=test` are supported. ConfigMap environment is the interface for
later app modules; rendering a setting alone is not proof a feature consumes it.

| Values | Runtime configuration |
| --- | --- |
| `publicOrigin`, `ports.app` | `PUBLIC_ORIGIN`, `PORT` |
| `store.url/openapiUrl/docsUrl/allowlist/mode` | `STORE_URL`, `STORE_OPENAPI_URL`, `STORE_DOCS_URL`, JSON `STORE_ALLOWLIST`, `STORE_MODE` |
| `widget.embedding.mode` | `WIDGET_EMBEDDING_MODE` |
| `model.url/name`, `payment.url/profile` | `MODEL_URL`, `MODEL_NAME`, `PAYMENT_MCP_URL`, `PAYMENT_PROFILE` |
| `retention.sessionSeconds/dialogueSeconds/reservationSeconds` | `SESSION_TTL_SECONDS`, `DIALOGUE_RETENTION_SECONDS`, `RESERVATION_TTL_SECONDS` |
| `retention.financialSeconds/paymentSeconds` | `FINANCIAL_RETENTION_SECONDS`, `PAYMENT_RETENTION_SECONDS` (0 disables expiry; financial/job deletion stays disabled in first release) |
| `limits.*`, `tariff.*` | Input/context/turn/session bounds, rate/burst and explicit USD tariff; default tariff 0 means unconfigured |
| `features.storeEnabled/paymentsEnabled` | `STORE_ENABLED`, `PAYMENTS_ENABLED` |
| `postgres.*`, `redis.*` | PG host/port/user/database and Redis host/port/password, encoded to `DATABASE_URL`/`REDIS_URL` at startup |

For external DB/Redis set the respective `internal: false`, reachable host,
port and existing Secret name. Internal workload/Service/PVC are then omitted.
Configure external TLS/network policy separately for the selected provider;
the current scaffold connection bootstrap uses PostgreSQL/Redis default client
transport. No DB/Redis ports are publicly exposed by the chart. App defaults:
8080, Service 80→8080, Ingress HTTPS443. `ports`, `probes` and each workload's
`resources` are configurable. PostgreSQL has retained 10Gi ReadWriteOnce storage,
configurable size/StorageClass; Redis is disposable with no persistent volume.

App startup/liveness `/health/live` and readiness `/health/ready` check only
local process/dependencies. PostgreSQL uses pg_isready, Redis authenticated PING.
Probe defaults: startup period 2s/failure 60, readiness 5s/3, liveness 10s/3;
all timeouts 2s. Requests→limits: app and PG 250m/256Mi→1000m/1Gi,
Redis 100m/64Mi→500m/256Mi, migration 100m/128Mi→500m/256Mi. These are initial
estimates, not load measurements. The same-image migration init waits for DB
(up to `migrationWaitSeconds`, default 120), then existing ordered SQL migrations
serialize with PostgreSQL advisory lock; failure blocks the app. No DB hook runs
before internal PG is available. Compose app waits for migration exit 0.

## Secrets, upgrades and recovery

Before installation, the deploy owner provisions namespace, storage class,
DNS/TLS and each inventory Secret through the operator's approved secret
mechanism. Supply values through that mechanism, never CLI literals, chart
values or committed YAML. Secret names and required keys above are the complete
interface; a missing Secret/key blocks pods. Rotate credentials in the external
Secret objects, then restart the app (and the relevant internal DB/cache workload
when its credential changes). Keep old/new credentials compatible during rollout.

For external services, use an operator-owned override file with
`postgres.internal: false`, `postgres.host`, `postgres.secret`, and/or
`redis.internal: false`, `redis.host`, `redis.secret`. Configure `ports.postgres`
and `ports.redis` for those endpoints. Database/user and network access must exist
before migration init starts. Never flip a live internal database to an empty
external endpoint as an upgrade; migrate/verify data and backups first.

Before upgrading, record the Helm revision, release image and PostgreSQL claim
identity. Take a consistent PostgreSQL backup (including schema, finances,
outbox/reconciliation jobs and installation configuration) to protected storage
and verify it can be restored. Apply the pipeline-provided image using the same
`helm upgrade --install ... --wait` command above. Check init completion,
`kubectl rollout status deployment/ukassa-app`, `/health/ready`, the unchanged
claim UID and application state. App replicas run the same advisory-locked
migrations; never bypass a failed migration to force readiness. A chart/image
rollback does not undo SQL migrations: verify backward schema compatibility
before `helm rollback`.

For recovery, stop application writers/workers, preserve the current claim and
backups, and restore into a separate database/claim first. Verify migration
history, financial attempts, paid versions and pending jobs before pointing the
installation at it. Reconcile unresolved external effects before allowing new
checkout; a database restore cannot undo provider effects. Reattach the retained
`data-ukassa-postgresql-0` claim when reinstalling the same StatefulSet identity;
inspect its namespace, storage class and UID before proceeding. Never delete or
replace a production claim to repair a failed upgrade. Redis can start empty;
it is never the authority for finances or jobs.

Session (86400s), dialogue (30 days) and requested reservation (7200s) retention
are independent. Financial retention defaults to 0; automatic financial and
unfinished-job deletion stays disabled in the first release. Backup retention is
an operator policy independent of those application settings. Deleting a guest
session must not stop financial reconciliation. Destructive Compose cleanup
above is exclusively for disposable synthetic projects; it never applies to
production data or retained Kubernetes PVCs.

## S5 verification ownership

| Artifacts | T22 packaging | T23 integrated local evidence |
| --- | --- | --- |
| Dockerfile/app image | Clean build, production deps, inventory, layers/client secret scan | UI/API/MCP, migrate, non-root/8080, SIGTERM/drain, leases |
| dev/fixtures/Dockerfile/fixture image | Clean build, all roles, seed/control interface, inventory, secret scan | Deterministic reset/time/fault effects and A/B business behavior |
| Compose/Caddy/check/e2e images and scripts | Config, image inventory, dependency/resource/TLS/CA contracts, missing-suite/lock failures | Clean startup/cleanup, CA trust/health and real runner exit code |
| Chart and generated base/demo | Lint, schema/modes, A/B/all internal/external combinations, kustomize, strict Kubernetes schema, double-render drift, ports/probes/resources/storage/Secret refs | Install/upgrade, same PVC/recovery, dependency readiness, concurrent migrations |
| Inventories, renderer, proxy/check helpers | Every FROM/image/ref accounted for; real immutable upstream digests; names/keys only; eventual release image input | Compare runtime and rendered references after final build |

Only actual runs count as evidence. Integration owns `tests/e2e`, pipeline build
owns final publication/digests, deploy owns rollout, and public/Live evidence is
separate. Packaging verifies disposable local TLS in Node and Chromium; no cluster
install/upgrade, recovery, public TLS or integration e2e is claimed here.

## Recorded local packaging verification

On 2026-12-05, `sh scripts/checks/run.sh packaging` completed with **exit 0**
against committed source `aa392d2aa70f972634a177ce10e1bafbdf0247d3`, using Docker
Engine 28.5.2 and Compose 5.8.1. This was an executed check, independent of Live
payment prerequisites. The local app and fixture image tags used that full source
revision, and their OCI revision labels matched it.

| Observed check | Result |
| --- | --- |
| Focused packaging contracts, including failing missing-lockfile/missing-suite/empty-suite cases | 9 files, 19 tests passed |
| Helm A/B and all internal/external PostgreSQL/Redis combinations, invalid mode diagnostics and render drift | Passed |
| Base/demo kustomize, double renders and strict Kubernetes 1.32.3 schemas | Each 8 valid resources, 0 invalid, 0 errors, 0 skipped; validator negative cases passed |
| Both Dockerfiles built without cache; packaged imports, non-root/8080 and revision labels | Passed |
| Saved-layer credential pattern and excluded-file scans, including client assets | Passed: app 13 layers, fixtures 11 layers |
| Fresh Compose dependencies, migration completion and idempotent migration rerun | Passed |
| UI/assets, API/session, authenticated MCP and four fixture roles | Passed; checkout explicitly unavailable |
| Verified Node/Chromium TLS, rendered UI and same-origin API | Passed |
| Graceful app shutdown and disposable cleanup | Exit 0; project container/volume/network queries returned no resources |

The execution log was `/tmp/ukassa-packaging-attempt3.log` on the check host;
this temporary path is not a portable release artifact. `validate` also exited 0
on the same source. Repeat packaging after integrated feature changes (T23).
Integration e2e, pipeline publication/registry digests, deployment and mandatory
Live/public acceptance retain their separate owners and evidence requirements.

On 2026-12-05, verification was repeated against source
`3d1110b93ee52b03ef64cde43738f79bfc065bcb`. Compose configuration and
`validate` passed; `component` passed 48 files and 1,086 tests. Packaging
passed the 19 focused tests, Helm and strict Kubernetes checks, clean builds,
image imports and credential-pattern scans, isolated stack health, migration
rerun and UI/API/MCP/four fixture role checks. It exited nonzero at the browser
TLS phase because the Docker daemon timed out connecting to `mcr.microsoft.com`.
Node/Chromium TLS and graceful shutdown were therefore not verified in this run;
repeat the complete packaging command when the pinned Playwright image is
available. The earlier successful run above remains evidence only for its
specified source revision.

The continuation on 2026-12-05 completed `sh scripts/checks/run.sh packaging`
with **exit 0** against source
`24fb2617f8a265dec898dd85bca04eaed509b3c2`, using Docker Engine 29.1.3 and
Compose 5.8.0. The pinned Playwright pull succeeded, clearing the earlier
registry connectivity limitation. All 19 focused tests, Helm A/B/dependency
combinations, strict schemas/drift, clean image builds/imports/non-root/8080/
revision checks, layer scans, isolated stack health/migrations, UI/API/MCP and
four fixture roles passed. Node rejected the CA before trust was installed,
then passed verified HTTPS readiness; Chromium passed verified TLS, UI rendering
and the same-origin API. Graceful app shutdown exited 0, and post-cleanup project
queries found no containers, volumes or networks. Checkout remained explicitly
unavailable; this is independent packaging evidence.

On that same source, `validate` exited 0, but **component exited 1**: 47 files /
1,085 tests passed and the agent consent case failed at
`server/src/modules/agent/dialogue.test.ts:187`, with only a decline decision
instead of decline followed by confirm. That case passed in isolation. A whole
dialogue-file rerun exited 1 with 74 passed / 1 failed at line 453: Buy returned
`completed` instead of `stopped` / `composition_ambiguous` for an unresolved
soup/bread request. The cause is unproven, and these feature-owned failures remain
unresolved; no application code, assertion, seed or timeout was changed.

[Portable verification evidence](../dev/checks/verification/attempt2/README.md)
contains complete lossless stdout/stderr archives, source/tool versions,
checksums and actual exit codes, including the failures. The continuation commits
add evidence/documentation only. T23 still repeats packaging after integrated
feature changes; integration e2e, final build/push/registry digests, deployment
and mandatory Live/public acceptance retain their separate owners.
