# Integration lifecycle owner

`createIntegrationModule()` is discovered by the existing root loader. It installs
module-owned PostgreSQL tables under the shared migration advisory lock, registers
all six protected operator resources, and decorates Fastify with `app.integration`.
The existing security hooks authenticate a separate operator cookie, enforce
PUBLIC_ORIGIN on mutations, limit requests and return no-store errors/reports.

Generation always uses `app.model.execute()` with structured JSON output. There is
no fixture/plan fallback. Edit takes a base version and creates another immutable
candidate, including schema/semantic failures. Reports contain checksum, API
version, canonical plan digest, field/step references in the plan, route mapping
diagnostics, warnings, errors and unsupported/suspended capabilities. Source bytes,
reviewed policy and validation details remain in protected persistence, not logs.
The model protocol uses `{plan_json: "<integration DSL JSON>"}` and a `schema_json`
string for the input schemas. This preserves legitimate DSL keys such as `headers`
through the shared model boundary's credential-key filtering, while its text and
known-secret sanitation still applies. Source-bound reviewed purposes, bindings
and dependencies accompany the generation request. The stored/public candidate
contains the decoded DSL, and the existing validator independently checks it.

`INTEGRATION_POLICY_FILE` names a trusted operator mount, capped at 1 MiB. It is
JSON containing `openapi_sha256`, `docs_sha256`, `operationPolicy` and optional
`dependencies` using the existing plan validator's ValidationContext shape.
Both hashes must match the fetched snapshot exactly; source/model text cannot
supply policy. Missing or stale policy permits review of invalid candidates but
cannot activate. Idempotency/event semantic evidence must be reviewed by the
operator using actual docs/behavior. Do not copy model claims into that evidence.
The docs hash covers the UTF-8 bytes of JSON.stringify([{url,text},...]) in source
URL order, including empty `[]` for no docs. The OpenAPI hash covers the original
bytes unchanged. A source change requires a newly reviewed pinned policy.

`MODEL_*`, tariffs and existing model budget/context limits apply. Size the context
for the DSL, normalized output schemas, complete OpenAPI and documentation. No
limits are silently raised or truncated. The model service also sanitizes known
credentials. Source fetching uses independent source allowlists and the existing
DNS/IP-pinned transport without auth or redirects. External OpenAPI references
remain unsupported by the validator and produce diagnostics; they are not fetched
implicitly. JSON and bounded, alias-free YAML are supported when the existing
pinned YAML decoder is installed.

Activation fetches current sources and reruns the validator outside SQL. Under the
store source-row lock, it compares candidate state, exact version/hash/digest,
persisted validation and current source/policy revisions. It demotes/promotes in
one transaction and never updates order rows. A failed promotion rolls back the
old active demotion. Rejection cannot reject an active version. A fresh candidate
is required after drift; an old confirmation never auto-recovers capabilities.
Activation history is recorded atomically in `integration_validation.activated_at`.
An explicit ID can execute only after activation; candidates and rejected versions
cannot bypass confirmation. Retained healthy versions remain executable after a
replacement is activated. Installation backfills history for the current active
version only; an older unrecorded activation requires independent recovery evidence.
Invalid candidates stay reportable without entering source-drift inspection.

Module installation removes the scaffold's UNIQUE(store_id,plan_digest) constraint
and creates a nonunique lookup index. Identical plans need distinct candidate IDs
for edit/revalidation; immutable version primary keys/FKs and the one-active-store
index remain enforced. This is intentionally co-located because this assignment
cannot edit shared migration paths, following the model module's install pattern.

## Consumer interface

- `configure(sources)`: operator-only route use; does not activate anything.
- `create(operatorIdentity, request)`, `report(id)`, `list()`, `reject(id)`,
  `activate(exactTuple)`: lifecycle API implementation. Report/source configuration
  are server-only methods; expose them only behind the supplied operator routes.
- `refresh()`: fetch current sources, atomically compare observed revisions and
  suspend changed operations plus transitive dependencies. Called by candidate
  creation and activation. A scheduler may call it for proactive source polling.
  Operation comparison includes routes, resolved schemas and documented success
  status-to-schema bindings, so a status-only checkout change is suspended before execution.
- `repository.drift(versionId, [operation])`: server-only runtime fault seam;
  suspends the capability and transitive dependencies, invalidates pending tuples,
  never overwrites an immutable plan or updates an order reference.
- `execute(versionId | undefined, operation, input, principal, trusted, signal)`:
  server adapters call this with authenticated store/owner context. Undefined
  selects the active version; for existing orders/events, pass the immutable
  persisted integration version explicitly. This gate checks durable capability
  health, invokes the existing PostgreSQL executor/orders policy, and suspends the
  affected capability after incompatible responses. Socket timeout/loss does not
  prove schema drift; the existing executor classifies non-2xx as `upstream_invalid`,
  which conservatively suspends that operation. Trusted auth/replay proof comes from deployment;
  model/request arguments never choose it. Old settlement uses its original
  still-healthy binding or fails closed for durable retry/review.

The existing T08 executor module's independently registered routes capture their
own mount-bound executor. They do not automatically consume `app.integration`;
T10/store and financial consumers must use the interface above to get dynamic
activation and health gating. This assignment cannot edit those owned paths.
The component tests exercise the production integration execution gate directly;
they do not claim that the older mount-bound routes have been rewired. Healthy
search remains callable during checkout suspension; chat is not globally disabled
by this module and still needs its owning module's runtime integration evidence.

Operator reproduction and mandatory evidence gaps are documented in
[`docs/evidence/integration/README.md`](../../../../docs/evidence/integration/README.md).
