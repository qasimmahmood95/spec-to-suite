import type {
  JsonValue,
  OperationModel,
  SecurityRequirement,
  SpecModel,
  TestCase,
} from '../model/types.js';
import { exemplarValue } from './values.js';
import {
  authRejectedExpectation,
  baseRequest,
  caseId,
  mergeNotes,
  slugify,
  successExpectation,
  titleOf,
} from './shared.js';

/**
 * Authz matrix rows for one operation. Mechanical rows only:
 *   - anonymous vs a secured op        → rejected
 *   - tampered credential              → rejected
 *   - each OR alternative beyond [0]   → accepted (alternative [0] is the happy path)
 *   - anonymous vs optional-auth op    → accepted
 * Scope/role semantics are NOT derivable from a spec; oauth2 scoped ops get a
 * TODO(reviewer) case that intentionally cannot pass unedited.
 */
export function authzCases(op: OperationModel, model: SpecModel): TestCase[] {
  if (op.security.length === 0) return [];

  const supported = (alt: SecurityRequirement): boolean =>
    alt.schemes.length > 0 &&
    alt.schemes.every((s) => {
      const scheme = model.securitySchemes[s.scheme];
      return scheme !== undefined && scheme.type !== 'unsupported';
    });

  const securedAlts = op.security.filter(supported);
  const anonymousAllowed = op.security.some((alt) => alt.schemes.length === 0);
  if (securedAlts.length === 0) return [];

  const notes: string[] = [];
  const base = baseRequest(op, model, notes);
  let body: JsonValue | undefined;
  if (op.requestBody !== undefined && op.requestBody.schema.kind !== 'unsupported') {
    body = exemplarValue(op.requestBody.schema, { schemas: model.schemas, notes: [] });
  }
  const request = (auth: TestCase['request']['auth']): TestCase['request'] => ({
    pathParams: { ...base.pathParams },
    query: { ...base.query },
    headers: { ...base.headers },
    auth,
    ...(body !== undefined ? { body } : {}),
  });

  const cases: TestCase[] = [];
  const make = (
    slug: string,
    detail: string,
    rationale: string,
    auth: TestCase['request']['auth'],
    expect: TestCase['expect'],
  ): TestCase => ({
    id: caseId(op.id, 'authz', slugify(slug)),
    operationId: op.id,
    source: 'deterministic',
    kind: 'authz',
    title: titleOf(op, detail),
    rationale,
    anchor: op.anchor,
    request: request(auth),
    expect: mergeNotes(expect, notes),
  });

  if (anonymousAllowed) {
    cases.push(
      make(
        'anonymous-allowed',
        'anonymous access is declared allowed',
        'The spec lists an empty security requirement, so an unauthenticated request must succeed.',
        [],
        successExpectation(op),
      ),
    );
  } else {
    cases.push(
      make(
        'anonymous',
        'anonymous request is rejected',
        'The operation declares required security; an otherwise-valid request with no credentials must be rejected.',
        [],
        authRejectedExpectation(op),
      ),
    );
  }

  const seenSchemes = new Set<string>();
  for (const alt of securedAlts) {
    for (const s of alt.schemes) {
      if (seenSchemes.has(s.scheme)) continue;
      seenSchemes.add(s.scheme);
      cases.push(
        make(
          `invalid-${s.scheme}`,
          `tampered ${s.scheme} credential is rejected`,
          `An otherwise-valid request carrying a syntactically plausible but unaccepted \`${s.scheme}\` credential must be rejected.`,
          [{ scheme: s.scheme, credential: 'invalid' }],
          authRejectedExpectation(op),
        ),
      );
    }
  }

  securedAlts.slice(1).forEach((alt, i) => {
    const names = alt.schemes.map((s) => s.scheme);
    cases.push(
      make(
        `valid-alt-${i + 1}-${names.join('-')}`,
        `alternative credentials (${names.join(' + ')}) are accepted`,
        `The spec allows several security alternatives; the happy path uses the first, this verifies alternative ${i + 1} also grants access.`,
        alt.schemes.map((s) => ({ scheme: s.scheme, credential: 'valid' as const })),
        successExpectation(op),
      ),
    );
  });

  for (const alt of securedAlts) {
    for (const s of alt.schemes) {
      const scheme = model.securitySchemes[s.scheme];
      if (scheme?.type === 'oauth2' && s.scopes.length > 0) {
        cases.push(
          make(
            `insufficient-scope-${s.scheme}`,
            `scope-limited ${s.scheme} token is rejected (TODO: reviewer must supply the token)`,
            `The operation requires scopes [${s.scopes.join(', ')}]. A spec cannot express which principals lack them, so this case is a reviewer TODO.`,
            [{ scheme: s.scheme, credential: 'valid' }],
            mergeNotes(authRejectedExpectation(op), [
              'TODO(reviewer): as generated this sends the fully-scoped token and WILL fail if promoted unedited — replace the credential with a scope-limited token first',
            ]),
          ),
        );
      }
    }
  }

  return cases;
}
