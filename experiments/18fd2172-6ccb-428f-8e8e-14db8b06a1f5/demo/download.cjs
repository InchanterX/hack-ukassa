// Bounded standalone HTTPS download using only Node's standard library.
// Used before Python/dependencies exist; never executes downloaded shell text.
'use strict';
const https = require('node:https');
const fs = require('node:fs');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

async function download(url, destination) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 120_000);
  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      const target = new URL(url);
      if (target.protocol !== 'https:') throw new Error('HTTPS required');
      const response = await new Promise((resolve, reject) => {
        const request = https.get(target, {
          signal: controller.signal,
          headers: { 'User-Agent': 'confirmed-shop-bootstrap/1' },
          timeout: 15_000,
        }, resolve);
        request.on('timeout', () => request.destroy(new Error('Download idle timeout')));
        request.on('error', reject);
      });
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        response.destroy();
        if (!location) throw new Error('Redirect missing location');
        url = new URL(location, target).href;
        continue;
      }
      if (response.statusCode !== 200) {
        response.destroy();
        throw new Error(`Download HTTP ${response.statusCode}`);
      }
      let bytes = 0;
      const limit = new Transform({
        transform(chunk, encoding, callback) {
          bytes += chunk.length;
          callback(bytes > 64 * 1024 * 1024 ? new Error('Download exceeds 64 MiB') : null, chunk);
        },
      });
      await pipeline(response, limit, fs.createWriteStream(destination, { flags: 'wx' }), {
        signal: controller.signal,
      });
      return;
    }
    throw new Error('Too many redirects');
  } finally {
    clearTimeout(deadline);
  }
}

if (process.argv.length !== 4) {
  console.error('Usage: node download.cjs HTTPS_URL DESTINATION');
  process.exitCode = 1;
} else {
  download(process.argv[2], process.argv[3]).catch(error => {
    console.error(`Bootstrap download failed: ${error.message}`);
    process.exitCode = 1;
  });
}
