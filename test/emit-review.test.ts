import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSpec } from '../src/loader/load.js';
import { buildPlan } from '../src/generate/plan.js';
import { emitPlan } from '../src/emit/emitter.js';
import { parseGeneratedFile } from '../src/emit/header.js';
import { promoteCases, rejectCase, scanBlocks, ReviewError } from '../src/review/promote.js';
import { readDecisions } from '../src/review/ledger.js';

const model = loadSpec('test/fixtures/bookstore-mini.yaml');
const plan = buildPlan(model, { toolVersion: '0.0.0-test' });

let outDir: string;
beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), 'sts-'));
  emitPlan(plan, model, { outDir });
});
afterEach(() => rmSync(outDir, { recursive: true, force: true }));

const booksFile = () => readFileSync(join(outDir, 'deterministic', 'books.spec.ts'), 'utf8');

describe('emitPlan', () => {
  it('emits one block per case, all born fixme', () => {
    const parsed = parseGeneratedFile(booksFile());
    expect(parsed.blocks).toHaveLength(plan.cases.length);
    for (const b of parsed.blocks) {
      expect(b.status).toBe('needs-review');
      expect(b.text).toContain('test.fixme(');
      expect(b.text).not.toMatch(/^test\(/m);
    }
  });

  it('emits support files with zod schemas for reachable components', () => {
    const schemas = readFileSync(join(outDir, 'support', 'schemas.ts'), 'utf8');
    expect(schemas).toContain('export const Book =');
    expect(schemas).toContain('z.uuid()');
    // NewBook is request-side only — response assertions never reference it
    expect(schemas).not.toContain('NewBook');
    const auth = readFileSync(join(outDir, 'support', 'auth.ts'), 'utf8');
    expect(auth).toContain("case \"bearerAuth\":");
    expect(auth).toContain("case \"apiKeyAuth\":");
  });

  it('is a zero-diff operation on an unchanged spec', () => {
    const before = booksFile();
    emitPlan(plan, model, { outDir });
    expect(booksFile()).toBe(before);
  });

  it('matches the generated file snapshot', () => {
    expect(booksFile()).toMatchSnapshot();
    expect(readFileSync(join(outDir, 'support', 'schemas.ts'), 'utf8')).toMatchSnapshot();
  });
});

describe('promote / reject / regenerate merge', () => {
  const caseId = 'createBook.boundary.body-title-maxLength-above';

  it('promote flips fixme → active and records the decision', () => {
    promoteCases(outDir, [caseId], 'ada', 'boundary is real');
    const parsed = parseGeneratedFile(booksFile());
    const block = parsed.blocks.find((b) => b.caseId === caseId);
    expect(block?.status).toBe('promoted');
    expect(block?.text).toMatch(/@reviewed-by\s+ada/);
    expect(block?.text).toContain('test("POST /books');
    expect(block?.text).not.toContain('test.fixme(');

    const decisions = readDecisions(outDir);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ caseId, action: 'promote', reviewer: 'ada', specHash: plan.specHash });
    expect(readFileSync(join(outDir, 'REVIEW-LOG.md'), 'utf8')).toContain(caseId);
  });

  it('regeneration preserves promoted blocks, including human edits', () => {
    promoteCases(outDir, [caseId], 'ada');
    // reviewer edits the promoted test body by hand
    const file = booksFile();
    const block = parseGeneratedFile(file).blocks.find((b) => b.caseId === caseId);
    expect(block).toBeDefined();
    const editedBlock = block!.text.replace(/\}\);\s*$/, '  // human-edit-marker\n});');
    writeFileSync(join(outDir, 'deterministic', 'books.spec.ts'), file.replace(block!.text, editedBlock), 'utf8');

    emitPlan(plan, model, { outDir });
    const after = booksFile();
    expect(after).toContain('human-edit-marker');
    const preserved = parseGeneratedFile(after).blocks.find((b) => b.caseId === caseId);
    expect(preserved?.status).toBe('promoted');
  });

  it('rejected cases are removed and never resurrected', () => {
    rejectCase(outDir, caseId, 'ada', 'duplicate of another case');
    expect(booksFile()).not.toContain(caseId);

    emitPlan(plan, model, { outDir });
    expect(booksFile()).not.toContain(caseId);
    const decisions = readDecisions(outDir);
    expect(decisions[0]).toMatchObject({ action: 'reject', note: 'duplicate of another case' });
  });

  it('refuses rejection without a reason and double promotion', () => {
    expect(() => rejectCase(outDir, caseId, 'ada', '  ')).toThrow(ReviewError);
    promoteCases(outDir, [caseId], 'ada');
    expect(() => promoteCases(outDir, [caseId], 'ada')).toThrow(/already promoted/);
    expect(() => promoteCases(outDir, ['nope.happy-path.default'], 'ada')).toThrow(/no generated test/);
  });

  it('scanBlocks reports every case with status', () => {
    promoteCases(outDir, [caseId], 'ada');
    const blocks = scanBlocks(outDir);
    expect(blocks.length).toBe(plan.cases.length);
    expect(blocks.filter((b) => b.status === 'promoted')).toHaveLength(1);
    expect(existsSync(join(outDir, '.spec-to-suite', 'plan.json'))).toBe(true);
  });
});
