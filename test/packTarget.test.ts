import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PACK_TARGET,
  PACK_TARGETS,
  PACK_TARGET_PLATFORMS,
  appOutDirNameFor,
  packTargetFor,
  resolvePackTarget,
  resolveProfile,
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

  it('appOutDirNameFor 按平台换算；未知平台回落 Windows（不抛、不静默给空）', () => {
    expect(appOutDirNameFor('win32')).toBe('win-unpacked');
    expect(appOutDirNameFor('linux')).toBe('linux-unpacked');
    expect(appOutDirNameFor('plan9')).toBe('win-unpacked');
    expect(packTargetFor(undefined).platform).toBe('win32');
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
      const yml = readFileSync(join(ROOT, target.configFile), 'utf8');
      const declared = topLevelScalar(yml, 'executableName') ?? topLevelScalar(yml, 'productName');
      expect(declared, `${target.configFile} 既没有 executableName 也没有 productName`).toBeTruthy();
      // Windows 的产物名由 productName 派生（builder 的惯例），其余平台用 executableName 原文。
      const expected = target.platform === 'win32' ? `${declared}.exe` : declared;
      expect(target.executableName, `${target.configFile} 声明的是 ${declared}，平台表却写 ${target.executableName}`).toBe(
        expected,
      );
    }
  });

  it('★ 原生依赖实体路径与已验证的良好产物一致（本机有产物时逐条核对；CI 无产物则跳过）', () => {
    const target = packTargetFor(process.platform);
    const outDir = join(ROOT, 'dist', target.appOutDirName);
    if (!existsSync(join(outDir, 'resources', 'app.asar'))) return; // 无产物：本机没打过这个平台的包
    expect(existsSync(join(outDir, target.executableName)), `产物缺主程序 ${target.executableName}`).toBe(true);
    for (const entry of target.nativeUnpackedEntries) {
      expect(existsSync(join(outDir, entry)), `产物缺 asarUnpack 实体 ${entry}`).toBe(true);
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

  it('★ dist.mjs 的占用闸口两处都带目标平台，builder 也按平台取配置', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'dist.mjs'), 'utf8');
    expect(src).toMatch(/resolvePackTarget\(/u);
    const gateCalls = src.match(/assertOutputDirFree\(ROOT[^)]*\)/gu) ?? [];
    // 两道：排在耗时前置检查之前的「早失败」+ 紧邻破坏性步骤的「兜住等待期启动」
    expect(gateCalls.length, '占用闸口应有两道').toBe(2);
    for (const call of gateCalls) expect(call, `闸口未带目标平台：${call}`).toMatch(/TARGET/u);
    expect(src).toMatch(/appOutDirFrom\(ROOT, TARGET\)/u); // 完整性校验 / 数据目录指针同源
    expect(src).toMatch(/configArgs\(\)/u); // 非默认平台必须显式 --config
  });
});
