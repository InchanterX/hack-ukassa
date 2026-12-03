# План первого выпуска ukassa

## Основание и статус

Это проект реализации нового приложения по [requirements.yaml](requirements.yaml),
[brief](brief/01_product.md), [scope](brief/02_scope.md),
[стеку](brief/04_stack/00_overview.md) и [DECISIONS.md](DECISIONS.md).
Все R01–R36 обязательны; Q1–Q4 revision 5 от
`2026-12-03T07:13:52.741585Z` обязательны и не открываются повторно.
Приоритет стадий определяет порядок зависимостей, а не сокращает выпуск.

Проверяемый snapshot — `256585fc5a421677b00afd1bddb7c0e06d3f97c6`:
есть готовые SPEC/contracts/tasks/coverage и план, но нет приложения, БД,
chart, Dockerfile или тестов. В этой задаче адресно исправляются только
`PLAN.md` и `solution.yaml`; остальные существующие документы читаются,
а пути реализации остаются будущими артефактами. Сборка, Live-вызовы и rollout
не выполнены. Ограничения текущего и исторического authoring-раундов относятся
к работе над документами и не становятся постоянными требованиями продукта.
`solution.yaml` содержит только `approach` (текст), `components` и `risks`
(списки текстов), согласно payload модели `SolutionPlan`.

План сохраняет весь первый выпуск. Завершение кода означает подготовленные
исходники, Dockerfiles, chart/manifests, воспроизводимые локальные проверки и
честный отчёт доступных доказательств. Следующий integration-блок создаёт и
запускает `tests/e2e`; штатный build-блок выполняет окончательную сборку и push,
фиксирует реальные registry digests и поставочные manifests; deploy-блок
развёртывает приложение. Install/upgrade, публичная HTTPS-сессия и полная
Live-приёмка обязательны после предоставления окружения и развёртывания,
но не являются условием завершения кодовых задач. Исключение по порядку —
уже принятое Q1: реальный платёжный MCP проверяется **до реализации checkout**.
Оператор предоставляет доступы и окружение; ручной публикации OCI от него
не требуется. Conductor владеет scheduling/publication/acceptance.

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
Точные совместимые patch versions, lockfile и immutable upstream image refs
закрепляются при реализации; окончательные app/fixtures registry digests выдаёт
build-блок. До него локальные source-revision tags служат только проверкам;
они не объявляются release digest. Entrypoints — `server/src/app.ts`,
`server/src/config.ts`, `web/src/main.tsx`; миграции —
`server/db/migrations/*.sql`. Модули находятся в
`server/src/modules/{sessions,operator,model,plan,executor,integration,store,mcp,agent,orders,payment-provider,payments,refunds,outbox,reconciliation}`
по уже выбранным границам SPEC/contracts. Нормативные wire/state контракты
находятся в `contracts/`; будущий `docs/contracts/payment-observed.md` содержит
только фактическую привязку внешнего MCP, а не вторую нормативную копию.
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

S1–S3 ниже — предметная последовательность снятия рисков. Существующий
исполнительский DAG использует S4 scaffold и S5 implementation: T01/T02
создают основу, а работы S1–S3 выполняются соответствующими S5-задачами.
Это не дополнительные стадии pipeline; S6 не добавляется.

| Стадия | Файлы / работа | Завершение реализации и отдельные доказательства |
| --- | --- | --- |
| S1 — контракты и риск оплаты | `contracts/`, `docs/contracts/payment-observed.md`, `scripts/payment-probe/**`, `docs/evidence/payment/**`; аудит эксперимента, SDK/lockfile и fixture-контрактов A/B. | T03 получает фактические tools/list и тестовый tools/call create_payment через механизм ниже. Достаточные гарантии обязательны до checkout. Недостаток доступа/доказательств/контракта блокирует эту prerequisite, сохраняет MCP-путь и не останавливает независимые задачи. |
| S2 — основа и магазин | `package.json`, `package-lock.json`, `server/src/**`, `server/db/migrations/**`, `web/src/operator/**`; сессии, origin/ownership, лимиты, генератор/валидатор, активация/HTTP executor и `/mcp`. | Локальные проверки на PostgreSQL 17 и HTTP/MCP fixtures: пять tools, один prepare A, два POST B с исходным ключом и estimate chaining, отказы/activation/reject/drift. T07/T09 реализуют настоящий настраиваемый Live-адаптер и сценарии его проверки; Live-генерация/диалог A/B принимаются отдельно при доступе, не блокируют завершение адаптера и offline checks. |
| S3 — покупка и восстановление | `web/src/widget/**`, agent/orders/payment-provider/payments/refunds/outbox/reconciliation, финансовые миграции. | UI/orders не зависят от платёжного блокера. Реализация checkout начинается только после достаточного R04/T03 evidence и S2 policy. Конкурентность/сбои/состояния проверяются локально на настоящем PostgreSQL; интегрированный фактический MCP create после согласия, внешние возвраты и Live-доставка подтверждаются позднее отдельно. |
| S4 — упаковка | T01/T02: все артефакты следующей таблицы, documented values/schema, lockfiles, upstream refs, HTTPS Compose и runner interface. | Созданы код и конфигурация каждого Dockerfile/image/manifest, ports/probes/resources/secret refs/storage. Незавершённые capabilities явно unavailable. Интерфейс для отдельного integration-блока подготовлен без создания `tests/e2e`. |
| S5 — реализация и локальная проверка поставки | T22 завершает независимую упаковку, T23 повторяет локальный build/run/check после feature-модулей, T24 готовит сценарии и `docs/evidence/release.md`; `docs/operations.md`. | Чистые локальные сборки/запуски обоих Dockerfile, миграции, lint/template/schema/kustomize/drift/inventory и recovery checks. T24 завершён при готовых сценариях, матрице R01–R36 и отчёте доступных локальных доказательств с явными оставшимися Live-пунктами. Published image, Helm rollout и публичный HTTPS pass здесь не требуются. |

Следующий явный integration-блок пишет и запускает `tests/e2e` после реализации.
Build-блок окончательно собирает и публикует images, записывает реальные OCI
manifest digests и формирует поставочные manifests тем же render-скриптом.
Deploy-блок выполняет deployment; Live/release acceptance после него проверяет
install/upgrade, A/B с одним chart/digest, публичный HTTPS, PVC и реальные
интеграции. Эти обязательства не превращаются в задачи реализации или S6.
Узкие component/SQL/protocol checks принадлежат реализации; подменная БД
не доказывает блокировки PostgreSQL.

### Q1: операторский evidence/access до checkout

T03 подготавливает probe и описание требуемого evidence без доступа к ключам.
Оператор предоставляет один из двух явных способов исполнения:

1. Запускает `scripts/payment-probe/**` в разрешённой ему среде с настоящим
   MCP тестового магазина и передаёт обезличенный evidence bundle как
   attachment/artifact штатного канала Orchestra. Manifest bundle содержит
   SHA-256 файлов, время, версию probe/SDK/transport, несекретный endpoint/profile
   тестового магазина, schema tools/list, входы/результаты tools/call и трассы
   проверок. Маскирование сохраняет устойчивую связь local attempt/key/provider
   ID и точные суммы/валюты/статусы; секретов, cookie и платёжных ссылок с
   чувствительными параметрами в bundle нет. Хеш проверяет целостность,
   а действительность provider calls подтверждается происхождением от
   операторского запуска и наблюдаемыми результатами, не самим хешем.
2. Предоставляет авторизованный runner с сетевым доступом к тестовому MCP и
   scoped runtime credentials через защищённый file mount/secret injection.
   Доступность runner/пути и разрешённый профиль фиксируются явно; значения
   не передаются в Git, shell arguments или отчёт. Probe сохраняет тот же
   обезличенный bundle. Доступ к Kubernetes Secret приложения у Musician
   не предполагается и не является механизмом передачи доступа.

В обоих вариантах T03 проверяет происхождение/полноту evidence и сопоставляет
реальные tools/поля с `contracts/payment-mcp.md`: корреляция, идемпотентность
повтора и отличающихся аргументов, retries SDK/transport/proxy, восстановление
после потерянного ответа без второго эффекта, authenticated status, refund
pagination/discovery, verification callbacks и отдельный payment expiry.
Bundle должен содержать наблюдения каждого обязательного свойства, а не только
описание или скриншот успешного платежа. Подпись/metadata прямого API не
предполагаются. Если гарантий недостаточно, описывается необходимое изменение
MCP; если доступа/evidence нет, указывается отсутствующий артефакт/доступ.
Оба случая — блокирующая prerequisite R04/T03, а не разрешение на mock/direct API.
Checkout T16 и зависящие финансовые реализации не начинаются до её закрытия;
sessions, integration, orders, UI, fixtures и упаковка продолжаются. Это
исполнение принятого Q1, без нового человеческого approval gate.

Для T07/T09 и поздних Live-сценариев используется аналогичный операторский
runner/evidence channel с модельным endpoint и разрешёнными синтетическими
данными. Отсутствие такого доступа оставляет Live AC `not_verified`, но
позволяет завершить adapter code, конфигурацию и offline checks. Static fixture
план не подменяет продуктовую Live-генерацию; продукт сохраняет ручную
активацию интегратором по version ID/OpenAPI hash/plan digest.

### Tiers и уточнение существующих задач

T1 — наиболее сложная/критичная работа; T2 — обычная реализация; T3 — только
ограниченная работа меньшей сложности. T3 не считается самым сильным tier.
Для текущего состава разумно назначить T1 задачам T03–T10, T12, T15–T18, T21:
провайдерный контракт, SQL/бюджеты/конкурентность, security, исполнение планов,
согласие, деньги и проверка их отказов. T01/T02, T11, T13/T14, T19/T20,
T22/T23/T24 — T2. Комплексные имеющиеся задачи не дробятся ради назначения T3;
будущая ограниченная редактура/индексация evidence может использовать T3.

| Задачи | Конкретное исправление для владельца DAG/контрактов |
| --- | --- |
| T03 | Probe/adapter implementation и evidence ingestion; реальная R04 prerequisite закрывается только достаточным операторским bundle либо разрешённым runner. Missing access сохраняет payment blocker. |
| T07/T09 и подобные Live AC | Отделить завершение кода и offline checks от поздней Live compatibility/generation/activation. Не предполагать доступ к Kubernetes Secret. Сохранить полномочия интегратора и product Live functionality. |
| T02/T22/T23 | Локально проверить оба Dockerfile, каждую роль, packaging и производные manifests. Upstream images фиксированы; app/fixtures имеют локальную source-revision reference до build. Финальные build/push/digests и поставочные manifests выдаёт build-блок, deploy исполняет deployment. |
| T24 | Подготовить воспроизводимые сценарии, матрицу и отчёт доступных локальных evidence. Не требовать registry image, public HTTPS, Helm install/upgrade или эксплуатационную приёмку до integration/build/deploy. Поздние Live-критерии остаются обязательными и непройденными до фактической проверки. |

## S4/S5: полный состав упаковки

Полный планируемый список Dockerfile: корневой `Dockerfile` и
`dev/fixtures/Dockerfile`. Runner использует готовый image. Любой добавленный
Dockerfile/image требует работ обеих стадий, локальной сборки/запуска в S5 и
записи в inventory. Это проверочные сборки; окончательный build/push делает
штатный build-блок, не оператор вручную.

| Артефакт | S4 — создать и настроить | S5 — локально проверить; передать последующим блокам |
| --- | --- | --- |
| `Dockerfile` | Multi-stage UI/server build по package-lock, один non-root Node 24 runtime с UI/API/MCP и миграционной командой, 8080, без build secrets. | Чистая локальная сборка, запуск UI/API/MCP и migrations тем же образом, UID/порт, SIGTERM/drain, release/expiry lease; секретов нет в слоях/client bundle. Окончательный image и registry digest — build-блок. |
| `dev/fixtures/Dockerfile` | Один test-only image, роли store-a/store-b/model/payment-mcp, synthetic seed/reset, управляемое время/сбои и `/health`. | Локально собрать image и запустить каждую роль; health, один prepare A, два шага B, идемпотентность/timeout/reset/faults. Все результаты fixture; final fixture image при необходимости собирает build-блок. |
| `compose.yaml`, `dev/proxy/Caddyfile`, `dev/checks/**` | App, одноразовые migrations, PostgreSQL, Redis, обе stores, model/payment stubs, HTTPS Caddy, pinned checks и profile check/e2e. Completion/health зависимости, отдельная сеть/volumes, local CA. | `docker compose config`, clean local build/up, app после migrations, health всех ролей, HTTPS с доверенным CA, deterministic reset. Runner ошибается без tests; настоящий tests/e2e и его exit code проверяет последующий integration-блок. |
| `charts/ukassa/{Chart.yaml,values.yaml,values.schema.json,templates/**}` | App Deployment/Service/Ingress/ConfigMap, migration initContainer, PostgreSQL StatefulSet/PVC/Service и Redis Deployment/Service. Configurable API/auth/OpenAPI/docs/model/origin/MCP/DB/Redis/features/retention/limits/images/ports/probes/resources/storage, existingSecret refs. Enum только openapi_autogenerate/same_origin. | `helm lint/template` A/B, все internal/external DB/Redis комбинации, invalid modes, ports/probes/resources/secret refs, отсутствие fixtures в release. Install/upgrade, replica migrations/PVC/readiness на целевом кластере — поздняя проверка после deploy; сценарии подготовлены в коде. |
| `deploy/images.yaml` | Inventory app/fixtures, каждого Node build/runtime base, PostgreSQL 17, Redis 7.4, Caddy, Playwright и check-tool images: роль, окружение, фиксированная upstream версия/digest. Для app/fixtures описаны build context/Dockerfile/local reference и источник будущего digest из build output. | Каждая FROM/image во всех Dockerfile/compose/chart/base/demo учтена. Upstream refs не плавают; local builds/role runs проверены, app/fixtures digest честно pending build. Build-блок фиксирует реальные OCI manifest digests, не Docker config ID; обновляет inventory и поставочные refs согласованно, без выдуманных digest/ручной публикации. |
| `deploy/base/**`, `scripts/render-deploy.sh` | Chart-generated app/Service/Ingress/ConfigMap, PostgreSQL/PVC, Redis/Secret refs и `kustomization.yaml`. Детерминированный render по documented release/namespace/values/image inputs; chart — единственный template authority. | Повторный локальный render даёт нулевой diff. `kubectl kustomize deploy/base`, strict Kubernetes schema по выбранной версии, ports/probes/resources/PVC/image/secret refs. До build используются явные local refs, затем build формирует поставочную производную с настоящим digest. |
| `deploy/overlays/demo/**` | `kustomization.yaml`, patches namespace/публичного host/TLS/PUBLIC_ORIGIN/storage/resources/test ЮKassa profile и параметр release image ref. Без fixtures/stubs в публичном release. | Локальные kustomize/schema/drift и host/TLS/origin/refs/ports/probes/PVC проверки. Build подставляет release digest при формировании поставочных manifests; deploy использует их. Smoke/публичный HTTPS принимаются после deployment, а не как условие S5 code completion. |
| `deploy/secrets.yaml` | Только inventory `name`/`keys` из таблицы ниже, не Kubernetes Secret manifests; без data/stringData/значений/credential-shaped примеров. | Сверить каждый chart/base/demo ref с inventory, проверить отсутствие значений. Реальные Secret/TLS — оператор. Notification key добавляется только по проверенному S1 контракту. |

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
данные на прежнем check volume. Сценарий проверки cluster PVC готовится
в S5 и выполняется после deploy. Probes configurable через values.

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
Оператор предоставляет реальные Secret, внешние доступы, registry access,
cluster/storage, DNS и публичный TLS. Финальные build/push и release digests
принадлежат build-блоку, deployment — deploy-блоку; данный план не предполагает
наличие этих ресурсов в authoring/check среде.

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

T24 подготавливает `docs/evidence/release.md`: для каждого R01–R36 и всех шести
групп исходной приёмки — сценарий/команда, владелец проверки, среда, source
revision, источник данных и ссылки на доступные обезличенные артефакты.
Статусы `pass/fail/blocked/not_verified` относятся к конкретному наблюдению.
При локальной проверке указываются local image reference и source revision;
registry digest добавляется из build output позднее, не выдумывается.
Для интеграции сохраняется tuple version ID/OpenAPI hash/plan digest.

В отчёте раздельны code/component, fixtures, integration e2e, Live model,
actual payment MCP и public Helm release. Локальный pass не закрывает Live AC.
После integration/build/deploy отчёт дополняется фактическими доказательствами;
до этого отсутствие live окружения — `not_verified`, а отсутствие достаточного
раннего Q1 evidence — `blocked` для checkout. Подготовленный отчёт может быть
завершён как кодовая задача, сохраняя открытые обязательства выпуска.

| Требования | Реализация / доступные локальные доказательства | Отдельная обязательная поздняя проверка |
| --- | --- | --- |
| R01–R03 | S4/S5 chart/images A/B, unsupported mode errors, Compose/TLS/runner interface. | Integration подтверждает настоящий e2e exit code; build фиксирует registry digest, deploy развёртывает один chart/digest A/B; release acceptance проверяет публичный origin. |
| R04 | S1/T03 проверяет операторское реальное MCP list/call evidence до checkout; при недостаточности явный payment blocker. | Продуктовый платёж после согласия отдельно доказывает R24, ранний probe не заменяет его. |
| R05–R08 | S2 отдельный login, отказ гостю, validator/allowlist/activation hash+digest/reject/drift на fixtures. | Live candidates A/B через настроенную модель, отчёт и явная активация интегратором. |
| R09–R10 | S2 стандартный MCP-клиент list/call, HTTP traces A/B, каждый POST key, repeat/conflict prepare/cancel/event. | Те же стандартные MCP вызовы после Live-генерации/активации A/B одним release. |
| R11–R13 | S2/S3 adapter/лимиты/fail-closed limiter, пицца/два кваса/pickup/≤120000 копеек RUB, отказ неизвестному составу, точные деньги/ID. | Live совместимость генерации и диалога, наблюдаемый покупательский сценарий. |
| R14–R16 | S2/S3/S5 PostgreSQL ownership/retention, foreign IDs/expired guest/Redis loss/reload, Origin/forwarded checks в локальном TLS окружении. | Публичный HTTPS с верификацией TLS, реальной гостевой сессией/Secure/HttpOnly/SameSite, отказом чужому/отсутствующему Origin и разделением оператора. |
| R17–R18 | S3 «купи» без согласия не платит, decline/stale card, цена/состав до и после согласия, expiry/new prepare. | Интегрированный основной сценарий и подтверждение текущей версии; browser suite принадлежит integration. |
| R19–R23 | S3 раздельные состояния в БД, unique constraints/replica concurrency, insert-before-I/O/unknown, refund dedup/lease recovery. | Проверка тех же гарантий на поставленном release с настоящим provider contract. |
| R24–R26 | После R04 component checks подтверждают exact IDs/correlation/Money/status, rejected callback/redirect, atomic success/outbox и fixture ack. | Настоящий test MCP create после согласия, подтверждённая сумма/валюта/статус и processed/already_processed магазина; одна бизнес-операция. |
| R27–R29 | S3/S5 cancel vs unknown, late requires_review, refunds/missed events, process/DB restart с прежним check volume, Redis loss и lease. | Live external full/partial refunds/reconciliation и deployed PG с прежним PVC; нет финансовых/stock дублей по DB/HTTP/MCP traces. |
| R30–R32 | S3 UI component checks: narrow/input/scroll/empty cart, placeholder, сравнение/график с/без данных/flag, consent/link/status/refund/reload. | Отдельный integration-блок создаёт и запускает browser `tests/e2e`. |
| R33–R34 | S4/S5 каждый Dockerfile/image/inventory, chart/schema/base/demo без drift, secret names/keys, ports/probes/resources/PVC config и internal/external DB/Redis render. | Build outputs согласуют финальные digests/manifests; после deploy install/upgrade/migrations/PVC retention и probes outage/recovery. |
| R35–R36 | S2–S5 stdout correlation/redaction, protected report, полная матрица доступных evidence/оставшихся сценариев. | Loki collection/search при существующем Loki и финальный отчёт реальных Live/release наблюдений. |

Шесть групп приёмки: (1) Helm/HTTPS/права, (2) два OpenAPI/Live/MCP,
(3) диалог/резерв/согласие/настоящая оплата/событие, (4) повторы/unknown/цены/
отказы/reload, (5) возвраты/restart/Redis, (6) условный UI/отказ режимов/stdout/
Loki. Финансовые инварианты проверяются по настоящему PostgreSQL и журналам
эффектов, не только UI. Без Loki сбор помечается неприменимым, безопасный
stdout проверяется; отдельный Loki не ставится. Readiness не доказывает
публичную HTTPS-сессию.

## Риски и границы

- Нет проверенного раннего operator evidence/access для MCP. T03 требует
  реальных list/call и correlation/idempotency/recovery/status/refunds/
  authenticity/expiry. Без достаточного evidence блокируется checkout,
  описывается отсутствующий доступ/артефакт либо изменение MCP; независимая
  реализация продолжается. Direct API/mock не заменяют Q1.
- DeepSeek endpoint может не поддержать structured output/tool calling или
  выдать неполный DSL. Adapter/offline checks завершаются независимо;
  Live A/B остаются обязательными `not_verified` до операторского доступа.
  Статический план и исторический эксперимент не закрывают Live приёмку.
- Между get_order и списанием нет общей транзакции. Версии/резерв, повторная
  policy проверка и поздняя сверка ограничивают риск; невозможность исполнения
  после подтверждённой оплаты остаётся requires_review сотруднику.
- Неполные OpenAPI, SSRF/prompt injection и несовместимые ответы требуют
  ограниченного DSL/allowlist, лимитов, capability pause и явной новой активации.
- Concurrency/lost responses/crash требуют PostgreSQL constraints, стабильных
  ключей и lease; transport retries проверяются отдельно до checkout.
- PVC Retain, миграции и external DB/Redis требуют локальных recovery checks
  и позднего install/upgrade/restore на целевом storage. Оператор предоставляет
  backup/cluster/storage; code completion не утверждает их runtime-проверку.
- Точные package patches/upstream refs фиксируются реализацией; app/fixtures
  release digests ещё не существуют и получаются штатным build-блоком. Реальные
  Secret/registry access/DNS/TLS/cluster — оператор. Недоступные Live/rollout
  доказательства остаются `not_verified/blocked`, не `pass`.
- Объём полный: optional-data UI, внешние возвраты и recovery входят в первый
  выпуск. Не входят SSO, iframe, внешний MCP бизнеса, HTTP без OpenAPI, реальные
  деньги в demo, автоматическое создание refund агентом и cluster bootstrap.
  Ограничения authoring, отсутствие ключей или временно unavailable capability
  не уменьшают утверждённый продуктовый объём.

## Остаточные блокеры alignment и штатного Gate

Эти исправления внесены только в owned `PLAN.md` и `solution.yaml`.
Ниже — конкретный handoff владельцам остальных документов для штатного
alignment/человеческого Gate Conductor; это не новый approval gate и не
утверждение, что весь репозиторий уже согласован.

1. `tasks.yaml`: изменить AC T23 (финальные registry digests/OCI publication),
   T24 (обязательный public HTTPS/Helm rollout/Live pass до завершения кода),
   T07/T09 (Live completion vs offline adapter), T03 (операторский evidence/access
   механизм). T02/T22 также должны различать local refs и release build outputs.
   Исправить tier assignments по таблице выше; сохранить независимые ветви при
   блокировке R04 и не добавлять зависимость от registry/кластера к code tasks.
2. `SPEC.md` Packaging/Verification/Limits, `contracts/deployment.md` и
   `contracts/payment-mcp.md`: согласовать владельцев build/push/deploy,
   раннюю Q1 prerequisite, локальную проверку vs поздние Live-сценарии.
   Сейчас deployment contract требует ручную OCI publication оператором,
   payment contract включает T24 в незавершённые из-за provider access.
   Финансовая приёмка остаётся открытой, но подготовка локального отчёта T24
   не должна зависеть от наличия публичного release.
3. `coverage.yaml`: сохранить все R01–R36 и шесть групп; проверить ссылки после
   уточнения AC. T24 — подготовка/агрегация evidence, не доказательство всех
   внешних критериев. Явно отразить поздних владельцев integration/build/deploy/
   release acceptance в SPEC/матрице без фиктивных выполненных задач.
4. Внешние факты остаются открыты: достаточный real payment MCP evidence/access
   до checkout (блокирующий R04); Live модель/планы A/B и продуктовый MCP payment,
   финальный registry digest и публичный Helm/HTTPS/PVC acceptance — на своих
   последующих шагах. Отсутствие доказательств не означает отказ от полного
   выпуска или разрешение подмены. Полный аудит эксперимента остаётся S1/T06.

Сохраняются supplied `module:architecture-patterns@2` и
`skill:codebase-design@1`: авторитетный owner каждого инварианта, глубокие
модули с ordering/errors/recovery, I/O вне SQL-транзакций и проверки реальных
границ отказа. Выбранные инструкции не меняются и не дополняются новыми gates.
