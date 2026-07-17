import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/**
 * The mutation check: rebuild the target mock server with one behavioral
 * mutation at a time, run the generated Playwright suite against it, and
 * report which mutations any PROMOTED test caught. Promoted tests are simply
 * the ones that actually run — everything unreviewed is still test.fixme()
 * and cannot take credit.
 */

export interface MutationDef {
  id: string;
  description: string;
}

interface MutableServer {
  listen(opts: { port: number; host: string }): Promise<string>;
  close(): Promise<void>;
}

/** Contract a mutation target module must export (the bundled demo does). */
export interface MutableTarget {
  buildServer(opts: { mutation?: string }): MutableServer;
  MUTATIONS: MutationDef[];
  TEST_ENV?: Record<string, string>;
}

export interface MutationOutcome {
  id: string;
  description: string;
  caught: boolean;
  failedTests: string[];
}

export interface MutationReport {
  executedTests: number;
  baselineFailures: string[];
  outcomes: MutationOutcome[];
}

export interface MutateOptions {
  targetModule: string;
  count: number;
  seed: number;
  /** Extra env passed to the Playwright child (e.g. cwd-dependent config). */
  env?: Record<string, string>;
}

export async function loadTarget(targetModule: string): Promise<MutableTarget> {
  const mod = (await import(pathToFileURL(resolve(targetModule)).href)) as Partial<MutableTarget>;
  if (typeof mod.buildServer !== 'function' || !Array.isArray(mod.MUTATIONS)) {
    throw new Error(
      `${targetModule} is not a mutation target: it must export buildServer(opts) and MUTATIONS`,
    );
  }
  return mod as MutableTarget;
}

/** Deterministic PRNG so `mutate --seed` is reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sampleMutations(all: MutationDef[], count: number, seed: number): MutationDef[] {
  const rand = mulberry32(seed);
  const pool = [...all];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, Math.min(count, pool.length));
}

interface PlaywrightRun {
  executed: number;
  failures: string[];
}

interface JsonSpec {
  title: string;
  ok: boolean;
  tests?: Array<{ results?: Array<{ status?: string }> }>;
}
interface JsonSuite {
  title?: string;
  suites?: JsonSuite[];
  specs?: JsonSpec[];
}

function collectSpecs(suite: JsonSuite, out: JsonSpec[]): void {
  for (const s of suite.specs ?? []) out.push(s);
  for (const child of suite.suites ?? []) collectSpecs(child, out);
}

/**
 * Async spawn is load-bearing here: the mutated server runs IN-PROCESS, so a
 * synchronous spawn would block the event loop and every request would hang.
 */
export function runPlaywright(env: Record<string, string>): Promise<PlaywrightRun> {
  const require = createRequire(import.meta.url);
  const cli = require.resolve('@playwright/test/cli');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cli, 'test', '--reporter=json'], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', () => {
      const jsonStart = stdout.indexOf('{');
      if (jsonStart < 0) {
        reject(new Error(`playwright produced no JSON report; stderr:\n${stderr.slice(0, 2000)}`));
        return;
      }
      const report = JSON.parse(stdout.slice(jsonStart)) as { suites?: JsonSuite[] };
      const specs: JsonSpec[] = [];
      for (const s of report.suites ?? []) collectSpecs(s, specs);
      const executedSpecs = specs.filter((s) =>
        (s.tests ?? []).some((t) =>
          (t.results ?? []).some((r) => r.status !== undefined && r.status !== 'skipped'),
        ),
      );
      resolvePromise({
        executed: executedSpecs.length,
        failures: executedSpecs.filter((s) => !s.ok).map((s) => s.title),
      });
    });
  });
}

export async function runMutationCheck(opts: MutateOptions): Promise<MutationReport> {
  const target = await loadTarget(opts.targetModule);
  const env = { ...(target.TEST_ENV ?? {}), ...(opts.env ?? {}) };

  const withServer = async <T>(
    mutation: string | undefined,
    fn: (baseURL: string) => Promise<T>,
  ): Promise<T> => {
    const server = target.buildServer(mutation !== undefined ? { mutation } : {});
    const addr = await server.listen({ port: 0, host: '127.0.0.1' });
    try {
      return await fn(addr);
    } finally {
      await server.close();
    }
  };

  // Baseline: promoted tests must pass against the unmutated server,
  // otherwise "caught" would be meaningless noise.
  const baseline = await withServer(undefined, (baseURL) =>
    runPlaywright({ ...env, STS_BASE_URL: baseURL }),
  );
  if (baseline.executed === 0 || baseline.failures.length > 0) {
    return { executedTests: baseline.executed, baselineFailures: baseline.failures, outcomes: [] };
  }

  const picked = sampleMutations(target.MUTATIONS, opts.count, opts.seed);
  const outcomes: MutationOutcome[] = [];
  for (const m of picked) {
    const run = await withServer(m.id, (baseURL) => runPlaywright({ ...env, STS_BASE_URL: baseURL }));
    outcomes.push({
      id: m.id,
      description: m.description,
      caught: run.failures.length > 0,
      failedTests: run.failures,
    });
  }
  return { executedTests: baseline.executed, baselineFailures: [], outcomes };
}

export function formatReport(report: MutationReport): string {
  const lines: string[] = [];
  if (report.executedTests === 0) {
    lines.push('no promoted tests ran — promote some reviewed tests first (`spec-to-suite list`)');
    return lines.join('\n');
  }
  if (report.baselineFailures.length > 0) {
    lines.push(`baseline run FAILED against the unmutated server — fix these before measuring anything:`);
    for (const f of report.baselineFailures) lines.push(`  ✗ ${f}`);
    return lines.join('\n');
  }
  lines.push(`${report.executedTests} promoted test(s) ran against ${report.outcomes.length} mutation(s):`);
  lines.push('');
  for (const o of report.outcomes) {
    if (o.caught) {
      lines.push(`  CAUGHT  ${o.id} — ${o.description}`);
      for (const t of o.failedTests) lines.push(`          ↳ failed: ${t}`);
    } else {
      lines.push(`  MISSED  ${o.id} — ${o.description}`);
    }
  }
  const caught = report.outcomes.filter((o) => o.caught).length;
  lines.push('');
  lines.push(`kill rate: ${caught}/${report.outcomes.length}`);
  if (caught < report.outcomes.length) {
    lines.push('missed mutations mean no promoted test asserts that behavior — review more cases or add your own.');
  }
  return lines.join('\n');
}
