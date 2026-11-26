/**
 * pack-target — 「打哪个平台、用哪份配置、产物落在哪个 appOutDir」的**单一真源**（契约 340）。
 *
 * 为什么必须单列：占用闸口要探的目录必须与 electron-builder 实际会 `emptyDir` 的目录**同源**。
 * 这个口径原先写死在 `lock-guard.mjs` 里（只读 `electron-builder.yml` + 硬拼 `win-unpacked`），
 * 于是 Linux 产物在闸口眼里是「目标目录不存在 → 跳过探测 → 通过」：
 * 2026-10-16 实证 —— 15 个进程正从 `dist/linux-unpacked` 运行，`lock-guard --check` 报「通过」；
 * 而 `pack:dir:linux` 连闸口都不调，直接 `electron-builder --linux --dir` 掏空该目录。
 *
 * 平台事实只此一份：`dist.mjs` 用它选 builder 参数 / 探占用 / 验产物完整性，`lock-guard.mjs`
 * 用它把平台换算成 appOutDir 目录名，单测直接测这张表 —— 平台面漂移会红，不会静默探错目录。
 *
 * 纪律：`executableName` / `nativeUnpackedEntries` / `sidecarSourceFile` 与两份 electron-builder
 * 配置（公共项在 electron-builder-base.yml，平台项在各自文件）、产物实际布局一一对应；改了配置
 * （`productName` / `executableName` / `asarUnpack` / `extraResources`）必须同步改这里。失配的
 * 后果是**硬失败**（「缺 xxx」阻断 / 探测面缩水后自陈跳过数），不是静默放行 —— 对照物取本机
 * 已验证的良好产物（`dist/linux-unpacked`、`dist/win-unpacked`）。
 *
 * 唯一例外是 `nativeUnpackedEntries` 的 **node_modules 落位**：`@lydell/node-pty` 的平台二进制是
 * optionalDependency，npm 可装成顶层 hoisted 或嵌在 `@lydell/node-pty/node_modules/` 下，产物
 * 只能照搬安装落位。所以路径按「`node_modules/` 之后的尾部」等价判定（`unpackedEntryCandidates`），
 * 两种落位都算命中，**都缺才判红**；包名 / 文件名本身仍逐字对齐。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 平台表。字段含义：
 *   · `configFile`    该平台的 electron-builder 配置（`--config` 的值，也是输出目录的读值来源）；
 *   · `builderFlag`   builder 的平台参数（`--win` / `--linux`）；
 *   · `appOutDirName` builder 的 appOutDir 目录名（`emptyDir` 的破坏性目标）；
 *   · `executableName` 产物主程序名（完整性判据用；Windows 由 `productName` + `.exe` 派生）；
 *   · `nativeUnpackedEntries` `asarUnpack` 原生依赖的实体路径（占用探测面与完整性判据共用，
 *     防「两处各写一份、改一处漏一处」；命中判定过 `unpackedEntryCandidates` 兼容 npm 落位）；
 *   · `sidecarSourceFile` 桌面侧车源码（extraResources 代表文件；Windows 是 C#，Linux 是 Python）。
 */
export const PACK_TARGETS = {
  win32: {
    platform: 'win32',
    label: 'Windows',
    configFile: 'electron-builder.yml',
    builderFlag: '--win',
    appOutDirName: 'win-unpacked',
    executableName: 'CyberSlots.exe',
    nativeUnpackedEntries: [
      'resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
      'resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-win32-x64/conpty.node',
    ],
    sidecarSourceFile: 'resources/computer-sidecar/DesktopSidecar.cs',
  },
  linux: {
    platform: 'linux',
    label: 'Linux',
    configFile: 'electron-builder-linux.yml',
    builderFlag: '--linux',
    appOutDirName: 'linux-unpacked',
    executableName: 'cyberslots',
    nativeUnpackedEntries: [
      'resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
      'resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-linux-x64/pty.node',
    ],
    sidecarSourceFile: 'resources/computer-sidecar/DesktopSidecar.py',
  },
};

/** 本仓主产物是 Windows；不带平台参数时一律按 Windows 口径（与 `pack:dir` / `dist` 一致）。 */
export const DEFAULT_PACK_TARGET = PACK_TARGETS.win32;

/** 平台 id 清单（自检与单测用：新增平台必须同时进这张表与两个消费端）。 */
export const PACK_TARGET_PLATFORMS = Object.keys(PACK_TARGETS);

/**
 * 平台 id → 平台表条目。
 *
 * 无参 / undefined / null / 空串沿用历史语义（默认 Windows）；**非空未知平台一律抛错并点名平台**
 * —— 静默回落会让调用方拿 Windows 口径去探/打未知平台的产物（闸口假绿、配置选错）。平台面
 * 是否受支持必须显式登记在 `PACK_TARGETS`，不做「猜一个最像的」。
 */
export function packTargetFor(platform) {
  if (platform == null || platform === '') return DEFAULT_PACK_TARGET;
  const target = Object.hasOwn(PACK_TARGETS, platform) ? PACK_TARGETS[platform] : undefined;
  if (!target) {
    throw new Error(`未知打包平台：${String(platform)}（已登记：${PACK_TARGET_PLATFORMS.join(' / ')}）`);
  }
  return target;
}

/** 平台 id → appOutDir 目录名（electron-builder 口径）。 */
export function appOutDirNameFor(platform) {
  return packTargetFor(platform).appOutDirName;
}

/** 平台旗标 → 平台 id（builder 的 long / short form：`--mac` / `-m`、`--win` / `-w`、`--linux` / `-l`）。 */
const PLATFORM_FLAGS = Object.freeze({
  '--win': 'win32',
  '--windows': 'win32',
  '-w': 'win32',
  '--linux': 'linux',
  '-l': 'linux',
  '--mac': 'mac',
  '--macos': 'mac',
  '-m': 'mac',
  '--darwin': 'darwin',
});

/** 所有可识别的平台旗标（含未登记扩展点，用于 dist.mjs 参数校验唯一真源）。 */
export const PLATFORM_FLAG_LIST = Object.freeze(Object.keys(PLATFORM_FLAGS));

/** 已支持的打包 profile 清单（单一真源）。 */
export const VALID_PROFILES = Object.freeze(['full', 'desktop-only']);

/**
 * Windows 专属产物目标旗标。Linux 配置（electron-builder-linux.yml）声明的是
 * AppImage / deb / tar.gz，`--linux --installer` 这类组合没有语义：builder 会按 Windows
 * 目标名去 Linux 配置里找，结果要么报错要么产出与配置不符的包。故前置抛错，不猜意图。
 */
const WINDOWS_TARGET_FLAGS = Object.freeze(['--installer', '--portable', '--target=nsis', '--target=zip']);

/**
 * argv → 打包目标。`--linux` 选中 Linux 产物（配置 / appOutDir / builder 参数一并切换），
 * 不带平台参数 = 现状（Windows），故既有 `pack:dir` / `dist` 行为逐字不变。
 *
 * fail closed（契约 340）：平台/目标参数只接受**已登记**的组合 ——
 *   · 多个平台旗标同时出现（`--linux --win`）→ 抛错，一次只能打一个平台；
 *   · `--mac` / `--darwin` 等未登记平台 → 抛错并点名（扩展点存在，但不得静默按 Windows 打）；
 *   · `--linux` 与 Windows 专属目标旗标混用 → 抛错（见 WINDOWS_TARGET_FLAGS）。
 * 静默回落的后果不是「打错包」这么轻：占用闸口与完整性校验都会按错误平台探目录，
 * 产物在**错误的目录**里被判「不存在 → 通过」，正是本模块要消灭的那类假绿。
 * 普通控制参数（`--dir` / `--full-test` / `--publish` 等）不受影响。
 */
export function resolvePackTarget(argv = []) {
  const platformFlags = argv.filter((arg) => Object.hasOwn(PLATFORM_FLAGS, arg));
  const platforms = [...new Set(platformFlags.map((flag) => PLATFORM_FLAGS[flag]))];
  if (platforms.length > 1) {
    throw new Error(`打包平台旗标冲突：${platformFlags.join(' + ')}（一次只能打一个平台）`);
  }
  const platform = platforms[0];
  if (platform !== undefined && !Object.hasOwn(PACK_TARGETS, platform)) {
    throw new Error(
      `未登记的打包目标：${platformFlags[0]}（已登记：${PACK_TARGET_PLATFORMS.join(' / ')}；` +
        'macOS 仅保留扩展点，接入前不得按 Windows 或 Linux 打包）',
    );
  }
  const windowsTargets = argv.filter((arg) => WINDOWS_TARGET_FLAGS.includes(arg));
  if (platform === 'linux' && windowsTargets.length > 0) {
    throw new Error(
      `--linux 与 ${windowsTargets.join(' / ')} 冲突：Linux 产物由 ${PACK_TARGETS.linux.configFile} 的 AppImage / deb / tar.gz 目标决定`,
    );
  }
  return platform === undefined ? DEFAULT_PACK_TARGET : PACK_TARGETS[platform];
}

/**
 * argv → 打包 profile（`full` / `desktop-only`）。
 * 同时接受 `--profile desktop-only` 与 `--profile=desktop-only`：npm script 用等号形式，
 * 只认空格形式会让 desktop-only 静默退回 full（移动端构建 / 中继依赖不会被跳过）。
 */
export function resolveProfile(argv = []) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--profile') return argv[i + 1] ?? 'full';
    if (argv[i].startsWith('--profile=')) return argv[i].slice('--profile='.length) || 'full';
  }
  return 'full';
}

// ------------------------------------------------------- asarUnpack 实体落位

/** 产物内 asarUnpack 实体的根前缀（与两份 electron-builder 配置的 `asarUnpack` 通配一致）。 */
const UNPACKED_NODE_MODULES = 'resources/app.asar.unpacked/node_modules/';
/** `@lydell/node-pty` 的平台二进制包前缀（`@lydell/node-pty-linux-x64` 等）。 */
const PTY_PLATFORM_PREFIX = '@lydell/node-pty-';

/**
 * 同一 asarUnpack 实体的**产物落位候选**（首个是声明位，其后是等价落位）。
 *
 * 为什么落位不唯一：`@lydell/node-pty` 把平台二进制声明成 **optionalDependency**，npm 往哪里
 * 装不由本仓决定 —— lockfile 记的是顶层 hoisted（`node_modules/@lydell/node-pty-linux-x64/`），
 * 而「为本机之外的目标平台预装二进制」的安装会把同一包塞进 `@lydell/node-pty/node_modules/`。
 * 产物只能如实照搬安装落位，于是同一份声明在两种安装下命中不同路径（2026-11-15 实测：本机
 * `dist/linux-unpacked` 是 hoisted、`dist/win-unpacked` 是 nested，两者都是合法好产物）。
 *
 * 判据因此按「`node_modules/` 之后的尾部路径」等价：声明位 + hoisted 位 + nested 位都算命中，
 * **三处都缺才算硬失败** —— 那才是契约 340 要拦的真形态（主进程急切 import 解析不到 pty.node，
 * `app ready` 前 ENOENT）。替代位只给 `@lydell/node-pty-*` 平台包开：普通包没有「嵌在
 * node-pty 下」这个落位。
 */
export function unpackedEntryCandidates(entry) {
  const marker = 'node_modules/';
  const tail = entry.slice(entry.lastIndexOf(marker) + marker.length);
  if (!tail.startsWith(PTY_PLATFORM_PREFIX)) return [entry];
  const alternatives = [
    `${UNPACKED_NODE_MODULES}${tail}`,
    `${UNPACKED_NODE_MODULES}@lydell/node-pty/node_modules/${tail}`,
  ].filter((candidate) => candidate !== entry);
  return [entry, ...alternatives];
}

/** 产物目录里是否真有该 asarUnpack 实体（任一合法落位命中即算在）。 */
export function hasUnpackedEntry(outDir, entry) {
  return unpackedEntryCandidates(entry).some((candidate) => existsSync(join(outDir, candidate)));
}
