# Deployment and checks v1

## Artifact responsibilities

S4 T01 создаёт минимальный Compose check bootstrap и locked workspace/types/
build/module seams. T02 расширяет check bootstrap и создаёт каждый scaffold ниже,
S5 T22 завершает независимую упаковку, T23 после feature-модулей пересобирает
final images и проверяет каждый artifact повторно. T20 — health/runtime,
T24 — external/recovery evidence. Это S4/S5 задачи, не planning/release stages.
Все упомянутые deployment файлы — будущие артефакты, сейчас не реализуются.

| Артефакт | S4 scaffold | S5 implementation и observable check |
| --- | --- | --- |
| Dockerfile | Multi-stage npm ci server/UI, один Node 24 non-root runtime, EXPOSE 8080, app/migrate команды, no secrets. | Чистая сборка стадий, UI/API/MCP и миграции тем же image, non-root/port, SIGTERM/drain, lease release/expiry, no secrets в слоях/client bundle. |
| dev/fixtures/Dockerfile | Один test-only image для store-a/store-b/model/payment-mcp, locked deps. | Build и health/run каждой роли, seed/reset/fault/time controls, one-step A/two-step B. Results labeled fixture. |
| compose.yaml, dev/proxy/Caddyfile, dev/checks/** | app, migrations, PG, Redis, обе stores, model/payment stubs, HTTPS Caddy, checks и check-profile e2e; runner из готового pinned image. | compose config и clean up без host runtime, dependencies health/completion; verified TLS/local CA в Node/browser, deterministic reset, missing tests/lockfile failure. Настоящие tests/e2e запускает следующий блок. |
| charts/ukassa/** | Chart.yaml, values.yaml/schema, app Deployment/Service/Ingress/ConfigMap; DB StatefulSet/PVC/Service; Redis Deployment/Service; init migration. | helm lint/template A/B и все internal/external DB/Redis комбинации; unsupported enums отказ с field/allowed value; install/upgrade/smoke на предоставленном кластере, данные и readiness. |
| deploy/images.yaml | Inventory app/fixtures, каждый Node build/runtime base, PG/Redis/Caddy/Playwright/check tool images; role/environment/version/digest. | Каждый FROM/image ref Dockerfile/compose/chart/base/demo учтён. Нет latest/floating refs/fictional digest. App/fixtures actual build/release digest, pinned external image run, все roles health. |
| deploy/base/**, scripts/render-deploy.sh | Chart-generated app/Service/Ingress/ConfigMap, PG/PVC, Redis и Secret refs, kustomization.yaml; фиксированные render args/values. | Двойной render даёт zero diff; kubectl kustomize deploy/base, strict Kubernetes schema validation по выбранной версии. Chart единственный template authority. |
| deploy/overlays/demo/** | kustomization и patches namespace/public HTTPS host/TLS/origin/app digest/storage/resources/test MCP profile. | kustomize/schema, host/TLS/PUBLIC_ORIGIN и ports/probes/PVC/Secret refs совпадают, smoke при предоставленном окружении. Production overlay не включает stubs/fixtures. |
| deploy/secrets.yaml | Inventory только name/keys по таблице ниже. | Каждый Secret ref chart/base/demo соответствует inventory, нет data/stringData/values/credential-shaped examples. Реальные secrets/TLS создаёт оператор. |
| scripts/checks/**, docs/operations.md | Docker/Compose host entrypoints, check command dispatch, render/build/package validation interface и инструкции. | Команды реально выполняют pinned checks, не подавляют missing tests/errors; exit code сохраняется. Описаны config/secrets/install/upgrade/recovery/cleanup, external evidence limits. |

Третий Dockerfile не нужен. Любой дополнительно необходимый Dockerfile/image
требует S4 scaffold, S5 build/run и inventory; нельзя добавить image вне учёта.
Node/dependency patches закрепляются lockfile, upstream images — digest с точной
версией. Не выдумывать digest до сборки. Публикацию в registry делает оператор. Для app/fixtures фиксируется OCI
manifest digest из reproducible build/export, а не local Docker image/config ID;
OCI artifact можно получить без push. При публикации оператор сохраняет этот
manifest/digest; публичная проверка ожидает доступный образ с тем же digest.

## Ports, probes, storage and resources

| Сервис | Порты | Данные, readiness и requests → limits |
| --- | --- | --- |
| App | 0.0.0.0:8080, ClusterIP 80→8080, ingress HTTPS443→80 | Startup/liveness GET /health/live (процесс); readiness GET /health/ready (PG/schema, local modules, Redis limiter). 250m/256Mi → 1000m/1Gi. |
| PostgreSQL17 | 5432, только internal/ClusterIP | StatefulSet, PVC 10Gi default, configurable StorageClass/size, keep/Retain при upgrade/uninstall, повторное использование claim. Все probes pg_isready с user/database. 250m/256Mi → 1000m/1Gi. |
| Redis7.4 | 6379, только internal/ClusterIP | Ephemeral cache, authenticated PING во всех probes, пароль secret env/file без печати/литерала в args. 100m/64Mi → 500m/256Mi. |
| Migration init/compose one-shot | Только DB network | Тот же app image, ждёт PG, SQL advisory lock; exit0 только schema ready. 100m/128Mi → 500m/256Mi. |
| Fixture роли | Каждая 8080 только check network | /health, seed/reset/time/faults. 100m/64Mi → 500m/256Mi на роль. |
| Caddy check | 8443 HTTPS, app.ukassa.test alias | Verified TLS health; local CA. 50m/32Mi → 250m/128Mi. |
| e2e/check runner | Нет public listener | One-shot checks, health/completion deps. e2e 500m/512Mi → 2000m/2Gi, checks 250m/256Mi → 1000m/1Gi. |

App/PG/Redis defaults configurable: startup period2s/failureThreshold60,
readiness period5s/failure3, liveness period10s/failure3, timeout2s.
App probes не вызывают модель/store/payment. Outage DB/Redis снимает readiness,
не вызывает каскадный app liveness restart; восстановление возвращает ready.
Resources — initial defaults, без заявления о load measurements; compose имеет
CPU/memory constraints тоже. У каждого workload включая init есть resources.

InitContainer каждой app replica ожидает DB, migrations сериализуются advisory
lock; нет pre-install hook до появления внутренней DB. Миграции discover по
упорядоченным SQL files, incremental compatibility при upgrade. Compose app
зависит от service_completed_successfully migrations. При external DB/Redis
внутренние workload/Service/PVC соответствующей зависимости не создаются.
DB/Redis не публикуются наружу; Retain не заменяет operator backup.

Values документируют store URL/auth refs/allowlists/OpenAPI/docs/mode,
widget.embedding.mode, model endpoint/name/key ref, PUBLIC_ORIGIN, test payment MCP
profile/auth refs, DB/Redis internal/external, limits/tariff, session/dialogue/
reservation/payment/financial retention, features, image, ports/probes/resources/
storage. JSON schema enum только openapi_autogenerate/same_origin, никакого fallback.

## Names and keys only

Будущий deploy/secrets.yaml — inventory, не Kubernetes Secret:

| name | keys |
| --- | --- |
| ukassa-store | api-token |
| ukassa-model | api-key |
| ukassa-yookassa | mcp-token |
| ukassa-operator | password-hash |
| ukassa-postgresql | password |
| ukassa-redis | password |
| ukassa-tls | tls.crt, tls.key |

Имена/existingSecret refs configurable. Дополнительный notification verification
key только если фактический MCP контракт его требует; не предполагать подпись.
Нет secret data/stringData/values, plaintext примеров или credential-shaped
строк в committed artifacts. API URL/PUBLIC_ORIGIN/model/DB user/name не секретны.
TLS/private key, registry, cluster/bootstrap/storage/DNS/Live access — оператор.

## Reproducible check interface

Tasks defaults.check_env.kind=host запускает **только Docker Engine + Compose v2**
и POSIX scripts. Это управляющий слой; все компиляции/component/SQL/schema/render
checks выполняются pinned Compose `checks` service или pinned tool containers,
без host Node/Python/DB/browser. Не нужен Docker socket внутри browser runner.
Scaffold T01 предоставляет минимальные команды defaults/checks service; T02 расширяет их:

- `sh scripts/checks/run.sh validate`: schema/type/build проверки реально
  присутствующих модулей (scaffold заглушки явно unavailable, не fake results).
- `sh scripts/checks/run.sh component`: component/PG-инварианты поставленных
  модулей; отсутствие ожидаемых по модулю tests — ошибка, не silent pass.
- `sh scripts/checks/run.sh packaging`: отдельная T22 проверка Dockerfile/image
  inventory/Helm/kustomize/schema/drift/secret refs. Не global до готовности T22.

T01 заранее задаёт workspace scripts и зависимости (Fastify, React/Vite, MCP SDK,
SQL/Redis clients, validation/canonical JSON, Argon2id, test/build tooling),
workspace package manifests/lockfile единственный владелец. T02 использует их,
не редактирует root manifests. Feature component tests co-located в owned module;
shared contract fixtures/check harness scaffold, tests/e2e не трогать.

Непустой tasks.defaults.e2e — CheckCommand name `e2e`, cmd:

```sh
docker compose -p ukassa-check --profile check run --build --rm e2e
```

Compose project ukassa-check содержит app/migrations/PG/Redis/A/B/model stub/
payment MCP stub/Caddy/checks/e2e, isolated network/volumes. HTTPS origin
https://app.ukassa.test:8443 и alias proxy. CA создаётся только для disposable
check; runner/Node/browser trust public certificate, private CA key не передаётся
runner. Не применять ignoreHTTPSErrors/NODE_TLS_REJECT_UNAUTHORIZED=0.
Health/completion + CA readiness обязательны. Synthetic seed/reset/time/faults
включают missing media/attributes/history, flag off, price/reservation drift,
ответ потерян после эффекта, provider/store outage/missed callbacks.

Runner pinned Playwright image, package version совпадает lockfile; mounts
созданные следующим блоком tests/e2e, ставит deps по lockfile в контейнере,
возвращает test exit code. Missing directory/empty suite/missing lockfile —
понятная nonzero error. Последующий блок пишет/запускает e2e; T02/T22/T23 проверяют
окружение/runner contract, не создают фальшивый e2e. A/B меняют config/activated
plan, не app digest. Browser artifacts/redacted logs вне production data.

Только disposable volumes удаляет отдельная команда:
`docker compose -p ukassa-check --profile check down --volumes --remove-orphans`.
Не применять к production/PVC и не скрывать реальный check exit code cleanup-ом.

## Verification evidence

docs/evidence/release.md: R01–R36 + шесть исходных групп, каждый результат
pass/fail/blocked/not_verified, command/environment/app digest/plan tuple/source.
Fixtures, Live generation/dialogue, actual payment MCP и public HTTPS release
отдельны. Redacted A/B protocol/HTTP traces, payment correlation/Money/status и
store ack, DB counters/stock counts/lease recovery, stdout redaction обязательны.
При Loki проверить collection/search; если Loki нет, applicability отмечена,
stdout всё равно проверяется. Отдельный Loki не разворачивается.

T24 с provided environment проверяет install/upgrade и публичную guest session
через TLS (cookie/Origin/forwarded), оба stores одним chart/image, restart process
и PG на том же PVC, Redis flush, unknown/lost replies, late paid/requires_review,
partial/full external refunds и missed notifications. Если внешние зависимости
недоступны — blocked/not_verified, не pass и не замена local stub. Без registry/
cluster/secret нельзя обещать release. Browser suite evidence добавит отдельный
интеграционный блок после этого DAG, без S6 задачи здесь.
