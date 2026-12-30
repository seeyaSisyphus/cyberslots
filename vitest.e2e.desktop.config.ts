import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@test': resolve('test'),
      '@shared-ui': resolve('src/shared-ui'),
    },
    dedupe: ['react', 'react-dom', 'lucide-react'],
  },
  test: {
    include: ['test/e2e/scenarios/**/*.scenario.ts'],
    exclude: [
      'test/e2e/scenarios/session.scenario.ts',
      'test/e2e/scenarios/isolation.scenario.ts',
      'test/e2e/scenarios/layout.scenario.ts',
      'test/e2e/scenarios/terminal.scenario.ts',
      'test/e2e/scenarios/visualMatrix.scenario.ts',
      'test/e2e/scenarios/multirootWorktree.scenario.ts',
      'test/e2e/scenarios/mobilePrompts.scenario.ts',
      'test/e2e/scenarios/mobilePages.scenario.ts',
    ],
    globalSetup: ['test/e2e/globalSetup.ts'],
    setupFiles: ['test/e2e/setup.evidence.ts'],
    environment: 'node',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
    disableConsoleIntercept: true,
  },
});
