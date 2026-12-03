import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { inspectBundle, probeVersion, sha256, writeBundle } from '../../../../scripts/payment-probe/bundle.mjs';
import { assertRedacted, redact } from '../../../../scripts/payment-probe/redact.mjs';
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function directory() { const path = await mkdtemp(join(tmpdir(), 'payment-evidence-')); directories.push(path); return path; }
const metadata = {
  startedAt: '2026-12-03T21:00:00Z', generatedAt: '2026-12-03T21:01:00Z', sourceRevision: 'a'.repeat(40),
  probe: { name: 'ukassa-payment-probe', version: probeVersion }, sdk: { name: '@modelcontextprotocol/sdk', version: '1.32.2' },
  transport: { name: 'streamable-http', version: '1.32.2', retryPolicy: 'no-tool-call-replay', proxyPolicyRef: 'test-proxy-policy' },
  origin: { kind: 'operator-run', runnerId: 'test-runner', authorizationRef: 'test-authorization' },
  profile: { mode: 'test', id: 'synthetic-unit-test-only', storeId: 'synthetic-store' }, endpointLabel: 'synthetic-test-only',
};
async function capture(patch = {}) {
  const path = await directory();
  await writeBundle(path, { ...metadata, ...patch }, { 'trace.json': [] });
  const receipt = { manifestSha256: sha256(await readFile(join(path, 'manifest.json'))), profileId: metadata.profile.id, runnerId: metadata.origin.runnerId, artifactRef: 'synthetic-receipt-only', channel: 'orchestra-attachment' };
  return { path, receipt };
}
it('redacts credentials, cookies, embedded JSON and sensitive URLs while preserving correlation/Money/status', () => {
  const raw = {
    authorization: 'Bearer private-value', cookie: 'guest=private-value', signature: 'private-value',
    idempotency_key: 'key-A', correlation: 'attempt-A', provider_payment_id: 'Payment_01',
    money: { minor: '120000', currency: 'RUB' }, status: 'pending',
    paymentUrl: 'https://pay.example/session/secret-path?token=private-value',
    content: [{ type: 'text', text: JSON.stringify({ token: 'private-value', payment_id: 'Payment_01', status: 'pending' }) }],
    note: 'authorization Bearer private-value',
  };
  const safe = redact(raw, ['private-value']);
  expect(safe).toMatchObject({ authorization: '[REDACTED]', cookie: '[REDACTED]', signature: '[REDACTED]', idempotency_key: 'key-A', correlation: 'attempt-A', provider_payment_id: 'Payment_01', money: raw.money, status: 'pending' });
  expect(JSON.stringify(safe)).not.toMatch(/private-value|secret-path|token=/);
  expect(safe.paymentUrl).toContain('pay.example');
  expect(() => assertRedacted(safe)).not.toThrow();
  expect(redact(safe)).toEqual(safe);
  expect(() => assertRedacted(raw)).toThrow();
  expect(() => redact({ correlation: 'contains-private-value' }, ['private-value'])).toThrow('secret overlaps');
});
it('intact checksums do not prove live provenance or complete guarantees', async () => {
  const { path, receipt } = await capture();
  const result = await inspectBundle(path, receipt);
  expect(result.status).toBe('incomplete');
  expect(result.checkout).toBe(false);
  expect(result.problems).toContain('missing real MCP tools/list result');
  expect(result.problems).toContain('missing successful tools/call create_payment');
  expect(result.problems).toContain('missing observation: lost-response');
  expect(result.problems).toContain('missing actual mapping: verifyNotification');
  expect((await inspectBundle(path, { ...receipt, manifestSha256: 'b'.repeat(64) })).problems).toContain('missing/mismatched independent artifact receipt');
});
it.each([{ profile: { mode: 'live', id: 'wrong', storeId: 'wrong' } }, { origin: { kind: 'fixture' } }, { sdk: undefined }, { transport: { name: 'direct-api' } }])('rejects direct API, fixture origins and incomplete provenance %j', async patch => {
  const { path, receipt } = await capture(patch);
  expect((await inspectBundle(path, receipt)).status).toBe('incomplete');
});
it('detects changed bytes, unmanifested attachments, traversal and symlink mounts', async () => {
  const { path, receipt } = await capture();
  await writeFile(join(path, 'trace.json'), '[{}]');
  expect((await inspectBundle(path, receipt)).problems).toContain('checksum mismatch: trace.json');
  await writeFile(join(path, 'unexpected.json'), '{}');
  expect((await inspectBundle(path, receipt)).problems).toContain('unmanifested bundle files');
  const outside = await directory();
  await writeFile(join(outside, 'outside.json'), '{}');
  await rm(join(path, 'trace.json'));
  await symlink(join(outside, 'outside.json'), join(path, 'trace.json'));
  await expect(inspectBundle(path, receipt)).rejects.toThrow('unsafe or oversized');
  const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
  manifest.files = { '../outside.json': 'a'.repeat(64) };
  await writeFile(join(path, 'manifest.json'), JSON.stringify(manifest));
  await expect(inspectBundle(path, receipt)).rejects.toThrow('unsafe bundle path');
});
it('CLI fails closed for missing artifacts without printing private filesystem details', async () => {
  const { execFile } = await import('node:child_process');
  const output = await new Promise<{ stdout: string; stderr: string; code: number }>(resolve => execFile(process.execPath, ['scripts/payment-probe/ingest.mjs', '/not-provided/private-location', '/not-provided/private-receipt'], { timeout: 5000 }, (error, stdout, stderr) => resolve({ stdout, stderr, code: Number(error?.code ?? 0) })));
  expect(output.code).toBe(2);
  expect(output.stdout).toBe('');
  expect(output.stderr).not.toContain('private-location');
  expect(output.stderr).toContain('No checkout capability granted');
});
