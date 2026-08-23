import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

// 仅供 vitest 使用：service 级单测（BrowserService/ComputerService）运行时需要
// 解析 '@shared' 别名（electron.vite.config.ts 的 alias 对 vitest 不生效）。
// 既有 policy/snapshot 纯函数测试不依赖别名，行为不受影响。
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: { setupFiles: ['test/setup.ts'], testTimeout: 20_000 },
});
