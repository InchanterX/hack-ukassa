# Store MCP v1

`/mcp` — стандартный HTTP transport официального TypeScript MCP SDK с
initialize/tools/list/tools/call, проверяется штатным клиентом. Ровно пять buyer
tools. Input/output JSON Schemas берутся из `$defs` store-tools.schema.json:
`SearchInput/SearchOutput`, `ProductInput/ProductOutput`, `PrepareInput/PrepareOutput`,
`OrderInput/OrderOutput`, `CancelInput/CancelOutput` соответственно.
structuredContent соответствует output schema, error — стандартный isError
с безопасным доменным envelope из README. Protocol/version negotiation выполняет
SDK. Не изобретать собственный JSON-RPC endpoint вместо MCP.

Machine bearer выдаётся owner-bound browser mutation и хранится только hash;
scope store/principal, срок не дольше guest session. Cookie не заменяет bearer;
origin-less machine request не получает браузерных прав. После истечения owner
session credential недействителен. Все IDs проверяются до HTTP эффекта.

| Tool | Вход/выход и эффект |
| --- | --- |
| search_products | query/limit/поддержанные filters/cursor → result_id, products, next_cursor. Серверный TTL result ID + owner/store/integration. Product содержит ID/вариант, name/Money/availability/link и доступные media/discount/characteristics. |
| get_product | product_id/variant_id → актуальный product/detail. ingredients=null означает неизвестный состав; [] допустим только при явно подтверждённом пустом составе. Название не доказывает безопасность. |
| prepare_order | local_order_id при повторе, operation_key, items/variant/quantity, fulfillment, requested_ttl_seconds → external ID, immutable snapshot/total/currency, reservation ID/expires_at, local order/version IDs. При первом вызове без local ID сервер выделяет owner-bound ID; ключ всё равно стабилен. |
| get_order | external_order_id → current store status/lines/Money/reservation/store version если есть. Backend разрешает только принадлежащую principal локальную связь, не любой внешний заказ. |
| cancel_order | external_order_id/operation_key/reason → canceled и released по достоверному store ack. Unknown payment блокирует отмену до reconcile, succeeded запрещает unpaid cancel. |

Backend инжектирует store auth и server IDs; модель не назначает owner/store и
не задаёт payment amount. Limits поддержанных фильтров/fulfillment объявляются
валидированным планом, unknown filter отвергается, а не игнорируется молча.
Временный search result не заменяет актуальный get_product или checkout get_order.
Selected snapshot и версии долговременны в PG, полный каталог не импортируется.
Деньги точные по README, любые смешанные/неизвестные валюты блокируют checkout.

Store A prepare — один HTTP call. Store B — calculate_estimate POST, затем
allocate_estimate POST с estimate key из первого результата. На **обоих** POST
должна быть подтверждённая привязка исходного operation_key; deterministic
step suffix допустим только по валидированному mapping без потери исходной связи.
Operation scope включает store/integration/tool; args fingerprint immutable.
Тот же key+args возвращает прежний результат без второго эффекта; другие args —
idempotency_conflict до сети. Результаты промежуточных шагов durable. Потерянный
ответ mutating step требует доказанного store idempotency/recovery, не blind replay.

## Worker-only business events

Delivery endpoint выбирает валидированный internal plan, не buyer tool.
Payload: event_id, type `payment.succeeded`/`refund.succeeded`, local_order_id,
external_order_id, payment_id, refund_id для refund, Money, occurred_at при наличии.
Payload неизменен на retry. Store response `{event_id, result: processed |
already_processed, order_status, reservation_status}`; только совпавший event_id
и этот ack дают delivered. Явный business cannot_fulfill для поздней оплаты
сохраняет financial success и требует review. Временная ошибка/неполный ответ
не ack. Store идемпотентно завершает существующий резерв, не списывает stock снова;
правила stock при partial refund принадлежат магазину.

Price history — проверенная необязательная backend capability, не шестой buyer
tool: product ID → [{date, price: Money}], единая валюта/валидные даты.
UI скрывает график без capability или features.priceHistory.enabled.
Сравнение допускает только одинаковые characteristic name/unit/type из API.

Observable: стандартный MCP-клиент видит пять tools и вызывает каждое;
обезличенный HTTP journal A/B доказывает порядок шагов, estimate key, оба operation
bindings, one reserve при повторе, conflict при других args, cancel/event dedup.
Live-generated activated планы отдельно от fixture plans, chart/app digest одинаковы.
