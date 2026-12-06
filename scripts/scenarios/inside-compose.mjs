import { spawn } from 'node:child_process';
// Explicit diagnostic selections; the mandatory/default run still includes
// every batch, including the retained mapping and limiter regressions.
const selections = {
  all: [
    ['tests/component/purchase.test.ts', 'tests/component/delivery.test.ts', 'tests/component/authority.test.ts', 'tests/component/refunds.test.ts'],
    ['tests/component/recovery.test.ts'],
    ['tests/component/mapping.test.ts'],
  ],
  tabs: [['tests/component/purchase.test.ts', '--testNamePattern', 'independent tabs/replicas']],
  crash: [['tests/component/recovery.test.ts', '--testNamePattern', '^R20/R29: SIGKILL checkout']],
};
const selection = process.argv[2] ?? 'all';
if (process.argv.length > 3 || !Object.hasOwn(selections, selection)) {
  console.error('Usage: inside-compose.mjs [all|tabs|crash]'); process.exit(2);
}
console.log(JSON.stringify({ kind: 'offline-component-selection', selection, complete_matrix: selection === 'all' }));
const typecheck = spawn(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tests/component/tsconfig.json'], { stdio: 'inherit' });
const typecheckCode = await new Promise((resolve, reject) => { typecheck.once('error', reject); typecheck.once('exit', code => resolve(code)); });
console.log(JSON.stringify({ kind: 'offline-component-typecheck', exit: typecheckCode }));
// Restart tests run alone so killing the disposable PG cannot disrupt other
// component workers. Keep running independent scenarios after a failed batch.
let failed = typecheckCode !== 0;
for (const batch of selections[selection]) {
  const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...batch, '--maxWorkers=1'], { stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); });
  console.log(JSON.stringify({ kind: 'offline-component-batch', tests: batch, exit: code }));
  if (code !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
