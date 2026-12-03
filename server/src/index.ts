import { readdir } from 'node:fs/promises';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { ServerModule } from './ports.js';

async function main() {
  const config = loadConfig();
  const directory = new URL('./modules/', import.meta.url);
  const files = (await readdir(directory)).filter(f => f.endsWith('.js') && !f.endsWith('.test.js')).sort();
  const modules: ServerModule[] = [];
  for (const file of files) {
    const loaded: { default: ServerModule } = await import(new URL(file, directory).href);
    if (!loaded.default?.name || typeof loaded.default.register !== 'function') throw new Error(`Invalid module: ${file}`);
    modules.push(loaded.default);
  }
  const app = await buildApp(config, modules);
  await app.listen({ port: config.port, host: config.host });
}
main().catch(() => { console.error('Application startup failed'); process.exitCode = 1; });
