import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Tool tests only. `tests/generated` holds the generated Playwright
    // suite, which vitest must never pick up.
    include: ['test/**/*.test.ts'],
  },
});
