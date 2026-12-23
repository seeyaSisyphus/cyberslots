import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  DistUsageError,
  buildElectronBuilderArgs,
  buildEnv,
  formatDoneLine,
  parseDistArgs,
  verifyArtifactAt,
  withHeapNodeOptions,
} from '../scripts/dist.mjs';
import {
  DEFAULT_PACK_TARGET,
  PACK_TARGETS,
  PACK_TARGET_PLATFORMS,
  appOutDirNameFor,
  hasUnpackedEntry,
  nativeUnpackedEntriesFor,
  packTargetFor,
  requiredDarwinFrameworkBinariesFor,
  requiredElectronRuntimeFilesFor,
  resolveEffectiveArchs,
  resolvePackTarget,
  resolveProfile,
  unpackedEntryCandidates,
  validateBinaryFile,
} from '../scripts/pack-target.mjs';

/**
 * pack-target 契约：打包目标的**单一真源**（契约 340）。
 *
 * 为什么值得一测（2026-10-16 事故）：`pack:dir:linux` 原先直接调 electron-builder CLI，绕过了
 * 占用闸口；而闸口自己又把输出目录写死成 `<output>/win-unpacked` —— 于是 Linux 产物在闸口眼里是
 * 「目标目录不存在 → 跳过探测 → 通过」（实测 7 个进程正从 `dist/linux-unpacked` 运行），打包会直接
 * 掏空正在运行的应用目录。平台面写死、或两处各写一份，就是这类假绿的根因，故本文件锁三件事：
 *   ① 平台表与两份**真实配置**逐字对齐（配置文件存在、主程序名与 executableName/productName 同源）；
 *   ② 声明的原生依赖实体路径与**已验证的良好产物**一致（本机有产物时逐条核对，防假红/假绿）；
 *   ③ 入口接线：`pack:dir:linux` 必须走 `scripts/dist.mjs`，不得回到裸 electron-builder。
 */

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 宿主平台是否在打包承诺面内（Windows / Linux）。不在就显式跳过产物核对，不假装支持。 */
const HOST_PACK_PLATFORM = (PACK_TARGET_PLATFORMS as readonly string[]).includes(process.platform)
  ? process.platform
  : null;

/** 顶层标量（只认行首无缩进的 `key: value`，注释行不算）——与 lock-guard 读 output 同口径。 */
function topLevelScalar(yml: string, key: string): string | null {
  const hit = new RegExp(`^${key}:[ \t]*["']?([^"'\\s#]+)`, 'mu').exec(yml);
  return hit ? hit[1] : null;
}

describe('pack-target：打包目标单一真源', () => {
  it('不带平台参数 = Windows（既有 pack:dir / dist 行为不得漂移）', () => {
    expect(resolvePackTarget([])).toBe(DEFAULT_PACK_TARGET);
    expect(resolvePackTarget(['--dir'])).toBe(PACK_TARGETS.win32);
    expect(resolvePackTarget(['--installer', '--full-test'])).toBe(PACK_TARGETS.win32);
  });

  it('--linux 切到 Linux 产物（配置 / appOutDir / builder 参数一并切换）', () => {
    const target = resolvePackTarget(['--linux', '--dir']);
    expect(target.platform).toBe('linux');
    expect(target.configFile).toBe('electron-builder-linux.yml');
    expect(target.appOutDirName).toBe('linux-unpacked');
    expect(target.builderFlag).toBe('--linux');
  });

  it('--mac 切到 macOS 产物（配置 / appOutDir / builder 参数一并切换）', () => {
    for (const flag of ['--mac', '--macos', '--darwin', '-m']) {
      const target = resolvePackTarget([flag, '--dir']);
      expect(target.platform).toBe('darwin');
      expect(target.configFile).toBe('electron-builder-mac.yml');
      expect(target.appOutDirName).toBe('mac-arm64');
      expect(target.builderFlag).toBe('--mac');
    }
  });

  it('appOutDirNameFor 按平台（与 mac arch）换算；未知非空平台 fail closed 且点名平台', () => {
    expect(appOutDirNameFor('win32')).toBe('win-unpacked');
    expect(appOutDirNameFor('linux')).toBe('linux-unpacked');
    expect(appOutDirNameFor('darwin', 'arm64')).toBe('mac-arm64');
    expect(appOutDirNameFor('darwin', 'x64')).toBe('mac');
    // 无参 / 空值兼容既有调用（默认 Windows）；未知非空平台必须抛错，不得静默回落。
    expect(packTargetFor().platform).toBe('win32');
    expect(packTargetFor(undefined).platform).toBe('win32');
    expect(packTargetFor(null).platform).toBe('win32');
    expect(packTargetFor('').platform).toBe('win32');
    expect(() => appOutDirNameFor('plan9')).toThrow(/plan9/u);
    expect(() => packTargetFor('freebsd')).toThrow(/未知打包平台：freebsd/u);
    expect(() => packTargetFor('plan9')).toThrow(/未知打包平台：plan9/u);
  });

  it('★ 平台旗标冲突 → 前置抛错（一次只能打一个平台）', () => {
    expect(() => resolvePackTarget(['--linux', '--win'])).toThrow(/平台旗标冲突/u);
    expect(() => resolvePackTarget(['--win', '--linux'])).toThrow(/平台旗标冲突/u);
    expect(() => resolvePackTarget(['--linux', '--win', '--dir'])).toThrow(/--linux \+ --win/u);
    expect(() => resolvePackTarget(['--mac', '--linux'])).toThrow(/平台旗标冲突/u);
    expect(() => resolvePackTarget(['--mac', '--win'])).toThrow(/平台旗标冲突/u);
  });

  it('★ 短旗标与 long form 同源；--mac 与 Windows NSIS 专属旗标冲突', () => {
    expect(resolvePackTarget(['-l', '--dir'])).toBe(PACK_TARGETS.linux);
    expect(resolvePackTarget(['-w', '--dir'])).toBe(PACK_TARGETS.win32);
    expect(resolvePackTarget(['-m', '--dir'])).toBe(PACK_TARGETS.darwin);
    expect(resolvePackTarget(['--mac', '--target=dmg'])).toBe(PACK_TARGETS.darwin);
    expect(resolvePackTarget(['--mac', '--target=zip'])).toBe(PACK_TARGETS.darwin);
    for (const flag of ['--installer', '--portable', '--target=nsis']) {
      expect(() => resolvePackTarget(['--mac', flag]), flag).toThrow(/冲突/u);
    }
    expect(() => resolvePackTarget(['--mac', '--arm64', '--x64'])).toThrow(/不能同时指定/u);
    expect(() => resolvePackTarget(['--linux', '--arm64'])).toThrow(/仅支持 --mac/u);
    expect(() => resolvePackTarget(['--win', '--x64'])).toThrow(/仅支持 --mac/u);
    expect(() => resolvePackTarget(['--target=dmg'])).toThrow(/仅支持 --mac/u);
    expect(() => resolvePackTarget(['--linux', '--target=dmg'])).toThrow(/仅支持 --mac/u);
  });

  it('resolveEffectiveArchs 与 requiredElectronRuntimeFilesFor 按平台与架构分流', () => {
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac', '--dir'], 'arm64')).toEqual(['arm64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac', '--dir'], 'x64')).toEqual(['x64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac', '--target=zip'], 'arm64')).toEqual(['arm64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac', '--target=dmg'], 'x64')).toEqual(['x64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac', '--target=zip', '--x64'], 'arm64')).toEqual(['x64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac', '--target=dmg', '--arm64'], 'x64')).toEqual(['arm64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.darwin, ['--mac'])).toEqual(['arm64', 'x64']);
    expect(resolveEffectiveArchs(PACK_TARGETS.linux, ['--linux'])).toEqual([undefined]);

    expect(requiredElectronRuntimeFilesFor('darwin', 'arm64')).toContain('v8_context_snapshot.arm64.bin');
    expect(requiredElectronRuntimeFilesFor('darwin', 'arm64')).not.toContain('snapshot_blob.bin');
    expect(requiredElectronRuntimeFilesFor('darwin', 'x64')).toContain('v8_context_snapshot.x86_64.bin');
    expect(requiredElectronRuntimeFilesFor('win32')).toContain('snapshot_blob.bin');
    expect(nativeUnpackedEntriesFor(PACK_TARGETS.darwin, 'x64').some((f) => f.includes('darwin-x64/pty.node'))).toBe(true);
  });

  it('★ --linux 与 Windows 专属目标旗标混用 → 前置抛错（Linux 配置只有 AppImage/tar.gz）', () => {
    for (const flag of ['--installer', '--portable', '--target=nsis', '--target=zip']) {
      expect(() => resolvePackTarget(['--linux', flag, '--dir']), flag).toThrow(/冲突/u);
      expect(() => resolvePackTarget(['--linux', flag, '--dir']), flag).toThrow(/AppImage/u);
      expect(() => resolvePackTarget(['--linux', flag, '--dir']), flag).toThrow(flag);
    }
  });

  it('普通控制参数不受影响（--dir / --full-test / --publish never / 已登记目标组合）', () => {
    expect(resolvePackTarget(['--dir', '--full-test'])).toBe(PACK_TARGETS.win32);
    expect(resolvePackTarget(['--win', '--target=nsis', '--publish', 'never'])).toBe(PACK_TARGETS.win32);
    expect(resolvePackTarget(['--win', '--target=zip'])).toBe(PACK_TARGETS.win32);
    expect(resolvePackTarget(['--linux', '--dir', '--publish', 'never'])).toBe(PACK_TARGETS.linux);
    expect(resolvePackTarget(['--linux', '--skip-lock-gate'])).toBe(PACK_TARGETS.linux);
  });

  it('★ 每个平台的配置文件必须真实存在（文件名写错 = 闸口探错目录的同类错误）', () => {
    for (const platform of PACK_TARGET_PLATFORMS) {
      const target = packTargetFor(platform);
      expect(existsSync(join(ROOT, target.configFile)), `${platform} 的配置 ${target.configFile} 不存在`).toBe(true);
    }
  });

  it('★ 主程序名与配置同源：改了配置里的 executableName / productName 必须同步这张表', () => {
    for (const platform of PACK_TARGET_PLATFORMS) {
      const target = packTargetFor(platform);
      // productName 已下沉到 electron-builder-base.yml：沿 extends 把父配置一并读入（只看顶层标量）。
      const own = readFileSync(join(ROOT, target.configFile), 'utf8');
      const parentFile = topLevelScalar(own, 'extends');
      const yml = parentFile ? `${own}\n${readFileSync(join(ROOT, parentFile), 'utf8')}` : own;
      const declared = topLevelScalar(yml, 'executableName') ?? topLevelScalar(yml, 'productName');
      expect(declared, `${target.configFile} 既没有 executableName 也没有 productName`).toBeTruthy();
      // Windows 的产物名由 productName 派生（builder 的惯例），其余平台用 executableName 原文。
      const expected = target.platform === 'win32' ? `${declared}.exe` : declared;
      expect(target.executableName, `${target.configFile} 声明的是 ${declared}，平台表却写 ${target.executableName}`).toBe(
        expected,
      );
    }
  });

  it.skipIf(HOST_PACK_PLATFORM === null)(
    '★ 原生依赖实体路径与已验证的良好产物一致（宿主不在 PACK_TARGET_PLATFORMS 时显式跳过）',
    () => {
      const target = packTargetFor(HOST_PACK_PLATFORM);
      const outDir = join(ROOT, 'dist', appOutDirNameFor(target.platform));
      if (!existsSync(join(outDir, target.resourcesRelative, 'app.asar'))) return; // 无产物：本机没打过这个平台的包
      expect(existsSync(join(outDir, target.executableRelative ?? target.executableName)), `产物缺主程序 ${target.executableName}`).toBe(true);
      for (const entry of nativeUnpackedEntriesFor(target)) {
        expect(
          hasUnpackedEntry(outDir, entry),
          `产物缺 asarUnpack 实体 ${entry}（候选：${unpackedEntryCandidates(entry).join(' / ')}）`,
        ).toBe(true);
      }
    },
  );

  it('★ asarUnpack 实体落位容忍 hoisted 与 nested 两种安装（都缺才判红）', () => {
    // npm 把 optionalDependency 的平台二进制装成 hoisted 还是嵌在 @lydell/node-pty 下由安装
    // 决定（本机实测两种产物同时存在）；判据按 node_modules 之后的尾部路径等价，不得单路径死卡。
    const root = mkdtempSync(join(tmpdir(), 'pack-unpacked-'));
    const rootPrefix = 'resources/app.asar.unpacked/node_modules/';
    const tail = '@lydell/node-pty-linux-x64/pty.node';
    const hoisted = `${rootPrefix}${tail}`;
    const nested = `${rootPrefix}@lydell/node-pty/node_modules/${tail}`;
    // 声明位（本仓现取 nested，与历史已验证产物一致）+ 等价位都在候选里。
    const entry = packTargetFor('linux').nativeUnpackedEntries[1]!;
    const candidates = unpackedEntryCandidates(entry);
    expect(candidates[0]).toBe(entry);
    expect(candidates).toEqual(expect.arrayContaining([hoisted, nested]));
    // 非平台包（`@lydell/node-pty/package.json`）不凭空造替代位。
    expect(unpackedEntryCandidates(`${rootPrefix}@lydell/node-pty/package.json`)).toEqual([
      `${rootPrefix}@lydell/node-pty/package.json`,
    ]);
    try {
      // ① 三处都没有 → 缺（契约 340 要拦的真形态：pty.node 真没进包）
      expect(hasUnpackedEntry(root, entry)).toBe(false);
      // 0 字节残缺文件同样判假（防半拷贝空文件假绿）
      mkdirSync(join(root, dirname(hoisted)), { recursive: true });
      writeFileSync(join(root, hoisted), '');
      expect(hasUnpackedEntry(root, entry)).toBe(false);
      // ② 只有 hoisted 且非空 → 命中
      writeFileSync(join(root, hoisted), 'non-empty-binary');
      expect(hasUnpackedEntry(root, entry)).toBe(true);
      // ③ 删掉 hoisted、只留 nested → 仍命中
      rmSync(join(root, hoisted), { force: true });
      mkdirSync(join(root, dirname(nested)), { recursive: true });
      writeFileSync(join(root, nested), 'non-empty-binary');
      expect(hasUnpackedEntry(root, entry)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pack-target：profile 解析（`--profile=x` 与 `--profile x` 同源）', () => {
  it('默认 full；两种写法都能进入 desktop-only', () => {
    expect(resolveProfile([])).toBe('full');
    expect(resolveProfile(['--dir'])).toBe('full');
    expect(resolveProfile(['--profile', 'desktop-only'])).toBe('desktop-only');
    expect(resolveProfile(['--profile=desktop-only'])).toBe('desktop-only');
    expect(resolveProfile(['--profile='])).toBe('full');
  });

  it('★ dist.mjs 必须消费共享解析器（不得再写第二份 argv 解析）', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'dist.mjs'), 'utf8');
    expect(src).toMatch(/import \{[^}]*resolveProfile[^}]*\} from '\.\/pack-target\.mjs'/u);
    expect(src).toMatch(/const PROFILE = resolveProfile\(process\.argv\.slice\(2\)\)/u);
    expect(src, '不得残留第二份 PROFILE 声明').not.toMatch(/const PROFILE = process\.argv\.includes\('--profile'\)/u);
  });
});

describe('pack-target：入口接线（不得回到裸 electron-builder）', () => {
  it('★ pack:dir:linux 必须经由 scripts/dist.mjs --linux --dir', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const script = String(pkg.scripts['pack:dir:linux'] ?? '');
    expect(script, 'pack:dir:linux 必须经由 scripts/dist.mjs（占用闸口 / 移动端新鲜度 / 完整性校验都在那里）').toMatch(
      /scripts\/dist\.mjs/u,
    );
    expect(script).toMatch(/--linux/u);
    expect(script).toMatch(/--dir/u);
    expect(script, '不得直接调 electron-builder CLI（那会绕过全部闸口，2026-10-16 的缺陷形态）').not.toMatch(
      /electron-builder/u,
    );
  });

  it('★ pack:dir:desktop 必须经由 scripts/dist.mjs 且带 --profile=desktop-only', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const script = String(pkg.scripts['pack:dir:desktop'] ?? '');
    expect(script, 'pack:dir:desktop 必须经由 scripts/dist.mjs').toMatch(/scripts\/dist\.mjs/u);
    expect(script).toMatch(/--dir/u);
    expect(script).toMatch(/--profile=desktop-only/u);
  });

  it('★ dist.mjs 的占用闸口两处都带目标平台与架构，builder 也按平台取配置', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'dist.mjs'), 'utf8');
    expect(src).toMatch(/resolvePackTarget\(/u);
    const gateCalls = src.match(/assertOutputDirFree\(ROOT[^)]*\)/gu) ?? [];
    // 两道：排在耗时前置检查之前的「早失败」+ 紧邻破坏性步骤的「兜住等待期启动」
    expect(gateCalls.length, '占用闸口应有两道').toBe(2);
    for (const call of gateCalls) {
      expect(call, `闸口未带目标平台：${call}`).toMatch(/TARGET/u);
      expect(call, `闸口未带架构：${call}`).toMatch(/arch/u);
    }
    expect(src).toMatch(/appOutDirFrom\(ROOT,\s*\{\s*\.\.\.TARGET,\s*arch\s*\}\)/u);
    expect(src).toMatch(/configArgs\(\)/u); // 非默认平台必须显式 --config
  });
});

/**
 * 公共配置下沉后，真正决定打包行为的是 electron-builder 的 `extends` 合并结果，不是 YAML 字面量。
 * 这里直接调 builder 自己的 getConfig（app-builder-lib 25.1.8，签名：
 * `getConfig(projectDir, configPath, configFromOptions)`），锁住「extends 前后有效配置等价」的
 * 关键面：公共项确实被继承、Windows 专有项（afterPack / win.extraResources）不串到 Linux。
 */
describe('pack-target：electron-builder 真实解析后的有效配置', () => {
  type ExtraResourceRule = { from?: string; to?: string; filter?: string[] };
  type EffectiveConfig = {
    extends?: string;
    appId?: string;
    productName?: string;
    executableName?: string;
    publish?: unknown;
    directories?: { output?: string };
    files?: Array<{ filter?: string[] }>;
    asarUnpack?: string[];
    extraResources?: ExtraResourceRule[];
    npmRebuild?: boolean;
    afterPack?: string;
    win?: { target?: unknown; extraResources?: ExtraResourceRule[] };
    nsis?: { oneClick?: boolean };
    linux?: { target?: unknown; extraResources?: ExtraResourceRule[] };
    mac?: {
      target?: unknown;
      icon?: string;
      hardenedRuntime?: boolean;
      entitlements?: string;
      entitlementsInherit?: string;
      extendInfo?: Record<string, unknown>;
      extraResources?: ExtraResourceRule[];
    };
  };
  const requireFromHere = createRequire(import.meta.url);
  const { getConfig, validateConfiguration } = requireFromHere('app-builder-lib/out/util/config/config.js') as {
    getConfig: (projectDir: string, configPath: string | null, configFromOptions: null) => Promise<EffectiveConfig>;
    validateConfiguration: (config: EffectiveConfig, debugLogger: { isEnabled: boolean }) => Promise<void>;
  };
  const { getPublishConfigs, getPublishConfigsForUpdateInfo } = requireFromHere(
    'app-builder-lib/out/publish/PublishManager.js',
  ) as {
    getPublishConfigs: (
      packager: unknown,
      targetOptions: unknown,
      arch: number,
      errorIfCannot: boolean,
    ) => Promise<unknown>;
    getPublishConfigsForUpdateInfo: (packager: unknown, publishConfigs: unknown, arch: number) => Promise<unknown>;
  };
  const { FileMatcher } = requireFromHere('app-builder-lib/out/fileMatcher.js') as {
    FileMatcher: new (
      from: string,
      to: string,
      macroExpander: (s: string) => string,
      patterns?: string[],
    ) => { createFilter: () => (file: string, stat: { isDirectory: () => boolean }) => boolean };
  };
  const extraTargets = (config: EffectiveConfig) => (config.extraResources ?? []).map((item) => item.to);
  const fileFilters = (config: EffectiveConfig) => (config.files ?? []).flatMap((item) => item.filter ?? []);
  const commonExtraTargets = [
    'icon.png',
    'slotbot',
    'notify-popup',
    'relay-server',
    'relay-server/mobile',
  ];

  it('★ 三份平台配置都继承公共 base，按平台隔离 sidecar 且 publish: null 阻断 app-update.yml', async () => {
    const win = await getConfig(ROOT, 'electron-builder.yml', null);
    const linux = await getConfig(ROOT, 'electron-builder-linux.yml', null);
    const mac = await getConfig(ROOT, 'electron-builder-mac.yml', null);

    expect(win.extends).toBe('electron-builder-base.yml');
    expect(linux.extends).toBe('electron-builder-base.yml');
    expect(mac.extends).toBe('electron-builder-base.yml');

    for (const [config, platformOptions] of [
      [win, win.win],
      [linux, linux.linux],
      [mac, mac.mac],
    ] as const) {
      await expect(validateConfiguration(config, { isEnabled: false })).resolves.toBeUndefined();
      expect(config.appId).toBe('com.cyberslots.desktop');
      expect(config.productName).toBe('CyberSlots');
      expect(config.publish).toBeNull();
      expect(config.directories?.output).toBe('dist');
      expect(config.npmRebuild).toBe(false);
      expect(config.asarUnpack).toEqual(['**/@lydell/node-pty*/**']);
      expect(fileFilters(config).slice(0, 2)).toEqual(['out/**', 'package.json']);
      expect(fileFilters(config)).toContain('!node_modules/@napi-rs/**');
      expect(fileFilters(config)).toContain('!node_modules/**/*.map');
      expect(extraTargets(config)).toEqual(commonExtraTargets);

      // electron-builder 显式 publish: null 时，PublishManager 不会推断 GitHub publisher 也不会写出 app-update.yml。
      const fakePackager = {
        config,
        platformSpecificBuildOptions: platformOptions,
        info: {
          repositoryInfo: Promise.resolve({ type: 'github', user: 'seeyaSisyphus', project: 'cyberslots' }),
          config,
          appInfo: { channel: null },
        },
      };
      const resolvedPub = await getPublishConfigs(fakePackager, null, 1, false);
      expect(resolvedPub).toBeNull();
      expect(await getPublishConfigsForUpdateInfo(fakePackager, resolvedPub, 1)).toBeNull();
    }

    // Windows 专有：computer-sidecar C# + notify-sidecar + .ico 资源 + NSIS 目标 + afterPack 品牌钩子。
    expect(win.win?.extraResources).toEqual([
      {
        from: 'resources/computer-sidecar',
        to: 'computer-sidecar',
        filter: ['DesktopSidecar.cs', 'sidecar.manifest', 'sidecar.exe', 'sidecar.dist.json'],
      },
      { from: 'resources/notify-sidecar', to: 'notify-sidecar' },
      { from: 'resources/icon.ico', to: 'icon.ico' },
    ]);
    expect(win.win?.target).toEqual([
      { target: 'nsis', arch: ['x64'] },
      { target: 'zip', arch: ['x64'] },
    ]);
    expect(win.nsis?.oneClick).toBe(false);
    expect(win.afterPack).toBe('scripts/after-pack.cjs');

    // Linux 专有：executableName + AppImage/deb/tar.gz + Python sidecar；不得继承 Windows 的 afterPack / notify-sidecar / .ico。
    expect(linux.executableName).toBe('cyberslots');
    expect(linux.linux?.extraResources).toEqual([
      {
        from: 'resources/computer-sidecar',
        to: 'computer-sidecar',
        filter: ['DesktopSidecar.py'],
      },
    ]);
    expect(linux.linux?.target).toEqual([
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
      { target: 'tar.gz', arch: ['x64'] },
    ]);
    expect(linux.afterPack).toBeUndefined();
    expect(linux.win).toBeUndefined();
    expect(extraTargets(linux)).not.toContain('icon.ico');
    expect(extraTargets(linux)).not.toContain('notify-sidecar');

    // macOS 专有：executableName + dmg/zip + arm64/x64 + hardenedRuntime + entitlements + icon + 截屏 TCC + JXA sidecar + ad-hoc 钩子；
    // 不得继承 Windows 的 afterPack / notify-sidecar / .ico。
    expect(mac.executableName).toBe('CyberSlots');
    expect(mac.afterPack).toBe('scripts/after-pack-mac.cjs');
    expect(mac.win).toBeUndefined();
    expect(extraTargets(mac)).not.toContain('icon.ico');
    expect(extraTargets(mac)).not.toContain('notify-sidecar');
    expect(mac.mac?.extraResources).toEqual([
      {
        from: 'resources/computer-sidecar',
        to: 'computer-sidecar',
        filter: ['DesktopSidecar.js'],
      },
    ]);
    expect(mac.mac?.target).toEqual([
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ]);
    expect(mac.mac?.hardenedRuntime).toBe(true);
    expect(mac.mac?.icon).toBe('resources/icon.icns');
    expect(mac.mac?.entitlements).toBe('resources/mac/entitlements.mac.plist');
    expect(mac.mac?.entitlementsInherit).toBe('resources/mac/entitlements.mac.plist');
    expect(typeof mac.mac?.extendInfo?.NSScreenCaptureUsageDescription).toBe('string');
    expect((mac.mac?.extendInfo?.NSScreenCaptureUsageDescription as string).length).toBeGreaterThan(10);

    // 用 FileMatcher 验证真实 resources/computer-sidecar 过滤结果互不串台。
    const sidecarDir = join(ROOT, 'resources', 'computer-sidecar');
    const diskEntries = readdirSync(sidecarDir);
    const allCandidates = [...new Set([...diskEntries, 'sidecar.exe', 'sidecar.dist.json'])];
    const matchNames = (patterns: string[] | undefined): string[] => {
      const matcher = new FileMatcher(sidecarDir, '/tmp/out/computer-sidecar', (s) => s, patterns);
      const filter = matcher.createFilter();
      return allCandidates
        .filter((name) => {
          const full = join(sidecarDir, name);
          const stat = existsSync(full) ? statSync(full) : { isDirectory: () => false };
          return filter(full, stat);
        })
        .sort();
    };
    expect(matchNames(win.win?.extraResources?.[0]?.filter)).toEqual([
      'DesktopSidecar.cs',
      'sidecar.dist.json',
      'sidecar.exe',
      'sidecar.manifest',
    ]);
    expect(matchNames(linux.linux?.extraResources?.[0]?.filter)).toEqual(['DesktopSidecar.py']);
    expect(matchNames(mac.mac?.extraResources?.[0]?.filter)).toEqual(['DesktopSidecar.js']);

    // 关键 macOS 构建资产必须真实存在且未被 .gitignore 忽略。
    for (const rel of [
      'resources/mac/entitlements.mac.plist',
      'resources/icon.icns',
      'resources/computer-sidecar/DesktopSidecar.js',
      'scripts/after-pack-mac.cjs',
    ]) {
      expect(existsSync(join(ROOT, rel)), `缺少 macOS 关键构建资产 ${rel}`).toBe(true);
      const ignored = spawnSync('git', ['check-ignore', '-q', rel], { cwd: ROOT });
      expect(ignored.status, `关键资产不得被 .gitignore 忽略：${rel}`).toBe(1);
    }
  });

  it('★ verifyArtifactAt 对合成 macOS 产物布局（framework/helper/Mach-O 架构与 .lproj）校验可过也可红', () => {
    function makeMachOHeader(arch: 'arm64' | 'x64'): Buffer {
      const buf = Buffer.alloc(32, 0);
      buf.writeUInt32LE(0xfeedfacf, 0);
      buf.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
      return buf;
    }
    function makeFatMachOHeader(archs: Array<'arm64' | 'x64'>, truncateSlice = false): Buffer {
      const headerSize = 8 + archs.length * 20;
      const slices = archs.map((arch) => makeMachOHeader(arch));
      const totalSize = headerSize + archs.length * 32 - (truncateSlice ? 16 : 0);
      const buf = Buffer.alloc(totalSize, 0);
      buf.writeUInt32BE(0xcafebabe, 0);
      buf.writeUInt32BE(archs.length, 4);
      archs.forEach((arch, idx) => {
        const off = headerSize + idx * 32;
        buf.writeUInt32BE(arch === 'arm64' ? 0x0100000c : 0x01000007, 8 + idx * 20);
        buf.writeUInt32BE(off, 8 + idx * 20 + 8);
        buf.writeUInt32BE(32, 8 + idx * 20 + 12);
        if (!truncateSlice || off + 32 <= totalSize) {
          slices[idx]!.copy(buf, off);
        }
      });
      return buf;
    }

    const outDir = mkdtempSync(join(tmpdir(), 'pack-mac-verify-'));
    try {
      const binaryFiles = [
        'CyberSlots.app/Contents/MacOS/CyberSlots',
        ...requiredDarwinFrameworkBinariesFor('CyberSlots', 'darwin'),
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty-darwin-arm64/pty.node',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty-darwin-arm64/spawn-helper',
      ];
      const dataFiles = [
        'CyberSlots.app/Contents/Info.plist',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/icudtl.dat',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/resources.pak',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/chrome_100_percent.pak',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/v8_context_snapshot.arm64.bin',
        'CyberSlots.app/Contents/Resources/app.asar',
        'CyberSlots.app/Contents/Resources/computer-sidecar/DesktopSidecar.js',
        'CyberSlots.app/Contents/Resources/relay-server/relay.js',
        'CyberSlots.app/Contents/Resources/icon.png',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
      ];
      for (const rel of binaryFiles) {
        mkdirSync(dirname(join(outDir, rel)), { recursive: true });
        writeFileSync(join(outDir, rel), makeMachOHeader('arm64'));
      }
      for (const rel of dataFiles) {
        mkdirSync(dirname(join(outDir, rel)), { recursive: true });
        writeFileSync(join(outDir, rel), 'x');
      }
      mkdirSync(
        join(outDir, 'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/en.lproj'),
        { recursive: true },
      );

      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).not.toThrow();

      // 缺少 x64 原生二进制与 x86_64 快照时，按 x64 校验必须红（防跨架构假绿）。
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'x64')).toThrow(/产物不完整/u);

      // 1 字节假桩 / 非 Mach-O 二进制在 requireMachO 下必须红。
      const stubPath = join(outDir, 'CyberSlots.app/Contents/MacOS/CyberSlots');
      expect(validateBinaryFile(stubPath, 'arm64', { requireMachO: true }).ok).toBe(true);
      writeFileSync(stubPath, 'x');
      expect(validateBinaryFile(stubPath, 'arm64', { requireMachO: true })).toEqual({
        ok: false,
        reason: 'invalid Mach-O binary (expected arm64)',
      });
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/invalid Mach-O binary/u);

      // 错误架构 Mach-O（x64 塞进 arm64 包）必须红；Fat Universal 二进制含 arm64+x64 切片则通过。
      writeFileSync(stubPath, makeMachOHeader('x64'));
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/Mach-O arch mismatch/u);
      writeFileSync(stubPath, makeFatMachOHeader(['arm64', 'x64']));
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).not.toThrow();

      // FAT 头完整但 arm64 slice 被截断超出 EOF，以及 thin 宣称超出 EOF 的 load commands 都必须红。
      writeFileSync(stubPath, makeFatMachOHeader(['arm64', 'x64'], true));
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/invalid Mach-O binary/u);
      const badLoadCmdThin = makeMachOHeader('arm64');
      badLoadCmdThin.writeUInt32LE(4, 16);
      badLoadCmdThin.writeUInt32LE(512, 20);
      writeFileSync(stubPath, badLoadCmdThin);
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/invalid Mach-O binary/u);

      // 0 字节主程序与缺少 Helper 二进制都必须红。
      writeFileSync(stubPath, '');
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/empty file/u);
      writeFileSync(stubPath, makeMachOHeader('arm64'));

      const gpuHelper = join(outDir, requiredDarwinFrameworkBinariesFor('CyberSlots', 'darwin')[3]!);
      rmSync(gpuHelper);
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/Helper \(GPU\)/u);
      mkdirSync(dirname(gpuHelper), { recursive: true });
      writeFileSync(gpuHelper, makeMachOHeader('arm64'));

      // 删掉关键 sidecar 资产也必须红。
      rmSync(join(outDir, 'CyberSlots.app/Contents/Resources/computer-sidecar/DesktopSidecar.js'));
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'arm64')).toThrow(/DesktopSidecar\.js/u);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('dist.mjs：未知参数 fail-closed、--check 探测模式与告警 done 摘要', () => {
  it('★ 已知合法组合解析正确；--check 切换为只探测模式', () => {
    const winDir = parseDistArgs(['--dir'], {});
    expect(winDir.check).toBe(false);
    expect(winDir.releaseEntry).toBe(false);
    expect(winDir.target).toBe(PACK_TARGETS.win32);

    const checkDir = parseDistArgs(['--dir', '--check'], {});
    expect(checkDir.check).toBe(true);
    expect(checkDir.target).toBe(PACK_TARGETS.win32);

    const checkLinux = parseDistArgs(['--linux', '--dir', '--check'], {});
    expect(checkLinux.check).toBe(true);
    expect(checkLinux.target).toBe(PACK_TARGETS.linux);

    const checkMac = parseDistArgs(['--mac', '--dir', '--check'], {});
    expect(checkMac.check).toBe(true);
    expect(checkMac.target).toBe(PACK_TARGETS.darwin);

    const macDmg = parseDistArgs(['--mac', '--target=dmg', '--arm64'], {});
    expect(macDmg.releaseEntry).toBe(true);
    expect(macDmg.target).toBe(PACK_TARGETS.darwin);

    const desktop = parseDistArgs(['--dir', '--profile=desktop-only'], {});
    expect(desktop.profile).toBe('desktop-only');

    const desktopSpaced = parseDistArgs(['--dir', '--profile', 'desktop-only'], {});
    expect(desktopSpaced.profile).toBe('desktop-only');
  });

  it('★ 未知参数 / 多余位置参数 / 非法 profile / 冲突组合一律抛 DistUsageError（绝不静默进打包）', () => {
    for (const bad of [
      ['--unknown'],
      ['--dir', '--bogus'],
      ['--target=dmg'],
      ['--target'],
      ['-x'],
      ['build'],
      ['desktop-only'], // 缺 --profile 的裸位置参数
      ['--profile'],
      ['--profile', '--dir'],
      ['--profile='],
      ['--profile=mobile-only'],
      ['--profile', 'mobile-only'],
      ['--dir', '--installer'],
      ['--dir', '--portable'],
      ['--check', '--skip-lock-gate'],
      ['--mac', '--installer'],
      ['--mac', '--portable'],
      ['--mac', '--arm64', '--x64'],
      ['--linux', '--arm64'],
      ['--mac', '--dir', '--target=dmg'],
      ['--linux', '--installer'],
    ]) {
      expect(() => parseDistArgs(bad, {}), bad.join(' ')).toThrow(DistUsageError);
    }
  });

  it('★ 真实 CLI 对未知参数与矛盾开关以非零退出（不触发打包）', () => {
    const unknown = spawnSync(process.execPath, ['scripts/dist.mjs', '--dir', '--unknown-flag'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('未知参数：--unknown-flag');

    const conflict = spawnSync(process.execPath, ['scripts/dist.mjs', '--check', '--skip-lock-gate'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(conflict.status).toBe(2);
    expect(conflict.stderr).toContain('--check 与 --skip-lock-gate 冲突');

    const help = execFileSync(process.execPath, ['scripts/dist.mjs', '--help'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(help).toContain('--check');
  });

  it('★ 告警档有失败时把失败条数写进 done 行，干净时保持原样', () => {
    expect(formatDoneLine([])).toBe('\n[dist] done');
    expect(formatDoneLine(['node scripts/pricing-check.mjs --selftest'])).toBe(
      '\n[dist] done（注意：1 项告警档未通过）',
    );
    expect(formatDoneLine(['a', 'b'])).toBe('\n[dist] done（注意：2 项告警档未通过）');
  });
});

describe('dist.mjs：打包子进程堆上限（NODE_OPTIONS）防全量 tsc 冷检查 OOM', () => {
  it('★ 默认补 4096MB；已有其他 NODE_OPTIONS 时追加；用户显式 max-old-space-size 不覆盖', () => {
    expect(withHeapNodeOptions(undefined)).toBe('--max-old-space-size=4096');
    expect(withHeapNodeOptions('')).toBe('--max-old-space-size=4096');
    expect(withHeapNodeOptions('  ')).toBe('--max-old-space-size=4096');
    expect(withHeapNodeOptions('--trace-warnings')).toBe('--trace-warnings --max-old-space-size=4096');
    expect(withHeapNodeOptions('--max-old-space-size=6144')).toBe('--max-old-space-size=6144');
    expect(withHeapNodeOptions('--trace-warnings --max_old_space_size=8192')).toBe(
      '--trace-warnings --max_old_space_size=8192',
    );
  });

  it('★ buildEnv 把堆上限接入子进程环境，且真实 Node 子进程 heap_size_limit 超 3.5GB', () => {
    const prev = process.env.NODE_OPTIONS;
    try {
      delete process.env.NODE_OPTIONS;
      const env = buildEnv();
      expect(env.NODE_OPTIONS).toContain('--max-old-space-size=4096');
      const out = execFileSync(
        process.execPath,
        ['-e', "process.stdout.write(String(require('v8').getHeapStatistics().heap_size_limit))"],
        { encoding: 'utf8', env: { ...env, CI: '' } },
      );
      expect(Number(out) / 1024 / 1024).toBeGreaterThan(3.5 * 1024);
    } finally {
      if (prev === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prev;
    }
  });
});

describe('macOS 1.0.2 打包缺陷回归守卫（跨架构 pty 与运行期 peerDependencies）', () => {
  const req = createRequire(import.meta.url);

  it('★ macOS 单架构/显式目标与全量发布参数必须与 electron-builder-mac.yml 实际解析架构一致（P0-1 防回归）', async () => {
    const builder = req('electron-builder/out/builder') as {
      createYargs: () => { command?: unknown };
      configureBuildCommand: (y: unknown) => { parseSync: (argv: string[]) => Record<string, unknown> };
      normalizeOptions: (args: Record<string, unknown>) => { targets: Map<unknown, Map<number, string[]>> };
    };
    const { getConfig } = req('app-builder-lib/out/util/config/config.js') as {
      getConfig: (
        projectDir: string,
        configPath: string | null,
        configFromOptions: null,
      ) => Promise<{ mac?: unknown }>;
    };
    const { Platform } = req('app-builder-lib') as { Platform: { MAC: unknown } };
    const { Arch } = req('builder-util') as { Arch: Record<number, string> };
    const { computeArchToTargetNamesMap } = req('app-builder-lib/out/targets/targetFactory') as {
      computeArchToTargetNamesMap: (
        archToType: Map<number, string[]> | undefined,
        packager: { getPrimaryPackageInfo: () => Promise<unknown>; platformSpecificBuildOptions: unknown },
        platform: unknown,
      ) => Map<number, string[]>;
    };
    const macCfg = await getConfig(ROOT, 'electron-builder-mac.yml', null);
    const macPackager = {
      getPrimaryPackageInfo: async () => ({}),
      platformSpecificBuildOptions: macCfg.mac,
    };
    const resolveForArgs = (ebArgs: string[]) => {
      const parsed = builder.configureBuildCommand(builder.createYargs()).parseSync(ebArgs);
      const normalized = builder.normalizeOptions(parsed);
      return computeArchToTargetNamesMap(normalized.targets.get(Platform.MAC), macPackager, Platform.MAC);
    };

    const x64Args = buildElectronBuilderArgs(PACK_TARGETS.darwin, ['--mac', '--x64']);
    expect(x64Args).toEqual(['--mac', 'dmg', 'zip', '--x64', '--publish', 'never']);
    expect([...resolveForArgs(x64Args).entries()]).toEqual([[1, ['dmg', 'zip']]]);

    const arm64Args = buildElectronBuilderArgs(PACK_TARGETS.darwin, ['--mac', '--arm64']);
    expect(arm64Args).toEqual(['--mac', 'dmg', 'zip', '--arm64', '--publish', 'never']);
    expect([...resolveForArgs(arm64Args).entries()]).toEqual([[3, ['dmg', 'zip']]]);

    // 显式单目标不带架构时 electron-builder 仅打宿主架构，resolveEffectiveArchs 必须同口径（防止校验/提示错判另一架构）
    const hostMacArch = process.arch === 'x64' ? 'x64' : 'arm64';
    for (const cliArgv of [
      ['--mac'],
      ['--mac', '--x64'],
      ['--mac', '--arm64'],
      ['--mac', '--target=zip'],
      ['--mac', '--target=dmg'],
      ['--mac', '--target=zip', '--x64'],
      ['--mac', '--target=dmg', '--arm64'],
      ['--mac', '--dir'],
    ]) {
      const ebArgs = buildElectronBuilderArgs(PACK_TARGETS.darwin, cliArgv);
      const resolvedMap = resolveForArgs(ebArgs);
      const builderArchs = [...resolvedMap.keys()].map((id) => Arch[id]).sort();
      const expectedArchs = [...resolveEffectiveArchs(PACK_TARGETS.darwin, cliArgv, hostMacArch)].sort();
      expect(builderArchs, cliArgv.join(' ')).toEqual(expectedArchs);
    }

    // --dir 模式不附带 dmg/zip，仍保持单架构 dir
    expect(buildElectronBuilderArgs(PACK_TARGETS.darwin, ['--mac', '--dir', '--x64'])).toEqual([
      '--mac',
      '--dir',
      '--x64',
    ]);
  });

  it('★ verifyArtifactAt 在单架构 macOS 包混入异架构 node-pty 时必须报错（P0-1 防回归）', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'cs-pty-cross-arch-'));
    try {
      const makeMachO = (arch: 'arm64' | 'x64'): Buffer => {
        const buf = Buffer.alloc(64);
        buf.writeUInt32LE(0xfeedfacf, 0);
        buf.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
        buf.writeUInt32LE(0, 16);
        buf.writeUInt32LE(0, 20);
        return buf;
      };
      for (const rel of [
        'CyberSlots.app/Contents/MacOS/CyberSlots',
        ...requiredDarwinFrameworkBinariesFor('CyberSlots', 'darwin'),
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-x64/pty.node',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-x64/spawn-helper',
      ]) {
        mkdirSync(dirname(join(outDir, rel)), { recursive: true });
        writeFileSync(join(outDir, rel), makeMachO('x64'));
      }
      for (const rel of [
        'CyberSlots.app/Contents/Info.plist',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/icudtl.dat',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/resources.pak',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/chrome_100_percent.pak',
        'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/v8_context_snapshot.x86_64.bin',
        'CyberSlots.app/Contents/Resources/app.asar',
        'CyberSlots.app/Contents/Resources/computer-sidecar/DesktopSidecar.js',
        'CyberSlots.app/Contents/Resources/relay-server/relay.js',
        'CyberSlots.app/Contents/Resources/icon.png',
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json',
      ]) {
        mkdirSync(dirname(join(outDir, rel)), { recursive: true });
        writeFileSync(join(outDir, rel), 'x');
      }
      mkdirSync(
        join(outDir, 'CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/en.lproj'),
        { recursive: true },
      );

      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'x64')).not.toThrow();

      // 注入异架构 arm64 pty.node（模拟 arm64 包覆盖或污染 x64 产物）→ 必须拦截
      const arm64Pty = join(
        outDir,
        'CyberSlots.app/Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty/node_modules/@lydell/node-pty-darwin-arm64/pty.node',
      );
      mkdirSync(dirname(arm64Pty), { recursive: true });
      writeFileSync(arm64Pty, makeMachO('arm64'));
      expect(() => verifyArtifactAt(outDir, PACK_TARGETS.darwin, 'x64')).toThrow(/混入异架构原生包/u);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('★ package.json dependencies 必须覆盖所有运行期非可选 peerDependencies 与主/预加载源码外部依赖（P0-2 防回归）', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const prodDeps = pkg.dependencies ?? {};
    expect(prodDeps.zod).toBeTruthy();

    // 1) 传递检查 dependencies -> non-optional peerDependencies 是否都能在运行期 node_modules 中解析
    const resolvePkgJson = (pkgName: string, fromDir: string): string | null => {
      let dir = fromDir;
      while (true) {
        const cand = join(dir, 'node_modules', pkgName, 'package.json');
        if (existsSync(cand)) return cand;
        const parent = dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
    };
    const visited = new Set<string>();
    const missingPeers: string[] = [];
    const walk = (pkgName: string, fromDir: string): void => {
      const pjPath = resolvePkgJson(pkgName, fromDir);
      if (!pjPath) {
        missingPeers.push(`${pkgName} (from ${fromDir}) package.json missing in node_modules`);
        return;
      }
      if (visited.has(pjPath)) return;
      visited.add(pjPath);
      const pjDir = dirname(pjPath);
      const manifest = JSON.parse(readFileSync(pjPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      };
      for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
        if (manifest.peerDependenciesMeta?.[peer]?.optional === true) continue;
        if (prodDeps[peer] || manifest.dependencies?.[peer]) continue;
        missingPeers.push(`${pkgName} -> peerDependency "${peer}" missing from package.json dependencies`);
      }
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        walk(dep, pjDir);
      }
    };
    for (const dep of Object.keys(prodDeps)) {
      walk(dep, ROOT);
    }
    expect(missingPeers).toEqual([]);

    // 2) AST 扫描 src/main 与 src/preload 运行期 value import（跳过类型导入/测试文件/fixtures），防止漏进 devDependencies
    const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
    const pkgNameOf = (spec: string): string | null => {
      if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@shared') || spec.startsWith('@main') || spec.startsWith('@preload') || spec.startsWith('virtual:')) {
        return null;
      }
      if (builtins.has(spec) || spec === 'electron') return null;
      if (spec.startsWith('@')) {
        const [scope, name] = spec.split('/');
        return scope && name ? `${scope}/${name}` : spec;
      }
      return spec.split('/')[0] ?? null;
    };
    const collectFiles = (dir: string, acc: string[] = []): string[] => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'fixtures' || ent.name === '__tests__') continue;
          collectFiles(full, acc);
        } else if (/\.(?:ts|tsx|mts|mjs)$/u.test(ent.name) && !/\.test\./u.test(ent.name) && !ent.name.endsWith('.d.ts')) {
          acc.push(full);
        }
      }
      return acc;
    };
    const missingRuntimeImports: string[] = [];
    for (const rootDir of [join(ROOT, 'src/main'), join(ROOT, 'src/preload'), join(ROOT, 'src/shared')]) {
      for (const file of collectFiles(rootDir)) {
        const code = readFileSync(file, 'utf8');
        const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
        const checkSpec = (spec: string): void => {
          const pkgName = pkgNameOf(spec);
          if (pkgName && !prodDeps[pkgName]) {
            missingRuntimeImports.push(`${file.slice(ROOT.length + 1)}: ${pkgName} (from "${spec}")`);
          }
        };
        const visit = (node: ts.Node): void => {
          if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
            checkSpec(node.moduleSpecifier.text);
          } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            checkSpec(node.moduleSpecifier.text);
          } else if (
            ts.isCallExpression(node) &&
            node.arguments.length >= 1 &&
            ts.isStringLiteral(node.arguments[0]!) &&
            ((ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
              node.expression.kind === ts.SyntaxKind.ImportKeyword)
          ) {
            checkSpec(node.arguments[0].text);
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
    }
    expect(missingRuntimeImports).toEqual([]);
  });

  it('★ release.yml macOS 校验与发布只认当前 matrix.arch 产物、核查 app.asar 含 zod、验证 ad-hoc 开关与资源隔离', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
    expect(workflow).toContain('dist/CyberSlots-*-mac-"${ARCH}".dmg dist/CyberSlots-*-mac-"${ARCH}".zip');
    expect(workflow).toContain('node-pty-darwin-${other_arch}');
    expect(workflow).toContain('/node_modules/zod/index.js');
    expect(workflow).toContain('/node_modules/zod/v4/index.js');

    // ad-hoc 开关只允许出现在 unnotarized 构建步骤，不得出现在 signed + notarized 步骤。
    const signedMatch = /- name: Build & package \(signed \+ notarized\)[\s\S]*?run: node scripts\/dist\.mjs/u.exec(workflow);
    const adhocMatch = /- name: Build & package \(ad-hoc signed, unnotarized\)[\s\S]*?run: node scripts\/dist\.mjs/u.exec(workflow);
    expect(signedMatch).not.toBeNull();
    expect(adhocMatch).not.toBeNull();
    expect(signedMatch?.[0]).not.toContain('CS_MAC_ADHOC_SIGN');
    expect(adhocMatch?.[0]).toContain("CS_MAC_ADHOC_SIGN: '1'");

    // 校验段无条件核验 codesign 与死配置/异平台侧车隔离。
    expect(workflow).toContain('app-update.yml');
    expect(workflow).toContain('notify-sidecar');
    expect(workflow).toContain('DesktopSidecar.js');
    expect(workflow).toContain('for foreign_sidecar in DesktopSidecar.cs DesktopSidecar.py sidecar.manifest; do');
    expect(workflow).toContain('codesign --verify --deep --strict --verbose=2 "$app_dir"');
    expect(workflow).toContain('Identifier=com.cyberslots.desktop');
    expect(workflow).toContain('Signature=adhoc');
  });
});

describe('after-pack-mac：macOS ad-hoc 由内向外签名钩子', () => {
  const req = createRequire(import.meta.url);
  type SignTarget = { path: string; kind: 'macho' | 'bundle' | 'app'; depth: number };
  const {
    shouldRunAdHocSign,
    isMachOFile,
    collectAdHocSignTargets,
    buildCodesignArgs,
    adHocSignApp,
  } = req('../scripts/after-pack-mac.cjs') as {
    shouldRunAdHocSign: (context: unknown, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => boolean;
    isMachOFile: (filePath: string) => boolean;
    collectAdHocSignTargets: (appPath: string) => SignTarget[];
    buildCodesignArgs: (target: SignTarget, entitlementsPath?: string) => string[];
    adHocSignApp: (
      appPath: string,
      opts?: { entitlementsPath?: string; execCodesign?: (args: string[]) => void },
    ) => SignTarget[];
  };

  it('shouldRunAdHocSign 仅在 darwin + CS_MAC_ADHOC_SIGN=1 + 无 CSC_LINK 时触发', () => {
    const darwinCtx = { electronPlatformName: 'darwin' };
    expect(shouldRunAdHocSign(darwinCtx, { CS_MAC_ADHOC_SIGN: '1' }, 'darwin')).toBe(true);
    expect(shouldRunAdHocSign(darwinCtx, { CS_MAC_ADHOC_SIGN: '1', CSC_LINK: '   ' }, 'darwin')).toBe(true);
    expect(shouldRunAdHocSign(darwinCtx, { CS_MAC_ADHOC_SIGN: '1' }, 'linux')).toBe(false);
    expect(shouldRunAdHocSign(darwinCtx, { CS_MAC_ADHOC_SIGN: '1' }, 'win32')).toBe(false);
    expect(shouldRunAdHocSign({ electronPlatformName: 'linux' }, { CS_MAC_ADHOC_SIGN: '1' }, 'darwin')).toBe(false);
    expect(shouldRunAdHocSign(null, { CS_MAC_ADHOC_SIGN: '1' }, 'darwin')).toBe(false);
    expect(shouldRunAdHocSign(darwinCtx, {}, 'darwin')).toBe(false);
    expect(shouldRunAdHocSign(darwinCtx, { CS_MAC_ADHOC_SIGN: '0' }, 'darwin')).toBe(false);
    expect(shouldRunAdHocSign(darwinCtx, { CS_MAC_ADHOC_SIGN: '1', CSC_LINK: 'base64-cert' }, 'darwin')).toBe(false);
  });

  it('isMachOFile 精确识别 Thin 32/64 与 Fat 32/64，并排除 Java .class 与非 Mach-O 文件', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-macho-probe-'));
    try {
      const writeBuf = (name: string, buf: Buffer): string => {
        const p = join(dir, name);
        writeFileSync(p, buf);
        return p;
      };

      const thin64Le = Buffer.alloc(32);
      thin64Le.writeUInt32LE(0xfeedfacf, 0);
      expect(isMachOFile(writeBuf('thin64-le', thin64Le))).toBe(true);

      const thin64Be = Buffer.alloc(32);
      thin64Be.writeUInt32BE(0xfeedfacf, 0);
      expect(isMachOFile(writeBuf('thin64-be', thin64Be))).toBe(true);

      const thin32Le = Buffer.alloc(28);
      thin32Le.writeUInt32LE(0xfeedface, 0);
      expect(isMachOFile(writeBuf('thin32-le', thin32Le))).toBe(true);

      const thin32Be = Buffer.alloc(28);
      thin32Be.writeUInt32BE(0xfeedface, 0);
      expect(isMachOFile(writeBuf('thin32-be', thin32Be))).toBe(true);

      const fat32 = Buffer.alloc(8 + 2 * 20);
      fat32.writeUInt32BE(0xcafebabe, 0);
      fat32.writeUInt32BE(2, 4);
      expect(isMachOFile(writeBuf('fat32', fat32))).toBe(true);

      const fat64 = Buffer.alloc(8 + 2 * 32);
      fat64.writeUInt32BE(0xcafebabf, 0);
      fat64.writeUInt32BE(2, 4);
      expect(isMachOFile(writeBuf('fat64', fat64))).toBe(true);

      // Java .class 魔数同为 0xcafebabe，但 4..7 字节主版本号 >= 45（远大于 MAX_FAT_ARCH_COUNT=16）。
      const javaClass = Buffer.alloc(64);
      javaClass.writeUInt32BE(0xcafebabe, 0);
      javaClass.writeUInt16BE(0, 4);
      javaClass.writeUInt16BE(55, 6);
      expect(isMachOFile(writeBuf('Main.class', javaClass))).toBe(false);

      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
      expect(isMachOFile(writeBuf('icon.png', png))).toBe(false);
      expect(isMachOFile(writeBuf('DesktopSidecar.js', Buffer.from('#!/usr/bin/env osascript -l JavaScript\n')))).toBe(false);
      expect(isMachOFile(writeBuf('empty', Buffer.alloc(0)))).toBe(false);
      expect(isMachOFile(writeBuf('too-short', Buffer.alloc(16)))).toBe(false);
      expect(isMachOFile(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ adHocSignApp 严格按 Mach-O → .framework → 嵌套 .app → 顶层 .app 由内向外签名、跳过符号链接并在 verify 失败时抛错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-adhoc-sign-'));
    try {
      const appPath = join(dir, 'CyberSlots.app');
      const entitlementsPath = join(ROOT, 'resources/mac/entitlements.mac.plist');
      const machO = Buffer.alloc(32);
      machO.writeUInt32LE(0xfeedfacf, 0);

      const machoFiles = [
        'Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib',
        'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler',
        'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework',
        'Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt',
        'Contents/Frameworks/CyberSlots Helper.app/Contents/MacOS/CyberSlots Helper',
        'Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty-darwin-arm64/pty.node',
        'Contents/Resources/app.asar.unpacked/node_modules/@lydell/node-pty-darwin-arm64/spawn-helper',
        'Contents/MacOS/CyberSlots',
      ];
      for (const rel of machoFiles) {
        const full = join(appPath, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, machO);
      }
      for (const rel of ['Contents/Resources/app.asar', 'Contents/Resources/icon.icns']) {
        const full = join(appPath, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, 'non-macho-payload');
      }

      // 真实 Electron Framework 内含 Versions/Current -> A 符号链接，遍历必须跳过防重复与乱序。
      const versionsA = join(appPath, 'Contents/Frameworks/Electron Framework.framework/Versions/A');
      const versionsCurrent = join(appPath, 'Contents/Frameworks/Electron Framework.framework/Versions/Current');
      symlinkSync(versionsA, versionsCurrent, process.platform === 'win32' ? 'junction' : 'dir');

      const targets = collectAdHocSignTargets(appPath);
      const targetPaths = targets.map((t) => t.path);
      expect(targetPaths).not.toContain(join(appPath, 'Contents/Resources/app.asar'));
      expect(targetPaths).not.toContain(join(appPath, 'Contents/Resources/icon.icns'));
      expect(targetPaths.some((p) => p.includes(`${join('Versions', 'Current')}`))).toBe(false);

      const calls: string[][] = [];
      adHocSignApp(appPath, {
        entitlementsPath,
        execCodesign: (args) => {
          calls.push(args);
        },
      });

      expect(calls.length).toBe(targets.length + 1);
      const verifyCall = calls[calls.length - 1]!;
      expect(verifyCall).toEqual(['--verify', '--deep', '--strict', '--verbose=2', appPath]);

      const signCalls = calls.slice(0, -1);
      const signedPaths = signCalls.map((args) => args[args.length - 1]!);
      const idx = (rel: string): number => signedPaths.indexOf(rel ? join(appPath, rel) : appPath);

      const electronFw = 'Contents/Frameworks/Electron Framework.framework';
      const squirrelFw = 'Contents/Frameworks/Squirrel.framework';
      const helperApp = 'Contents/Frameworks/CyberSlots Helper.app';

      // Phase 1 Mach-O 叶子均在 Phase 2 .framework 之前
      for (const leaf of machoFiles) {
        expect(idx(leaf), leaf).toBeGreaterThanOrEqual(0);
        expect(idx(leaf), leaf).toBeLessThan(idx(electronFw));
        expect(idx(leaf), leaf).toBeLessThan(idx(squirrelFw));
      }
      // Phase 2 .framework 均在 Phase 3 嵌套 Helper .app 之前（即便同路径深度）
      expect(idx(electronFw)).toBeLessThan(idx(helperApp));
      expect(idx(squirrelFw)).toBeLessThan(idx(helperApp));
      // Phase 3 嵌套 .app 在 Phase 4 顶层 .app 之前
      expect(idx(helperApp)).toBeLessThan(idx(''));
      expect(idx('')).toBe(signCalls.length - 1);

      // 参数核对：严禁 --options runtime；仅 .app 附带 --entitlements
      for (let i = 0; i < signCalls.length; i += 1) {
        const args = signCalls[i]!;
        const target = targets[i]!;
        expect(args.slice(0, 4)).toEqual(['--force', '--sign', '-', '--timestamp=none']);
        expect(args).not.toContain('--options');
        expect(args).not.toContain('runtime');
        expect(buildCodesignArgs(target, entitlementsPath)).toEqual(args);
        if (target.kind === 'app') {
          expect(args).toContain('--entitlements');
          expect(args).toContain(entitlementsPath);
        } else {
          expect(args).not.toContain('--entitlements');
        }
      }

      // 负向用例（契约 203）：--verify 失败时必须向外抛出，绝不静默吞错
      expect(() =>
        adHocSignApp(appPath, {
          entitlementsPath,
          execCodesign: (args) => {
            if (args[0] === '--verify') throw new Error('codesign verify failed');
          },
        }),
      ).toThrow(/codesign verify failed/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
