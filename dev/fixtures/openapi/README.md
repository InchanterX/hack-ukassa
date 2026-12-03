# Synthetic fixture HTTP profiles (partial)

These profiles are internal test fixtures, not a representation of any real store, model, payment provider, or MCP protocol. The specs are preliminary and do not yet describe complete request/response mappings.

Every POST requires `Idempotency-Key`. The runtime scopes a key to its route, records the first request and result, returns the saved result for an identical replay, and rejects changed arguments with HTTP 409. Store B requires the same key on `/calculate` and `/allocate`; `/allocate` takes the returned `estimate_id`. `/events` uses `event_id` for separate deduplication and accepts `payment.succeeded` or `refund.succeeded`. Delivery, reserve, stock, provider and refund counts are separately visible in `/__fixtures/state`. These counts are in memory only, and the stock count is a count of commit effects, not inventory accounting.

`/__fixtures/reset`, `/__fixtures/time`, and `/__fixtures/faults` are POST controls. Faults include `outage`, `lost_reply`, `reserve_expired`, and `cannot_fulfill`; controls and state must be exposed only on an isolated disposable test network. This implementation does not provide production authorization or durable storage.

Not yet implemented: full typed OpenAPI schemas and mappings, deterministic barriers, clock-based expiry, price drift, model and payment MCP protocol, callbacks, partial-refund accounting, durable journals, and fixture contract tests. This profile must not be used as evidence of those behaviors.
