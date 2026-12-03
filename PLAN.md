# План первого выпуска ukassa

## Основание и статус

Это проект реализации нового приложения по [requirements.yaml](requirements.yaml),
[brief](brief/01_product.md), [scope](brief/02_scope.md),
[стеку](brief/04_stack/00_overview.md) и [DECISIONS.md](DECISIONS.md).
Все R01–R36 обязательны; Q1–Q4 revision 5 от
`2026-12-03T07:13:52.741585Z` обязательны и не открываются повторно.
Приоритет стадий определяет порядок зависимостей, а не сокращает выпуск.

Наблюдаемый checkout на `2b7318e2295f4549b751106e9b45bd3ee5510598`
содержит документы, без приложения, БД, chart, Dockerfile или тестов.
В этой задаче создаются только `PLAN.md` и `solution.yaml`; все остальные
названные пути — будущие артефакты. Сборка, Live-вызовы и rollout не выполнены.
`solution.yaml` содержит только `approach` (текст), `components` и `risks`
(списки текстов), согласно установленной модели `SolutionPlan`.

В локальной истории доступен commit эксперимента
`fa0422e3278e9a02dc1fe5ec4b44b4127f707c52`. Через `git show` прочитаны
`experiments/9eed6e74-b0a2-4dc1-b1e5-b686be52acac/PROTOTYPE.md`, начало
`demo/plan.py` и `demo/pyproject.toml`. Отчёт самого эксперимента оставляет
Live/public гипотезу inconclusive, использует in-memory состояние и Python.
Переносим принципы строгого DSL, диагностики, явной активации и привязки
исходного ключа к каждому POST; не копируем его runtime, процессные квоты,
аутентификацию общим ключом или исторические результаты как доказательство выпуска.
Полный аудит исполнителя/тестов/зависимостей остаётся в S1.

## Владельцы состояния и инвариантов

| Владелец | Авторитетные данные и обязательства |
| --- | --- |
| HTTP API магазина | Полный каталог, актуальный состав/цены/наличие, внешний заказ и резерв, фактический expires_at; применение события единожды по event_id. |
| Sessions/chat в PostgreSQL | Гостевой principal, отдельный operator principal, сроки сессий, история и принадлежность каждой покупательской сущности. Истёкшая сессия не открывает старые записи новому гостю. |
| Store integration в PostgreSQL | Неизменяемые версии OpenAPI/плана, checksum/API version, digest, кандидаты, явная активация и состояние каждой возможности. Старые заказы сохраняют свой version reference. |
| Cart/orders в PostgreSQL | Выбранные снимки, корзина, неизменяемая версия подтверждённого заказа, согласие владельца с этой версией; любое изменение отменяет прежнее согласие. |
| Payments/refunds в PostgreSQL | Сохранённая до сети попытка, корреляция, одна активная попытка на версию, запрет нового списания после succeeded, дедупликация refund ID и сумма успешных возвратов ≤ списанию. |
| ЮKassa через отдельный MCP | Достоверные provider ID, деньги, статус и возвраты. Фактические способы корреляции/сверки/проверки уведомлений устанавливаются в S1, не предполагаются. |
| Outbox/reconciliation в PostgreSQL | Атомарная запись финансового успеха и события, стабильные event_id/payload, задания, lease и повторы независимо от вкладки, cookie, истории и Redis. |
| Redis | Только допускающий потерю кеш и распределённые лимиты. Ключи содержат store/integration version, персональные — principal. Потеря кеша не отменяет финансовые ограничения; недоступный limiter отклоняет новые ограничиваемые действия. |
| Backend policy | Авторизация, проверка владельца/origin, точные деньги, согласие, разрешённые переходы и лимиты. Модель и frontend не принимают эти решения. |

Один магазин на установку; store ID остаётся во всех относящихся к магазину
ключах/записях. PostgreSQL хранит выбранные товары, временные результаты по ID
и финансовую историю, без импорта полного каталога. Деньги — `BIGINT` в целых
минимальных единицах с явной валютой; десятичные строки разбираются точно,
без binary floating point. JSON передаёт денежные целые как десятичные строки,
UI форматирует их без потери точности. Внешние ID сохраняются как строки без изменений.

## Архитектура и конкретные границы

Выбран модульный монолит: TypeScript/Node.js 24 LTS и Fastify, React/Vite,
PostgreSQL 17 и Redis 7.4. Один production image обслуживает UI, API и MCP
на `0.0.0.0:8080`; worker запускается в том же процессе каждой replica.
Межмодульные вызовы локальные, без брокера и дополнительных микросервисов.
Подготовка заказа и получение платёжной ссылки синхронны с ограниченным timeout;
сверка, доставка, возвраты и восстановление асинхронны и долговременны.

Выбор структуры будущих исходников: npm workspaces `server`, `web`,
`dev/fixtures`, один корневой `package-lock.json`, сборка через `npm ci`.
Точные совместимые patch versions и image digests закрепляются при реализации,
без выдуманных значений. Entrypoints — `server/src/app.ts`,
`server/src/config.ts`, `web/src/main.tsx`; миграции —
`server/db/migrations/*.sql`. Модули находятся в
`server/src/modules/{sessions,operator,agent,integration,orders,payments,outbox}`.
HTTP/MCP parsing, сетевой transport, SQL persistence и policy разделяются
внутри модулей. Общие контракты порождаются из серверных схем; абстракции для
гипотетических провайдеров не добавляются.

| Модуль / интерфейс | Порядок, ошибки и гарантии |
| --- | --- |
| Sessions: создать гостя, получить историю, авторизовать principal | Secure/HttpOnly/SameSite=Lax cookie, непрозрачный ID, серверная проверка срока/владельца. Все cookie-мутации, включая login/выдачу MCP credentials, требуют точного PUBLIC_ORIGIN; отсутствующий или чужой Origin отклоняется. Forwarded/X-Forwarded-* клиента не меняют origin. |
| Operator: login, generate/edit/reject/activate candidate, report | Проверка Argon2id password hash из Secret и rate limit; отдельная cookie/сессия. Активация сравнивает ID версии + OpenAPI SHA-256 + digest канонического плана в транзакции. Конфликт даёт отказ, reject сохраняет прежний active plan. SSO отсутствует. |
| Agent: выполнить ограниченный ход | Настраиваемый OpenAI-совместимый endpoint, deepseek-chat, structured output и tool calling. Контекст содержит только нужные данные и owner-bound result IDs, без cookie/секретов. Сообщение об успехе допустимо после успешного инструмента. |
| Integration: validate, activate, invoke(normalized tool, principal, args) | Генератор предлагает данные DSL, не код. Валидатор проверяет schema/routes/methods/fields/types, ссылки шагов, бюджет исполнения и мутации до сети; исполнитель инжектирует auth, сохраняет результат шага и проверяет нормализованный ответ. Unsupported/неактивная/приостановленная возможность даёт явную ошибку, без fallback на иной маршрут. |
| Orders: prepare, confirm(version), revalidate, cancel | prepare передаёт local ID, стабильный operation key, варианты/количество/pickup/TTL; сохраняет подтверждённый снимок. Подтверждение относится к текущей версии владельца; устаревшая карточка даёт конфликт, неоднозначное сообщение требует уточнения. cancel при unknown ждёт сверки. |
| Payments: begin(version), applyVerifiedResult, reconcile | До сети повторная get_order проверка состава/итога/валюты/резерва, затем фиксация попытки. Потеря ответа означает unknown; новый create блокируется. Apply повторно блокирует записи и проверяет корреляцию/сумму/валюту/переходы; redirect/frontend не меняют деньги. |
| Outbox: claim, deliver, acknowledge, retry | Claim через FOR UPDATE SKIP LOCKED и lease в PostgreSQL; network вне транзакции. delivered только после processed/already_processed. Повторы используют неизменные event_id/payload; просроченный processing забирается снова. |

Публичный HTTP MCP endpoint `/mcp` объявляет ровно пять покупательских tools:
`search_products`, `get_product`, `prepare_order`, `get_order`, `cancel_order`.
Используется поддерживаемый TypeScript MCP SDK и стандартный клиент; list/call
не заменяются собственным JSON endpoint. Machine bearer отдельный от cookie,
ограничен principal/store/сроком и хранится в БД только хешем; выдача владельцу
проходит отдельную авторизованную origin-защищённую мутацию. Нельзя передать
произвольный buyer ID для получения прав. Provider callback использует только
установленный S1 контракт, не гостевую cookie. Доставка/чтение возвратов не
публикуются как покупательские tools.

Поиск поддерживает query/limit/доступные filters/cursor; результат содержит
product/variant IDs, имя, цену/валюту, наличие, ссылку и next cursor при наличии.
get_product возвращает актуальные варианты, состав и характеристики.
prepare возвращает external order ID, подтверждённые позиции/итог/валюту и
reservation ID/expires_at. get_order включает статус/состав/итог/резерв и store
version при наличии. cancel передаёт внешний ID, ключ и причину, проверяет
подтверждение освобождения. Result IDs имеют владельца и ограниченный срок.

OpenAPI/docs/model/store responses недоверенны. Источники и HTTP destination
ограничены allowlist интегратора, включая DNS/IP после resolution, размер,
время и число шагов. Redirect не переносит auth и не обходит allowlist;
infrastructure metadata запрещены, внутренний адрес допускается только явной
настройкой интегратора. `$ref` разрешаются только ограниченно и из разрешённых
источников, без произвольного сетевого fetch. DSL не допускает shell/SQL/JS.
Каждый изменяющий шаг связывается с исходным operation key; fingerprint
аргументов сохраняется в БД, повтор с другими аргументами отклоняется.
Для B сохраняются ключ расчёта и результаты шагов: calculate_estimate →
allocate_estimate, оба POST с исходной идемпотентностью по подтверждённому плану.
Восстановление шага допускает только доказанный безопасный replay.
Drift приостанавливает возможность и её зависимости, checkout-only drift
не отключает исправные поиск/чат; новая активация требует повторной проверки.

## Состояния, транзакции и восстановление

| Сущность | Значения |
| --- | --- |
| Заказ | awaiting_confirmation, awaiting_payment, paid_pending_business, paid_confirmed, canceled, requires_review |
| Попытка | created, pending, unknown, succeeded, canceled, failed_to_create |
| Резерв | active, committed, released, expired |
| Возврат | pending, succeeded, canceled |
| Доставка | pending, processing, needs_retry, delivered |

В PostgreSQL нужны отдельные записи sessions/operator_sessions, conversations/
messages, carts/selected_snapshots/tool_results, integration_versions/capabilities,
order_versions/consents/reservations, operation_steps, payment_attempts, refunds,
outbox и reconciliation_jobs. FK и политика очистки не допускают каскадного
удаления финансовых записей при очистке чата. Подробная SQL-схема создаётся в S2.

Оплата проходит так: get_order вне транзакции → короткая транзакция с блокировкой
текущей версии и повторной проверкой владельца/согласия/версии/срока → insert
attempt с корреляцией и стабильным ключом → commit → MCP I/O → отдельная
транзакция применения проверенного результата. Частичный уникальный индекс
на order version для created/pending/unknown/succeeded исключает вторую активную
попытку и навсегда запрещает новое списание после succeeded. Дополнительные
блокировки сериализуют изменение версии, отмену и применение результата.
Внешний I/O не удерживает транзакцию/row locks.

Результат get_order не обещает распределённой атомарности с магазином:
проверяются store version и срок резерва, изменения во время I/O обрабатываются
сверкой. Проверенный поздний успех принимается payments даже после истечения
резерва/сессии. Если магазин не может исполнить заказ — requires_review,
сохранённый факт оплаты и задача сотруднику, без автоматического возврата.

| Аварийная последовательность | Реакция владельца и доказательство |
| --- | --- |
| Два клика/вкладки/replicas | Orders/payments блокируют версию; индекс оставляет одну попытку. Конкурент получает существующее состояние/ссылку, без второго create. |
| Процесс упал после insert, до либо после MCP | Сохранённые created/pending считаются требующими сверки; worker не считает отсутствие ответа failed_to_create. Ищет результат по проверенной S1 корреляции; не создаёт второй платёж. |
| Ответ потерян после внешнего эффекта | unknown; UI сообщает проверку, отмена и новая попытка заблокированы до достоверного исхода. Отсутствие в неполной выборке и равная сумма не доказывают исход/корреляцию. |
| Цена/состав/резерв изменились до/после согласия | До платежа новое prepare, новая карточка и новое согласие; старая кнопка отклоняется. Срок оплаты не продлевает резерв. |
| Успех провайдера, магазин недоступен | В одной транзакции succeeded + outbox + paid_pending_business. UI: «Оплата получена, оформление заказа завершается». Outbox повторяет тот же event_id. |
| Магазин применил событие, ответ потерян | Повтор event_id получает processed/already_processed; завершает существующий резерв и paid_confirmed, без второго изменения остатков. |
| Worker умер с processing | По истечении lease новый worker забирает задачу. Ack проверяет lease token, устаревший worker не перезаписывает результат нового. Backoff с jitter и ограниченным максимумом задержки, без автоматического удаления незавершённых задач. |
| Отмена пересеклась с unknown/поздней оплатой | Сначала достоверная сверка. Резерв освобождается только для подтверждённо неоплаченного заказа; поздний успех сохраняется, при невозможности исполнения requires_review. |
| Дубли/конкурентные внешние возвраты | Unique provider refund ID, блокировка исходного платежа, проверка валюты/связи и общей успешной суммы; success + refund outbox атомарны. pending/canceled не увеличивают сумму. |
| Restart, потеря Redis, истечение сессии | PostgreSQL/PVC восстанавливают историю/попытки/lease; limiter закрывает новые ограничиваемые действия, финансовая сверка и outbox продолжаются из БД. |

Новая попытка после canceled/failed_to_create разрешается только при доказанном
терминальном исходе и новой проверке версии, согласия и резерва.
failed_to_create — доказанный отказ до внешнего создания. SDK/proxy/worker
не выполняют скрытый create retry вне подтверждённого идемпотентного контракта.
Проверка уведомления не предполагает webhook-подпись: если требуется, callback
только инициирует аутентифицированное server-to-server чтение статуса по
фактическому контракту. Refund создаёт сотрудник вне приложения; пропущенные
уведомления восполняет сверка, события не управляют остатками вместо магазина.

## Покупательский сценарий и настройки

Исходная фраза о пицце без грибов и двух квасах до 1200 RUB с самовывозом
требует фактического get_product состава, ровно двух квасов и подтверждённого
pickup итога ≤120000 копеек. Неизвестный состав, превышение бюджета,
неактивный план или резерв исключают платёж. «Купи» только готовит заказ.
Карточка строится из сохранённой версии и содержит «Подтвердить» /
«Не подтверждать»; однозначное сообщение о текущей карточке также допустимо.
Изменения через чат создают новую версию. Проверенная ссылка
«Оплатить в ЮKassa» появляется после согласия, её открытие не вызывает create.

Светлый адаптивный React-виджет использует CSS variables для акцента/фона/
границ/текста/статусов/скруглений. Шапка: «Ассистент», логотип ЮKassa,
корзина/оформление; пустые действия отключены. Закреплённый ввод растёт до
трёх строк, затем скроллится. Карточки/таблица скроллятся внутри виджета;
корзина закрывается в прежний диалог. Карточка показывает цену/ссылку и только
доступные описание/изображение/скидку, без изображения — заглушку.
Сравнение скрыто без сопоставимых характеристик. График виден только при
`features.priceHistory.enabled=true` и подтверждённой операции истории с
датами/ценами/валютой. Внешний текст, URL и изображения безопасно отображаются.
Ожидание/успех/отмена/проверка имеют разные текст и иконку, external refund —
сумму и статус. Для unknown точный текст:
«Проверяем результат операции. Статус обновится после подтверждения».
Reload использует серверную историю/статусы, без доверия redirect.

Defaults по Q4: session 86400 секунд, dialogue 30 дней, reservation request
7200 секунд; все независимы. Payment expiry определяется только S1 контрактом.
Financial retention default 0; автоматическая очистка финансовых записей и
незавершённых заданий в первом выпуске выключена. Значение не включает
недопустимую очистку при истечении cookie/диалога.

Серверные лимиты: вход 8000 символов, контекст 32000 токенов, 12 шагов и
60 секунд на ход, сессия 100000 токенов и расчётный 1 USD по настраиваемому
тарифу, 30 запросов/минуту с burst 10. Учет в PostgreSQL предотвращает обход
session budget между replicas; Redis атомарно ограничивает rate. Значения
настраиваются; превышение завершает новые действия с понятной причиной.
Live endpoint deepseek-chat отдельно проверяется для генерации и диалога.

## Последовательность S1–S5

| Стадия | Будущие файлы / работа | Условие завершения и зависимости |
| --- | --- | --- |
| S1 — контракты и риск оплаты | `docs/contracts/payment-mcp.md`, `docs/contracts/store-tools.md`, `docs/contracts/integration-plan.md`, `docs/evidence/`; полный аудит опубликованного эксперимента, SDK/lockfile и fixtures A/B. | Реальные tools/list и тестовый tools/call create_payment до реализации checkout; обезличенные вход/схема/результат/профиль, корреляция, idempotency, transport retries, потерянный ответ, статусы/возвраты, подлинность callback и payment expiry. При недостаточных гарантиях записан блокер и необходимое изменение MCP, платёжный checkout не реализуется; независимые части продолжаются. Прямой API/мок не закрывают R04. |
| S2 — основа и магазин | `package.json`, `package-lock.json`, `server/src/**`, `server/db/migrations/**`, operator UI в `web/src/operator/**`, `dev/fixtures/src/**`; сессии/origin/ownership, лимиты, версии/валидация/HTTP исполнитель и `/mcp`. | На настоящем PostgreSQL проверены ownership/locks/cleanup, стандартный MCP-клиент видит пять tools. A выполняет один prepare, B два POST с исходным ключом и передачей estimate key. Invalid plan/URL/activation отклоняются до эффекта; reject/drift не портят здоровые возможности. Live-генерация/активация A/B фиксируются отдельно. |
| S3 — покупка и восстановление | `web/src/widget/**`, orders/agent/payments/outbox модули, миграции финансовых ограничений; карточки/корзина/согласие, сверка/возвраты/worker. | Независимый UI/orders выполняется независимо от платёжного блокера. Checkout зависит от успешного R04 в S1 и S2 policy. Конкурентность/сбои/состояния проверены компонентными и DB-интеграционными проверками; фактический MCP create строго после согласия. История и durable задачи переживают restart. |
| S4 — упаковка | Все артефакты следующей таблицы; documented values/schema, lockfiles, immutable images, HTTPS compose и интерфейс runner. | Ни один Dockerfile/image/manifest не оставлен без inventory, сборки, port/probe/resource/secret/storage решений. Подготовлено окружение для отдельного интеграционного блока без создания `tests/e2e`. |
| S5 — поставка | Сборка/запуск каждого image, проверки chart/base/demo/inventories, `docs/operations.md`, `docs/evidence/release.md`. | lint/template/schema/render и drift проверки, install/upgrade/smoke на предоставленном кластере, A/B одним app digest/chart, публичная HTTPS-сессия, восстановление БД/PVC и Redis. Отчёт по R01–R36 отделяет fixtures/Live/MCP/release и непроверенное. |

Только эти пять стадий входят в план. Следующий явный интеграционный блок
после реализации пишет и запускает `tests/e2e`; он не добавляется как стадия
разработки. S2/S3 используют необходимые узкие проверки публичного поведения
и production PostgreSQL; симулятор БД не подтверждает блокировки PostgreSQL.

## S4/S5: полный состав упаковки

Полный планируемый список Dockerfile: корневой `Dockerfile` и
`dev/fixtures/Dockerfile`. Runner использует готовый image. Любой добавленный
Dockerfile/image требует отдельной сборки/запуска в S5 и записи в inventory.

| Артефакт | S4 — создать и настроить | S5 — проверить |
| --- | --- | --- |
| `Dockerfile` | Multi-stage UI/server build по package-lock, один non-root Node 24 runtime с UI/API/MCP и миграционной командой, 8080, без build secrets. | Чистая сборка `docker build`, запуск UI/API/MCP и migrations тем же образом, UID/порт, SIGTERM/drain и безопасное освобождение либо истечение lease; секретов нет в слоях/client bundle. |
| `dev/fixtures/Dockerfile` | Один test-only image, роли store-a/store-b/model/payment-mcp, synthetic seed/reset, управляемое время/сбои и `/health`. | Собрать image и запустить каждую роль; health, один prepare A, два шага B, идемпотентность, timeout/reset/fault controls. Все результаты помечены fixture. |
| `compose.yaml`, `dev/proxy/Caddyfile` | App, одноразовые migrations, PostgreSQL, Redis, обе stores, model/payment stubs, HTTPS Caddy и profile check/e2e. Completion/health зависимости, отдельная сеть/volumes, local CA. | `docker compose config`, clean build/up и готовность всех ролей, app после migrations, HTTPS с доверенным CA, reset детерминирован. Интерфейс runner возвращает ошибку при отсутствующих tests; настоящий tests/e2e и его exit code проверяет последующий блок. |
| `charts/ukassa/{Chart.yaml,values.yaml,values.schema.json,templates/**}` | App Deployment/Service/Ingress/ConfigMap, migration initContainer, PostgreSQL StatefulSet/PVC/Service и Redis Deployment/Service. Configurable API/auth/OpenAPI/docs/model/origin/MCP/DB/Redis/features/retention/limits/images/ports/probes/resources/storage, existingSecret refs. Enum отвергает режимы кроме openapi_autogenerate/same_origin. | `helm lint`, `helm template` для A/B, внутренних/внешних DB/Redis и invalid modes. Install/upgrade, миграции с несколькими replicas, сохранность данных, readiness при отказах. Проверить digest/image/secret references и отсутствие test-only images в release. |
| `deploy/images.yaml` | Inventory app/fixtures и всех Node build/runtime bases, PostgreSQL 17, Redis 7.4, Caddy, Playwright runner: роль, окружение, точная версия и digest. App/fixtures получают реальные release digests после сборки; никаких фиктивных digest. | Каждая FROM/image во всех Dockerfile/compose/chart/base/demo учтена; ни latest, ни плавающих ссылок, версии/digests согласованы. Собрать производные images и запустить все роли/внешние images. Build bases подтверждаются чистой сборкой их стадий. |
| `deploy/base/**` | Производные chart manifests: app/Service/Ingress/ConfigMap, PostgreSQL/PVC, Redis и secret references, плюс `kustomization.yaml`. Детерминированный render скрипт `scripts/render-deploy.sh` и документированные release/namespace/values; chart — единственный источник шаблонов. | Повторный render даёт нулевой diff. `kubectl kustomize deploy/base`, strict Kubernetes schema validation для заявленной версии, ports/probes/resources/PVC/image/secret refs. |
| `deploy/overlays/demo/**` | `kustomization.yaml`, patches namespace/публичного host/TLS/PUBLIC_ORIGIN, app digest/storage/resources, тестовый профиль ЮKassa. Без fixtures/stubs в публичном release. | `kubectl kustomize deploy/overlays/demo`, strict schema validation, согласованность host/TLS/origin, refs/ports/probes/PVC, smoke на предоставленном кластере. Изменения patches не дублируют chart templates. |
| `deploy/secrets.yaml` | Только inventory списка `name`/`keys` из таблицы ниже; не Kubernetes Secret manifests, без data/stringData/значений/credential-shaped примеров. | Сверить каждый chart/base/demo reference с inventory, убедиться в отсутствии значений. Настоящие Secret, включая TLS, создаёт оператор. Дополнительный notification key только если требуется проверенным S1 контрактом. |

## Эксплуатационная конфигурация

| Сервис | Порты и доступ | Probes, данные и начальные resources requests → limits |
| --- | --- | --- |
| App | 0.0.0.0:8080; ClusterIP 80 → 8080; Ingress HTTPS 443 → Service 80 | Startup/liveness `/health/live` — процесс; readiness `/health/ready` — PostgreSQL/schema, локальные модули, Redis limiter; без вызовов model/store/payment. 250m/256Mi → 1000m/1Gi. |
| PostgreSQL 17 | Внутренний 5432, ClusterIP, наружу не публикуется | StatefulSet с PVC default 10 GiB, настраиваемые StorageClass/размер; keep/Retain при upgrade/uninstall, повторный install переиспользует claim. Все три probes — pg_isready с user/database. 250m/256Mi → 1000m/1Gi. |
| Redis 7.4 | Внутренний 6379, ClusterIP, наружу не публикуется | Deployment, ephemeral cache, аутентифицированный PING для трёх probes; пароль из Secret, не литерал команды/лога. 100m/64Mi → 500m/256Mi. |
| Migration initContainer | Сеть к PostgreSQL, тот же app image | Ожидание DB, SQL под advisory lock; exit 0 после нужной schema version. 100m/128Mi → 500m/256Mi. |
| Fixtures: каждая роль | Только compose сеть, 8080 | `/health`, synthetic seed/reset и fault controls. 100m/64Mi → 500m/256Mi на роль. |
| Check Caddy | 8443 HTTPS, network alias app.ukassa.test | TLS health через доверенный local CA; 50m/32Mi → 250m/128Mi. |
| Check e2e runner | Исходящий HTTPS к proxy, без опубликованного порта | Одноразовый процесс, ожидает health/completion; 500m/512Mi → 2000m/2Gi. |

Все ресурсы — настраиваемые начальные defaults без заявления о нагрузочном
измерении; compose задаёт соответствующие CPU/memory constraints.
Для app/PostgreSQL/Redis: startup period 2s/failureThreshold 60,
readiness period 5s/failureThreshold 3, liveness period 10s/failureThreshold 3,
timeoutSeconds 2. Сбой DB/Redis снимает app readiness, не вызывает app liveness
restart. S5 проверяет отключение и восстановление зависимостей, а также
данные на прежнем PVC. Probes configurable через values.

Миграции выполняет initContainer каждой replica, сериализованный advisory lock;
новая версия приложения не готова до успешной миграции. Не использовать
pre-install hook, которому ещё недоступна внутренняя БД. В compose migrations —
одноразовый service, app зависит от service_completed_successfully.
SQL изменения для upgrade совместимы с предыдущей версией во время rollout,
деструктивный откат данных не выполняется автоматически.

Для внешних PostgreSQL/Redis values отдельно задают endpoint/port/secret refs
и отключают соответствующие внутренние workload/Service/PVC. S5 рендерит
каждую комбинацию. Retain PVC не заменяет operator backup; uninstall не удаляет
финансовые данные. Chart не создаёт кластер, StorageClass, DNS или реальные Secret.

Запланированный inventory `deploy/secrets.yaml` содержит только:

| name | keys |
| --- | --- |
| ukassa-store | api-token |
| ukassa-model | api-key |
| ukassa-yookassa | mcp-token |
| ukassa-operator | password-hash |
| ukassa-postgresql | password |
| ukassa-redis | password |
| ukassa-tls | tls.crt, tls.key |

Имена/existingSecret refs настраиваются. API URL, PUBLIC_ORIGIN, модель,
DB user/database не секретны. Модельный ключ не передаётся в browser bundle.
Registry publication, реальные внешние доступы, cluster/storage и публичный
HTTPS предоставляет оператор; данный план их наличие не предполагает.

## Воспроизводимое check-окружение

Договорённость `defaults.e2e` находится здесь; корневую схему solution.yaml
дополнительным полем не расширять:

```yaml
defaults:
  e2e: docker compose -p ukassa-check --profile check run --build --rm e2e
```

Команда запускается из корня на Docker Engine и Compose v2. Host Node/Python,
БД и браузеры не нужны. Compose содержит app, migrations, PostgreSQL, Redis,
stores A/B, model stub, payment MCP stub, Caddy и e2e из готового фиксированного
Playwright image. Версия Playwright package в lockfile соответствует image;
tests/e2e монтируются из следующего интеграционного блока, зависимости
устанавливаются по lockfile внутри runner. Runner возвращает exit code тестов;
отсутствие каталога, набора тестов или lockfile — понятная ошибка, не пустой pass.
Третий Dockerfile не нужен.

Все сервисы check ждут health/completion; fixtures seed/reset/time/faults
детерминированы и включают missing images/characteristics/history, выключенный
priceHistory flag, изменение цены/резерва, пропущенные callbacks и потерянные
ответы после эффекта. A/B используют тот же app image с разной конфигурацией
и подтверждённой версией плана. Stubs не заменяют Live activation/payment.

UI/API origin `https://app.ukassa.test:8443`, alias Caddy внутри изолированной
сети проекта ukassa-check. CA создаётся только для disposable check, public
certificate передаётся runner и явно доверяется Node и браузерному trust store;
private CA key runner не нужен. Runner ждёт готовности CA/TLS. Не применять
ignoreHTTPSErrors, NODE_TLS_REJECT_UNAUTHORIZED=0 или аналогичные обходы.
Финансовое состояние — отдельный PostgreSQL volume проекта; browser artifacts
и обезличенные logs сохраняются вне production данных.

После проверки только disposable check удаляется отдельной командой:

```sh
docker compose -p ukassa-check --profile check down --volumes --remove-orphans
```

S4/S5 готовят и проверяют окружение/контракт запуска. Написание и фактический
запуск `tests/e2e` делает отдельный интеграционный блок после реализации.
Сейчас команда определена, но compose/runner не реализованы и не запускались.

## Доказательства и покрытие приёмки

Будущий `docs/evidence/release.md` хранит для каждого R01–R36 статус
pass/fail/blocked/not_verified, команду/окружение, app digest/plan version и
ссылку на обезличенные protocol/HTTP/DB/browser артефакты. Источники fixtures,
Live model, настоящий платёжный MCP и публичный release маркируются отдельно.
Выполнение readiness не доказывает публичную HTTPS-сессию.

| Требования | Стадия и наблюдаемая проверка |
| --- | --- |
| R01–R03 | S4/S5: chart/image A/B, unsupported mode errors, compose services/TLS/runner contract; реальный e2e exit code подтверждает последующий интеграционный блок. |
| R04 | S1: фактические MCP list/call и гарантии, до checkout; при недостаточности явный payment blocker. |
| R05–R08 | S2: отдельный login, отказ гостю, Live candidates A/B, validator/allowlist/activation hash+digest/reject/drift. |
| R09–R10 | S2: стандартный MCP-клиент list/call, HTTP traces A/B, ключ каждого POST, repeat/conflict prepare/cancel/event. |
| R11–R13 | S2/S3: Live модель для обеих задач, лимиты и fail-closed limiter, проверенные пицца/два кваса/pickup/≤120000 RUB minor, отказ неизвестному составу, точные деньги и ID. |
| R14–R16 | S2/S3/S5: PostgreSQL ownership/retention, foreign IDs, expired guest, Redis loss, reload; публичный HTTPS с проверкой TLS/Secure/HttpOnly/SameSite и чужого/отсутствующего Origin/forwarded. |
| R17–R18 | S3: «купи» без согласия не платит, decline/stale card, изменение состава/цены до и после согласия, истёкший резерв и новый prepare. |
| R19–R23 | S3: раздельные состояния по БД, unique constraints/конкуренция replicas, insert-before-I/O/unknown, refund dedup, lease recovery. |
| R24–R26 | S3/S5 после R04: настоящий MCP payment после согласия; ID/correlation/amount/currency/status, rejected callback/redirect, atomic success/outbox и processed/already_processed магазина. |
| R27–R29 | S3/S5: cancel vs unknown, поздняя оплата/requires_review, внешние частичные/полные возвраты и пропущенные события, process/DB restart с прежним PVC, Redis loss; отсутствие финансовых/stock дублей по БД и HTTP/MCP traces. |
| R30–R32 | S3: узкий экран, ввод/scroll/empty cart, placeholder, сравнение/график с/без данных и flag, согласие/link/status icons/return/cart reload. Browser suite создаёт следующий интеграционный блок. |
| R33–R34 | S4/S5: каждый Dockerfile/image/inventory, chart/schema/base/demo без drift, secret names/keys, ports/probes/resources/PVC, migrations и external DB/Redis. |
| R35–R36 | S2–S5: structured stdout request/order/attempt/event/integration version без cookie/секретов/диалогов, защищённый report, Loki collection/search если доступен; итоговая матрица доказательств. |

Шесть групп исходной приёмки сохраняются: (1) Helm/HTTPS/права,
(2) два OpenAPI/Live/MCP, (3) диалог/резерв/согласие/настоящая оплата/событие,
(4) повторы/unknown/цены/отказы/reload, (5) возвраты/restart/Redis,
(6) условный UI/отказ режимов/stdout/Loki. Сверка блокировок и финансовых
инвариантов использует production PostgreSQL и журналы внешних эффектов,
а не только UI или подменную БД. Если Loki отсутствует, сбор помечается
неприменимым, безопасный stdout всё равно проверяется; отдельный Loki не ставится.

## Риски и границы

- MCP может не предоставлять достаточные correlation/idempotency/reconciliation/
  refunds/authenticity гарантии. S1 устанавливает контракт, фиксирует нужное
  изменение и блокирует checkout до достаточного доказательства, сохраняя MCP-путь.
- DeepSeek endpoint может не поддержать требуемый structured output/tool calling
  или выдать неполный DSL. Нужны Live A/B и строгий отказ с защищённой диагностикой;
  фиксированный план и результаты старого эксперимента Live не заменяют.
- Между get_order и внешним списанием нет общей транзакции. Версии/резерв,
  повторная policy проверка и поздняя сверка ограничивают риск; невозможность
  исполнения после подтверждённой оплаты остаётся requires_review сотруднику.
- Неполные OpenAPI, SSRF/prompt injection и несовместимые ответы требуют
  ограниченного DSL/allowlist, лимитов, capability pause и явной новой активации.
- Concurrency, lost responses и crash требуют реальных PostgreSQL constraints,
  stable keys и lease; transport retries проверяются отдельно до checkout.
- PVC Retain, миграции и external DB/Redis требуют проверки install/upgrade/
  restore; резервное копирование и storage/cluster предоставляет оператор.
- Точные package patches/image digests и Live-доступы ещё не установлены.
  Секреты/registry/DNS/TLS/cluster не создаются этим планом. Недоступное
  доказательство остаётся not_verified/blocked, без объявления pass.
- Объём полный: UI optional-data варианты, внешние возвраты и recovery входят
  в первый выпуск. Не входят SSO, iframe, внешний MCP бизнеса, HTTP без OpenAPI,
  реальная оплата в demo, автоматическое создание refund агентом и cluster bootstrap.
