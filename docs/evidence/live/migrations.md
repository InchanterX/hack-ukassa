# Concurrent initial migrations — R01/R33

Status: **not_verified**. This prepared cluster scenario has not been executed. Deploy runs it after build supplies the same `repository@sha256:...` used for A/B. It complements install/upgrade/same-PVC checks in the [live runbook](runbook.md); it does not migrate either acceptance installation's database.

Preconditions: authorized runner with POSIX shell, Helm, kubectl, jq, Mike Farah yq v4 and diff; repository root as working directory; isolated namespace named `acceptance-migrations-<unique-run-id>`, with no workloads, Jobs, Pods or PVCs. Operator provisions the normal Secret/TLS names there using the existing secret mechanism and supplies reviewed values. Values must permit the same image to pull, internal PostgreSQL/Redis to start and the init-container DB user to create schema objects. Namespace/values path and digest are inputs; no Secret values go in shell arguments. The script fixes a new database name `ukassa_migration_acceptance` and internal PostgreSQL. Because chart schema requires `replicas >= 1`, a recorded test-only Helm post-renderer sets **only the rendered app Deployment to zero replicas**, before anything is installed. It preserves all other resources and the chart source. A namespace containing an installed app or retained claim is rejected rather than reused. Do not remove the post-renderer or start the application until this fresh-DB experiment finishes.

```sh
export UKASSA_RELEASE_IMAGE # actual build output, also used for A/B
export MIGRATION_NAMESPACE=acceptance-migrations-run001
export MIGRATION_VALUES=/run/acceptance/migrations.yaml
export MIGRATION_EVIDENCE=/run/acceptance/migrations-run001.private
sh docs/evidence/live/fresh-migrations.sh
migration_exit=$?
printf '%s\n' "$migration_exit"
```

Use a unique namespace/output directory per run. Do not retry against a partially migrated namespace. Record the true exit in the release record; a tool/Secret/pull/startup failure is an environment failure, not a passing migration behavior observation. `sh -n docs/evidence/live/fresh-migrations.sh` only checks script syntax and cannot establish cluster behavior.

The [script](fresh-migrations.sh) clones the chart's actual migration init container (command, image, DB env/Secret refs, resource limits and non-root security context) into two independent Jobs. A separate same-image coordinator holds advisory lock `1743394241`, taken by the [runtime migration entrypoint](../../../server/src/migrate.ts). It then submits both Jobs and polls PostgreSQL until **two ungranted lock requests coexist**. Only this observation releases the gate. This catches accidental removal of the shared lock; a fast sequential install cannot satisfy it. The bounded gate and Job deadlines retain a failure if the observation never occurs; no timing delay establishes success.

Required observations and named outputs, all in the private evidence directory until reviewed/redacted:

| Observation | Artifact / pass condition |
| --- | --- |
| Empty initial DB | `tables-before.txt` is `0`; no app/init ran before the two contenders. `deployment.json` shows zero app replicas and the expected digest. |
| Genuine concurrency | `advisory-contention.txt` contains one granted lock and two distinct waiting backend PIDs on the migration key before release. Both migration Jobs were submitted before either completion was awaited. |
| Initial success | `jobs-pods.json`, `completed-pods.json`, `migration-one.log`, `migration-two.log`: each container terminates exit 0; actual imageIDs match the build digest (or build's documented platform child digest). No Job retries hide an initial failure (`backoffLimit: 0`). |
| Complete schema, once | `migrations-expected.txt` lists SQL files packaged in the exact image; it equals `migrations-after.txt` from `schema_migrations`, with exactly one row per expected filename. Primary-key uniqueness plus successful complete migration of an empty DB detects duplicate/non-serialized DDL and missing markers; table counts alone do not. Inspect errors for partial schema on any failure. |
| Idempotent rerun | Third migration Job exit 0; `migrations-rerun.txt` equals the initial successful list. This is separate from the initial concurrency observation. |
| Exit/failure preservation | `scenario.exit`, `helm.log`, each Job log and Pod termination state retained even on failure/cancellation. Coordinator output has no connection string or password. |

After capture the script stops its four scenario Jobs on success, failure and cancellation; it leaves the Helm release, DB and PVC for inspection. Keep redacted copies as `migration-contention-redacted.txt`, `migration-jobs-redacted.json`, `migration-inventory.txt` and `migration-run.exit`, and reference them in `migration-probes-retention.json`. Inspect actual imageIDs, marker list and failures before marking the scenario pass; script exit 0 alone does not establish probe, retention or product correctness. After evidence extraction, deploy cleans up only this disposable namespace/claim according to the existing [operations procedure](../../operations.md). A/B retained PVCs are never cleanup targets.
