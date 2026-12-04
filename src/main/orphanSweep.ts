/**
 * sweepOrphanEngines — dev 热重启/崩溃后的自愈：electron-vite 重启是
 * 强杀旧主进程，before-quit 树杀来不及执行，残留的引擎子进程
 * （kimi acp / codex app-server / ai-server 前端）握着继承来的
 * Chromium SingletonLock 句柄，新实例会报
 * process_singleton_win "Lock file can not be created! Error code: 32"。
 *
 * 只清「父进程已死」的机器模式进程（acp / app-server 只有 GUI 客户端
 * 会用），绝不误伤用户终端里的交互式 CLI 或另一个真实实例的子进程。
 */

import { execFileSync, spawnSync } from 'node:child_process';

import { cutText } from '@shared/text';
import { log } from './log/logger';
import { collectDarwinProcessGroupPids } from './platform/processTree';
import {
  getManagedChildrenRegistryPath,
  readDarwinProcessIdentitySync,
  readManagedChildRecords,
  updateManagedChildRecordsSync,
  type ManagedChildRecord,
} from './platform/processOwnership';

/**
 * 清扫脚本。**导出仅为单测断言关键片段**（如 `2>$null` 这类「删掉就静默回归」
 * 的写法必须能被锚住），生产代码只用 `sweepOrphanEngines()`。
 *
 * 输出协议：首行 = 实际击杀成功数；其后每行 = `PID:命令行摘要`（含尝试击杀但
 * 失败的，带 `!` 前缀标记，便于排障时区分「杀不掉」与「杀成功」）。
 */
export const PS_SCRIPT = `
$patterns = @('*kimi-code*main.mjs* acp*', '*codex*app-server*', '*ai-server*-server.js*', '*opencode*serve --hostname 127.0.0.1*', '*claude-code*cli.js*--input-format stream-json*', '*chrome.exe*--remote-debugging-port=*--user-data-dir=*CyberSlots*browser-profile*', '*browser-mcp*server.mjs*', '*computer-mcp*server.mjs*', '*computer-sidecar*sidecar.exe*');
$alive = @{}; Get-Process | ForEach-Object { $alive[$_.Id] = $true };
$killed = @();
$failed = @();
Get-CimInstance Win32_Process | ForEach-Object {
  $cmd = $_.CommandLine;
  if (-not $cmd) { return }
  $hit = $false;
  foreach ($p in $patterns) { if ($cmd -like $p) { $hit = $true; break } }
  if ($hit -and -not $alive.ContainsKey([int]$_.ParentProcessId)) {
    $desc = "$($_.ProcessId):$($cmd.Substring(0, [Math]::Min(80, $cmd.Length)))";
    # 2>$null：taskkill 在「进程已在枚举与击杀之间自行退出」时会把本地化错误写进
    # stderr，那是良性竞态，不能让它污染「脚本是否可信执行」的判据（见 parseSweepOutcome）。
    taskkill /pid $_.ProcessId /T /F 2>$null | Out-Null;
    # 计数必须用真实退出码，不能无条件记为「已杀」：提权错配等真失败若被记成成功，
    # 日志会主动撒谎、且丢掉唯一能区分「杀不掉」的信号。
    if ($LASTEXITCODE -eq 0) { $killed += $desc } else { $failed += "!$desc" }
  }
};
Write-Output ($killed.Count);
foreach ($k in $killed) { Write-Output $k }
foreach ($f in $failed) { Write-Output $f }`;

/** 一次孤儿清扫的结果。**必须**把「跑完了、没清到东西」与「没能执行」分开：
 *  前者是「没有父进程已死的孤儿」，后者是「本平台不支持或 PowerShell 失败/超时」。
 *  单例锁自愈链据此判断「锁是否确被活实例持有」（见 index.ts 的
 *  `decideLockFailureAction`），若把两者都折叠成 0，会把「清扫执行失败、其实
 *  无活实例」误判为「活实例持锁」而放弃自救 —— 表现为双击后没有任何窗口出现。 */
export interface OrphanSweepResult {
  /** 清扫脚本是否真正跑完并给出了可信输出。 */
  ran: boolean;
  /** 清掉的孤儿进程数（未执行时为 0）。 */
  killed: number;
}

/** spawnSync 结果里与判定相关的字段（抽成纯函数入参，便于对失败形态做回归锚点）。 */
export interface SweepSpawnOutcome {
  stdout?: string | null;
  stderr?: string | null;
  status?: number | null;
  /** spawnSync 的 res.error（ENOENT / 超时等）。 */
  error?: unknown;
}

/**
 * 解析清扫脚本的输出。**纯函数**，失败形态可单测。
 *
 * 这里必须显式检查 `error` 与退出码：`spawnSync` 在 ENOENT / 超时 / 非零退出时
 * 都会给出**空 stdout**，若只看「stdout 能否解析成数字」就会把空串经 `?? '0'`
 * 兜成 0 并判为成功（已实测复现：ENOENT、10s 超时、`exit 1` 三种形态全部产出
 * `stdout:''` 或 `undefined`）。那正是本判据要避免的误判。
 * 另外 CIM 枚举中途失败属**非终止**错误：脚本仍会输出 `0` 且退出码 0，故 stderr
 * 非空同样降级为「未可信执行」。
 */
export function parseSweepOutcome(res: SweepSpawnOutcome): OrphanSweepResult {
  // status 必须是明确的 0：null/undefined 表示进程非正常结束（被信号杀死等），
  // 不可当作成功。健康机器上正常退出恒为 0，故此收紧不会引入假失败。
  if (res.error || res.status !== 0) return { ran: false, killed: 0 };
  if ((res.stderr ?? '').trim()) return { ran: false, killed: 0 };
  const lines = (res.stdout ?? '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { ran: false, killed: 0 };
  const n = Number(lines[0]);
  if (!Number.isInteger(n) || n < 0) return { ran: false, killed: 0 };
  return { ran: true, killed: n };
}

/**
 * darwin 孤儿命令行模式表：仅用于统计未在归属台账登记的可疑残留摘要（`unverifiedCount`）。
 * 当前已接入 `darwin-managed-children.json` 归属登记的受管子进程包含共享宿主与引擎/工具子进程
 * （`opencode-serve` / `kap-server` / `dsh-server` / `computer-sidecar` / `browser-chrome` /
 * `claude` / `codex-app-server` / `pi` / `omp` / `acp`）；未登记进程按 fail-closed 仅记计数、绝不凭正则盲杀。
 */
export const DARWIN_ORPHAN_PATTERNS = [
  /kimi-code.*main\.mjs.*\bacp\b/,
  /codex.*app-server/,
  /ai-server.*-server\.js/,
  /opencode.*serve\s+--hostname\s+127\.0\.0\.1/,
  /claude-code.*cli\.js.*--input-format\s+stream-json/,
  /(?:Google Chrome|Chromium|Brave Browser|Microsoft Edge).*--remote-debugging-port=.*--user-data-dir=.*browser-profile\b/,
  /browser-mcp.*server\.mjs/,
  /computer-mcp.*server\.mjs/,
  /computer-sidecar.*DesktopSidecar\.js/,
];

export interface DarwinPsRow {
  pid: number;
  ppid: number;
  uid: number;
  cmd: string;
}

/** Parse `ps -ax -ww -o pid= -o ppid= -o uid= -o command=` output for macOS orphan detection. */
export function parseDarwinPsOrphanRows(stdout: string): DarwinPsRow[] {
  const rows: DarwinPsRow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const uid = Number(match[3]);
    const cmd = (match[4] ?? '').trim();
    if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(ppid) || !Number.isInteger(uid) || !cmd) {
      continue;
    }
    rows.push({ pid, ppid, uid, cmd });
  }
  return rows;
}

export interface SelectDarwinOrphanInput {
  rows: readonly DarwinPsRow[];
  records: readonly ManagedChildRecord[];
  selfPid: number;
  selfUid: number | undefined;
  readIdentity: (pid: number) => string | undefined;
}

export interface SelectDarwinOrphanResult {
  victims: DarwinPsRow[];
  remainingRecords: ManagedChildRecord[];
  unverifiedCount: number;
}

/**
 * macOS 孤儿筛选（R1-H2）：
 * 仅对已持久化在 CyberSlots 归属台账（`darwin-managed-children.json`）中的进程、且通过
 * 子进程 `lstart` 身份一致 + 同 uid + 原父进程确认已死或 PID 已复用的条目判定为孤儿；
 * 仅命中正则但不在归属台账中的进程一律 fail-closed（仅统计摘要计数，绝不发送信号）。
 */
export function selectDarwinOrphanRows(input: SelectDarwinOrphanInput): SelectDarwinOrphanResult {
  const { rows, records, selfPid, selfUid, readIdentity } = input;
  const byPid = new Map<number, DarwinPsRow>();
  for (const row of rows) byPid.set(row.pid, row);

  const victims: DarwinPsRow[] = [];
  const victimPids = new Set<number>();
  const remainingRecords: ManagedChildRecord[] = [];
  const recordByPid = new Map<number, ManagedChildRecord>();

  for (const rec of records) {
    recordByPid.set(rec.pid, rec);
    const row = byPid.get(rec.pid);
    if (!row) {
      // 进程已退出，清理陈旧台账
      continue;
    }
    if (rec.pid === selfPid || row.ppid === selfPid) {
      remainingRecords.push(rec);
      continue;
    }
    if (selfUid !== undefined && row.uid !== selfUid) {
      remainingRecords.push(rec);
      continue;
    }
    const currentChildId = readIdentity(rec.pid);
    if (!currentChildId) {
      // 读取身份瞬时失败：fail-closed，保留记录等待下次核验
      remainingRecords.push(rec);
      continue;
    }
    if (currentChildId !== rec.childIdentity) {
      // 子进程 PID 已被系统复用，摘除陈旧记录，绝不误杀
      continue;
    }
    // childIdentity（lstart）+ uid 已完成正向身份证明；不再用脆弱的 pathHint 子串门禁跳过并误删活记录
    // （omp 经 realpath 跑 @oh-my-pi/pi-coding-agent/dist/cli.js、dsh 源码态跑 bin.ts、自定义 cliPath 均不含引擎名）。

    const parentRowAlive = rec.ppid > 1 && byPid.has(rec.ppid);
    if (parentRowAlive) {
      const currentParentId = readIdentity(rec.ppid);
      if (!currentParentId || currentParentId === rec.parentIdentity) {
        // 原父进程仍在运行（或父身份暂时不可读 → 保守按存活处理）
        remainingRecords.push(rec);
        continue;
      }
      // 原父 PID 已被新进程复用：原父 CyberSlots 已死亡 → 确认为孤儿
    }

    victims.push(row);
    victimPids.add(row.pid);
    remainingRecords.push(rec);
  }

  let unverifiedCount = 0;
  for (const row of rows) {
    if (recordByPid.has(row.pid) || victimPids.has(row.pid)) continue;
    if (row.pid === selfPid || row.ppid === selfPid) continue;
    if (selfUid !== undefined && row.uid !== selfUid) continue;
    const parentAlive = row.ppid > 1 && byPid.has(row.ppid);
    if (parentAlive) continue;
    if (DARWIN_ORPHAN_PATTERNS.some((re) => re.test(row.cmd))) {
      unverifiedCount += 1;
    }
  }

  return { victims, remainingRecords, unverifiedCount };
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== 'ESRCH';
  }
}

export interface DarwinSweepDeps {
  registryFile?: string;
  psStdout?: string;
  readIdentity?: (pid: number) => string | undefined;
  selfPid?: number;
  selfUid?: number;
  isAliveFn?: (pid: number) => boolean;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  sleepFn?: (ms: number) => void;
  budgetMs?: number;
  collectGroupPids?: (pid: number, timeoutMs: number) => number[];
  collectDescendantPids?: (pid: number) => number[];
}

function collectRowDescendantPids(rootPid: number, rows: readonly DarwinPsRow[], selfPid: number): number[] {
  const byParent = new Map<number, number[]>();
  for (const row of rows) {
    if (row.pid === selfPid || row.ppid === selfPid) continue;
    const list = byParent.get(row.ppid) ?? [];
    list.push(row.pid);
    byParent.set(row.ppid, list);
  }
  const descendants: number[] = [];
  const seen = new Set<number>([rootPid, selfPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childPid of byParent.get(cur) ?? []) {
      if (seen.has(childPid)) continue;
      seen.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

function pruneRegistryRecords(
  registryFile: string,
  staleRecords: readonly ManagedChildRecord[],
  extraRemoveKeys?: ReadonlySet<string>,
): void {
  const staleKeys = new Set(staleRecords.map((r) => `${r.pid}:${r.childIdentity}`));
  updateManagedChildRecordsSync((cur) => {
    const next = cur.filter((r) => {
      const key = `${r.pid}:${r.childIdentity}`;
      return !staleKeys.has(key) && !extraRemoveKeys?.has(key);
    });
    return next.length !== cur.length ? next : null;
  }, registryFile);
}

export function sweepDarwinOrphans(deps: DarwinSweepDeps = {}): OrphanSweepResult {
  const deadline = Date.now() + (deps.budgetMs ?? 4_000);
  const expired = (): boolean => Date.now() >= deadline;
  const registryFile = deps.registryFile ?? getManagedChildrenRegistryPath();
  let stdout = deps.psStdout;
  if (stdout === undefined) {
    try {
      // macOS BSD ps: `-o a=,b=` treats `,b=` as column `a`'s header and drops remaining columns;
      // separate `-o` flags + `-ww` are required to emit full untruncated columns with no header.
      stdout = execFileSync('/bin/ps', ['-ax', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'uid=', '-o', 'command='], {
        encoding: 'utf8',
        timeout: Math.max(1, Math.min(5_000, deps.budgetMs ?? 4_000)),
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      log.warn('app.startup', 'darwin orphan sweep ps failed', undefined, err);
      return { ran: false, killed: 0 };
    }
  }

  const readId = (pid: number): string | undefined => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    return deps.readIdentity ? deps.readIdentity(pid) : readDarwinProcessIdentitySync(pid, remaining);
  };
  const selfPid = deps.selfPid ?? process.pid;
  const selfUid = deps.selfUid ?? process.getuid?.();
  const aliveCheck = deps.isAliveFn ?? isPidAlive;
  const killFn = deps.killFn ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const sleepFn = deps.sleepFn ?? sleepSyncMs;

  const rows = parseDarwinPsOrphanRows(stdout);
  const records = readManagedChildRecords(registryFile);
  const { victims, remainingRecords, unverifiedCount } = selectDarwinOrphanRows({
    rows,
    records,
    selfPid,
    selfUid,
    readIdentity: readId,
  });

  if (expired()) {
    log.warn('app.startup', 'darwin orphan sweep exceeded wall-clock budget before selection completed', { budgetMs: deps.budgetMs ?? 4_000 });
    return { ran: false, killed: 0 };
  }

  if (unverifiedCount > 0) {
    log.info('app.startup', 'darwin orphan sweep skipped unverified pattern matches', { unverifiedCount });
  }

  const staleRecords = records.filter((old) => !remainingRecords.some((keep) => keep.pid === old.pid && keep.childIdentity === old.childIdentity));
  if (victims.length === 0) {
    if (staleRecords.length > 0 && registryFile) {
      pruneRegistryRecords(registryFile, staleRecords);
    }
    log.info('app.startup', 'darwin orphan sweep done', {
      scanned: rows.length,
      records: records.length,
      victims: 0,
      stalePruned: staleRecords.length,
      unverifiedCount,
    });
    // ps 与台账核验均已完整执行且确认无孤儿 → ran: true（避免正常启动误打 pre-sweep did not run 及第二实例重复 relaunch）。
    return { ran: true, killed: 0 };
  }

  const recordIdentityByPid = new Map<number, string>(remainingRecords.map((r) => [r.pid, r.childIdentity]));
  const victimsToSignal = [...victims];
  for (const root of victims) {
    let groupMembers: number[] = [];
    try {
      groupMembers = (deps.collectGroupPids
        ? deps.collectGroupPids(root.pid, deadline - Date.now())
        : collectDarwinProcessGroupPids(root.pid, undefined, deadline - Date.now())
      ).filter((pid) => pid !== root.pid && pid !== selfPid);
    } catch {
      groupMembers = [];
    }
    let descendantMembers: number[] = [];
    try {
      descendantMembers = (deps.collectDescendantPids
        ? deps.collectDescendantPids(root.pid)
        : collectRowDescendantPids(root.pid, rows, selfPid)
      ).filter((pid) => pid !== root.pid && pid !== selfPid);
    } catch {
      descendantMembers = [];
    }
    for (const pid of new Set([...groupMembers, ...descendantMembers])) {
      const current = readId(pid);
      if (!current || current.startsWith('zombie:')) continue;
      const prior = rows.find((row) => row.pid === pid);
      if (prior && (prior.ppid === selfPid || (selfUid !== undefined && prior.uid !== selfUid))) continue;
      victimsToSignal.push(prior ?? { pid, ppid: root.pid, uid: root.uid, cmd: `managed child of ${root.pid}` });
      recordIdentityByPid.set(pid, current);
    }
  }
  const uniqueVictimsToSignal = [...new Map(victimsToSignal.map((v) => [v.pid, v])).values()];
  const signaled: DarwinPsRow[] = [];
  for (const v of uniqueVictimsToSignal) {
    if (expired()) break;
    const detail = `${v.pid}:${cutText(v.cmd, 80)}`;
    try {
      killFn(v.pid, 'SIGTERM');
      signaled.push(v);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'ESRCH') {
        log.warn('app.startup', 'orphan engine kill failed', { detail }, err);
      }
    }
  }
  if (signaled.length > 0) sleepFn(200);
  const survivors: DarwinPsRow[] = [];
  const unreadableBeforeKillPids = new Set<number>();
  for (const v of signaled) {
    if (!aliveCheck(v.pid)) continue;
    const expectedId = recordIdentityByPid.get(v.pid);
    const currentId = readId(v.pid);
    if (!expectedId || !currentId) {
      // fail-closed：升级前无法读出或比对目标身份时严禁盲发 SIGKILL，保留台账待下次核验
      unreadableBeforeKillPids.add(v.pid);
      log.warn('app.startup', 'darwin orphan sweep aborted SIGKILL: identity unavailable', { detail: `${v.pid}:${cutText(v.cmd, 80)}` });
      continue;
    }
    if (currentId !== expectedId) {
      // 200ms 窗口内 PID 发生复用，放弃 SIGKILL
      continue;
    }
    try {
      killFn(v.pid, 'SIGKILL');
      survivors.push(v);
    } catch {
      /* exited between check and SIGKILL */
    }
  }
  if (survivors.length > 0) sleepFn(50);

  let killed = 0;
  const deadVictimPids = new Set<number>();
  for (const v of signaled) {
    if (unreadableBeforeKillPids.has(v.pid)) continue;
    const detail = `${v.pid}:${cutText(v.cmd, 80)}`;
    const expectedId = recordIdentityByPid.get(v.pid);
    const aliveNow = aliveCheck(v.pid);
    const currentId = aliveNow ? readId(v.pid) : undefined;
    const deadOrReused = !aliveNow || Boolean(expectedId && currentId && currentId !== expectedId);
    if (deadOrReused) {
      killed += 1;
      deadVictimPids.add(v.pid);
      log.info('app.startup', 'orphan engine killed', { detail });
    } else {
      log.warn('app.startup', 'orphan engine survived SIGKILL', { detail });
    }
  }

  if (registryFile) {
    const killedKeys = new Set<string>();
    for (const pid of deadVictimPids) {
      const expectedId = recordIdentityByPid.get(pid);
      if (expectedId) killedKeys.add(`${pid}:${expectedId}`);
    }
    if (staleRecords.length > 0 || killedKeys.size > 0) {
      pruneRegistryRecords(registryFile, staleRecords, killedKeys);
    }
  }
  const incomplete = expired() || unreadableBeforeKillPids.size > 0;
  return { ran: !incomplete || killed > 0, killed };
}

/** 清孤儿引擎进程（详见文件头）。被杀进程信息（PID + 命令行摘要）记 app.startup 日志。 */
export function sweepOrphanEngines(): OrphanSweepResult {
  if (process.platform === 'darwin') return sweepDarwinOrphans();
  if (process.platform !== 'win32') return { ran: false, killed: 0 };
  const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const parsed = parseSweepOutcome(res);
  if (!parsed.ran) {
    // 失败必须留痕：否则「这台机器 sweep 坏了」在日志里完全不可见。
    log.warn('app.startup', 'orphan sweep did not run reliably', {
      status: res.status,
      hasError: !!res.error,
      stderr: (res.stderr ?? '').trim().slice(0, 200) || undefined,
    }, res.error ?? undefined);
    return parsed;
  }
  // 后续行：击杀成功的是 `PID:命令行摘要`；`!` 前缀 = 尝试击杀但 taskkill 失败
  // （如提权错配）。两者分开记，日志不再把「杀不掉」谎报成「已杀」。
  const lines = (res.stdout ?? '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(1)) {
    if (line.startsWith('!')) {
      log.warn('app.startup', 'orphan engine kill failed', { detail: line.slice(1) });
    } else {
      log.info('app.startup', 'orphan engine killed', { detail: line });
    }
  }
  return parsed;
}
