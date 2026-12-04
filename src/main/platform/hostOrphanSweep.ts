/**
 * hostOrphanSweep — 应用异常退出后残留的引擎共享宿主（kimi / opencode）清扫。
 *
 * 判据是「正向证明」组合（spec §4.2 / 红队 R-01/R-02/R-08/R-13/R-15）：一条
 * 进程只有在**全部**证据都指向「它是本程序上次运行 spawn 的孤儿」时才入选：
 *
 *  1. 非 self（pid / ppid / pgid 三重排除）、非 init、pgid 有效；
 *  2. `pgid !== pid` —— 组长不是本程序 spawn 的形态（托管 spawn 不带
 *     `detached`，server 与父进程同组）；
 *  3. `/proc/<pgid>` 不存在或首领已是僵尸（`state === 'Z'`）—— 组里已经没人
 *     在管这些进程；stat 读不到时用 `kill(pgid, 0)` 判活（活着 = 保守不杀）。
 *     **禁止**用 `systemctl` 单元状态判活：scope 单元只要还有成员就是 active，
 *     而同 scope 里可能混着用户自己的进程；
 *  4. 自身非僵尸、`tty_nr === 0`（终端里用户自起的实例会被 tty 挡住）、
 *     uid 与本进程一致（取不到就跳过该判据）；
 *  5. cmdline 白名单 + cwd 物理身份等于对应数据目录（kimi home / userData）。
 *
 * 执行侧只做**单杀**：`terminate(pid, identity, { group: false })`。绝不发
 * 组信号 —— 组里可能混有用户进程（R-02）。SIGTERM 后 terminate 内建 100ms
 * 身份复核、3s 宽限升级 SIGKILL；3.5s 硬截止只拦「尚未发起」的 terminate，
 * 在途 terminate 的每次信号前仍复核 alive + identity，不会误杀复用 pid。
 *
 * 本结果**不接入** `decideLockFailureAction`（与 `orphanSweep.ts` 完全解耦）。
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { promisify } from 'node:util';

import { log } from '../log/logger';
import { canonicalPathKey } from '../util/pathIdentity';
import { alive, identity, terminate } from './processIdentity';
import {
  readManagedChildRecords,
  updateManagedChildRecordsSync,
  type ManagedChildRecord,
} from './processOwnership';

/** 延迟获取 promisify(execFile)，避免单测仅 mock `spawn` 时模块顶层加载即炸。 */
function getExecFileAsync() {
  return promisify(execFile);
}

// ---------------------------------------------------------------- 纯判据

export type HostOrphanEngine = 'kimi' | 'opencode';

/** 已采集的 `/proc/<pid>/stat` 摘要（comm 之后的状态字段）。 */
export interface ProcStatInfo {
  pid: number;
  /** 单字符进程状态：R/S/D/Z/T… */
  state: string;
  ppid: number;
  pgid: number;
  ttyNr: number;
}

/** 一个待判定进程的全部已采集证据。 */
export interface ProcSample {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  ttyNr: number;
  /** 真实 uid；读不到为 undefined（该判据跳过）。 */
  uid?: number;
  cmdline: readonly string[];
  /** `/proc/<pid>/cwd`；读不到即不入选。 */
  cwd?: string;
  /** `processIdentity.identity(pid)`；读不到即不入选（无法安全复核身份）。 */
  identity?: string;
}

/** 进程组首领的存活形态。 */
export interface LeaderSample {
  /** `/proc/<pgid>` 是否存在；stat 读不到时由 `kill(pgid, 0)` 的存活结论填充。 */
  present: boolean;
  /** 存在时的状态字符；`Z` 视为已死。 */
  state?: string;
}

export interface HostOrphanPlanInput {
  processes: readonly ProcSample[];
  /** pgid → 首领状态；**缺项按「活着」处理**（保守不杀）。 */
  leaders: ReadonlyMap<number, LeaderSample>;
  self: { pid: number };
  /** 本进程 uid；undefined 表示取不到（跳过 uid 判据）。 */
  uid?: number;
  kimiHomes: readonly string[];
  opencodeCwd: string;
  /** 路径物理身份键；默认 `canonicalPathKey`（单测可注入）。 */
  canonicalize?: (path: string) => string;
}

export interface HostOrphanCandidate {
  pid: number;
  pgid: number;
  engine: HostOrphanEngine;
  identity: string;
  cwd: string;
}

/** kimi 形态：`process.title` 覆盖后的单 token `kimi-code`，或 node + main.mjs + web。 */
function matchesKimi(cmdline: readonly string[]): boolean {
  if (cmdline.some((token) => token === 'kimi-code')) return true;
  return cmdline.some((token) => token.includes('main.mjs'))
    && cmdline.some((token) => token.includes('web'));
}

/** `--hostname 127.0.0.1` 与 `--hostname=127.0.0.1` 两种写法。 */
function matchesLoopbackHostname(cmdline: readonly string[]): boolean {
  if (cmdline.some((token) => token === '--hostname=127.0.0.1')) return true;
  for (let i = 0; i < cmdline.length - 1; i++) {
    if (cmdline[i] === '--hostname' && cmdline[i + 1] === '127.0.0.1') return true;
  }
  return false;
}

/** opencode 形态：`opencode … serve … --hostname 127.0.0.1`。 */
function matchesOpencode(cmdline: readonly string[]): boolean {
  return cmdline.some((token) => token.includes('opencode'))
    && cmdline.some((token) => token === 'serve')
    && matchesLoopbackHostname(cmdline);
}

function classify(
  cmdline: readonly string[],
  cwdKey: string,
  kimiKeys: ReadonlySet<string>,
  opencodeKey: string,
): HostOrphanEngine | undefined {
  if (kimiKeys.has(cwdKey) && matchesKimi(cmdline)) return 'kimi';
  if (cwdKey === opencodeKey && matchesOpencode(cmdline)) return 'opencode';
  return undefined;
}

/**
 * 纯判据：输入已采集数据，输出可杀候选。**所有判据正向证明**，任一不满足即
 * 不入选；读不到的证据（uid / cwd / identity / 首领状态）一律按「不安全」处理。
 */
export function planHostOrphanSweep(input: HostOrphanPlanInput): HostOrphanCandidate[] {
  const canonicalize = input.canonicalize ?? canonicalPathKey;
  const kimiKeys = new Set(input.kimiHomes.map((home) => canonicalize(home)));
  const opencodeKey = canonicalize(input.opencodeCwd);
  const candidates: HostOrphanCandidate[] = [];
  for (const proc of input.processes) {
    if (!Number.isInteger(proc.pid) || proc.pid <= 1) continue;
    if (proc.pid === input.self.pid) continue;
    if (proc.ppid === input.self.pid) continue;
    if (proc.pgid === input.self.pid) continue;
    if (!Number.isInteger(proc.pgid) || proc.pgid <= 1) continue;
    // 组长不是本程序 spawn 的形态；也正好把「当前实例自身进程」天然排除。
    if (proc.pgid === proc.pid) continue;
    if (proc.state === 'Z') continue;
    if (proc.ttyNr !== 0) continue;
    if (input.uid !== undefined && proc.uid !== undefined && proc.uid !== input.uid) continue;
    const leader = input.leaders.get(proc.pgid);
    // 采集不到首领信息 = 无法证明「首领已死」→ 保守不杀。
    if (!leader) continue;
    // 首领仍活着（非僵尸）→ 不杀。
    if (leader.present && leader.state !== 'Z') continue;
    if (!proc.cwd) continue;
    if (!proc.identity) continue;
    const engine = classify(proc.cmdline, canonicalize(proc.cwd), kimiKeys, opencodeKey);
    if (!engine) continue;
    candidates.push({
      pid: proc.pid,
      pgid: proc.pgid,
      engine,
      identity: proc.identity,
      cwd: proc.cwd,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------- 采集端口

export interface HostOrphanSweepPorts {
  platform: NodeJS.Platform;
  listPids(): Promise<number[]>;
  readStat(pid: number): Promise<ProcStatInfo | undefined>;
  readCmdline(pid: number): Promise<readonly string[] | undefined>;
  readCwd(pid: number): Promise<string | undefined>;
  readUid(pid: number): Promise<number | undefined>;
  identity(pid: number): Promise<string | undefined>;
  alive(pid: number): boolean;
  terminate(pid: number, expectedIdentity: string, opts?: { group?: boolean }): Promise<void>;
  /** 硬截止计时器（可注入，单测不必真等 3.5s）。 */
  sleep(ms: number): Promise<void>;
  /** macOS：一次性 `/bin/ps` 进程表快照（可注入单测）。 */
  readDarwinPs?: () => Promise<string>;
  /** macOS：经 `lsof` 查询单进程 cwd（仅对命中的未登记 opencode 候选触发）。 */
  readDarwinCwd?: (pid: number) => Promise<string | undefined>;
  /** macOS：读取受管子进程归属台账。 */
  readManagedRecords?: () => ManagedChildRecord[];
  /** macOS：清理已终止的台账记录。 */
  pruneManagedRecords?: (killedKeys: ReadonlySet<string>) => void;
  /** macOS：测试可注入 uid（默认 `process.getuid?.()`）。 */
  selfUid?: number;
}

export interface DarwinHostPsRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  tty: string;
  stat: string;
  command: string;
}

/** Parse `/bin/ps -ax -ww -o pid= -o ppid= -o pgid= -o uid= -o tty= -o stat= -o command=` output. */
export function parseDarwinHostPsRows(stdout: string): DarwinHostPsRow[] {
  const rows: DarwinHostPsRow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    const uid = Number(match[4]);
    const tty = match[5] ?? '';
    const stat = match[6] ?? '';
    const command = (match[7] ?? '').trim();
    if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(ppid) || !Number.isInteger(pgid) || !Number.isInteger(uid) || !command) {
      continue;
    }
    rows.push({ pid, ppid, pgid, uid, tty, stat, command });
  }
  return rows;
}

/** Parse `/usr/sbin/lsof -a -p <pid> -d cwd -Fn` output and extract the `n<path>` line. */
export function parseLsofCwdOutput(stdout: string): string | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.startsWith('n') && rawLine.length > 1) {
      return rawLine.slice(1);
    }
  }
  return undefined;
}

async function readDarwinPsDefault(): Promise<string> {
  const { stdout } = await getExecFileAsync()(
    '/bin/ps',
    ['-ax', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'uid=', '-o', 'tty=', '-o', 'stat=', '-o', 'command='],
    { encoding: 'utf8', timeout: 3_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout;
}

async function readDarwinCwdDefault(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await getExecFileAsync()(
      '/usr/sbin/lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      { encoding: 'utf8', timeout: 1_500, maxBuffer: 64 * 1024 },
    );
    return parseLsofCwdOutput(stdout);
  } catch {
    return undefined;
  }
}

function pruneDarwinManagedRecordsDefault(killedKeys: ReadonlySet<string>): void {
  if (killedKeys.size === 0) return;
  updateManagedChildRecordsSync((cur) => {
    const next = cur.filter((r) => !killedKeys.has(`${r.pid}:${r.childIdentity}`));
    return next.length !== cur.length ? next : null;
  });
}

async function readStatFromProc(pid: number): Promise<ProcStatInfo | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    // comm 里可能含空格 / 括号，必须用最后一个 `)` 切分。
    const close = stat.lastIndexOf(')');
    if (close < 0) return undefined;
    const fields = stat.slice(close + 2).split(' ');
    const state = fields[0];
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    const ttyNr = Number(fields[4]);
    if (!state || state.length !== 1) return undefined;
    if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || !Number.isInteger(ttyNr)) return undefined;
    return { pid, state, ppid, pgid, ttyNr };
  } catch {
    return undefined;
  }
}

async function readCmdlineFromProc(pid: number): Promise<string[] | undefined> {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
    return raw.split('\u0000').filter(Boolean);
  } catch {
    return undefined;
  }
}

async function readCwdFromProc(pid: number): Promise<string | undefined> {
  try {
    return await readlink(`/proc/${pid}/cwd`);
  } catch {
    return undefined;
  }
}

async function readUidFromProc(pid: number): Promise<number | undefined> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const match = /^Uid:\s+(\d+)/m.exec(status);
    if (!match) return undefined;
    const uid = Number(match[1]);
    return Number.isInteger(uid) ? uid : undefined;
  } catch {
    return undefined;
  }
}

async function listPidsFromProc(): Promise<number[]> {
  const names = await readdir('/proc');
  return names.filter((name) => /^\d+$/.test(name)).map(Number);
}

function sleepRef(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** 默认端口：读 `/proc`（Linux）或 `/bin/ps` + `lsof` + 台账（macOS）+ 平台层 processIdentity。 */
export function defaultHostOrphanSweepPorts(): HostOrphanSweepPorts {
  return {
    platform: process.platform,
    listPids: listPidsFromProc,
    readStat: readStatFromProc,
    readCmdline: readCmdlineFromProc,
    readCwd: readCwdFromProc,
    readUid: readUidFromProc,
    identity,
    alive,
    terminate,
    sleep: sleepRef,
    readDarwinPs: readDarwinPsDefault,
    readDarwinCwd: readDarwinCwdDefault,
    readManagedRecords: () => readManagedChildRecords(),
    pruneManagedRecords: pruneDarwinManagedRecordsDefault,
  };
}

// ---------------------------------------------------------------- 执行

/** 清扫总预算（硬截止）。必须大于 `TERMINATE_GRACE_MS`（3s）才能完成升级。 */
export const HOST_ORPHAN_SWEEP_BUDGET_MS = 3_500;

/** 日志窄面（单测可注入收集器，断言字段白名单）。 */
export interface HostOrphanSweepLog {
  info(scope: string, msg: string, data?: Record<string, unknown>): void;
  warn(scope: string, msg: string, data?: Record<string, unknown>, err?: unknown): void;
}

export interface HostOrphanSweepOptions {
  kimiHomes: string[];
  opencodeCwd: string;
  ports?: Partial<HostOrphanSweepPorts>;
  now?: () => number;
  log?: HostOrphanSweepLog;
}

export interface HostOrphanSweepResult {
  ran: boolean;
  /** `unsupported` = 非 Linux/macOS；`failed` = 进程枚举失败。 */
  reason?: 'unsupported' | 'failed';
  scanned: number;
  candidates: number;
  killed: number;
  blocked: number;
  /** 本次清扫耗时（含宽限等待），供启动日志与验收断言。 */
  elapsedMs: number;
}

function emptyResult(ran: boolean, reason?: 'unsupported' | 'failed'): HostOrphanSweepResult {
  return { ran, ...(reason ? { reason } : {}), scanned: 0, candidates: 0, killed: 0, blocked: 0, elapsedMs: 0 };
}

async function executeHostOrphanCandidates(params: {
  candidates: readonly HostOrphanCandidate[];
  scanned: number;
  startedAt: number;
  ports: HostOrphanSweepPorts;
  now: () => number;
  logger: HostOrphanSweepLog;
  onKilled?: (killedPids: ReadonlySet<number>) => void;
}): Promise<HostOrphanSweepResult> {
  const { candidates, scanned, startedAt, ports, now, logger, onKilled } = params;
  if (candidates.length === 0) {
    logger.info('app.startup', 'orphan host sweep done', {
      scanned,
      candidates: 0,
      killed: 0,
      blocked: 0,
    });
    return { ran: true, scanned, candidates: 0, killed: 0, blocked: 0, elapsedMs: now() - startedAt };
  }

  const hardDeadline = startedAt + HOST_ORPHAN_SWEEP_BUDGET_MS;
  const outcome = new Map<number, 'killed' | 'blocked'>();

  const killOne = async (candidate: HostOrphanCandidate): Promise<void> => {
    // 硬截止后不再发信号。
    if (now() >= hardDeadline) {
      outcome.set(candidate.pid, 'blocked');
      return;
    }
    // 杀前复核身份：PID 被复用（身份漂移）或读不到 → 放弃。
    const current = await ports.identity(candidate.pid);
    if (current !== candidate.identity) {
      outcome.set(candidate.pid, 'blocked');
      return;
    }
    if (now() >= hardDeadline) {
      outcome.set(candidate.pid, 'blocked');
      return;
    }
    try {
      // 只单杀：组里可能混有用户进程，绝不 kill(-pid)。SIGTERM → 100ms 复核 →
      // 3s 宽限升级 SIGKILL 由 terminate 内建；硬截止只拦「新发起」的 terminate，
      // 在途 terminate 的每次信号前仍会复核 alive + identity（不会误杀复用 pid）。
      await ports.terminate(candidate.pid, candidate.identity, { group: false });
      // terminate 在身份漂移时会静默返回；按真实存活记账，不谎报 killed。
      outcome.set(candidate.pid, ports.alive(candidate.pid) ? 'blocked' : 'killed');
    } catch {
      outcome.set(candidate.pid, 'blocked');
    }
  };

  // 全候选并行发信号、统一等待，外层兜硬截止。
  const allDone = Promise.allSettled(candidates.map((candidate) => killOne(candidate)));
  const remaining = Math.max(0, hardDeadline - now());
  await Promise.race([allDone, ports.sleep(remaining)]);

  let killed = 0;
  let blocked = 0;
  const killedPids = new Set<number>();
  for (const candidate of candidates) {
    const action = outcome.get(candidate.pid) ?? 'blocked';
    if (action === 'killed') {
      killed++;
      killedPids.add(candidate.pid);
    } else {
      blocked++;
    }
    // 字段白名单：只记 pid / engine / pgid / action / elapsedMs。
    // cmdline / cwd / identity / env / token 一律不落日志（I7）。
    logger.info('app.startup', 'orphan host swept', {
      pid: candidate.pid,
      engine: candidate.engine,
      pgid: candidate.pgid,
      action,
      elapsedMs: now() - startedAt,
    });
  }
  if (killedPids.size > 0) onKilled?.(killedPids);
  logger.info('app.startup', 'orphan host sweep done', {
    scanned,
    candidates: candidates.length,
    killed,
    blocked,
  });
  return { ran: true, scanned, candidates: candidates.length, killed, blocked, elapsedMs: now() - startedAt };
}

/**
 * macOS 孤儿宿主清扫：
 *  1) 优先消费 `darwin-managed-children.json` 台账中的 `opencode-serve` / `kap-server`
 *     记录（lstart 身份匹配 + 原父进程已死或 PID 已复用 → 正向证明）；
 *  2) 对未进台账的 `opencode serve` 孤儿做二次兜底（ppid=1 + 无 tty + 同 uid +
 *     `lsof` cwd 等于 CyberSlots 自身 userData + lstart 可读；`kimi web` 共享 ~/.kimi-code
 *     不做无台账盲杀，防误伤外部 IDE）。
 */
async function sweepDarwinHostOrphans(
  options: HostOrphanSweepOptions,
  ports: HostOrphanSweepPorts,
  now: () => number,
  logger: HostOrphanSweepLog,
  startedAt: number,
): Promise<HostOrphanSweepResult> {
  const readPs = ports.readDarwinPs ?? readDarwinPsDefault;
  const readCwd = ports.readDarwinCwd ?? readDarwinCwdDefault;
  const readRecords = ports.readManagedRecords ?? (() => readManagedChildRecords());
  const pruneRecords = ports.pruneManagedRecords ?? pruneDarwinManagedRecordsDefault;

  let psStdout: string;
  try {
    psStdout = await readPs();
  } catch {
    logger.warn('app.startup', 'orphan host sweep enumeration failed', { elapsedMs: now() - startedAt });
    return emptyResult(false, 'failed');
  }

  const rows = parseDarwinHostPsRows(psStdout);
  const byPid = new Map<number, DarwinHostPsRow>();
  for (const row of rows) byPid.set(row.pid, row);

  const selfPid = process.pid;
  const selfUid = ports.selfUid ?? process.getuid?.();
  const opencodeKey = canonicalPathKey(options.opencodeCwd);
  const candidates: HostOrphanCandidate[] = [];
  const candidatePids = new Set<number>();
  const ledgerKeyByPid = new Map<number, string>();

  const hostRecords = readRecords().filter(
    (rec) => rec.kind === 'opencode-serve' || rec.kind === 'kap-server',
  );
  for (const rec of hostRecords) {
    const row = byPid.get(rec.pid);
    if (!row) continue;
    if (rec.pid === selfPid || row.ppid === selfPid) continue;
    if (row.stat.startsWith('Z')) continue;
    if (selfUid !== undefined && row.uid !== selfUid) continue;
    // childIdentity（lstart）+ uid + kind 已完成正向身份证明，自定义 cliPath 不受 pathHint 子串限制。
    const currentChildId = await ports.identity(rec.pid);
    if (!currentChildId || currentChildId !== rec.childIdentity) continue;
    if (rec.ppid > 1 && byPid.has(rec.ppid)) {
      const currentParentId = await ports.identity(rec.ppid);
      if (!currentParentId || currentParentId === rec.parentIdentity) continue;
    }
    const engine: HostOrphanEngine = rec.kind === 'kap-server' ? 'kimi' : 'opencode';
    candidates.push({
      pid: rec.pid,
      pgid: row.pgid,
      engine,
      identity: rec.childIdentity,
      cwd: '',
    });
    candidatePids.add(rec.pid);
    ledgerKeyByPid.set(rec.pid, `${rec.pid}:${rec.childIdentity}`);
  }

  const unregisteredOpencode = rows.filter((row) => {
    if (candidatePids.has(row.pid)) return false;
    if (row.pid === selfPid || row.ppid !== 1) return false;
    if (row.stat.startsWith('Z')) return false;
    if (row.tty !== '??' && row.tty !== '?') return false;
    if (selfUid !== undefined && row.uid !== selfUid) return false;
    return matchesOpencode(row.command.split(/\s+/).filter(Boolean));
  });

  await Promise.all(
    unregisteredOpencode.map(async (row) => {
      const [cwd, currentId] = await Promise.all([readCwd(row.pid), ports.identity(row.pid)]);
      if (!cwd || !currentId || currentId.startsWith('zombie:')) return;
      if (canonicalPathKey(cwd) !== opencodeKey) return;
      candidates.push({
        pid: row.pid,
        pgid: row.pgid,
        engine: 'opencode',
        identity: currentId,
        cwd,
      });
      candidatePids.add(row.pid);
    }),
  );

  return executeHostOrphanCandidates({
    candidates,
    scanned: rows.length,
    startedAt,
    ports,
    now,
    logger,
    onKilled: (killedPids) => {
      const killedKeys = new Set<string>();
      for (const pid of killedPids) {
        const key = ledgerKeyByPid.get(pid);
        if (key) killedKeys.add(key);
      }
      if (killedKeys.size > 0) pruneRecords(killedKeys);
    },
  });
}

/**
 * 清扫存量孤儿宿主。支持 Linux（`/proc` 正向证明）与 macOS（受管台账 + opencode userData cwd 正向证明）；
 * 其余平台返回 `{ ran: false, reason: 'unsupported' }`，不抛错、不阻塞。任何读失败都只降级为「不杀」。
 */
export async function sweepHostOrphans(options: HostOrphanSweepOptions): Promise<HostOrphanSweepResult> {
  const ports: HostOrphanSweepPorts = { ...defaultHostOrphanSweepPorts(), ...options.ports };
  const now = options.now ?? Date.now;
  const logger = options.log ?? log;
  const startedAt = now();
  if (ports.platform === 'darwin') {
    return sweepDarwinHostOrphans(options, ports, now, logger, startedAt);
  }
  if (ports.platform !== 'linux') return emptyResult(false, 'unsupported');

  let pids: number[];
  try {
    pids = await ports.listPids();
  } catch {
    logger.warn('app.startup', 'orphan host sweep enumeration failed', { elapsedMs: now() - startedAt });
    return emptyResult(false, 'failed');
  }

  const self = { pid: process.pid };
  const selfUid = process.getuid?.();
  const processes: ProcSample[] = [];
  const leaderPids = new Set<number>();

  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const stat = await ports.readStat(pid);
    if (!stat || stat.pid !== pid) continue;
    // 便宜的快筛先过：明显不属本形状的进程连 cmdline / cwd 都不读。
    if (stat.pid === self.pid || stat.ppid === self.pid) continue;
    if (stat.pgid === self.pid || stat.pgid <= 1 || stat.pgid === stat.pid) continue;
    if (stat.state === 'Z' || stat.ttyNr !== 0) continue;
    const cmdline = await ports.readCmdline(pid);
    if (!cmdline || cmdline.length === 0) continue;
    processes.push({ ...stat, cmdline });
    leaderPids.add(stat.pgid);
  }

  await Promise.all(processes.map(async (proc) => {
    proc.uid = await ports.readUid(proc.pid);
    proc.cwd = await ports.readCwd(proc.pid);
    proc.identity = await ports.identity(proc.pid);
  }));

  const leaders = new Map<number, LeaderSample>();
  await Promise.all([...leaderPids].map(async (pgid) => {
    const stat = await ports.readStat(pgid);
    // 读不到 stat 时用 kill(pid,0) 区分「不存在」（可判死）与「存在但读不到」
    //（EACCES/EIO 等，保守按活着处理 → 不杀）。
    leaders.set(pgid, stat ? { present: true, state: stat.state } : { present: ports.alive(pgid) });
  }));

  const candidates = planHostOrphanSweep({
    processes,
    leaders,
    self,
    uid: selfUid,
    kimiHomes: options.kimiHomes,
    opencodeCwd: options.opencodeCwd,
  });

  return executeHostOrphanCandidates({
    candidates,
    scanned: pids.length,
    startedAt,
    ports,
    now,
    logger,
  });
}

// ---------------------------------------------------------------- 启动接线

/** 启动期等待清扫结果的外层上限（清扫自身另有 3.5s 硬截止）。 */
export const STARTUP_HOST_ORPHAN_SWEEP_AWAIT_MS = 4_000;

export interface StartupHostOrphanSweepOptions {
  kimiHomes: string[];
  opencodeCwd: string;
  /** 单测注入；默认真实清扫。 */
  sweep?: (options: { kimiHomes: string[]; opencodeCwd: string }) => Promise<HostOrphanSweepResult>;
  /** 外层等待上限（默认 4s；单测可注入极小值）。 */
  awaitWindowMs?: number;
  log?: HostOrphanSweepLog;
  now?: () => number;
}

/**
 * 启动期执行孤儿清扫并记日志：成功 / unsupported / failed / 超时四种形态都只
 * log，绝不抛错、绝不无限阻塞；超时后不取消在途清扫（其内部在每次信号前复核
 * 身份，已终止的候选不会被误杀）。返回清扫结果或 `undefined`（失败/超时）。
 */
export async function runStartupHostOrphanSweep(
  options: StartupHostOrphanSweepOptions,
): Promise<HostOrphanSweepResult | undefined> {
  const logger = options.log ?? log;
  const now = options.now ?? Date.now;
  const sweep = options.sweep ?? sweepHostOrphans;
  const awaitWindowMs = options.awaitWindowMs ?? STARTUP_HOST_ORPHAN_SWEEP_AWAIT_MS;
  const startedAt = now();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    const sweepPromise = sweep({
      kimiHomes: options.kimiHomes,
      opencodeCwd: options.opencodeCwd,
    }).catch((err: unknown) => {
      logger.warn('app.startup', 'orphan host sweep failed', undefined, err);
      return undefined;
    });
    const awaitWindow = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(undefined);
      }, awaitWindowMs);
      timer.unref?.();
    });
    const swept = await Promise.race([sweepPromise, awaitWindow]);
    if (swept) {
      logger.info('app.startup', 'orphan host sweep', {
        ran: swept.ran,
        reason: swept.reason,
        scanned: swept.scanned,
        candidates: swept.candidates,
        killed: swept.killed,
        blocked: swept.blocked,
        elapsedMs: now() - startedAt,
      });
    } else if (timedOut) {
      logger.warn('app.startup', 'orphan host sweep exceeded startup window', {
        elapsedMs: now() - startedAt,
      });
    }
    return swept;
  } catch (err) {
    logger.warn('app.startup', 'orphan host sweep failed', undefined, err);
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
