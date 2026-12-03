#!/bin/sh
set -eu
image=${1:-ukassa-app:source-95a20c590875}
case "$image" in *[!a-zA-Z0-9._:/@-]*|'') echo 'Invalid image reference' >&2; exit 2;; esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
# Render on a Docker-only host. Output is deterministic and goes to stdout.
tar -C "$root/charts" -cf - ukassa | docker run --rm -i --entrypoint sh alpine/helm:3.17.3 -c 'mkdir -p /tmp/charts && tar -xf - -C /tmp/charts && exec helm template ukassa /tmp/charts/ukassa --set-string "image=$1"' sh "$image"
