import { defineConfig } from '@playwright/test';

/**
 * Config for the GENERATED suite (tests/generated). API tests only — no
 * browsers needed. Point STS_BASE_URL at the API under test and set
 * STS_AUTH_<SCHEME> env vars for each security scheme.
 */
export default defineConfig({
  testDir: 'tests/generated',
  fullyParallel: true,
  timeout: 15_000,
  reporter: [['list']],
  use: {
    baseURL: process.env['STS_BASE_URL'] ?? 'http://127.0.0.1:4010',
  },
});
