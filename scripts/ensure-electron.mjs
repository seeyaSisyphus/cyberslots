#!/usr/bin/env node
/**
 * ensure-electron — 补齐 Electron 运行时二进制（Electron 42+ 惰性下载适配）。
 *
 * 背景（Electron 42 破坏性变更）：
 *   出于供应链安全（RFC #22），`electron` 包**取消了 postinstall**，改为「首次运行
 *   其 bin 脚本时惰性下载」。因此 `npm install` 之后 node_modules/electron/ 下
 *   **既没有 dist/ 也没有 path.txt**。
 *
 *   本工程有两处依赖这两样东西，缺失时会直接炸：
 *     ① `electron-vite dev` / `preview`：electron-vite 的 getElectronPath() 读
 *        path.txt，读不到就 `throw new Error('Electron uninstall')`
 *        （electron-vite 2.3.0 与 5.0.0 该逻辑完全相同，升级工具链并不能绕过）；
 *     ② `scripts/dist.mjs`：electronDistArgs() 以 dist/electron.exe 是否存在决定
 *        是否传 `--config.electronDist`，缺了会退回镜像下载 115MB zip。
 *
 * 本脚本做的事就是**把被取消的 postinstall 语义显式补回来**（幂等）：
 *   - 已装好（dist/<platformPath> 存在且 path.txt 内容匹配、dist/version 与包版本
 *     一致）→ 立即退出，零网络；
 *   - 否则调用 electron 包自带的 install.js（Electron 官方指定的按需下载入口，
 *     与原 postinstall 是同一份代码）补齐。
 *
 * 镜像：install.js 经 @electron/get 解析下载地址，后者依次读
 * `npm_config_electron_mirror`（.npmrc 的 electron_mirror）、`ELECTRON_MIRROR`
 * 环境变量。此处显式兜一层 ELECTRON_MIRROR，保证不经 npm 直接跑本脚本
 * （如 dist.mjs 子进程）时仍走镜像，不回落 GitHub。
 *
 * 用法：
 *   node scripts/ensure-electron.mjs            # 幂等补齐（已装好则秒退）
 *   node scripts/ensure-electron.mjs --quiet    # 已装好时不打印
 * 退出码：0 = 已就绪；1 = 补齐失败（附可执行的修复指引）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const QUIET = process.argv.includes('--quiet');
const ELECTRON_DIR = join(ROOT, 'node_modules', 'electron');
const DEFAULT_MIRROR = 'https://npmmirror.com/mirrors/electron/';

/**
 * Windows 上 install.js 写入 path.txt 的内容（见 electron 包 getPlatformPath）。
 * 必须与 install.js 同口径地尊重平台覆盖变量，否则跨平台安装（如 Linux 上以
 * `npm_config_platform=win32` 预取 Windows 运行时）会出现「install.js 装好了、
 * 本脚本却判未就绪」的死循环，进而以 `&&` 链阻断 dev/preview/dist。
 */
function effectivePlatform() {
  return process.env.ELECTRON_INSTALL_PLATFORM || process.env.npm_config_platform || process.platform;
}

function platformPath() {
  switch (effectivePlatform()) {
    case 'darwin':
    case 'mas':
      return 'Electron.app/Contents/MacOS/Electron';
    case 'win32':
      return 'electron.exe';
    default:
      return 'electron';
  }
}

/** 与 install.js 一致：ELECTRON_OVERRIDE_DIST_PATH 可整体改写 dist 根。 */
function distRoot() {
  return process.env.ELECTRON_OVERRIDE_DIST_PATH || join(ELECTRON_DIR, 'dist');
}

function readOrNull(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Chromium 运行时**资源**清单：只有 exe 不算装好。
 *
 * 为什么必须查（2026-10-02 事故的同一失败模式）：`dist.mjs` 以本脚本的 isReady()
 * 结果决定是否走 `--config.electronDist=<本地 dist>` 这条快路径。若这里只验
 * exe 存在，一个「exe 在、paks 缺」的半截运行时会被判为就绪，electron-builder
 * 随后就会拿这份残缺源去 emptyDir + copyDir，把残缺原样打进 win-unpacked。
 * 而 Chromium 缺 resources.pak / chrome_100_percent.pak / snapshot_blob.bin 时
 * 是「能起但降级」（resource_bundle.cc 报错、locale 缺失、V8 快照回退），
 * 不会立刻炸 —— 属于最难查的一类。
 *
 * 只取**跨平台恒存在**的几项（不含 locales/*.pak 与 LICENSES：前者平台相关，
 * 后者 builder 会改名/删除，都不是就绪判据）。
 */
const REQUIRED_RUNTIME_RESOURCES = [
  'resources.pak',
  'chrome_100_percent.pak',
  'snapshot_blob.bin',
  'icudtl.dat',
];

/**
 * 与 electron 包 install.js 的 isInstalled() 同口径：三样都对才算装好
 * （dist/version 与包版本一致、path.txt 指向当前平台、可执行文件真实存在）。
 * 不用「文件存在」单判据 —— 半截解压（上次下载中断）会留下假就绪状态，
 * 正是 electron 官方 isInstalled 要防的情形。
 *
 * 本仓在官方口径之上**加严**：再验 REQUIRED_RUNTIME_RESOURCES 与 macOS 的
 * app bundle 结构。官方只保证「能 require」，本仓要保证「能打包出能跑的产物」。
 *
 * 读值一律 .trim()：install.js 写出的文件当前无尾随换行，但镜像/编辑器/半截
 * 写入都可能引入；不 trim 会因一个 '\n' 判成未就绪，进而在每次 dev/build/dist
 * 都白下 115MB（幂等性失效，且极难定位）。
 */
function isReady() {
  const pkgVersion = JSON.parse(readFileSync(join(ELECTRON_DIR, 'package.json'), 'utf8')).version;
  const distVersion = readOrNull(join(distRoot(), 'version'));
  if (!distVersion || distVersion.trim().replace(/^v/, '') !== pkgVersion) return false;
  if ((readOrNull(join(ELECTRON_DIR, 'path.txt')) ?? '').trim() !== platformPath()) return false;
  if (!existsSync(join(distRoot(), platformPath()))) return false;
  return REQUIRED_RUNTIME_RESOURCES.every((f) => existsSync(join(distRoot(), f)));
}

if (!existsSync(join(ELECTRON_DIR, 'install.js'))) {
  // electron 未安装（如仅装生产依赖的场景）：不是本脚本的职责，静默放行。
  process.exit(0);
}

if (isReady()) {
  if (!QUIET) console.log('[ensure-electron] Electron 运行时已就绪，跳过下载');
  process.exit(0);
}

console.log('[ensure-electron] 未检测到 Electron 运行时（Electron 42+ 已取消 postinstall），开始按需下载…');
const result = spawnSync(process.execPath, [join(ELECTRON_DIR, 'install.js')], {
  cwd: ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || DEFAULT_MIRROR,
  },
});

if (result.error || result.status !== 0 || !isReady()) {
  const reason = result.error ? result.error.message : `install.js 退出码 ${result.status ?? 'null'}`;
  console.error(
    `\n[ensure-electron] Electron 运行时补齐失败（${reason}）。\n` +
      `  手动修复：npx install-electron --no\n` +
      `  或重跑：  node node_modules/electron/install.js\n` +
      `  国内网络慢/失败时确认镜像：ELECTRON_MIRROR=${process.env.ELECTRON_MIRROR || DEFAULT_MIRROR}`,
  );
  process.exit(1);
}

console.log('[ensure-electron] Electron 运行时已就绪');
