#!/bin/sh
# Same-volume PG restart is driven outside the runner; no Docker socket mount.
set -eu
selection=${1:-all}
if [ "$#" -gt 1 ]; then echo 'Usage: compose.sh [all|tabs|crash]' >&2; exit 2; fi
case "$selection" in all|tabs|crash) ;; *) echo 'Usage: compose.sh [all|tabs|crash]' >&2; exit 2;; esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
project="ukassa-component-$$"
archive=$(mktemp)
log=$(mktemp)
runner_pid=
log_line=1
compose() { docker compose -p "$project" -f scripts/scenarios/compose.yaml "$@"; }
# Publish complete lines while tests run. A long component batch must not hide
# its checkpoints until the caller's execution window has already expired.
drain_log() {
  lines=$(wc -l < "$log")
  if [ "$lines" -ge "$log_line" ]; then
    sed -n "${log_line},${lines}p" "$log"
    log_line=$((lines + 1))
  fi
}
cleanup() {
  result=$?
  trap - EXIT
  if [ -n "$runner_pid" ]; then
    docker rm -f "$project-runner" >/dev/null 2>&1 || true
    wait "$runner_pid" 2>/dev/null || true
  fi
  # Only this invocation's project and volumes are removed.
  docker rm -f "$project-runner" >/dev/null 2>&1 || true
  # The writer has stopped. Include even an unterminated final diagnostic on
  # failure/signal; previously only a normally completed run printed its log.
  sed -n "${log_line},\$p" "$log"
  compose down --volumes --remove-orphans >/dev/null 2>&1 || result=1
  rm -f "$archive" "$log"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
tar --exclude=.git --exclude=.orchestra --exclude=node_modules --exclude=dist --exclude='.env*' --exclude=HANDOFF.md -cf "$archive" .
compose up -d --wait postgres redis
# Source streaming works with remote daemons and leaves the checkout untouched.
compose run --name "$project-runner" --no-deps -T runner -c \
  'tar -xf - -C /workspace && npm ci && node scripts/scenarios/inside-compose.mjs "$1"' sh "$selection" < "$archive" > "$log" 2>&1 &
runner_pid=$!
# Conditions, rather than timed assumptions, establish both checkpoints/readiness.
while kill -0 "$runner_pid" 2>/dev/null; do
  drain_log
  if docker exec "$project-runner" sh -c 'test -s /control/redis-stop.request && ! cmp -s /control/redis-stop.request /control/redis-stop.done' >/dev/null 2>&1; then
    compose stop --timeout 2 redis
    docker exec "$project-runner" sh -c 'cp /control/redis-stop.request /control/redis-stop.done'
    echo '{"kind":"offline-component-service","service":"redis","action":"stopped"}'
  fi
  if docker exec "$project-runner" sh -c 'test -s /control/redis-start.request && ! cmp -s /control/redis-start.request /control/redis-start.done' >/dev/null 2>&1; then
    compose up -d --wait --wait-timeout 30 redis
    docker exec "$project-runner" sh -c 'cp /control/redis-start.request /control/redis-start.done'
    echo '{"kind":"offline-component-service","service":"redis","action":"started"}'
  fi
  if docker exec "$project-runner" sh -c 'test -s /control/request && ! cmp -s /control/request /control/done' >/dev/null 2>&1; then
    compose restart postgres
    ready=0
    while ! compose exec -T postgres pg_isready -U ukassa -d ukassa >/dev/null 2>&1; do
      ready=$((ready + 1))
      if [ "$ready" -ge 60 ]; then exit 1; fi
      sleep 1
    done
    docker exec "$project-runner" sh -c 'cp /control/request /control/done'
  fi
  sleep 1
done
result=0
wait "$runner_pid" || result=$?
runner_pid=
exit "$result"
