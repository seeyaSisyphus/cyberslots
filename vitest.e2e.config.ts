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
    globalSetup: ['test/e2e/globalSetup.ts'],
    environment: 'node',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
    disableConsoleIntercept: true,
    fakeTimers: {
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'],
    },
  },
});
