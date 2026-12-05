// Scan saved OCI layers (including deleted files), config and bundled client.
// Print filenames only, never matched credential material.
const { gunzipSync } = require('node:zlib');
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  try {
    const patterns = [/-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{64,}/, /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, /\bAKIA[0-9A-Z]{16}\b/, /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}\b/, /UKASSA_PACKAGING_SECRET_CANARY/];
    let layers = 0;
    function scan(bytes, name) {
      const text = bytes.toString('latin1');
      if (patterns.some(pattern => pattern.test(text))) throw new Error(`Credential pattern in ${name}`);
    }
    function tar(bytes, layer = false) {
      for (let offset = 0; offset + 512 <= bytes.length;) {
        const header = bytes.subarray(offset, offset + 512);
        if (header.every(byte => byte === 0)) break;
        const name = header.subarray(0, 100).toString().replace(/\0.*$/, '');
        const size = parseInt(header.subarray(124, 136).toString().replace(/\0.*$/, '').trim(), 8) || 0;
        const data = bytes.subarray(offset + 512, offset + 512 + size);
        if (layer) {
          if (/^(?:\.\/)?workspace\//.test(name) && /(?:^|\/)(?:\.env[^/]*(?:\/|$)|\.git(?:\/|$)|[^/]*\.(?:pem|key|p12)$)/.test(name)) throw new Error(`Forbidden image file: ${name}`);
          scan(data, name);
        } else if (data[0] === 0x1f && data[1] === 0x8b) { layers++; tar(gunzipSync(data), true); }
        else if (name.endsWith('/layer.tar') || data.subarray(257, 262).toString() === 'ustar') { layers++; tar(data, true); }
        else scan(data, name);
        offset += 512 + Math.ceil(size / 512) * 512;
      }
    }
    tar(Buffer.concat(chunks));
    if (!layers) throw new Error('No image layers inspected');
    console.log(`Credential patterns and excluded files absent in ${layers} saved image layers (including client)`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
});
