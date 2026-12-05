#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
tar -C "$root" -cf - charts/ukassa deploy/base deploy/overlays/demo dev/checks/chart.sh | docker run --rm -i --entrypoint sh alpine/helm:3.17.3@sha256:d899e6316789fec04ee95300a18e454b7942539cbb3d89bde3e0655d6ca2e895 -ec 'mkdir -p /workspace && tar -xf - -C /workspace && exec sh /workspace/dev/checks/chart.sh'
# Separate pinned tooling keeps rendering identical to the pipeline renderer.
tar -C "$root" -cf - deploy/base deploy/overlays/demo dev/checks/kubernetes.sh | docker run --rm -i --entrypoint sh alpine/k8s:1.32.3@sha256:eec3541331932d8613ce7b3283508063cba7f704302e9b4eda45e49b38a2a0f9 -ec 'mkdir -p /workspace && tar -xf - -C /workspace && exec sh /workspace/dev/checks/kubernetes.sh'
