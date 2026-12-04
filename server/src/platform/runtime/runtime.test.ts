import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { installLifecycle } from './index.js';

describe('runtime shutdown', () => {
  it('rejects new work while waiting for an active worker to drain', async () => {
    const app = Fastify();
    let release!: () => void;
    const drained = new Promise<void>(resolve => { release = resolve; });
    const stop = vi.fn(() => drained);
    app.decorate('outbox', { stop } as never);
    installLifecycle(app);
    app.get('/work', async () => ({ ok: true }));
    expect((await app.inject('/work')).statusCode).toBe(200);
    process.emit('SIGTERM');
    expect(stop).toHaveBeenCalledOnce();
    expect((await app.inject('/work')).statusCode).toBe(503);
    release();
    await app.close();
  });
});
