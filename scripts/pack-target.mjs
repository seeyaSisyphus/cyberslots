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
 * 配置、产物实际布局一一对应；改了配置（`productName` / `executableName` / `asarUnpack` /
 * `extraResources`）必须同步改这里。失配的后果是**硬失败**（「缺 xxx」阻断 / 探测面缩水后
 * 自陈跳过数），不是静默放行 —— 对照物取本机已验证的良好产物（`dist/linux-unpacked`、`dist/win-unpacked`）。
 */

/**
 * 平台表。字段含义：
 *   · `configFile`    该平台的 electron-builder 配置（`--config` 的值，也是输出目录的读值来源）；
 *   · `builderFlag`   builder 的平台参数（`--win` / `--linux`）；
 *   · `appOutDirName` builder 的 appOutDir 目录名（`emptyDir` 的破坏性目标）；
 *   · `executableName` 产物主程序名（完整性判据用；Windows 由 `productName` + `.exe` 派生）；
 *   · `nativeUnpackedEntries` `asarUnpack` 原生依赖的实体路径（占用探测面与完整性判据共用，
 *     防「两处各写一份、改一处漏一处」）；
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

/** 平台 id → 平台表条目；未知平台回落 Windows（不抛：闸口宁可探默认面也不静默跳过）。 */
export function packTargetFor(platform) {
  return PACK_TARGETS[platform] ?? DEFAULT_PACK_TARGET;
}

/** 平台 id → appOutDir 目录名（electron-builder 口径）。 */
export function appOutDirNameFor(platform) {
  return packTargetFor(platform).appOutDirName;
}

/**
 * argv → 打包目标。`--linux` 选中 Linux 产物（配置 / appOutDir / builder 参数一并切换）。
 * 不带平台参数 = 现状（Windows），故既有 `pack:dir` / `dist` 行为逐字不变。
 */
export function resolvePackTarget(argv = []) {
  return argv.includes('--linux') ? PACK_TARGETS.linux : DEFAULT_PACK_TARGET;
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
