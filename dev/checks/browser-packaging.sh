#!/bin/sh
set -eu
# This smoke uses its own locked driver; integration still owns tests/e2e.
node --input-type=module -e "import {waitForCA} from './dev/checks/wait-https.mjs'; await waitForCA('/ca/root.crt');"
# Before trust is installed, an HTTPS client must reject the private CA.
node --input-type=module -e '
  try { await fetch("https://app.ukassa.test:8443/health/ready"); }
  catch (error) {
    if (["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"].includes(error.cause?.code)) process.exit(0);
    throw error;
  }
  throw new Error("Untrusted CA unexpectedly accepted");
'
export NODE_EXTRA_CA_CERTS=/ca/root.crt
node --input-type=module -e "import {waitForHTTPS} from './dev/checks/wait-https.mjs'; await waitForHTTPS('https://app.ukassa.test:8443/health/ready');"
cp /ca/root.crt /usr/local/share/ca-certificates/ukassa-local.crt
update-ca-certificates >/dev/null
if ! command -v certutil >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y --no-install-recommends libnss3-tools >/dev/null
fi
mkdir -p "$HOME/.pki/nssdb"
certutil -d "sql:$HOME/.pki/nssdb" -N --empty-password
certutil -d "sql:$HOME/.pki/nssdb" -A -t 'C,,' -n ukassa-local -i /ca/root.crt
npm ci --prefix dev/checks/browser --ignore-scripts
exec node dev/checks/browser-packaging.cjs
