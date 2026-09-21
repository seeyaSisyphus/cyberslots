import { resolve } from 'node:path';

import { defineConfig } from 'vitest/config';

// 仅供 vitest 使用：service 级单测（BrowserService/ComputerService）运行时需要
// 解析 '@shared' 别名（electron.vite.config.ts 的 alias 对 vitest 不生效）。
// 既有 policy/snapshot 纯函数测试不依赖别名，行为不受影响。
//
// '@test' 指向仓库根 test/：`vi.mock` 的工厂里只能用动态 import（工厂被提升到
// 文件顶部，顶层 import 拿不到），而各测试文件的目录深度不一（mobile/src/components
// vs mobile/src/components/cron），写相对路径会随深度变化。别名让 40 余处工厂写法
// 完全一致。仅测试期生效，不影响生产构建。
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared'), '@test': resolve('test') } },
  test: {
    // setup.ts：React act 标志（全局，node 环境无害）；
    // setup-dom.ts：jsdom 缺失 API 补丁（仅在 DOM 环境生效，node 环境自动跳过）。
    setupFiles: ['test/setup.ts', 'test/setup-dom.ts'],
    testTimeout: 20_000,
  },
});
