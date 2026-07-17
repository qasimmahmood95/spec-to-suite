import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { buildServer, TEST_ENV } from '../demo/server.js';

/**
 * Start the demo API on an ephemeral port and run the generated Playwright
 * suite against it. Used by `pnpm demo:test` and CI. The spawn must be async:
 * the server runs in this process, and a synchronous spawn would block the
 * event loop it serves from.
 */
const app = buildServer();
const baseURL = await app.listen({ port: 0, host: '127.0.0.1' });
console.log(`demo api: ${baseURL}`);

const require = createRequire(import.meta.url);
const cli = require.resolve('@playwright/test/cli');
const code = await new Promise<number>((resolve, reject) => {
  const child = spawn(process.execPath, [cli, 'test'], {
    stdio: 'inherit',
    env: { ...process.env, ...TEST_ENV, STS_BASE_URL: baseURL },
  });
  child.on('error', reject);
  child.on('close', (c) => resolve(c ?? 1));
});

await app.close();
process.exit(code);
