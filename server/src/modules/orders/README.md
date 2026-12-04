# Orders authority

`createOrdersModule()` is discovered by the existing module loader. It uses the
shared PostgreSQL pool, security runtime, executor and logical-order lock. Its
co-located schema is installed under the existing migration advisory lock, using
the same installation pattern as the integration module. No network runs inside
an orders transaction.

The agent-facing server port is `app.orders`. T13 can also import
`OrdersService` from `server/src/modules/orders/index.ts` (or `./service.js`
from a sibling module). Its cart signature is
`editCart(owner: Identity, cartId: string, revision: number, selections: CartSelection[], policy: RequestPolicy): Promise<Cart>`.
The caller must derive `owner` from the authenticated server context, not model
or browser input. Q15 explicitly defers chat integration to T13; no temporary
browser cart-edit endpoint is provided.

The available operations are:

- `editCart(owner, cartId, cartRevision, selections, requestPolicy)` accepts
  authenticated selected snapshot IDs and quantities. The policy describes the
  **current** request: selected product/variant IDs and quantities, excluded
  ingredient terms, requested fulfillment/details and optional Money budget.
  The agent owns request extraction; these are not model instructions granting
  authority. There are no fixture product, quantity, budget or fulfillment defaults.
  Stored CartItems contain selected snapshot ID/name/quantity/unit price for reload.
- `prepare(owner, browserPrepareInput, tools)` binds the cart to its logical
  order, verifies current products, and delegates store mutations to the existing
  durable executor. The tools must be bound to the same authenticated request;
  the module's HTTP adapter supplies them. The requested reserve TTL defaults to
  7200 seconds. A store-confirmed expiry is authoritative; payment expiry belongs
  to the payment adapter and is never substituted for the reserve deadline.
- `consent(owner, orderId, versionId, decision, tools)` records confirm/decline
  independently of payment. Confirm revalidates current store data; decline makes
  no external call. Decisions are append-only and preserve old consent history.
  `consentAction` only classifies an exact reply with one explicitly shown current
  card; ambiguous text clarifies, and “buy” only prepares. The agent must call the
  guarded service after classification.
- `beginAttempt(owner, orderId, attemptInput, tools)` revalidates get_order,
  current products/composition, Money, fulfillment, store version, reserve,
  owner/current consent, revision, intents and the logical financial barrier.
  It then calls shared persistence to commit the attempt and reconciliation job.
  The payment owner may send only when `inserted === true`; a replay returns the
  original attempt and never authorizes another create. This module does not
  register the payment route or call a payment provider.
- `startPurchase(owner, cartId, cartRevision, {kind:'new_purchase', operation_key})`
  is a server-only port for an explicit buyer intent to make an independent
  purchase. It starts an empty cart/request with a separate logical ID and consent.
  It must never be invoked automatically after a conflict or retry. Omission of
  a logical ID in prepare always resolves the existing cart binding.

Cart edits create a new immutable local version and invalidate checkout consent.
Until prepare completes, that version carries the last store-confirmed snapshot
and is blocked by `reprepare_required`. It does not invent a total from cart
prices or claim that a changed cart has a fresh reserve. Reprepare cannot touch a
reserve under created/pending/unknown/succeeded. Local edits/consent never change
attempt A, paid_version A or paid reserve A. A separately saved verified B can
receive consent while the logical payment barrier still prevents begin B.

The PostgreSQL insert trigger also rejects declined, unprepared and cart-stale
versions when a consumer calls shared persistence directly. Begin consumers must
still use the service revalidation port: a persisted cart or selected snapshot is
not evidence of checkout freshness. Confirmed price/composition drift permanently
blocks that version until a new prepare and separate consent.

Executor/integration already own prepare/cancel routes and close over their
adapters. Orders uses Fastify's public preValidation hook for those existing
routes and explicitly enforces origin, live cookie authentication and the shared
limiter before delegating. New consent routes use the shared security hooks.
GET projections preserve separate current/paid snapshots and show durable decline
or invalidated consent after reload. Model text never supplies snapshot cards.

Verification: policy tests cover both ui-agent fixtures and request variations.
Orders component tests use PostgreSQL 17 and production persistence/orders-policy
classes with substituted external store tools. They assert rows, payloads,
transitions and forbidden calls, including A unknown → B consent → begin denied →
late A success, durable mutation guards and fenced late responses. These tests
were added after implementation. No live checkout or rendered browser evidence
is claimed by this module.

Executed checks for this implementation: `sh scripts/checks/run.sh validate`
passed on final application source; `sh scripts/checks/run.sh component` passed
32 files / 754 tests. After the final GET-error projection regression and recovery
message change, `npx vitest run server/src/modules/orders --reporter=dot` passed
52 tests against PostgreSQL 17 in the configured check container. No production
source changed after that focused run.
