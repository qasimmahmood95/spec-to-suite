import type { Expectation, TestCase } from '../model/types.js';

/**
 * The generated-test header: the reviewer's briefing and the machine
 * interface for `promote`. Line-oriented `@tag value` — no AST needed.
 */

export const HEADER_SENTINEL = 'spec-to-suite ▸ generated test — review before promoting';

const TAG_PAD = 12;

function tagLine(tag: string, value: string): string {
  return ` * @${tag.padEnd(TAG_PAD)} ${value}`;
}

function wrapped(tag: string, text: string): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (cur.length > 0 && cur.length + w.length + 1 > 64) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cur.length === 0 ? w : `${cur} ${w}`;
    }
  }
  if (cur.length > 0) lines.push(cur);
  const first = lines[0] ?? '';
  return [
    tagLine(tag, first),
    ...lines.slice(1).map((l) => ` * ${' '.repeat(TAG_PAD + 2)}${l}`),
  ];
}

export function expectText(e: Expectation): string {
  switch (e.status.kind) {
    case 'exact':
      return `${e.status.status} — declared by the operation`;
    case 'success':
      return 'any 2xx (spec declares no explicit success status)';
    case 'client-error':
      return 'any 4xx (spec declares no validation-error response)';
    case 'unauthorized':
      return '401 or 403 (spec declares neither)';
  }
}

export function renderHeader(
  c: TestCase,
  specHash: string,
  extraTags: Record<string, string> = {},
): string {
  const lines: string[] = ['/**', ` * ${HEADER_SENTINEL}`];
  lines.push(tagLine('case-id', c.id));
  lines.push(tagLine('source', c.source));
  lines.push(tagLine('kind', c.kind));
  lines.push(tagLine('spec-anchor', c.anchor));
  if (c.constraint !== undefined) {
    lines.push(
      tagLine('constraint', `${c.constraint.anchor} · ${c.constraint.keyword}: ${JSON.stringify(c.constraint.value)}`),
    );
  }
  lines.push(tagLine('expect', expectText(c.expect)));
  lines.push(...wrapped('rationale', c.rationale));
  for (const note of c.expect.notes ?? []) lines.push(...wrapped('note', note));
  for (const [tag, value] of Object.entries(extraTags)) lines.push(tagLine(tag, value));
  lines.push(tagLine('spec-hash', specHash));
  lines.push(tagLine('status', 'needs-review'));
  lines.push(' *');
  lines.push(' * Managed by `spec-to-suite promote` — edit the test body freely,');
  lines.push(' * but do not hand-edit @status or the fixme marker.');
  lines.push(' */');
  return lines.join('\n');
}

export function headerTag(blockText: string, tag: string): string | undefined {
  const m = new RegExp(`^\\s*\\*\\s*@${tag}\\s+(.+)$`, 'm').exec(blockText);
  return m?.[1]?.trim();
}

export interface ParsedBlock {
  caseId: string;
  status: string;
  specHash: string | undefined;
  /** Full block text: header comment through the end of the test body. */
  text: string;
}

export interface ParsedGeneratedFile {
  /** Everything before the first block (banner + imports). */
  preamble: string;
  blocks: ParsedBlock[];
}

/**
 * Split a generated spec file into its preamble and per-case blocks. A block
 * starts at the `/**` line whose next line carries the sentinel and runs to
 * the start of the next block (or EOF).
 */
export function parseGeneratedFile(text: string): ParsedGeneratedFile {
  const lines = text.split('\n');
  const starts: number[] = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (lines[i]!.trim() === '/**' && lines[i + 1]!.includes(HEADER_SENTINEL)) {
      starts.push(i);
    }
  }
  const firstStart = starts[0];
  if (firstStart === undefined) return { preamble: text, blocks: [] };
  const preamble = lines.slice(0, firstStart).join('\n');
  const blocks: ParsedBlock[] = [];
  starts.forEach((start, idx) => {
    const end = starts[idx + 1] ?? lines.length;
    const blockText = lines.slice(start, end).join('\n').replace(/\n+$/, '');
    blocks.push({
      caseId: headerTag(blockText, 'case-id') ?? `unknown-${idx}`,
      status: headerTag(blockText, 'status') ?? 'unknown',
      specHash: headerTag(blockText, 'spec-hash'),
      text: blockText,
    });
  });
  return { preamble, blocks };
}

/** Rewrite a block as promoted: flip the fixme marker and update @status. */
export function promoteBlockText(
  blockText: string,
  reviewer: string,
  at: string,
  note?: string,
): string {
  let out = blockText.replace(
    /^(\s*\*\s*@status\s+).*$/m,
    (_m, prefix: string) =>
      `${prefix}promoted\n${` * @${'reviewed-by'.padEnd(TAG_PAD)} ${reviewer}`}\n${` * @${'reviewed-at'.padEnd(TAG_PAD)} ${at}`}${
        note !== undefined ? `\n${` * @${'review-note'.padEnd(TAG_PAD)} ${note}`}` : ''
      }`,
  );
  out = out.replace('test.fixme(', 'test(');
  return out;
}
