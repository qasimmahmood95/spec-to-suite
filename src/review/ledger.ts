import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseId, DecisionRecord } from '../model/types.js';

/**
 * `.spec-to-suite/decisions.json` is the machine-readable source of truth the
 * regeneration merge consults; REVIEW-LOG.md is the append-only human
 * rendering of the same events and is never parsed back.
 */

const ledgerPath = (outDir: string): string => join(outDir, '.spec-to-suite', 'decisions.json');
const logPath = (outDir: string): string => join(outDir, 'REVIEW-LOG.md');

const LOG_BANNER = `# Review log

Append-only record of review decisions made with \`spec-to-suite promote\`.
Machine-readable source of truth: \`.spec-to-suite/decisions.json\`.
`;

export function readDecisions(outDir: string): DecisionRecord[] {
  const p = ledgerPath(outDir);
  if (!existsSync(p)) return [];
  const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
  return Array.isArray(parsed) ? (parsed as DecisionRecord[]) : [];
}

export function appendDecisions(outDir: string, records: DecisionRecord[]): void {
  if (records.length === 0) return;
  const all = [...readDecisions(outDir), ...records];
  mkdirSync(join(outDir, '.spec-to-suite'), { recursive: true });
  writeFileSync(ledgerPath(outDir), `${JSON.stringify(all, null, 2)}\n`, 'utf8');

  if (!existsSync(logPath(outDir))) writeFileSync(logPath(outDir), LOG_BANNER, 'utf8');
  const lines = records
    .map((r) => {
      const date = r.at.slice(0, 10);
      const note = r.note !== undefined ? ` — "${r.note}"` : '';
      return `- ${date} **${r.action}** \`${r.caseId}\` by ${r.reviewer}${note} (spec ${r.specHash})`;
    })
    .join('\n');
  appendFileSync(logPath(outDir), `${lines}\n`, 'utf8');
}

/** Last decision wins per case. */
export function effectiveStatus(decisions: DecisionRecord[]): Map<CaseId, 'promoted' | 'rejected'> {
  const out = new Map<CaseId, 'promoted' | 'rejected'>();
  for (const d of decisions) {
    out.set(d.caseId, d.action === 'promote' ? 'promoted' : 'rejected');
  }
  return out;
}
