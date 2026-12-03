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
it('fails rather than rewriting a known secret embedded in JSON IDs, keys or Money', () => {
  for (const value of [
    { provider_payment_id: 'payment-private-value' },
    { idempotency_key: 'key-private-value' },
    { correlation: ['attempt-private-value'] },
    { money: { minor: '120000', currency: 'RUB' } },
  ]) {
    const secrets = ['private-value', '120000'];
    expect(() => redact(value, secrets)).toThrow('secret overlaps');
    expect(() => redact({ content: [{ type: 'text', text: JSON.stringify(value) }] }, secrets)).toThrow('secret overlaps');
  }
  const safe = redact({ content: [{ type: 'text', text: JSON.stringify({
    id: 'payment-1', token: 'private-value', money: { minor: '120000', currency: 'RUB' },
  }) }] }, ['private-value']);
  expect(JSON.parse(safe.content[0].text)).toEqual({
    id: 'payment-1', token: '[REDACTED]', money: { minor: '120000', currency: 'RUB' },
  });
  expect(() => assertRedacted(safe)).not.toThrow();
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

it('probe guard keeps stable canonical bindings and blocks changed args before the fake network seam', async () => {
  const { createArgumentGuard } = await import('../../../../scripts/payment-probe/runner.mjs');
  const bind = createArgumentGuard();
  const binding = { keyPointer: '/metadata/key', correlationPointer: '/metadata/correlation' };
  const original = { binding, arguments: { metadata: { key: 'key-1', correlation: 'attempt-1' }, money: { minor: '120000', currency: 'RUB' } } };
  let networkCalls = 0;
  const send = step => { if (bind(step).allowed) networkCalls++; };
  send(original);
  send({ binding, arguments: { money: { currency: 'RUB', minor: '120000' }, metadata: { correlation: 'attempt-1', key: 'key-1' } } });
  send({ ...original, arguments: { ...original.arguments, money: { minor: '119999', currency: 'RUB' } } });
  send({ ...original, arguments: { ...original.arguments, metadata: { key: 'key-1', correlation: 'attempt-other' } } });
  expect(networkCalls).toBe(2); // Only the two explicitly requested identical calls.
});
it('probe fetch records response loss, blocks hidden SDK replay and never forwards redirects/credentials to another target', async () => {
  const { createObservedFetch } = await import('../../../../scripts/payment-probe/runner.mjs');
  const trace: any[] = [];
  let call = 'lost-create';
  let loss: string | undefined = call;
  let fetchCalls = 0;
  const observedFetch = createObservedFetch({
    endpoint: new URL('https://mcp.example/mcp'), timeoutMs: 1000,
    currentCall: () => call, currentLoss: () => loss, clearLoss: () => { loss = undefined; }, record: entry => trace.push(entry),
    fetchImpl: async (_input, init) => {
      fetchCalls++;
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return new Response('{}', { status: 200 });
    },
  });
  const init = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_payment' } }) };
  await expect(observedFetch('https://mcp.example/mcp', init)).rejects.toThrow('response loss');
  await expect(observedFetch('https://mcp.example/mcp', init)).rejects.toThrow('replay blocked');
  expect(trace).toContainEqual({ layer: 'fault', callId: 'lost-create', method: 'drop-response', outcome: 'response_discarded', status: 200 });
  expect(fetchCalls).toBe(1);
  call = 'authenticated-read';
  await expect(observedFetch('https://other.example/mcp', init)).rejects.toThrow('escaped authorized');
  await expect(observedFetch('https://mcp.example/other', init)).rejects.toThrow('escaped authorized');
  expect(fetchCalls).toBe(1);
  await expect(observedFetch('https://mcp.example/mcp', { method: 'POST', body: 'not-json' })).rejects.toThrow('uninspectable MCP POST');
  await expect(observedFetch('https://mcp.example/mcp', { method: 'POST', body: '[]' })).rejects.toThrow('uninspectable MCP POST');
  expect(fetchCalls).toBe(1);
  const response = await observedFetch('https://mcp.example/mcp', { method: 'POST', body: JSON.stringify({ method: 'tools/call', params: { name: 'observed_status_tool' } }) });
  expect(response.status).toBe(200);
  expect(fetchCalls).toBe(2);
});

// Deliberate synthetic unit data. Never published as external MCP evidence.
async function structuralBundle(change = (_files: any) => {}) {
  const time = '2026-12-03T21:00:10Z';
  const args = { key: 'key-1', correlation: 'attempt-1', money: { minor: '120000', currency: 'RUB' } };
  const result = { content: [], structuredContent: { id: 'payment-1', correlation: 'attempt-1', money: args.money, status: 'pending', expiresAt: '2026-12-03T23:00:00Z' } };
  const trace: any[] = [
    { id: 'list', time, layer: 'sdk', method: 'tools/list', params: {}, outcome: 'result', result: { tools: ['create_payment', 'read_payment', 'read_refunds'].map(name => ({ name, inputSchema: { type: 'object' } })) } },
    { id: 'list-http', time, layer: 'http', callId: 'list', method: 'POST', outcome: 'send', rpc: { method: 'tools/list' } },
    { id: 'lost', time, layer: 'sdk', method: 'tools/call', params: { name: 'create_payment', arguments: args }, outcome: 'unknown' },
    { id: 'lost-http', time, layer: 'http', callId: 'lost', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'create_payment', arguments: args } } },
    { id: 'fault', time, layer: 'fault', callId: 'lost', method: 'drop-response', outcome: 'response_discarded' },
    { id: 'repeat', time, layer: 'sdk', method: 'tools/call', params: { name: 'create_payment', arguments: args }, outcome: 'result', result },
    { id: 'repeat-http', time, layer: 'http', callId: 'repeat', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'create_payment', arguments: args } } },
    { id: 'changed', time, layer: 'sdk', method: 'tools/call', params: { name: 'create_payment', arguments: { ...args, money: { minor: '119999', currency: 'RUB' } } }, outcome: 'local_conflict', networkRequests: 0 },
    { id: 'read', time, layer: 'sdk', method: 'tools/call', params: { name: 'read_payment' }, outcome: 'result', result },
    { id: 'read-http', time, layer: 'http', callId: 'read', method: 'POST', outcome: 'send', rpc: { method: 'tools/call', params: { name: 'read_payment' } } },
    { id: 'independent-proof', time, layer: 'operator-effect-ledger', result: {
      before: 0, after: 1, authentication: 'test-auth-observation', proxyPolicyRef: metadata.transport.proxyPolicyRef,
      partialRefundId: 'partial-1', fullRefundId: 'full-1', partialMoney: { minor: '10000', currency: 'RUB' }, fullMoney: { minor: '110000', currency: 'RUB' },
      status: 'succeeded', completeness: true, pagination: 'exhausted-cursor', missedNotificationRecovery: 'authenticated-scan',
      genuine: 'wakeup', fake: 'rejected', mismatched: 'rejected', reservationExpiresAt: '2026-12-03T22:00:00Z',
    } },
  ];
  for (const event of [...trace]) {
    if (event.layer === 'http') trace.splice(trace.indexOf(event) + 1, 0, {
      id: event.id + '-response', time, layer: 'http', callId: event.callId, method: 'POST', outcome: 'response', status: 200,
    });
  }
  const ref = (role, eventId, pointer) => {
    const event = trace.find(item => item.id === eventId);
    const value = pointer.slice(1).split('/').reduce((value, key) => value[key], event);
    return { role, eventId, pointer, value };
  };
  const observed = refs => ({ outcome: 'observed', explanation: 'Synthetic unit test of structural checks only', refs });
  const proof = (role, field = role) => ref(role, 'independent-proof', '/result/' + field);
  const raw = (role, field) => ref(role, 'repeat', '/result/structuredContent/' + field);
  const observations = {
    correlation: observed([ref('key', 'repeat', '/params/arguments/key'), ref('correlation', 'repeat', '/params/arguments/correlation'), raw('providerPaymentId', 'id'), raw('money', 'money'), raw('status', 'status')]),
    idempotency: observed([ref('originalKey', 'lost', '/params/arguments/key'), ref('repeatedKey', 'repeat', '/params/arguments/key'), raw('originalProviderId', 'id'), raw('repeatedProviderId', 'id'), proof('effectsBefore', 'before'), proof('effectsAfter', 'after')]),
    'changed-args': observed([ref('originalArgs', 'repeat', '/params/arguments'), ref('changedArgs', 'changed', '/params/arguments'), ref('originalKey', 'repeat', '/params/arguments/key'), ref('changedKey', 'changed', '/params/arguments/key'), ref('outcome', 'changed', '/outcome'), ref('networkRequests', 'changed', '/networkRequests')]),
    'lost-response': observed([ref('lostOutcome', 'lost', '/outcome'), ref('recoveredKey', 'repeat', '/params/arguments/key'), ref('recoveredCorrelation', 'read', '/result/structuredContent/correlation'), ref('recoveredProviderId', 'read', '/result/structuredContent/id'), proof('effectsBefore', 'before'), proof('effectsAfter', 'after')]),
    'retry-boundaries': observed([proof('proxyPolicyRef')]),
    status: observed([ref('providerPaymentId', 'read', '/result/structuredContent/id'), ref('correlation', 'read', '/result/structuredContent/correlation'), ref('money', 'read', '/result/structuredContent/money'), ref('status', 'read', '/result/structuredContent/status'), proof('authentication')]),
    refunds: observed(['partialRefundId', 'fullRefundId', 'partialMoney', 'fullMoney', 'status', 'completeness', 'pagination', 'missedNotificationRecovery', 'authentication'].map(name => proof(name))),
    'callback-authenticity': observed([proof('genuineOutcome', 'genuine'), proof('fakeOutcome', 'fake'), proof('mismatchedOutcome', 'mismatched'), proof('authentication')]),
    'payment-expiry': observed([ref('paymentExpiresAt', 'read', '/result/structuredContent/expiresAt'), proof('reservationExpiresAt')]),
  };
  const mapping = Object.fromEntries(['create', 'reconcile', 'refunds', 'verifyNotification'].map(method => [method, {
    tool: method === 'create' ? 'create_payment' : method === 'refunds' ? 'read_refunds' : 'read_payment',
    authenticationEvidence: 'test-auth-observation', fields: { providerPaymentId: { eventId: 'read', pointer: '/result/structuredContent/id' } },
  }]));
  const files = { 'trace.json': trace, 'observations.json': observations, 'mapping.json': mapping };
  change(files);
  const path = await directory();
  await writeBundle(path, metadata, files);
  const receipt = { manifestSha256: sha256(await readFile(join(path, 'manifest.json'))), profileId: metadata.profile.id, runnerId: metadata.origin.runnerId, artifactRef: 'synthetic-receipt-only', channel: 'orchestra-attachment' };
  return inspectBundle(path, receipt);
}
it('structurally complete supplied observations still cannot enable checkout or claim live verification', async () => {
  const result = await structuralBundle();
  expect(result).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
  expect(result.remaining.join(' ')).toContain('T03 remains open');
});
function paginate(files: any) {
  const trace = files['trace.json'];
  const first = trace.find(event => event.id === 'list');
  const tools = first.result.tools.splice(1);
  first.result.nextCursor = 'page-two';
  trace.splice(trace.findIndex(event => event.id === 'lost'), 0,
    { id: 'list-two-send', time: first.time, layer: 'http', callId: 'list-two', method: 'POST', outcome: 'send', rpc: { method: 'tools/list', params: { cursor: 'page-two' } } },
    { id: 'list-two-response', time: first.time, layer: 'http', callId: 'list-two', method: 'POST', outcome: 'response', status: 200 },
    { id: 'list-two', time: first.time, layer: 'sdk', method: 'tools/list', params: { cursor: 'page-two' }, outcome: 'result', result: { tools } },
  );
}
it('accepts a connected cursor chain with correlated HTTP discovery and terminal page', async () => {
  expect(await structuralBundle(paginate)).toMatchObject({ status: 'complete_for_mapping_review', checkout: false, problems: [] });
});
it.each([
  ['missing first page', files => { files['trace.json'].find(event => event.id === 'list').params = { cursor: 'unseen-page' }; }, 'disconnected tools/list pagination'],
  ['missing continuation', files => { files['trace.json'].find(event => event.id === 'list').result.nextCursor = 'missing-page'; }, 'incomplete tools/list pagination'],
  ['skipped cursor', files => { paginate(files); files['trace.json'].find(event => event.id === 'list-two').params.cursor = 'skipped-page'; }, 'disconnected tools/list pagination'],
  ['cursor cycle', files => { paginate(files); files['trace.json'].find(event => event.id === 'list-two').result.nextCursor = 'page-two'; }, 'invalid/repeated tools/list cursor'],
  ['empty cursor', files => { files['trace.json'].find(event => event.id === 'list').result.nextCursor = ''; }, 'invalid/repeated tools/list cursor'],
  ['unrelated terminal page', files => { paginate(files); delete files['trace.json'].find(event => event.id === 'list').result.nextCursor; }, 'disconnected tools/list pagination'],
  ['duplicated schema', files => { const tools = files['trace.json'].find(event => event.id === 'list').result.tools; tools.push(tools[0]); }, 'invalid/duplicate tools/list schema'],
  ['call before discovery finishes', files => { paginate(files); const trace = files['trace.json']; const page = trace.splice(trace.findIndex(event => event.id === 'list-two'), 1)[0]; trace.push(page); }, 'call preceded complete tools/list discovery'],
  ['uncorrelated wire cursor', files => { paginate(files); files['trace.json'].find(event => event.id === 'list-two-send').rpc.params.cursor = 'other-page'; }, 'missing correlated SDK/HTTP list trace'],
  ['unsuccessful discovery response', files => { files['trace.json'].find(event => event.id === 'list-http-response').status = 401; }, 'missing successful tools/list HTTP response'],
  ['missing tool result envelope', files => { delete files['trace.json'].find(event => event.id === 'repeat').result.content; }, 'missing successful tools/call create_payment'],
  ['unsuccessful create response', files => { files['trace.json'].find(event => event.id === 'repeat-http-response').status = 503; }, 'missing successful tools/call HTTP response'],
  ['failed recovery tool', files => { files['trace.json'].find(event => event.id === 'read').result.isError = true; }, 'recovery must use a noncreating authenticated read'],
  ['unrelated response loss', files => { files['trace.json'].find(event => event.id === 'fault').callId = 'unrelated-call'; }, 'missing correlated injected response-loss boundary'],
])('rejects %s despite intact bundle hashes', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result).toMatchObject({ status: 'incomplete', checkout: false });
  expect(result.problems).toContain(expected);
});
it.each([
  ['second effect', files => { files['trace.json'].find(event => event.id === 'independent-proof').result.after = 2; files['observations.json'].idempotency.refs.find(ref => ref.role === 'effectsAfter').value = 2; files['observations.json']['lost-response'].refs.find(ref => ref.role === 'effectsAfter').value = 2; }, 'missing single-effect proof: idempotency'],
  ['mismatched value', files => { files['observations.json'].status.refs.find(ref => ref.role === 'money').value = { minor: '1', currency: 'RUB' }; }, 'mismatched trace value: status'],
  ['mismatched HTTP input', files => { files['trace.json'].find(event => event.id === 'repeat-http').rpc.params.arguments = { key: 'other-key' }; }, 'missing correlated SDK/HTTP call trace'],
  ['different key conflict', files => { files['trace.json'].find(event => event.id === 'changed').params.arguments.key = 'different-key'; files['observations.json']['changed-args'].refs.find(ref => ref.role === 'changedKey').value = 'different-key'; }, 'changed arguments did not fail before network'],
  ['invalid mapping', files => { files['mapping.json'].create.fields.providerPaymentId.pointer = '/result/missing'; }, 'missing mapping field reference: create'],
  ['forged callback accepted', files => { files['trace.json'].find(event => event.id === 'independent-proof').result.fake = 'verified'; files['observations.json']['callback-authenticity'].refs.find(ref => ref.role === 'fakeOutcome').value = 'verified'; }, 'unsafe/unproven notification verification'],
  ['changed args reached network', files => { files['trace.json'].push({ id: 'changed-http', time: '2026-12-03T21:00:11Z', layer: 'http', callId: 'changed', method: 'POST' }); }, 'changed args reached network'],
])('rejects %s even with recomputed hashes and receipt', async (_label, change, expected) => {
  const result = await structuralBundle(change);
  expect(result.status).toBe('incomplete');
  expect(result.problems).toContain(expected);
  expect(result.checkout).toBe(false);
});
