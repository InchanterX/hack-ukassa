# Operations scaffold

This is not release or deployment evidence. The pipeline build owns image build,
push, registry digests and final manifest rendering; deployment owns cluster
installation. `deploy/images.yaml` records local source-revision references and
pending release digests. Upstream version tags are not registry digests: pin and
verify the real registry manifest digests in T22 before release.

## Local checks

Use Docker Engine and Compose v2: `sh scripts/checks/run.sh validate` and
`sh scripts/checks/run.sh component`. Vitest discovers co-located tests.
`packaging` is reserved for T22 and deliberately fails until implemented.
`docker compose -p ukassa-check --profile check run --build --rm e2e` is a
future-suite interface, not evidence that e2e exists. It requires a lockfile
pinning @playwright/test 1.57.0, a nonempty tests/e2e directory and healthy
services. The browser receives only the disposable public local CA certificate.
Only disposable check data may be removed with `docker compose -p ukassa-check
--profile check down --volumes --remove-orphans`.

Fixtures, infrastructure readiness and synthetic seed/reset controls belong to
feature tasks; currently they are not implemented. Compose's unauthenticated DB
and Redis are isolated disposable test services, never use these settings in a
cluster. No external ports are published for those services.

## Kubernetes

`sh scripts/render-deploy.sh [release-image-ref]` renders chart YAML to stdout
using a pinned Helm tool version. `deploy/base` is the default chart rendering;
the demo overlay supplies a namespace. Re-render and review after value changes;
T22 owns drift, schema and exhaustive artifact checks. Provide Secret objects and
TLS externally using the names and keys in `deploy/secrets.yaml`; that file is an
inventory, not deployable secrets. Passwords must be URL-safe and Redis passwords
must contain no whitespace or Redis config metacharacters until proper secret
encoding is implemented. No real credentials belong in the repository.

Chart settings expose app image/origin/host/TLS, store mode and URL, widget mode,
model endpoint/name, test payment profile, existing Secret names, DB/Redis
internal flags and external hosts, retention, storage and resources. Only
`openapi_autogenerate`, `same_origin`, and test payment profile are supported.
External DB/Redis must be provisioned, reachable and use the referenced secrets;
set their internal flags false. App 8080 is Service 80 and ingress HTTPS 443;
DB 5432 and Redis 6379 remain internal. PostgreSQL uses a 10Gi retained claim;
retention is not a backup. Configure StorageClass as needed and test restore
before production. Redis is ephemeral.

Probes: app live/startup `/health/live`, readiness `/health/ready`; DB uses
pg_isready and Redis authenticated PING. Startup period 2s/failure 60, readiness
5s/3, liveness 10s/3, timeout 2s. Requests/limits are app and PG
250m/256Mi to 1000m/1Gi, Redis 100m/64Mi to 500m/256Mi, migration
100m/128Mi to 500m/256Mi. These are initial estimates, not load measurements.
The init container runs the app image's advisory-locked ordered SQL migrations;
failed migrations prevent app startup. Back up the DB before upgrade, retain the
claim and verify restoration separately. Install/upgrade, concurrent migration,
TLS and recovery have not been exercised here.

## S5 verification ownership

| Artifacts | T22 packaging | T23 integrated local evidence |
| --- | --- | --- |
| Dockerfile and app image | clean build, dependencies, inventory, secret/layer scan | runtime UI/API, migration, non-root, shutdown |
| dev/fixtures/Dockerfile and fixture image | clean build, inventory, secret scan | four roles, deterministic seed/reset and faults |
| Compose, Caddy, checks and e2e runner images | config, image inventory, dependency and TLS/CA contract | health, clean startup/cleanup, trust and missing-suite failure |
| Helm chart and generated base/demo manifests | lint, schema/enums, external combinations, drift, secret refs, every image | install/upgrade, PVC, probes, migration concurrency and recovery |
| image and secret inventories | verify all references and names/keys, real immutable digests, no secret values | compare built images and rendered deployment refs |

Unverified scaffolds are not passes. T22/T23 must address uncovered config,
resource limits and fixture interfaces before claiming the corresponding checks.
