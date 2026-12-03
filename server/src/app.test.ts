import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
describe('scaffold boundaries', () => {
  it('is live but not ready without dependencies and fails unknown routes explicitly', async () => {
    const app = await buildApp(loadConfig({}));
    expect((await app.inject('/health/live')).json()).toEqual({ status: 'live' });
    expect((await app.inject('/health/ready')).statusCode).toBe(503);
    const missing = await app.inject('/api/session/state');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('not_found');
    await app.close();
  });
  it('rejects invalid startup configuration', () => {
    expect(() => loadConfig({ PUBLIC_ORIGIN: 'http://example.test' })).toThrow();
    expect(() => loadConfig({ PORT: '0' })).toThrow();
  });
});
