#!/bin/sh
# Prepared scenario only. Execute on the authorized disposable cluster runner.
set -eu
umask 077
: "${UKASSA_RELEASE_IMAGE:?build-provided repository@sha256 digest required}"
: "${MIGRATION_NAMESPACE:?new acceptance-migrations-* namespace required}"
: "${MIGRATION_VALUES:?operator values file required}"
: "${MIGRATION_EVIDENCE:?new private output directory required}"
case "$MIGRATION_NAMESPACE" in acceptance-migrations-?*) ;; *) exit 2 ;; esac
case "$UKASSA_RELEASE_IMAGE" in *@sha256:*) ;; *) exit 2 ;; esac
for tool in helm kubectl jq yq diff; do command -v "$tool" >/dev/null; done
mkdir "$MIGRATION_EVIDENCE"
k() { kubectl -n "$MIGRATION_NAMESPACE" "$@"; }
sql() {
  k exec ukassa-postgresql-0 -- sh -c '
    PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -v ON_ERROR_STOP=1 -At \
      -h 127.0.0.1 -p "$1" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$2"
  ' sh "$pg_port" "$1"
}
wait_sql() {
  remaining=120
  while [ "$remaining" -gt 0 ]; do
    observed=$(sql "$1")
    [ "$observed" = "$2" ] && return 0
    remaining=$((remaining - 1))
    sleep 1 # bounded condition poll, not a timing assertion
  done
  echo 'Database condition timed out' >&2
  return 1
}
capture() {
  result=$?
  trap - EXIT
  k get jobs,pods -o json > "$MIGRATION_EVIDENCE/jobs-pods.json" 2>/dev/null || :
  for job in migration-gate migration-one migration-two migration-rerun; do
    k logs "job/$job" --all-containers=true > "$MIGRATION_EVIDENCE/$job.log" 2>&1 || :
  done
  printf '%s\n' "$result" > "$MIGRATION_EVIDENCE/scenario.exit"
  # Capture first; stop unfinished scenario Jobs on success/failure/cancellation.
  # Keep the Helm release, database and PVC for inspection; never delete a claim here.
  k delete jobs migration-gate migration-one migration-two migration-rerun \
    --ignore-not-found --wait=true >/dev/null 2>&1 || :
  exit "$result"
}
# Fail rather than reuse an installed namespace or retained claim. Secrets/TLS
# must already be provisioned by the operator's normal mechanism.
k get namespace "$MIGRATION_NAMESPACE" >/dev/null
k get deploy,statefulset,jobs,pods,pvc -o json | jq -e '.items | length == 0' >/dev/null
trap capture EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# Chart schema requires replicas >= 1. This isolated experiment post-renderer
# suppresses app startup before initial-migration contenders are observed.
# It changes only the rendered app replica count, never the source chart.
cat > "$MIGRATION_EVIDENCE/zero-app-replicas.sh" <<'SH'
#!/bin/sh
set -eu
exec yq '(select(.kind == "Deployment" and .metadata.name == "ukassa-app") | .spec.replicas) = 0'
SH
chmod +x "$MIGRATION_EVIDENCE/zero-app-replicas.sh"
helm install ukassa-migrations charts/ukassa -n "$MIGRATION_NAMESPACE" \
  -f "$MIGRATION_VALUES" --set-string image="$UKASSA_RELEASE_IMAGE" \
  --set replicas=1 --set postgres.internal=true --set redis.internal=true \
  --set-string postgres.host=ukassa-postgresql \
  --set-string postgres.database=ukassa_migration_acceptance \
  --post-renderer "$MIGRATION_EVIDENCE/zero-app-replicas.sh" \
  --wait --timeout 5m > "$MIGRATION_EVIDENCE/helm.log" 2>&1
k get deployment ukassa-app -o json > "$MIGRATION_EVIDENCE/deployment.json"
jq -e '.spec.replicas == 0' "$MIGRATION_EVIDENCE/deployment.json" >/dev/null
pg_port=$(jq -er '.spec.template.spec.initContainers[] | select(.name == "migrate") | .env[] | select(.name == "PGPORT") | .value' "$MIGRATION_EVIDENCE/deployment.json")
# No application replica/init has run. Reject even an empty migration marker table.
sql "SELECT count(*) FROM pg_tables WHERE schemaname = 'public';" > "$MIGRATION_EVIDENCE/tables-before.txt"
[ "$(cat "$MIGRATION_EVIDENCE/tables-before.txt")" = 0 ]
job() {
  jq --arg name "$1" --arg mode "$2" --arg gate "$gate_js" '
    .spec.template.spec as $pod |
    ($pod.initContainers[] | select(.name == "migrate")) as $init |
    {apiVersion:"batch/v1",kind:"Job",metadata:{name:$name},spec:{
      backoffLimit:0,activeDeadlineSeconds:300,template:{metadata:{labels:{
        "acceptance-scenario":"fresh-migrations"}},spec:{
        restartPolicy:"Never",securityContext:$pod.securityContext,
        containers:[($init | .name="migrate" |
          if $mode == "gate" then .command=["node","--input-type=module","-e",$gate] else . end)]
      }}}}' "$MIGRATION_EVIDENCE/deployment.json"
}
# Hold the actual migration advisory lock so both independent containers must
# enter runMigrations before either can initialize the schema. Credentials stay
# in Secret env refs; this program prints only the lock state.
gate_js=$(cat <<'JS'
import pg from 'pg';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { configureConnectionURLs } from './dev/checks/connection-env.mjs';
configureConnectionURLs(process.env);
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  await client.query('SELECT pg_advisory_lock(1743394241)');
  console.log('migration gate held');
  const deadline = Date.now() + 240000;
  while (!existsSync('/tmp/release-migration-gate')) {
    if (Date.now() >= deadline) throw new Error('Migration gate deadline');
    await delay(100);
  }
  await client.query('SELECT pg_advisory_unlock(1743394241)');
} catch {
  console.error('Migration gate failed'); process.exitCode = 1;
} finally { await client.end(); }
JS
)
job migration-gate gate | k create -f - >/dev/null
lock_query="SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=1743394241 AND objsubid=1"
wait_sql "$lock_query AND granted;" 1
job migration-one migrate > "$MIGRATION_EVIDENCE/job-one.json"
job migration-two migrate > "$MIGRATION_EVIDENCE/job-two.json"
# Both resources are submitted before waiting for either result.
jq -s '{apiVersion:"v1",kind:"List",items:.}' \
  "$MIGRATION_EVIDENCE/job-one.json" "$MIGRATION_EVIDENCE/job-two.json" | k create -f - >/dev/null
wait_sql "$lock_query AND NOT granted;" 2
sql "SELECT pid, granted, mode FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=1743394241 AND objsubid=1 ORDER BY granted, pid;" \
  > "$MIGRATION_EVIDENCE/advisory-contention.txt"
gate_pod=$(k get pods -l job-name=migration-gate -o jsonpath='{.items[0].metadata.name}')
k exec "$gate_pod" -- node -e "require('node:fs').writeFileSync('/tmp/release-migration-gate', '')"
k wait --for=condition=complete job/migration-gate job/migration-one job/migration-two --timeout=5m
sql 'SELECT name FROM schema_migrations ORDER BY name;' > "$MIGRATION_EVIDENCE/migrations-after.txt"
# Independent expected list from the exact image filesystem, not the DB result.
# Completed Pods cannot exec; use a third same-image migration rerun Job that
# prints the packaged SQL inventory before invoking the unchanged init command.
job migration-rerun migrate | jq '.spec.template.spec.containers[0].command = [
  "sh","-c","ls server/db/migrations/*.sql | sed s@server/db/migrations/@@ | sort; exec node dev/checks/runtime-env.mjs migrate"
]' | k create -f - >/dev/null
k wait --for=condition=complete job/migration-rerun --timeout=5m
k logs job/migration-rerun > "$MIGRATION_EVIDENCE/migrations-expected.txt"
diff "$MIGRATION_EVIDENCE/migrations-expected.txt" "$MIGRATION_EVIDENCE/migrations-after.txt"
sql 'SELECT name FROM schema_migrations ORDER BY name;' > "$MIGRATION_EVIDENCE/migrations-rerun.txt"
diff "$MIGRATION_EVIDENCE/migrations-after.txt" "$MIGRATION_EVIDENCE/migrations-rerun.txt"
k get pods -l acceptance-scenario=fresh-migrations -o json > "$MIGRATION_EVIDENCE/completed-pods.json"
jq -e '(.items | length == 4) and all(.items[];
  .status.phase == "Succeeded" and all(.status.containerStatuses[];
    .state.terminated.exitCode == 0))' "$MIGRATION_EVIDENCE/completed-pods.json" >/dev/null
