import { describe, expect, it } from 'vitest';
import { formatReport, sampleMutations, type MutationDef } from '../src/mutate/run.js';
import { MUTATIONS } from '../demo/mutations.js';

describe('sampleMutations', () => {
  const pool: MutationDef[] = MUTATIONS;

  it('is deterministic for a given seed', () => {
    const a = sampleMutations(pool, 5, 42);
    const b = sampleMutations(pool, 5, 42);
    expect(a.map((m) => m.id)).toEqual(b.map((m) => m.id));
  });

  it('samples without replacement and respects the count', () => {
    const picked = sampleMutations(pool, 5, 7);
    expect(picked).toHaveLength(5);
    expect(new Set(picked.map((m) => m.id)).size).toBe(5);
  });

  it('different seeds give different orderings', () => {
    const a = sampleMutations(pool, pool.length, 1).map((m) => m.id);
    const b = sampleMutations(pool, pool.length, 2).map((m) => m.id);
    expect(a).not.toEqual(b);
  });

  it('caps at the pool size', () => {
    expect(sampleMutations(pool, 999, 42)).toHaveLength(pool.length);
  });
});

describe('formatReport', () => {
  it('refuses to score anything when no promoted tests ran', () => {
    const out = formatReport({ executedTests: 0, baselineFailures: [], outcomes: [] });
    expect(out).toContain('no promoted tests ran');
  });

  it('reports a broken baseline instead of a kill rate', () => {
    const out = formatReport({
      executedTests: 3,
      baselineFailures: ['GET /books — happy path'],
      outcomes: [],
    });
    expect(out).toContain('baseline run FAILED');
    expect(out).not.toContain('kill rate');
  });

  it('renders caught and missed mutations with the kill rate', () => {
    const out = formatReport({
      executedTests: 5,
      baselineFailures: [],
      outcomes: [
        { id: 'a', description: 'breaks A', caught: true, failedTests: ['test one'] },
        { id: 'b', description: 'breaks B', caught: false, failedTests: [] },
      ],
    });
    expect(out).toContain('CAUGHT  a');
    expect(out).toContain('↳ failed: test one');
    expect(out).toContain('MISSED  b');
    expect(out).toContain('kill rate: 1/2');
    expect(out).toContain('missed mutations mean no promoted test asserts that behavior');
  });
});
