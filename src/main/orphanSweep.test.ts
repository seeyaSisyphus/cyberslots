/**
 * orphanSweep.parseSweepOutcome 单测：把「清扫没跑成」与「跑完了没清到」分开。
 *
 * 回归背景（2026-09-28 对抗评审发现的阻断项）：旧实现只判断「stdout 能否解析成
 * 数字」，并用 `lines[0] ?? '0'` 兜底。实测 spawnSync 的三种失败形态**全部**产出
 * 空 stdout / undefined：
 *
 *   ENOENT（powershell 不可用） → stdout undefined
 *   10s 超时                    → stdout ''
 *   脚本 exit 1                 → stdout ''
 *
 * 于是空串被兜成 0、`Number.isFinite(0)` 为真 → 返回 `ran: true`。调用方
 * （`decideLockFailureAction`）据此判定「锁被活实例持有」并**放弃 relaunch 自救** ——
 * 而那时可能压根没有活实例，用户双击后没有任何窗口出现。
 *
 * 下面的用例把三种真实形态固化为锚点，防止判据再退回「只看 stdout 能否解析」。
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  DARWIN_MANAGED_CHILDREN_FILE,
  readManagedChildRecords,
  updateManagedChildRecordsSync,
  writeManagedChildRecordsSync,
  type ManagedChildRecord,
} from './platform/processOwnership';
import {
  parseDarwinPsOrphanRows,
  parseSweepOutcome,
  PS_SCRIPT,
  selectDarwinOrphanRows,
  sweepDarwinOrphans,
} from './orphanSweep';

describe('PS_SCRIPT — 关键写法必须被锚住（删掉就静默回归）', () => {
  /**
   * 对抗评审发现的盲区：`parseSweepOutcome` 的判据与脚本里**有没有** `2>$null`
   * 无关 —— 有人删掉它，解析层的用例照样全绿，但每次良性竞态（taskkill 目标
   * 已自行退出）都会把本地化错误写进 stderr → ran:false → 每次锁失败都 relaunch，
   * 启动风暴静默回归。故必须直接断言脚本文本。
   */
  it('taskkill 带 2>$null：良性竞态的错误不得污染 stderr', () => {
    expect(PS_SCRIPT).toContain('2>$null');
  });

  it('击杀计数用真实退出码（$LASTEXITCODE），不无条件记为已杀', () => {
    expect(PS_SCRIPT).toContain('$LASTEXITCODE');
  });
});

describe('parseSweepOutcome — 失败形态必须判为未可信执行（ran:false）', () => {
  it('ENOENT / spawn 失败：error 置位且 stdout 为 undefined → ran:false', () => {
    // 实测形态：spawnSync('powershell-nonexistent', ...) → { error: ENOENT, stdout: undefined, status: null }
    const r = parseSweepOutcome({ error: new Error('spawn powershell ENOENT'), stdout: undefined, status: null });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('超时：error 置位且 stdout 为空串 → ran:false（不能兜成 0）', () => {
    // 实测形态：timeout 触发 → { error: Error(TIMEOUT), signal:'SIGTERM', stdout: '' }
    const r = parseSweepOutcome({ error: new Error('spawnSync ETIMEDOUT'), stdout: '', stderr: '', status: null });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('脚本非零退出：status !== 0 → ran:false', () => {
    const r = parseSweepOutcome({ stdout: '', stderr: '', status: 1 });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('stdout 为空（无输出）→ ran:false：空输出不可当作「跑了且清到 0 个」', () => {
    expect(parseSweepOutcome({ stdout: '', stderr: '', status: 0 })).toEqual({ ran: false, killed: 0 });
    expect(parseSweepOutcome({ stdout: undefined, stderr: '', status: 0 })).toEqual({ ran: false, killed: 0 });
    expect(parseSweepOutcome({ stdout: '\r\n  \r\n', stderr: '', status: 0 })).toEqual({ ran: false, killed: 0 });
  });

  it('CIM 枚举中途失败属非终止错误：脚本仍输出 0 且退出码 0，但 stderr 非空 → ran:false', () => {
    // 这类失败脚本不会崩，仍会 Write-Output 0；只能靠 stderr 识别。
    const r = parseSweepOutcome({
      stdout: '0\r\n',
      stderr: 'Get-CimInstance : The RPC server is unavailable.\r\n',
      status: 0,
    });
    expect(r).toEqual({ ran: false, killed: 0 });
  });

  it('良性竞态（taskkill 目标已自行退出）不得判为未执行 —— 靠脚本内 2>$null 保证', () => {
    // 实测：taskkill 对已消失的 PID 会把错误写进 stderr（本地化中文），
    // 那是「枚举到击杀之间进程自己退了」的正常竞态，不是脚本失败。
    // PS_SCRIPT 里已用 `taskkill ... 2>$null` 抑制，故正常路径 stderr 为空。
    // （脚本文本本身由上面的 PS_SCRIPT 断言直接锚住 —— 解析层看不出这个差异。）
    expect(parseSweepOutcome({ stdout: '1\r\n', stderr: '', status: 0 })).toEqual({ ran: true, killed: 1 });
  });

  it('error 优先于 stdout：error 置位时即使 stdout 合法也判 ran:false', () => {
    // 固化检查顺序：error 必须最先判，否则「超时但 stdout 已有残留输出」会被误判成功。
    expect(parseSweepOutcome({ error: new Error('boom'), status: 0, stdout: '0\r\n' })).toEqual({ ran: false, killed: 0 });
  });

  it('status 为 null/undefined（非正常结束）→ ran:false，不可当作成功', () => {
    expect(parseSweepOutcome({ status: null, stdout: '0\r\n' })).toEqual({ ran: false, killed: 0 });
    expect(parseSweepOutcome({ stdout: '0\r\n' })).toEqual({ ran: false, killed: 0 });
  });

  it('首行不是合法非负整数 → ran:false（防 NaN / 负数 / 脏输出）', () => {
    expect(parseSweepOutcome({ stdout: 'abc\r\n', status: 0 }).ran).toBe(false);
    expect(parseSweepOutcome({ stdout: '-3\r\n', status: 0 }).ran).toBe(false);
    expect(parseSweepOutcome({ stdout: '1.5\r\n', status: 0 }).ran).toBe(false);
  });
});

describe('parseSweepOutcome — 正常形态', () => {
  it('跑完且清到 0 个孤儿 → ran:true, killed:0（这才是「锁被活实例持有」的判据输入）', () => {
    expect(parseSweepOutcome({ stdout: '0\r\n', stderr: '', status: 0 })).toEqual({ ran: true, killed: 0 });
  });

  it('跑完且清到 N 个孤儿 → ran:true, killed:N（后续行为被杀进程明细）', () => {
    const r = parseSweepOutcome({ stdout: '2\r\n59872:node browser-mcp/server.mjs\r\n63136:node computer-mcp/server.mjs\r\n', status: 0 });
    expect(r).toEqual({ ran: true, killed: 2 });
  });

  it('CRLF 与首尾空白不影响解析', () => {
    expect(parseSweepOutcome({ stdout: '  3  \r\n', status: 0 })).toEqual({ ran: true, killed: 3 });
  });
});

describe('darwin orphan 归属核验与挑选（R1-H2）', () => {
  it('未登记在归属台账中的进程（哪怕匹配正则）绝不被挑选击杀，仅计入 unverifiedCount', () => {
    const sample = [
      '  100   1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
      '  201 100 501 /usr/local/bin/node /app/codex/app-server',
      '  202   1 501 /usr/local/bin/node /Users/u/.npm/kimi-code/main.mjs --acp',
      '  203 999 501 /Applications/Brave Browser.app/Contents/MacOS/Brave Browser --remote-debugging-port=9222 --user-data-dir=/Volumes/Work/cs-data/browser-profile',
      '  205   1 501 /usr/local/bin/node /Users/u/.npm/kimi-code/main.mjs',
      '  206   1 502 /usr/local/bin/node /app/codex/app-server',
    ].join('\n');

    const rows = parseDarwinPsOrphanRows(sample);
    const res = selectDarwinOrphanRows({
      rows,
      records: [],
      selfPid: 100,
      selfUid: 501,
      readIdentity: () => 'ps:Mon Dec 1 09:00:00 2026',
    });
    expect(res.victims).toEqual([]);
    expect(res.unverifiedCount).toBe(2);
  });

  it('已登记且 lstart 身份匹配 + 原父死亡/复用 → 选中并清扫；存活父进程/已复用子 PID → 放行', () => {
    const sample = [
      '  100   1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
      '  202   1 501 /usr/local/bin/kimi web --no-open',
      '  203   1 501 /usr/bin/osascript DesktopSidecar.js',
      '  300   1 501 /Applications/OtherApp.app/OtherApp',
      '  204   1 501 /usr/local/bin/opencode serve --hostname 127.0.0.1',
      '  400   1 501 /usr/bin/python3 unrelated-reused-pid',
    ].join('\n');

    const identities = new Map<number, string>([
      [202, 'ps:kimi-start-1'],
      [203, 'ps:sidecar-start-1'],
      [300, 'ps:parent-live-id'],
      [204, 'ps:opencode-reused-parent-test'],
      [400, 'ps:pid400-reused-id'],
    ]);

    const records: ManagedChildRecord[] = [
      // 父进程 90 已死 + 子进程身份匹配 → 必须选中击杀
      {
        pid: 202,
        ppid: 90,
        parentIdentity: 'ps:dead-parent-90',
        childIdentity: 'ps:kimi-start-1',
        pathHint: 'kimi',
        kind: 'kap-server',
        createdAt: 1,
      },
      // 原父 300 仍在存活且 parentIdentity 未变 → 不杀（另一个活着的 CyberSlots 实例）
      {
        pid: 203,
        ppid: 300,
        parentIdentity: 'ps:parent-live-id',
        childIdentity: 'ps:sidecar-start-1',
        pathHint: 'DesktopSidecar.js',
        kind: 'computer-sidecar',
        createdAt: 2,
      },
      // 原父 400 的 PID 已被无关进程复用（identity 改变）→ 视同原父已死，选中击杀 204
      {
        pid: 204,
        ppid: 400,
        parentIdentity: 'ps:dead-parent-400',
        childIdentity: 'ps:opencode-reused-parent-test',
        pathHint: 'opencode',
        kind: 'opencode-serve',
        createdAt: 3,
      },
      // 子 PID 999 已消失 / PID 400 子身份变化 → 从台账淘汰、不误杀
      {
        pid: 400,
        ppid: 90,
        parentIdentity: 'ps:dead-parent-90',
        childIdentity: 'ps:old-sidecar-id',
        pathHint: 'DesktopSidecar.js',
        kind: 'computer-sidecar',
        createdAt: 4,
      },
      {
        pid: 999,
        ppid: 90,
        parentIdentity: 'ps:dead-parent-90',
        childIdentity: 'ps:gone',
        pathHint: 'kimi',
        kind: 'kap-server',
        createdAt: 5,
      },
    ];

    const rows = parseDarwinPsOrphanRows(sample);
    const res = selectDarwinOrphanRows({
      rows,
      records,
      selfPid: 100,
      selfUid: 501,
      readIdentity: (pid) => identities.get(pid),
    });
    expect(res.victims.map((v) => v.pid)).toEqual([202, 204]);
    expect(res.remainingRecords.map((r) => r.pid)).toEqual([202, 203, 204]);
  });

  it('sweepDarwinOrphans 仅向已核验孤儿发信号、清理已杀记录并放过未核验进程', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-orphan-reg-'));
    const registryFile = join(dir, DARWIN_MANAGED_CHILDREN_FILE);
    try {
      writeManagedChildRecordsSync(
        [
          {
            pid: 202,
            ppid: 90,
            parentIdentity: 'ps:dead-90',
            childIdentity: 'ps:kimi-202',
            pathHint: 'kimi',
            kind: 'kap-server',
            createdAt: 1,
          },
        ],
        registryFile,
      );
      const alive = new Set([202, 505]);
      const signals: Array<{ pid: number; sig: string }> = [];
      const killFn = vi.fn((pid: number, sig: NodeJS.Signals) => {
        signals.push({ pid, sig });
        if (sig === 'SIGKILL') alive.delete(pid);
      });

      const outcome = sweepDarwinOrphans({
        registryFile,
        selfPid: 100,
        selfUid: 501,
        psStdout: [
          '  100   1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
          '  202   1 501 /usr/local/bin/kimi web --no-open',
          '  505   1 501 /Users/other-ide/codex app-server',
        ].join('\n'),
        readIdentity: (pid) => (pid === 202 ? 'ps:kimi-202' : 'ps:other-505'),
        isAliveFn: (pid) => alive.has(pid),
        killFn,
        sleepFn: () => {},
      });

      expect(outcome).toEqual({ ran: true, killed: 1 });
      expect(signals).toEqual([
        { pid: 202, sig: 'SIGTERM' },
        { pid: 202, sig: 'SIGKILL' },
      ]);
      expect(readManagedChildRecords(registryFile)).toEqual([]);
      expect(alive.has(505)).toBe(true);

      // 首次身份匹配、但 SIGKILL 升级前身份突变为不可读（undefined）→ fail-closed 不发 SIGKILL 且保留台账。
      writeManagedChildRecordsSync(
        [
          {
            pid: 206,
            ppid: 90,
            parentIdentity: 'ps:dead-90',
            childIdentity: 'ps:opencode-206',
            pathHint: 'opencode',
            kind: 'opencode-serve',
            createdAt: 2,
          },
        ],
        registryFile,
      );
      let idCalls = 0;
      const guardedSignals: Array<{ pid: number; sig: string }> = [];
      const guardedOutcome = sweepDarwinOrphans({
        registryFile,
        selfPid: 100,
        selfUid: 501,
        psStdout: '  206   1 501 /usr/local/bin/opencode serve\n',
        readIdentity: (pid) => {
          if (pid !== 206) return undefined;
          idCalls += 1;
          return idCalls === 1 ? 'ps:opencode-206' : undefined;
        },
        isAliveFn: () => true,
        killFn: (pid, sig) => guardedSignals.push({ pid, sig }),
        sleepFn: () => {},
      });
      expect(guardedOutcome).toEqual({ ran: false, killed: 0 });
      expect(guardedSignals).toEqual([{ pid: 206, sig: 'SIGTERM' }]);
      expect(readManagedChildRecords(registryFile).map((r) => r.pid)).toEqual([206]);

      // 台账 JSON 损坏时：后续事务写入必须保留 .corrupt-* 留证副本而非静默覆盖。
      writeFileSync(registryFile, '{broken json', 'utf8');
      updateManagedChildRecordsSync((cur) => [...cur, {
        pid: 207,
        ppid: 90,
        parentIdentity: 'ps:p-90',
        childIdentity: 'ps:c-207',
        pathHint: 'kimi',
        kind: 'kap-server',
        createdAt: 3,
      }], registryFile);
      expect(readdirSync(dir).some((name) => name.startsWith(`${DARWIN_MANAGED_CHILDREN_FILE}.corrupt-`))).toBe(true);
      expect(readManagedChildRecords(registryFile).map((r) => r.pid)).toEqual([207]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('组内成员经注入采集并按 PID 去重，不直接依赖宿主 ps', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-orphan-group-'));
    const registryFile = join(dir, DARWIN_MANAGED_CHILDREN_FILE);
    try {
      writeManagedChildRecordsSync([{
        pid: 202,
        ppid: 90,
        parentIdentity: 'ps:dead-90',
        childIdentity: 'ps:kimi-202',
        pathHint: 'kimi',
        kind: 'kap-server',
        createdAt: 1,
      }], registryFile);
      const alive = new Set([202, 303]);
      const signals: Array<{ pid: number; sig: string }> = [];
      const outcome = sweepDarwinOrphans({
        registryFile,
        selfPid: 100,
        selfUid: 501,
        psStdout: [
          '  202   1 501 /usr/local/bin/kimi web --no-open',
          '  303 202 501 /usr/local/bin/helper',
        ].join('\n'),
        collectGroupPids: () => [202, 303, 303],
        readIdentity: (pid) => (pid === 202 ? 'ps:kimi-202' : 'ps:helper-303'),
        isAliveFn: (pid) => alive.has(pid),
        killFn: (pid, sig) => {
          signals.push({ pid, sig });
          if (sig === 'SIGKILL') alive.delete(pid);
        },
        sleepFn: () => {},
      });
      expect(outcome).toEqual({ ran: true, killed: 2 });
      expect(signals).toEqual([
        { pid: 202, sig: 'SIGTERM' },
        { pid: 303, sig: 'SIGTERM' },
        { pid: 202, sig: 'SIGKILL' },
        { pid: 303, sig: 'SIGKILL' },
      ]);
      expect(readManagedChildRecords(registryFile)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('非 detached 子进程（如 claude）孤儿清扫同时递归收集并清理其后代子进程（如 MCP）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-orphan-desc-'));
    const registryFile = join(dir, DARWIN_MANAGED_CHILDREN_FILE);
    try {
      writeManagedChildRecordsSync([{
        pid: 6409,
        ppid: 4529,
        parentIdentity: 'ps:dead-4529',
        childIdentity: 'ps:claude-6409',
        pathHint: 'claude',
        kind: 'claude',
        createdAt: 1,
      }], registryFile);
      const alive = new Set([6409, 6434, 6435]);
      const signals: Array<{ pid: number; sig: string }> = [];
      const outcome = sweepDarwinOrphans({
        registryFile,
        selfPid: 100,
        selfUid: 501,
        psStdout: [
          '  100    1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
          ' 6409    1 501 /Users/u/.local/node/bin/claude -p --input-format stream-json',
          ' 6434 6409 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots computer-mcp/server.mjs',
          ' 6435 6434 501 /usr/bin/osascript -l JavaScript DesktopSidecar.js',
        ].join('\n'),
        collectGroupPids: () => [],
        readIdentity: (pid) => (alive.has(pid) ? `ps:claude-${pid}` : undefined),
        isAliveFn: (pid) => alive.has(pid),
        killFn: (pid, sig) => {
          signals.push({ pid, sig });
          if (sig === 'SIGKILL') alive.delete(pid);
        },
        sleepFn: () => {},
      });
      expect(outcome).toEqual({ ran: true, killed: 3 });
      expect(signals).toEqual([
        { pid: 6409, sig: 'SIGTERM' },
        { pid: 6434, sig: 'SIGTERM' },
        { pid: 6435, sig: 'SIGTERM' },
        { pid: 6409, sig: 'SIGKILL' },
        { pid: 6434, sig: 'SIGKILL' },
        { pid: 6435, sig: 'SIGKILL' },
      ]);
      expect(readManagedChildRecords(registryFile)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('macOS 正常空扫返回 ran:true（不误打 pre-sweep did not run），且 pathHint 与 realpath 命令不同时仍按 lstart 清扫不丢台账', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-orphan-hint-'));
    const registryFile = join(dir, DARWIN_MANAGED_CHILDREN_FILE);
    try {
      // 0 孤儿且 ps 正常完成 → ran: true, killed: 0
      const cleanOutcome = sweepDarwinOrphans({
        registryFile,
        selfPid: 100,
        selfUid: 501,
        psStdout: '  100   1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots\n',
        readIdentity: () => 'ps:self',
        isAliveFn: () => false,
        killFn: vi.fn(),
        sleepFn: () => {},
      });
      expect(cleanOutcome).toEqual({ ran: true, killed: 0 });

      // omp realpath 命令行含 @oh-my-pi/pi-coding-agent 而无 'omp'、dsh 源码态含 bin.ts 而无 'dsh'
      writeManagedChildRecordsSync(
        [
          {
            pid: 7001,
            ppid: 90,
            parentIdentity: 'ps:dead-90',
            childIdentity: 'ps:omp-7001',
            pathHint: 'omp',
            kind: 'omp',
            createdAt: 1,
          },
          {
            pid: 7002,
            ppid: 90,
            parentIdentity: 'ps:dead-90',
            childIdentity: 'ps:dsh-7002',
            pathHint: 'dsh',
            kind: 'dsh-server',
            createdAt: 2,
          },
        ],
        registryFile,
      );
      const alive = new Set([7001, 7002]);
      const killedPids: number[] = [];
      const outcome = sweepDarwinOrphans({
        registryFile,
        selfPid: 100,
        selfUid: 501,
        psStdout: [
          '  100   1 501 /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
          ' 7001   1 501 /Users/u/.bun/bin/bun /Users/u/.local/node/lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js --mode rpc',
          ' 7002   1 501 /Users/u/.local/node/bin/node --import tsx/esm /Users/u/repo/apps/cli/src/bin.ts web --port 3123',
        ].join('\n'),
        collectGroupPids: () => [],
        readIdentity: (pid) => (pid === 7001 ? 'ps:omp-7001' : pid === 7002 ? 'ps:dsh-7002' : undefined),
        isAliveFn: (pid) => alive.has(pid),
        killFn: (pid, sig) => {
          if (sig === 'SIGTERM') {
            killedPids.push(pid);
            alive.delete(pid);
          }
        },
        sleepFn: () => {},
      });
      expect(outcome).toEqual({ ran: true, killed: 2 });
      expect(killedPids.sort()).toEqual([7001, 7002]);
      expect(readManagedChildRecords(registryFile)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
