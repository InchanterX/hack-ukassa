# External refund observation

This module observes refunds; it has no refund-create endpoint or buyer tool.
`GET /api/refunds/:refund_id` accepts the local refund ID and rechecks guest/store
ownership. IDs and Money remain exact; provider IDs are never normalized. Reload
also uses the existing session-state projection.

`RefundProvider` is an internal server port, not a fictional MCP schema. Only
explicit code-level `offline-test` injection is supported. Production is unavailable
regardless of PAYMENT_PROFILE/environment: T25 must supply verified production
mapping and real full/partial/refund reconciliation observations. Live remains
**not_verified**. No direct API or fixture runtime fallback exists.

`POST /provider/refund-notifications` preserves at most 64 KiB of original bytes.
This path is outside the cookie API namespace because the shared security module
only exempts the existing payment notification route. Authentication belongs to the
provider adapter, never to a cookie/body claim. Verified snapshots settle; verified
wakeups only schedule a read. Both reads and callbacks validate payment identity,
correlation, currency, positive exact Money, status, time and evidence method.

Every retained successful payment is enrolled in a durable `refunds_scans` row,
installed under the shared schema advisory lock (same module-local installation
pattern as payments). Each replica claims bounded paginated work with expiring
leases and monotonically increasing fences. A completed enumeration resets its
cursor and schedules a fresh enumeration so pending changes and missed callbacks
remain discoverable after restart or session expiry. Unverified/incomplete results
never imply absence/cancellation. Incomplete pages need a new bounded cursor;
failures retain the last committed cursor and back off with sanitized errors.

Provider I/O runs outside SQL. Application rechecks the verified snapshot under
logical-order then payment locks. Shared PG triggers enforce unique scoped refund
IDs, terminal states and sum(successful refunds) <= capture, excluding pending and
canceled. Success and `enqueueEvent` commit together. An event always references
the captured paid version, even if current has changed; duplicate/stale pending
observations cannot rewrite terminal refunds or immutable events. Conflicting
terminal observations reject. The existing outbox worker retries the same event ID
and payload; refund acknowledgements do not commit purchase stock/reservations.
Only the store decides partial-refund stock changes. Financial workers use neither
session credentials nor Redis. There is no automatic financial retention cleanup.
