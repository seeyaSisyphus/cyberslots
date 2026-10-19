import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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
const withProcesses = (processes) => () => ({ processes, error: null, note: [] });

const proc = (pid, path, name = 'x') => ({ pid, name, path });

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
    const report = (over) => ({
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
    it('目录不存在 → exists=false（不抛、不误判占用）', () => {
      const { root } = makeRepo();
      try {
        rmSync(join(root, 'dist'), { recursive: true, force: true });
        const r = inspectOutputDirOccupancy(root, { collect: withProcesses([]) });
        expect(r.exists).toBe(false);
        expect(evaluateOccupancy(r).blocked).toBe(false);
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
        const lines = [];
        const collect = withProcesses([proc(7, process.execPath, 'node')]);
        const r = assertOutputDirFree(root, { collect, log: (m) => lines.push(String(m)) });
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
      expect(win).toContain('resources/computer-sidecar/DesktopSidecar.cs');
      expect(win.some((f) => f.includes('node-pty-win32-x64/conpty.node'))).toBe(true);
      expect(linux).toContain('resources/computer-sidecar/DesktopSidecar.py');
      expect(linux.some((f) => f.includes('node-pty-linux-x64/pty.node'))).toBe(true);
      expect(linux.some((f) => f.includes('win32-x64'))).toBe(false);
      // 平台无关的共同面：漏一条就是探测面缩水（asar 实体 / locales / 中继）
      for (const list of [win, linux]) {
        expect(list).toContain('resources/app.asar');
        expect(list).toContain('locales/en-US.pak');
        expect(list).toContain('resources/relay-server/relay.js');
      }
      expect(probeNestedFiles('plan9')).toEqual(win); // 未知平台回落 Windows，不静默给空表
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
});
