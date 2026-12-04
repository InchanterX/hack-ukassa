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
- `verifyForConsent(owner: Identity, orderId: string, versionId: string,
  tools: BoundStoreTools, signal?: AbortSignal): Promise<Order>` is a server-only,
  read-only store verification for an edited version. It verifies `get_order` and
  current `get_product` evidence against the saved lines, Money, fulfillment,
  store version, actual expiry and **new** request policy. Under the logical-order
  guard it persists products and `consent_verified`, fencing late responses by
  current version/revision, cart revision, active integration, pending mutation
  and financial state. It retains `checkout_block=reprepare_required` and does
  not create, refresh or release any reserve. It does not record consent itself.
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
attempt A, paid_version A or paid reserve A.

The reachable same-order flow is `editCart` → `verifyForConsent` → `consent`
(confirm), while A stays unknown. For example, an owner tightens the budget or
adds an excluded ingredient that the existing store-confirmed order satisfies.
Verification and confirm each read fresh store evidence. Drafts retain the
previous verified product composition only to detect drift, including when order
lines omit ingredients; those saved products never authorize consent or checkout.
B retains the same external order/reservation reference as historical evidence,
not a newly allocated reserve. Confirmation represents consent to the checked contents and price;
`beginAttempt` still rejects A's financial barrier **before any tool call**.
Even after a verified canceled/failed A, B's retained checkout block requires a
fresh mutating prepare and consent before payment. The SQL insert guard enforces
that block for direct shared-persistence callers as well.

Read-only verification cannot price a different set of quantities, invent delivery
charges or confirm unsupported fulfillment. If the edited request does not match
the store-confirmed snapshot, verification fails with a specific reason and new
prepare is required. Under A's barrier that prepare remains forbidden. The five
store tools expose no independent quote-without-reserve capability; this method
never assumes one. T13 can use the server port above with owner-bound tools; no
new browser endpoint or financial barrier bypass is introduced.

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

Final attempt-4 checks on application source `3224fee`:

- `npx tsc -p server/tsconfig.json --noEmit` and
  `npx vitest run server/src/modules/orders --reporter=dot` passed in the check
  container: 2 files / 74 tests, including the production service flow without
  direct B version inserts and drift when order lines omit ingredients.
- `sh scripts/checks/run.sh validate` passed: all workspace typechecks/builds and
  contract schema compilation.
- `sh scripts/checks/run.sh component` passed: 32 files / 777 tests.

Only this documentation changed after those checks. External store tools are
substituted; these results do not establish live checkout or browser rendering.
