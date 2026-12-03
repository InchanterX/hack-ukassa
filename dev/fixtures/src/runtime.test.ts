import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { expect, it } from 'vitest';

it('replays B allocation and deduplicates fulfillment effects', async () => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const child = spawn(process.execPath, ['--experimental-strip-types', 'dev/fixtures/src/index.ts'], { env: { ...process.env, ROLE: 'store-b', PORT: String(port) }, stdio: 'pipe' });
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, value: unknown, key = 'original') => fetch(base + path, { method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify(value) });
  try {
    await expect.poll(async () => fetch(base + '/health').then(r => r.status).catch(() => 0)).toBe(200);
    const estimate = await (await post('/calculate', { items: [{ product_id: 'mors', quantity: 3 }] })).json();
    const args = { estimate_id: estimate.estimate_id, logical_order_id: 'logical-1' };
    const first = await (await post('/allocate', args)).json();
    expect(await (await post('/allocate', args)).json()).toEqual(first);
    expect((await post('/allocate', { ...args, logical_order_id: 'other' })).status).toBe(409);
    const event = { event_id: 'event-1', order_id: first.order_id, type: 'payment.succeeded' };
    expect(await (await post('/events', event, 'delivery-1')).json()).toMatchObject({ result: 'processed', fulfillment_outcome: 'fulfilled', reservation_status: 'committed' });
    expect(await (await post('/events', event, 'delivery-2')).json()).toMatchObject({ result: 'already_processed' });
    expect((await post('/cancel', { order_id: first.order_id }, 'cancel')).status).toBe(409);
    const state = await (await fetch(base + '/__fixtures/state')).json();
    expect(state.counters).toMatchObject({ reserve: 1, stock: 1, delivery: 1 });
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null) await once(child, 'exit');
  }
});
