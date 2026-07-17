import { describe, expect, it } from 'vitest';
import { loadSpec } from '../src/loader/load.js';
import { buildPlan } from '../src/generate/plan.js';
import type { TestCase } from '../src/model/types.js';

const planFor = (fixture: string, maxCasesPerOp?: number) =>
  buildPlan(loadSpec(`test/fixtures/${fixture}`), {
    toolVersion: 'test',
    ...(maxCasesPerOp !== undefined ? { maxCasesPerOp } : {}),
  });

const byId = (cases: TestCase[], id: string): TestCase => {
  const found = cases.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no case ${id}; have:\n${cases.map((c) => c.id).join('\n')}`);
  return found;
};

describe('buildPlan — bookstore-mini', () => {
  const plan = planFor('bookstore-mini.yaml');

  it('is deterministic', () => {
    expect(planFor('bookstore-mini.yaml')).toEqual(plan);
  });

  it('derives a minimal happy path with response schema assertion', () => {
    const happy = byId(plan.cases, 'createBook.happy-path.default');
    expect(happy.request.body).toEqual({ title: 'sample', pages: 1 });
    expect(happy.request.auth).toEqual([{ scheme: 'bearerAuth', credential: 'valid' }]);
    expect(happy.expect.status).toEqual({ kind: 'exact', status: 201 });
    expect(happy.expect.bodySchema).toMatchObject({ kind: 'ref', name: 'Book' });
  });

  it('derives boundary cases mechanically from constraints', () => {
    const ids = plan.cases.filter((c) => c.kind === 'boundary').map((c) => c.id);
    // required omissions first (priority 0), then bounds, lengths, formats…
    expect(ids).toContain('createBook.boundary.body-title-required-omitted');
    expect(ids).toContain('createBook.boundary.body-pages-required-omitted');
    expect(ids).toContain('createBook.boundary.body-genre-enum-invalid');
    expect(ids).toContain('createBook.boundary.body-pages-minimum-below');
    expect(ids).toContain('createBook.boundary.body-pages-maximum-above');
    expect(ids).toContain('createBook.boundary.body-pages-integer-float');
    expect(ids).toContain('createBook.boundary.body-title-maxLength-above');
    expect(ids).toContain('createBook.boundary.body-title-maxLength-at');
    expect(ids).toContain('createBook.boundary.body-additionalProperties-unknown');
    expect(ids).toContain('getBook.boundary.path-bookId-format-invalid');
    expect(ids).toContain('listBooks.boundary.query-limit-minimum-below');
  });

  it('sends the at-limit value and expects success', () => {
    const atMax = byId(plan.cases, 'createBook.boundary.body-title-maxLength-at');
    expect((atMax.request.body as { title: string }).title).toHaveLength(120);
    expect(atMax.expect.status).toEqual({ kind: 'exact', status: 201 });
  });

  it('sends one-past-limit and expects the declared 400', () => {
    const aboveMax = byId(plan.cases, 'createBook.boundary.body-title-maxLength-above');
    expect((aboveMax.request.body as { title: string }).title).toHaveLength(121);
    expect(aboveMax.expect.status).toEqual({ kind: 'exact', status: 400 });
    expect(aboveMax.constraint).toMatchObject({ keyword: 'maxLength', value: 120 });
  });

  it('weakens the expectation with an explicit note when the spec is silent on errors', () => {
    const invalidUuid = byId(plan.cases, 'getBook.boundary.path-bookId-format-invalid');
    // getBook declares only 200 and 404 — no validation-error response
    expect(invalidUuid.expect.status).toEqual({ kind: 'client-error' });
    expect(invalidUuid.expect.notes?.join(' ')).toMatch(/declares no validation-error/);
  });

  it('builds the authz matrix for secured operations only', () => {
    const authz = plan.cases.filter((c) => c.kind === 'authz');
    expect(authz.map((c) => c.id).sort()).toEqual([
      'createBook.authz.anonymous',
      'createBook.authz.invalid-bearerAuth',
    ]);
    const anon = byId(plan.cases, 'createBook.authz.anonymous');
    expect(anon.request.auth).toEqual([]);
    expect(anon.expect.status).toEqual({ kind: 'exact', status: 401 });
  });

  it('respects the per-operation cap and reports drops', () => {
    const capped = planFor('bookstore-mini.yaml', 5);
    const createBookCases = capped.cases.filter((c) => c.operationId === 'createBook');
    expect(createBookCases).toHaveLength(5);
    // happy + authz always survive; boundary is truncated by priority
    expect(createBookCases.some((c) => c.kind === 'happy-path')).toBe(true);
    expect(createBookCases.filter((c) => c.kind === 'authz')).toHaveLength(2);
    expect(capped.warnings.some((w) => w.message.includes('dropped by the per-operation cap'))).toBe(true);
    // required-omitted has top priority and must survive a tight cap
    expect(createBookCases.some((c) => c.id.endsWith('required-omitted'))).toBe(true);
  });

  it('matches the plan snapshot', () => {
    expect(plan).toMatchSnapshot();
  });
});

describe('buildPlan — gnarly shapes', () => {
  const plan = planFor('gnarly.yaml');

  it('treats optional-auth operations as anonymous-allowed', () => {
    const anon = byId(plan.cases, 'post-pets.authz.anonymous-allowed');
    expect(anon.expect.status).toEqual({ kind: 'exact', status: 201 });
  });

  it('survives cyclic schemas by truncating with a note', () => {
    const happy = byId(plan.cases, 'get-categories.happy-path.default');
    expect(happy.expect.bodySchema).toMatchObject({ kind: 'ref', name: 'Category' });
  });

  it('still emits a reviewable happy case when the body is unsupported', () => {
    const upload = byId(plan.cases, 'uploadThing.happy-path.default');
    expect(upload.request.body).toBeUndefined();
    expect(upload.expect.notes?.join(' ')).toMatch(/could not be constructed/);
  });

  it('matches the plan snapshot', () => {
    expect(plan).toMatchSnapshot();
  });
});
