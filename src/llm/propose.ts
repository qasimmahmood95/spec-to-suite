import type {
  JsonValue,
  ModelWarning,
  SpecModel,
  TestCase,
} from '../model/types.js';
import { baseRequest, caseId, slugify } from '../generate/shared.js';
import type { LlmAdapter, Proposal } from './adapter.js';

export interface ProposeResult {
  cases: TestCase[];
  /** Extra header tags (model, fixture) keyed by case id. */
  extraTags: Map<string, Record<string, string>>;
  warnings: ModelWarning[];
}

/** Turn adapter proposals into review-gated TestCases (source: llm-proposed). */
export async function proposeCases(spec: SpecModel, adapter: LlmAdapter): Promise<ProposeResult> {
  const cases: TestCase[] = [];
  const extraTags = new Map<string, Record<string, string>>();
  const warnings: ModelWarning[] = [];
  const seenIds = new Set<string>();

  for (const op of spec.operations) {
    if (op.deprecated) continue;
    const result = await adapter.propose(op, spec);
    if (result === undefined) {
      if (adapter.mode === 'replay') {
        warnings.push({
          anchor: op.anchor,
          code: 'other',
          message: `${op.id}: no LLM fixture found — run \`generate --llm record\` (needs an API key) to create one`,
        });
      }
      continue;
    }

    for (const proposal of result.proposals) {
      let id = caseId(op.id, proposal.kind, slugify(proposal.slug));
      let n = 2;
      while (seenIds.has(id)) id = caseId(op.id, proposal.kind, `${slugify(proposal.slug)}-${n++}`);
      seenIds.add(id);

      cases.push(toTestCase(id, op.id, proposal, spec));
      extraTags.set(id, { model: result.model, fixture: result.fixture });
    }
  }
  return { cases, extraTags, warnings };
}

function toTestCase(
  id: string,
  operationId: string,
  proposal: Proposal,
  spec: SpecModel,
): TestCase {
  const op = spec.operations.find((o) => o.id === operationId)!;
  const notes: string[] = [];
  const base = baseRequest(op, spec, notes);

  const request = {
    pathParams: { ...base.pathParams, ...((proposal.request.pathParams ?? {}) as Record<string, JsonValue>) },
    query: { ...base.query, ...((proposal.request.query ?? {}) as Record<string, JsonValue>) },
    headers: { ...base.headers, ...(proposal.request.headers ?? {}) },
    auth: proposal.request.anonymous === true ? [] : base.auth,
    ...(proposal.request.body !== undefined ? { body: proposal.request.body as JsonValue } : {}),
  };

  const declared = op.responses.some((r) => Number(r.status) === proposal.expectStatus);
  const caseNotes = [
    'llm-proposed — verify the payload and the expectation before promoting; the model predicts, it does not know',
    ...(declared ? [] : [`expected status ${proposal.expectStatus} is not declared in the spec for this operation`]),
    ...notes,
  ];

  return {
    id,
    operationId,
    source: 'llm-proposed',
    kind: proposal.kind,
    title: proposal.title,
    rationale: proposal.rationale,
    anchor: op.anchor,
    request,
    expect: {
      status: { kind: 'exact', status: proposal.expectStatus },
      notes: caseNotes,
    },
  };
}
