// Assemble connection URLs at runtime: Secret passwords are never URL-interpolated.
import pg from 'pg';
const env = process.env;
if (!env.DATABASE_URL && env.PGHOST) {
  const url = new URL('postgresql://localhost');
  url.hostname = env.PGHOST;
  url.port = env.PGPORT ?? '5432';
  url.username = env.PGUSER ?? 'ukassa';
  url.password = env.PGPASSWORD ?? '';
  url.pathname = `/${encodeURIComponent(env.PGDATABASE ?? 'ukassa')}`;
  env.DATABASE_URL = url.href;
}
if (!env.REDIS_URL && env.REDIS_HOST) {
  const url = new URL('redis://localhost');
  url.hostname = env.REDIS_HOST;
  url.port = env.REDIS_PORT ?? '6379';
  url.password = env.REDIS_PASSWORD ?? '';
  env.REDIS_URL = url.href;
}
const mode = process.argv[2] ?? 'app';
if (!['app', 'migrate'].includes(mode)) throw new Error('Usage: runtime-env.mjs app|migrate');
if (mode === 'migrate') {
  const deadline = Date.now() + Number(env.MIGRATION_WAIT_SECONDS ?? 120) * 1000;
  for (;;) {
    const client = new pg.Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 2000 });
    try { await client.connect(); break; }
    catch { if (Date.now() >= deadline) throw new Error('Migration database wait expired'); }
    finally { await client.end().catch(() => {}); }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}
await import(new URL(`../../server/dist/${mode === 'migrate' ? 'migrate' : 'index'}.js`, import.meta.url));
