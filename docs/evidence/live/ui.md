# Browser acceptance — R30–R32

Status: **not_verified**. Integration owns browser `tests/e2e`; this procedure supplies later inputs/actions/oracles, not an executed browser test or payment authorization. Use the same chart/app digest on A and B from the [live runbook](runbook.md), before and after each same-PVC upgrade. Repeat each case on both profiles; use fresh guest sessions and scenario-owned synthetic data. Record source/image/chart, browser/version, viewport/zoom, environment/origin, active `(version_id, openapi_hash, plan_digest)`, case ID, UTC, actual result and sanitized artifact names in `ui-results.json`. A prepared case, screenshot without state evidence, mocked fetch or readiness alone is not a pass.

Preconditions: public verified HTTPS; active A/B plans; real permitted model for product-dialogue observations; operator-provided fixture control access and isolated provider seam for offline payment-state stimuli. Missing stimulus/access remains explicit `not_verified` in the relevant case; continue independent cases. R04 blocks actual checkout until T25 supplies verified mapping/guarantees. Deterministic-provider UI results are labeled **fixture**, and never establish real MCP payment. Use [browser API](../../../contracts/browser-api.yaml) and [UI contract](../../../contracts/ui-agent.md) as oracles; DB/counter checks in [recovery](../recovery/scenarios.md) substantiate financial states.

## Inputs and capture

Use the products/variants in [synthetic scenarios](../../../dev/fixtures/data/scenarios.json) and [seed](../../../dev/checks/fixtures-seed.json). The operator sets `STORE_CONTROL` to the authorized disposable store-A or store-B control origin on the isolated runner. Never expose these unauthenticated fixture controls publicly. From that runner, reset only a scenario-owned store with no other test using it:

```sh
curl --fail-with-body --silent --show-error -X POST "$STORE_CONTROL/__fixtures/reset" \
  -H 'Content-Type: application/json' --data '{"scenario_id":"pizza-pickup"}' > /run/acceptance/ui-store-before.private.json
curl --fail-with-body --silent --show-error -X POST "$STORE_CONTROL/__fixtures/time" \
  -H 'Content-Type: application/json' --data "{\"now\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" > /run/acceptance/ui-store-time.private.json
curl --fail-with-body --silent --show-error "$STORE_CONTROL/__fixtures/seed" > /run/acceptance/ui-seed.private.json
```

Pre-create a mode-0700 `/run/acceptance` directory; do not overwrite another run's files. For the second buyer, use `{"scenario_id":"soup-delivery"}`. Synchronize synthetic store time before prepare; do not treat seed's January clock as a current reservation. Reset clears previous effects: capture every scenario's final state/counters first. When a richer positive media/capability dataset is needed, operator supplies its existing documented seed/control mechanism; missing data is not a fabricated screenshot or an excuse to edit product state in the browser.

Open the deployed origin in a fresh browser context with normal certificate verification. Click **Новый диалог** if prompted. In DevTools Network, preserve request/status/timing and sanitized JSON bodies for `/api/session/state`, `/api/chat/runs`, owned result/history, order/consent/payment endpoints. Never export raw HAR/cookies, Authorization, token issuance responses or payment URLs. Record only non-secret correlations and Money, capabilities, versions and state transitions. Pair each state screenshot with the corresponding authoritative response (poll until condition or bounded timeout; record timeout as missing/fail, never sleep and assume it arrived).

Run the cases at **1280×900** and **320×740** CSS pixels, plus desktop **200% browser zoom**. Keep viewport/zoom in screenshot filenames. Capture `ui-<A|B>-<case>-<viewport>-<state>.png`, `ui-http-redacted.jsonl`, `ui-keyboard.json`, and `ui-results.json`. For each check record expected/observed and pass/fail/blocked/not_verified separately. Retain console errors after removing secrets. No rendered browser evidence was found in the inherited portable evidence; source/component assertions do not fill this gap.

## U30: layout, keyboard and theme

1. With an empty session, verify header **Ассистент**, local ЮKassa logo, **Корзина** and **Оформить**; the two empty-cart actions are disabled. The empty state explains how to start. Tab/Shift+Tab from the page start through enabled controls; every control has an accessible name, visible focus and a logical order. Use Enter/Space to activate buttons, type and submit only synthetic dialogue. Record focus order and any unreachable control in `ui-keyboard.json`.
2. Enter both buyer requests below in separate sessions. Observe loading/pending and failure recovery while retaining typed input until successful send. Enter four or more lines: composer stays at the bottom of the widget, grows through three lines and then scrolls internally. Scroll a long conversation, product-card strip and comparison table; none pushes the page horizontally. At each viewport and 200% zoom, verify no clipped controls/text and that cart/consent/payment actions remain reachable by keyboard. A focused textarea and unsent draft must survive state polling.
3. Capture default light theme. In the browser's Elements styles or DevTools console, apply the following temporary CSS-variable override to the widget; this exercises the existing customization surface, without requiring a theme switcher:

   ```js
   const acceptanceWidget = document.querySelector('.widget');
   const acceptanceTheme = {'--w-accent':'#17468c','--w-bg':'#fffdf5',
     '--w-border':'#687386','--w-text':'#182434','--w-status':'#9d291a','--w-radius':'4px'};
   for (const [name, value] of Object.entries(acceptanceTheme)) acceptanceWidget.style.setProperty(name, value);
   Object.fromEntries(Object.keys(acceptanceTheme).map(name => [name, getComputedStyle(acceptanceWidget).getPropertyValue(name)]));
   ```

   Save computed values in `ui-theme.json` and default/custom screenshots. Accent links, background, borders, text, status color and radius must respond; check readability, visible focus and state text/icons at both widths. Restore with `for (const name of Object.keys(acceptanceTheme)) acceptanceWidget.style.removeProperty(name)`. Theme mutation is an inspection stimulus, not evidence that an unexposed settings UI exists. Record any contrast/focus defect rather than inferring correctness from variable names.

## U31: store-sourced cards, comparison and price history

Send **«Сравни овощную пиццу и овощной суп. Покажи состав, характеристики и историю цены, если магазин их предоставляет.»** Check persisted `message.product_view`/owner-bound result against captured store replies. `pizza-vegetable` and `soup-vegetable` share **Масса / g / number** (500 and 300 in this seed). Price/Money and available description/discount/link/image must match the store; model prose is not a data source. Compare rows only when name/unit/type match; record the exact returned products and fields. If the model does not return the required view, record that failure or missing coverage rather than injecting a view into the DOM.

Repeat with **«Покажи квас и морс, сравни их характеристики, если они есть.»** `kvass`/`mors` lack optional metadata/history/characteristics: no invented description/discount, an image placeholder and no comparison/history. Default synthetic image URLs use `.invalid`: failed-image placeholder is expected; they cannot prove successful media loading. To observe a loaded-image positive case, use an operator-owned synthetic store serving a real allowed HTTPS image and record its input/output and screenshot separately. Include a broken image case and ensure layout remains usable. A comparison whose characteristic name matches but unit/type differs must also hide that row; use the operator's documented synthetic seed variant for this negative case and name it in results.

Exercise the following independent flag/capability cases with fresh owned results. Backend flag is `FEATURE_PRICE_HISTORY_ENABLED`; the chart currently has no value exposing it. On the isolated acceptance installation, deploy can apply a temporary environment override using the supported module setting, recording original state and restoring it afterwards:

```sh
# UI_NAMESPACE is acceptance-a, then acceptance-b. Digest/chart stay the same.
kubectl -n "$UI_NAMESPACE" set env deployment/ukassa-app FEATURE_PRICE_HISTORY_ENABLED=true
kubectl -n "$UI_NAMESPACE" rollout status deployment/ukassa-app --timeout=5m
# Repeat the off rows with FEATURE_PRICE_HISTORY_ENABLED=false, then restore
# the original value (or remove the env entry if it was originally absent).
```

For absent capability, operator edits a new candidate through the normal cabinet to disable `capabilities.price_history.enabled`, validates and activates its exact new tuple. Keep original tuple for restoration; do not mutate DB capability rows. Fixture data presence is independently controlled by `POST /__fixtures/features` with `{"priceHistory":{"enabled":true}}` or `false`. Its flag is a **store** flag and does not replace the backend feature flag. Record both. Wait for rollout and authoritative state rather than assuming a setting took effect.

| Backend flag / active verified history capability / data | Actions and expected observations |
| --- | --- |
| on / healthy / dated same-currency points | Request pizza/soup; owner-bound `/api/results/{result_id}/products/{product_id}/price-history` returns store dates and exact Money; visible chart/list agree with them. Save `ui-history-on.json` and screenshot. |
| off / healthy / data still present | Set backend flag false; request a fresh result. UI hides graph and makes no history request; direct owned history endpoint denies unsupported capability. Store data staying present proves flag enforcement. Save `ui-history-flag-off.json`. |
| on / disabled or unsupported / data present | Activate disabled-capability tuple, request fresh result. No graph; direct history call denies unsupported capability. Search/chat continue. Save `ui-history-capability-off.json`. |
| on / healthy / absent or invalid points | Use kvass/mors; then operator's documented malformed-date/wrong-currency synthetic response variant. No invented graph; capture actual denial/contract error, capability state and screenshot. Save `ui-history-unavailable.json`. |

Also fetch one result/history as a different fresh guest and after result expiry: inaccessible/expired result is 404; foreign product outside the result is 404. Persisted historical cards survive reload; expiry must not trigger new unauthorized effects. Missing seed/control support is recorded per case with the exact input needed; fixture unit tests or an unexecuted variant are not substitutes.

## U32: cart, consent, payment and recovery

Run both complete input fixtures on **each** profile in fresh sessions:

| Input text | Expected saved card and checks |
| --- | --- |
| «Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и по квасу каждому. Самовывоз.» then «Купи» | Store-confirmed mushroom-free pizza, exactly 2 kvass, pickup, total ≤`120000` RUB minor, active store reservation. This exact seed totals `110000`. |
| «Два овощных супа без сельдерея и три морса, доставка, до 1800 ₽.» then «Купи» | Store-confirmed celery-free composition, exactly 2 soups + 3 mors, delivery included, total ≤`180000` RUB minor. This exact seed totals `150000`. All four request dimensions change; no pizza/kvass/pickup defaults. |

1. Open **Корзина**, verify item names/quantities/unit prices from saved state, close or **Вернуться к диалогу**: same dialogue/history/scroll are restored. Change quantity through chat and verify new current version/consent reset. Unknown ingredients, excluded ingredient and overbudget variants from the seed explain refusal and never enable checkout.
2. **Купи** prepares only. Current snapshot/version, composition, fulfillment and total appear with separate **Подтвердить / Не подтверждать**. Choose decline; verify stored declined consent and zero payment POST/provider effects. In a separate fresh card, send ambiguous text without a unique current-card context: clarification, zero create. Confirm exact current version; consent alone must not create payment. Edit afterward or use a retained stale card/tab: stale consent/payment denied, no extra HTTP create; current card requires new consent. Inject `price_before_consent`, `price_after_consent` and `reserve_expired` on the isolated store in separate cases via `POST /__fixtures/faults`; verify revalidation, new card/consent or refusal, and zero unauthorized create. Capture counters before clearing each fault.
3. With R04 still unresolved, expect checkout unavailable with the backend reason and no real payment link/create. Run payment-state observations below only on the explicit isolated deterministic-adapter integration environment, or later on the verified actual test-shop path. Never enable the real provider by setting a fake capability or mocking browser state. Execute [actual product payment](runbook.md#model-plans-mcp-and-product) separately when T25 provides access/mapping, retaining its own traces.

| Server stimulus (fixture/recovery control or verified provider) | UI/state observation and artifact |
| --- | --- |
| Begin after valid consent; provider created/pending | Pending text/icon; only server-validated HTTPS **Оплатить в ЮKassa** link, linked to this attempt/version. Repeat begin/reload/link open cannot create a second payment. Redact URL. `ui-pending.json` + screenshot. |
| Drop reply after effect (`lost_reply`) | Attempt unknown: **Проверяем результат операции. Статус обновится после подтверждения** with checking icon; no second create or false cancel/success. Preserve unsent draft/focus during polling. `ui-unknown.json`. |
| Verified success, store temporarily unavailable (`outage`/`lost_ack`) | **Оплата получена, оформление заказа завершается**; succeeded/paid version retained, delivery retryable. Redirect alone changes no finances. `ui-paid-pending.json`. |
| Ack `processed`/`already_processed`, typed `fulfilled+committed` | Only then show success text/icon and paid snapshot; one stock effect. Delivery without typed fulfillment never shows completion. `ui-paid-confirmed.json`. |
| Typed `cannot_fulfill` + `released|expired` + reason | Review text/icon/reason; attempt remains succeeded, paid version retained, delivery delivered. Operator review view shows that paid version and exact Money. `ui-review.json`. |
| Outage or malformed/wrong-event ack | Preserve pending/reconciliation; no fabricated refusal or success. Capture error and state, distinct from terminal refusal. `ui-ack-error.json`. |
| Authoritatively unpaid canceled; separate external partial/full refund cases | Cancellation text/icon only from verified state. External refund amount/status appears, with no buyer refund-create action and no removal of payment barrier. `ui-canceled-refunds.json`. |
| Recovery A unknown → current/confirmed B → begin denied → late success A | Follow [recovery](../recovery/scenarios.md); current card B and paid snapshot A stay distinct. No B payment link/success; operator review refers to A if fulfillment fails. `ui-current-b-paid-a.json`. |

Use exact [fixture fault/barrier bodies](../../../dev/fixtures/openapi/README.md) and [race inputs](../../../dev/fixtures/data/race-scenarios.json), plus the recovery procedure for the provider/store actions; UI screenshots alone do not prove DB guards or external effects. For each row reload and wait for an owner-bound state response: conversation/cart/current/paid versions, refunds and statuses must match before reload. In a second browser context verify no access to the first guest's history/orders. After session expiry show the new-session flow; old finances/jobs continue in the independent recovery trace.

Finish by restoring feature flag/active plan and releasing any fixture barriers, saving final state/counters before resetting scenario-owned fixture/session data. Retain redacted outputs, failures and true runner exits. Missing T21/T23/browser/Live observations stay `not_verified` even if local component tests pass.
