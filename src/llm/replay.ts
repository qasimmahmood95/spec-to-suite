import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OperationModel } from '../model/types.js';
import { fixtureSchema, type LlmAdapter, type ProposalResult } from './adapter.js';

/** Default adapter: replays committed fixtures. No API key, ever. */
export class ReplayAdapter implements LlmAdapter {
  readonly mode = 'replay' as const;

  constructor(private readonly fixturesDir: string) {}

  propose(op: OperationModel): Promise<ProposalResult | undefined> {
    const path = join(this.fixturesDir, `${op.id}.json`);
    if (!existsSync(path)) return Promise.resolve(undefined);
    const parsed = fixtureSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) {
      throw new Error(`LLM fixture ${path} is malformed:\n${parsed.error}`);
    }
    return Promise.resolve({
      model: parsed.data.model,
      fixture: path.replace(/\\/g, '/'),
      proposals: parsed.data.proposals,
    });
  }
}
