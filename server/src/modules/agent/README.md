# Bounded shopping dialogue

`POST /api/chat/runs` uses the session security runtime (exact Origin, live owner,
Redis limiter), and persists the current user message before model execution.
Agent/model/store/orders decorators are resolved at request time. No HTTP runs in
agent SQL transactions. `operation_key` binds conversation and text; retries never
rerun effects, even after a crash. A concurrent turn is rejected while a claim is
live; expired claims lose effect authority and return `time_limit`. Existing v1
unavailable results keep their original response on retry.

The configured `ModelService` owns PostgreSQL session token/cost reservations,
context limits, model steps and timeouts. One `resolve_request` call is allowed;
the host additionally counts each catalogue/order-tool call and checks the model
checkpoint, durable agent claim, session and abort signal before new work. Nested
store mutations retain executor intent/fencing/recovery and orders financial
barriers. A timeout does not erase already-started intents. Server messages report
limits/errors, never model-invented success. Stored history is projected as text
and normalized product views and passes the model's credential-redacting boundary.
No request, headers, cookies, credentials, or payment authority enter model tools.

The model proposes search queries and literal current-request quantity evidence.
The server parses RUB caps with exact integer arithmetic, exclusions and explicit
pickup/delivery. It refuses missing/ambiguous conditions rather than inheriting
historical defaults. A short answer may complete only the immediately persisted
missing fulfillment, quantity, RUB budget or excluded-composition condition,
including after reload. Quantity questions retain the particular unresolved clause;
the other requested products and conditions remain intact. A fresh complete request
replaces pending context. Every product clause, including uncounted products, must
be represented before preparing. Required product terms come from the full request
clause even if the model quotes only its noun. Current detail name/typed string
characteristics must confirm product qualifiers; explicit positive ingredients and
exclusions require the ingredient array. Descriptions cannot prove attributes or
composition. Matching uses conservative inflections, not model semantic inference;
unsupported wording fails closed. Candidate exploration and basket size are bounded. The cheapest
verified candidate for each requested item is tried; if no basket fits, the user
can change the request. This is not an exhaustive catalogue/knapsack optimizer.
Final store total (including delivery) and reserve are validated by orders.

Product cards are persisted `message.product_view` snapshots projected exclusively
from normalized search/detail schemas. Reload uses sessions' existing projection;
it neither parses model JSON/HTML nor reruns a store effect. Internal `card`
references bind short confirmations to the immediately preceding shown version.
Orders rechecks current owner/version/cart, ingredients, store snapshot and reserve.
Buy only prepares. Ambiguous text, stale cards and decline never grant consent.

This checkout has no payments creation service, and payment-provider explicitly
reports unverified evidence. Chat saves consent through orders and reports payment
creation unavailable. It never bypasses that boundary by calling provider directly,
creates no financial attempt, and never claims payment success. Integrating a real
payment creation port remains with the payment owner.

## Prepared Live dialogue scenario — not_verified

Use the deployed configured `MODEL_URL`, `MODEL_NAME` (baseline `deepseek-chat`),
Secret-ref model key and positive configured tariff. Use synthetic store data only.
This scenario needs a real model runner and an activated store A/B plan bundle;
neither fixture HTTP nor scripted completions establish Live compatibility.

1. Start a guest session on PUBLIC_ORIGIN; submit the pizza/kvass request from
   contracts/ui-agent.md with a fresh operation key. Record sanitized model profile,
   source revision, active plan tuple, response run reason and normalized tool IDs.
   Verify current get_product ingredients, quantities 1/2, pickup and confirmed
   total <=120000 RUB minor; no consent/attempt before a separate confirmation.
2. In the SAME dialogue submit the soup/mors request. Verify current ingredients
   exclude celery, quantities 2/3, delivery and confirmed total including delivery
   <=180000 RUB minor, with no inherited pizza/kvass/pickup/budget. Reload and verify
   stored product_view and order snapshots without new catalogue/prepare calls.
3. Send Buy, then ambiguous text/decline/stale-card confirmation; inspect persisted
   decisions and attempts, not model prose. Only a separate unambiguous current-card
   confirmation may persist consent. Payment remains blocked until provider evidence
   and the payment service are integrated. Never record a fixture payment as Live.
4. Exercise unknown ingredients, unavailable basket, confirmed overbudget delivery,
   hostile product descriptions, failed tools and low input/context/step/time/token/
   cost/rate limits. Capture stable reasons and absence of NEW effects after stop.
5. Save sanitized real dialogue structured-output/tool-call traces and durable
   outcomes per A/B configuration. Record pass/fail only for actually executed
   observations. With no authorized runner/bundle/credentials, retain not_verified.
