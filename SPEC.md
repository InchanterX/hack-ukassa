# ukassa — спецификация первого выпуска

## Basis

Проект `ukassa`, режим `new_project`, исходный checkout
`691931f8cd6ed2c76b774418884e95f2e4375f47`. Авторитетны
[requirements.yaml](requirements.yaml), [brief](brief/01_product.md),
[scope](brief/02_scope.md), [PLAN.md](PLAN.md) и [DECISIONS.md](DECISIONS.md).
Все R01–R36 обязательны; четыре sealed answers revision 5 от
`2026-12-03T07:13:52.741585Z` сохраняются без нового интервью.

Этот результат содержит только спецификацию, контракты и новый DAG.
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

Основной запрос: «Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и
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

Достоверный финансовый успех и outbox фиксируются атомарно. До подтверждения
магазина: «Оплата получена, оформление заказа завершается». Worker доставляет
тот же event_id до processed/already_processed, завершает существующий резерв
без второго списания остатков. Reload восстанавливает историю/корзину/статусы.
Потерянный ответ означает unknown, блокирует новый платёж и отмену до сверки;
UI: «Проверяем результат операции. Статус обновится после подтверждения».
Поздняя неисполняемая оплата сохраняется с requires_review, доступным сотруднику.
Внешние полные/частичные возвраты обнаруживаются, сверяются и доставляются
магазину; агент не создаёт возврат.

## Architecture

TypeScript, Node.js 24 LTS, Fastify, React/Vite; npm workspaces `server`, `web`,
`dev/fixtures`, один корневой package-lock.json. Точные совместимые patch versions
и реальные image digests закрепляются в scaffold/implementation, без фиктивных
значений. Одна non-root production image обслуживает UI/API/MCP на 8080;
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

Согласие привязано к immutable order version; перед оплатой get_order и повторная
проверка владельца, состава, суммы, валюты, store version и expires_at.
DB transaction фиксирует attempt/key/correlation до MCP I/O. Уникальность для
created/pending/unknown/succeeded на order version исключает вторую активную
попытку и новое списание после успеха между replicas. Network I/O не удерживает
SQL row locks. Timeout/crash не доказывают failed_to_create. Новая попытка только
после достоверного терминального исхода и полной повторной проверки.

Только достоверные provider ID/correlation/amount/currency/status меняют деньги.
Frontend, redirect, текст модели и покупателя не подтверждают успех. Проверка
callbacks не предполагает наличие подписи; фактический MCP может потребовать
аутентифицированное server-to-server чтение. В одной транзакции: verified
succeeded + paid_pending_business + immutable outbox. Worker с lease/fencing
доставляет тот же event_id/payload; delivered только после processed/already_processed.
Refund success + refund outbox тоже атомарны, ID unique, payment row lock
ограничивает сумму successful refunds суммой списания.

Отдельные state machines order/attempt/reservation/refund/delivery перечислены
в state.md. Поздняя оплата не стирается истечением резерва. Unknown сначала
сверяется; отмена освобождает только достоверно неоплаченный резерв.
Потеря Redis, сессии или переписки не удаляет и не останавливает деньги/jobs.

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
завершает упаковку, T23 после всех feature-модулей повторно собирает final images
и синхронизирует digests/inventories/manifests. T24 проверяет внешние и
восстановительные границы как часть реализации и оформляет evidence. Все эти
задачи относятся к S4/S5, не публикуют image и не создают кластер.

Полный список Dockerfile: `Dockerfile` (production), `dev/fixtures/Dockerfile`
(test-only роли). Runner — готовый pinned Playwright image, третьего Dockerfile
нет. Обязательны compose.yaml, dev/proxy/Caddyfile, charts/ukassa/**,
deploy/images.yaml, deploy/base/**, deploy/overlays/demo/**,
deploy/secrets.yaml и scripts/render-deploy.sh. На каждый из них есть S4/S5
работа в T02/T22/T23, включая build/run всех ролей, immutable inventory,
Helm/kustomize/schema/drift, names/keys-only Secret inventory.

App 8080, Service 80→8080, ingress HTTPS 443; PostgreSQL 5432 и Redis 6379
внутри. Startup/liveness `/health/live`, readiness `/health/ready` проверяет
DB/schema/local modules/Redis, без модели/магазина/платежа. PostgreSQL StatefulSet
с PVC default 10 GiB и сохранением при upgrade/uninstall, Redis ephemeral.
Внешние DB/Redis выключают соответствующие внутренние workload/Service/PVC.
InitContainer тем же app image ждёт DB и применяет migrations под advisory lock;
нет pre-install DB hook. Точные probes/resources перечислены в deployment.md.

## Verification

`tasks.yaml` строго соответствует установленному `TasksFile` version 1,
project_id `ukassa`; `coverage.yaml` имеет вид `{coverage: {R01: [T01, ...]}}`.
Зависимости новые, локальные этому DAG; параллельные owned_files не пересекаются.
context_refs каждой задачи называют раздел SPEC и конкретный контракт.
Каталожные knowledge/skill refs не выбраны оператором и автоматически не добавлены.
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
app digest, plan version, обезличенные HTTP/MCP/DB/browser источники.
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

### Проверка документов этого раунда

Строгий `orchestra_contracts.tasks_dag.load_tasks_file` проверил 24 задачи,
циклы/зависимости/параллельное ownership/shared files. Проверены точное покрытие
R01–R36, ссылки/anchors, nonempty e2e и отсутствие stages кроме S4/S5,
а также доступность независимых задач без payment prerequisite.
Обе JSON Schema проверены Draft202012Validator; OpenAPI 3.1 прошёл
openapi-spec-validator 0.8.0 с внешними schema references. Положительные и
отрицательные примеры проверили Money/prepare/B-plan и запреты дробных/числовых/
отрицательных minor, неверного source idempotency, произвольного URL/кода,
нулевого количества и refund event без refund ID. Diff ограничен разрешёнными
артефактами, git diff --check проходит. Это проверки документов; runtime,
Docker/Helm, Live-MCP/модель, публичный HTTPS и e2e здесь не запускались.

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
Точные versions/digests, Live-совместимость модели, внешний платёжный контракт и
публичный rollout пока неизвестны. Внешние доступы, registry publication,
кластер/storage/bootstrap, DNS/публичный TLS и реальные Secret предоставляет
оператор. При их отсутствии evidence — blocked/not_verified, без ложного pass.

Не входят SSO, iframe, внешний MCP бизнеса, HTTP без OpenAPI, полный импорт
каталога, SaaS tenant-management, создание refund агентом, реальные деньги в demo,
отдельная установка Loki и cluster bootstrap. Отсутствие необязательных товарных
данных не исключает обязательную проверку соответствующего UI поведения.
Историческое ограничение R36 на артефакты requirements-раунда описывает прошлый
результат; этот раунд создаёт только предписанные SPEC/contracts/tasks/coverage.
