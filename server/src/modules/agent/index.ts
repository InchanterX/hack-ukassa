import type { ServerModule } from '../../ports.js';
import { installSecurity, protectedHandler, type SecurityOptions } from '../../platform/security/runtime.js';
import { SecurityError } from '../../platform/security/primitives.js';
import { loadModelConfig } from '../model/config.js';
import { parseInput } from './input.js';
import { AgentRepository } from './repository.js';
import { Dialogue } from './dialogue.js';
import { failureText } from './request.js';

export function createAgentModule(options: SecurityOptions = {}): ServerModule {
  return { name: 'agent', async register(app, config) {
    const security = installSecurity(app, config, options);
    const limits = loadModelConfig(options.env ?? process.env).limits;
    const repository = new AgentRepository(security.repository);
    await repository.install();
    const dialogue = new Dialogue(app, repository, limits);
    app.post('/api/chat/runs', protectedHandler(async request => {
      const input = parseInput(request.body, limits.inputCharacters);
      if (!input) throw new SecurityError(400, 'invalid_request');
      const owner = security.guest(request);
      const claim = await repository.claim(owner, input, limits.seconds);
      if (!claim.fresh) return claim.run;
      try {
        const result = await dialogue.run(request, owner, input, claim.run.id);
        return await repository.finish(owner, claim.run.id, result.replies, result.reason);
      } catch {
        return repository.finish(owner, claim.run.id, [{ text: failureText('dependency_unavailable') }], 'dependency_unavailable');
      }
    }));
  } };
}
export default createAgentModule();
