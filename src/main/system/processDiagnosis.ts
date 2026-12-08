/**
 * processDiagnosis — 高负载进程归属诊断的**纯逻辑**（无 Electron / 无 IO）。
 *
 * 用途：CPU / 内存越过告警阈值时，回答「是本程序（含引擎子进程、终端里跑的东西）
 * 吃掉的，还是这台机器上别的程序本来就需要这么多」。
 *
 * 归属判定走**进程树**（从 Electron 主进程 PID 沿 `ParentProcessId` 往下递归），
 * 而不是按进程名或命令行匹配：
 *   · 结构判定不受改名 / 同名干扰（机器上跑着三个 node.exe 时按名字判断必错）；
 *   · **刻意不采集命令行** —— 引擎 CLI 的 argv 可能带 API key / token，而日志
 *     契约明令凭据永不入盘。名字 + 结构足够回答归属问题。
 *
 * 本文件只做纯函数：采样行的解析、树归属、报告构造、可读文本渲染。
 * 采集（PowerShell 枚举 / 两次采样）在 diagnostics.ts。
 */

import { L } from '../i18n';

/** 单条进程采样行（已从 Win32_Process 归一为数字/短名）。 */
export interface RawProcRow {
  pid: number;
  /** `Win32_Process.ParentProcessId`（0 = 无父，如 System Idle）。 */
  ppid: number;
  /** 可执行文件名（`node.exe` / `Code.exe` …），不含路径。 */
  name: string;
  /** 常驻内存字节（`WorkingSetSize`）。 */
  workingSetBytes: number;
  /**
   * 累计 CPU 时间（100 纳秒为单位，`UserModeTime + KernelModeTime`）。
   * 瞬时占用率由两次采样的差值算出 —— 与主进程 CPU 采样同口径。
   */
  cpuTime100ns: number;
}

/** 单进程诊断结果（含两次采样派生的占用率）。 */
export interface ProcUsage {
  pid: number;
  ppid?: number;
  name: string;
  /** 采样窗口内的 CPU 占用，按**整机**归一（0–100，多核合计口径）。 */
  cpuPercent: number;
  memoryBytes: number;
}

export interface DiagnosisSide {
  /** 该侧进程数。 */
  count: number;
  /** 该侧 CPU 合计（整机归一百分比，可能 > 100）。 */
  cpuPercent: number;
  memoryBytes: number;
  /** 按 CPU 降序的明细（调用方负责截断展示）。 */
  processes: ProcUsage[];
}

export type DiagnosisVerdict =
  /** 本程序侧占了大头。 */
  | 'app-dominated'
  /** 别的程序占了大头。 */
  | 'external-dominated'
  /** 两侧都不显著（例如系统空闲 / 刚回落）。 */
  | 'inconclusive';

export interface ProcessRoleSummary {
  source: 'app-metrics';
  main: DiagnosisSide;
  renderer: DiagnosisSide;
  gpu: DiagnosisSide;
  utility: DiagnosisSide;
  otherApp: DiagnosisSide;
  childProcesses: DiagnosisSide;
}

export interface DiagnosisReport {
  at: number;
  /** 触发时的整机读数。 */
  cpuPercent: number;
  memoryPercent: number;
  thresholdPercent: number;
  /** 整机总量（供报告自解释）。 */
  totalMemoryBytes: number;
  cpuCores: number;
  /** 本程序侧（Electron 主进程 + 全部后代）。 */
  app: DiagnosisSide;
  /** 其余程序（按 CPU 降序）。 */
  external: DiagnosisSide;
  /** 本程序根 PID（报告里写出来，便于事后核对）。 */
  rootPid: number;
  verdict: DiagnosisVerdict;
  /** 判据说明（人话，直接进报告）。 */
  reason: string;
  /** 仅应用内经 app.getAppMetrics() 精确识别；外部采集不得猜测 Electron 内部角色。 */
  roleSummary?: ProcessRoleSummary;
}

/**
 * 解析 Win32_Process 采样。容忍 PowerShell 的两种 JSON 形态（单元素不成数组、
 * 属性大小写差异 —— `ConvertTo-Json` 保留 CIM 原始大小写）。
 *
 * 非法行整条丢弃而不是零值补齐：零值进程会污染归属合计。
 */
export function parseProcRows(raw: unknown): RawProcRow[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const out: RawProcRow[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const pid = toInt(r.ProcessId ?? r.processId);
    const ppid = toInt(r.ParentProcessId ?? r.parentProcessId);
    const name = String(r.Name ?? r.name ?? '');
    const ws = toInt(r.WorkingSetSize ?? r.workingSetSize);
    const kernel = toInt(r.KernelModeTime ?? r.kernelModeTime);
    const user = toInt(r.UserModeTime ?? r.userModeTime);
    if (pid === null || ppid === null) continue;
    // 「System Idle Process」累积的是**空闲**时间（pid 0，每核一份逻辑计数）。
    // 它在采样里永远存在且数值巨大，当成真实进程会污染归属合计：实测一份
    // 报告里它被记成「其余程序 59% CPU」，把结论整个推向「外部导致」。
    // 整条剔除 —— 宁可少算不虚报（契约 213）。
    if (pid === 0 || /^system idle process$/i.test(name)) continue;
    out.push({
      pid,
      ppid,
      name: name || `pid-${pid}`,
      workingSetBytes: Math.max(0, ws ?? 0),
      cpuTime100ns: Math.max(0, (kernel ?? 0) + (user ?? 0)),
    });
  }
  return out;
}

function toInt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

/**
 * 按进程树把采样分成「本程序侧」与「其余」。
 *
 * 从 `rootPid` 沿 ppid 做 BFS。三个必须处理的现实形态：
 *   · **父进程先退出**（引擎 CLI 崩了但孙进程还在）：该进程会悬空 —— 不算本程序侧，
 *     但其子树也无人认领，故一并归入其余侧（宁可少算不虚报，见契约 213 的同款取向）；
 *   · **环**（PID 复用造出的自环/互指）：visited 集合天然断环，不会死循环；
 *   · **rootPid 不在采样里**：本程序侧为空，报告结论回落 inconclusive。
 */
export function attributeByTree(
  rows: RawProcRow[],
  rootPid: number,
): { ours: RawProcRow[]; others: RawProcRow[] } {
  const childrenOf = new Map<number, RawProcRow[]>();
  for (const r of rows) {
    const bucket = childrenOf.get(r.ppid);
    if (bucket) bucket.push(r);
    else childrenOf.set(r.ppid, [r]);
  }
  const ours: RawProcRow[] = [];
  const oursPids = new Set<number>();
  const queue: number[] = [rootPid];
  // rootPid 自身也在采样里（它就是我们自己），先认领。
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const rootRow = byPid.get(rootPid);
  if (rootRow) {
    ours.push(rootRow);
    oursPids.add(rootRow.pid);
  }
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const child of childrenOf.get(pid) ?? []) {
      if (oursPids.has(child.pid)) continue; // 断环 + 防重
      oursPids.add(child.pid);
      ours.push(child);
      queue.push(child.pid);
    }
  }
  const others = rows.filter((r) => !oursPids.has(r.pid));
  return { ours, others };
}

/**
 * 两次采样的差分成瞬时占用率（整机归一）。
 *
 * 分母用 `elapsedSec * cores`，故 8 核跑满 8 个核 = 100%（而不是 800%）——
 * 与 `calculateCpuUsage` 的整机口径一致，用户看到的 CPU% 同义。
 */
export function diffUsage(
  before: RawProcRow[],
  after: RawProcRow[],
  elapsedMs: number,
  cores: number,
): ProcUsage[] {
  const prev = new Map(before.map((r) => [r.pid, r]));
  const denom = (elapsedMs / 1000) * Math.max(1, cores) * 1e7; // 100ns 单位 × 秒
  const out: ProcUsage[] = [];
  for (const r of after) {
    const p = prev.get(r.pid);
    // 采样本拍才出现的进程（pid 缺失）不给估值 —— 无前值可差分，估出来是假的。
    if (!p) continue;
    const delta = Math.max(0, r.cpuTime100ns - p.cpuTime100ns); // 回绕/复用钳到 0
    out.push({
      pid: r.pid,
      ppid: r.ppid,
      name: r.name,
      cpuPercent: denom > 0 ? Math.round((delta / denom) * 100 * 10) / 10 : 0,
      memoryBytes: r.workingSetBytes,
    });
  }
  return out;
}

function sideOf(usage: ProcUsage[]): DiagnosisSide {
  const sorted = [...usage].sort((a, b) => b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes);
  let cpu = 0;
  let mem = 0;
  for (const u of sorted) {
    cpu += u.cpuPercent;
    mem += u.memoryBytes;
  }
  return {
    count: sorted.length,
    cpuPercent: Math.round(cpu * 10) / 10,
    memoryBytes: mem,
    processes: sorted,
  };
}

/**
 * 组装报告并给出归属结论。
 *
 * 判据取「占整机**已用**资源的份额」而不是绝对值：整机 55% 时本程序占 50%
 * 与整机 95% 时本程序占 50% 是两件完全不同的事，用户问的是后者。
 * 两侧都低于 `MIN_SHARE` 时判 inconclusive（例如刚过阈值的那一瞬）。
 */
export function buildDiagnosisReport(input: {
  rootPid: number;
  cores: number;
  totalMemoryBytes: number;
  cpuPercent: number;
  memoryPercent: number;
  thresholdPercent: number;
  appUsage: ProcUsage[];
  externalUsage: ProcUsage[];
  at: number;
  roleSummary?: ProcessRoleSummary;
}): DiagnosisReport {
  const app = sideOf(input.appUsage);
  const external = sideOf(input.externalUsage);
  const usedMemoryBytes = (input.totalMemoryBytes * input.memoryPercent) / 100;

  // 份额 = 本程序侧 / 全机已用（CPU 用「全机占用」作分母，两者同口径整机归一）。
  const MIN_SHARE = 0.5;
  const cpuShare = input.cpuPercent > 0 ? app.cpuPercent / input.cpuPercent : 0;
  const memShare = usedMemoryBytes > 0 ? app.memoryBytes / usedMemoryBytes : 0;

  let verdict: DiagnosisVerdict = 'inconclusive';
  let reason: string;
  if (cpuShare >= MIN_SHARE || memShare >= MIN_SHARE) {
    verdict = 'app-dominated';
    reason = L(
      `本程序侧占整机遇用资源的 ${(cpuShare * 100).toFixed(0)}% CPU / ` +
        `${(memShare * 100).toFixed(0)}% 内存（≥50% 判为本程序为主因）。`,
      `This app accounts for ${(cpuShare * 100).toFixed(0)}% CPU / ` +
        `${(memShare * 100).toFixed(0)}% memory of system usage (≥50% indicates app-dominated load).`,
    );
  } else if (cpuShare < MIN_SHARE && memShare < MIN_SHARE && (app.count > 0 || external.count > 0)) {
    verdict = 'external-dominated';
    reason = L(
      `本程序侧仅占 ${(cpuShare * 100).toFixed(0)}% CPU / ${(memShare * 100).toFixed(0)}% 内存，` +
        `压力主要来自本程序之外（共 ${external.count} 个进程）。`,
      `This app accounts for only ${(cpuShare * 100).toFixed(0)}% CPU / ${(memShare * 100).toFixed(0)}% memory; ` +
        `load is primarily external (${external.count} processes).`,
    );
  } else {
    reason = L(
      '两侧样本都不显著（可能刚越过阈值或读数正在回落），本次不做归因。',
      'Samples on both sides are inconclusive (the threshold may have just been crossed or usage is subsiding); no attribution made.',
    );
  }

  return {
    at: input.at,
    cpuPercent: input.cpuPercent,
    memoryPercent: input.memoryPercent,
    thresholdPercent: input.thresholdPercent,
    totalMemoryBytes: input.totalMemoryBytes,
    cpuCores: input.cores,
    app,
    external,
    rootPid: input.rootPid,
    verdict,
    reason,
    ...(input.roleSummary ? { roleSummary: input.roleSummary } : {}),
  };
}

/**
 * 报告 → 可读文本（进日志 `data` 与报告文件的行摘要）。
 *
 * **只输出摘要**：明细进程表可能上千行，日志契约要求 `data` 只放 id/计数/耗时；
 * 全量明细落在诊断报告文件里，日志行只写结论与 Top 几项。
 */
export function summarizeDiagnosis(report: DiagnosisReport, topN = 5): string {
  const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);
  const top = report.app.processes
    .slice(0, topN)
    .map((p) => `${p.name}#${p.pid} ${p.cpuPercent}%/${gb(p.memoryBytes)}G`)
    .join(', ');
  const topExt = report.external.processes
    .slice(0, topN)
    .map((p) => `${p.name}#${p.pid} ${p.cpuPercent}%/${gb(p.memoryBytes)}G`)
    .join(', ');
  return [
    L(`判据：${report.reason}`, `Rationale: ${report.reason}`),
    L(
      `本程序侧 ${report.app.count} 进程 · CPU ${report.app.cpuPercent}% · 内存 ${gb(report.app.memoryBytes)}GB` +
        (top ? ` ［${top}］` : ''),
      `App ${report.app.count} processes · CPU ${report.app.cpuPercent}% · Memory ${gb(report.app.memoryBytes)}GB` +
        (top ? ` [${top}]` : ''),
    ),
    L(
      `其余程序 ${report.external.count} 进程 · CPU ${report.external.cpuPercent}% · 内存 ${gb(report.external.memoryBytes)}GB` +
        (topExt ? ` ［${topExt}］` : ''),
      `Other processes ${report.external.count} · CPU ${report.external.cpuPercent}% · Memory ${gb(report.external.memoryBytes)}GB` +
        (topExt ? ` [${topExt}]` : ''),
    ),
  ].join('\n');
}

/**
 * 找出 CyberSlots **主进程**行，作为归属树的根。
 *
 * 为什么不能直接用「当前进程」当根：命令行探针（如 skill 的 `--live`）跑在
 * 「终端 → node」这条链上，而真正要判定的是**桌面应用**。实测直接 root 在探针自己身上时，
 * CyberSlots 的全部进程被算进「其余程序」—— 恰好把用户的问题答反了。
 *
 * 判据：兼容 `CyberSlots.exe` / `CyberSlots` / `cyberslots`，且父进程不是另一个
 * 应用进程。启动器已退出但应用子树完整时仍可锚定；只有缺乏外部父进程且
 * 没有任何应用子进程的孤立单进程才 fail-closed 返回 `null`。多实例取最大常驻内存根。
 */
export function normalizeProcessBaseName(name: string): string {
  const withoutDeleted = name.trim().replace(/ \(deleted\)$/u, '');
  return withoutDeleted.split(/[\\/]/u).pop()!.toLowerCase();
}

function isAppMainProcess(row: RawProcRow): boolean {
  return /^cyberslots(?:\.exe)?$/u.test(normalizeProcessBaseName(row.name));
}

function isAppRelatedProcess(row: RawProcRow): boolean {
  const name = normalizeProcessBaseName(row.name);
  return isAppMainProcess(row) || /^cyberslots helper(?: \([^)]+\))?$/u.test(name);
}

export function detectAppRoot(rows: RawProcRow[]): RawProcRow | null {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const appPids = new Set(rows.filter(isAppRelatedProcess).map((row) => row.pid));
  const roots = rows.filter((row) => {
    if (!isAppMainProcess(row) || appPids.has(row.ppid)) return false;
    if (row.ppid <= 1 || byPid.has(row.ppid)) return true;
    return rows.some((child) => child.ppid === row.pid && isAppRelatedProcess(child));
  });
  if (roots.length === 0) return null;
  return roots.sort((a, b) => b.workingSetBytes - a.workingSetBytes)[0] ?? null;
}

export interface TopologyProcessGroups {
  root: RawProcRow[];
  sameApplicationName: RawProcRow[];
  otherDescendants: RawProcRow[];
  external: RawProcRow[];
}

export function buildTopologyProcessGroups(rows: RawProcRow[], rootPid: number): TopologyProcessGroups {
  const { ours, others } = attributeByTree(rows, rootPid);
  return {
    root: ours.filter((row) => row.pid === rootPid),
    sameApplicationName: ours.filter((row) => row.pid !== rootPid && isAppRelatedProcess(row)),
    otherDescendants: ours.filter((row) => row.pid !== rootPid && !isAppRelatedProcess(row)),
    external: others,
  };
}

export interface AppMetricRoleRow {
  pid: number;
  type: string;
  cpu?: { percentCPUUsage?: number };
  memory?: { workingSetSize?: number };
}

export function buildProcessRoleSummary(
  metrics: readonly AppMetricRoleRow[],
  appUsage: readonly ProcUsage[],
): ProcessRoleSummary {
  const usageByPid = new Map(appUsage.map((row) => [row.pid, row]));
  const metricPids = new Set(metrics.map((metric) => metric.pid));
  const groups: Record<keyof Omit<ProcessRoleSummary, 'source'>, ProcUsage[]> = {
    main: [],
    renderer: [],
    gpu: [],
    utility: [],
    otherApp: [],
    childProcesses: [],
  };
  for (const metric of metrics) {
    const sampled = usageByPid.get(metric.pid);
    const usage: ProcUsage = sampled ?? {
      pid: metric.pid,
      name: metric.type,
      cpuPercent: 0,
      memoryBytes: Math.max(0, metric.memory?.workingSetSize ?? 0) * 1024,
    };
    if (metric.type === 'Browser') groups.main.push(usage);
    else if (metric.type === 'Tab') groups.renderer.push(usage);
    else if (metric.type === 'GPU') groups.gpu.push(usage);
    else if (metric.type === 'Utility') groups.utility.push(usage);
    else groups.otherApp.push(usage);
  }
  for (const usage of appUsage) {
    if (!metricPids.has(usage.pid)) groups.childProcesses.push(usage);
  }
  return {
    source: 'app-metrics',
    main: sideOf(groups.main),
    renderer: sideOf(groups.renderer),
    gpu: sideOf(groups.gpu),
    utility: sideOf(groups.utility),
    otherApp: sideOf(groups.otherApp),
    childProcesses: sideOf(groups.childProcesses),
  };
}
