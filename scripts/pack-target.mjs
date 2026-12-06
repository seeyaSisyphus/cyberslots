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

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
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
    executableRelative: 'CyberSlots.exe',
    resourcesRelative: 'resources',
    frameworkResourcesRelative: '',
    localesRelative: 'locales',
    localeEntrySuffix: '.pak',
    localeProbeFile: 'locales/en-US.pak',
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
    executableRelative: 'cyberslots',
    resourcesRelative: 'resources',
    frameworkResourcesRelative: '',
    localesRelative: 'locales',
    localeEntrySuffix: '.pak',
    localeProbeFile: 'locales/en-US.pak',
    nativeUnpackedEntries: [
      'resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
      'resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-linux-x64/pty.node',
    ],
    sidecarSourceFile: 'resources/computer-sidecar/DesktopSidecar.py',
  },
  darwin: {
    platform: 'darwin',
    label: 'macOS',
    configFile: 'electron-builder-mac.yml',
    builderFlag: '--mac',
    appOutDirName: 'mac-arm64',
    executableName: 'CyberSlots',
    executableRelative: 'CyberSlots.app/Contents/MacOS/CyberSlots',
    resourcesRelative: 'CyberSlots.app/Contents/Resources',
    frameworkResourcesRelative:
      'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources',
    // macOS locale 目录位于 Electron Framework Resources 内（electronMac createMacApp 不会搬到 Contents/Resources）。
    localesRelative:
      'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources',
    localeEntrySuffix: '.lproj',
    localeProbeFile:
      'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/en.lproj',
    nativeUnpackedEntries: [
      'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
      'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-arm64/pty.node',
      'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-arm64/spawn-helper',
    ],
    nativeUnpackedEntriesByArch: {
      arm64: [
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-arm64/pty.node',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-arm64/spawn-helper',
      ],
      x64: [
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-x64/pty.node',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-x64/spawn-helper',
      ],
    },
    sidecarSourceFile: 'CyberSlots.app/Contents/Resources/computer-sidecar/DesktopSidecar.js',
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

/** 平台 id（+ 可选 arch）→ appOutDir 目录名（electron-builder 口径：macOS x64 为 `mac`，arm64 为 `mac-arm64`）。 */
export function appOutDirNameFor(platform, arch) {
  const target = packTargetFor(platform);
  if (target.platform === 'darwin') {
    const effectiveArch = arch ?? (process.platform === 'darwin' ? process.arch : 'arm64');
    return effectiveArch === 'x64' ? 'mac' : `mac-${effectiveArch}`;
  }
  return target.appOutDirName;
}

/**
 * 取目标平台在指定 arch 下的 asarUnpack 实体清单。
 * @param {any} target
 * @param {string} [arch]
 * @returns {readonly string[]}
 */
export function nativeUnpackedEntriesFor(target, arch) {
  if (target.nativeUnpackedEntriesByArch) {
    const effectiveArch = arch ?? (process.platform === 'darwin' ? process.arch : 'arm64');
    return target.nativeUnpackedEntriesByArch[effectiveArch] ?? target.nativeUnpackedEntries;
  }
  return target.nativeUnpackedEntries;
}

/**
 * 返回 macOS 单架构产物中混入的异架构原生模块路径清单（如 x64 包里误打进 node-pty-darwin-arm64）。
 * 检查目标架构之外所有已登记 Darwin 架构的专属二进制候选路径（含 hoisted / nested）。
 */
export function unexpectedNativeUnpackedEntriesIn(outDir, target, arch) {
  if (target?.platform !== 'darwin' || !target.nativeUnpackedEntriesByArch) return [];
  const effectiveArch = arch ?? (process.platform === 'darwin' ? process.arch : 'arm64');
  const expected = new Set(nativeUnpackedEntriesFor(target, effectiveArch));
  const hits = [];
  for (const [otherArch, entries] of Object.entries(target.nativeUnpackedEntriesByArch)) {
    if (otherArch === effectiveArch) continue;
    for (const entry of entries) {
      if (expected.has(entry)) continue;
      for (const candidate of unpackedEntryCandidates(entry)) {
        if (existsSync(join(outDir, candidate))) hits.push(candidate);
      }
    }
  }
  return [...new Set(hits)];
}

/**
 * 打包所需检查的 Electron 框架核心资源文件清单（唯一真源，ensure-electron 与 dist 共用）。
 *
 * macOS 的 V8 上下文快照按架构命名（`v8_context_snapshot.arm64.bin` / `v8_context_snapshot.x86_64.bin`），
 * **不存在** Windows/Linux 的 `snapshot_blob.bin` 与无后缀 `v8_context_snapshot.bin`。
 */
export function requiredElectronRuntimeFilesFor(platform = DEFAULT_PACK_TARGET.platform, arch = process.arch) {
  const target = packTargetFor(platform === 'mas' ? 'darwin' : platform);
  const base = ['icudtl.dat', 'resources.pak', 'chrome_100_percent.pak'];
  if (target.platform === 'darwin') {
    const snapArch = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'arm64' : 'arm64';
    return [...base, `v8_context_snapshot.${snapArch}.bin`];
  }
  return [...base, 'snapshot_blob.bin', 'v8_context_snapshot.bin'];
}

/**
 * macOS Bundle 内核心二进制清单（Electron Framework 本体 + 主 Helper 族，用于打包与运行时防残缺假绿）。
 * 非 darwin 返回空数组。
 */
export function requiredDarwinFrameworkBinariesFor(appName = 'CyberSlots', platform = DEFAULT_PACK_TARGET.platform) {
  if (platform !== 'darwin' && platform !== 'mas') return [];
  const bundle = `${appName}.app/Contents/Frameworks`;
  return [
    `${bundle}/Electron Framework.framework/Versions/A/Electron Framework`,
    `${bundle}/${appName} Helper.app/Contents/MacOS/${appName} Helper`,
    `${bundle}/${appName} Helper (Renderer).app/Contents/MacOS/${appName} Helper (Renderer)`,
    `${bundle}/${appName} Helper (GPU).app/Contents/MacOS/${appName} Helper (GPU)`,
    `${bundle}/${appName} Helper (Plugin).app/Contents/MacOS/${appName} Helper (Plugin)`,
  ];
}

/** 解析本次命令实际覆盖到的目标架构列表（非 darwin 固定 `[undefined]`；darwin `--dir` 或显式单目标无架构旗标默认宿主架构，完整发布态默认 `['arm64', 'x64']`）。 */
export function resolveEffectiveArchs(target, argv = [], hostArch = process.arch) {
  const hasX64 = argv.includes('--x64');
  const hasArm64 = argv.includes('--arm64');
  if (hasX64 && hasArm64) {
    throw new Error('架构旗标冲突：--arm64 与 --x64 不能同时指定');
  }
  if (target.platform !== 'darwin') {
    if (hasX64 || hasArm64) {
      throw new Error(`${hasX64 ? '--x64' : '--arm64'} 当前仅支持 --mac（目标平台：${target.platform}）`);
    }
    return [undefined];
  }
  if (hasX64) return ['x64'];
  if (hasArm64) return ['arm64'];
  // electron-builder 在显式指定产物目标（--dir / --target=zip / --target=dmg）且未带 --x64/--arm64 时，
  // 仅构建宿主架构而非 mac.target 里的全架构列表；校验架构必须与之一致。
  if (argv.includes('--dir') || argv.includes('--target=zip') || argv.includes('--target=dmg')) {
    return [hostArch === 'x64' ? 'x64' : 'arm64'];
  }
  return ['arm64', 'x64'];
}

/** 平台额外关键资源文件清单（用于完整性校验：侧车源码 / 中继入口 / 图标）。 */
export function requiredExtraResourcesFor(target) {
  return [
    target.sidecarSourceFile,
    `${target.resourcesRelative}/relay-server/relay.js`,
    `${target.resourcesRelative}/icon.png`,
  ];
}

/** 平台旗标 → 平台 id（builder 的 long / short form：`--mac` / `-m`、`--win` / `-w`、`--linux` / `-l`）。 */
const PLATFORM_FLAGS = Object.freeze({
  '--win': 'win32',
  '--windows': 'win32',
  '-w': 'win32',
  '--linux': 'linux',
  '-l': 'linux',
  '--mac': 'darwin',
  '--macos': 'darwin',
  '-m': 'darwin',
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
const MAC_DISALLOWED_TARGET_FLAGS = Object.freeze(['--installer', '--portable', '--target=nsis']);
const MAC_ONLY_TARGET_FLAGS = Object.freeze(['--target=dmg']);

/**
 * argv → 打包目标。`--linux` / `--mac` 选中对应平台产物（配置 / appOutDir / builder 参数一并切换），
 * 不带平台参数 = 现状（Windows），故既有 `pack:dir` / `dist` 行为逐字不变。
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
      `未登记的打包目标：${platformFlags[0]}（已登记：${PACK_TARGET_PLATFORMS.join(' / ')}）`,
    );
  }
  const effectivePlatform = platform ?? DEFAULT_PACK_TARGET.platform;
  const windowsTargets = argv.filter((arg) => WINDOWS_TARGET_FLAGS.includes(arg));
  if (effectivePlatform === 'linux' && windowsTargets.length > 0) {
    throw new Error(
      `--linux 与 ${windowsTargets.join(' / ')} 冲突：Linux 产物由 ${PACK_TARGETS.linux.configFile} 的 AppImage / deb / tar.gz 目标决定`,
    );
  }
  const macDisallowed = argv.filter((arg) => MAC_DISALLOWED_TARGET_FLAGS.includes(arg));
  if (effectivePlatform === 'darwin' && macDisallowed.length > 0) {
    throw new Error(
      `--mac 与 ${macDisallowed.join(' / ')} 冲突：macOS 产物由 ${PACK_TARGETS.darwin.configFile} 的 dmg / zip 目标决定（免安装包请用 --target=zip）`,
    );
  }
  const macTargets = argv.filter((arg) => MAC_ONLY_TARGET_FLAGS.includes(arg));
  if (effectivePlatform !== 'darwin' && macTargets.length > 0) {
    throw new Error(`${macTargets.join(' / ')} 仅支持 --mac（当前目标平台：${effectivePlatform}）`);
  }
  const resolved = platform === undefined ? DEFAULT_PACK_TARGET : PACK_TARGETS[platform];
  resolveEffectiveArchs(resolved, argv);
  return resolved;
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
  const firstIdx = entry.indexOf(marker);
  const lastIdx = entry.lastIndexOf(marker);
  if (firstIdx < 0 || lastIdx < 0) return [entry];
  const rootPrefix = entry.slice(0, firstIdx + marker.length);
  const tail = entry.slice(lastIdx + marker.length);
  if (!tail.startsWith(PTY_PLATFORM_PREFIX)) return [entry];
  const alternatives = [
    `${rootPrefix}${tail}`,
    `${rootPrefix}@lydell/node-pty/node_modules/${tail}`,
  ].filter((candidate) => candidate !== entry);
  return [entry, ...alternatives];
}

const MACHO_MAGIC_64 = 0xfeedfacf;
const MACHO_FAT_MAGIC = 0xcafebabe;
const MACHO_FAT_MAGIC_64 = 0xcafebabf;
const MACHO_CPU_TYPES = Object.freeze({
  arm64: 0x0100000c,
  x64: 0x01000007,
});

function isValidThinMachOSlice(fd, sliceOffset, sliceSize, wantMagic, wantCpu) {
  if (sliceSize < 32) return false;
  const hdr = Buffer.allocUnsafe(32);
  if (readSync(fd, hdr, 0, 32, sliceOffset) < 32) return false;
  const magicLE = hdr.readUInt32LE(0);
  if (magicLE === MACHO_MAGIC_64 && (wantMagic === undefined || wantMagic === magicLE)) {
    const cpu = hdr.readUInt32LE(4);
    const ncmds = hdr.readUInt32LE(16);
    const sizeofcmds = hdr.readUInt32LE(20);
    if (wantCpu !== undefined && cpu !== wantCpu) return false;
    return ncmds * 8 <= sizeofcmds && 32 + sizeofcmds <= sliceSize ? cpu : false;
  }
  const magicBE = hdr.readUInt32BE(0);
  if (magicBE === MACHO_MAGIC_64 && (wantMagic === undefined || wantMagic === magicBE)) {
    const cpu = hdr.readUInt32BE(4);
    const ncmds = hdr.readUInt32BE(16);
    const sizeofcmds = hdr.readUInt32BE(20);
    if (wantCpu !== undefined && cpu !== wantCpu) return false;
    return ncmds * 8 <= sizeofcmds && 32 + sizeofcmds <= sliceSize ? cpu : false;
  }
  return false;
}

function readMachOCpuTypes(filePath, fileSize) {
  if (fileSize < 32) return null;
  const maxBytes = Math.min(fileSize, 4096);
  const buf = Buffer.allocUnsafe(maxBytes);
  const fd = openSync(filePath, 'r');
  try {
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead < 32) return null;
    const magicLE = buf.readUInt32LE(0);
    if (magicLE === MACHO_MAGIC_64) {
      const cpu = isValidThinMachOSlice(fd, 0, fileSize, magicLE);
      return cpu === false ? null : [cpu];
    }
    const magicBE = buf.readUInt32BE(0);
    if (magicBE === MACHO_MAGIC_64) {
      const cpu = isValidThinMachOSlice(fd, 0, fileSize, magicBE);
      return cpu === false ? null : [cpu];
    }
    if (magicBE === MACHO_FAT_MAGIC || magicBE === MACHO_FAT_MAGIC_64) {
      const nfat = buf.readUInt32BE(4);
      const isFat64 = magicBE === MACHO_FAT_MAGIC_64;
      const stride = isFat64 ? 32 : 20;
      const headerEnd = 8 + nfat * stride;
      if (nfat >= 1 && nfat <= 16 && bytesRead >= headerEnd) {
        const cpus = [];
        for (let i = 0; i < nfat; i += 1) {
          const entryOff = 8 + i * stride;
          const archCpu = buf.readUInt32BE(entryOff);
          const sliceOffset = isFat64 ? Number(buf.readBigUInt64BE(entryOff + 8)) : buf.readUInt32BE(entryOff + 8);
          const sliceSize = isFat64 ? Number(buf.readBigUInt64BE(entryOff + 16)) : buf.readUInt32BE(entryOff + 12);
          if (
            !Number.isSafeInteger(sliceOffset) ||
            !Number.isSafeInteger(sliceSize) ||
            sliceOffset < headerEnd ||
            sliceSize < 32 ||
            sliceOffset + sliceSize > fileSize
          ) {
            return null;
          }
          if (isValidThinMachOSlice(fd, sliceOffset, sliceSize, undefined, archCpu) === false) {
            return null;
          }
          cpus.push(archCpu);
        }
        return cpus;
      }
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * 校验目标路径存在、为非空常规文件（含合法软链目标），且在提供 `expectedArch` 时，
 * 若为 Mach-O / Fat 二进制（或开启 `requireMachO` 强制校验二进制头），确认其 CPU 架构片包含目标架构（防交叉包误塞宿主或假桩二进制）。
 */
export function validateBinaryFile(filePath, expectedArch, options = {}) {
  const { requireMachO = false } = options;
  if (!existsSync(filePath)) return { ok: false, reason: 'missing' };
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { ok: false, reason: 'stat failed' };
  }
  if (!st.isFile()) return { ok: false, reason: 'not a regular file' };
  if (st.size === 0) return { ok: false, reason: 'empty file (0 bytes)' };
  if (expectedArch && Object.hasOwn(MACHO_CPU_TYPES, expectedArch)) {
    const wantCpu = MACHO_CPU_TYPES[expectedArch];
    const cpus = readMachOCpuTypes(filePath, st.size);
    if (!cpus) {
      if (requireMachO) {
        return { ok: false, reason: `invalid Mach-O binary (expected ${expectedArch})` };
      }
    } else if (!cpus.includes(wantCpu)) {
      return { ok: false, reason: `Mach-O arch mismatch (expected ${expectedArch})` };
    }
  }
  return { ok: true };
}

/** 产物目录里是否真有该 asarUnpack 实体（任一合法落位命中即算在，且非空/架构匹配）。 */
export function hasUnpackedEntry(outDir, entry, expectedArch, options) {
  return unpackedEntryCandidates(entry).some(
    (candidate) => validateBinaryFile(join(outDir, candidate), expectedArch, options).ok,
  );
}
