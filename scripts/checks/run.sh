#!/bin/sh
set -eu
case "${1:-}" in validate|component) ;; packaging) echo 'Packaging checks are reserved for T22; not yet implemented.' >&2; exit 2;; *) echo 'Usage: run.sh validate|component|packaging' >&2; exit 2;; esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
# Streaming works with a remote Docker daemon; no host Node or bind mount required.
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT HUP INT TERM
tar --exclude=.git --exclude=.orchestra --exclude=node_modules --exclude=dist --exclude='.env*' --exclude=HANDOFF.md -cf "$archive" .
docker compose -p ukassa-check --profile check run -T --rm --no-deps --entrypoint sh checks -c 'tar -xf - -C /workspace && exec sh dev/checks/entrypoint.sh "$1"' sh "$1" < "$archive"
