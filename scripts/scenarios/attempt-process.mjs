// A disposable checkout process. Only IPC checkpoints are printed; never env,
// bearer/cookies, full dialogue, provider URLs or connection strings.
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const moduleAt = path => import(pathToFileURL(process.env.COMPONENT_SERVER_ROOT + '/' + path).href);
const [{ PaymentsRepository }, { OrdersRepository }, { SessionRepository }] = await Promise.all([
  moduleAt('modules/payments/repository.js'), moduleAt('modules/orders/repository.js'), moduleAt('modules/sessions/repository.js'),
]);
const pool = new pg.Pool({ connectionString: process.env.COMPONENT_DATABASE_URL, options: '-c search_path=' + process.env.COMPONENT_SCHEMA });
const provider = { name: 'component-synthetic-mcp', currencies: ['RUB'], minimumReserveMs: 100 };
const repository = new PaymentsRepository(new OrdersRepository(new SessionRepository(pool, 'store')), 'https://component.invalid', provider);
let stage = 'begin';
try {
  const owner = JSON.parse(process.env.COMPONENT_OWNER);
  const saved = await repository.orders.read(owner, process.env.COMPONENT_ORDER);
  const begun = await repository.begin(owner, saved, { version_id: saved.snapshot.version_id, operation_key: 'process-A' });
  if (!begun.inserted) throw new Error('Expected first process insertion');
  // Arm before announcing readiness: a fast parent must not send into a gap
  // between the checkpoint and registration of the dispatch listener.
  const proceed = once(process, 'message');
  process.send({ checkpoint: 'inserted' });
  const [message] = await proceed;
  if (message?.go !== true) throw new Error('Invalid dispatch checkpoint');
  stage = 'dispatch';
  const row = await repository.dispatch(owner, saved, begun.row.id, begun.claim), request = repository.request(row);
  process.send({ checkpoint: 'dispatched' });
  const client = new Client({ name: 'crash-checkout-process', version: '1' });
  try {
    stage = 'mcp-initialize';
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', process.env.COMPONENT_PAYMENT_URL)));
    stage = 'mcp-create';
    await client.callTool({ name: 'synthetic_create_payment', arguments: {
      attempt_id: request.attemptId, logical_order_id: request.logicalOrderId, order_version_id: request.orderVersionId,
      operation_key: request.idempotencyKey, correlation: request.correlation, amount: request.money,
    } }, undefined, { timeout: 15000 });
    process.send({ checkpoint: 'reply-received' });
    await once(process, 'message');
  } finally { await client.close(); }
} catch {
  // Fixed stage names locate setup/guard/transport failures without serializing
  // errors, SQL, connection strings, credentials or provider replies.
  process.send?.({ checkpoint: 'failed', stage }); process.exitCode = 1;
}
finally { await pool.end(); process.disconnect?.(); }
