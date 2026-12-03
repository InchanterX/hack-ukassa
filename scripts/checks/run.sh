#!/bin/sh
set -eu
case "${1:-}" in validate|component) ;; *) echo 'Usage: run.sh validate|component' >&2; exit 2;; esac
exec docker compose -p ukassa-check --profile check run --rm checks "$1"
