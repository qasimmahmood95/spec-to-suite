import type { ModelWarning, SpecModel, TestCase, TestPlan } from '../model/types.js';
import { authzCases } from './authz.js';
import { boundaryCases } from './boundary.js';
import { happyCase } from './happy.js';

export interface GenerateOptions {
  toolVersion: string;
  /** Cap on cases per operation (happy + authz always survive). Default 40. */
  maxCasesPerOp?: number;
}

export function buildPlan(model: SpecModel, opts: GenerateOptions): TestPlan {
  const warnings: ModelWarning[] = [...model.warnings];
  const cases: TestCase[] = [];
  const max = opts.maxCasesPerOp ?? 40;

  for (const op of model.operations) {
    if (op.deprecated) {
      warnings.push({
        anchor: op.anchor,
        code: 'other',
        message: `operation ${op.id} is deprecated; no tests generated`,
      });
      continue;
    }

    const happy = happyCase(op, model);
    const authz = authzCases(op, model);
    const boundary = boundaryCases(op, model);
    for (const note of boundary.notes) {
      warnings.push({ anchor: op.anchor, code: 'other', message: `${op.id}: ${note}` });
    }

    const boundaryBudget = Math.max(0, max - 1 - authz.length);
    const kept = boundary.cases.slice(0, boundaryBudget);
    const dropped = boundary.cases.slice(boundaryBudget);
    if (dropped.length > 0) {
      warnings.push({
        anchor: op.anchor,
        code: 'other',
        message: `${op.id}: ${dropped.length} boundary case(s) dropped by the per-operation cap (${max}): ${dropped
          .map((c) => c.id)
          .join(', ')}`,
      });
    }

    cases.push(happy, ...kept, ...authz);
  }

  return {
    toolVersion: opts.toolVersion,
    specHash: model.meta.specHash,
    cases,
    warnings,
  };
}
