import { defineConfig, devices } from '@playwright/test';

const baseURL = `http://localhost:${process.env.PREVIEW_PORT || 3000}`;

export default defineConfig({
  testDir: './platform',
  // The directory also holds vitest files, which Playwright cannot load.
  testMatch: 'desktop.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 900_000,
  reporter: [['list']],
  outputDir: '../test-output/benchmark-results',
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    viewport: { width: 1920, height: 1080 },
    launchOptions: {
      args: ['--enable-precise-memory-info'],
    },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  webServer: {
    // A full desktop run uses a fresh server (and write probe) per suite,
    // but the preview bundle was already built by its first successful step.
    command: process.env.BENCHMARK_PREVIEW_READY === '1' ? 'node scripts/serve.mjs' : 'npm run preview',
    cwd: '..',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
