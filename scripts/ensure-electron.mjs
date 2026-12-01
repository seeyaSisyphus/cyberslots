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

import { requiredDarwinFrameworkBinariesFor, requiredElectronRuntimeFilesFor, validateBinaryFile } from './pack-target.mjs';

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

function effectiveArch() {
  return process.env.ELECTRON_INSTALL_ARCH || process.env.npm_config_arch || process.arch;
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
 * 随后就会拿这份残缺源去 emptyDir + copyDir，把残缺原样打进产物。
 * 而 Chromium 缺核心资源包 / V8 快照时是「能起但降级」或启动崩 —— 清单由 `pack-target.mjs`
 * 按平台/架构统一给出（macOS 为 `v8_context_snapshot.<arch>.bin`，无 `snapshot_blob.bin`）。
 */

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
function isDarwinPlatform(plat = effectivePlatform()) {
  return plat === 'darwin' || plat === 'mas';
}

/**
 * Chromium 运行时资源所在目录：
 *   - Windows / Linux：平铺在 dist 根；
 *   - macOS（darwin / mas）：位于 `Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/`。
 * 不分流会让 macOS 的 isReady() 恒为 false，导致每次 dev / dist 都重新下载后失败退出。
 */
function runtimeResourcesRoot(plat = effectivePlatform()) {
  if (isDarwinPlatform(plat)) {
    return join(distRoot(), 'Electron.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources');
  }
  return distRoot();
}

export function requiredRuntimeResourcesFor(plat = effectivePlatform(), arch = effectiveArch()) {
  // macOS 不含 snapshot_blob.bin；v8_context_snapshot.<arch>.bin 与 pack-target 共用同一真源。
  return requiredElectronRuntimeFilesFor(plat, arch).filter((f) => f !== 'v8_context_snapshot.bin');
}

function isReady() {
  const plat = effectivePlatform();
  const arch = effectiveArch();
  const darwin = isDarwinPlatform(plat);
  const expectedArch = darwin ? arch : undefined;
  const pkgVersion = JSON.parse(readFileSync(join(ELECTRON_DIR, 'package.json'), 'utf8')).version;
  const distVersion = readOrNull(join(distRoot(), 'version'));
  if (!distVersion || distVersion.trim().replace(/^v/, '') !== pkgVersion) return false;
  if ((readOrNull(join(ELECTRON_DIR, 'path.txt')) ?? '').trim() !== platformPath()) return false;
  if (!validateBinaryFile(join(distRoot(), platformPath()), expectedArch, { requireMachO: darwin }).ok) return false;
  if (darwin) {
    if (!validateBinaryFile(join(distRoot(), 'Electron.app', 'Contents', 'Info.plist')).ok) return false;
    for (const rel of requiredDarwinFrameworkBinariesFor('Electron', plat)) {
      if (!validateBinaryFile(join(distRoot(), rel), expectedArch, { requireMachO: true }).ok) return false;
    }
  }
  const resRoot = runtimeResourcesRoot(plat);
  return requiredRuntimeResourcesFor(plat, arch).every((f) => validateBinaryFile(join(resRoot, f)).ok);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!existsSync(join(ELECTRON_DIR, 'install.js'))) {
    // electron 未安装（如仅装生产依赖的场景）：不是本脚本的职责，静默放行。
    process.exit(0);
  }

  if (isReady()) {
    if (!QUIET) console.log('[ensure-electron] Electron 运行时已就绪，跳过下载');
    process.exit(0);
  }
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
