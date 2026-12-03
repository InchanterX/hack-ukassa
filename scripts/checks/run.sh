#!/bin/sh
set -eu
case "${1:-}" in validate|component) ;; packaging) echo 'Packaging checks are reserved for T22; not yet implemented.' >&2; exit 2;; *) echo 'Usage: run.sh validate|component|packaging' >&2; exit 2;; esac
exec docker compose -p ukassa-check --profile check run --rm checks "$1"
