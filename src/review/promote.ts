import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionRecord } from '../model/types.js';
import { headerTag, parseGeneratedFile, promoteBlockText, type ParsedBlock } from '../emit/header.js';
import { appendDecisions } from './ledger.js';

export interface LocatedBlock extends ParsedBlock {
  file: string;
  source: string;
  title: string | undefined;
}

/** Every generated case block under outDir (deterministic + llm-proposed). */
export function scanBlocks(outDir: string): LocatedBlock[] {
  const out: LocatedBlock[] = [];
  for (const dir of ['deterministic', 'llm-proposed']) {
    const abs = join(outDir, dir);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs).sort()) {
      const file = join(abs, entry);
      if (!entry.endsWith('.ts') || !statSync(file).isFile()) continue;
      const parsed = parseGeneratedFile(readFileSync(file, 'utf8'));
      for (const b of parsed.blocks) {
        const titleMatch = /test(?:\.fixme)?\(("[^\n]*?"),/.exec(b.text);
        out.push({
          ...b,
          file,
          source: headerTag(b.text, 'source') ?? 'unknown',
          title: titleMatch?.[1] !== undefined ? JSON.parse(titleMatch[1]) as string : undefined,
        });
      }
    }
  }
  return out;
}

export interface ReviewOutcome {
  caseId: string;
  file: string;
  action: 'promote' | 'reject';
}

export class ReviewError extends Error {}

export function promoteCases(
  outDir: string,
  caseIds: string[],
  reviewer: string,
  note?: string,
): ReviewOutcome[] {
  const blocks = scanBlocks(outDir);
  const at = new Date().toISOString();
  const outcomes: ReviewOutcome[] = [];
  const decisions: DecisionRecord[] = [];

  for (const caseId of caseIds) {
    const block = blocks.find((b) => b.caseId === caseId);
    if (block === undefined) {
      throw new ReviewError(`no generated test with case-id \`${caseId}\` under ${outDir}`);
    }
    if (block.status === 'promoted') {
      throw new ReviewError(`\`${caseId}\` is already promoted`);
    }
    const fileText = readFileSync(block.file, 'utf8');
    const promoted = promoteBlockText(block.text, reviewer, at, note);
    writeFileSync(block.file, fileText.replace(block.text, promoted), 'utf8');
    decisions.push({
      caseId,
      action: 'promote',
      reviewer,
      at,
      specHash: block.specHash ?? 'unknown',
      ...(note !== undefined ? { note } : {}),
    });
    outcomes.push({ caseId, file: block.file, action: 'promote' });
  }

  appendDecisions(outDir, decisions);
  return outcomes;
}

export function rejectCase(
  outDir: string,
  caseId: string,
  reviewer: string,
  reason: string,
): ReviewOutcome {
  if (reason.trim().length === 0) {
    throw new ReviewError('rejections must carry a --reason; they suppress the case forever');
  }
  const blocks = scanBlocks(outDir);
  const block = blocks.find((b) => b.caseId === caseId);
  if (block === undefined) {
    throw new ReviewError(`no generated test with case-id \`${caseId}\` under ${outDir}`);
  }
  const fileText = readFileSync(block.file, 'utf8');
  const next = fileText.replace(block.text, '').replace(/\n{3,}/g, '\n\n');
  writeFileSync(block.file, next, 'utf8');
  appendDecisions(outDir, [
    {
      caseId,
      action: 'reject',
      reviewer,
      at: new Date().toISOString(),
      specHash: block.specHash ?? 'unknown',
      note: reason,
    },
  ]);
  return { caseId, file: block.file, action: 'reject' };
}
