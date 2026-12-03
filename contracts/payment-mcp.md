# Payment MCP boundary v1

## Evidence prerequisite (Q1, R04)

Внешняя tools schema, transport, metadata/idempotency headers, webhook signature,
status/refund tools и payment expiry **неизвестны**. Контракт прямого API ЮKassa
не переносится в MCP по аналогии. До реализации checkout T03 обязан:

1. Получить tools/list настоящего MCP и сделать tools/call create_payment
   тестового магазина с разрешённым профилем. Сохранить обезличенные schema,
   input/result/profile/time/transport/SDK versions, реальные tool names и trace.
2. Доказать стабильную корреляцию local attempt к provider payment и recovery
   после потерянного ответа, including transport/SDK/proxy retries и их границы.
3. Проверить idempotent create с тем же key; adapter отклоняет тот же key с
   другими args до сети, поведение провайдера отдельно документируется. Определить
   безопасный способ найти уже созданный результат без нового финансового эффекта.
4. Установить authenticated status и refund discovery, пропущенные notifications,
   callback authenticity и payment expiry. Нельзя считать подпись существующей
   или доверять отсутствию платежа в неполной выдаче.
5. Зафиксировать actual schema mapping в docs/contracts/payment-observed.md и
   redacted evidence в docs/evidence/payment/**. Документировать доказанные и
   отсутствующие гарантии, без credentials/cookies/полных диалогов.

Если доступа/гарантий нет: blocker с необходимым изменением MCP и наблюдаемым
основанием; T03 не принимается как успешная prerequisite, T16/T17/T18/T24
остаются незавершёнными. Независимые задачи продолжаются. Нет прямого API/mock
fallback, нового approval gate или разрешения сменить путь из-за молчания.
Fixture MCP реализует только явно синтетический внутренний профиль и никогда
не подаётся как фактическое внешнее доказательство.

## Internal adapter interface

Это внутренний интерфейс TypeScript, не выдуманная внешняя tools schema:

| Метод | Вход | Результат |
| --- | --- | --- |
| capabilities() | server config + observed contract evidence | verified/unverified и ссылки на probe; correlation/idempotency/recovery/status/refunds/authenticity/expiry guarantees. Checkout requires all mandatory guarantees. |
| create(attempt) | persisted local attempt/order/version IDs, immutable Money, server return URL, stable key/correlation | created {providerPaymentId, validatedPaymentUrl, correlation, status, expiresAt?} либо definiteNotCreated с доказательством либо unknown. Передаваемые MCP поля — только фактически подтверждённый mapping. |
| reconcile(attempt) | persisted key/correlation/provider ID при наличии | verified payment snapshot либо unresolved; отсутствие в неполной выборке — unresolved. Не создаёт новый платёж. |
| refunds(payment, cursor?) | verified provider payment ID и сохранённый cursor | verified refund snapshots/cursor/completeness. Pagination/completeness доказаны контрактом; пропущенное уведомление восполняется scan/job. |
| verifyNotification(request) | raw callback в ограниченном размере, server config | verified snapshot либо wakeup for authenticated reconcile либо rejected; никаких изменений денег по непроверенному payload. |

Snapshot: provider payment/refund ID без изменения, local correlation,
Money, status, provider time/expiry если поддерживается, verification method и
redacted evidence reference. Unknown/неподдержанное поле не выдумывается.
URL оплаты: HTTPS, разрешённые подтверждённые provider hosts, без userinfo,
опасных schemes и открытого redirect; не использовать URL от модели.
Return URL принадлежит PUBLIC_ORIGIN, переход по нему не подтверждает деньги.
Ни один buyer tool не принимает amount/provider credentials или создаёт refund.

## Use and trust

Checkout выполняет get_order и проверки state.md; attempt commit раньше сети.
Один active/succeeded attempt на версию между replicas, double click возвращает
существующее состояние/ссылку. Opening link не вызывает create повторно.
Unknown останавливает новую попытку/cancel, сохраняет durable reconcile job.
Текст UI точно задан в ui-agent.md. Failed_to_create только при доказанном
отсутствии создания. SDK/proxy retries выключены, кроме доказанного безопасного
idempotent поведения; сам запрет retries без recovery недостаточен для выпуска.

Callbacks имеют отдельную аутентификацию по actual contract, guest/machine cookie
их не авторизует. Перед succeeded сравниваются provider ID, correlation, amount,
currency, status с immutable attempt. Несовпадение сохраняет защищённый review
incident, не платит заказ. Redirect/frontend/model/user text не доказательство.
Verified success + outbox атомарны даже при store outage. Внешний partial/full
refund связывается с payment/order, дедуплицируется и доставляется; agent refund
create отсутствует. Late success сохраняется; невозможность fulfillment даёт
requires_review без автоматического refund.

## Observable validation

Probe и component checks показывают exact match Money/correlation, unknown при
потере ответа после эффекта, отсутствие второго provider create, rejected fake
callback, recovery без browser, внешние partial/full refunds и missed notification.
Concurrent DB tests проверяют refund sum cap, duplicate IDs, success/outbox rollback.
Реальный test MCP trace после consent закрывает R24; fixture не закрывает его.
Live access предоставляет оператор; секреты не записываются в repository/evidence.
