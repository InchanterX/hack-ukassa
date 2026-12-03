#!/bin/sh
set -eu
image=${1:-ukassa-app:source-95a20c590875}
case "$image" in *[!a-zA-Z0-9._:/@-]*|'') echo 'Invalid image reference' >&2; exit 2;; esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
# Render on a Docker-only host. Output is deterministic and goes to stdout.
docker run --rm -v "$root:/workspace:ro" alpine/helm:3.19.2 template ukassa /workspace/charts/ukassa --set-string "image=$image"
