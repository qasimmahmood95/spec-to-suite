import { z } from 'zod';
import type { OperationModel, SpecModel } from '../model/types.js';

/**
 * The LLM layer proposes what mechanical schema analysis cannot: realistic
 * payload values, semantic edge cases, negative scenarios. Everything it
 * produces is emitted as `llm-proposed` fixme tests in a separate directory
 * and passes through the same review gate as deterministic output.
 *
 * The default adapter is REPLAY: committed fixtures, no API key, ever, in CI.
 */

export const proposalSchema = z.object({
  kind: z.enum(['edge', 'negative']),
  /** Kebab-case, stable across regenerations of the same fixture. */
  slug: z.string().min(1).max(80),
  title: z.string().min(1).max(200),
  rationale: z.string().min(1).max(600),
  request: z.object({
    pathParams: z.record(z.string(), z.unknown()).optional(),
    query: z.record(z.string(), z.unknown()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.unknown().optional(),
    /** true → send the request without credentials. */
    anonymous: z.boolean().optional(),
  }),
  expectStatus: z.number().int().min(100).max(599),
});

export const proposalBatchSchema = z.object({
  proposals: z.array(proposalSchema).max(8),
});

export type Proposal = z.infer<typeof proposalSchema>;

/** On-disk fixture format: fixtures/llm/<operationId>.json */
export const fixtureSchema = z.object({
  operationId: z.string(),
  model: z.string(),
  /** 'live' = recorded from a real API call; 'hand-authored' = written by a human. */
  recordedWith: z.enum(['live', 'hand-authored']),
  recordedAt: z.string(),
  proposals: z.array(proposalSchema),
});

export type ProposalFixture = z.infer<typeof fixtureSchema>;

export interface ProposalResult {
  /** Model that produced the proposals. */
  model: string;
  /** Fixture path the proposals came from / were recorded to. */
  fixture: string;
  proposals: Proposal[];
}

export interface LlmAdapter {
  readonly mode: 'replay' | 'live' | 'record';
  /** undefined = no proposals available for this operation (reported, not fatal). */
  propose(op: OperationModel, spec: SpecModel): Promise<ProposalResult | undefined>;
}
