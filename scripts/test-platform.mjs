#!/usr/bin/env node
/**
 * test-platform.mjs — Windows / Linux / macOS 跨平台定向测试的**唯一清单**。
 *
 * 为什么单独一条入口：CI 的全量 lane 只在 windows-latest 跑（依赖树里是 win32 预编译原生包，
 * 且全量里有一批真 git / 墙钟用例；本地全量按受控入口 `npm run test:full` 执行），但本批把
 * 路径身份、进程树、开发启动器与桌面自启动拆成了平台叶子 + 消费者，这些语义必须**在三个 OS 上**验。
 * 清单只在这里写一次：新增平台叶子时改这里，CI 的 platform job 与本地 `npm run test:platform`
 * 读的是同一份，不存在「CI 跑 A、本地跑 B」。
 *
 * 纪律：
 *   · 只跑清单内的文件，不做目录扫描 —— 清单外的测试由全量套件负责；
 *   · 直接 spawn Node 跑 vitest 的真实 JS 入口（不依赖 .bin shim / PATH / shell），
 *     与 devLauncher 的 `shell:false` 口径一致（契约 408）；
 *   · 额外参数（如 `--reporter=json --outputFile=...`）原样透传给 vitest，便于对账。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectExecution } from './module-main.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * 平台叶子与消费者回归清单（唯一真源）。
 *
 * 分组只为可读；执行顺序不承载语义（vitest 自己调度 worker）。清单内每个文件
 * 都必须真实存在 —— test/platformArchitecture.contract.test.ts 会逐条核对。
 */
export const PLATFORM_TEST_FILES = [
  // 开发 / 打包入口（Windows 与 Linux 共用同一条 node 链路；lock-guard 决定探哪个产物目录）
  'test/devLauncher.test.ts',
  'test/packTarget.test.ts',
  'test/lockGuard.test.ts',
  // 路径词法 / 物理身份
  'src/main/util/pathFlavor.test.ts',
  'src/main/util/pathIdentity.test.ts',
  // 路径身份消费者：工作区 / 远程文件 / 变更追踪 / 工作树归属
  'src/main/workspace/workspacePaths.test.ts',
  'src/main/remote/remoteFs.test.ts',
  'src/main/engine/changeTracker.test.ts',
  'src/main/engine/changeTracker.emptyScope.test.ts',
  'src/main/engine/changeTracker.pathIdentity.test.ts',
  'src/main/worktree/WorktreeService.test.ts',
  'src/main/worktree/WorktreeOwnership.test.ts',
  // 多根文件解析 / 上传准入 / 会话自管产物（HEAD 收口的路径身份消费者）
  'src/main/fs/fsService.resolve.test.ts',
  'src/main/browser/uploadPath.test.ts',
  'src/main/engine/SessionManager.artifacts.test.ts',
  'src/main/engine/SessionManager.changesDigest.test.ts',
  // 技能 / 斜杠命令的目录解析
  'src/main/extension/skillProjector.test.ts',
  'src/main/extension/skillService.proposal.test.ts',
  'src/main/slash/slashService.workspaceFacts.test.ts',
  'src/main/slash/slashService.route.test.ts',
  'src/main/slash/slashService.multiRoot.test.ts',
  // 引擎侧平台面：codec / Claude / npm / CLI 升级
  'src/main/engine/codec/dshCodec.test.ts',
  'src/main/engine/claude/ClaudeAdapter.pathIdentity.test.ts',
  'src/main/engine/npmGlobal.test.ts',
  'src/main/platform/npmExecutable.test.ts',
  'src/main/platform/processEnv.test.ts',
  'src/main/platform/cliExecutable.test.ts',
  'src/main/engine/pi/resolvePi.spawn.test.ts',
  'src/main/engine/engineCliUpdate.test.ts',
  // omp 子代理转录（路径与平台无关的纯逻辑回归）
  'src/main/engine/omp/subagentTranscript.test.ts',
  // 文件监听
  'src/main/fs/fileWatcher.test.ts',
  'src/main/fs/browse.test.ts',
  // 定时任务 / 数据目录 / 路径重写
  'src/main/cron/CronService.pathIdentity.test.ts',
  'src/main/config/dataDir.pathIdentity.test.ts',
  'src/main/config/pathRebase.test.ts',
  'src/main/trust/trustService.pathIdentity.test.ts',
  // 进程树 / shell / 终端 / 系统 Node / 杀树 / 登录壳 PATH
  'src/main/platform/processTree.test.ts',
  'src/main/platform/processIdentity.test.ts',
  'src/main/platform/processOwnership.test.ts',
  'src/main/orphanSweep.test.ts',
  'src/main/remote/lanRelayReclaim.test.ts',
  'src/main/computer/ComputerHost.test.ts',
  'src/main/computer/ComputerService.test.ts',
  'src/main/webbrowser/chromeImport.test.ts',
  'src/main/platform/shellProfile.test.ts',
  'src/main/platform/loginShellPath.test.ts',
  'src/main/engine/systemNode.test.ts',
  'src/main/engine/killTree.test.ts',
  'src/main/terminal/TerminalService.test.ts',
  // 开机自启：门面 / Linux XDG / macOS LaunchAgent / Windows 后端走真实 IPC
  'src/main/platform/autostart.test.ts',
  'src/main/platform/linuxAutostart.test.ts',
  'src/main/platform/darwinAutostart.test.ts',
  'src/main/platform/xdgDesktopEntry.test.ts',
  'src/main/platform/autostart.ipc.test.ts',
  // 桌面原生菜单 / 关窗退出流 / 窗口控制安全区 / Finder 快速操作
  'src/main/platform/contextMenuDarwin.test.ts',
  'src/main/appMenu.test.ts',
  'src/main/quitFlow.test.ts',
  'src/main/windowTheme.test.ts',
  'src/renderer/src/styles/wcoSafeArea.test.ts',
  // 清单与接线自身的结构契约（防止没人守 platform lane 的接线）
  'test/platformArchitecture.contract.test.ts',
];

/** vitest 的真实 JS 入口：从已安装包的 package.json 派生，不碰 .bin shim / PATH。 */
function resolveVitestEntry() {
  const require = createRequire(import.meta.url);
  const pkg = require.resolve('vitest/package.json');
  const entry = join(dirname(pkg), 'vitest.mjs');
  if (!existsSync(entry)) throw new Error(`vitest 真实入口不存在：${entry}`);
  return entry;
}

function run() {
  const extraArgs = process.argv.slice(2);
  const missing = PLATFORM_TEST_FILES.filter((file) => !existsSync(join(ROOT, file)));
  if (missing.length) {
    console.error('[platform] 清单引用了不存在的测试文件：');
    for (const file of missing) console.error('  ✗ ' + file);
    process.exit(1);
  }
  const result = spawnSync(process.execPath, [resolveVitestEntry(), 'run', ...PLATFORM_TEST_FILES, ...extraArgs], {
    cwd: ROOT,
    shell: false,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[platform] vitest 无法启动：${result.error.message}`);
    process.exit(1);
  }
  // 被信号打断时 status 为 null：按失败传播，绝不能当成绿。
  process.exit(result.status ?? 1);
}

// 仅在作为脚本入口时执行；被契约测试 import 取清单时不跑测试。
// 判定走 module-main：symlink / junction 启动时 argv[1] 是链接路径而 import.meta.url 是
// 真实路径，字符串相等会让 runner 静默 no-op（exit 0、一个用例都没跑）。
if (isDirectExecution(import.meta.url)) {
  run();
}
