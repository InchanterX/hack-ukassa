import { readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

// Package glue: serve the compiled UI on the same origin as API/MCP. Register
// only build artifacts, so unknown API routes never fall through to HTML.
export function createUIModule(directory = resolve('web/dist')) {
  return { name: 'packaged-ui', async register(app) {
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
    async function files(path, prefix = '') {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const name = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await files(join(path, entry.name), name);
        else if (entry.isFile()) {
          const bytes = await readFile(join(path, entry.name));
          const extension = name.slice(name.lastIndexOf('.'));
          const serve = (_request, reply) => reply
            .header('cache-control', name.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
            .type(types[extension] ?? 'application/octet-stream').send(bytes);
          app.get(name, serve);
          if (name === '/index.html') for (const route of ['/', '/operator', '/operator/']) app.get(route, serve);
        }
      }
    }
    await files(directory);
  } };
}
export default createUIModule();
