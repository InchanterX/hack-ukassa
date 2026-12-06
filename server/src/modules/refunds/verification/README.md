# Offline refund verification — 2026-12-06

Implementation/test source: `03ad493` (base `86ea672`). `source.sha256` binds all
six module source/documentation files. This evidence-only commit does not change
tested runtime or tests. Checks were run on an isolated exact source copy to keep
generation/build output outside forbidden repository files. `runner.txt` records
the Node 24.11.1 / real PostgreSQL 17.12 toolchain and lockfile-identical dependency
reuse. This is offline component evidence, not production MCP mapping or Live
acceptance. **External full/partial/refund reconciliation Live: not_verified.**

| Executed command | Actual result |
| --- | --- |
| `npm exec vitest run server/src/modules/refunds/refunds.test.ts` | Exit 0; 34 passed |
| `npm run validate` | Exit 0; generated contracts, full build/typecheck and schema checks passed |
| `npm run component` | Exit 0; 50 files / 1166 tests passed |
| standalone compiled refund module import | Exit 0; default module name `refunds` |
| `sh scripts/checks/run.sh validate` | Exit 1 before checks; missing Docker daemon socket |
| `sh scripts/checks/run.sh component` | Exit 1 before checks; missing Docker daemon socket |

The configured Docker wrappers did **not** pass here. Equivalent underlying npm
checks ran with local tools instead. Full final stdout/stderr is preserved in
`*.log.gz`; wrapper failures and exit codes are separate. Existing Fastify
`disableRequestLogging` deprecation messages remain diagnostic warnings.

Tests were added after implementation. Earlier local runs found a TypeScript
narrowing error, an avoidable dependency import cycle, an options-validation bug
and an invalid session-expiry fixture; these were corrected before final checks.
Import/setup failures are not claimed as behavioral RED.

Observable contracts and plausible faults exercised:

- Authenticated reads discover a full refund and paginated partial refunds without
  callbacks. A fresh service resumes the durable cursor and starts fresh scans
  after completion; pending changes and missed notifications remain recoverable.
- Original bytes, fake/oversized callback rejection, authenticated wakeups and
  duplicate reads/callbacks exercise the same payment ID/correlation, exact Money,
  currency, status, time and evidence-method guards. Empty/unverified pages never
  cancel or invent refunds; malformed pagination does not advance the cursor.
- Concurrent independent writers contend on real PostgreSQL order/payment locks:
  one scoped refund ID/event and sum(successful) <= capture. Pending/canceled do
  not consume the successful sum. Cross-payment ID reuse rejects without rebinding.
- Injected outbox failure rolls pending-to-success back; replay saves one atomic
  refund/event bundle. Old pending results cannot regress terminal state. Paid A
  supplies event/order/reserve identity while current B and the payment barrier
  remain intact, including after a full refund.
- Owner HTTP/state views expose exact amount/status/IDs; foreign store/principal
  and missing credentials deny access. Buyer refund-create endpoints are absent.
- Expired scan leases fence old writers, while shutdown rejects even an
  uncancellable late page. Scanning survives session expiry and Redis failure.
- Deterministic store-delivery seam simulates outage then effect/lost ack: retry
  reuses immutable event_id/payload, applies the store stock decision once and
  never commits the purchase reservation via a refund acknowledgement. The broad
  suite also retains existing real HTTP A/B outbox integration coverage.

No production provider request, real credential, real payment/refund, external
mapping or browser rendering was observed. No UI was changed. Conductor retains
independent review and acceptance; verified production mapping and real financial
observations remain mandatory in T25/later Live work.
