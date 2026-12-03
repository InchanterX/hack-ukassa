# State v1

## Persistence and ownership

PostgreSQL 17 — единственный источник истины. Нужны записи:

| Таблицы/группа | Обязательные связи и поля |
| --- | --- |
| guest_sessions, operator_sessions, mcp_credentials | hashed opaque credential, principal, store_id, issued_at/expires_at/revoked_at; operator role отдельно; machine scope не шире гостевого владельца. |
| conversations, messages, carts, selected_snapshots, tool_results | owner principal/store, dialogue TTL, result TTL, immutable selected detail, optimistic cart revision. Не полный каталог. |
| integration_versions, integration_capabilities | source URL/checksum/API version, canonical plan/digest, candidate/active/rejected, validated_at, capability status/reason/dependencies. |
| order_versions, consents, reservations | local/external IDs, current version, integration reference, immutable lines/prices/total/fulfillment, store version, reservation ID/expires_at, owner consent timestamp/version. |
| operation_steps | store/integration/tool/operation key, canonical args fingerprint, step ID, stable derived binding, persisted result and effect status. |
| payment_attempts | order version/owner/store, key/correlation before I/O, provider ID/link, expected money, status, verified evidence reference, next_reconcile_at. |
| refunds | unique provider refund ID in provider/store scope, payment/order links, money, status, provider timestamp if present. |
| outbox | stable event_id, immutable payload hash, delivery status, attempts/last error/next_at, lease_token/lease_until, ack. |
| reconciliation_jobs, agent_usage | durable attempt/refund jobs; session token/cost counters and run deadlines shared between replicas. |

FK не каскадируют удаление финансов/заданий из session/conversation. Истёкший
principal может оставаться технической связью без действующего credential.
Каждая public repository query принимает серверный owner/store context;
внутренние worker queries используют узкий service context. Чужой ID не раскрывает
запись. Operator получает review view по отдельному праву, без гостевого обхода.
Order хранит current_version reference; старые версии, consent и integration
reference остаются неизменными. Изменяемые статусы хранятся отдельно от снимка.

Redis: TTL catalogue keys включают store/integration version; персональные —
principal. Rate limit атомарен и fail-closed при Redis outage. Session cost/token
budget долговременен в PG. Cache loss не меняет attempts/keys/consents/outbox.
Financial workers продолжаются независимо от Redis limiter.

## State machines

| Сущность | Разрешённые переходы и guard |
| --- | --- |
| order | prepare → awaiting_confirmation; current consent → awaiting_payment; verified success → paid_pending_business; business ack → paid_confirmed; доказанно unpaid cancel + store ack → canceled; verified late paid + business cannot fulfill → requires_review. Новый prepare создаёт новую версию, не переписывает оплаченный снимок. |
| attempt | insert → created; достоверно создан → pending; неопределённый send/crash/timeout → unknown; verified provider result → succeeded/canceled; доказанно не создан → failed_to_create. created/pending/unknown могут сразу получить verified terminal result. unknown → pending только при достоверно найденном действующем платеже; succeeded необратим, refund отдельный. |
| reservation | store-confirmed active → committed при payment event ack; active → released при доказанно unpaid store cancel ack; active → expired по фактическому expires_at/сверке. Late success не стирается expired; store commit после expiry допускается только по подтверждению магазина, иначе review. |
| refund | обнаружение → pending/succeeded/canceled; pending → succeeded/canceled только достоверно; succeeded не становится canceled из-за устаревшего callback. |
| delivery | insert pending → processing (claim lease) → delivered (ack) или needs_retry (ошибка/lease expiry); needs_retry → processing по next_at. delivered терминален. |

Неперечисленный/регрессивный переход даёт state_conflict либо идемпотентный
no-op уже подтверждённого результата. Отмена магазина не может отменить
verified succeeded. Проверенный поздний success после локальной отмены/expiry
всегда сохраняется и сверяется с магазином, при невозможности requires_review.
Отказ исполнения признаётся только явным бизнес-ответом; timeout не даёт review
вместо повторной доставки. Refund не меняет order в unpaid.

## Transactions and concurrency

- Money: BIGINT minor + currency, positive item quantity, checked arithmetic,
  суммы строк точны, подтверждённый total включает выбранное получение; валюта
  едина. Без явной store-разбивки charges нельзя выводить total только из
  товарных строк или приписывать магазину неуказанные налоги/сборы.
- Partial unique index по order_version_id WHERE attempt status IN
  (created,pending,unknown,succeeded). succeeded сохраняет запрет повторного
  списания навсегда. Unique provider payment ID, unique provider refund ID,
  unique event_id, unique operation key scope + immutable args fingerprint.
- prepare сохраняет operation intent до изменяющих HTTP steps. Каждый step и
  результат durable, исходный key связан с каждым POST. Повтор с изменёнными
  args — conflict до сети; эффект не повторяется без доказанного safe replay.
- begin payment: get_order вне SQL transaction; затем короткий lock order/current
  version, owner/consent/fingerprint/reserve deadline recheck; insert attempt/key/
  correlation; commit; MCP I/O. Перед send проверяется оставшийся reserve срок.
  Не держать SQL lock через network. Не обещать распределённую атомарность;
  любые поздние расхождения обрабатывает reconciliation.
- Crash после commit до/после send оставляет recoverable intent; worker сначала
  ищет исход по verified correlation. created без ответа не превращается в
  failed_to_create; второй create запрещён вне доказанного идемпотентного MCP.
- apply verified payment: lock attempt/order, проверка ID/correlation/money/status;
  в одной transaction succeeded + paid_pending_business + outbox/payment job.
  Rollback не оставляет успех без event; duplicate callback — no-op.
- apply refund: lock исходный payment, unique refund ID, проверить currency/links,
  sum succeeded ≤ captured amount. success + stable refund outbox атомарны.
  pending/canceled не увеличивают successful sum, дубли не увеличивают её снова.
- claim jobs: SELECT FOR UPDATE SKIP LOCKED, fencing token/lease_until; network
  после commit. Ack/retry возможен только текущим lease token. Просроченный
  processing восстанавливается. Bounded exponential backoff+jitter, delay cap
  configurable; нет TTL удаления незавершённых jobs и конечного отказа без записи.
- delivered только processed/already_processed с соответствующим event_id;
  payment ack ставит paid_confirmed и committed без второго stock decrement.

## Retention and recovery

Default session 86400 seconds, dialogue 30 days, requested reserve 7200 seconds
независимы. Фактический резерв подтверждён API, payment expiry устанавливается
MCP probe отдельно. Financial retention default 0; автоматическое удаление
финансов и незавершённых jobs в первом выпуске отключено. Cleanup dialogue
не затрагивает finances/outbox. Истёкшая cookie или новый гость не открывает
старые записи. Active cookie reload получает историю/корзину/серверные статусы.

Component checks используют реальный PG и конкурирующие connections/replicas:
двойной confirm/begin, crash до/после I/O, unique constraints, refund races,
atomic rollback, expired lease/fenced ack, store timeout после эффекта. Restart
PG на том же PVC и Redis flush должны сохранить financial counts/IDs, историю
и единственное применение business effects. Unknown остаётся unknown без
достоверных доказательств, отсутствие в неполной выборке не является отказом.
