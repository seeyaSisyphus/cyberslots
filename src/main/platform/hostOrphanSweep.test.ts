/**
 * 共享宿主孤儿清扫用例（spec §4.2 / §6 T6-T7）。
 *
 * 分两层：
 *  1. `planHostOrphanSweep` —— 纯判据，用「真实形态」的假样本逐条钉住每个
 *     守卫（任一守卫被删掉都会让某条用例转红）；
 *  2. `sweepHostOrphans` —— 注入端口的执行语义：非 Linux 零信号、单杀、
 *     身份漂移放弃、身份读失败放弃、硬截止后不再发信号、日志字段白名单。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultHostOrphanSweepPorts,
  parseDarwinHostPsRows,
  parseLsofCwdOutput,
  planHostOrphanSweep,
  runStartupHostOrphanSweep,
  sweepHostOrphans,
  type HostOrphanSweepLog,
  type HostOrphanSweepPorts,
  type LeaderSample,
  type ProcSample,
  type ProcStatInfo,
} from './hostOrphanSweep';

const UID = process.getuid?.() ?? 1000;

const roots: string[] = [];

function tempPaths(): { kimiHome: string; userData: string } {
  const root = mkdtempSync(join(tmpdir(), 'cs-host-sweep-'));
  roots.push(root);
  const kimiHome = join(root, 'kimi-home');
  const userData = join(root, 'user-data');
  mkdirSync(kimiHome);
  mkdirSync(userData);
  return { kimiHome, userData };
}

const { kimiHome: KIMI_HOME, userData: USER_DATA } = tempPaths();

/** 真实形态默认值：非组长（pgid = pid + 500）、tty=0、同 uid、kimi 白名单。 */
function proc(overrides: Partial<ProcSample> & { pid: number }): ProcSample {
  return {
    ppid: 1,
    pgid: overrides.pid + 500,
    state: 'S',
    ttyNr: 0,
    uid: UID,
    cmdline: ['kimi-code'],
    cwd: KIMI_HOME,
    identity: `linux:${overrides.pid}`,
    ...overrides,
  };
}

/** 探针锚点里的真实 opencode 形态。 */
const OPENCODE_CMDLINE = [
  '/usr/bin/node',
  '/usr/lib/node_modules/opencode/bin/opencode',
  'serve',
  '--hostname',
  '127.0.0.1',
];

const SELF = { pid: 4242, ppid: 1, pgid: 4242 };

function plan(processes: ProcSample[], leaders: Map<number, LeaderSample>) {
  return planHostOrphanSweep({
    processes,
    leaders,
    self: SELF,
    uid: UID,
    kimiHomes: [KIMI_HOME],
    opencodeCwd: USER_DATA,
    canonicalize: (path) => path,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('孤儿宿主纯判据', () => {
  it('三只真实形态入选：kimi 单 token / kimi main.mjs+web / opencode serve', () => {
    const leaders = new Map<number, LeaderSample>([
      [700, { present: false }],
      [701, { present: false }],
      [702, { present: false }],
    ]);
    const candidates = plan([
      proc({ pid: 200, pgid: 700 }),
      proc({
        pid: 201,
        pgid: 701,
        cmdline: ['/usr/bin/node', '/usr/lib/node_modules/@moonshot-ai/kimi-code/main.mjs', 'web'],
      }),
      proc({ pid: 202, pgid: 702, cmdline: OPENCODE_CMDLINE, cwd: USER_DATA }),
    ], leaders);
    expect(candidates.map((c) => [c.pid, c.engine])).toEqual([
      [200, 'kimi'],
      [201, 'kimi'],
      [202, 'opencode'],
    ]);
  });

  it('当前实例同形但 pgid 是自身 → 不入选（组长不是本程序 spawn 的形态）', () => {
    const leaders = new Map<number, LeaderSample>([[3811913, { present: false }]]);
    const candidates = plan([
      proc({ pid: 3811913, pgid: 3811913, cmdline: OPENCODE_CMDLINE, cwd: USER_DATA }),
    ], leaders);
    expect(candidates).toEqual([]);
  });

  it('pid / ppid / pgid 等于 self → 一律不入选', () => {
    const leaders = new Map<number, LeaderSample>([
      [700, { present: false }],
      [SELF.pid, { present: false }],
    ]);
    const candidates = plan([
      proc({ pid: SELF.pid, pgid: 700 }),
      proc({ pid: 300, ppid: SELF.pid, pgid: 700 }),
      proc({ pid: 301, pgid: SELF.pid }),
    ], leaders);
    expect(candidates).toEqual([]);
  });

  it('终端里的进程（tty ≠ 0）不入选', () => {
    const leaders = new Map<number, LeaderSample>([[700, { present: false }]]);
    expect(plan([proc({ pid: 200, pgid: 700, ttyNr: 34816 })], leaders)).toEqual([]);
  });

  it('bash / sleep 等非白名单命令不入选（即使 cwd 与 uid 都对）', () => {
    const leaders = new Map<number, LeaderSample>([[700, { present: false }]]);
    expect(plan([
      proc({ pid: 200, pgid: 700, cmdline: ['/bin/bash', './mouse-jiggle.sh'] }),
      proc({ pid: 201, pgid: 700, cmdline: ['sleep', '600'] }),
    ], leaders)).toEqual([]);
  });

  it('首领仍存活或首领信息缺失 → 不入选；首领僵尸 → 入选', () => {
    expect(plan([proc({ pid: 200, pgid: 700 })], new Map([[700, { present: true, state: 'S' }]]))).toEqual([]);
    expect(plan([proc({ pid: 200, pgid: 700 })], new Map())).toEqual([]);
    expect(plan([proc({ pid: 200, pgid: 700 })], new Map([[700, { present: true, state: 'Z' }]])))
      .toHaveLength(1);
  });

  it('自身是僵尸 / uid 不匹配 / cwd 或身份读不到 → 不入选', () => {
    const leaders = new Map<number, LeaderSample>([[700, { present: false }]]);
    expect(plan([proc({ pid: 200, pgid: 700, state: 'Z' })], leaders)).toEqual([]);
    expect(plan([proc({ pid: 200, pgid: 700, uid: UID + 1 })], leaders)).toEqual([]);
    expect(plan([proc({ pid: 200, pgid: 700, cwd: '/tmp/elsewhere' })], leaders)).toEqual([]);
    expect(plan([proc({ pid: 200, pgid: 700, cwd: undefined })], leaders)).toEqual([]);
    expect(plan([proc({ pid: 200, pgid: 700, identity: undefined })], leaders)).toEqual([]);
  });

  it('opencode 形态必须同时满足 cwd=userData 与 --hostname 127.0.0.1', () => {
    const leaders = new Map<number, LeaderSample>([[700, { present: false }]]);
    expect(plan([
      proc({ pid: 200, pgid: 700, cmdline: OPENCODE_CMDLINE, cwd: KIMI_HOME }),
    ], leaders)).toEqual([]);
    expect(plan([
      proc({ pid: 201, pgid: 700, cmdline: ['opencode', 'serve'], cwd: USER_DATA }),
    ], leaders)).toEqual([]);
    expect(plan([
      proc({
        pid: 202,
        pgid: 700,
        cmdline: ['opencode', 'serve', '--hostname=127.0.0.1'],
        cwd: USER_DATA,
      }),
    ], leaders)).toHaveLength(1);
  });

  it('uid 取不到时跳过该判据（不因此排除真实形态）', () => {
    const leaders = new Map<number, LeaderSample>([[700, { present: false }]]);
    expect(plan([proc({ pid: 200, pgid: 700, uid: undefined })], leaders)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- 执行语义

interface HarnessOptions {
  processes: ProcSample[];
  leaders?: Map<number, LeaderSample>;
  platform?: NodeJS.Platform;
  identity?: (pid: number, call: number) => Promise<string | undefined>;
  now?: () => number;
  /** 额外声明为存活的 pid（用于「leader stat 读不到但进程仍活」）。 */
  alivePids?: number[];
}

function harness(options: HarnessOptions) {
  const selfPid = process.pid;
  const byPid = new Map(options.processes.map((sample) => [sample.pid, sample]));
  const leaderStats = new Map<number, ProcStatInfo>();
  for (const [pgid, leader] of options.leaders ?? new Map()) {
    if (leader.present) {
      leaderStats.set(pgid, {
        pid: pgid,
        state: leader.state ?? 'S',
        ppid: 1,
        pgid,
        ttyNr: 0,
      });
    }
  }
  const alivePids = new Set<number>([
    selfPid,
    ...options.processes.map((sample) => sample.pid),
    ...leaderStats.keys(),
    ...(options.alivePids ?? []),
  ]);
  const listPids = vi.fn(async () => [selfPid, ...options.processes.map((sample) => sample.pid)]);
  const terminate = vi.fn(async (pid: number, _identity: string, _opts?: { group?: boolean }) => {
    alivePids.delete(pid);
  });
  let identityCalls = 0;
  const ports: Partial<HostOrphanSweepPorts> = {
    platform: options.platform ?? 'linux',
    listPids,
    readStat: async (pid) => {
      if (pid === selfPid) {
        return { pid, state: 'S', ppid: process.ppid, pgid: selfPid, ttyNr: 0 };
      }
      const sample = byPid.get(pid);
      if (sample) {
        return { pid, state: sample.state, ppid: sample.ppid, pgid: sample.pgid, ttyNr: sample.ttyNr };
      }
      return leaderStats.get(pid);
    },
    readCmdline: async (pid) => byPid.get(pid)?.cmdline,
    readCwd: async (pid) => byPid.get(pid)?.cwd,
    readUid: async (pid) => byPid.get(pid)?.uid,
    identity: async (pid) => {
      identityCalls++;
      if (options.identity) return options.identity(pid, identityCalls);
      return byPid.get(pid)?.identity;
    },
    alive: (pid) => alivePids.has(pid),
    terminate,
    sleep: async () => {},
  };
  const logs: Array<{ scope: string; msg: string; data?: Record<string, unknown> }> = [];
  const logger: HostOrphanSweepLog = {
    info: (scope, msg, data) => { logs.push({ scope, msg, data }); },
    warn: (scope, msg, data) => { logs.push({ scope, msg, data }); },
  };
  return { ports, terminate, logs, logger, listPids };
}

function sweep(
  h: ReturnType<typeof harness>,
  overrides: { now?: () => number } = {},
) {
  return sweepHostOrphans({
    kimiHomes: [KIMI_HOME],
    opencodeCwd: USER_DATA,
    ports: h.ports,
    log: h.logger,
    ...overrides,
  });
}

describe('孤儿宿主清扫执行', () => {
  it('非 Linux/macOS（如 win32）→ ran:false / unsupported，且一个信号都不发', async () => {
    const h = harness({ processes: [proc({ pid: 200, pgid: 700 })], platform: 'win32' });
    await expect(sweep(h)).resolves.toEqual({
      ran: false,
      reason: 'unsupported',
      scanned: 0,
      candidates: 0,
      killed: 0,
      blocked: 0,
      elapsedMs: 0,
    });
    expect(h.listPids).not.toHaveBeenCalled();
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it('macOS：清扫台账内孤儿 + userData cwd 正向证明的未登记 opencode，绝不误杀外部/终端/未登记 kimi', async () => {
    const { kimiHome, userData } = tempPaths();
    const alivePids = new Set([201, 202, 203, 204, 205, 206, 300]);
    const terminate = vi.fn(async (pid: number) => {
      alivePids.delete(pid);
    });
    const pruned: string[] = [];
    const logs: Array<{ scope: string; msg: string; data?: Record<string, unknown> }> = [];
    const psOut = [
      '  201    1  201  501 ?? S  /Users/u/.local/node/lib/node_modules/@opencode/cli/bin/opencode.exe serve --hostname 127.0.0.1 --port 4001',
      '  202    1  202  501 ?? S  /Users/u/.local/node/bin/kimi web --no-open --log-level error',
      '  203    1  203  501 ?? S  /Users/u/.local/node/lib/node_modules/@opencode/cli/bin/opencode.exe serve --hostname 127.0.0.1 --port 4002',
      '  204    1  204  501 ?? S  /Users/u/.local/node/lib/node_modules/@opencode/cli/bin/opencode.exe serve --hostname 127.0.0.1 --port 4003',
      '  205    1  205  501 ttys001 S /Users/u/.local/node/lib/node_modules/@opencode/cli/bin/opencode.exe serve --hostname 127.0.0.1 --port 4004',
      '  206    1  206  501 ?? S  /Users/u/.local/node/bin/kimi web --no-open --log-level error',
      '  300    1  300  501 ?? S  /Applications/CyberSlots.app/Contents/MacOS/CyberSlots',
    ].join('\n');

    expect(parseDarwinHostPsRows(psOut)).toHaveLength(7);
    expect(parseLsofCwdOutput('p203\nfcwd\nn/Users/u/Library/Application Support/CyberSlots\n')).toBe(
      '/Users/u/Library/Application Support/CyberSlots',
    );

    const ids = new Map<number, string>([
      [201, 'ps:Thu Dec 3 20:00:00 2026'],
      [202, 'ps:Thu Dec 3 20:01:00 2026'],
      [203, 'ps:Thu Dec 3 20:02:00 2026'],
      [204, 'ps:Thu Dec 3 20:03:00 2026'],
      [205, 'ps:Thu Dec 3 20:04:00 2026'],
      [206, 'ps:Thu Dec 3 20:05:00 2026'],
      [300, 'ps:Thu Dec 3 21:00:00 2026'],
    ]);

    const result = await sweepHostOrphans({
      kimiHomes: [kimiHome],
      opencodeCwd: userData,
      ports: {
        platform: 'darwin',
        selfUid: 501,
        readDarwinPs: async () => psOut,
        readDarwinCwd: async (pid) => (pid === 203 ? userData : '/Users/u/other-project'),
        readManagedRecords: () => [
          {
            pid: 201,
            ppid: 90,
            parentIdentity: 'ps:dead-90',
            childIdentity: 'ps:Thu Dec 3 20:00:00 2026',
            pathHint: 'opencode',
            kind: 'opencode-serve',
            createdAt: 1,
          },
          {
            pid: 202,
            ppid: 300,
            parentIdentity: 'ps:Thu Dec 3 21:00:00 2026',
            childIdentity: 'ps:Thu Dec 3 20:01:00 2026',
            pathHint: 'kimi',
            kind: 'kap-server',
            createdAt: 2,
          },
        ],
        pruneManagedRecords: (keys) => {
          for (const k of keys) pruned.push(k);
        },
        identity: async (pid) => ids.get(pid),
        alive: (pid) => alivePids.has(pid),
        terminate,
        sleep: async () => {},
      },
      log: {
        info: (scope, msg, data) => logs.push({ scope, msg, data }),
        warn: (scope, msg, data) => logs.push({ scope, msg, data }),
      },
    });

    expect(result).toMatchObject({ ran: true, scanned: 7, candidates: 2, killed: 2, blocked: 0 });
    expect(terminate.mock.calls.map((c) => c[0]).sort()).toEqual([201, 203]);
    expect(pruned).toEqual(['201:ps:Thu Dec 3 20:00:00 2026']);
    expect(alivePids.has(202)).toBe(true);
    expect(alivePids.has(204)).toBe(true);
    expect(alivePids.has(205)).toBe(true);
    expect(alivePids.has(206)).toBe(true);
  });

  it('macOS：台账内自定义 cliPath 孤儿即使命令不含 pathHint 子串，凭 lstart 正向匹配仍照常清扫', async () => {
    const { kimiHome, userData } = tempPaths();
    const alivePids = new Set([211]);
    const terminate = vi.fn(async (pid: number) => {
      alivePids.delete(pid);
    });
    const pruned: string[] = [];
    const result = await sweepHostOrphans({
      kimiHomes: [kimiHome],
      opencodeCwd: userData,
      ports: {
        platform: 'darwin',
        selfUid: 501,
        readDarwinPs: async () => '  211    1  211  501 ?? S  /Users/u/bin/custom-oc-wrapper serve --port 4010\n',
        readDarwinCwd: async () => undefined,
        readManagedRecords: () => [
          {
            pid: 211,
            ppid: 90,
            parentIdentity: 'ps:dead-90',
            childIdentity: 'ps:Thu Dec 3 20:10:00 2026',
            pathHint: 'opencode',
            kind: 'opencode-serve',
            createdAt: 1,
          },
        ],
        pruneManagedRecords: (keys) => {
          for (const k of keys) pruned.push(k);
        },
        identity: async (pid) => (pid === 211 ? 'ps:Thu Dec 3 20:10:00 2026' : undefined),
        alive: (pid) => alivePids.has(pid),
        terminate,
        sleep: async () => {},
      },
      log: { info: () => {}, warn: () => {} },
    });
    expect(result).toMatchObject({ ran: true, candidates: 1, killed: 1, blocked: 0 });
    expect(pruned).toEqual(['211:ps:Thu Dec 3 20:10:00 2026']);
  });

  it('真实形态 → 单杀成功，日志只带白名单字段', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      leaders: new Map([[700, { present: false }]]),
    });
    const result = await sweep(h);
    expect(result).toMatchObject({ ran: true, candidates: 1, killed: 1, blocked: 0 });
    expect(h.terminate).toHaveBeenCalledTimes(1);
    expect(h.terminate).toHaveBeenCalledWith(200, 'linux:200', { group: false });

    const hit = h.logs.find((entry) => entry.msg === 'orphan host swept');
    expect(hit?.scope).toBe('app.startup');
    expect(Object.keys(hit?.data ?? {}).sort()).toEqual(
      ['action', 'elapsedMs', 'engine', 'pgid', 'pid'],
    );
    // 不记 cmdline / cwd / identity / token（I7）。
    const raw = JSON.stringify(h.logs);
    expect(raw).not.toContain('kimi-code');
    expect(raw).not.toContain(KIMI_HOME);
    expect(raw).not.toContain('linux:200');
  });

  it('杀前身份漂移（PID 被复用）→ 放弃，不发信号', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      leaders: new Map([[700, { present: false }]]),
      identity: async (_pid, call) => (call === 1 ? 'linux:200' : 'linux:drifted'),
    });
    const result = await sweep(h);
    expect(result).toMatchObject({ candidates: 1, killed: 0, blocked: 1 });
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it('身份读不到 → 不入选，不发信号', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      leaders: new Map([[700, { present: false }]]),
      identity: async () => undefined,
    });
    const result = await sweep(h);
    expect(result).toMatchObject({ candidates: 0, killed: 0, blocked: 0 });
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it('硬截止之后不再发信号', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      leaders: new Map([[700, { present: false }]]),
    });
    // 第一次 now() = startedAt；之后直接跳到硬截止之后。
    let clock = 0;
    const now = () => (clock++ === 0 ? 0 : 9_999);
    const result = await sweep(h, { now });
    expect(result).toMatchObject({ candidates: 1, killed: 0, blocked: 1 });
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it('枚举失败 → ran:false / failed，不抛错', async () => {
    const h = harness({ processes: [] });
    h.ports.listPids = async () => { throw new Error('boom'); };
    await expect(sweep(h)).resolves.toMatchObject({ ran: false, reason: 'failed', killed: 0 });
  });

  it('首领 stat 读不到但进程仍活 → 保守不杀', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      alivePids: [700],
    });
    const result = await sweep(h);
    expect(result).toMatchObject({ candidates: 0, killed: 0, blocked: 0 });
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')('执行层同样校验 uid（selfUid 透传）', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700, uid: UID + 1 })],
      leaders: new Map([[700, { present: false }]]),
    });
    const result = await sweep(h);
    expect(result).toMatchObject({ candidates: 0, killed: 0 });
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it('terminate 抛错 → 记 blocked，不向外抛', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      leaders: new Map([[700, { present: false }]]),
    });
    h.terminate.mockRejectedValueOnce(new Error('boom'));
    await expect(sweep(h)).resolves.toMatchObject({ candidates: 1, killed: 0, blocked: 1 });
  });

  it('terminate 因身份漂移静默返回（进程仍活）→ 记 blocked，不谎报 killed', async () => {
    const h = harness({
      processes: [proc({ pid: 200, pgid: 700 })],
      leaders: new Map([[700, { present: false }]]),
    });
    h.terminate.mockResolvedValueOnce(undefined); // 不删 alive → 复核仍活
    await expect(sweep(h)).resolves.toMatchObject({ candidates: 1, killed: 0, blocked: 1 });
  });

  it.runIf(process.platform === 'linux')('默认 /proc 端口能读自身进程', async () => {
    const ports = defaultHostOrphanSweepPorts();
    expect(await ports.listPids()).toContain(process.pid);
    const stat = await ports.readStat(process.pid);
    expect(stat?.pid).toBe(process.pid);
    // 测试进程可能从终端启动（tty_nr 非 0），这里只断言解析出数值字段。
    expect(typeof stat?.ttyNr).toBe('number');
    const cmdline = await ports.readCmdline(process.pid);
    expect(cmdline && cmdline.length > 0).toBe(true);
    expect(await ports.readCwd(process.pid)).toBeTruthy();
    expect(await ports.readUid(process.pid)).toBe(UID);
  });
});

describe('启动期清扫接线', () => {
  const logger = (logs: Array<{ scope: string; msg: string; data?: Record<string, unknown> }>): HostOrphanSweepLog => ({
    info: (scope, msg, data) => { logs.push({ scope, msg, data }); },
    warn: (scope, msg, data) => { logs.push({ scope, msg, data }); },
  });

  it('成功 → 记汇总日志并返回结果', async () => {
    const logs: Array<{ scope: string; msg: string; data?: Record<string, unknown> }> = [];
    const result = await runStartupHostOrphanSweep({
      kimiHomes: [KIMI_HOME],
      opencodeCwd: USER_DATA,
      log: logger(logs),
      sweep: async () => ({ ran: true, scanned: 10, candidates: 1, killed: 1, blocked: 0, elapsedMs: 5 }),
    });
    expect(result?.killed).toBe(1);
    expect(logs.some((entry) => entry.msg === 'orphan host sweep')).toBe(true);
  });

  it('失败 → 只 log、不抛错、返回 undefined', async () => {
    const logs: Array<{ scope: string; msg: string; data?: Record<string, unknown> }> = [];
    const result = await runStartupHostOrphanSweep({
      kimiHomes: [KIMI_HOME],
      opencodeCwd: USER_DATA,
      log: logger(logs),
      sweep: async () => { throw new Error('boom'); },
    });
    expect(result).toBeUndefined();
    expect(logs.some((entry) => entry.msg === 'orphan host sweep failed')).toBe(true);
  });

  it('超时 → 只 log，不无限阻塞', async () => {
    const logs: Array<{ scope: string; msg: string; data?: Record<string, unknown> }> = [];
    const result = await runStartupHostOrphanSweep({
      kimiHomes: [KIMI_HOME],
      opencodeCwd: USER_DATA,
      log: logger(logs),
      awaitWindowMs: 5,
      sweep: () => new Promise(() => {}),
    });
    expect(result).toBeUndefined();
    expect(logs.some((entry) => entry.msg === 'orphan host sweep exceeded startup window')).toBe(true);
  });
});
