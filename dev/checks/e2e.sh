#!/bin/sh
set -eu
[ -f package-lock.json ] || { echo 'Missing package-lock.json' >&2; exit 1; }
[ -d tests/e2e ] || { echo 'Missing tests/e2e directory' >&2; exit 1; }
find tests/e2e -type f \( -name '*.spec.*' -o -name '*.test.*' \) | grep -q . || { echo 'Empty tests/e2e suite' >&2; exit 1; }
npm ci
node -e "const p=require('./package-lock.json'); if(!p.packages?.['node_modules/@playwright/test'] || p.packages['node_modules/@playwright/test'].version !== '1.57.0') { console.error('Lockfile must pin @playwright/test 1.57.0'); process.exit(1) }"
[ -f /ca/root.crt ] || { echo 'Local CA unavailable' >&2; exit 1; }
export NODE_EXTRA_CA_CERTS=/ca/root.crt
# Chromium trusts system CAs; the runner runs as root in the disposable container.
cp /ca/root.crt /usr/local/share/ca-certificates/ukassa-local.crt
update-ca-certificates
node -e "fetch('https://app.ukassa.test:8443/health/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
exec npx --no-install playwright test tests/e2e
