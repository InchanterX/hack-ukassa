import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const execute = promisify(execFile);
it('rejects missing lockfile, missing tests, empty suite and mismatched Playwright before dependency installation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ukassa-runner-'));
  try {
    await cp('dev/checks/e2e.sh', join(directory, 'e2e.sh'));
    const run = () => execute('sh', ['e2e.sh'], { cwd: directory, timeout: 5000 });
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Missing package-lock.json') });
    await writeFile(join(directory, 'package-lock.json'), '{}');
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Missing tests/e2e directory') });
    await mkdir(join(directory, 'tests/e2e'), { recursive: true });
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Empty tests/e2e suite') });
    await writeFile(join(directory, 'tests/e2e/placeholder.spec.ts'), 'throw new Error("must not run");');
    await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Lockfile must pin @playwright/test 1.57.0') });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
