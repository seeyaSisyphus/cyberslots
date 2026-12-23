import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  appOutDirFrom,
  assertOutputDirFree,
  collectProcProcesses,
  decideOutputDirOccupancy,
  evaluateOccupancy,
  formatOccupancyMessage,
  inspectOutputDirOccupancy,
  LOCK_PROBE_SUFFIX,
  normalizePath,
  outputDirFromConfig,
  parseProcessList,
  probeNestedFiles,
  probeRenameLocks,
  probeTargets,
} from '../scripts/lock-guard.mjs';
import { PACK_TARGETS } from '../scripts/pack-target.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * lock-guard 契约：判「打包目标目录是否被占用」。
 *
 * 为什么值得一测（2026-10-09 实测纠偏）：这个判据的失效是**静默**的 —— 它一瞎，
 * 破坏性打包（electron-builder 的 emptyDir → copyDir）就会在占用状态下开跑，
 * 留下「被掏空但没重建」的残骸（exe/DLL 因占用幸存、其余全失，且进程照常运行掩盖产物已废）。
 * 原实现只靠 `renameSync` 探测，而 Windows 上「运行中的映像（exe/dll）」**可改名、不可删除**
 * （实测：跑起来的 ping.exe 改名成功、unlink EPERM；本机 32 个 CyberSlots 进程运行时
 * CyberSlots.exe/icudtl.dat 改名均成功，只有 resources/app.asar 报 EBUSY）——
 * 也就是说：主判据必须是「有没有进程正从目标目录运行」，改名探测只能当补充信号。
 *
 * 本文件锁四件事：
 *   ① 进程判据只认「目录内」，不吃同前缀的兄弟目录（`win-unpacked-old` 不得误伤）；
 *   ② 探测面与输出目录必须同源（配置改了不能静默探错目录）、残骸必须自愈（否则探测面静默缩水）；
 *   ③ 判定与正文：占用即阻断、空闲放行、扫描故障在 Windows 阻断（不得静默放行）；
 *   ④ **平台面**（2026-10-16 补）：配置 / appOutDir 目录名 / 探测面 / 阻断正文的出路全部按平台取 ——
 *      此前一律写死 Windows 口径，Linux 产物在闸口眼里是「目录不存在 → 跳过探测 → 通过」，
 *      而 `pack:dir:linux` 又直接调 builder，于是「7 个进程正从 dist/linux-unpacked 运行」
 *      时打包照跑，会把正在运行的应用目录整体掏空重建。
 */

/** 造一个最小仓库：electron-builder.yml + <output>/win-unpacked 及若干真实产物文件。 */
function makeRepo({ output = 'dist', yml = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cs-lockguard-'));
  if (yml) writeFileSync(join(root, 'electron-builder.yml'), `appId: x\ndirectories:\n  output: ${output}\nwin:\n  target: []\n`);
  const outDir = join(root, output, 'win-unpacked');
  mkdirSync(join(outDir, 'resources'), { recursive: true });
  mkdirSync(join(outDir, 'locales'), { recursive: true });
  writeFileSync(join(outDir, 'CyberSlots.exe'), 'exe');
  writeFileSync(join(outDir, 'icudtl.dat'), 'icu');
  writeFileSync(join(outDir, 'resources/app.asar'), 'asar');
  writeFileSync(join(outDir, 'locales/en-US.pak'), 'pak');
  return { root, outDir };
}

/** 注入式进程清单（不碰真机进程表，判定必须可复现）。 */
type FakeProc = { pid?: number; name?: string; path?: string };
const withProcesses = (processes: Array<FakeProc | null | undefined>) => () => ({ processes, error: null, note: [] });

const proc = (pid: number, path: string, name = 'x') => ({ pid, name, path });

describe('lock-guard：打包目标目录占用判据', () => {
  describe('decideOutputDirOccupancy（纯决策：目录内才算占用）', () => {
    const outDir = 'D:\\repo\\dist\\win-unpacked';

    it('目录内的进程 → 命中', () => {
      const hit = decideOutputDirOccupancy({
        outDir,
        processes: [proc(1, 'D:\\repo\\dist\\win-unpacked\\CyberSlots.exe')],
      });
      expect(hit.map((p) => p.pid)).toEqual([1]);
    });

    it('目录本身被当作映像路径 → 命中（ELECTRON_RUN_AS_NODE 子进程同路径，天然覆盖）', () => {
      expect(decideOutputDirOccupancy({ outDir, processes: [proc(6, 'D:\\repo\\dist\\win-unpacked')] })).toHaveLength(1);
    });

    it('★ 同前缀的兄弟目录不得误伤（win-unpacked-old / win-unpacked44）', () => {
      const hit = decideOutputDirOccupancy({
        outDir,
        processes: [
          proc(3, 'D:\\repo\\dist\\win-unpacked-old\\CyberSlots.exe'),
          proc(4, 'D:\\repo\\dist\\win-unpacked44\\CyberSlots.exe'),
        ],
      });
      expect(hit).toEqual([]);
    });

    it('目录外的进程不得误伤（含打包自身用的 node / electron）', () => {
      const hit = decideOutputDirOccupancy({
        outDir,
        processes: [proc(5, 'D:\\repo\\node_modules\\electron\\dist\\electron.exe'), proc(7, 'C:\\Program Files\\nodejs\\node.exe')],
      });
      expect(hit).toEqual([]);
    });

    it('大小写与分隔符不敏感（Windows 口径）', () => {
      const hit = decideOutputDirOccupancy({
        outDir,
        processes: [proc(2, 'd:/repo/dist/WIN-UNPACKED/CyberSlots.exe')],
      });
      expect(hit.map((p) => p.pid)).toEqual([2]);
    });

    it('路径为空的条目直接忽略（不抛）', () => {
      expect(decideOutputDirOccupancy({ outDir, processes: [proc(8, ''), { pid: 9 }, null] })).toEqual([]);
    });

    it('normalizePath 去尾斜杠并统一分隔符', () => {
      expect(normalizePath('D:\\Repo\\dist\\win-unpacked\\')).toBe('d:/repo/dist/win-unpacked');
    });
  });

  describe('输出目录单一真源（与 electron-builder.yml 同源）', () => {
    it('认顶层 directories.output', () => {
      const { root } = makeRepo({ output: 'dist44' });
      try {
        expect(outputDirFromConfig(root)).toBe('dist44');
        expect(appOutDirFrom(root).endsWith(join('dist44', 'win-unpacked'))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('注释行不得被当成配置', () => {
      const root = mkdtempSync(join(tmpdir(), 'cs-lockguard-cfg-'));
      try {
        writeFileSync(join(root, 'electron-builder.yml'), 'directories:\n  # output: wrong\n  output: dist9\n');
        expect(outputDirFromConfig(root)).toBe('dist9');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('配置缺失/文件不存在 → 回落 dist', () => {
      const { root } = makeRepo({ yml: false });
      try {
        expect(outputDirFromConfig(root)).toBe('dist');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  /**
   * 公共配置下沉后 `directories.output` 只写在 electron-builder-base.yml，平台文件只剩
   * `extends`。旧实现只读平台文件 → 读不到 output → 恰好回落 `dist`，与当前 base 相同，
   * 所以**现在全绿、换目录即假绿**（契约 340）。这组用例锁「沿真实 extends 字符串解析」。
   */
  describe('输出目录沿 extends 链解析（契约 340）', () => {
    const withConfig = (files: Record<string, string>) => {
      const root = mkdtempSync(join(tmpdir(), 'cs-lockguard-extends-'));
      for (const [name, body] of Object.entries(files)) {
        const abs = join(root, name);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, body);
      }
      return root;
    };

    it('★ 父配置的 directories.output 必须被继承（旧实现回落 dist 会在此红）', () => {
      const root = withConfig({
        'electron-builder.yml': 'extends: electron-builder-base.yml\nwin:\n  target: []\n',
        'electron-builder-base.yml': 'directories:\n  output: distBase\n',
      });
      try {
        expect(outputDirFromConfig(root)).toBe('distBase');
        expect(appOutDirFrom(root).endsWith(join('distBase', 'win-unpacked'))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('多级 extends 递归解析；就近声明覆盖父配置', () => {
      const root = withConfig({
        'electron-builder.yml': 'extends: mid.yml\n',
        'mid.yml': 'extends: electron-builder-base.yml\n',
        'electron-builder-base.yml': 'directories:\n  output: distBase\n',
      });
      try {
        expect(outputDirFromConfig(root)).toBe('distBase');
        writeFileSync(join(root, 'mid.yml'), 'directories:\n  output: distMid\nextends: electron-builder-base.yml\n');
        expect(outputDirFromConfig(root)).toBe('distMid');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ extends 相对**项目根**解析（与 app-builder-lib loadParentConfig 同口径）', () => {
      const root = withConfig({
        'electron-builder-base.yml': 'directories:\n  output: distBase\n',
        'configs/electron-builder-base.yml': 'directories:\n  output: distWrong\n',
        'configs/electron-builder.yml': 'extends: electron-builder-base.yml\n',
      });
      try {
        // builder 用 path.resolve(projectDir, spec)，不是相对当前配置文件目录：
        // 子目录配置必须认根 base（distBase），不能按 configs/ 找同名父配置（distWrong）。
        expect(outputDirFromConfig(root, { configFile: 'configs/electron-builder.yml' })).toBe('distBase');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 父配置缺失 → 抛错（不得静默回落 dist 去探错目录）', () => {
      const root = withConfig({ 'electron-builder.yml': 'extends: nope.yml\n' });
      try {
        expect(() => outputDirFromConfig(root)).toThrow(/nope\.yml/u);
        expect(() => outputDirFromConfig(root)).toThrow(/读不到/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ extends 成环 → 抛错并点名环（不得无限递归/静默回落）', () => {
      const root = withConfig({
        'electron-builder.yml': 'extends: a.yml\n',
        'a.yml': 'extends: b.yml\n',
        'b.yml': 'extends: a.yml\n',
      });
      try {
        expect(() => outputDirFromConfig(root)).toThrow(/成环/u);
        expect(() => outputDirFromConfig(root)).toThrow(/a\.yml/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('extends 形态不受支持（数组 / 空值）→ fail closed', () => {
      const root = withConfig({ 'electron-builder.yml': 'extends:\n  - a.yml\n' });
      try {
        expect(() => outputDirFromConfig(root)).toThrow(/不受支持/u);
        writeFileSync(join(root, 'electron-builder.yml'), 'extends:\n');
        expect(() => outputDirFromConfig(root)).toThrow(/不受支持/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 当前真实两份配置：解析结果与 electron-builder getConfig 的有效配置一致', async () => {
      const { getConfig } = createRequire(import.meta.url)('app-builder-lib/out/util/config/config.js') as {
        getConfig: (projectDir: string, configPath: string | null, configFromOptions: null) => Promise<{
          directories?: { output?: string };
        }>;
      };
      for (const target of Object.values(PACK_TARGETS)) {
        const config = await getConfig(ROOT, target.configFile, null);
        expect(config.directories?.output, `${target.configFile} 的有效配置没有 directories.output`).toBeTruthy();
        expect(outputDirFromConfig(ROOT, { configFile: target.configFile }), `${target.configFile} 的输出目录与 builder 解析不一致`).toBe(
          config.directories?.output,
        );
      }
    });
  });

  describe('parseProcessList（解析 PowerShell 清单）', () => {
    it('0 / 1 / N 条都要能解析（ConvertTo-Json 单条不是数组）', () => {
      expect(parseProcessList('')).toEqual([]);
      expect(parseProcessList('  ')).toEqual([]);
      expect(parseProcessList('{"pid":1,"name":"a","path":"C:\\\\a.exe"}')).toEqual([
        { pid: 1, name: 'a', path: 'C:\\a.exe' },
      ]);
      expect(parseProcessList('[{"pid":1,"name":"a","path":"C:\\\\a.exe"},{"pid":2,"name":"b","path":"C:\\\\b.exe"}]')).toHaveLength(2);
    });

    it('无路径的条目被丢弃（受保护进程读不到 Path）', () => {
      expect(parseProcessList('[{"pid":1,"name":"a","path":""},{"pid":2,"name":"b","path":"C:\\\\b.exe"}]')).toEqual([
        { pid: 2, name: 'b', path: 'C:\\b.exe' },
      ]);
    });

    it('★ 非法 JSON 必须抛（回归锁：解析失败绝不能静默当「清单为空 = 空闲」）', () => {
      expect(() => parseProcessList('Get-Process : 拒绝访问')).toThrow();
    });
  });

  describe('probeRenameLocks（补充信号：改名探测）', () => {
    it('空闲文件：不误报，probed 计数正确、缺失文件计入 missing', () => {
      const { outDir } = makeRepo();
      try {
        const r = probeRenameLocks(outDir, ['CyberSlots.exe', 'icudtl.dat', 'nope.bin']);
        expect(r.locked).toEqual([]);
        expect(r.probed).toBe(2);
        expect(r.missing).toBe(1);
      } finally {
        rmSync(join(outDir, '..', '..'), { recursive: true, force: true });
      }
    });

    it('★ 残骸自愈：只剩 `xxx.cs-lockprobe` 时必须还原（否则该文件从探测面静默消失）', () => {
      const { root, outDir } = makeRepo();
      try {
        renameSync(join(outDir, 'CyberSlots.exe'), join(outDir, `CyberSlots.exe${LOCK_PROBE_SUFFIX}`));
        const r = probeRenameLocks(outDir);
        expect(r.locked).toEqual([]);
        expect(existsSync(join(outDir, 'CyberSlots.exe'))).toBe(true);
        expect(existsSync(join(outDir, `CyberSlots.exe${LOCK_PROBE_SUFFIX}`))).toBe(false);
        expect(r.probed).toBeGreaterThan(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 残骸自愈：`xxx` 与 `xxx.cs-lockprobe` 并存时清掉旧副本（否则改名 EPERM 假红）', () => {
      const { root, outDir } = makeRepo();
      try {
        writeFileSync(join(outDir, `CyberSlots.exe${LOCK_PROBE_SUFFIX}`), 'stale-copy');
        const r = probeRenameLocks(outDir, ['CyberSlots.exe']);
        expect(r.locked).toEqual([]);
        expect(r.probed).toBe(1);
        expect(existsSync(join(outDir, `CyberSlots.exe${LOCK_PROBE_SUFFIX}`))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('探测面 = 顶层全部文件（动态）+ 嵌套代表文件，且不含目录', () => {
      const { root, outDir } = makeRepo();
      try {
        const targets = probeTargets(outDir);
        expect(targets).toContain('CyberSlots.exe');
        expect(targets).toContain('icudtl.dat');
        expect(targets).toContain('resources/app.asar');
        expect(targets).toContain('resources/app.asar.unpacked/node_modules/@lydell/node-pty/package.json');
        expect(targets).not.toContain('resources');
        expect(targets).not.toContain('locales');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('evaluateOccupancy（判定出口）', () => {
    const report = (over: Record<string, unknown>) => ({
      outDir: 'D:\\repo\\dist\\win-unpacked',
      exists: true,
      occupants: [],
      locked: [],
      probed: 0,
      missing: 0,
      scan: { count: 1, error: null, note: [] },
      ...over,
    });

    it('有进程正从目标目录运行 → 阻断，且点名进程数', () => {
      const v = evaluateOccupancy(report({ occupants: [proc(1, 'x')] }));
      expect(v.blocked).toBe(true);
      expect(v.reasons.join()).toContain('1 个进程');
    });

    it('有文件改名失败（残留句柄）→ 阻断，且正文点名文件与失败码', () => {
      const r = report({ locked: [{ file: 'a.bin', code: 'EBUSY' }] });
      const v = evaluateOccupancy(r);
      expect(v.blocked).toBe(true);
      expect(v.reasons.join()).toContain('文件被占用');
      expect(formatOccupancyMessage(r, v)).toContain('a.bin（EBUSY）');
    });

    it('★ 扫描故障在 Windows 阻断、其他平台不阻断（宁可阻断也不假绿）', () => {
      const broken = report({ scan: { count: 0, error: '进程清单为空', note: [] } });
      expect(evaluateOccupancy(broken, { blockOnScanError: true }).blocked).toBe(true);
      expect(evaluateOccupancy(broken, { blockOnScanError: false }).blocked).toBe(false);
    });

    it('全空 → 放行', () => {
      expect(evaluateOccupancy(report({})).blocked).toBe(false);
    });
  });

  describe('inspectOutputDirOccupancy / assertOutputDirFree（端到端，注入进程清单）', () => {
    it('目录不存在且无占用进程 → exists=false（不抛、不误判占用）', () => {
      const { root } = makeRepo();
      try {
        rmSync(join(root, 'dist'), { recursive: true, force: true });
        const r = inspectOutputDirOccupancy(root, { collect: withProcesses([]) });
        expect(r.exists).toBe(false);
        expect(r.occupants).toEqual([]);
        expect(evaluateOccupancy(r).blocked).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 目录不存在但仍有幽灵进程从旧目录路径运行 → 仍阻断（防止目录被掏空后放行）', () => {
      const { root, outDir } = makeRepo();
      try {
        rmSync(join(root, 'dist'), { recursive: true, force: true });
        const collect = withProcesses([proc(9876, join(outDir, 'CyberSlots.exe'), 'CyberSlots')]);
        const r = inspectOutputDirOccupancy(root, { collect });
        expect(r.exists).toBe(false);
        expect(r.probed).toBe(0);
        expect(r.occupants).toHaveLength(1);
        expect(evaluateOccupancy(r).blocked).toBe(true);
        expect(() => assertOutputDirFree(root, { collect, log: () => {} })).toThrow(/正从目标目录运行/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 占用时阻断：进程正从 <output>/win-unpacked 运行 → assertOutputDirFree 抛错并点名', () => {
      const { root, outDir } = makeRepo();
      try {
        const collect = withProcesses([proc(4321, join(outDir, 'CyberSlots.exe'), 'CyberSlots')]);
        const r = inspectOutputDirOccupancy(root, { collect });
        expect(r.occupants).toHaveLength(1);
        // ★ 占用已由主判据证实 → 不再做改名探测（别在应用运行时去动它的文件）
        expect(r.probed).toBe(0);
        expect(() => assertOutputDirFree(root, { collect, log: () => {} })).toThrow(/正从目标目录运行/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 空闲时放行：目录外进程 + 无锁文件 → 不抛，且自陈覆盖面（契约 205 ③）', () => {
      const { root } = makeRepo();
      try {
        const lines: string[] = [];
        const collect = withProcesses([proc(7, process.execPath, 'node')]);
        const r = assertOutputDirFree(root, { collect, log: (m: unknown) => lines.push(String(m)) });
        expect(r.occupants).toEqual([]);
        expect(lines.join('\n')).toMatch(/目标目录空闲：比对 1 条进程、探测 \d+ 个文件/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 配置改 output 后探测面跟着走（不得静默探错目录）', () => {
      const { root, outDir } = makeRepo({ output: 'dist44' });
      try {
        expect(outDir.endsWith(join('dist44', 'win-unpacked'))).toBe(true);
        const collect = withProcesses([proc(1, join(outDir, 'CyberSlots.exe'), 'CyberSlots')]);
        expect(() => assertOutputDirFree(root, { collect, log: () => {} })).toThrow(/正从目标目录运行/u);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('formatOccupancyMessage（阻断正文必须可执行）', () => {
    it('点名进程/被锁文件，并给出去路（退出程序 / 换输出目录 / 显式跳过）', () => {
      const r = {
        outDir: 'D:\\repo\\dist\\win-unpacked',
        exists: true,
        occupants: [proc(4321, 'D:\\repo\\dist\\win-unpacked\\CyberSlots.exe', 'CyberSlots')],
        locked: [{ file: 'resources/app.asar', code: 'EBUSY' }],
        probed: 3,
        missing: 0,
        scan: { count: 10, error: null, note: [] },
      };
      const text = formatOccupancyMessage(r, evaluateOccupancy(r));
      expect(text).toContain('4321');
      expect(text).toContain('CyberSlots');
      expect(text).toContain('resources/app.asar');
      expect(text).toContain('--skip-lock-gate');
      expect(text).toContain('--config.directories.output=');
    });
  });

  describe('平台面：配置 / 目录名 / 探测面 / 出路必须与平台同源（契约 340 · 2026-10-16 修复）', () => {
    /**
     * 同一仓库里两份配置**各写各的输出目录** —— 用来证明「按平台选配置」不是装饰：
     * 只要实现退回「只读 electron-builder.yml」，下面的 Linux 断言立刻红。
     */
    function makeTwoPlatformRepo() {
      const root = mkdtempSync(join(tmpdir(), 'cs-lockguard-plat-'));
      writeFileSync(join(root, 'electron-builder.yml'), 'directories:\n  output: distWin\n');
      writeFileSync(join(root, 'electron-builder-linux.yml'), 'directories:\n  output: distLinux\n');
      mkdirSync(join(root, 'distWin', 'win-unpacked', 'resources'), { recursive: true });
      mkdirSync(join(root, 'distLinux', 'linux-unpacked', 'resources'), { recursive: true });
      writeFileSync(join(root, 'distWin', 'win-unpacked', 'CyberSlots.exe'), 'exe');
      writeFileSync(join(root, 'distLinux', 'linux-unpacked', 'cyberslots'), 'bin');
      return root;
    }

    it('appOutDirFrom 按平台取配置与目录名（Windows 口径逐字不变）', () => {
      const root = makeTwoPlatformRepo();
      try {
        expect(appOutDirFrom(root)).toBe(resolve(root, 'distWin', 'win-unpacked'));
        expect(appOutDirFrom(root, { platform: 'linux' })).toBe(resolve(root, 'distLinux', 'linux-unpacked'));
        expect(outputDirFromConfig(root, { configFile: 'electron-builder-linux.yml' })).toBe('distLinux');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 探测面按平台分表：Linux 不得拿 Windows 清单（否则探测面静默缩水）', () => {
      const win = probeNestedFiles('win32');
      const linux = probeNestedFiles('linux');
      const mac = probeNestedFiles('darwin');
      const macArm64 = probeNestedFiles('darwin', 'arm64');
      const macX64 = probeNestedFiles('darwin', 'x64');
      expect(win).toContain('resources/computer-sidecar/DesktopSidecar.cs');
      expect(win.some((f) => f.includes('node-pty-win32-x64/conpty.node'))).toBe(true);
      expect(linux).toContain('resources/computer-sidecar/DesktopSidecar.py');
      expect(linux.some((f) => f.includes('node-pty-linux-x64/pty.node'))).toBe(true);
      expect(linux.some((f) => f.includes('win32-x64'))).toBe(false);
      expect(mac).toContain('CyberSlots.app/Contents/Resources/computer-sidecar/DesktopSidecar.js');
      const defaultDarwinArch = process.platform === 'darwin' ? process.arch : 'arm64';
      expect(mac.some((f) => f.includes(`node-pty-darwin-${defaultDarwinArch}/pty.node`))).toBe(true);
      expect(mac.some((f) => f.includes('win32-x64') || f.includes('linux-x64'))).toBe(false);
      expect(mac).toContain('CyberSlots.app/Contents/Resources/app.asar');
      expect(mac).toContain('CyberSlots.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/en.lproj');
      expect(mac).toContain('CyberSlots.app/Contents/Resources/relay-server/relay.js');
      expect(macArm64.some((f) => f.includes('node-pty-darwin-arm64/pty.node'))).toBe(true);
      expect(macArm64.some((f) => f.includes('node-pty-darwin-arm64/spawn-helper'))).toBe(true);
      expect(macArm64.some((f) => f.includes('darwin-x64'))).toBe(false);
      expect(macX64.some((f) => f.includes('node-pty-darwin-x64/pty.node'))).toBe(true);
      expect(macX64.some((f) => f.includes('node-pty-darwin-x64/spawn-helper'))).toBe(true);
      expect(macX64.some((f) => f.includes('darwin-arm64'))).toBe(false);
      expect(appOutDirFrom(resolve('/repo'), { platform: 'darwin', arch: 'x64' })).toBe(resolve('/repo', 'dist', 'mac'));
      expect(appOutDirFrom(resolve('/repo'), { platform: 'darwin', arch: 'arm64' })).toBe(resolve('/repo', 'dist', 'mac-arm64'));
      // 平台无关的共同面：漏一条就是探测面缩水（asar 实体 / locales / 中继）
      for (const list of [win, linux]) {
        expect(list).toContain('resources/app.asar');
        expect(list).toContain('locales/en-US.pak');
        expect(list).toContain('resources/relay-server/relay.js');
      }
      // 未知平台必须 fail closed（与 packTargetFor 同口径）：回落 Windows 表等于拿错误的
      // 探测面探未知平台产物，探测面全 miss 时闸口照样报通过。
      expect(() => probeNestedFiles('plan9')).toThrow(/未知打包平台：plan9/u);
      expect(() => appOutDirFrom(resolve('/repo'), { platform: 'plan9' })).toThrow(/未知打包平台：plan9/u);
    });

    it('★ CLI --check --mac --x64 按 x64 探测 dist/mac 目录，默认 --check --mac 覆盖双架构', () => {
      const rX64 = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts', 'lock-guard.mjs'), '--check', '--mac', '--x64'],
        { cwd: ROOT, encoding: 'utf8' },
      );
      expect(rX64.status).toBe(0);
      expect(rX64.stdout).toContain(join('dist', 'mac'));
      expect(rX64.stdout).not.toContain(join('dist', 'mac-arm64'));

      const rBoth = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts', 'lock-guard.mjs'), '--check', '--mac'],
        { cwd: ROOT, encoding: 'utf8' },
      );
      expect(rBoth.status).toBe(0);
      expect(rBoth.stdout).toContain(join('dist', 'mac-arm64'));
      expect(rBoth.stdout).toContain(join('dist', 'mac'));
    });

    it('★ Linux 占用必须阻断：进程正从 <output>/linux-unpacked 运行 → 抛错（此前探的是 win-unpacked → 假绿）', () => {
      const root = makeTwoPlatformRepo();
      try {
        const linuxExe = join(root, 'distLinux', 'linux-unpacked', 'cyberslots');
        const collect = withProcesses([proc(77, linuxExe, 'cyberslots')]);
        expect(() => assertOutputDirFree(root, { collect, platform: 'linux', log: () => {} })).toThrow(
          /正从目标目录运行/u,
        );
        // 反向锚点：同一份进程清单在 Windows 口径下**不该**命中 —— 证明「平台」真的是生效的判据，
        // 而不是「两个平台都一律拦」或「都一律放」。
        expect(() => assertOutputDirFree(root, { collect, platform: 'win32', log: () => {} })).not.toThrow();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('★ 阻断正文的出路按平台给（照抄 Windows 命令会打错产物）', () => {
      const linuxReport = {
        outDir: '/repo/dist/linux-unpacked',
        platform: 'linux',
        exists: true,
        occupants: [proc(1, '/repo/dist/linux-unpacked/cyberslots')],
        locked: [],
        probed: 0,
        missing: 0,
        scan: { count: 1, error: null, note: [] },
      };
      const text = formatOccupancyMessage(linuxReport, evaluateOccupancy(linuxReport));
      expect(text).toContain('目标平台：Linux');
      expect(text).toContain('node scripts/dist.mjs --linux --dir --skip-lock-gate');
      expect(text).toContain('--config.directories.output=dist44 --linux --dir');
    });
  });

  describe('collectProcProcesses（Linux /proc 精确枚举：主判据在 Linux 上真的成立）', () => {
    it('★ 剥掉内核的 " (deleted)" 后缀（被上次打包掏空过的幽灵实例仍算占用）', () => {
      const got = collectProcProcesses({
        readdir: () => ['4242', '4243'],
        readlink: (p) =>
          p.includes('/4242/') ? '/repo/dist/linux-unpacked/cyberslots (deleted)' : '/repo/node_modules/electron/dist/electron',
      });
      expect(got.error).toBeNull();
      expect(got.processes.find((p) => p.pid === 4242)?.path).toBe('/repo/dist/linux-unpacked/cyberslots');
      expect(
        decideOutputDirOccupancy({ outDir: '/repo/dist/linux-unpacked', processes: got.processes }).map((p) => p.pid),
      ).toEqual([4242]);
    });

    it('非数字条目与读不到的进程被跳过（权限 / 已退出），不伪造成空路径条目', () => {
      const got = collectProcProcesses({
        readdir: () => ['1', 'self', 'uptime', '12'],
        readlink: (p) => {
          if (p.includes('/1/')) return '/bin/sleep';
          throw new Error('ENOENT');
        },
      });
      expect(got.error).toBeNull();
      expect(got.processes).toEqual([{ pid: 1, name: 'sleep', path: '/bin/sleep' }]);
    });

    it('★ readdir 抛错 → error 非空（调用方不得当「清单为空 = 空闲」）', () => {
      const got = collectProcProcesses({
        readdir: () => {
          throw new Error('EPERM: /proc 不可读');
        },
        readlink: () => '/bin/x',
      });
      expect(got.error).toContain('EPERM');
      expect(got.processes).toEqual([]);
    });
  });

  it('★ 目标目录不存在且扫描故障时，blockOnScanError=true 必须阻断而非早退放行', () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-lockguard-missing-scanerr-'));
    try {
      const logs: string[] = [];
      const collect = () => ({ processes: [], error: 'PowerShell unavailable', note: [] });
      expect(() =>
        assertOutputDirFree(root, {
          collect,
          blockOnScanError: true,
          log: (m: unknown) => logs.push(String(m)),
        }),
      ).toThrow(/PowerShell unavailable/u);
      expect(() =>
        assertOutputDirFree(root, {
          collect,
          blockOnScanError: false,
          log: (m: unknown) => logs.push(String(m)),
        }),
      ).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
