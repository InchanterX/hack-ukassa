# Recovery acceptance scenarios

Status **not_verified**. Integration owns `tests/e2e`; these are instructions for that block and later authorized operators, not a claim that a runner exists. Use disposable isolated PostgreSQL, Redis and controlled synthetic store/provider with resettable clocks/faults and per-operation effect counters; capture initial/final DB rows, sanitized HTTP/MCP traces, IDs, version, Money and counter deltas. Use real PostgreSQL locking for concurrency. Reset scenario-owned data only after evidence capture, including on failure. Where controls are unavailable record blocked, never simulate an observed Live provider result.

Preparation: follow [operations](../../operations.md) for a disposable stack and fixture controls (`GET /__fixtures/state`, `POST /__fixtures/reset`, `/__fixtures/faults`, `/__fixtures/time`); inspect actual fixture-supported fault names before use, because controls vary by implementation. Seed each scenario from `dev/checks/fixtures-seed.json` and use the exact same source, chart and image as [live runbook](../live/runbook.md). Run integration-owned e2e through `docker compose -p ukassa-check --profile check run --build --rm e2e` after that block supplies its tests/lockfile; retain stdout/stderr and true exit. For each case record run ID, source/image, tuple, time, initial inputs, fault injection, every action, outcome, SQL snapshots and external effect counts in `recovery-results.json` and redacted traces. Do not copy DB credentials or raw session data.

## Cluster restart and dependency commands

Deploy/operator runs these on one disposable A/B namespace at a time after creating the synthetic records in the table. `RECOVERY_NAMESPACE` is `acceptance-a` or `acceptance-b`; `/run/acceptance` is private and scenario-owned. Snapshot PostgreSQL logical orders/versions, attempts, refunds, intents, outbox/jobs and fixture journal/counters before and after **each** restart, using the integration runner's existing authenticated DB connection. Do not export credentials/session tables or reset fixtures between before/after snapshots. All names below are the chart's actual resources, independent of Helm release name.

```sh
kubectl -n "$RECOVERY_NAMESPACE" get pvc data-ukassa-postgresql-0 -o json > /run/acceptance/recovery-pvc-before.json
kubectl -n "$RECOVERY_NAMESPACE" rollout restart deployment/ukassa-app
kubectl -n "$RECOVERY_NAMESPACE" rollout status deployment/ukassa-app --timeout=5m
# Capture reload/DB/effects now, before the next restart.
kubectl -n "$RECOVERY_NAMESPACE" rollout restart statefulset/ukassa-postgresql
kubectl -n "$RECOVERY_NAMESPACE" rollout status statefulset/ukassa-postgresql --timeout=5m
kubectl -n "$RECOVERY_NAMESPACE" get pvc data-ukassa-postgresql-0 -o json > /run/acceptance/recovery-pvc-after.json
# Capture DB/schema/jobs/effects now. Redis replacement deliberately loses cache.
kubectl -n "$RECOVERY_NAMESPACE" rollout restart deployment/ukassa-redis
kubectl -n "$RECOVERY_NAMESPACE" rollout status deployment/ukassa-redis --timeout=5m
kubectl -n "$RECOVERY_NAMESPACE" get pods -o json > /run/acceptance/recovery-pods-after.private.json
```

Require identical claim name/UID/bound volume, unchanged authoritative financial IDs/Money and eventual job recovery with one external effect. Repeat the product smoke after each restart and after the same-PVC Helm upgrade in L. A rolling application restart and PostgreSQL restart are separate observations. For abrupt process loss, repeat the app step by deleting only its current scenario Pod during the controlled before/after-effect barrier in the [fixture race inputs](../../../dev/fixtures/data/race-scenarios.json); capture Pod identity/events before deletion. Do not kill PostgreSQL or delete PVCs as a proxy for app process loss. External DB/Redis configurations use their operator-owned restart controls and never these internal workload commands.

For a sustained probe fault, capture app Pod UID/restart count first, scale the disposable PostgreSQL StatefulSet to zero, and wait for dependency Pod deletion and app unready; these are conditions, not a fixed sleep:

```sh
kubectl -n "$RECOVERY_NAMESPACE" scale statefulset/ukassa-postgresql --replicas=0
kubectl -n "$RECOVERY_NAMESPACE" wait --for=delete pod/ukassa-postgresql-0 --timeout=2m
kubectl -n "$RECOVERY_NAMESPACE" wait --for=condition=Ready=false pod -l app=ukassa-app --timeout=2m
# Inspect directly in the app: ingress may remove unready backends.
kubectl -n "$RECOVERY_NAMESPACE" exec deployment/ukassa-app -c app -- node --input-type=module -e '
  for (const path of ["/health/live", "/health/ready"]) {
    const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}${path}`);
    console.log(path, r.status);
  }
'
# Restore even if an observation fails; preserve the failure first.
kubectl -n "$RECOVERY_NAMESPACE" scale statefulset/ukassa-postgresql --replicas=1
kubectl -n "$RECOVERY_NAMESPACE" rollout status statefulset/ukassa-postgresql --timeout=5m
kubectl -n "$RECOVERY_NAMESPACE" wait --for=condition=Ready=true pod -l app=ukassa-app --timeout=2m
```

Expect direct local live=200, ready=503, unchanged app UID/restart count across multiple configured liveness periods, then readiness recovery; record probe thresholds, observations/timestamps and dependency events in `migration-probes-retention.json`. Run the same scale-to-zero/restore sequence for `deployment/ukassa-redis`, waiting for deletion of its captured Pod name. Verify new rate-limited actions fail closed while Redis is unavailable, durable financial workers continue, and no store/model/provider calls are made by health probes. Restore each dependency on failure/cancellation before any subsequent scenario. A dependency's ordinary restart alone cannot prove sustained-outage probe behavior.

## Retention inputs and observations

First capture the default rendered ConfigMap: session `86400`, dialogue `2592000`, requested reservation `7200`, financial retention `0`. Compare the stored guest/conversation expiries against issue/create timestamps and the prepare request TTL against store trace. Actual reserve `expires_at` comes from the store; provider payment expiry is a separate observed property. Configuration alone proves neither expiry behavior nor continued financial work.

For bounded runtime observation use a disposable deterministic-adapter acceptance installation with the same chart/digest, no other test using its records and an operator-provided values file. `RETENTION_RELEASE`, `RETENTION_NAMESPACE`, `RETENTION_VALUES` identify that installation; do not apply short TTLs to production. Preserve original values and apply:

```sh
helm upgrade "$RETENTION_RELEASE" charts/ukassa -n "$RETENTION_NAMESPACE" \
  -f "$RETENTION_VALUES" --set-string image="$UKASSA_RELEASE_IMAGE" \
  --set retention.sessionSeconds=120 --set retention.dialogueSeconds=240 \
  --set retention.reservationSeconds=90 --set retention.financialSeconds=0 \
  --wait --timeout 5m
kubectl -n "$RETENTION_NAMESPACE" rollout status deployment/ukassa-app --timeout=5m
```

Create a **new** synthetic session/dialogue/order after rollout and record actual expiries. Prepare an unknown attempt and, in a separate order, a succeeded payment with undelivered outbox using the deterministic provider/store fault controls. Record financial IDs/counters/jobs before expiry. Condition-poll the owner-bound state using its private cookie until 401 at the recorded session deadline (360s overall timeout); before dialogue deadline its row/history must still exist in authorized DB inspection. Condition-poll authorized DB inspection until the conversation and tool results are removed after their own expiry/cleanup interval; do not backdate financial rows or assume fixture clock moves PostgreSQL time. Record observed timestamps and the configured cleanup cadence. Clear the provider/store fault after session expiry and observe reconciliation/delivery resume independently, preserving IDs/Money and one effect. New guest cannot read the expired guest's records. Capture only non-secret row summaries in `retention-db-redacted.json`, transitions in `retention-observations.json` and reference both from `migration-probes-retention.json`.

Advance the isolated store clock to its recorded reservation deadline via `POST /__fixtures/time` (`{"now":"<actual expires_at>"}`); begin must deny without a create, and provider expiry must not extend that reservation. This is separate from application session/dialogue time. Verify finances and unfinished jobs are retained through every cleanup pass. Restore original values using the same Helm upgrade command without short-TTL overrides, and capture failure evidence before releasing/resetting scenario-owned data. A controlled-clock component result is local evidence only; absent deployed expiry/job observations stay not_verified.

## Recovery cases and state oracles

| Case / steps | Required observation and evidence |
| --- | --- |
| Process, PostgreSQL and same PVC | Create dialogue, version, pending attempt and outbox. Run the separate app and PostgreSQL restart commands above, then repeat after Helm upgrade using same claim UID. Reload as owner; history/order/status recover; pending jobs resume, no duplicate provider/store effects. Save pod events, PVC UIDs, DB before/after, counters. |
| Redis restart | Restart disposable Redis during pending reconciliation; new limited actions fail closed while unavailable; restore it. PostgreSQL financial records and job progress survive, cache repopulates; no duplicate effects. |
| Provider lost reply | Dispatch A once, drop reply after provider effect. Assert attempt unknown, no new payment/cancel, reconciliation read-only; recover status correlated by identity/key and exact Money, one create effect. Incomplete list or equal amount alone cannot prove outcome. |
| Store lost reply | Deliver immutable event, drop ack after store effect. Retry same event ID/payload; processed/already_processed proves delivery, effect count stays one. Outage/lost ack remains retryable; malformed/wrong-ID/incomplete ack is not delivered or fulfilled. Separate typed fulfilled+committed from cannot_fulfill+released/expired+reason (delivered/requires_review); neither outage nor malformed ack is refusal. |
| Unknown, cancel, late review | While create is unknown, cancel denied without store/provider cancellation effect. In separate proven canceled/failed-to-create case cancel/reprepare only after revalidation. Inject authentic late success when reserve cannot be fulfilled: preserve succeeded and paid version, mark requires_review visible to operator, no second stock effect. |
| Full/partial refunds, missed callback | Create external partial and full refunds in separate test payments; omit callback, run reconciliation/paginated provider reads. Assert distinct refund IDs, exact Money, payment links/status and idempotent refund event IDs, one delivery each; no agent-created refund and no payment-barrier removal. Verify fake/mismatched notifications cannot create verified financial state. |
| A unknown → B → late A | Prepare/consent A; persist A attempt and send once, lose reply. Edit and confirm B under same logical order; begin B denied before HTTP. Deliver authenticated A success while B is current. Assert current=B, paid=A, A snapshot/reserve/Money and A outbox, one provider create, one store event/stock effect; no B payment. Repeat races across tabs/replicas/restart using a controlled barrier. |
| Reserve-A reprepare | With A attempt created/pending/unknown/succeeded, request reprepare A; assert denial before store HTTP and unchanged reserve/operation counters. Also race reprepare intent against begin/settlement: intent fences begin until resolved, late replies cannot mutate a newer revision. |

Use [state contract](../../../contracts/state.md), [payment contract](../../../contracts/payment-mcp.md) and [typed store schema](../../../contracts/store-tools.schema.json) as the exact transition and payload oracle. T21/T23 results are absent from this snapshot; do not infer them from these instructions. Provider Live, store fixture and actual deployment evidence remain distinct.
