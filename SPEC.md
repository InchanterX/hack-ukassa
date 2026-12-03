# ukassa — спецификация первого выпуска

## Basis

Проект `ukassa`, режим `new_project`, исходный checkout
`5680a85cca3c2026cd0f38d11dbd29f90782e0a8`. Авторитетны
[requirements.yaml](requirements.yaml), [brief](brief/01_product.md),
[scope](brief/02_scope.md), [PLAN.md](PLAN.md) и [DECISIONS.md](DECISIONS.md).
Все R01–R36 обязательны; четыре sealed answers revision 5 от
`2026-12-03T07:13:52.741585Z` сохраняются без нового интервью.

Этот результат адресно согласует существующие спецификацию, контракты и DAG.
Приложение, deployment, Live-проверки и тесты ещё не реализованы.
Исторические стадии S1–S5 описывают предметную последовательность решения.
Для текущего исполнительского контракта `tasks.yaml` использует **S4 scaffold**
и **S5 implementation**: ранняя проверка MCP, безопасность, интеграция,
покупка и проверка упаковки являются S5-задачами. Отдельных planning/release
стадий и S6 нет. Последующий явный интеграционный блок пишет и запускает
`tests/e2e`; ни одна задача этого DAG не владеет этим каталогом.

## Product

Самостоятельное Helm-приложение: светлый адаптивный виджет магазина, backend,
операторский интерфейс, PostgreSQL и Redis. UI/API работают под одним публичным
HTTPS origin. Backend публикует нормализованный MCP магазина и вызывает
отдельный платёжный MCP ЮKassa. Один chart и app digest подключают разные
OpenAPI A/B без пересборки. Один магазин на установку, store ID присутствует
в данных, кеше и авторизации.

Ассистент извлекает состав, количества, бюджет и поддерживаемое получение из
текущего запроса покупателя, проверяет по данным магазина и уточняет только
обязательные недостающие условия. Пицца/два кваса/pickup/1200 RUB — приёмочный
fixture, не постоянная policy. Второй fixture: «Два овощных супа без сельдерея
и три морса, доставка, до 1800 ₽». Он требует проверки состава, 2 супа/3 морса,
delivery и подтверждённого итога с доставкой ≤180000 копеек RUB, без подстановки
товаров/получения первого примера. Меняются все четыре параметра (R12).

Исходный приёмочный запрос: «Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и
по квасу каждому. Самовывоз.» Агент получает актуальный состав из магазина,
выбирает проверенную пиццу и ровно два кваса, передаёт pickup, уточняет только
обязательное. Магазин подтверждает позиции, итог ≤120000 копеек RUB и резерв.
Нельзя определять состав по названию или знаниям модели. Если состав неизвестен,
подходящей корзины нет, бюджет превышен, интеграция не активна или резерв
не действует, backend исключает оплату и сообщает конкретную причину.

«Купи» запускает подготовку. Карточка строится из сохранённой версии;
отдельная кнопка «Подтвердить» или однозначный ответ о текущей карточке сохраняет
согласие владельца с этой версией. Неоднозначный ответ требует уточнения.
«Не подтверждать» не создаёт платёж. Любое изменение отменяет старое согласие.
После повторной проверки магазина backend сохраняет попытку до сети и получает
проверенную ссылку «Оплатить в ЮKassa» настоящим MCP create_payment.

Достоверный финансовый успех, paid_version исходной попытки и outbox фиксируются атомарно. До подтверждения
магазина: «Оплата получена, оформление заказа завершается». Worker доставляет
тот же event_id; processed/already_processed подтверждает доставку. Только
явный fulfilled+committed оплаченной версии даёт paid_confirmed и завершает
существующий резерв без второго списания остатков. cannot_fulfill с reason и
released/expired даёт delivered/requires_review, сохраняя succeeded/paid_version;
outage/lost ack требует retry. Reload восстанавливает историю/корзину/статусы.
Потерянный ответ означает unknown, блокирует новый платёж и отмену до сверки;
UI: «Проверяем результат операции. Статус обновится после подтверждения».
Поздняя неисполняемая оплата сохраняется с requires_review, доступным сотруднику.
Внешние полные/частичные возвраты обнаруживаются, сверяются и доставляются
магазину; агент не создаёт возврат.

## Architecture

TypeScript, Node.js 24 LTS, Fastify, React/Vite; npm workspaces `server`, `web`,
`dev/fixtures`, один корневой package-lock.json. Точные совместимые patch versions
и upstream image refs закрепляются в scaffold/implementation. Финальные
app/fixtures registry digests выдаёт штатный build-блок; до него используются
явные локальные source-revision refs, без фиктивных digest. Одна non-root
production image обслуживает UI/API/MCP на 8080;
worker работает в каждой replica этого модульного монолита. PostgreSQL 17 —
источник истины; Redis 7.4 — допускающий потерю кеш и distributed limiter.

| Граница / будущие файлы | Владелец и эффект |
| --- | --- |
| `server/src/app.ts`, `config.ts`, `contracts/**`, `platform/**` | Scaffold связывает плагины, конфигурацию, контракты, логгер; persistence владеет SQL, health — только локальными зависимостями. |
| `modules/sessions`, `platform/security` | Principal, cookie, origin, ownership, MCP credentials, retention, безопасный доступ к истории. |
| `modules/operator` | Отдельный локальный login по Argon2id hash из Secret; отдельная cookie. |
| `modules/model` | Настраиваемый OpenAI-совместимый HTTP клиент deepseek-chat, structured output/tool calling; секрет остаётся на сервере. |
| `modules/plan`, `modules/executor`, `modules/integration` | DSL validation, разрешённый HTTP, кандидаты/активация/health capabilities. Авторизация магазина подставляется сервером. |
| `modules/store`, `modules/mcp` | Пять нормализованных owner-bound инструментов поверх активного плана, временные результаты по ID. |
| `modules/agent`, `modules/orders` | Ограниченный ход модели, проверенные выбранные снимки, корзина/версии/согласие/резерв. |
| `modules/payment-provider`, `modules/payments`, `modules/refunds` | Проверенный внешний MCP, попытки, доверенный финансовый результат, внешние возвраты. |
| `modules/outbox`, `modules/reconciliation` | Durable PostgreSQL jobs/leases, повторы/доставка, unknown/status/refund сверка независимо от гостевой сессии. |
| `web/src/widget`, `web/src/operator` | UI потребляет серверный контракт; не определяет деньги, права или финансовые переходы. |
| `dev/fixtures/src/**` | Синтетические роли A/B/model/payment, детерминированные часы и сбои. Не Live-доказательство. |

SQL migrations обнаруживаются по упорядоченным именам; файлы `001_*` принадлежат
persistence-задаче. Публичные TS-типы генерируются scaffold из contracts,
не редактируются feature-задачами. Bootstrap заранее регистрирует типизированные
плагины всех перечисленных модулей; feature-задача заменяет заглушку внутри
своего каталога, не правит app.ts, root manifests или соседние модули.
Заглушки возвращают явный unavailable, не ложный успех. Только T01 обновляет
общие manifests/lockfile и dependency surface. Начальный check bootstrap T01
последовательно расширяется T02/T22/T23; остальные packaging paths создаёт T02
и дорабатывают T22/T23 без параллельного ownership.

## Contracts

Нормативные контракты этого раунда находятся в `contracts/`, их индекс —
[contracts/README.md](contracts/README.md). Они определяют wire-данные,
ошибки, права, состояния, побочные эффекты и проверки совместимости.
Исторические будущие пути `docs/contracts/*` из PLAN.md не создают вторую
нормативную копию. `docs/contracts/payment-observed.md` будет лишь фактической
привязкой неизвестного пока внешнего MCP к этому внутреннему контракту.

- [browser-api.yaml](contracts/browser-api.yaml): browser/operator HTTP,
  сессии, ошибки, точные запросы и результаты. `/mcp` — стандартный MCP HTTP,
  не альтернативный REST tools/list.
- [store-tools.schema.json](contracts/store-tools.schema.json) и
  [store-mcp.md](contracts/store-mcp.md): пять tools, деньги, внешние ID,
  результаты и A/B последовательности.
- [integration-plan.schema.json](contracts/integration-plan.schema.json) и
  [integration.md](contracts/integration.md): ограниченный DSL, проверки,
  активация/отклонение/drift.
- [state.md](contracts/state.md): PostgreSQL/FK/индексы, переходы, транзакции,
  retention, ownership, резерв, outbox и восстановление.
- [payment-mcp.md](contracts/payment-mcp.md): обязательный фактический probe,
  внутренние интерфейсы адаптера и границы доверия. Внешняя схема не выдумывается.
- [ui-agent.md](contracts/ui-agent.md): диалог/лимиты/UI и optional-data поведение.
- [deployment.md](contracts/deployment.md): каждый Dockerfile/image/manifest,
  порты/probes/PVC/secret inventory и воспроизводимый check.

## Security

Гостевая и отдельная операторская cookie Secure/HttpOnly/SameSite=Lax,
непрозрачные IDs, только host cookie без Domain; токены хранятся хешами.
Все cookie-мутации, включая создание сессии/login/выдачу MCP credentials,
проверяют точный настроенный HTTPS PUBLIC_ORIGIN. Чужой/отсутствующий Origin
даёт отказ, клиентские Forwarded/X-Forwarded-* доверие не меняют.
MCP bearer отдельно ограничен владельцем/store/сроком; нельзя назначить себе
чужой principal. Provider callback имеет отдельный фактически доказанный контракт.
Same-origin выдача возвращает обязательные одноразовые token/expires_at/scope;
response token не writeOnly, request OperatorLogin.password остаётся writeOnly.
В БД только хеш, token не логируется и повторно не читается. Штатный HTTP MCP
клиент выполняет initialize/list/call в scope владельца; после expiry/revoke
credential либо сессии получает отказ. Cookie не заменяет bearer (R09).
Проверка владельца обязательна для dialogue/result/cart/order/attempt/refund.
Гостевая cookie никогда не даёт операторских прав; SSO не добавляется (Q2).

OpenAPI/docs/model/store responses недоверенны. Генератор возвращает данные,
не код. Валидатор до эффекта проверяет схему/типы/маршруты/поля/ссылки/лимиты/
mutation bindings. Ограничены fetch OpenAPI/docs/$ref и executor destination,
DNS/IP, размер, время, редиректы. Infrastructure metadata запрещены, внутренний
адрес допустим только явно разрешённый интегратором. Сервер инжектирует auth;
URL/секрет/заголовки авторизации не приходят от модели. Внешние тексты/ссылки/
изображения безопасно отображаются, HTML модели не исполняется.

## Financial invariants

Деньги — BIGINT minor units + явная валюта; wire JSON использует целые
десятичные строки. Decimal strings разбираются точно; binary floating point
не участвует в финансовых решениях. Внешние ID не изменяются.

Каждая immutable version связана с logical_order_id. local_order_id — wire-имя
того же серверного ID; current_version_id и nullable paid_version_id раздельны.
Attempt хранит logical_order_id и исходный order_version_id, связанные FK.
Partial unique index на payment_attempts(logical_order_id) для
created/pending/unknown/succeeded запрещает второй create по всем версиям и
replicas. Succeeded сохраняет барьер, включая refund. Самостоятельная новая
покупка требует нового logical order ID и отдельного согласия; сервер не выдаёт
ID для обхода барьера. Новая попытка того же заказа только после доказанного
canceled/failed_to_create и полной проверки версии/согласия/резерва.

Edit/reprepare/confirm/begin/settlement используют общий guard: lock logical
order, затем attempt/дочерние записи. Edit/confirm B не удаляют attempt A,
не меняют сумму/key и не переносят оплату. Reprepare, меняющий/освобождающий
резерв A при барьере, получает state_conflict до изменяющего HTTP. Durable
mutating intent сохраняется под тем же lock; begin запрещён до его завершения,
если он затрагивает проверяемую версию/резерв. Проверяются связь version/intent
с logical order и revision/fencing позднего ответа. Network I/O вне SQL locks.

Begin делает get_order вне SQL, затем под guard повторяет owner/current consent/
fingerprint/состав/Money/store version/expires_at/barrier/intent проверки.
Commit attempt/key/correlation/исходной версии предшествует MCP I/O.
Timeout/crash означает unknown; SDK/proxy/worker не повторяют create вне
доказанного безопасного контракта. Неполная выборка не доказывает отсутствие
создания, равная сумма не доказывает корреляцию. Reconciliation не создаёт платёж.

Только достоверные provider ID/correlation/amount/currency/status меняют деньги.
Frontend, redirect, текст модели и покупателя не подтверждают успех. Проверка
callbacks не предполагает наличие подписи; фактический MCP может потребовать
аутентифицированное server-to-server чтение. В одной транзакции: verified
succeeded + paid_version_id=attempt.order_version_id + paid_pending_business +
immutable outbox исходной версии. Settlement берёт logical-order lock, затем
attempt lock; current=B не меняется при late success A. Worker с lease/fencing
доставляет тот же event_id/payload, сверяет event/version/reservation; delivered
по валидному processed/already_processed. Ack и state transitions атомарны.
Типизированные outcomes и их schema/mapping едины по state.md:

| Наблюдение по оплаченной версии | Доставка | Оплата / заказ / резерв |
| --- | --- | --- |
| fulfilled + committed | delivered | succeeded / paid_confirmed / committed существующего резерва, без второго stock effect. |
| cannot_fulfill + released либо expired + reason | delivered, терминально | succeeded / requires_review, paid_version сохранена; решение сотрудника. |
| Outage/timeout/lost ack/нет решения | needs_retry / сверка | succeeded / paid_pending_business, прежние event_id/payload, без фиктивного отказа. |
| Неполный/противоречивый outcome, чужой event/version | Ошибка контракта, сверка/разбор | Не переводить в paid_confirmed/committed, не стирать успех. |

Свободный order_status не заменяет fulfillment_outcome. Mapping реального API
обязателен; недоказуемый outcome приостанавливает зависимое действие. Terminal
cannot_fulfill не повторяется бесконечно. RefundAck завершает только refund
delivery и не подтверждает исполнение покупки.
Refund success + refund outbox тоже атомарны, ID unique, payment row lock
ограничивает сумму successful refunds суммой списания.

Отдельные state machines order/attempt/reservation/refund/delivery перечислены
в state.md. Поздняя оплата не стирается истечением резерва. Unknown сначала
сверяется; отмена освобождает только достоверно неоплаченный резерв.
Потеря Redis, сессии или переписки не удаляет и не останавливает деньги/jobs.
Наблюдаемый R20/R29 сценарий: A send/lost reply → edit/confirm B → begin B denied
→ late success A. Current=B, paid=A, снимок/резерв/outbox A, один provider payment.
Отдельно reprepare резерва A отклоняется до HTTP. Проверяются гонки tabs/replicas/
edit/reprepare/confirm/begin/settlement/restart по DB rows/payload/effect counters.

## Configuration

Q3: deepseek-chat через конфигурируемый OpenAI-совместимый HTTP endpoint;
Live structured output и tool calling проверяются и для генерации, и для диалога.
Только synthetic demo data, без секретов/cookie в модели.
Серверные configurable defaults: 8000 input characters, 32000 context tokens,
12 шагов/60 секунд на ход, 100000 tokens и расчётный 1 USD на сессию по
настроенному тарифу, 30 requests/minute с burst 10. PostgreSQL учитывает
session budget между replicas; Redis limiter fail-closed для новых ограничиваемых
действий. Фоновая финансовая сверка не зависит от limiter.

Q4: session 86400 секунд, dialogue 30 дней, reservation request 7200 секунд —
независимые настройки. Фактический expires_at подтверждает магазин; payment
expiry — отдельное проверенное свойство провайдера и не продлевает резерв.
Financial retention default 0; в первом выпуске автоматическая очистка финансовых
записей и незавершённых jobs выключена независимо от очистки диалога.

Helm values/schema разрешают только openapi_autogenerate/same_origin.
Неподдерживаемые режимы дают диагностируемый отказ lint/template/install.
Все workload resources, storage, ports/probes, internal/external DB/Redis,
Secret refs и модель/магазин/MCP/лимиты документируются в values.

## Packaging

S4 T01 предоставляет проверяемый workspace и минимальный Compose check bootstrap;
T02 расширяет его до scaffold каждого обязательного артефакта. S5 T22 независимо
завершает упаковку, T23 после всех feature-модулей повторяет локальные
build/run и проверки inventories/производных manifests. T24 подготавливает
сценарии поздней приёмки и отчёт доступных локальных доказательств, сохраняя
открытые внешние пункты. Эти задачи относятся к S4/S5; опубликованный image,
кластерный rollout и публичный HTTPS pass не требуются для завершения кода.

Полный список Dockerfile: `Dockerfile` (production), `dev/fixtures/Dockerfile`
(test-only роли). Runner — готовый pinned Playwright image, третьего Dockerfile
нет. Обязательны compose.yaml, dev/proxy/Caddyfile, charts/ukassa/**,
deploy/images.yaml, deploy/base/**, deploy/overlays/demo/**,
deploy/secrets.yaml и scripts/render-deploy.sh. На каждый из них есть S4/S5
работа в T02/T22/T23, включая локальные build/run всех ролей, inventory refs,
Helm/kustomize/schema/drift, names/keys-only Secret inventory.

App 8080, Service 80→8080, ingress HTTPS 443; PostgreSQL 5432 и Redis 6379
внутри. Startup/liveness `/health/live`, readiness `/health/ready` проверяет
DB/schema/local modules/Redis, без модели/магазина/платежа. PostgreSQL StatefulSet
с PVC default 10 GiB и сохранением при upgrade/uninstall, Redis ephemeral.
Внешние DB/Redis выключают соответствующие внутренние workload/Service/PVC.
InitContainer тем же app image ждёт DB и применяет migrations под advisory lock;
нет pre-install DB hook. Точные probes/resources перечислены в deployment.md.

## Delivery boundaries

| Владелец | Проверяемый результат и момент |
| --- | --- |
| S4/S5 implementation (T01–T24) | Исходники, оба Dockerfile, chart/compose/base/demo, inventories, pinned upstream refs, локальные component/SQL/protocol/packaging checks и сценарии поздней приёмки. Для app/fixtures — build context/Dockerfile/local source-revision ref, release digest честно pending build. |
| Последующий integration-блок | Пишет и запускает настоящий `tests/e2e`, сохраняет browser artifacts и реальный exit code defaults.e2e. В DAG нет S6 или задания на этот каталог. |
| Штатный build-блок | Окончательно собирает и публикует images, получает реальные OCI registry manifest digests, согласует inventory и поставочные manifests тем же renderer. Локальный Docker config ID не является release digest. |
| Штатный deploy-блок | Развёртывает предоставленные build outputs; Conductor владеет scheduling/publication/acceptance. |
| Поздняя Live/release acceptance | После доступов и deployment исполняет подготовленные сценарии Live-модели/магазинов/MCP, install/upgrade/PVC/probes, публичной HTTPS-сессии и Loki при наличии. Результаты остаются обязательными и `not_verified` до фактической проверки. |
| Оператор | Предоставляет внешние доступы, registry access, кластер/storage, DNS/TLS и реальные Secret. Кластерный bootstrap и выпуск секретов вне приложения; ручная публикация OCI от оператора не требуется. |

Исключение по порядку — Q1/R04: реальный MCP probe и достаточные гарантии
обязательны **до реализации checkout T16**, независимо от поздней приёмки.
T03 → T16 → T17 → T18 → T21/T23 сохраняют эту prerequisite. T24 зависит
от локальной упаковки T22 и UI T11/T14, а не T23/платёжной ветви: отчёт
доступных доказательств и подготовка сценариев не требуют закрытого payment
блокера. В отчёте незавершённые зависимости остаются `blocked/not_verified`.
Sessions, plans, store, orders, UI, outbox, fixtures и T22 также независимы
от T03. Это не разрешает начать checkout без реального evidence.

Для T07/T09/T13/T16/T18 завершение кода означает production adapter/сценарий,
конфигурацию и осмысленные offline checks. Вызовы модели и провайдера остаются
настоящими продуктовыми путями; fixtures используются только в проверках.
Live-модель, A/B generation/activation и интегрированный реальный платёж после
согласия/внешние возвраты принимаются отдельно, при наличии разрешённых
доступов. Musician не предполагает доступ к Kubernetes Secret приложения.
Ранняя T03 prerequisite не заменяет продуктовую R24 приёмку после согласия.

T1 означает наиболее сложную/критичную работу: T03–T10, T12, T15–T18, T21.
T2 — обычную реализацию остальных задач; T3 — только ограниченную работу
меньшей сложности, в этом DAG таких задач нет. Сохраняются только выбранные
оператором `module:architecture-patterns@2` и `skill:codebase-design@1`
в task context; дополнительные catalog references не выбираются.
Оценки предварительны, не обещают сроков. Зависимости пересчитаны по текущим
контрактам/ownership, без переноса состояний прежних исполнений.

## Verification

`tasks.yaml` сохраняет supplied структуру `TasksFile` version 1,
project_id `ukassa`; `coverage.yaml` имеет вид `{coverage: {R01: [T01, ...]}}`.
Зависимости новые, локальные этому DAG; параллельные owned_files не пересекаются.
context_refs каждой задачи называют раздел SPEC и конкретный контракт.
В task context сохранены только выбранные оператором architecture-patterns@2
и codebase-design@1; автоматически выбранных knowledge/skill refs нет.
Оценки — предварительные минуты работы, не обещание срока.

Непустой `defaults.e2e` — объект CheckCommand с командой:

```sh
docker compose -p ukassa-check --profile check run --build --rm e2e
```

Check orchestrator использует `check_env: {kind: host}` только для Docker Engine/
Compose v2 и запуска корневых scripts. Все Node/build/component/DB checks
в pinned Compose services; host Node/Python/БД/браузер не нужны. Это избегает
запуска Docker CLI внутри runner без daemon. T02 предоставляет
`scripts/checks/run.sh` и pinned `checks` service, T22 проверяет чистый запуск.
Команды defaults не запускают tests/e2e: их пишет/запускает последующий блок.
Отсутствие e2e каталога/набора/lockfile даёт явную ошибку, а не pass.

Compose включает app/migrations/DB/Redis/A/B/model/payment stubs/Caddy/checks/e2e,
health/completion dependencies, synthetic seed/reset/faults/time, отдельные
volumes. HTTPS origin https://app.ukassa.test:8443, доверенный local CA
runner/browser, без отключения TLS validation. Артефакты и данные изолированы
от production. Отдельная cleanup команда относится только к ukassa-check.

Нужны узкие проверки контрактов, реальный PostgreSQL для locks/concurrency,
компонентные проверки отказов и упаковки. Browser e2e остаются следующему блоку.
Evidence для каждого R01–R36: pass/fail/blocked/not_verified, команда, окружение,
source revision/local image ref, plan tuple, обезличенные HTTP/MCP/DB/browser
источники. Registry digest добавляется из build output позднее, не выдумывается.
Отдельно маркируются fixtures, Live model, настоящий тестовый MCP и публичный
HTTPS release. Проверяется реальная гостевая HTTPS-сессия/TLS/cookie/Origin,
не только readiness. Шесть групп исходной приёмки сохраняются в evidence.

Наблюдаемые обязательные проверки: A/B один chart/digest, Live generate/activate,
пять tools стандартного MCP-клиента, один prepare A/два POST B с исходными keys;
unknown/lost response, price до/после согласия, stale/decline, reserve expiry,
конкурирующие tabs/replicas, callback mismatch, atomic outbox, lease recovery,
магазин недоступен/ответ потерян, late paid requires_review, partial/full refunds
и пропущенные callbacks, restart процесса/DB на прежнем PVC, Redis loss/reload,
все optional-data UI варианты и ограничения прав/истечения/ретенции.
Stdout коррелирует request/order/attempt/event/integration version без
секретов/cookie/диалогов. Loki collection/search проверяется только если Loki
есть; его отсутствие помечается неприменимостью, stdout всё равно проверяется.

### Coverage and evidence ownership

`coverage.yaml` связывает R01–R36 с реализацией и подготовкой проверок, не
со статусом pass. T24 агрегирует доступные evidence и подготавливает сценарии;
его присутствие в coverage не доказывает чужие Live/rollout критерии.
Полные формулировки остаются в requirements.yaml; исторические ограничения
authoring-раунда в R36/constraints не становятся требованиями продукта.

| Требования | Реализация / наблюдаемая локальная проверка | Отдельная обязательная приёмка |
| --- | --- | --- |
| R01–R03 | T01/T02/T19/T22/T23: chart/image interfaces, A/B config, modes, Compose TLS/runner failure без tests. T24: сценарии и матрица. | Integration: настоящий e2e exit code; build: registry digest; deploy/release acceptance: один chart/digest A/B, публичный HTTPS. |
| R04 | T03: проверенное операторское реальное list/call evidence до T16. | Уже ранняя prerequisite; не переносится после реализации. |
| R05–R08 | T05–T09/T11: auth/validator/executor/candidate/tuple/reject/drift проверки. | Live A/B generation, просмотр/правка/явная активация интегратором. |
| R09–R10 | T05/T08/T10/T19/T21: выдача token/expiry/scope → стандартный HTTP MCP initialize/list/call → expiry/revoke; readable response token, hash-only/no logs. HTTP traces A/B, оба POST key, repeats/conflicts/cancel/event dedup. | Те же вызовы после Live generation/activation одним release. |
| R11–R13 | T04/T07/T10/T12–T14/T16/T18/T19/T21: adapter/лимиты, оба запроса с разными товарами/количествами/бюджетом/получением, точные деньги/ID, unknown ingredients/overbudget denial. | Live compatibility генерации/диалога и оба покупательских сценария по текущему запросу. |
| R14–R16 | T04/T05/T12/T14/T21: PG/Redis, owner/Origin, expiry/retention/reload/limiter fail-closed. | Публичный TLS, реальная guest session/cookie/Origin/operator separation, не одна readiness. |
| R17–R18 | T12–T14/T16/T21: buy/decline/stale/ambiguous, новая версия/consent, price до/после согласия, reserve expiry. | Integration browser suite и реальный checkout текущей подтверждённой версии. |
| R19–R23 | T04/T12/T15–T19/T21: logical-order unique barrier/guard/intent/fencing, current≠paid, раздельные состояния, SQL rollback/leases/refund dedup; typed delivery/fulfillment. | Те же гарантии на поставленном release с фактическим provider contract. |
| R24–R26 | T14–T19/T21: product MCP path, verified IDs/Money/status, rejected callback/redirect, atomic success/paid_version/outbox. A/B fulfilled+committed; terminal cannot_fulfill+released/expired+reason; already_processed/outage/lost ack/malformed ack по DB/stock counters. | Реальный test MCP create после consent, сумма/валюта/корреляция/статус оплаченной версии, delivered и отдельный typed fulfillment outcome. |
| R27–R29 | T04/T11/T12/T15–T19/T21: A lost reply → edit/confirm B → begin B denied → late success A, current=B/paid=A/event+reserve A, один provider effect; reprepare A denied до HTTP, гонки tabs/replicas/restart. Cancel vs unknown, terminal refusal vs outage, refunds/missed events/check volume/Redis loss. | Live external refunds/reconciliation, deployed PG на том же PVC и отсутствие финансовых/stock дублей. |
| R30–R32 | T10/T12/T14/T16/T18/T19: widget/component checks всех optional-data/flag/status вариантов. | Browser tests/e2e отдельного integration-блока. |
| R33–R34 | T02/T04/T20/T22/T23: ports/probes/resources/PVC config, migration lock, inventories/secret refs/render/schema без drift. | Build outputs digests/manifests; после deploy install/upgrade/PVC retention/replica migrations/probes outage/recovery. |
| R35–R36 | T20/T21/T23: stdout/evidence; T24: сценарии, матрица R01–R36/шести групп и доступные локальные результаты. | Loki при существующем Loki и финальный отчёт реальных integration/Live/public release наблюдений. |

Шесть групп: Helm/HTTPS/права; два OpenAPI/Live/MCP; диалог/резерв/согласие/
реальная оплата/событие; повторы/unknown/цены/отказы/reload; возвраты/restart/
Redis; условный UI/отказ режимов/stdout/Loki. Отсутствие runtime evidence
означает `not_verified/blocked`, не pass.

### Authoring validation

Текущая проверка документов: YAML с отклонением повторных ключей; version 1 /
project_id ukassa, обязательные task fields, положительные estimates, refs,
полное покрытие R01–R36 и существующие task IDs. Локальный DAG пересчитан по
текущим producer/consumer связям и последовательному ownership T01→T02→T22→T23;
проверены циклы, transitive prerequisites и все пары параллельных owned globs.
Q1 блокирует T16/T17/T18/T21/T23; независимые задачи и T24 достижимы без T03.
Стадии только S4/S5, каталожные refs только operator-selected, execution states
не перенесены. E2e interface непустой, packaging checks явно заданы T22/T23.

Обе JSON Schema проверяются Draft202012Validator, OpenAPI 3.1 —
openapi-spec-validator с локальными внешними refs. Положительные/отрицательные
примеры проверяют Money, event logical/version IDs, все сочетания payment
outcome, отдельный RefundAck, EventOperation outputs, одноразовый response token
и writeOnly request password, current B/paid A browser state. Alias equality,
FK/locks/revision/fencing и real provider guarantees требуют runtime проверок
T04/T06/T08/T12/T15–T21, JSON Schema сама их не доказывает.

`orchestra_contracts` в текущей среде отсутствует; исторический вызов его
strict loader не объявляется повторённым. Проверка supplied структуры/DAG
выполнена отдельными явными assertions. Изменённые tracked paths ограничены
owned файлами; git diff --check проходит. Приложение, Docker/Helm, Live и
tests/e2e здесь не запускались.

## Limits and evidence gaps

Q1 требует реальных tools/list и тестового tools/call create_payment с доказанными
correlation/idempotency/recovery/status/refunds/callback/expiry до checkout.
T03 завершён только при достаточном доказательстве; без доступа или гарантий
сохраняет blocker/необходимое изменение MCP, платежные dependents остаются
заблокированы. Независимые UI/orders/integration/scaffold продолжаются.
Прямой API, mocks и молчание не разрешают сменить MCP-путь.

Эксперимент commit fa0422e3278e9a02dc1fe5ec4b44b4127f707c52 существует в локальной
истории по PLAN.md; полный аудит DSL/executor/tests/dependencies включён в T06.
Старые in-memory/Python/Live inconclusive результаты не считаются приёмкой.
Точные package patches/upstream refs фиксируются реализацией, app/fixtures
registry digests — поздним build-блоком. Live-совместимость модели, фактический
платёжный контракт и публичный rollout пока не проверены. Оператор предоставляет
доступы/registry access/cluster/storage/DNS/TLS/Secret, build выполняет build/push,
deploy — deployment. Без внешнего evidence результат blocked/not_verified,
не pass; подробный механизм раннего Q1 задан в payment-mcp.md.

Не входят SSO, iframe, внешний MCP бизнеса, HTTP без OpenAPI, полный импорт
каталога, SaaS tenant-management, создание refund агентом, реальные деньги в demo,
отдельная установка Loki и cluster bootstrap. Отсутствие необязательных товарных
данных не исключает обязательную проверку соответствующего UI поведения.
Ограничения authoring-раундов не становятся требованиями продукта; текущие
R01–R36 и весь первый выпуск сохраняются.

### Alignment handoff

Все шесть замечаний сверены с текущими owned документами; повтор одного дефекта
в нескольких review-parts учитывается один раз, без новых продуктовых задач.
Это документное согласование, не готовое приложение или runtime pass.

| Пункт | Текущее исправление / сохранённое решение | Наблюдаемые задачи |
| --- | --- | --- |
| 1. Logical-order guard | Доработаны Financial invariants, state/payment/browser/store contracts: logical-order index и общий guard, current/paid IDs, lock order, durable intents/revision/fencing. | T04/T08/T10/T12/T16/T17/T19/T21: A lost reply → edit/confirm B → begin denied → late success A, current=B/paid=A/event+reserve A; reprepare A denied до HTTP, гонки tabs/replicas. |
| 2. Delivery ≠ fulfillment | Доработаны Product/state/store schemas/mapping и worker ACs; BusinessAck typed outcomes, отдельный RefundAck и EventOperation mappings. | T06/T14/T15/T17/T19/T21: fulfilled+committed; terminal cannot_fulfill+released/expired+reason сохраняет succeeded/delivered/paid_version; outage retry, malformed ack не paid_confirmed, DB/stock counters. |
| 3. One-time token | MachineCredential.token required и без writeOnly; OperatorLogin.password writeOnly, hash-only/no logs. | T05/T10/T21: issuance → standard HTTP MCP initialize/list/call → expiry/revoke credential/session. |
| 4. Delivery order и Q1 | Уже согласованные delivery boundaries/tiers/operator bundle/runner сохранены. S4/S5 не требуют registry digest/rollout/public HTTPS; реальный Q1 до checkout обязателен. | T03 остаётся ранней prerequisite; T02/T22/T23 — локальные packaging, T24 независим от T03; build/push → deploy → поздняя обязательная приёмка. |
| 5. Residual handoff | Coverage/SPEC/ACs отражают текущие исправления; прежние residual списки PLAN/solution описывают состояние до этой коррекции. | R01–R36/шесть групп сохранены; отсутствие runtime evidence при планировании не создаёт новый дефект/задачу и не означает pass. |
| 6. Universal assistant | Product/ui-agent/T12/T13/T19/T21 фиксируют policy текущего запроса и два fixtures с разными товарами/количествами/бюджетом/получением. | T12/T13/T19/T21/T24: пицца/2 кваса/pickup/1200 RUB и супы/3 морса/delivery/1800 RUB; unknown ingredients/overbudget denied. |

**Закрыто в owned документах:** четыре действительных финансовых/schema/policy
расхождения из frozen residual списков исправлены; уже исправленные delivery/tiers
не переоткрыты. Оставшихся известных противоречий между этими owned контрактами
не выявлено. Реализация всех 24 задач ещё впереди.

**Входные документы:** requirements/brief/PLAN/solution не изменялись. Их утверждённые
R01–R36/Q1–Q4 и продуктовый scope сохранены. Residual списки PLAN/solution и
исторические комментарии brief/UNDERSTANDING о version-only index, writeOnly token,
ack и policy теперь устарели; штатный alignment их владельцев должен отметить
закрытие по этой таблице. Это учёт состояния документов, не новая задача продукта.
Другого изменения frozen product inputs для решения шести замечаний не требуется.

**Открытые доказательства:** достаточный операторский real MCP bundle либо
авторизованный runner с тестовым профилем/сетью/scoped secret injection пока не
представлен — конкретный blocker R04/T03 до checkout. Нужны реальные list/call и
correlation/idempotency/retries/recovery/status/refunds/authenticity/expiry evidence
по payment-mcp.md. Независимые работы и T24 продолжаются. Полный аудит
эксперимента T06, Live модель/планы A/B, продуктовый MCP payment/refunds,
настоящие build digests и поздняя Helm/HTTPS/PVC/Loki при наличии приёмка остаются
обязательными not_verified до своего исполнения. Прямой API/stub не заменяет MCP.
Новых approval gates и сокращения scope нет.
