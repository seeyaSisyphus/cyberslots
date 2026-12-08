/**
 * diagnostics — 高负载进程归属诊断的**采集与落盘**（Electron / IO 侧）。
 *
 * 与 `processDiagnosis.ts`（纯逻辑）分工：这里只负责「拿数据、写文件、记日志」，
 * 所有判定都在纯函数里，便于回归。
 *
 * 触发：复用设备监控的告警阈值（`settings.deviceMonitor`）。超载时抓一拍报告，
 * 不是每拍都抓 —— 持续高负载会每 2s 触发一次，那是拿 IO 换噪音。节流窗口内
 * 只留第一份（最接近「刚越线」那一刻的现场，正是用户想看的）。
 *
 * **全程异步**：两次枚举 + 采样窗合计约 1.5s。这个动作恰恰发生在机器已经满载时，
 * 用 `spawnSync` 会把主进程事件循环冻住 2~3 秒（IPC 全停、UI 卡死），既伤体验又
 * 污染正在测量的现场。
 *
 * 平台：Windows（`Get-CimInstance Win32_Process`）、macOS（`ps -axo`）与 Linux
 * （原生 `/proc`）提供父子关系；采集失败时静默降级，不伪造归属结论。
 */

import { app } from 'electron';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { endianness } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import { cutText } from '@shared/text';
import { log } from '../log/logger';
import { logDir } from '../log/logger';
import {
  attributeByTree,
  buildDiagnosisReport,
  buildProcessRoleSummary,
  diffUsage,
  normalizeProcessBaseName,
  parseProcRows,
  summarizeDiagnosis,
  type DiagnosisReport,
  type RawProcRow,
} from './processDiagnosis';

const execFileAsync = promisify(execFile);

const SCOPE = 'system.diag';

/** 采样窗口：两次枚举之间的间隔（进程 CPU 占用靠差分，必须有个窗口）。 */
const SAMPLE_WINDOW_MS = 1200;
/** 同一轮高负载内的抓取节流：每 10 分钟最多一份报告。 */
const THROTTLE_MS = 10 * 60 * 1000;
/** 枚举超时：全机进程表在满载机器上会慢，给足但不无限等。 */
const ENUM_TIMEOUT_MS = 15_000;
/** 单次枚举输出上限（全机进程表的 JSON，正常 1MB 内）。 */
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * 进程快照脚本。
 *
 * 只取回答归属问题所需的最小字段 —— **刻意不取 CommandLine**：引擎 CLI 的
 * argv 可能带 API key / token，日志契约明令凭据永不入盘，且名字 + 父子的结构
 * 信息已足够判定归属。
 *
 * `-Compress` 抑制缩进换行、`ConvertTo-Json -Depth 2` 保证是扁平对象数组；
 * 单进程时 PowerShell 会退化成对象而非数组，由 `parseProcRows` 兜住。
 */
export const PROC_SNAPSHOT_PS = `
Get-CimInstance Win32_Process |
  Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, KernelModeTime, UserModeTime |
  ConvertTo-Json -Depth 2 -Compress
`;

/** Convert BSD/macOS `ps -o time=` (`[D-]HH:MM:SS[.cc]` or `MM:SS.cc`) to 100ns ticks matching Win32_Process CPU units. */
export function parseDarwinPsTimeTo100ns(token: string): number | undefined {
  let raw = token.trim();
  if (!raw) return undefined;
  let days = 0;
  const dash = raw.indexOf('-');
  if (dash > 0) {
    days = Number(raw.slice(0, dash));
    if (!Number.isInteger(days) || days < 0) return undefined;
    raw = raw.slice(dash + 1);
  }
  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 3) return undefined;
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (parts.length === 3) {
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
    seconds = Number(parts[2]);
  } else {
    minutes = Number(parts[0]);
    seconds = Number(parts[1]);
  }
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return undefined;
  if (hours < 0 || minutes < 0 || seconds < 0) return undefined;
  const totalSec = days * 86_400 + hours * 3600 + minutes * 60 + seconds;
  return Math.round(totalSec * 10_000_000);
}

/** Parse `ps -axo pid=,ppid=,rss=,time=,comm=` output (zero CLI args) into RawProcRow[]. */
export function parseDarwinPsRows(stdout: string): RawProcRow[] {
  const out: RawProcRow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    const cpuTime100ns = parseDarwinPsTimeTo100ns(match[4] ?? '');
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isFinite(rssKb) || cpuTime100ns === undefined) {
      continue;
    }
    const rawComm = (match[5] ?? '').trim();
    const slash = rawComm.lastIndexOf('/');
    const shortName = slash >= 0 ? rawComm.slice(slash + 1) : rawComm;
    out.push({
      pid,
      ppid,
      name: cutText(shortName || rawComm, 120),
      workingSetBytes: rssKb * 1024,
      cpuTime100ns,
    });
  }
  return out;
}

const LINUX_USER_HZ = 100;
const AT_PAGESZ = 6;

export function parseLinuxProcStat(stat: string): { pid: number; ppid: number; comm: string; cpuTime100ns: number } | null {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(') ');
  if (open < 0 || close < open) return null;
  const pid = Number(stat.slice(0, open).trim());
  const comm = stat.slice(open + 1, close);
  const fields = stat.slice(close + 2).trim().split(/\s+/u);
  const ppid = Number(fields[1]);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { pid, ppid, comm, cpuTime100ns: Math.max(0, Math.round(((utime + stime) / LINUX_USER_HZ) * 10_000_000)) };
}

export function parseLinuxProcStatm(statm: string, pageSizeBytes: number): number | null {
  const residentPages = Number(statm.trim().split(/\s+/u)[1]);
  if (!Number.isSafeInteger(pageSizeBytes) || pageSizeBytes <= 0 || !Number.isFinite(residentPages) || residentPages < 0) return null;
  return Math.round(residentPages * pageSizeBytes);
}

async function linuxPageSize(procRoot: string): Promise<number | null> {
  try {
    const auxv = await readFile(join(procRoot, 'self', 'auxv'));
    const littleEndian = endianness() === 'LE';
    for (let offset = 0; offset + 16 <= auxv.length; offset += 16) {
      const type = littleEndian ? Number(auxv.readBigUInt64LE(offset)) : Number(auxv.readBigUInt64BE(offset));
      const value = littleEndian ? Number(auxv.readBigUInt64LE(offset + 8)) : Number(auxv.readBigUInt64BE(offset + 8));
      if (type === AT_PAGESZ && Number.isSafeInteger(value) && value > 0) return value;
    }
  } catch {
    return null;
  }
  return null;
}

function isMissingProcEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'EACCES';
}

export async function captureLinuxProcessSnapshot(procRoot = '/proc', pageSizeBytes?: number): Promise<RawProcRow[] | null> {
  const pageSize = pageSizeBytes ?? (await linuxPageSize(procRoot));
  if (!pageSize) return null;
  let names: string[];
  try {
    names = await readdir(procRoot);
  } catch {
    return null;
  }
  const pids = names.filter((name) => /^\d+$/u.test(name));
  const rows: Array<RawProcRow | null> = [];
  for (let offset = 0; offset < pids.length; offset += 64) {
    rows.push(...await Promise.all(pids.slice(offset, offset + 64).map(async (name): Promise<RawProcRow | null> => {
      try {
        const root = join(procRoot, name);
        const [statText, statmText, commText, executable] = await Promise.all([
          readFile(join(root, 'stat'), 'utf8'),
          readFile(join(root, 'statm'), 'utf8'),
          readFile(join(root, 'comm'), 'utf8'),
          readlink(join(root, 'exe')).catch((error: unknown) => {
            if (isMissingProcEntry(error)) return '';
            throw error;
          }),
        ]);
        const stat = parseLinuxProcStat(statText);
        const workingSetBytes = parseLinuxProcStatm(statmText, pageSize);
        if (!stat || workingSetBytes === null || stat.pid !== Number(name)) return null;
        const executableName = executable ? normalizeProcessBaseName(basename(executable)) : '';
        return {
          pid: stat.pid,
          ppid: stat.ppid,
          name: cutText(executableName || stat.comm || commText.trim() || `pid-${stat.pid}`, 120),
          workingSetBytes,
          cpuTime100ns: stat.cpuTime100ns,
        };
      } catch {
        return null;
      }
    })));
  }
  const present = rows.filter((row): row is RawProcRow => row !== null && row.pid !== 0);
  return present.length > 0 ? present : null;
}

/** 跑一次进程枚举；失败/超时一律返回 null（调用方静默降级）。 */
export async function snapshotProcesses(): Promise<RawProcRow[] | null> {
  if (process.platform === 'linux') return captureLinuxProcessSnapshot();
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync(
        '/bin/ps',
        ['-ax', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'rss=', '-o', 'time=', '-o', 'comm='],
        { encoding: 'utf8', timeout: ENUM_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
      );
      const rows = parseDarwinPsRows(stdout);
      return rows.length > 0 ? rows : null;
    } catch (err) {
      log.warn(SCOPE, 'darwin process snapshot failed', undefined, err);
      return null;
    }
  }
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', PROC_SNAPSHOT_PS],
      { windowsHide: true, encoding: 'utf8', timeout: ENUM_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
    );
    return parseProcRows(JSON.parse(stdout));
  } catch (err) {
    log.warn(SCOPE, 'process snapshot failed', undefined, err);
    return null;
  }
}

/** 诊断报告目录（设置页「打开诊断目录」按钮用，也是清理的扫描根）。 */
function diagnosticsRoot(): string {
  return join(logDir(), 'diagnostics');
}

/** 报告文件名：`diag-<时间戳>.<ext>`，与主日志同目录便于一处查看。 */
function reportPath(at: number, ext: 'json' | 'txt'): string {
  return join(diagnosticsRoot(), `diag-${new Date(at).toISOString().replace(/[:.]/g, '-')}.${ext}`);
}

/**
 * 抓一拍诊断（异步，约 1.5s）。
 *
 * 窗口必须真实存在：进程 CPU 占用靠两次采样的差值算，间隔为 0 会得到无意义的
 * 读数。中间那次等待用真 `setTimeout`，不额外拉一个 PowerShell 进程来睡。
 */
export async function captureDiagnosis(input: {
  rootPid: number;
  cores: number;
  totalMemoryBytes: number;
  cpuPercent: number;
  memoryPercent: number;
  thresholdPercent: number;
}): Promise<DiagnosisReport | null> {
  const before = await snapshotProcesses();
  if (!before) return null;

  const startedAt = Date.now();
  const { promise: window, resolve: windowDone } = Promise.withResolvers<void>();
  setTimeout(windowDone, SAMPLE_WINDOW_MS);
  await window;

  const after = await snapshotProcesses();
  if (!after) return null;

  const elapsedMs = Date.now() - startedAt;
  const usage = diffUsage(before, after, elapsedMs, input.cores);
  const { ours } = attributeByTree(after, input.rootPid);
  const oursPids = new Set(ours.map((r) => r.pid));
  const appUsage = usage.filter((u) => oursPids.has(u.pid));
  const externalUsage = usage.filter((u) => !oursPids.has(u.pid));

  const metrics = typeof app.getAppMetrics === 'function' ? app.getAppMetrics() : [];
  const roleSummary = metrics.length > 0 ? buildProcessRoleSummary(metrics, appUsage) : undefined;
  const report = buildDiagnosisReport({
    rootPid: input.rootPid,
    cores: input.cores,
    totalMemoryBytes: input.totalMemoryBytes,
    cpuPercent: input.cpuPercent,
    memoryPercent: input.memoryPercent,
    thresholdPercent: input.thresholdPercent,
    appUsage,
    externalUsage,
    at: Date.now(),
    roleSummary,
  });

  // 全量明细落文件（日志 data 只放摘要 —— 明细可上千行，日志契约要求 data 只放
  // id/计数/耗时）。同时落一份**人可读摘要**：用户从设置页点开诊断目录时先看到的
  // 是结论，不必解析 JSON。失败不阻断：报告本身是尽力而为的诊断产物。
  try {
    mkdirSync(diagnosticsRoot(), { recursive: true });
    const file = reportPath(report.at, 'json');
    writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
    writeFileSync(reportPath(report.at, 'txt'), summarizeDiagnosis(report) + '\n', 'utf8');
    log.warn(SCOPE, 'high load diagnosis captured', {
      verdict: report.verdict,
      appCpu: report.app.cpuPercent,
      appMemBytes: report.app.memoryBytes,
      appCount: report.app.count,
      externalCount: report.external.count,
      file,
      cpuPercent: report.cpuPercent,
      memoryPercent: report.memoryPercent,
      thresholdPercent: report.thresholdPercent,
      reason: report.reason,
    });
  } catch (err) {
    log.warn(SCOPE, 'diagnosis report write failed', undefined, err);
  }
  return report;
}

export interface DiagnosisMetrics {
  cpuPercent: number;
  memoryPercent: number;
  thresholdPercent: number;
  cpuCores: number;
  totalMemoryBytes: number;
}

export interface DiagnosisTrigger {
  onOverload: (metrics: DiagnosisMetrics) => void;
  onAppPressure: (metrics: DiagnosisMetrics) => void;
}

/**
 * 绑定到设备监控生命周期：越过阈值即抓一拍，带节流。
 *
 * 节流的判据是「距离上次抓取」，不用 `isOverloaded` 边沿：持续超载时边沿只来
 * 一次，而用户可能在半小时后还想看当前现场；反过来每拍都抓又会把磁盘写满。
 *
 * **单飞**：抓取在途时忽略新的触发，避免连续越过阈值时并发跑多份枚举
 * （那会在最需要诊断的时候又叠上几份 PowerShell）。
 */
export function createDiagnosisTrigger(): DiagnosisTrigger {
  let lastCaptureAt = 0;
  let lastPressureCaptureAt = 0;
  let inFlight = false;
  const trigger = (metrics: DiagnosisMetrics, pressure: boolean): void => {
    if (inFlight) return;
    const now = Date.now();
    const previous = pressure ? lastPressureCaptureAt : lastCaptureAt;
    if (now - previous < THROTTLE_MS) return;
    if (pressure) lastPressureCaptureAt = now;
    else lastCaptureAt = now;
    inFlight = true;
    void captureDiagnosis({
      rootPid: process.pid,
      cores: metrics.cpuCores,
      totalMemoryBytes: metrics.totalMemoryBytes,
      cpuPercent: metrics.cpuPercent,
      memoryPercent: metrics.memoryPercent,
      thresholdPercent: metrics.thresholdPercent,
    })
      .then((report) => {
        if (!report) {
          if (pressure) lastPressureCaptureAt = 0;
          else lastCaptureAt = 0;
        }
      })
      .finally(() => {
        inFlight = false;
      });
  };
  return {
    onOverload: (metrics) => trigger(metrics, false),
    onAppPressure: (metrics) => trigger(metrics, true),
  };
}
