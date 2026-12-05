const assert = require('node:assert/strict');
const { chromium } = require('./browser/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    const failures = [];
    page.on('requestfailed', request => failures.push(request.url()));
    const response = await page.goto('https://app.ukassa.test:8443/', { waitUntil: 'networkidle', timeout: 30000 });
    assert.equal(response.status(), 200);
    assert.ok((await page.locator('#root').innerHTML()).length > 0, 'React must render');
    assert.deepEqual(failures, [], 'Browser requests must succeed with verified TLS');
    const ready = await page.evaluate(async () => (await fetch('/health/ready')).json());
    assert.deepEqual(ready, { status: 'ready' });
    console.log('Chromium verified TLS, rendered UI and same-origin API pass');
  } finally { await browser.close(); }
})().catch(error => { console.error(`Browser packaging verification failed: ${error.message}`); process.exitCode = 1; });
