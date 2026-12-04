import { createRequire } from 'node:module';
import { BoundedHttp, SourceFetcher, type AllowedDestination } from '../executor/transport.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { indexOpenApi } from '../plan/openapi.js';
import { parseJson } from '../plan/json.js';
import { pointer, resolve } from '../plan/schema.js';
import { canonicalPlan } from '../plan/index.js';
import type { Plan, OperationName } from '../plan/types.js';

export interface Sources {
  store_api_url: string; openapi_url: string; docs_urls: string[];
  allowed_api_urls: string[]; allowed_source_urls: string[]; allow_internal_addresses: boolean;
}
export interface Snapshot { openapi: Buffer; docs: Buffer }
export const invalid = () => new SecurityError(400, 'invalid_request');
export function destination(raw: string, internal: boolean): AllowedDestination {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /[\\\s]/.test(raw)) throw invalid();
  return { origin: url.origin, pathPrefix: url.pathname, ...(internal ? { internal: { operatorPermission: 'explicit-integration-operator-source-setting' } } : {}) };
}
export function validateSources(value: Sources): void {
  if (value.allowed_source_urls.length > 32 || value.allowed_api_urls.length > 32 || value.docs_urls.length > 8) throw invalid();
  for (const raw of [...value.allowed_source_urls, ...value.allowed_api_urls]) destination(raw, value.allow_internal_addresses);
  const permitted = (raw: string, urls: string[]) => {
    const u = new URL(raw); destination(raw, false);
    if (!urls.some(rawAllowed => {
      const a = new URL(rawAllowed), prefix = a.pathname;
      return u.origin === a.origin && (u.pathname === prefix || u.pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'));
    })) throw invalid();
  };
  permitted(value.store_api_url, value.allowed_api_urls);
  for (const raw of [value.openapi_url, ...value.docs_urls]) permitted(raw, value.allowed_source_urls);
}
export async function fetchSources(sources: Sources, signal?: AbortSignal): Promise<Snapshot> {
  validateSources(sources);
  const fetcher = new SourceFetcher(new BoundedHttp({
    allowlist: sources.allowed_source_urls.map(url => destination(url, sources.allow_internal_addresses)),
    timeoutMs: 10000, maxResponseBytes: 2097152, maxRequestBytes: 16384,
  }));
  const openapi = Buffer.from(await fetcher.fetch(sources.openapi_url, 'openapi', signal));
  const docs = [];
  for (const url of sources.docs_urls) docs.push({ url, text: new TextDecoder('utf-8', { fatal: true }).decode(await fetcher.fetch(url, 'docs', signal)) });
  const bytes = Buffer.from(JSON.stringify(docs));
  if (openapi.length + bytes.length > 4 * 1024 * 1024) throw invalid();
  return { openapi, docs: bytes };
}
/** Matches the validator's non-executable JSON/YAML input policy. External refs fail closed. */
export function parseOpenApi(raw: Uint8Array): any {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (/^\s*[\[{]/.test(text)) return parseJson(text, () => undefined);
  const yaml = createRequire(import.meta.url)('yaml') as typeof import('yaml');
  const doc = yaml.parseDocument(text, { uniqueKeys: true, strict: true });
  if (doc.errors.length) throw invalid();
  return doc.toJS({ maxAliasCount: 0 });
}
function operationContracts(raw: Uint8Array) {
  const document = parseOpenApi(raw);
  // The shared index resolves schemas but omits their HTTP status codes. The
  // executor checks those codes too, so changing only 200 to 201 is still drift.
  return new Map([...indexOpenApi(document, () => undefined)].map(([id, operation]) => {
    // indexOpenApi has already checked these operation/response refs are local
    // and acyclic. Preserve status-to-schema bindings, including duplicate schemas.
    const deref = (value: any): any => {
      while (value.$ref) value = pointer(document, value.$ref.slice(1));
      return value;
    };
    const source = deref(document.paths[operation.path][operation.method]);
    const defaultCanSucceed = !Object.hasOwn(source.responses, '2XX')
      && Object.keys(source.responses).filter(status => /^2\d\d$/.test(status)).length < 100;
    const responses = Object.fromEntries(Object.entries(source.responses)
      .filter(([status]) => /^2\d\d$/.test(status) || status === '2XX' || status === 'default' && defaultCanSucceed)
      .map(([status, response]) => [status, resolve(deref(response).content['application/json'].schema, document, () => undefined)]));
    return [id, { ...operation, responses }] as const;
  }));
}
/** Resolved schemas and success statuses include executable contract changes; unrelated routes do not invalidate search. */
export function affectedOperations(plan: Plan, previous: Snapshot, next: Snapshot): OperationName[] {
  const names = Object.keys(plan.operations) as OperationName[];
  if (!previous.docs.equals(next.docs)) return names;
  try {
    const before = operationContracts(previous.openapi);
    const after = operationContracts(next.openapi);
    return names.filter(name => plan.operations[name]!.steps.some(step => !before.has(step.operation_id) || !after.has(step.operation_id)
      || canonicalPlan(before.get(step.operation_id)) !== canonicalPlan(after.get(step.operation_id))));
  } catch { return names; }
}
