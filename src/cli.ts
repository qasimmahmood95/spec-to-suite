#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { loadSpec, SpecValidationError } from './loader/load.js';
import { buildPlan } from './generate/plan.js';
import { emitPlan } from './emit/emitter.js';
import { promoteCases, rejectCase, scanBlocks, ReviewError } from './review/promote.js';
import { formatReport, runMutationCheck } from './mutate/run.js';
import { proposeCases } from './llm/propose.js';
import { ReplayAdapter } from './llm/replay.js';
import type { LlmAdapter } from './llm/adapter.js';
import type { TestPlan } from './model/types.js';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const program = new Command()
  .name('spec-to-suite')
  .description('OpenAPI 3.1 → reviewable Playwright API test skeletons, with a first-class review gate')
  .version(pkg.version);

program
  .command('generate')
  .argument('<spec>', 'path to an OpenAPI 3.1 spec (yaml or json)')
  .option('-o, --out <dir>', 'output directory', 'tests/generated')
  .option('--llm <mode>', 'llm layer: off | replay | record | live', 'replay')
  .option('--fixtures <dir>', 'LLM fixture directory', 'fixtures/llm')
  .option('--llm-model <model>', 'model for live/record modes', 'claude-opus-4-8')
  .option('--max-cases <n>', 'max cases per operation', '40')
  .action(async (specPath: string, opts: Record<string, string>) => {
    let model;
    try {
      model = loadSpec(specPath);
    } catch (e) {
      if (e instanceof SpecValidationError) fail(e.message);
      throw e;
    }
    const plan = buildPlan(model, {
      toolVersion: pkg.version,
      maxCasesPerOp: Number(opts['maxCases']),
    });
    const deterministicCount = plan.cases.length;

    const extraTags = new Map<string, Record<string, string>>();
    if (opts['llm'] !== 'off') {
      const adapter = await makeAdapter(opts['llm']!, opts['fixtures']!, opts['llmModel']);
      const proposed = await proposeCases(model, adapter);
      plan.cases.push(...proposed.cases);
      plan.warnings.push(...proposed.warnings);
      for (const [id, tags] of proposed.extraTags) extraTags.set(id, tags);
    }

    const report = emitPlan(plan, model, { outDir: opts['out']!, extraTags });

    console.log(`\n${model.meta.title} (${plan.specHash}) → ${opts['out']}`);
    console.log(summarize(plan, deterministicCount));
    if (report.written.length > 0) console.log(`  emitted needs-review: ${report.written.length}`);
    if (report.preservedPromoted.length > 0) console.log(`  preserved promoted:  ${report.preservedPromoted.length}`);
    if (report.suppressedRejected.length > 0) console.log(`  suppressed rejected: ${report.suppressedRejected.length}`);
    for (const id of report.staleReviewed) {
      console.log(`  ⚠ ${id} was reviewed against a different spec version — re-review`);
    }
    for (const id of report.disappearedPromoted) {
      console.log(`  ⚠ ${id} is promoted but no longer derivable from the spec — kept in place, review manually`);
    }
    if (plan.warnings.length > 0) {
      console.log(`\n${plan.warnings.length} warning(s):`);
      for (const w of plan.warnings) console.log(`  - ${w.message} (${w.anchor})`);
    }
    console.log('\nAll new tests are born with test.fixme().');
    console.log('Review them, then: spec-to-suite promote <case-id> [--note "..."]');
  });

program
  .command('list')
  .description('list generated cases and their review status')
  .option('-o, --out <dir>', 'output directory', 'tests/generated')
  .option('--status <status>', 'filter: needs-review | promoted')
  .action((opts: Record<string, string>) => {
    const blocks = scanBlocks(opts['out']!).filter(
      (b) => opts['status'] === undefined || b.status === opts['status'],
    );
    if (blocks.length === 0) {
      console.log('no generated tests found — run `spec-to-suite generate <spec>` first');
      return;
    }
    const width = Math.max(...blocks.map((b) => b.caseId.length));
    for (const b of blocks) {
      const marker = b.status === 'promoted' ? '✓ promoted    ' : '○ needs-review';
      console.log(`${marker}  ${b.caseId.padEnd(width)}  [${b.source}]`);
    }
    const pending = blocks.filter((b) => b.status !== 'promoted').length;
    console.log(`\n${blocks.length} case(s), ${pending} awaiting review`);
  });

program
  .command('promote')
  .description('promote reviewed tests to active (or reject with --reject)')
  .argument('[caseIds...]', 'case ids to promote')
  .option('-o, --out <dir>', 'output directory', 'tests/generated')
  .option('--reviewer <name>', 'reviewer name (default: git config user.name)')
  .option('--note <text>', 'optional note recorded with the promotion')
  .option('--reject', 'reject the case instead (removes it and suppresses regeneration)')
  .option('--reason <text>', 'reason for rejection (required with --reject)')
  .action((caseIds: string[], opts: Record<string, string | boolean>) => {
    const outDir = opts['out'] as string;
    const reviewer = resolveReviewer(opts['reviewer'] as string | undefined);
    try {
      if (opts['reject'] === true) {
        if (caseIds.length !== 1) fail('--reject takes exactly one case id');
        const outcome = rejectCase(outDir, caseIds[0]!, reviewer, (opts['reason'] as string) ?? '');
        console.log(`rejected ${outcome.caseId} — it will not be regenerated`);
        return;
      }
      if (caseIds.length === 0) fail('nothing to promote — pass one or more case ids (see `spec-to-suite list`)');
      const outcomes = promoteCases(outDir, caseIds, reviewer, opts['note'] as string | undefined);
      for (const o of outcomes) console.log(`promoted ${o.caseId} (reviewer: ${reviewer})`);
      console.log('\ndecision logged to REVIEW-LOG.md');
    } catch (e) {
      if (e instanceof ReviewError) fail(e.message);
      throw e;
    }
  });

program
  .command('mutate')
  .description('mutation check: do the PROMOTED tests catch injected regressions?')
  .option('-n, --count <n>', 'number of mutations to sample', '5')
  .option('--seed <n>', 'sampling seed (reproducible)', '42')
  .option('--target <module>', 'mutation target module (exports buildServer + MUTATIONS)', 'demo/server.ts')
  .action(async (opts: Record<string, string>) => {
    const report = await runMutationCheck({
      targetModule: opts['target']!,
      count: Number(opts['count']),
      seed: Number(opts['seed']),
    });
    console.log(`\n${formatReport(report)}`);
    if (report.baselineFailures.length > 0) process.exitCode = 1;
  });

async function makeAdapter(mode: string, fixturesDir: string, model?: string): Promise<LlmAdapter> {
  switch (mode) {
    case 'replay':
      return new ReplayAdapter(fixturesDir);
    case 'live': {
      const { AnthropicAdapter } = await import('./llm/anthropic.js');
      return new AnthropicAdapter(model);
    }
    case 'record': {
      const { RecordingAdapter } = await import('./llm/anthropic.js');
      return new RecordingAdapter(fixturesDir, model);
    }
    default:
      return fail(`unknown --llm mode: ${mode} (use off | replay | record | live)`);
  }
}

function summarize(plan: TestPlan, deterministicCount: number): string {
  const by = (kind: string) => plan.cases.filter((c) => c.kind === kind).length;
  const llm = plan.cases.length - deterministicCount;
  return (
    `  deterministic: ${deterministicCount} ` +
    `(happy-path ${by('happy-path')}, boundary ${by('boundary')}, authz ${by('authz')})` +
    (llm > 0 ? `\n  llm-proposed:  ${llm} (edge ${by('edge')}, negative ${by('negative')})` : '')
  );
}

function resolveReviewer(cli: string | undefined): string {
  if (cli !== undefined && cli.trim() !== '') return cli;
  try {
    const name = execSync('git config user.name', { encoding: 'utf8' }).trim();
    if (name !== '') return name;
  } catch {
    // no git or no config — fall through
  }
  return 'unknown-reviewer';
}

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

program.parseAsync().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
