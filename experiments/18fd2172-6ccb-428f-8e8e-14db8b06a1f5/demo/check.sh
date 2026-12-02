#!/bin/sh
# Finite host checks: no Docker daemon and no preinstalled Python required.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
CACHE=${XDG_CACHE_HOME:-/tmp}/orchestra-uv-0.9.13
if [ ! -x "$CACHE/uv" ]; then
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) PLATFORM=x86_64-unknown-linux-gnu ;;
    Linux:aarch64) PLATFORM=aarch64-unknown-linux-gnu ;;
    *) echo 'Bootstrap supports Linux x86_64/aarch64.' >&2; exit 1 ;;
  esac
  mkdir -p "$CACHE"
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT HUP INT TERM
  curl --fail --location --silent --show-error --connect-timeout 15 --max-time 120 \
    "https://github.com/astral-sh/uv/releases/download/0.9.13/uv-$PLATFORM.tar.gz" -o "$TMP/uv.tar.gz"
  tar -xzf "$TMP/uv.tar.gz" -C "$TMP"
  cp "$TMP/uv-$PLATFORM/uv" "$CACHE/uv"
fi
export UV_PYTHON_DOWNLOADS=automatic UV_HTTP_TIMEOUT=60 UV_HTTP_RETRIES=2
"$CACHE/uv" sync --project "$ROOT" --python 3.12.12 --frozen
"$CACHE/uv" run --project "$ROOT" --frozen pytest -q "$ROOT/tests" "$@"
