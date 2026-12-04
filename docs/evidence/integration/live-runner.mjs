// Operator-run HTTPS scenario. No credentials or external calls happen until explicitly invoked.
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const file = process.env.INTEGRATION_LIVE_BUNDLE;
if (!file) throw new Error('INTEGRATION_LIVE_BUNDLE is required; Live remains not_verified');
const bundle = JSON.parse(await readFile(file, 'utf8'));
assert.equal(bundle.synthetic_only, true, 'An operator-provided synthetic-only bundle is required');
assert.equal(bundle.profiles?.length, 2, 'Supply distinct A and B app profiles of the same image');
assert.equal(typeof bundle.source_revision, 'string');
assert.equal(typeof bundle.image_ref, 'string');
assert.notEqual(bundle.profiles[0].sources.openapi_url, bundle.profiles[1].sources.openapi_url);
const directory = new URL(`./live/${randomUUID()}/`, import.meta.url);
await mkdir(directory, { recursive: true });
let result = 'fail';
const summary = { status: result, source_revision: bundle.source_revision, image_ref: bundle.image_ref, profiles: [] };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tuple = c => ({ version_id: c.version_id, openapi_hash: c.openapi_hash, plan_digest: c.plan_digest });
try {
  for (const profile of bundle.profiles) {
    assert.match(profile.name, /^[AB]$/);
    const origin = new URL(profile.origin);
    assert.equal(origin.protocol, 'https:'); assert.equal(origin.origin, profile.origin);
    const cookie = process.env[profile.operator_cookie_env];
    assert.ok(cookie, 'Operator session must be supplied through the named environment variable');
    assert.match(cookie, /^__Host-ukassa-operator=o_[A-Za-z0-9_-]{43}$/);
    const call = async (method, path, body, expected = 200) => {
      const response = await fetch(new URL('/api/operator/integration' + path, origin), {
        method, redirect: 'error', signal: AbortSignal.timeout(90000),
        headers: { cookie, ...(method === 'GET' ? {} : { origin: origin.origin, 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value = await response.json();
      // Record only public contract data; never request headers/cookies or login material.
      await appendFile(new URL('operator-http.jsonl', directory), JSON.stringify({ profile: profile.name, method, path,
        request_digest: body === undefined ? null : digest(body), status: response.status, response: value }) + '\n');
      assert.equal(response.status, expected, `Unexpected ${method} ${path} result`);
      return value;
    };
    const before = await call('GET', '/versions');
    await call('PUT', '/sources', profile.sources);
    const generated = await call('POST', '/candidates', { action: 'generate' }, 201);
    assert.equal(generated.state, 'candidate'); assert.ok(generated.plan);
    assert.ok(!generated.diagnostics.some(d => d.severity === 'error'), 'Review failed generation; no activation is allowed');
    assert.equal((await call('GET', '/versions')).active_version_id, before.active_version_id);
    const protectedReport = await call('GET', `/versions/${encodeURIComponent(generated.version_id)}`);
    assert.deepEqual(tuple(protectedReport), tuple(generated));
    const editedPlan = structuredClone(generated.plan);
    // Real reversible edit: add the optional, disabled history capability if absent;
    // otherwise clone the plan and edit its JSON key ordering (same digest is permitted).
    if (!editedPlan.capabilities.price_history && !editedPlan.operations.price_history) editedPlan.capabilities.price_history = { enabled: false, depends_on: [] };
    const edited = await call('POST', '/candidates', { action: 'edit', base_version_id: generated.version_id, plan: editedPlan }, 201);
    assert.notEqual(edited.version_id, generated.version_id);
    assert.equal((await call('GET', '/versions')).active_version_id, before.active_version_id);
    const rejected = await call('POST', `/versions/${encodeURIComponent(edited.version_id)}/reject`);
    assert.equal(rejected.state, 'rejected');
    assert.equal((await call('GET', '/versions')).active_version_id, before.active_version_id);
    await call('POST', '/activate', { ...tuple(generated), plan_digest: '0'.repeat(64) }, 409);
    const active = await call('POST', '/activate', tuple(generated));
    assert.equal(active.state, 'active'); assert.deepEqual(tuple(active), tuple(generated));
    await call('POST', '/activate', tuple(rejected), 409);
    assert.equal((await call('GET', '/versions')).active_version_id, generated.version_id);
    summary.profiles.push({ name: profile.name, generated: tuple(generated), edited: tuple(edited), rejected: tuple(rejected), activated: tuple(active) });
  }
  assert.notEqual(summary.profiles[0].generated.openapi_hash, summary.profiles[1].generated.openapi_hash);
  // Operator HTTP scenarios passed, but model transport/store traces must be supplied and reviewed separately.
  result = 'operator_scenarios_passed_live_evidence_pending';
} finally {
  summary.status = result;
  summary.mandatory_live_status = 'not_verified';
  summary.required_additional_evidence = ['redacted real model request/result traces for A/B', 'store HTTP A single prepare and B calculate/allocate', 'operator provenance, reviewed policy bindings and trace/tuple correlation'];
  await writeFile(new URL('summary.json', directory), JSON.stringify(summary, null, 2) + '\n');
  console.log(`Integration evidence: ${directory.pathname}; status=${result}; Live=not_verified pending trace review`);
}
