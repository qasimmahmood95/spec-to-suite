import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { OperationModel, SchemaNode, SpecModel } from '../model/types.js';
import { resolveNode } from '../generate/values.js';
import {
  proposalBatchSchema,
  type LlmAdapter,
  type ProposalFixture,
  type ProposalResult,
} from './adapter.js';

const SYSTEM_PROMPT = `You help a test-generation tool propose API test cases for a human to review.

You receive ONE operation from an OpenAPI spec, as structured JSON. Propose up
to 6 test cases that mechanical schema analysis CANNOT derive:

- kind "edge": realistic but unusual VALID inputs (unicode, whitespace quirks,
  plus-addressed emails, semantically odd-but-legal combinations) and scenarios
  the schema cannot express (idempotency, ordering, interactions between fields).
- kind "negative": misuse or abuse a real client might attempt, expecting rejection.

Do NOT propose cases that merely violate declared schema constraints
(min/max, enum, required, formats, wrong types) — those are already generated
deterministically. Do not propose auth-matrix cases — also covered.

Rules:
- slugs are kebab-case, specific, and stable (they become permanent test ids)
- expectStatus is your honest prediction of what a CORRECT implementation returns;
  when the spec is silent, say so in the rationale
- every proposal is reviewed by a human before it can ever run; write rationales
  for that reviewer: what is being sent, why it is interesting, what passing means
- request fields you omit are filled with schema-valid defaults by the tool;
  only specify what your case is actually about`;

/** Compact, LLM-friendly summary of one operation. */
export function operationSummary(op: OperationModel, spec: SpecModel): string {
  const schema = (node: SchemaNode | undefined, depth: number): unknown => {
    if (node === undefined || depth > 3) return undefined;
    const resolved = resolveNode(node, spec.schemas);
    switch (resolved.kind) {
      case 'object':
        return {
          type: 'object',
          required: resolved.required,
          properties: Object.fromEntries(
            Object.entries(resolved.properties).map(([k, v]) => [k, schema(v, depth + 1)]),
          ),
          ...(resolved.additionalProperties === false ? { additionalProperties: false } : {}),
        };
      case 'array':
        return { type: 'array', items: schema(resolved.items, depth + 1) };
      case 'ref':
        return { $ref: resolved.name };
      default: {
        const { anchor: _anchor, ...rest } = resolved;
        return rest;
      }
    }
  };
  return JSON.stringify(
    {
      operationId: op.id,
      method: op.method.toUpperCase(),
      path: op.path,
      summary: op.summary,
      security: op.security,
      parameters: op.parameters.map((p) => ({ name: p.name, in: p.in, required: p.required, schema: schema(p.schema, 0) })),
      requestBody: op.requestBody !== undefined ? schema(op.requestBody.schema, 0) : undefined,
      declaredResponses: op.responses.map((r) => r.status),
    },
    null,
    2,
  );
}

export class AnthropicAdapter implements LlmAdapter {
  readonly mode = 'live' as const;
  private readonly client: Anthropic;

  constructor(private readonly model: string = 'claude-opus-4-8') {
    // Credentials resolve from the environment (ANTHROPIC_API_KEY / auth profile).
    this.client = new Anthropic();
  }

  async propose(op: OperationModel, spec: SpecModel): Promise<ProposalResult | undefined> {
    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 8192,
      thinking: { type: 'adaptive' },
      system: SYSTEM_PROMPT,
      output_config: { format: zodOutputFormat(proposalBatchSchema) },
      messages: [{ role: 'user', content: operationSummary(op, spec) }],
    });
    if (response.parsed_output == null) return undefined;
    return {
      model: this.model,
      fixture: '(live — not recorded)',
      proposals: response.parsed_output.proposals,
    };
  }
}

/** Live adapter that also writes each result to the fixtures dir for replay. */
export class RecordingAdapter implements LlmAdapter {
  readonly mode = 'record' as const;
  private readonly inner: AnthropicAdapter;

  constructor(
    private readonly fixturesDir: string,
    model?: string,
  ) {
    this.inner = new AnthropicAdapter(model);
  }

  async propose(op: OperationModel, spec: SpecModel): Promise<ProposalResult | undefined> {
    const result = await this.inner.propose(op, spec);
    if (result === undefined) return undefined;
    const path = join(this.fixturesDir, `${op.id}.json`);
    const fixture: ProposalFixture = {
      operationId: op.id,
      model: result.model,
      recordedWith: 'live',
      recordedAt: new Date().toISOString(),
      proposals: result.proposals,
    };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
    return { ...result, fixture: path.replace(/\\/g, '/') };
  }
}
