# Current T06 verification — 2026-12-03

Implementation revision: `3f28691` (attempt 2, following the prior implementation
and evidence at `1c78d05`). Conditional discriminator siblings now fail closed;
the supported condition contains only `const`. `current-source.sha256` identifies
the exact owned TypeScript sources and runtime smoke script checked in the Node24
copied checkout. Documentation-only commits after that run do not change these
tested sources. Reproduce the source identity from repository root:

```sh
sha256sum -c docs/evidence/experiment/current-source.sha256
python3 docs/evidence/experiment/provenance.py --check
```

| Executed command / scope | Actual outcome |
| --- | --- |
| `sh scripts/checks/run.sh validate` | Repeated in attempt 2 at 21:02:25 UTC: environment/setup failure, exit 2. Daemon bind mount did not expose this checkout, `sh: can't open 'dev/checks/entrypoint.sh': No such file or directory`. No application validation ran through this wrapper. |
| `sh scripts/checks/run.sh component` | Repeated at 21:02:26 UTC: same environment/setup failure, exit 2. Not a behavioral RED or pass. |
| Node24 copied checkout, before the guard: `npx vitest run server/src/modules/plan/events.test.ts` | Behavioral RED, exit 1: all 16 new tests failed because `withValidatedPlan` did not throw; 30 existing event tests passed. Each adversarial source schema independently accepts fulfilled+released under complete AJV semantics. |
| Same Node24 checkout, after the guard: `npx vitest run server/src/modules/plan` | Pass: 122 tests / 3 files, exit 0. All new cases reject with step/field diagnostics, disabled deliver_event and zero effect callback calls. |
| Same checkout, `sh dev/checks/entrypoint.sh validate` | Pass: locked `npm ci`, contract generation, all workspace typechecks/builds and JSON Schema compilation. |
| Same checkout, `npm run component` | Pass: 128 tests / 7 files, exit 0. Of these, 122 exercise plan behavior; six are existing scaffold/consumer/build tests. Run at 21:04:55 UTC. Existing Fastify FSTDEP023 deprecation warnings occurred in scaffold app tests. No assertions were skipped/weakened. |
| Same checkout, `npm prune --omit=dev && node docs/evidence/experiment/runtime-smoke.mjs` | Pass on Node v24.11.1: module imports and valid JSON plan validates after pruning. YAML package is absent; YAML source returns its explicit unavailable-decoder diagnostic before the effect seam (effects=0). |
| `python3 docs/evidence/experiment/provenance.py --check` | Pass: all 125 historical source blob hashes/sizes and lock inventory match. No historical code executed. |
| `sha256sum -c docs/evidence/experiment/current-source.sha256` | Pass on host and in the tested copy: all 11 entries match. |
| `git diff --check` | Pass. |

Because daemon bind mounts are unavailable, the configured entrypoint/scripts
were run unchanged in a disposable container fed the checkout over stdin. The
new tests were first run against the previous proof, then the fixed sources were
copied into this same isolated workspace. Reproduce the final checks with:

```sh
tar --exclude=.git --exclude=node_modules --exclude='server/dist' \
  --exclude='web/dist' --exclude='dev/fixtures/dist' --exclude=.orchestra \
  --exclude=HANDOFF.md -cf - . |
docker run --rm -i node:24.11.1-alpine sh -c \
  'mkdir -p /workspace && tar -xf - -C /workspace && cd /workspace && sh dev/checks/entrypoint.sh validate && npm run component && npm prune --omit=dev && node docs/evidence/experiment/runtime-smoke.mjs'
```

Observed Node image repository digest: `node@sha256:682368d8253e0c3364b803956085c456a612d738bd635926d73fa24db3ce53d7`. This identifies the check runtime, not a released application image.

No checkout manifests, dependencies, generated shared files or forbidden paths
were edited by these container checks. Build/generation/pruning modified only the
disposable copy. There was no push, remote/config change or publication.

## Observable contracts covered

- Product outputs must prove every required typed field, enum/constraint and
  absence of unknown normalized fields. Invalid/malformed OpenAPI schema types,
  routes/methods, unsafe paths, unknown/missing request/output fields and optional
  or invalid pointers fail before the effect callback.
- Duplicate steps, self/forward refs, external/cyclic schema refs, untrusted code
  fields/transforms, duplicate JSON keys (including escaped aliases), invalid
  Unicode and byte/depth/expression/step/time/branch bounds are rejected.
- Estimate → reserve passes only when **both** mutations bind the original key
  to real fields with trusted evidence. Missing/literal/model-input/wrong-field/
  false request bindings, missing guarantees and mismatched types have zero
  effect calls and step/field diagnostics. Body/query/header bindings are covered.
- Capabilities must match operations and the trusted dependency graph. A disabled
  prerequisite or cycle blocks enablement. Source bytes include whitespace in
  their SHA-256; plan hashes normalize JSON key ordering/number syntax under
  RFC8785. Tests use known digest/serialization vectors, not only self-comparison.
- Payment and refund expressions are independently validated. Missing
  refund_output, untyped/free order_status, unknown or contradictory outcome,
  incomplete refusal reason, fabricated literals and unreviewed field/enum
  mappings suspend the candidate before effects. Runtime ack checks cover both
  result values, fulfilled+committed and cannot_fulfill+released/expired+reason,
  wrong event IDs, missing/outage data and refund separation.
- Schema proof preserves root conditionals and intersected bounds, rejects
  unknown optional field types passed through open objects, and requires proven
  oneOf exclusivity rather than treating overlapping alternatives as anyOf.

The original tests were added after the initial implementation. An initial
regression exposed acceptance of a required response field without a declared
schema; implementation was fixed.
Later schema self-review found ignored root conditions/weak intersections and
unproven oneOf exclusivity; focused regressions now cover them. Test setup defects
were also corrected: shared mutable schema objects contaminated later fixtures,
and the YAML serializer initially emitted aliases that this bounded decoder
explicitly rejects. Fixtures now isolate their schemas and the positive YAML
case disables alias emission; a separate negative alias case asserts rejection.
None of those setup failures is reported as an application behavioral RED.

Attempt 2 adds 16 regressions **before** the corrective guard, covering root and
allOf conditions with contradictory `const` siblings: enum, type, minLength,
maxLength, pattern, allOf, anyOf and oneOf. Complete JSON Schema evaluation
selects `else`, permitting fulfilled+released; normalized runtime validation
rejects that exact fixture response. Previously the proof selected `then` using
only const and allowed the effect callback. The observed RED above demonstrates
this fault; the new guard rejects every discriminator sibling before choosing
branches. A single supported const condition and existing payment/refund/state
combination tests continue to pass. No general conditional evaluator was added.

## Limits of this evidence

Zero HTTP effects are asserted at the public validation gate using a deliberate
fake HTTP seam. This repository snapshot has no HTTP executor/integration/worker
implementation to wire or observe; those consumers must call the gate, inject
its validated binding, persist intents/fingerprints and validate runtime results.
This task does not prove a running executor, network allowlist, PostgreSQL
transactions, financial transitions, host isolation or end-to-end effects.

Operation purpose, idempotency guarantees, acknowledgement field semantics and
dependencies are trusted integration configuration. Their evidence references
are checked for presence and mapping consistency, not fetched or independently
confirmed by the validator. Unsupported/undemonstrable schemas fail closed.
Runtime maps/response bytes/deadlines, immutable paid version/reservation context,
lease fencing and ack/state atomicity remain with their assigned owners.

YAML decoding uses the existing pinned root development dependency only when
needed. Production packaging that wants YAML inputs must retain/promote that
pin; JSON input and module startup were verified without it. Runtime contracts
JSON files must be shipped at the expected repository-relative paths. Neither
manifest promotion nor packaging changes are owned by this task.

Historical Python/in-memory/Fake/loopback results remain historical only.
Live A/B generation, actual payment MCP, deployed exports/public HTTPS and current
real HTTP execution are **not_verified** here. See `AUDIT.md` for missing material.
