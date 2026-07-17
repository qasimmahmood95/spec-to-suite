import type { OperationModel, SpecModel, TestCase } from '../model/types.js';
import { exemplarValue, type ValueCtx } from './values.js';
import { baseRequest, caseId, mergeNotes, successExpectation, titleOf } from './shared.js';

/** One schema-valid, minimal (required-fields-only) request per operation. */
export function happyCase(op: OperationModel, model: SpecModel): TestCase {
  const notes: string[] = [];
  const request = baseRequest(op, model, notes);

  if (op.requestBody !== undefined) {
    if (op.requestBody.schema.kind === 'unsupported') {
      notes.push(
        `request body could not be constructed (${op.requestBody.schema.reason}); sent without a body — fill in during review`,
      );
    } else {
      const ctx: ValueCtx = { schemas: model.schemas, notes };
      request.body = exemplarValue(op.requestBody.schema, ctx);
    }
  }
  if (Object.keys(request.pathParams).length > 0) {
    notes.push(
      'path parameters use synthesized exemplar values — the test assumes a matching resource exists; adjust during review',
    );
  }

  const expect = mergeNotes(successExpectation(op), notes);
  const rationale =
    'Minimal schema-valid request (required fields only) derived mechanically from the spec. ' +
    (expect.bodySchema !== undefined
      ? 'Asserts the declared success status and validates the response body against the spec schema.'
      : 'Asserts the declared success status.');

  return {
    id: caseId(op.id, 'happy-path', 'default'),
    operationId: op.id,
    source: 'deterministic',
    kind: 'happy-path',
    title: titleOf(op, 'happy path'),
    rationale,
    anchor: op.anchor,
    request,
    expect,
  };
}
