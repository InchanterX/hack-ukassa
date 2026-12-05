import Fastify from 'fastify';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error Runtime image glue is native JavaScript.
import { createUIModule } from './serve-ui.mjs';

it('serves UI and immutable assets while keeping unknown APIs and outside files inaccessible', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-ui-'));
  const app = Fastify();
  try {
    await mkdir(join(directory, 'assets'));
    await writeFile(join(directory, 'index.html'), '<html>packaged UI</html>');
    await writeFile(join(directory, 'assets/app.js'), 'console.log("packaged")');
    await symlink('/etc/passwd', join(directory, 'outside'));
    await createUIModule(directory).register(app);
    for (const path of ['/', '/operator', '/operator/']) {
      const response = await app.inject(path);
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('<html>packaged UI</html>');
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.headers['cache-control']).toBe('no-cache');
    }
    const asset = await app.inject('/assets/app.js');
    expect(asset.body).toBe('console.log("packaged")');
    expect(asset.headers['content-type']).toContain('text/javascript');
    expect(asset.headers['cache-control']).toContain('immutable');
    for (const path of ['/api/unknown', '/assets/../../etc/passwd', '/outside']) expect((await app.inject(path)).statusCode).toBe(404);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
