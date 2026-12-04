import { readdir } from 'node:fs/promises';
import pg from 'pg';
import { createClient } from 'redis';
import type { FastifyInstance } from 'fastify';
import type { ServerModule } from '../../ports.js';

/** Infrastructure probes never invoke external business integrations. */
export function createRuntimeModule(): ServerModule {
  let check: (() => Promise<void>) | undefined;
  return {
    name: 'infrastructure',
    async register(app, config) {
      if (!config.databaseUrl || !config.redisUrl) throw new Error('Infrastructure configuration unavailable');
      const pool = new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 1000, statement_timeout: 1000 });
      const redis = createClient({ url: config.redisUrl, disableOfflineQueue: true, socket: { connectTimeout: 1000, reconnectStrategy: false } });
      redis.on('error', () => { /* Connection errors can contain credentials. */ });
      let connecting: Promise<unknown> | undefined;
      const migrations = (await readdir(new URL('../../../db/migrations/', import.meta.url)))
        .filter(name => /^\d+[-_][a-zA-Z0-9_-]+\.sql$/.test(name));
      if (!migrations.length) throw new Error('Migration files unavailable');
      check = async () => {
        await Promise.all([
          (async () => {
            const result = await pool.query<{ name: string }>('SELECT name FROM schema_migrations WHERE name = ANY($1::text[])', [migrations]);
            if (new Set(result.rows.map(row => row.name)).size !== migrations.length) throw new Error('Schema unavailable');
          })(),
          (async () => {
            if (!redis.isReady) {
              connecting ??= redis.connect().finally(() => { connecting = undefined; });
              await connecting;
            }
            // The limiter requires Lua execution and Redis TIME, not just PING.
            if (await redis.eval("redis.call('TIME'); return 1", { keys: [], arguments: [] }) !== 1) throw new Error('Limiter unavailable');
          })(),
        ]);
      };
      installLifecycle(app);
      app.addHook('onResponse', async (request, reply) => {
        // Never serialize request, URL, headers, errors, payload, or identity.
        app.log.info({ request_id: request.id, status_code: reply.statusCode }, 'request completed');
      });
      app.addHook('onClose', async () => {
        await pool.end();
        if (redis.isOpen) redis.destroy();
      });
    },
    async ready() { if (!check) throw new Error('Infrastructure unavailable'); await check(); },
  };
}

/** Stop claiming before draining HTTP; unfinished work remains fenced by its DB lease. */
export function installLifecycle(app: FastifyInstance): void {
  let stopping = false;
  const raw = Number(process.env.SHUTDOWN_GRACE_MS ?? 25000);
  const grace = Number.isSafeInteger(raw) && raw > 0 ? raw : 25000;
  app.addHook('onRequest', async (_request, reply) => {
    if (stopping) return reply.code(503).send({ error: { code: 'shutting_down', message: 'Service unavailable', retryable: true } });
  });
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => { process.exitCode = 1; process.exit(1); }, grace);
    deadline.unref();
    // stop() disables polling synchronously before its first await.
    const worker = app.hasDecorator('outbox') ? app.outbox.stop() : Promise.resolve();
    void worker.catch(() => undefined).then(() => app.close()).catch(() => { process.exitCode = 1; }).finally(() => clearTimeout(deadline));
  };
  process.on('SIGTERM', shutdown);
  app.addHook('onClose', async () => { process.off('SIGTERM', shutdown); });
}

export default createRuntimeModule();
