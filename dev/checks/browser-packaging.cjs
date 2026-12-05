const assert = require('node:assert/strict');
const { chromium } = require('./browser/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const failures = [];
    page.on('requestfailed', request => failures.push(`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
    const response = await page.goto('https://app.ukassa.test:8443/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    assert.equal(response.status(), 200);
    await page.locator('#root main h1').waitFor({ state: 'visible', timeout: 10000 });
    assert.ok((await page.locator('#root').innerHTML()).length > 0, 'React must render');
    assert.deepEqual(failures, [], 'Browser requests must succeed with verified TLS');
    const ready = await page.evaluate(async () => (await fetch('/health/ready', { signal: AbortSignal.timeout(5000) })).json());
    assert.deepEqual(ready, { status: 'ready' });
    console.log('Chromium verified TLS, rendered UI and same-origin API pass');
  } finally { await browser.close(); }
})().catch(error => { console.error(`Browser packaging verification failed: ${error.message}`); process.exitCode = 1; });
