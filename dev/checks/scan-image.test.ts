import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);
it('inspects older saved layers, rejects credential files and never prints matched secret bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-image-'));
  try {
    await mkdir(join(directory, 'payload/workspace'), { recursive: true });
    await mkdir(join(directory, 'image/old'), { recursive: true });
    const scan = async () => {
      await execute('tar', ['-cf', join(directory, 'image/old/layer.tar'), '-C', join(directory, 'payload'), '.']);
      await execute('tar', ['-cf', join(directory, 'saved.tar'), '-C', join(directory, 'image'), '.']);
      const input = await readFile(join(directory, 'saved.tar'));
      return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveScan, reject) => {
        const child = spawn(process.execPath, [resolve('dev/checks/scan-image.cjs')], { timeout: 5000 });
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => resolveScan({ code, stdout, stderr }));
        child.stdin.end(input);
      });
    };
    await writeFile(join(directory, 'payload/workspace/client.js'), 'console.log("public")');
    expect(await scan()).toMatchObject({ code: 0, stdout: expect.stringContaining('1 saved image layers') });
    const keyMaterial = 'b'.repeat(96);
    await writeFile(join(directory, 'payload/workspace/client.js'), `-----BEGIN PRIVATE KEY-----\n${keyMaterial}\n-----END PRIVATE KEY-----`);
    const leaked = await scan();
    expect(leaked).toMatchObject({ code: 1, stderr: expect.stringContaining('Credential pattern in') });
    expect(leaked.stderr).not.toContain(keyMaterial);
    await writeFile(join(directory, 'payload/workspace/client.js'), 'console.log("public")');
    await writeFile(join(directory, 'payload/workspace/.env.production'), 'not-a-real-credential');
    expect(await scan()).toMatchObject({ code: 1, stderr: expect.stringContaining('Forbidden image file') });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
