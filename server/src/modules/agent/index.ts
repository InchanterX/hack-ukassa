import { randomUUID, createHash } from 'node:crypto';
import type { ServerModule } from '../../ports.js';
import { transaction } from '../../platform/persistence/transaction.js';
import { installSecurity, protectedHandler, type SecurityOptions } from '../../platform/security/runtime.js';
import { SecurityError, notFound } from '../../platform/security/primitives.js';
import { loadModelConfig } from '../model/config.js';
import { parseInput } from './input.js';

/** Fail closed until the dialogue adapter can prove store outcomes and consent. */
export function createAgentModule(options: SecurityOptions = {}): ServerModule {
  return { name: 'agent', async register(app, config) {
    const security = installSecurity(app, config, options);
    const inputLimit = loadModelConfig(options.env ?? process.env).limits.inputCharacters;
    await security.repository.pool.query(`CREATE TABLE IF NOT EXISTS agent_runs (
      id text PRIMARY KEY, store_id text NOT NULL, principal_id text NOT NULL,
      conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      operation_key text NOT NULL, fingerprint text NOT NULL, message_ids jsonb NOT NULL,
      UNIQUE (store_id, principal_id, operation_key)
    )`);
    app.post('/api/chat/runs', protectedHandler(async request => {
      const input = parseInput(request.body, inputLimit);
      if (!input) throw new SecurityError(400, 'invalid_request');
      const owner = security.guest(request);
      const fingerprint = createHash('sha256').update(JSON.stringify([input.conversation_id, input.text])).digest('hex');
      return transaction(security.repository.pool, async client => {
        // Serialize retries across all sessions belonging to this principal.
        await security.repository.liveGuest(client, owner, true);
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([owner.storeId, owner.principalId, input.operation_key])]);
        const conversation = await client.query(`SELECT id FROM conversations WHERE id=$1 AND store_id=$2 AND principal_id=$3 AND expires_at>clock_timestamp()`,
          [input.conversation_id, owner.storeId, owner.principalId]);
        if (!conversation.rowCount) throw notFound();
        const existing = (await client.query<{ id: string; fingerprint: string; message_ids: string[] }>(
          `SELECT id,fingerprint,message_ids FROM agent_runs WHERE store_id=$1 AND principal_id=$2 AND operation_key=$3`,
          [owner.storeId, owner.principalId, input.operation_key])).rows[0];
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new SecurityError(409, 'idempotency_conflict');
          return { id: existing.id, status: 'stopped', reason: 'dependency_unavailable', message_ids: existing.message_ids };
        }
        const runId = randomUUID(), userId = randomUUID(), assistantId = randomUUID();
        const messageIds = [userId, assistantId];
        await client.query(`INSERT INTO messages(id,conversation_id,role,content,created_at)
          SELECT $1,$3,'user',$4::jsonb,t FROM (SELECT clock_timestamp() AS t) stamp
          UNION ALL SELECT $2,$3,'assistant',$5::jsonb,t + interval '1 microsecond' FROM (SELECT clock_timestamp() AS t) stamp`,
          [userId, assistantId, input.conversation_id, JSON.stringify({ text: input.text }),
            JSON.stringify({ text: 'Сейчас не удалось обработать запрос. Попробуйте позже; заказ и оплата не выполнялись.' })]);
        await client.query(`INSERT INTO agent_runs(id,store_id,principal_id,conversation_id,operation_key,fingerprint,message_ids)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`, [runId, owner.storeId, owner.principalId, input.conversation_id, input.operation_key, fingerprint, JSON.stringify(messageIds)]);
        return { id: runId, status: 'stopped', reason: 'dependency_unavailable', message_ids: messageIds };
      });
    }));
  } };
}
export default createAgentModule();
