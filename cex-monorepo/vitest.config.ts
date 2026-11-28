import { defineConfig } from 'vitest/config';

/**
 * Coverage gates (Phase 18 step 1): at least 90% on the engine and on money, at least 80% on the gateway's services.
 * Run `npm run coverage`. Projects (what to test) come from vitest.workspace.ts; this file only says what to count.
 *
 * Counted: the code that decides things. Left out: tests and their helpers, entry points that only wire a process
 * together (main.ts, cli.ts), and barrel files that only re-export. Benchmarks and Docker integration tests are
 * not run by the coverage script; the integration suites add to coverage in CI, where Redis and Postgres exist.
 */
export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      reportsDirectory: './coverage',
      reporter: ['text-summary', 'json-summary', 'lcov'],
      include: ['apps/engine/src/**/*.ts', 'packages/money/src/**/*.ts', 'apps/api-gateway/src/services/**/*.ts'],
      exclude: [
        '**/*.test.ts', '**/test-utils/**', '**/*.d.ts',
        'apps/engine/src/main.ts', 'apps/engine/src/cli.ts', 'apps/engine/src/fuzz/cli.ts',
        'apps/engine/src/**/index.ts', 'apps/engine/src/engine/types.ts', 'apps/engine/src/book/types.ts',
      ],
      thresholds: {
        'apps/engine/src/**': { statements: 90, lines: 90, functions: 90, branches: 85 },
        'packages/money/src/**': { statements: 90, lines: 90, functions: 90, branches: 85 },
        'apps/api-gateway/src/services/**': { statements: 80, lines: 80, functions: 80, branches: 75 },
      },
    },
  },
});
