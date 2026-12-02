#!/bin/sh
# Run inside Dockerfile.check: all runtime and test dependencies are preinstalled.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PYTHON="$ROOT/.venv/bin/python"
if [ ! -x "$PYTHON" ]; then
  echo 'Missing image Python environment; build and run Dockerfile.check as documented.' >&2
  exit 1
fi
export PYTHONNOUSERSITE=1
exec "$PYTHON" -m pytest -q "$ROOT/tests" "$@"
