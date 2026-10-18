#!/usr/bin/env node
/**
 * 人工全量测试入口（契约 417）。
 *
 * 命令：
 *   npm run test:full                    # 全量（本地默认 3 worker，见 vitest.config.ts）
 *   npm run test:full -- --coverage      # 全量 + 覆盖率
 *   npm run test:full -- <file...>       # 转发文件过滤（此时实际是定向运行）
 *
 * 为什么单独一个入口：`npm test` 仍然是 CI / 发布脚本直接调用的全量命令；
 * 对话内 agent 默认只跑定向用例，确需全量时走本入口，语义更明确、也便于审查。
 * 本脚本只做参数转发，不改变 vitest 语义，不设置任何放行标记。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITEST_BIN = resolve(ROOT, 'node_modules/vitest/vitest.mjs');
const args = process.argv.slice(2);

if (!existsSync(VITEST_BIN)) {
  console.error(`[test:full] 找不到 vitest：${VITEST_BIN}（先运行 npm install）`);
  process.exit(1);
}

if (args.length === 0) {
  console.log('[test:full] 全量测试会启动全部测试文件（近千文件 / 近万用例）。');
  console.log('[test:full] 建议在机器空闲时运行；日常反馈请用定向测试：');
  console.log('[test:full]   npx vitest run <file...> / --changed / --dir <dir> / -t <pattern>');
  console.log('[test:full] 本地默认 3 worker（vitest.config.ts 的 maxWorkers: 40%）。');
} else {
  console.log(`[test:full] 转发参数：${args.join(' ')}`);
  console.log('[test:full] 带文件过滤时实际是定向运行；无过滤时才是全量。');
}

const child = spawn(process.execPath, [VITEST_BIN, 'run', ...args], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});

child.on('error', (err) => {
  console.error(`[test:full] 无法启动 vitest：${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`[test:full] vitest 被信号 ${signal} 终止`);
    const signalNumber = osConstants.signals[signal];
    process.exit(signalNumber ? 128 + signalNumber : 1);
  }
  process.exit(code ?? 1);
});
