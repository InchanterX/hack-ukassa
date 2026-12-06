// Input: saved Vitest stdout/stderr. Output: allowlisted synthetic observations,
// with no cookies, credentials, dialogue text or full provider payment links.
import { readFile } from 'node:fs/promises';
const records = [];
for (const path of process.argv.slice(2)) for (const line of (await readFile(path, 'utf8')).split('\n')) {
  const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!text.startsWith('{"kind":"component-evidence"')) continue;
  const value = JSON.parse(text);
  if (value.offline !== true || value.live !== false || value.production_dsl !== false) throw new Error('Evidence boundary missing');
  const encoded = JSON.stringify(value);
  if (/https?:\/\/|cookie|password|credential|bearer|"token"/i.test(encoded)) throw new Error('Unexpected sensitive evidence field');
  records.push(value);
}
if (!records.length) throw new Error('No component evidence records found in supplied logs');
console.log(JSON.stringify({ scope: 'offline real-PG/HTTP/MCP components with typed fixture transport; production DSL regression separate', live: 'not_verified', records }, null, 2));
