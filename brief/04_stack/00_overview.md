# Стек, архитектура и воспроизводимая поставка

## Статус и выбор нового проекта

Обзор реализует границы [продукта](../01_product.md) и [scope](../02_scope.md),
сохраняя [R01–R36](../../requirements.yaml) и решения Q1–Q4. Ни приложение,
ни перечисленные ниже deployment-файлы в этом задании не создаются.
Стек — принятый технический default нового проекта, а не обнаруженный код.
Точные совместимые patch versions, lockfile и image digests закрепляются при
реализации; этот документ не придумывает значения digest или результаты запуска.

| Слой | Выбор и назначение |
| --- | --- |
| Backend | TypeScript, Node.js 24 LTS, Fastify; один модульный монолит, одна runtime image обслуживает UI, API и MCP на 8080. |
| UI | React/Vite, статическая сборка внутри app image, общий origin с API; секреты не включаются в клиентскую сборку. |
| Долговременное состояние | PostgreSQL 17, SQL-миграции, транзакции, уникальные ограничения и блокировки для финансовых инвариантов. |
| Кеш и лимиты | Redis 7.4, изолированные ключи каталога и распределённый limiter; финансовые операции не зависят от сохранности кеша. |
| Модель | Настраиваемый OpenAI-совместимый HTTP endpoint, `deepseek-chat`, tool calling и структурированный вывод (Q3); Live-проверка генерации и диалога обязательна. |
| Магазин | Backend предоставляет нормализованный MCP поверх подтверждённого декларативного HTTP-плана, сгенерированного из OpenAPI/пояснений. |
| Оплата | Внешний MCP ЮKassa; backend вызывает настоящий `create_payment` тестового магазина после согласия. Фактический контракт — ранняя зависимость R04/Q1. |
| Упаковка/проверка | Docker multi-stage, Helm как основной выпуск; compose с HTTPS и fixtures для локального check, производные Kubernetes base/demo и зафиксированный Playwright runner. |

## Модули и ответственность

Модульные границы — sessions/chat, agent, store integration, cart/orders,
payments/refunds, durable outbox/reconciliation и operator. Они находятся
в одном приложении с общей PostgreSQL; выделенные микросервисы не требуются.
Конкретные исходные каталоги устанавливаются при реализации, без создания
дополнительных абстракций ради структуры brief.

- Sessions/chat владеет гостевой сессией, историей и проверками владельца;
  operator использует отдельную локальную сессию и password hash из Secret.
- Agent получает ограниченный контекст и нормализованные результаты по ID,
  выбирает товары/действия, но сервер подставляет авторизацию магазина,
  определяет владельца и применяет денежные/версионные ограничения.
- Store integration хранит API version/checksum, кандидатов, plan digest,
  активацию и состояние возможностей; валидирует и исполняет только разрешённый
  план. Каждая изменяющая HTTP-операция привязана к исходному operation key.
- Cart/orders хранит выбранные снимки, неизменяемые версии, согласие, external
  ID и резерв. Полного импорта каталога нет. Точный итог для pickup подтверждает
  магазин; перед оплатой выполняется `get_order` и проверка срока/состава/цены.
- Payments/refunds сохраняет попытку до сети, уникальность активной попытки,
  проверенную корреляцию, provider status и внешние возвраты. Нельзя считать
  тайм-аут доказанным отказом или автоматически повторять создание вне
  подтверждённого идемпотентного контракта, в том числе в SDK/proxy.
- Outbox/reconciliation — worker в том же приложении. Задания, стабильные
  event_id/payload, попытки и lease находятся в PostgreSQL. Успех оплаты и outbox
  сохраняются атомарно; конкурентные workers блокируют задания, восстанавливают
  зависшие lease и повторяют временные ошибки с ограниченной задержкой.
  Истечение сессии, закрытие чата и потеря Redis не прекращают эту работу.

Состояния заказа, попытки, резерва, возврата и доставки раздельны, как указано
в scope. Изменение корзины отменяет согласие старой версии. Денежные значения
хранятся как целые минимальные единицы с явной валютой; external ID неизменны.
Сумма successful refunds не превышает списание, дубликат refund ID не создаёт
новой суммы. Применение события магазином завершает существующий резерв,
а не создаёт второй расход остатков.

## Конфигурация и безопасность

`charts/ukassa/values.yaml` документирует API URL/auth refs, OpenAPI/docs sources,
model endpoint/name/secret ref, `PUBLIC_ORIGIN`, тестовый профиль MCP ЮKassa,
внутренние/внешние PostgreSQL и Redis, features, image, ports, probes, storage,
resources, лимиты и раздельные сроки session/dialogue/reservation/payment/financial.
`values.schema.json` отвергает режимы кроме
`store.integration.mode=openapi_autogenerate` и `widget.embedding.mode=same_origin`
с диагностикой поля и допустимого значения. Молчаливого fallback и переключателя
единственного режима в UI нет.

PUBLIC_ORIGIN задаётся внешним HTTPS origin. Пользовательские Forwarded и
X-Forwarded-* не являются источником доверия. Cookie-мутации, включая operator,
проверяют Origin; его отсутствие не обходит защиту. MCP-клиент и provider
callbacks имеют отдельную аутентификацию по контракту. Гостевая и операторская
cookie — Secure/HttpOnly и same-origin SameSite; ID не попадают в URL/логи.
Проверка владельца обязательна и для MCP-вызовов. Модель не получает секреты
или cookie; источники документации/магазина и адреса исполнения ограничены,
редиректы и infrastructure metadata не обходят allowlist.

Предложенные серверные defaults лимитов: вход 8000 символов, контекст 32000
токенов, 12 шагов и 60 секунд на запуск; сессия — 100000 токенов и 1 USD
расчётного бюджета по настроенному тарифу; 30 запросов/минуту с burst 10.
Это настраиваемые исходные ограничения, не измеренные показатели нагрузки.
При их превышении новые действия останавливаются с понятным сообщением;
при недоступности Redis limiter ограничиваемые действия отклоняются.

По Q4 гостевая сессия — 24 часа, переписка — 30 дней, настройки независимы.
`reservation.ttlSeconds=7200`, фактический expires_at подтверждает магазин.
Срок оплаты определяется фактическим платёжным контрактом отдельно и не
продлевает резерв. Финансовые записи/незавершённые операции не очищаются
автоматически в первом выпуске; financial retention default `0`. Очистка
переписки не каскадирует удаление денег или outbox.

stdout содержит структурированные request/order/attempt/event/integration version
для корреляции HTTP/MCP-шагов, сверки и доставки. Диалоги, токены, cookie,
секреты и иные сессионные данные в технические логи не попадают. Подробный
операторский отчёт защищён отдельно. При существующем Loki проверяется сбор
и поиск логов; отдельный Loki приложение не устанавливает.

## План реализации S1–S5

| Стадия | Работа и результат, который можно проверить |
| --- | --- |
| S1 — контракты и риски | Проверить исходники/экспорт эксперимента из commit `fa0422e3278e9a02dc1fe5ec4b44b4127f707c52` (в checkout отсутствуют). Перенести подход строгого валидатора, подтверждения и идемпотентных шагов. До checkout выполнить настоящий MCP tools/list и тестовый tools/call create_payment; обезличенно записать схему/результат, профиль, корреляцию, idempotency, транспортные повторы, восстановление неизвестного исхода, чтение статуса/возвратов, верификацию callbacks и payment expiry. Установить lockfile и контракты fixtures A/B. |
| S2 — основа и магазин | Миграции, сессии/права/origin, лимиты; генератор и валидатор плана, operator UI, версии/активация, HTTP-исполнитель и пять MCP-инструментов. Проверить A/B prepare, передачу результата между шагами, привязку ключа к каждому POST, отказы и частичную деградацию. |
| S3 — покупка и восстановление | Виджет/карточки/сравнение/график, корзина/снимки/версии/резервы; после успешного R04 — checkout, MCP-платёж, сверка, внешние возвраты и durable outbox. Проверить конкурентность/транзакции, раздельные состояния и восстановление после сбоев. |
| S4 — упаковка | Создать каждый артефакт таблицы ниже, зафиксировать все images/dependencies, values/schema/secret refs, compose HTTPS, ports/probes/resources и БД/PVC. Подготовить исполняемый интерфейс для tests/e2e отдельного интеграционного блока. |
| S5 — поставка | Собрать/запустить каждый image, проверить migrations, Helm lint/template/install/upgrade, generated base/demo и inventories, schemas/ports/probes/PVC, A/B одним chart/image и публичную HTTPS-сессию. Записать доказательства и ограничения Live/rollout без ложного pass. |

Если в S1 контракт MCP недостаточен, фиксируются блокер платёжного контура и
необходимое изменение контракта. Checkout зависит от подтверждённых гарантий;
независимые S2/S3 и упаковка продолжаются. Q1 запрещает заменять `create_payment`
прямым API/моком или трактовать молчание как разрешение. Новый человеческий gate
в brief не вводится. План ограничен S1–S5; отдельный интеграционный блок после
реализации создаёт и запускает `tests/e2e`.

### Обязательные артефакты и проверки S4/S5

Все пути таблицы — будущие артефакты реализации. Два Dockerfile ниже составляют
полный планируемый список; при добавлении любого Dockerfile/image обязательны
работы обеих стадий и запись в image inventory.

| Артефакт | S4: создать и настроить | S5: проверить |
| --- | --- | --- |
| `Dockerfile` | Единственный production Dockerfile: multi-stage UI/backend build по lockfile, один non-root runtime, порт 8080, миграционная команда тем же образом, без секретов в build args/слоях. | Чистая сборка, запуск UI/API/MCP и миграций, корректное завершение worker с возвратом lease, отсутствие секретов в image/client bundle. |
| `dev/fixtures/Dockerfile` | Один test-only image с ролями store A, store B, model stub и payment MCP stub; синтетические данные, seed/reset, управляемые часы/сбои и health endpoints. | Сборка и healthcheck каждой роли; одношаговый prepare A, двухшаговый B, повторы/отказы. Stubs явно маркируются симуляцией, не Live-доказательством. |
| `compose.yaml`, `dev/proxy/Caddyfile` | App, migrations, PostgreSQL, Redis, оба магазина, model/payment stubs, HTTPS proxy и e2e service/profile check. Health/completion dependencies, изолированные сеть и volumes, доверенный локальный CA для runner/browser. | Подъём с чистого Docker/Compose без host Node/БД/браузеров, ожидание готовности, TLS с верификацией, детерминированные reset/faults и корректный exit code команды check. |
| `charts/ukassa/Chart.yaml`, `values.yaml`, `values.schema.json`, `templates/**` | Документированные параметры, existingSecret refs, app Deployment/Service/ingress/ConfigMap, PostgreSQL StatefulSet/PVC/Service, Redis Deployment/Service, migration initContainer, настраиваемые probes и resources для workloads. | Helm lint/template A/B и external DB/Redis, отказ unsupported modes, install/upgrade без потери данных, readiness при сбоях/восстановлении. |
| `deploy/images.yaml` | Inventory всех app/fixtures images и их Node build/runtime bases, PostgreSQL, Redis, Caddy, Playwright runner: роль, окружение, фиксированная версия/digest; app/fixtures фиксируются digest релиза. | Каждая image из Dockerfile/compose/chart/base/demo учтена; нет latest, плавающих ссылок и несовпадающих версий. Каждый image собран либо проверен запуском соответствующей роли. |
| `deploy/base/**` | Генерируемые из chart базовые manifests и kustomization.yaml: app/Service/ingress/ConfigMap, PostgreSQL с PVC, Redis и ссылки на Secret. Chart остаётся единственным источником шаблонов; способ регенерации документирован. | Повторный рендер не даёт дрейфа, `kubectl kustomize deploy/base` и валидация Kubernetes-схем проходят. |
| `deploy/overlays/demo/**` | kustomization.yaml и patches: namespace, публичный HTTPS host/origin, image digest, storage и resource limits, тестовый профиль ЮKassa; без test-only fixtures в production release. | `kubectl kustomize deploy/overlays/demo`, schema validation, согласованность host/TLS/PUBLIC_ORIGIN, image/secret refs, портов/probes/PVC; smoke на предоставленном кластере. |
| `deploy/secrets.yaml` | Только inventory имён Secret и списков keys по таблице ниже, без data/stringData, значений и примеров, похожих на credentials. | Все refs chart/base/demo соответствуют inventory; значений секретов нет. Реальные Secret/TLS создаёт оператор. |

### Порты, probes, БД и ресурсы

| Сервис | Порты и размещение | Готовность и данные |
| --- | --- | --- |
| App | `0.0.0.0:8080`; ClusterIP Service 80 → 8080; ingress HTTPS 443 → Service | Startup/liveness — `GET /health/live` (процесс); readiness — `/health/ready` (PostgreSQL/schema, локальные модули, Redis limiter). Не вызывают модель/магазин/платёж. |
| PostgreSQL 17 | Внутренний 5432, ClusterIP; StatefulSet | PVC default 10 GiB, настраиваемые StorageClass/размер, сохранение при upgrade/uninstall. Startup/readiness/liveness — `pg_isready` с настроенными user/database. |
| Redis 7.4 | Внутренний 6379, ClusterIP; Deployment | Кеш может быть ephemeral; startup/readiness/liveness — аутентифицированный PING, пароль из Secret без вывода в логи. |
| Fixtures | Внутри compose, каждая роль 8080 | Health endpoint и детерминированный seed/reset; отдельные роли A/B/model/payment. |
| Check proxy | HTTPS 8443, alias `app.ukassa.test` в check-сети | Локальный CA явно доверен runner и браузеру, app origin `https://app.ukassa.test:8443`. |

Начальные настраиваемые probes для app и внутренних PostgreSQL/Redis:
startup period 2s/failureThreshold 60, readiness period 5s/failureThreshold 3,
liveness period 10s/failureThreshold 3; timeout 2s. Startup даёт приложению время
инициализации после миграций. Сбой внешней зависимости снимает readiness app,
но не вызывает каскадный restart через его liveness. S5 проверяет снятие
готовности при отказе БД/Redis и восстановление без потери финансового состояния.

Миграционный initContainer тем же app image ожидает БД и применяет SQL под
advisory lock, чтобы replicas не запускали миграции одновременно. Чистая
установка не использует pre-install hook, которому ещё недоступна внутренняя БД.
В compose migrations — одноразовый сервис; app стартует после успешного
завершения. Все сервисы check ожидаются по health/completion.

Внешние PostgreSQL/Redis настраиваются отдельно; соответствующие внутренние
workloads/PVC не создаются. Порты БД/Redis не публикуются наружу. При внутренней
БД перезапуск использует тот же PVC; сохранение PVC при uninstall не заменяет
резервное копирование оператором. Redis не хранит финансовую идемпотентность.
Для всех workloads задаются requests/limits; demo app исходно requests
250m CPU/256Mi, limits 1000m/1Gi. Остальные значения фиксируются в values на S4,
без заявления о проведённом нагрузочном измерении.

### Inventory Secret: только имена и ключи

`deploy/secrets.yaml` является inventory, не готовым Secret с заполненными
полями. Имена/existingSecret refs настраиваемы; запланированные default refs:

| name | keys |
| --- | --- |
| `ukassa-store` | `api-token` |
| `ukassa-model` | `api-key` |
| `ukassa-yookassa` | `mcp-token` |
| `ukassa-operator` | `password-hash` |
| `ukassa-postgresql` | `password` |
| `ukassa-redis` | `password` |
| `ukassa-tls` | `tls.crt`, `tls.key` |

Дополнительный ключ проверки уведомлений допустим только при необходимости,
установленной фактическим контрактом. Подпись webhook не предполагается без
доказательства. API URL, PUBLIC_ORIGIN, имя модели и user/database не секретны.
Секретные значения не включаются в committed values, manifests, images или логи.

## Воспроизводимое check-окружение

Непустой интерфейс `defaults.e2e` для последующей конфигурации проверок (R03):

```yaml
defaults:
  e2e: docker compose -p ukassa-check --profile check run --build --rm e2e
```

Фрагмент задаёт договорённость brief, а не расширяет строгую корневую схему
requirements.yaml. Команда запускается из корня на Docker Engine с Compose v2.
Host Node/Python/PostgreSQL/браузеры не нужны. Сервис `e2e` использует
зафиксированный Playwright image, монтирует созданные отдельным интеграционным
блоком `tests/e2e`, устанавливает зависимости по lockfile и возвращает код тестов.
Отсутствие набора тестов должно завершаться ошибкой с объяснением, не пустым
успехом. Runner использует готовый image, третий Dockerfile не нужен.

Compose поднимает app, migrations, PostgreSQL, Redis, A/B stores, model stub,
payment MCP stub и Caddy. Профиль check использует общий UI/API origin
`https://app.ukassa.test:8443`, alias proxy в изолированной сети и доверенный
локальный CA в runner/browser. Отключение TLS verification не является
доказательством HTTPS. Для A/B меняется конфигурация магазина и подтверждённая
версия плана, не app image. Fixtures включают варианты с/без характеристик и
истории цен, включая выключенный feature flag; управляют отказами, временем,
изменением цен/резерва и потерей ответов. Артефакты браузера и обезличенные логи
сохраняются отдельно от production данных.

Disposable volumes относятся только к проекту `ukassa-check`. Удаление после
проверки — отдельная команда для этого окружения:

```sh
docker compose -p ukassa-check --profile check down --volumes --remove-orphans
```

Эта команда не применяется к production PVC. Подъём окружения/интерфейса
входит в S4/S5; написание и запуск tests/e2e выполняет последующий явный
интеграционный блок. В этом задании команда ещё не реализована и не запускалась.

## Границы доказательств и оставшиеся риски

| Проверка | Что подтверждает | Что остаётся отдельно |
| --- | --- | --- |
| Детерминированный compose/stubs | UI, состояния/отказы, повторяемость и восстановление на синтетических данных | Не подтверждает Live-модель, настоящий MCP ЮKassa или публичный Helm release. |
| Live-модель и HTTP/MCP A/B | Генерация/активация разных планов и штатные tools/list/call, HTTP-порядок/ключи одно-/двухшагового prepare | Не подтверждает платёжный контракт или поступление денег. |
| Настоящий тестовый платёжный MCP | R04 до checkout, затем R24–R28: create_payment, корреляция/сумма/валюта/статус, unknown/reconciliation, внешние возвраты | Требуются реальные доступы и достаточные гарантии; прямой API или stub не закрывают критерий. |
| Helm release на предоставленном кластере | Install/upgrade, storage/probes/resources, UI/API под публичным HTTPS | Readiness не заменяет создание гостевой сессии через публичный HTTPS с проверкой TLS/cookie и отказом чужому Origin. |

S5 проверяет остановку процесса до/после внешней операции, БД на прежнем PVC,
потерю Redis, повтор доставки и восстановление lease; финансовые инварианты
сверяются по БД и HTTP/MCP-журналам, не только UI. Полный сценарий включает
потерянный ответ провайдера, две вкладки/replicas, цену до и после согласия,
истёкший резерв, недоступность магазина после succeeded, позднюю оплату,
внешние возвраты и пропущенные уведомления. Отчёт сопоставляет R01–R36 со всеми
шестью группами приёмки, маркирует fixtures/Live/MCP/HTTPS отдельно.

Внешние доступы, registry publication, кластер, storage, DNS и публичный TLS
предоставляет оператор. Нет доступов или достаточного контракта — результат
непроверен/блокирован, не pass. Исходники эксперимента, Live-совместимость
endpoint и гарантии платёжного MCP предстоит получить; точные версии/digests
и ресурсы зависимостей предстоит закрепить. Дополнительного интервью и новых
решений взамен Q1–Q4 этот brief не требует.
