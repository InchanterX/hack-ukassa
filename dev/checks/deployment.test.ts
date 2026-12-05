import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { parse, parseAllDocuments } from 'yaml';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const yaml = (path: string) => parse(read(path), { merge: true });
const documents = (path: string) => parseAllDocuments(read(path)).map(d => d.toJSON());
const schema = JSON.parse(read('charts/ukassa/values.schema.json'));
const values = yaml('charts/ukassa/values.yaml');
const validate = new Ajv({ strict: false }).compile(schema);

it('rejects unsupported modes, misspelled settings and invalid ports', () => {
  expect(validate(values), JSON.stringify(validate.errors)).toBe(true);
  for (const edit of [
    (v: any) => { v.store.mode = 'manual'; },
    (v: any) => { v.widget.embedding.mode = 'iframe'; },
    (v: any) => { v.payment.profile = 'live'; },
    (v: any) => { v.ports.app = 80; },
    (v: any) => { v.publicOrigin = 'http://app.ukassa.test'; },
    (v: any) => { v.retention.sessionSecond = 10; },
  ]) {
    const invalid = structuredClone(values);
    edit(invalid);
    expect(validate(invalid)).toBe(false);
    expect(validate.errors?.length).toBeGreaterThan(0);
  }
});

for (const [profile, path] of [['base', 'deploy/base/resources.yaml'], ['demo', 'deploy/overlays/demo/resources.yaml']]) {
  it(`${profile} renders config, secret refs, probes, migration and retained storage`, () => {
    const docs = documents(path);
    const find = (kind: string, name: string) => docs.find(d => d.kind === kind && d.metadata.name === name);
    const config = find('ConfigMap', 'ukassa-config').data;
    const deployment = find('Deployment', 'ukassa-app');
    const app = deployment.spec.template.spec.containers[0];
    const migrate = deployment.spec.template.spec.initContainers[0];
    expect(config).toMatchObject({ WIDGET_EMBEDDING_MODE: 'same_origin', PAYMENT_PROFILE: 'test', SESSION_TTL_SECONDS: '86400', DIALOGUE_RETENTION_SECONDS: '2592000', RESERVATION_TTL_SECONDS: '7200', FINANCIAL_RETENTION_SECONDS: '0' });
    expect(migrate.image).toBe(app.image);
    expect(migrate.command).toEqual(['node', 'dev/checks/runtime-env.mjs', 'migrate']);
    expect(migrate.env.map((e: any) => e.name)).not.toContain('PAYMENT_MCP_TOKEN');
    const refs = app.env.filter((e: any) => e.valueFrom).map((e: any) => e.valueFrom.secretKeyRef);
    expect(refs).toEqual(expect.arrayContaining([
      { name: 'ukassa-store', key: 'api-token' }, { name: 'ukassa-model', key: 'api-key' },
      { name: 'ukassa-yookassa', key: 'mcp-token' }, { name: 'ukassa-operator', key: 'password-hash' },
      { name: 'ukassa-postgresql', key: 'password' }, { name: 'ukassa-redis', key: 'password' },
    ]));
    const secrets = yaml('deploy/secrets.yaml').secrets;
    for (const ref of refs) expect(secrets.find((s: any) => s.name === ref.name)?.keys).toContain(ref.key);
    expect(app.ports[0].containerPort).toBe(8080);
    expect(find('Service', 'ukassa-app').spec.ports).toEqual([{ port: 80, targetPort: 8080 }]);
    expect(app.startupProbe).toMatchObject({ httpGet: { path: '/health/live', port: 'http' }, periodSeconds: 2, failureThreshold: 60, timeoutSeconds: 2 });
    expect(app.readinessProbe.httpGet.path).toBe('/health/ready');
    expect(app.livenessProbe.httpGet.path).toBe('/health/live');
    for (const container of [app, migrate, find('StatefulSet', 'ukassa-postgresql').spec.template.spec.containers[0], find('Deployment', 'ukassa-redis').spec.template.spec.containers[0]]) {
      expect(container.resources.requests.cpu).toBeTruthy();
      expect(container.resources.limits.memory).toBeTruthy();
    }
    const pg = find('StatefulSet', 'ukassa-postgresql');
    expect(pg.spec.persistentVolumeClaimRetentionPolicy).toEqual({ whenDeleted: 'Retain', whenScaled: 'Retain' });
    expect(pg.spec.volumeClaimTemplates[0].spec.resources.requests.storage).toBe('10Gi');
    const ingress = find('Ingress', 'ukassa-app');
    const host = profile === 'demo' ? 'app.demo.ukassa.test' : 'app.ukassa.test';
    expect(config.PUBLIC_ORIGIN).toBe(`https://${host}`);
    expect(ingress.spec.rules[0].host).toBe(host);
    expect(ingress.spec.tls[0]).toEqual({ hosts: [host], secretName: 'ukassa-tls' });
    expect(docs.some(d => d.kind === 'Secret')).toBe(false);
  });
}

it('accounts for upstream and local image references without inventing release digests', () => {
  const inventory = yaml('deploy/images.yaml').images;
  const refs = new Set(inventory.flatMap((i: any) => [i.ref, i.local].filter(Boolean)));
  for (const item of inventory) {
    if (item.local) {
      expect(item).toMatchObject({ context: '.', releaseDigest: 'pending-build' });
      expect(item.local).toMatch(/:source-[a-f0-9]+$/);
      expect(['Dockerfile', 'dev/fixtures/Dockerfile']).toContain(item.dockerfile);
    } else expect(item.ref).toMatch(/:[^@]+@sha256:[a-f0-9]{64}$/);
  }
  const compose = yaml('compose.yaml');
  for (const service of Object.values(compose.services) as any[]) expect(refs.has(service.image), service.image).toBe(true);
  for (const file of ['Dockerfile', 'dev/fixtures/Dockerfile']) {
    for (const match of read(file).matchAll(/^FROM (\S+)/gm)) expect(refs.has(match[1]), match[1]).toBe(true);
  }
  for (const path of ['deploy/base/resources.yaml', 'deploy/overlays/demo/resources.yaml']) {
    for (const doc of documents(path)) {
      for (const c of [...(doc.spec?.template?.spec?.containers ?? []), ...(doc.spec?.template?.spec?.initContainers ?? [])]) expect(refs.has(c.image), c.image).toBe(true);
    }
  }
  expect(refs.has(values.postgres.image)).toBe(true);
  expect(refs.has(values.redis.image)).toBe(true);
  const renderer = read('scripts/render-deploy.sh');
  expect(renderer).toContain(inventory.find((i: any) => i.role === 'renderer').ref);
  expect(Object.keys(yaml('deploy/secrets.yaml'))).toEqual(['secrets']);
  for (const secret of yaml('deploy/secrets.yaml').secrets) expect(Object.keys(secret).sort()).toEqual(['keys', 'name']);
  // Every pinned script tool is inventoried too, including schema tooling.
  for (const file of ['scripts/checks/render.sh', 'scripts/checks/run.sh', 'scripts/checks/packaging.sh', 'scripts/render-deploy.sh']) {
    for (const match of read(file).matchAll(/[a-z0-9][a-z0-9./_-]*:[a-zA-Z0-9._-]+@sha256:[a-f0-9]{64}/g)) expect(refs.has(match[0]), `${file}: ${match[0]}`).toBe(true);
  }
  const expected = yaml('deploy/secrets.yaml').secrets.flatMap((s: any) => s.keys.map((key: string) => `${s.name}/${key}`)).sort();
  for (const path of ['deploy/base/resources.yaml', 'deploy/overlays/demo/resources.yaml']) {
    const actual = new Set<string>();
    function walk(value: any) {
      if (!value || typeof value !== 'object') return;
      if (value.secretKeyRef) actual.add(`${value.secretKeyRef.name}/${value.secretKeyRef.key}`);
      if (value.secretName) for (const key of ['tls.crt', 'tls.key']) actual.add(`${value.secretName}/${key}`);
      for (const child of Object.values(value)) walk(child);
    }
    const docs = documents(path);
    walk(docs);
    expect([...actual].sort()).toEqual(expected);
    expect(read(path)).not.toMatch(/ukassa-fixtures|store-a:8080|store-b:8080|kind: Secret/);
  }
});

it('leaves the disposable Compose network and volumes scoped to the project', () => {
  const compose = yaml('compose.yaml');
  expect(compose.networks?.default?.name).toBeUndefined();
  for (const volume of Object.values(compose.volumes) as any[]) {
    expect(volume?.name).toBeUndefined();
    expect(volume?.external).not.toBe(true);
  }
  expect(compose.services.proxy.environment.CADDY_CONFIG).toBe(read('dev/proxy/Caddyfile'));
  expect(compose.services.proxy.volumes).not.toContain('./dev/proxy/Caddyfile:/etc/caddy/Caddyfile:ro');
  expect(compose.services.app.depends_on.migrations.condition).toBe('service_completed_successfully');
  expect(compose.services.e2e.depends_on.proxy.condition).toBe('service_healthy');
  expect(compose.services.proxy.healthcheck.test.join(' ')).toContain('--cacert /public-ca/root.crt');
  expect(compose.services.e2e.volumes).toContain('public_ca:/ca:ro');
  expect(compose.services.e2e.volumes.join(' ')).not.toContain('caddy_data');
});
