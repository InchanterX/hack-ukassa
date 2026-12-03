# Bounded executor

Use `createPostgresExecutor(rawPlan, validationContext, config, pool)` as the
shared production entrypoint for browser, agent, MCP and worker adapters. It wires
`PostgresPersistence` and `PostgresOrdersPolicy` to the same pool; adapters do not
choose a policy through request arguments. `execute(operation,
input, principal, signal?)` takes an authenticated server context; never construct
that context from tool/model arguments. Plans must pass the shared semantic
validator. The lower-level `Executor` constructor supports explicit collaborators
for component tests. There are no executor HTTP routes.

Integration owns the active immutable plan/version, reviewed operation policies,
configured server URL, separate source/destination allowlists and server-only auth.
Use `SourceFetcher(new BoundedHttp(sourcePolicy))` for OpenAPI/docs/ref bytes.
The existing validator accepts only local OpenAPI references; remote references
remain unsupported and fail validation. Source fetches never receive store auth.
Network allowlists match exact origin and a path boundary. Private/loopback access
requires `internal.operatorPermission` on the matching entry; metadata is always
blocked. All DNS answers are checked; one checked IP is pinned to a fresh socket.
TLS verifies the original hostname. Metadata addresses, translation/tunnel ranges
and unusable destinations are denied even with internal permission. Redirects
fail explicitly without following. Store auth is configured only as server-owned
headers; model mappings into declared API-key header/query fields are rejected.

`OrdersPolicy` is a REQUIRED shared boundary for every mutation and owner-bound
get_order. Without it these operations return dependency_unavailable before HTTP.
`PostgresOrdersPolicy` authorizes the owner/worker, resolves original versions and
reservation, checks the payment barrier, and commits/retrieves the intent under the
same logical-order row lock used by persistence edit/confirm/begin/settlement.
It also serializes scoped keys and first-order allocation with transaction advisory
locks. A new key cannot bypass an unresolved mutation. The executor checks the returned
identity/key/fingerprint, claims its fence, persists each step before sending,
then persists the validated response under the same revision/fence. Completion
rechecks the stored intent/fence/revision and original target, validates output,
and atomically inserts the immutable snapshot/reservation, updates current version
and completes the saved result. Cancel atomically releases the original reservation
and marks the unpaid order canceled. Neither path holds SQL locks across HTTP.

Initial prepare can allocate an owner-bound logical order without a local ID only
if that owner has no existing order. Otherwise callers must supply the existing ID;
an explicit independent-purchase orders workflow must authorize further new orders.
Dropping the ID or changing keys cannot mint an order around the payment barrier.
The future prepared version ID is the persisted intent ID, stable across crashes.
Reprepare records its original reservation_version_id and never retargets current
after HTTP. Completed replay returns the original result even after current changes.

The caller must supply local_order_id/logical_order_id/order_version_id,
operation_key/requested_ttl_seconds/store_id via the guarded context. Initial prepare
has a null intent order_version_id and its durable future context version;
reprepare/cancel identify their original reservation target. Worker deliver_event
requires an exact immutable outbox payload/hash and its original paid integration
and version, with event_id as operation_key. Saving its HTTP result does not apply
the business acknowledgement: the existing worker must call persistence.acknowledge
with the current lease to atomically update delivery/order/reservation state.

The checkout currently contains no orders/store/agent/MCP adapters. Their owners
must wire the production factory and authenticated contexts when those modules
are added; actual browser/MCP routing and credential checks are not verified here.
The production-policy tests exercise this common entrypoint, real PostgreSQL 17,
HTTP payloads/effect counts, snapshot/reservation/result rollback, both stale response
and stale completion windows, payment barriers, owner scope and durable replay.

Replay is scoped by store/integration/tool/original key and a canonical immutable
input fingerprint. A completed intent returns the saved result. Completed steps
are reused, including B's estimate key. Every mutating step receives the exact
original operation key. Step suffixes fail closed until the validator proves their
semantics. Completed durable steps can finish a crashed operation without HTTP or replay
proof. After a lost reply/crash, an unresolved processing/unknown mutation can
resume only with trusted `config.replay[operation_id]` evidence
of original-key, same-result and concurrent-safe replay. A declaration in a plan
or model text is insufficient. Without that proof it remains operation_unknown;
external reconciliation must use the existing persistence reconciliation port.
Network I/O never runs in SQL transactions. Stale results cannot save steps or
complete intents; original effects remain available for reconciliation.

Runtime input/output schemas, exact Money, line arithmetic, currency, opaque IDs,
server version aliases, event ID and finite expression budgets are checked. Path
parameter values containing separators/percent or dot segments fail before HTTP;
query values are URL encoded. No URL or auth is taken from expressions.
