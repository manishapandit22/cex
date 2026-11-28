import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests need the whole stack: Postgres, Redis, the engine, db-worker, gateway and ws-server
 * (docker compose -f docker-compose.dev.yml up -d, then the apps), plus the web app, which this config starts.
 * Run with: npx playwright install chromium && npm run e2e -w @cex/web
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  retries: 0,
  use: { baseURL: process.env.WEB_URL ?? 'http://localhost:3000', trace: 'retain-on-failure' },
  // Start the dev server unless one is already running somewhere else (WEB_URL).
  ...(process.env.WEB_URL ? {} : { webServer: { command: 'npm run dev', url: 'http://localhost:3000', reuseExistingServer: true, timeout: 120_000 } }),
});
