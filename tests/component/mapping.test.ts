import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { buildFixtures, testDatabase, world, type World } from './harness.js';
let build: Awaited<ReturnType<typeof buildFixtures>>, db: Awaited<ReturnType<typeof testDatabase>>, w: World;
beforeAll(async () => { build = await buildFixtures(); db = await testDatabase(); }, 120000);
afterEach(async () => { await w?.close(); });
afterAll(async () => { await db?.stop(); await build?.stop(); });

// This assertion intentionally retains the observable integration requirement.
// A typed test transport cannot establish that the real supplied DSL works.
// Do not skip/xfail or normalize source schemas to make this regression pass.
it.each(['store-a', 'store-b'] as const)('supplied %s fixture mapping must pass production DSL validation before HTTP', async role => {
  w = await world(role, build.directory, db.url);
  expect(w.report.valid, JSON.stringify(w.report.diagnostics)).toBe(true);
}, 30000);
