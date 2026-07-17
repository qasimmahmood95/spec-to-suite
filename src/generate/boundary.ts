import type {
  ArrayNode,
  ConstraintRef,
  JsonValue,
  NumberNode,
  ObjectNode,
  OperationModel,
  RequestPlan,
  SpecModel,
  StringNode,
  TestCase,
} from '../model/types.js';
import { FORMAT_COUNTEREXAMPLES, exemplarValue, resolveNode, type ValueCtx } from './values.js';
import {
  baseRequest,
  caseId,
  cloneJson,
  invalidInputExpectation,
  mergeNotes,
  slugify,
  successExpectation,
  titleOf,
} from './shared.js';

/**
 * Mechanical boundary derivation (see docs/design.md for the rule table).
 * Scope: operation parameters plus TOP-LEVEL request-body properties.
 * Nested constraints are a documented limitation, not an accident.
 */

interface Draft {
  slug: string;
  keyword: string;
  constraintValue: JsonValue;
  constraintAnchor: string;
  valid: boolean;
  /** Lower runs earlier and survives the per-operation cap longer. */
  priority: number;
  detail: string;
  request: RequestPlan;
  extraNotes?: string[];
}

export interface BoundaryResult {
  cases: TestCase[];
  /** Human-readable derivation notes (e.g. skipped pattern constraints). */
  notes: string[];
}

const ARRAY_BOUND_CAP = 20;

export function boundaryCases(op: OperationModel, model: SpecModel): BoundaryResult {
  const notes: string[] = [];
  const baseNotes: string[] = [];
  const base = baseRequest(op, model, baseNotes);
  const ctx: ValueCtx = { schemas: model.schemas, notes };

  let happyBody: JsonValue | undefined;
  let bodyObject: ObjectNode | undefined;
  if (op.requestBody !== undefined) {
    const resolved = resolveNode(op.requestBody.schema, model.schemas);
    if (resolved.kind === 'object') {
      bodyObject = resolved;
      happyBody = exemplarValue(op.requestBody.schema, { schemas: model.schemas, notes: [] });
    } else if (resolved.kind !== 'unsupported') {
      notes.push(
        `request body resolves to \`${resolved.kind}\`; boundary derivation only walks object bodies`,
      );
    }
  }

  const drafts: Draft[] = [];

  for (const p of op.parameters) {
    if (p.in === 'cookie') continue;
    const resolved = resolveNode(p.schema, model.schemas);
    const setParam = (value: JsonValue): RequestPlan => {
      const req = requestWithBody(base, happyBody);
      if (p.in === 'path') req.pathParams = { ...req.pathParams, [p.name]: value };
      else if (p.in === 'query') req.query = { ...req.query, [p.name]: value };
      else req.headers = { ...req.headers, [p.name]: String(value) };
      return req;
    };
    drafts.push(
      ...valueDrafts(resolved, `${p.in}-${p.name}`, `\`${p.name}\` (${p.in})`, setParam, ctx, notes),
    );
    if (p.required && p.in !== 'path') {
      const req = requestWithBody(base, happyBody);
      if (p.in === 'query') {
        req.query = { ...req.query };
        delete req.query[p.name];
      } else {
        req.headers = { ...req.headers };
        delete req.headers[p.name];
      }
      drafts.push({
        slug: `${p.in}-${p.name}-required-omitted`,
        keyword: 'required',
        constraintValue: p.name,
        constraintAnchor: p.anchor,
        valid: false,
        priority: 0,
        detail: `required ${p.in} parameter \`${p.name}\` omitted`,
        request: req,
      });
    }
  }

  if (bodyObject !== undefined && happyBody !== undefined) {
    for (const [name, propNode] of Object.entries(bodyObject.properties)) {
      const resolved = resolveNode(propNode, model.schemas);
      const setProp = (value: JsonValue): RequestPlan => {
        const req = requestWithBody(base, happyBody);
        req.body = { ...(req.body as Record<string, JsonValue>), [name]: value };
        return req;
      };
      drafts.push(
        ...valueDrafts(resolved, `body-${name}`, `body property \`${name}\``, setProp, ctx, notes),
      );
    }
    for (const name of bodyObject.required) {
      const req = requestWithBody(base, happyBody);
      const body = { ...(req.body as Record<string, JsonValue>) };
      delete body[name];
      req.body = body;
      drafts.push({
        slug: `body-${name}-required-omitted`,
        keyword: 'required',
        constraintValue: name,
        constraintAnchor: bodyObject.anchor,
        valid: false,
        priority: 0,
        detail: `required body property \`${name}\` omitted`,
        request: req,
      });
    }
    if (bodyObject.additionalProperties === false) {
      const req = requestWithBody(base, happyBody);
      req.body = { ...(req.body as Record<string, JsonValue>), unexpectedProperty: 'surprise' };
      drafts.push({
        slug: 'body-additionalProperties-unknown',
        keyword: 'additionalProperties',
        constraintValue: false,
        constraintAnchor: bodyObject.anchor,
        valid: false,
        priority: 6,
        detail: 'unknown body property injected (additionalProperties: false)',
        request: req,
      });
    }
  }

  drafts.sort((a, b) => a.priority - b.priority || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

  const cases = drafts.map((d) => draftToCase(d, op, baseNotes));
  return { cases, notes };
}

function requestWithBody(base: RequestPlan, happyBody: JsonValue | undefined): RequestPlan {
  return {
    pathParams: { ...base.pathParams },
    query: { ...base.query },
    headers: { ...base.headers },
    auth: [...base.auth],
    ...(happyBody !== undefined ? { body: cloneJson(happyBody) } : {}),
  };
}

function draftToCase(d: Draft, op: OperationModel, baseNotes: string[]): TestCase {
  const expect = d.valid ? successExpectation(op) : invalidInputExpectation(op);
  const constraint: ConstraintRef = {
    anchor: d.constraintAnchor,
    keyword: d.keyword,
    value: d.constraintValue,
  };
  const statusWord = d.valid ? 'accepted' : 'rejected';
  return {
    id: caseId(op.id, 'boundary', slugify(d.slug)),
    operationId: op.id,
    source: 'deterministic',
    kind: 'boundary',
    title: titleOf(op, `${d.detail} → ${statusWord}`),
    rationale:
      `${capitalize(d.detail)}; every other part of the request is schema-valid, so the outcome isolates this ` +
      `constraint (\`${d.keyword}\` at ${d.constraintAnchor}).`,
    anchor: op.anchor,
    constraint,
    request: d.request,
    expect: mergeNotes(expect, [...baseNotes, ...(d.extraNotes ?? [])]),
  };
}

const capitalize = (s: string): string => (s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Constraint-derived drafts for a single value site (parameter or body property). */
function valueDrafts(
  node: ReturnType<typeof resolveNode>,
  slugBase: string,
  label: string,
  apply: (value: JsonValue) => RequestPlan,
  ctx: ValueCtx,
  notes: string[],
): Draft[] {
  switch (node.kind) {
    case 'string':
      return stringDrafts(node, slugBase, label, apply, notes);
    case 'number':
      return numberDrafts(node, slugBase, label, apply);
    case 'array':
      return arrayDrafts(node, slugBase, label, apply, ctx, notes);
    default:
      return [];
  }
}

function stringDrafts(
  node: StringNode,
  slugBase: string,
  label: string,
  apply: (value: JsonValue) => RequestPlan,
  notes: string[],
): Draft[] {
  const out: Draft[] = [];
  const anchor = node.anchor;

  if (node.enum !== undefined && node.enum.length > 0) {
    let candidate = 'not-a-valid-choice';
    while (node.enum.includes(candidate)) candidate += '-x';
    out.push({
      slug: `${slugBase}-enum-invalid`,
      keyword: 'enum',
      constraintValue: node.enum,
      constraintAnchor: anchor,
      valid: false,
      priority: 1,
      detail: `${label} set to a value outside the declared enum`,
      request: apply(candidate),
    });
    return out; // enum dominates; length/format cases would be misattributed
  }
  if (node.const !== undefined) return out;

  if (node.format !== undefined) {
    const malformed = FORMAT_COUNTEREXAMPLES[node.format];
    if (malformed !== undefined) {
      out.push({
        slug: `${slugBase}-format-invalid`,
        keyword: 'format',
        constraintValue: node.format,
        constraintAnchor: anchor,
        valid: false,
        priority: 4,
        detail: `${label} set to a malformed ${node.format}`,
        request: apply(malformed),
      });
    }
    return out; // length cases on formatted strings would violate the format
  }

  const patternBlocksValid = node.pattern !== undefined;
  if (patternBlocksValid) {
    notes.push(
      `${label} declares a \`pattern\`; no boundary case derived from it (regex inversion is out of scope) and at-limit length cases are skipped because a synthesized value may not match`,
    );
  }

  const min = node.minLength;
  if (min !== undefined && min >= 1) {
    if (!patternBlocksValid) {
      out.push({
        slug: `${slugBase}-minLength-at`,
        keyword: 'minLength',
        constraintValue: min,
        constraintAnchor: anchor,
        valid: true,
        priority: 3,
        detail: `${label} exactly at minLength=${min}`,
        request: apply('x'.repeat(min)),
      });
    }
    out.push({
      slug: `${slugBase}-minLength-below`,
      keyword: 'minLength',
      constraintValue: min,
      constraintAnchor: anchor,
      valid: false,
      priority: 3,
      detail: `${label} one below minLength=${min}`,
      request: apply('x'.repeat(min - 1)),
    });
  }
  const max = node.maxLength;
  if (max !== undefined) {
    if (!patternBlocksValid) {
      out.push({
        slug: `${slugBase}-maxLength-at`,
        keyword: 'maxLength',
        constraintValue: max,
        constraintAnchor: anchor,
        valid: true,
        priority: 3,
        detail: `${label} exactly at maxLength=${max}`,
        request: apply('x'.repeat(max)),
      });
    }
    out.push({
      slug: `${slugBase}-maxLength-above`,
      keyword: 'maxLength',
      constraintValue: max,
      constraintAnchor: anchor,
      valid: false,
      priority: 3,
      detail: `${label} one past maxLength=${max}`,
      request: apply('x'.repeat(max + 1)),
    });
  }
  return out;
}

function numberDrafts(
  node: NumberNode,
  slugBase: string,
  label: string,
  apply: (value: JsonValue) => RequestPlan,
): Draft[] {
  const out: Draft[] = [];
  const anchor = node.anchor;
  const step = node.multipleOf ?? (node.integer ? 1 : 0.1);
  const fitsMultiple = (v: number): boolean =>
    node.multipleOf === undefined || Math.abs(v % node.multipleOf) < 1e-9;

  if (node.enum !== undefined && node.enum.length > 0) {
    out.push({
      slug: `${slugBase}-enum-invalid`,
      keyword: 'enum',
      constraintValue: node.enum,
      constraintAnchor: anchor,
      valid: false,
      priority: 1,
      detail: `${label} set to a number outside the declared enum`,
      request: apply(Math.max(...node.enum) + 1),
    });
    return out;
  }
  if (node.const !== undefined) return out;

  if (node.minimum !== undefined) {
    if (fitsMultiple(node.minimum)) {
      out.push(bound(slugBase, label, anchor, 'minimum', node.minimum, true, `exactly at minimum=${node.minimum}`, apply(node.minimum)));
    }
    out.push(bound(slugBase, label, anchor, 'minimum', node.minimum, false, `below minimum=${node.minimum}`, apply(node.minimum - step)));
  }
  if (node.exclusiveMinimum !== undefined) {
    out.push(bound(slugBase, label, anchor, 'exclusiveMinimum', node.exclusiveMinimum, false, `at the excluded bound exclusiveMinimum=${node.exclusiveMinimum}`, apply(node.exclusiveMinimum)));
  }
  if (node.maximum !== undefined) {
    if (fitsMultiple(node.maximum)) {
      out.push(bound(slugBase, label, anchor, 'maximum', node.maximum, true, `exactly at maximum=${node.maximum}`, apply(node.maximum)));
    }
    out.push(bound(slugBase, label, anchor, 'maximum', node.maximum, false, `above maximum=${node.maximum}`, apply(node.maximum + step)));
  }
  if (node.exclusiveMaximum !== undefined) {
    out.push(bound(slugBase, label, anchor, 'exclusiveMaximum', node.exclusiveMaximum, false, `at the excluded bound exclusiveMaximum=${node.exclusiveMaximum}`, apply(node.exclusiveMaximum)));
  }
  if (node.integer) {
    const base = node.minimum ?? node.exclusiveMinimum ?? node.maximum ?? node.exclusiveMaximum ?? 1;
    out.push({
      slug: `${slugBase}-integer-float`,
      keyword: 'type',
      constraintValue: 'integer',
      constraintAnchor: anchor,
      valid: false,
      priority: 5,
      detail: `${label} sent as a float where an integer is required`,
      request: apply(base + 0.5),
    });
  }
  if (node.multipleOf !== undefined && !(node.integer && node.multipleOf === 1)) {
    const base = node.minimum ?? node.exclusiveMinimum ?? 0;
    out.push({
      slug: `${slugBase}-multipleOf-off`,
      keyword: 'multipleOf',
      constraintValue: node.multipleOf,
      constraintAnchor: anchor,
      valid: false,
      priority: 5,
      detail: `${label} off the multipleOf=${node.multipleOf} grid`,
      request: apply(base + node.multipleOf * 1.5),
    });
  }
  return out;
}

function bound(
  slugBase: string,
  _label: string,
  anchor: string,
  keyword: string,
  value: number,
  valid: boolean,
  detailSuffix: string,
  request: RequestPlan,
): Draft {
  const suffix = valid ? 'at' : keyword.startsWith('exclusive') ? 'at-excluded' : keyword === 'minimum' ? 'below' : 'above';
  return {
    slug: `${slugBase}-${keyword}-${suffix}`,
    keyword,
    constraintValue: value,
    constraintAnchor: anchor,
    valid,
    priority: 2,
    detail: `${_label} ${detailSuffix}`,
    request,
  };
}

function arrayDrafts(
  node: ArrayNode,
  slugBase: string,
  label: string,
  apply: (value: JsonValue) => RequestPlan,
  ctx: ValueCtx,
  notes: string[],
): Draft[] {
  const out: Draft[] = [];
  const item = (): JsonValue => exemplarValue(node.items, ctx);
  const many = (n: number): JsonValue[] => Array.from({ length: n }, item);

  if ((node.minItems ?? 0) > ARRAY_BOUND_CAP || (node.maxItems ?? 0) > ARRAY_BOUND_CAP) {
    notes.push(`${label} has item-count bounds above ${ARRAY_BOUND_CAP}; array boundary cases skipped`);
    return out;
  }
  if (node.minItems !== undefined && node.minItems >= 1) {
    out.push({
      slug: `${slugBase}-minItems-at`,
      keyword: 'minItems',
      constraintValue: node.minItems,
      constraintAnchor: node.anchor,
      valid: true,
      priority: 3,
      detail: `${label} with exactly minItems=${node.minItems} items`,
      request: apply(many(node.minItems)),
    });
    out.push({
      slug: `${slugBase}-minItems-below`,
      keyword: 'minItems',
      constraintValue: node.minItems,
      constraintAnchor: node.anchor,
      valid: false,
      priority: 3,
      detail: `${label} with one fewer than minItems=${node.minItems} items`,
      request: apply(many(node.minItems - 1)),
    });
  }
  if (node.maxItems !== undefined) {
    out.push({
      slug: `${slugBase}-maxItems-at`,
      keyword: 'maxItems',
      constraintValue: node.maxItems,
      constraintAnchor: node.anchor,
      valid: true,
      priority: 3,
      detail: `${label} with exactly maxItems=${node.maxItems} items`,
      request: apply(many(node.maxItems)),
    });
    out.push({
      slug: `${slugBase}-maxItems-above`,
      keyword: 'maxItems',
      constraintValue: node.maxItems,
      constraintAnchor: node.anchor,
      valid: false,
      priority: 3,
      detail: `${label} with one more than maxItems=${node.maxItems} items`,
      request: apply(many(node.maxItems + 1)),
    });
  }
  return out;
}
