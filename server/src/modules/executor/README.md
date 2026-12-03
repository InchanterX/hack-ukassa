# Bounded executor

`Executor(rawPlan, validationContext, config, persistence, ordersPolicy)` accepts
only a plan accepted by the shared semantic validator. `execute(operation,
input, principal, signal?)` takes an authenticated server context; never construct
that context from tool/model arguments. There are no executor HTTP routes.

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
Its prepare method must authorize the owner/worker, resolve original versions and
reservation, check the payment barrier, and commit/retrieve the intent under the
shared logical-order lock. Use PostgresPersistence.prepareIntent/readIntent; never
create a second orders policy for browser/agent/MCP. The executor checks the returned
identity/key/fingerprint, claims its fence, persists each step before sending,
then persists the validated response under the same revision/fence. complete must
atomically validate the fence/revision, apply the original snapshot/reservation,
and finish the intent with the normalized result. This module cannot implement
orders state application while that module is absent.

The caller must supply local_order_id/logical_order_id/order_version_id,
operation_key/requested_ttl_seconds/store_id via the guarded context. Initial prepare
can have a null intent order_version_id and a server-allocated future context version;
reprepare/cancel must identify their original target. Worker deliver_event binds
its immutable event_id as operation_key and its original paid version.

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
