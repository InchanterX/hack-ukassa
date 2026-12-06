import { readdir, readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { ServerModule } from './ports.js';

async function main() {
  const config = loadConfig();
  const directory = new URL('./modules/', import.meta.url);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter(entry => entry.isDirectory()).map(entry => new URL(`${entry.name}/index.js`, directory));
  files.push(new URL('./platform/runtime/index.js', import.meta.url));
  // Each owned module opts in by supplying its own index.ts. Missing entrypoints are unavailable.
  const modules: ServerModule[] = [];
  for (const file of files.sort((a, b) => a.href.localeCompare(b.href))) {
    try { await import('node:fs/promises').then(fs => fs.access(file)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const loaded: { default: ServerModule } = await import(file.href);
    if (!loaded.default?.name || typeof loaded.default.register !== 'function') throw new Error(`Invalid module: ${file.pathname}`);
    modules.push(loaded.default);
  }
  const app = await buildApp(config, modules);
  const web = new URL('../../web/dist/', import.meta.url);
  const html = await readFile(new URL('index.html', web));
  app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').send(html));
  const assetTypes: Record<string, string> = {
    '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  };
  for (const asset of await readdir(new URL('assets/', web), { withFileTypes: true })) {
    if (!asset.isFile()) continue;
    const body = await readFile(new URL(`assets/${asset.name}`, web));
    const type = assetTypes[extname(asset.name)] ?? 'application/octet-stream';
    app.get(`/assets/${asset.name}`, async (_request, reply) => reply.type(type).send(body));
  }
  await app.listen({ port: config.port, host: config.host });
}
main().catch(() => { console.error('Application startup failed'); process.exitCode = 1; });
