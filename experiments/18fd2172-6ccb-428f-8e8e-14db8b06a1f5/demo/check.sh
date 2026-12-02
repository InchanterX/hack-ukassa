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
  trap 'rm -rf "$TMP"' 0
  trap 'exit 1' HUP INT TERM
  URL="https://github.com/astral-sh/uv/releases/download/0.9.13/uv-$PLATFORM.tar.gz"
  if command -v node >/dev/null 2>&1; then
    node "$ROOT/download.cjs" "$URL" "$TMP/uv.tar.gz"
  elif command -v curl >/dev/null 2>&1; then
    curl --fail --location --silent --show-error --connect-timeout 15 --max-time 120 \
      "$URL" -o "$TMP/uv.tar.gz"
  elif command -v wget >/dev/null 2>&1; then
    wget --timeout=30 --tries=2 --max-redirect=5 -q -O "$TMP/uv.tar.gz" "$URL"
  else
    echo 'Cold bootstrap needs Node.js >=16, curl, or wget (not Python or Docker).' >&2
    exit 1
  fi
  tar -xzf "$TMP/uv.tar.gz" -C "$TMP"
  cp "$TMP/uv-$PLATFORM/uv" "$CACHE/uv"
fi
export UV_PYTHON_DOWNLOADS=automatic UV_HTTP_TIMEOUT=60 UV_HTTP_RETRIES=2
"$CACHE/uv" sync --project "$ROOT" --python 3.12.12 --frozen
"$CACHE/uv" run --project "$ROOT" --frozen pytest -q "$ROOT/tests" "$@"
