import { defineConfig } from 'playwright/test';
import { ORIGIN, statePath } from './config.mjs';

/** Tests on the real Spotify player (npm run e2e): see README. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.mjs',
  outputDir: statePath('results'),
  globalSetup: './setup.mjs',
  // One account, one player: one test at a time.
  workers: 1,
  fullyParallel: false,
  // Spotify may slow requests down, and completing an episode takes a while.
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  webServer: {
    command: 'npx vite --host 127.0.0.1 --port 4200 --strictPort',
    cwd: '..',
    url: ORIGIN,
    reuseExistingServer: true,
  },
});
