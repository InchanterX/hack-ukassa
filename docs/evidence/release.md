# Release evidence matrix

Application baseline `b1925edaa9a773ee3aa40804cbc47b9f27bc91c2`; attempt-2 preparation/check source `8e7acdb52b0698e92b64826e7affd6adcb926308`, with subsequent changes confined to these evidence documents/scenario script. Documentation may advance HEAD. Inventory currently declares `ukassa-app:source-43e12af` and `ukassa-fixtures:source-43e12af` ([inventory](../../deploy/images.yaml)); these are local refs, not this source's proven build or registry digests. Pipeline build supplies actual release OCI manifest digest. Plan tuples are **not observed** for every row until activation; later evidence must record `(version_id, openapi_hash, plan_digest)` for both A and B, or `N/A` for a run unrelated to an integration. Columns below inherit this provenance and tuple rule. Artifacts listed as scenarios are instructions, not run results. Outcome is the full requirement's status, not a claim that all local subchecks failed.

The six original acceptance groups, as enumerated in [UNDERSTANDING](../../UNDERSTANDING.md), map to the requirement rows below:

| Group | Requirements / scenario | Owner / stage; environment | Source/ref, tuple, redacted artifact | Status |
| --- | --- | --- | --- | --- |
| 1 Helm, public HTTPS, origin, guest/operator rights | R01–R03, R05, R15–R16, R33–R34; L install/security, [fresh migration command](live/migrations.md), R restart/probe/retention commands | deploy/late; cluster/public HTTPS | provenance above; tuple N/A; `helm-install-upgrade-redacted.log`, `migration-probes-retention.json`, `https-security.json` | not_verified |
| 2 Two OpenAPI, Live plan, standard MCP, one/two-step prepare, reject candidate | R06–R10; I and L | integration/late; A/B | provenance above; A/B tuples pending; `operator-http.jsonl`, `mcp-store-ab.jsonl` | not_verified |
| 3 Dialogue, reserve, separate consent, actual MCP payment and event | R04, R11–R13, R17–R26; L and M | T25/integration/late; model/test shop | provenance above; A/B tuples pending; `buyer-ab.json`, `payment-product.jsonl`, `store-delivery.jsonl` | blocked (R04); otherwise not_verified |
| 4 Retries, unknown outcome, price/reserve, store refusal, reload | R16–R21, R23–R27, R29; R | integration/late; PG/controlled seams | provenance above; tuples pending; `recovery-results.json` | not_verified |
| 5 External refund, missed events, retries, restart, Redis loss | R14, R22–R23, R25–R26, R28–R29; R | integration/late; test shop/store | provenance above; tuples pending; `recovery-results.json` | not_verified |
| 6 Conditional comparison/chart, unsupported modes, stdout/Loki | R02, R30–R32, R35; U30/U31/U32, L and O | T23/integration/late; browser/cluster | provenance above; tuples where applicable pending; `ui-results.json`, `ui-http-redacted.jsonl`, `ui-keyboard.json`, `ui-theme.json`, UI screenshots, `stdout-redacted.jsonl`, `loki-status.json` | not_verified |

Legend: **L** = [live instructions](live/runbook.md), **U30/U31/U32** = [browser actions, inputs, state oracles and artifact names](live/ui.md), **R** = [recovery instructions](recovery/scenarios.md), **I** = [integration runner and local evidence](integration/README.md), **M** = [model runner](model/README.md), **P** = [payment status](payment/status.json), **O** = [operations and local commands](../operations.md). Late runs record source/ref, environment, actual tuple when applicable, sanitized artifact names and pass/fail/blocked/not_verified. `not_verified` means no complete runtime evidence; `blocked` denotes the existing R04 financial blocker. Owner/stage: S5 local preparation, integration e2e, build, deploy and late acceptance as stated in each row. Local scripts and historical check documents do not establish release pass.

| ID | Scenario / command and redacted artifact | Owner / stage; environment | Status |
| --- | --- | --- | --- |
| R01 | L install A/B, `helm-install-upgrade-redacted.log` | deploy/late; cluster | not_verified |
| R02 | O `sh scripts/checks/render.sh`; unsupported values must fail | S5/T23; pinned local tooling | not_verified |
| R03 | R e2e command and true exit | integration; disposable Compose | not_verified |
| R04 | P real tools/list/call and recovery guarantees | T25/late; authorized test MCP | blocked |
| R05 | L guest/operator separation and origin denials | late; public HTTPS | not_verified |
| R06 | I actual generation traces and tuple A/B | late; Live model | not_verified |
| R07 | I validation/unsafe plans and zero HTTP effects | integration/late; A/B | not_verified |
| R08 | I edit/reject/exact tuple activation | late; A/B | not_verified |
| R09 | L MCP initialize/list/call, scope/expiry/revoke | integration/late; public HTTPS | not_verified |
| R10 | L A prepare and B calculate/allocate original key traces | integration/late; A/B | not_verified |
| R11 | M four model scenarios and L product traces | late; real model | not_verified |
| R12 | L both buyer fixtures and store totals | integration/late; A/B | not_verified |
| R13 | L product Money/IDs, R refund amounts | integration/late; test shop | not_verified |
| R14 | R separate app/PostgreSQL same-PVC/Redis restart commands and DB/effect snapshots | integration/late; PG/Redis | not_verified |
| R15 | L public TLS, cookie and Origin tests | late; public HTTPS | not_verified |
| R16 | L owner separation; R reload | integration/late; public HTTPS | not_verified |
| R17 | L consent and R A/B version scenario | integration/late; A/B | not_verified |
| R18 | L revalidate current consent/reserve before create | integration/late; test shop | not_verified |
| R19 | R A unknown, B current, paid A and snapshots | integration; PG, controlled seams | not_verified |
| R20 | R lost reply, barrier and one provider effect | integration; PG, controlled provider | not_verified |
| R21 | R typed reservation fulfillment/refusal and counters | integration/late; controlled store | not_verified |
| R22 | R partial/full external refunds | integration/late; test shop | not_verified |
| R23 | R delivery ack versus fulfillment/outage | integration/late; store | not_verified |
| R24 | L actual consent-gated MCP product create | T25/late; test MCP | not_verified |
| R25 | L trusted provider read/correlation; R fake callback | T25/integration/late; test MCP | not_verified |
| R26 | R duplicate event, typed ack, retry/refusal | integration/late; store | not_verified |
| R27 | R unknown/cancel/late review | integration/late; controlled provider | not_verified |
| R28 | R full/partial refund and missed callback | integration/late; test MCP/store | not_verified |
| R29 | R process/PVC/Redis restart and lost replies | integration/late; cluster | not_verified |
| R30 | [U30](live/ui.md#u30-layout-keyboard-and-theme) 1280/320/200%, composer/scroll, keyboard, CSS-variable override; `ui-keyboard.json`, `ui-theme.json`, screenshots | integration/late; browser A/B, same digest | not_verified |
| R31 | [U31](live/ui.md#u31-store-sourced-cards-comparison-and-price-history) metadata present/absent, comparison name/unit/type, independent flag/capability/data cases; `ui-history-*.json`, `ui-http-redacted.jsonl`, screenshots | integration/late; browser A/B | not_verified |
| R32 | [U32](live/ui.md#u32-cart-consent-payment-and-recovery) both buyer inputs, cart/history, exact/stale/declined consent, payment/outcome/refund states and current B/paid A; `ui-results.json`, `ui-<state>.json`, screenshots | integration/late; browser A/B, fixture and actual MCP traces separate | not_verified |
| R33 | L Helm upgrades/probes/PVC; [fresh initial migrations command](live/migrations.md) `sh docs/evidence/live/fresh-migrations.sh`, contention + both exit codes + marker inventory | deploy/late; cluster, fresh migration DB | not_verified |
| R34 | O `sh scripts/checks/run.sh packaging`; L Secret refs/digest | T23/build/deploy; local/cluster | not_verified |
| R35 | L stdout redaction/correlation; existing Loki search | late; cluster | not_verified |
| R36 | This matrix plus L/R named outputs | S5/integration/build/deploy/late | not_verified |

## Available local evidence and gaps

The previous attempt on source `b1925edaa9a773ee3aa40804cbc47b9f27bc91c2` plus its documentation changes recorded validate/component exit 0. [Attempt-2 local evidence](live/preparation-checks.md) preserves new full stdout/stderr archives, checksums and actual exits: `sh scripts/checks/run.sh validate` passed (exit 0), and `sh scripts/checks/run.sh component` passed (exit 0, 48 files / 1086 tests; Fastify deprecation warnings) on `8e7acdb52b0698e92b64826e7affd6adcb926308`. Later changes affect only evidence documents/scenario script. Offline prepared-command validation also passed after correcting the chart's replica-minimum constraint; it is not migration runtime evidence. Widget component tests do not establish rendered-browser or Live acceptance.

[T20 accepted provenance](../transition/accepted-and-wip.json) records merge `b44ec61` and passed check ID, without presenting the original detailed log; it is historical, not a current stdout/Loki run. [T22 transition](../transition/offline-t16.md) identifies WIP source `be68d579` and historical successful check `aa392d2a`; [saved packaging exit](../../dev/checks/verification/attempt2/packaging.exit) and [compressed log](../../dev/checks/verification/attempt2/packaging.stdout-stderr.log.gz) are historical and do not establish exact final-source packaging. T21 and T23 results are absent. [Integration local results](integration/attempt-3-results.json), [model local results](model/offline-results.json), [payment local checks](payment/local-checks.md), [experiment checks](experiment/CURRENT_CHECKS.md) and [accepted provenance](../transition/accepted-and-wip.json) record their own revisions and scope, not Live. UI inherited acceptance is recorded in provenance; no rendered desktop/narrow, keyboard or current UI runtime artifact was found here. None proves release runtime.

Missing: actual final build source/ref and registry digest; cluster/storage, public DNS/TLS and scoped Secrets; operator runner bundle/access and reviewed A/B policy plus model traces and active tuples; real payment contract/mapping, create/retry/recovery/refund/callback evidence specified by P; store delivery and fulfillment traces; integration-owned T21/e2e and T23 final packaging results; public deployment/probe/retention evidence; stdout and existing-Loki determination. Owners execute existing stages without a new approval gate. If Loki is absent its collection is inapplicable, while stdout remains required. R04 blocks enabling real checkout and payment acceptance, not independent preparation.

The [experiment audit](experiment/AUDIT.md) is source evidence: archived generated deployment exports and real experiment runtime traces are unavailable. For current A/B acceptance supply `operator-http.jsonl`, actual model request/result traces, source bytes and active tuples, `mcp-store-ab.jsonl` with both B mutation keys and `buyer-ab.json`; historical experiment documents cannot substitute. UI positive media, malformed-data and capability variants need the operator's documented synthetic seed/control input when the built-in fixture lacks them. The [browser procedure](live/ui.md) names each missing input and observation; missing controls remain explicit per-case not_verified.
