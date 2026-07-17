import type {
  AuthCredentialRef,
  Expectation,
  OperationModel,
  RequestPlan,
  SecuritySchemeModel,
  SpecModel,
  JsonValue,
} from '../model/types.js';
import { exemplarValue, type ValueCtx } from './values.js';

export function caseId(opId: string, kind: string, slug: string): string {
  return `${opId}.${kind}.${slug}`;
}

export function slugify(s: string): string {
  return s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function titleOf(op: OperationModel, detail: string): string {
  return `${op.method.toUpperCase()} ${op.path} — ${detail}`;
}

const supportedScheme = (s: SecuritySchemeModel | undefined): boolean =>
  s !== undefined && s.type !== 'unsupported';

/**
 * Credentials for the first satisfiable security alternative. An alternative
 * with no schemes means the spec allows anonymous access.
 */
export function validAuth(op: OperationModel, model: SpecModel, notes: string[]): AuthCredentialRef[] {
  if (op.security.length === 0) return [];
  for (const alt of op.security) {
    if (alt.schemes.length === 0) return [];
    if (alt.schemes.every((s) => supportedScheme(model.securitySchemes[s.scheme]))) {
      return alt.schemes.map((s) => ({ scheme: s.scheme, credential: 'valid' as const }));
    }
  }
  notes.push('no security alternative uses supported scheme types; request is sent anonymously');
  return [];
}

/** Schema-valid request skeleton: path params, required query/header params, valid auth. */
export function baseRequest(op: OperationModel, model: SpecModel, notes: string[]): RequestPlan {
  const ctx: ValueCtx = { schemas: model.schemas, notes };
  const pathParams: Record<string, JsonValue> = {};
  const query: Record<string, JsonValue> = {};
  const headers: Record<string, string> = {};
  for (const p of op.parameters) {
    if (p.in === 'cookie') {
      notes.push(`cookie parameter \`${p.name}\` is not supported and was omitted`);
      continue;
    }
    if (p.in === 'path') {
      pathParams[p.name] = exemplarValue(p.schema, ctx);
    } else if (p.required) {
      const v = exemplarValue(p.schema, ctx);
      if (p.in === 'query') query[p.name] = v;
      else headers[p.name] = String(v);
    }
  }
  return { pathParams, query, headers, auth: validAuth(op, model, notes) };
}

export function successExpectation(op: OperationModel): Expectation {
  const declared = op.responses
    .map((r) => ({ r, n: Number(r.status) }))
    .filter((x) => Number.isInteger(x.n) && x.n >= 200 && x.n < 300)
    .sort((a, b) => a.n - b.n)[0];
  if (declared === undefined) {
    return {
      status: { kind: 'success' },
      notes: ['spec declares no explicit 2xx response; expecting any 2xx'],
    };
  }
  return {
    status: { kind: 'exact', status: declared.n },
    ...(declared.r.schema !== undefined ? { bodySchema: declared.r.schema } : {}),
  };
}

export function invalidInputExpectation(op: OperationModel): Expectation {
  const codes = op.responses.map((r) => Number(r.status)).filter((n) => Number.isInteger(n));
  const pick =
    [400, 422].find((c) => codes.includes(c)) ??
    codes.filter((c) => c >= 400 && c < 500 && ![401, 403, 404].includes(c)).sort((a, b) => a - b)[0];
  if (pick !== undefined) return { status: { kind: 'exact', status: pick } };
  return {
    status: { kind: 'client-error' },
    notes: [
      'spec declares no validation-error response for this operation — expecting any 4xx (that silence is itself worth raising with the API owners)',
    ],
  };
}

export function authRejectedExpectation(op: OperationModel): Expectation {
  const codes = op.responses.map((r) => Number(r.status)).filter((n) => Number.isInteger(n));
  const pick = [401, 403].find((c) => codes.includes(c));
  if (pick !== undefined) return { status: { kind: 'exact', status: pick } };
  return {
    status: { kind: 'unauthorized' },
    notes: ['spec declares neither 401 nor 403 for this operation; expecting either'],
  };
}

export function mergeNotes(expect: Expectation, extra: string[]): Expectation {
  if (extra.length === 0) return expect;
  return { ...expect, notes: [...(expect.notes ?? []), ...extra] };
}

export function cloneJson<T extends JsonValue | undefined>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}
