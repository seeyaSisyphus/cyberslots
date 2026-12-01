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

/** Parse `ps -axo pid=,ppid=,uid=,command=` output for macOS orphan detection. */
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

/** Select macOS orphan processes belonging to the current uid whose parent is no longer alive. */
export function selectDarwinOrphanRows(
  rows: readonly DarwinPsRow[],
  selfPid: number,
  selfUid: number | undefined,
): DarwinPsRow[] {
  const alivePids = new Set(rows.map((r) => r.pid));
  const out: DarwinPsRow[] = [];
  for (const row of rows) {
    if (row.pid === selfPid || row.ppid === selfPid) continue;
    if (selfUid !== undefined && row.uid !== selfUid) continue;
    const parentAlive = row.ppid > 1 && alivePids.has(row.ppid);
    if (parentAlive) continue;
    if (DARWIN_ORPHAN_PATTERNS.some((re) => re.test(row.cmd))) {
      out.push(row);
    }
  }
  return out;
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

function sweepDarwinOrphans(): OrphanSweepResult {
  let stdout = '';
  try {
    stdout = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,uid=,command='], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    log.warn('app.startup', 'darwin orphan sweep ps failed', undefined, err);
    return { ran: false, killed: 0 };
  }
  const rows = parseDarwinPsOrphanRows(stdout);
  const victims = selectDarwinOrphanRows(rows, process.pid, process.getuid?.());
  if (victims.length === 0) {
    // Keep ran: false when nothing matched so lock failure retains its single relaunch fallback
    // if an unmatched zombie Chromium instance or stale lock holds SingletonLock.
    return { ran: false, killed: 0 };
  }
  const signaled: DarwinPsRow[] = [];
  for (const v of victims) {
    const detail = `${v.pid}:${cutText(v.cmd, 80)}`;
    try {
      process.kill(v.pid, 'SIGTERM');
      signaled.push(v);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== 'ESRCH') {
        log.warn('app.startup', 'orphan engine kill failed', { detail }, err);
      }
    }
  }
  if (signaled.length > 0) sleepSyncMs(200);
  const survivors: DarwinPsRow[] = [];
  for (const v of signaled) {
    if (!isPidAlive(v.pid)) continue;
    try {
      process.kill(v.pid, 'SIGKILL');
      survivors.push(v);
    } catch {
      /* exited between check and SIGKILL */
    }
  }
  if (survivors.length > 0) sleepSyncMs(50);

  let killed = 0;
  for (const v of signaled) {
    const detail = `${v.pid}:${cutText(v.cmd, 80)}`;
    if (!isPidAlive(v.pid)) {
      killed += 1;
      log.info('app.startup', 'orphan engine killed', { detail });
    } else {
      log.warn('app.startup', 'orphan engine survived SIGKILL', { detail });
    }
  }
  return { ran: killed > 0, killed };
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
