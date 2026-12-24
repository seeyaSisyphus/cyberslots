/**
 * CyberSlots 日志系统 — 主进程核心。
 *
 * 设计约定：
 * - 结构化 JSONL（每行一条记录），按天切分：
 *     userData/logs/main-YYYY-MM-DD.jsonl      主进程
 *     userData/logs/renderer-YYYY-MM-DD.jsonl  渲染进程（经 IPC 转发，同格式）
 *     userData/logs/mobile-YYYY-MM-DD.jsonl    手机端 PWA（经 RPC device.logs 转发，同格式）
 *     userData/logs/compat-audit.jsonl         引擎兼容性审计（独立通道，不动）
 * - 日志边界：引擎 CLI 自己落的日志归引擎（不进本系统）；本系统只记
 *   「本程序侧」行为 —— 生命周期、spawn/exit、协议异常摘要、持久化失败、
 *   关键用户操作。引擎 stdout 全文不灌入（量大且属引擎内容），仅在
 *   意外退出时摘录 stderr 尾部供排障。
 * - 级别：debug（默认不落盘，CS_LOG_LEVEL=debug 开启）/ info / warn / error。
 * - 同步落盘（appendFileSync）：崩溃前不丢日志优先于极致性能；
 *   调用侧务必只记摘要、不记高频大数据（text.delta 等事件流禁止入日志）。
 * - 保留期 logRetentionDays 天（默认 14，可在存储设置改），启动与设置变更时清理过期分片。
 * - 脱敏：data 中 key/token/secret/password/authorization 字段递归打码。
 * - 日志系统自身故障绝不外抛（写盘失败只 console 提示一次）。
 */

import { app } from 'electron';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { redactErrorRaw } from '@shared/errorDetail';
import { perfLoggingEnabled } from '@shared/perfBudgets';
import { cutText } from '@shared/text';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogWriteCounts {
  accepted: number;
  written: number;
  filteredLevel: number;
  filteredPerf: number;
  filteredShape: number;
  droppedOverLimit: number;
  failedBuild: number;
  failedWrite: number;
  dataTruncated: number;
  writtenLogIds?: string[];
  droppedLogIds?: string[];
  failedLogIds?: string[];
}

export interface LogWriteAck {
  token: string;
  stream: LogStream;
  counts: LogWriteCounts;
}

const emptyWriteCounts = (): LogWriteCounts => ({
  accepted: 0,
  written: 0,
  filteredLevel: 0,
  filteredPerf: 0,
  filteredShape: 0,
  droppedOverLimit: 0,
  failedBuild: 0,
  failedWrite: 0,
  dataTruncated: 0,
});

const ackListeners = new Set<(ack: LogWriteAck) => void>();
let activeRunContext: { runId: string; generation: number } | undefined;

export function subscribeLogWriteAck(listener: (ack: LogWriteAck) => void): () => void {
  ackListeners.add(listener);
  return () => ackListeners.delete(listener);
}

export function setLogRunContext(context?: { runId: string; generation: number }): void {
  activeRunContext = context;
}

/** 结构化上下文（必须可 JSON 序列化；只放摘要，不放正文/payload）。 */
export type LogData = Record<string, unknown>;

/** 渲染进程经 IPC 转发的单条日志（ts 由渲染侧打，保证时序真实）。 */
export interface RendererLogEntry {
  logId?: string;
  ts: number;
  level: LogLevel;
  scope: string;
  msg: string;
  data?: LogData;
  err?: { name?: string; message: string; stack?: string };
}

/** 日志流（按来源分文件）。渲染层走 IPC、手机端走 RPC，落盘格式与脱敏同源。 */
export type LogStream = 'main' | 'renderer' | 'mobile';

/** 日志保留天数（默认 14）；由 settings.logRetentionDays 在启动后注入。 */
let retentionDays = 14;
/** data 序列化长度上限 —— 超长说明调用侧误把正文塞进了日志，截断自保。 */
const DATA_MAX_CHARS = 4096;
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** 文件落盘级别（debug 默认只进 console；CS_LOG_LEVEL 可显式设为 debug/info/warn/error）。 */
const FILE_LEVEL: LogLevel = (() => {
  const raw = process.env.CS_LOG_LEVEL?.trim().toLowerCase();
  return raw === 'debug' || raw === 'warn' || raw === 'error' ? raw : 'info';
})();

const SENSITIVE_KEY = /key|token|secret|password|authorization|credential|cookie|jwt|passwd/i;
const SENSITIVE_SHORT_KEY = /(?:^|[_-])(?:pwd|pin)(?:$|[_-])/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key) || SENSITIVE_SHORT_KEY.test(key);
}
const REDACTED = '<redacted>';

/** 零依赖白名单：按字段名登记已知安全的精确字面量（如 IPC 通道名），避免被行内脱敏误伤。 */
const safeFieldValues = new Map<string, Set<string>>();

export function registerSafeLogFieldValues(field: string, values: readonly string[]): void {
  if (typeof field !== 'string' || !field) return;
  let set = safeFieldValues.get(field);
  if (!set) {
    set = new Set<string>();
    safeFieldValues.set(field, set);
  }
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) set.add(value);
  }
}

function isSafeFieldValue(field: string | undefined, value: string): boolean {
  if (!field) return false;
  return safeFieldValues.get(field)?.has(value) ?? false;
}

let dirReady = false;
let writeFailureReported = false;

/**
 * stdio 熔断位 —— 「日志系统自身故障绝不外抛」这条契约的关键实现。
 *
 * 父进程/终端管道断开后，`console.*` 写 stdio 会撞 EPIPE。若该异常逃出日志系统，
 * 就会触发 `uncaughtException`，而处理器（index.ts）又是记一条
 * `log.error('app.error', …)` —— 于是每条日志都制造一次新异常，形成自激循环，
 * 并且 `appendFileSync` 同步写盘把主进程拖成满核。两次实测：
 *   2026-10-01  一夜 1,153,226 条 / 951MB（`logs/main-2026-10-01.jsonl`）
 *   2026-10-03  33,799,385 行 / 27.8GB（`logs/main-2026-10-03.jsonl`）
 *
 * **为什么不能只靠 try/catch（2026-10-03 实测坐实）**：管道断开时 EPIPE 并非从
 * `console.*` 同步抛出，而是由流异步 emit `'error'`。同步 try/catch 一次都命中不了
 * （对照实验：仅 try/catch → 逃逸 154 次 uncaughtException、熔断位恒 false；
 * 挂上 `'error'` 监听 → 逃逸 0 次、首次命中即熔断）。故熔断必须**同时**由
 * 「stdio 的 'error' 事件」与「同步抛」两条路径置位，缺一即失效。
 *
 * 管道断开在进程生命周期内不可恢复，故熔断后不做任何自动重试；文件落盘通道
 * 不受影响，该记的日志一条不少。
 */
let mirrorBroken = false;

/** 置位熔断（幂等）。两条失效路径共用同一出口。 */
function tripMirror(): void {
  mirrorBroken = true;
}

/**
 * 给 stdio 挂 `'error'` 监听 —— 熔断的**主路径**（异步 EPIPE 唯一可捕获点）。
 *
 * 只挂监听不做任何写操作：流 error 一旦有监听即不再抛成 uncaughtException，
 * 我们借此把它转成熔断信号。stdio 可能缺失（GUI 子系统 / 已关闭），全程防御。
 *
 * 挂载是**替换式**的：模块被重新求值（单测 `vi.resetModules()`）时先摘掉上一代
 * 监听再挂新监听，避免监听器堆积（MaxListeners 告警）与「旧代监听把熔断位置到
 * 已废弃模块上、当前模块反而永不熔断」的失真。
 */
const STDIO_WATCH_KEY = Symbol.for('cyberslots.logger.stdioWatch');

function watchStdioErrors(): void {
  const registry = globalThis as unknown as Record<symbol, { stream: NodeJS.WriteStream; handler: () => void }[] | undefined>;
  for (const prev of registry[STDIO_WATCH_KEY] ?? []) {
    if (typeof prev.stream.off === 'function') prev.stream.off('error', prev.handler);
  }
  const attached: { stream: NodeJS.WriteStream; handler: () => void }[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream || typeof stream.on !== 'function') continue;
    const handler = (): void => tripMirror();
    stream.on('error', handler);
    attached.push({ stream, handler });
  }
  registry[STDIO_WATCH_KEY] = attached;
}
watchStdioErrors();

/** 永不外抛的 console 出口（熔断后直接静默丢弃）。 */
function safeConsole(kind: 'log' | 'warn' | 'error', ...args: unknown[]): void {
  if (mirrorBroken) return;
  try {
    console[kind](...args);
  } catch {
    // 同步抛路径（部分平台/流实现）：熔断，杜绝「记日志 → 抛异常 → 再记日志」自激。
    tripMirror();
  }
}

/** 日志根目录（userData/logs）。app ready 前不可调用写路径。 */
export function logDir(): string {
  return join(app.getPath('userData'), 'logs');
}

function dayKey(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本地时区 ISO 串（带偏移），肉眼友好且可机读。 */
function tsString(d: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
    `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}` +
    `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  );
}

/** 递归脱敏并记录是否发生字符串/数组截断（避免额外一次无界 reference 遍历）。 */
function sanitizeTrack(
  value: unknown,
  depth: number,
  stringMax: number,
  arrayMax: number,
  field: string | undefined,
  state: { truncated: boolean },
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const safe = isSafeFieldValue(field, value) ? value : redactLogText(value);
    if (safe.length > stringMax) {
      state.truncated = true;
      return `${cutText(safe, Math.max(0, stringMax - 1))}…`;
    }
    return safe;
  }
  if (typeof value !== 'object') return value;
  if (depth > 4) return '<deep>';
  if (Array.isArray(value)) {
    if (value.length > arrayMax) state.truncated = true;
    const limit = Math.min(value.length, arrayMax);
    const out = new Array<unknown>(limit);
    for (let i = 0; i < limit; i += 1) {
      out[i] = sanitizeTrack(value[i], depth + 1, stringMax, arrayMax, undefined, state);
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? REDACTED : sanitizeTrack(v, depth + 1, stringMax, arrayMax, k, state);
  }
  return out;
}

/** 递归脱敏：敏感字段名整体打码；字符串值保留（调用侧自律不放正文）。 */
function sanitize(value: unknown, depth = 0, stringMax = 500, arrayMax = 50): unknown {
  return sanitizeTrack(value, depth, stringMax, arrayMax, undefined, { truncated: false });
}

function redactLogText(text: string): string {
  return redactErrorRaw(text);
}

function serializeErr(err: unknown): { name?: string; message: string; stack?: string; code?: string } {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      name: err.name,
      message: redactLogText(err.message),
      ...(err.stack ? { stack: redactLogText(err.stack) } : {}),
      ...(code ? { code } : {}),
    };
  }
  return { message: redactLogText(typeof err === 'string' ? err : JSON.stringify(err)) };
}

function writeLine(file: string, line: string): boolean {
  try {
    if (!dirReady) {
      mkdirSync(logDir(), { recursive: true });
      dirReady = true;
    }
    appendFileSync(file, line + '\n', 'utf8');
    return true;
  } catch (err) {
    // 日志写失败绝不外抛（避免反过来弄崩业务链路），console 只报一次。
    if (!writeFailureReported) {
      writeFailureReported = true;
      safeConsole('error', '[log] write failed (further failures muted):', err);
    }
    return false;
  }
}

function mirror(level: LogLevel, scope: string, msg: string, data?: LogData, err?: unknown): void {
  const text = `[${scope}] ${redactLogText(msg)}`;
  const extra: unknown[] = [];
  if (data !== undefined) extra.push(sanitize(data));
  if (err !== undefined) extra.push(serializeErr(err));
  if (level === 'error') safeConsole('error', text, ...extra);
  else if (level === 'warn') safeConsole('warn', text, ...extra);
  else safeConsole('log', text, ...extra);
}

function fitData(data: LogData): { value: unknown; truncated: boolean; chars: number } {
  const variants: Array<[number, number]> = [
    [500, 50],
    [256, 20],
    [128, 10],
    [64, 5],
    [32, 2],
    [16, 1],
  ];
  let first = '';
  for (const [stringMax, arrayMax] of variants) {
    const state = { truncated: false };
    const value = sanitizeTrack(data, 0, stringMax, arrayMax, undefined, state);
    const json = JSON.stringify(value);
    if (first === '') first = json;
    if (json.length <= DATA_MAX_CHARS) return { value, truncated: state.truncated, chars: json.length };
  }
  const keys = Object.keys(data);
  const value = {
    keys: keys.slice(0, 32),
    keyCount: keys.length,
    summary: `${cutText(first, 1024)}…`,
  };
  return { value, truncated: true, chars: JSON.stringify(value).length };
}

function buildLine(
  ts: Date,
  level: LogLevel,
  scope: string,
  msg: string,
  data?: LogData,
  err?: unknown,
): { line: string; dataTruncated: boolean } {
  const line: Record<string, unknown> = { ts: tsString(ts), level, scope, msg: redactLogText(msg) };
  if (activeRunContext) {
    line.runId = activeRunContext.runId;
    line.runGeneration = activeRunContext.generation;
  }
  let dataTruncated = false;
  if (data !== undefined) {
    const fitted = fitData(data);
    line.data = fitted.value;
    dataTruncated = fitted.truncated;
    if (fitted.truncated) {
      line.dataTruncated = true;
      line.dataTruncatedChars = fitted.chars;
    }
  }
  if (err !== undefined) line.err = serializeErr(err);
  return { line: JSON.stringify(line), dataTruncated };
}

type AdmitResult = { ok: true; level: LogLevel } | { ok: false; reason: 'perf' | 'level' | 'shape' };

/** 统一准入门控（record 与 writeEntries 共享同一条校验顺序与计数口径）。 */
function admit(scope: unknown, msg: unknown, level: unknown, counts: LogWriteCounts): AdmitResult {
  if (typeof msg !== 'string' || typeof scope !== 'string') {
    counts.filteredShape += 1;
    return { ok: false, reason: 'shape' };
  }
  counts.accepted += 1;
  if (scope.startsWith('perf.') && !perfLoggingEnabled()) {
    counts.filteredPerf += 1;
    return { ok: false, reason: 'perf' };
  }
  if (typeof level !== 'string' || !Object.prototype.hasOwnProperty.call(LEVEL_ORDER, level)) {
    counts.filteredShape += 1;
    return { ok: false, reason: 'shape' };
  }
  const typedLevel = level as LogLevel;
  if (LEVEL_ORDER[typedLevel] < LEVEL_ORDER[FILE_LEVEL]) {
    counts.filteredLevel += 1;
    return { ok: false, reason: 'level' };
  }
  return { ok: true, level: typedLevel };
}

function record(
  stream: LogStream,
  ts: Date,
  level: LogLevel,
  scope: string,
  msg: string,
  data?: LogData,
  err?: unknown,
): LogWriteCounts {
  const counts = emptyWriteCounts();
  // mirror 必须先于 perf/level 文件门控，确保 console 诊断不会静默消失。
  if (stream === 'main') mirror(level, scope, msg, data, err);
  const admitted = admit(scope, msg, level, counts);
  if (!admitted.ok) return counts;
  let built: ReturnType<typeof buildLine>;
  try {
    built = buildLine(ts, admitted.level, scope, msg, data, err);
    counts.dataTruncated = built.dataTruncated ? 1 : 0;
  } catch {
    counts.failedBuild = 1;
    return counts;
  }
  try {
    if (writeLine(join(logDir(), `${stream}-${dayKey(ts)}.jsonl`), built.line)) counts.written = 1;
    else counts.failedWrite = 1;
  } catch {
    counts.failedWrite = 1;
  }
  return counts;
}

/** 主进程日志入口。scope 建议分层：app.startup / session / engine.codex /
 *  race / cron / fs / settings / ipc / host.opencode … */
export const log = {
  debug: (scope: string, msg: string, data?: LogData): void => {
    record('main', new Date(), 'debug', scope, msg, data);
  },
  info: (scope: string, msg: string, data?: LogData): void => {
    record('main', new Date(), 'info', scope, msg, data);
  },
  warn: (scope: string, msg: string, data?: LogData, err?: unknown): void => {
    record('main', new Date(), 'warn', scope, msg, data, err);
  },
  error: (scope: string, msg: string, data?: LogData, err?: unknown): void => {
    record('main', new Date(), 'error', scope, msg, data, err);
  },
};

export function logMainWithCounts(level: LogLevel, scope: string, msg: string, data?: LogData, err?: unknown): LogWriteCounts {
  return record('main', new Date(), level, scope, msg, data, err);
}

/** 远端批量日志落盘的共享实现（渲染层 IPC / 手机端 RPC 同一套校验与落盘）。
 *  信任边界内的最基本字段校验：非对象 / 缺 scope·msg 一律跳过，不让坏帧炸链路。 */
function writeEntries(stream: LogStream, entries: RendererLogEntry[]): LogWriteCounts {
  const counts = emptyWriteCounts();
  if (!Array.isArray(entries)) {
    counts.filteredShape = 1;
    return counts;
  }
  const ackEntries: RendererLogEntry[] = [];
  const batches = new Map<string, { lines: string[]; logIds: Array<string | undefined> }>();
  let businessIndex = 0;
  for (const e of entries) {
    if (stream === 'renderer' && e?.scope === 'harness.ack' && typeof e.data?.token === 'string' && e.data.token) {
      ackEntries.push(e);
      continue;
    }
    if (businessIndex >= 200) {
      counts.droppedOverLimit += 1;
      if (e?.logId) (counts.droppedLogIds ??= []).push(e.logId);
      continue;
    }
    businessIndex += 1;
    if (!e || typeof e !== 'object') {
      counts.filteredShape += 1;
      continue;
    }
    const admitted = admit(e.scope, e.msg, e.level, counts);
    if (!admitted.ok) {
      if (e.logId) (counts.droppedLogIds ??= []).push(e.logId);
      continue;
    }
    const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? new Date(e.ts) : new Date();
    let built: ReturnType<typeof buildLine>;
    try {
      built = buildLine(ts, admitted.level, e.scope, e.msg, e.data, e.err);
    } catch {
      counts.failedBuild += 1;
      if (e.logId) (counts.droppedLogIds ??= []).push(e.logId);
      continue;
    }
    if (built.dataTruncated) counts.dataTruncated += 1;
    let file: string;
    try {
      file = join(logDir(), `${stream}-${dayKey(ts)}.jsonl`);
    } catch {
      counts.failedWrite += 1;
      if (e.logId) (counts.failedLogIds ??= []).push(e.logId);
      continue;
    }
    let batch = batches.get(file);
    if (!batch) {
      batch = { lines: [], logIds: [] };
      batches.set(file, batch);
    }
    batch.lines.push(built.line);
    batch.logIds.push(e.logId);
  }
  // 按天分批一次 writeLine 落盘（复用原 appendFileSync 调用形状，单分片失败只标记该分片 logId）。
  for (const [file, batch] of batches) {
    let ok = false;
    try {
      ok = writeLine(file, batch.lines.join('\n'));
    } catch {
      ok = false;
    }
    if (ok) {
      counts.written += batch.lines.length;
      for (const logId of batch.logIds) {
        if (logId) (counts.writtenLogIds ??= []).push(logId);
      }
    } else {
      counts.failedWrite += batch.lines.length;
      for (const logId of batch.logIds) {
        if (logId) (counts.failedLogIds ??= []).push(logId);
      }
    }
  }
  for (const e of ackEntries) {
    const ack: LogWriteAck = { token: e.data!.token as string, stream, counts: { ...counts } };
    for (const listener of [...ackListeners]) {
      try {
        listener(ack);
      } catch {
        /* ACK 消费者不得反向影响日志链路 */
      }
    }
  }
  return counts;
}

/** 渲染进程批量日志落盘（IPC 转发入口）。 */
export function writeRendererLogs(entries: RendererLogEntry[]): LogWriteCounts {
  return writeEntries('renderer', entries);
}

/** 手机端批量日志落盘（RPC `device.logs` 转发入口）。
 *  手机端 PWA 的现场只有它自己知道（启动闪退、白屏、未捕获异常），而它的实时上报
 *  受限于「必须先 auth 成功」—— 故手机端日志落独立分片，便于与桌面侧对照排查。 */
export function writeMobileLogs(entries: RendererLogEntry[]): LogWriteCounts {
  return writeEntries('mobile', entries);
}

/** 注入日志保留天数（1–365 取整钳制）；来自 settings.logRetentionDays。 */
export function setLogRetentionDays(days: number): void {
  retentionDays = typeof days === 'number' && Number.isFinite(days) ? Math.max(1, Math.min(365, Math.round(days))) : 14;
}

/** 清理 retentionDays 之前的分片（仅本系统 main-/renderer- 前缀，不碰
 *  compat-audit.jsonl —— 它是审计样本库，生命周期独立）。幂等：重复调用
 *  不再删额外分片。返回本次删除的分片数（供调用侧提示）。 */
export function sweepOldShards(): number {
  let swept = 0;
  let names: string[];
  try {
    names = readdirSync(logDir());
  } catch (err) {
    safeConsole('error', '[log] sweep failed:', err);
    return 0;
  }
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffKey = dayKey(cutoff);
  for (const name of names) {
    // 文件名全匹配白名单 + 日期阈值：只认本程序自产的分片名，其余一律跳过。
    // 新增日志流时必须同步这里 —— 漏改会让该流的分片永不清理、无限增长。
    const m = /^(main|renderer|mobile)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (!m || !m[2] || !(m[2] < cutoffKey)) continue;
    const target = join(logDir(), name);
    try {
      // lstat 不跟随符号链接：目录 / 符号链接一律跳过，只删普通文件，
      // 杜绝「logs 下被放同名链接/目录指向别处」被误删。
      if (!lstatSync(target).isFile()) continue;
      unlinkSync(target);
      swept += 1;
      mirror('info', 'log', `swept old shard: ${name}`);
    } catch (err) {
      // 单个分片失败（被占用 / 已被并发删除）不影响其余分片的清理。
      safeConsole('error', '[log] sweep shard failed:', name, err);
    }
  }
  swept += sweepOldDiagnostics(cutoff.getTime());
  return swept;
}

/**
 * 清理过期诊断报告（`logs/diagnostics/`，与主日志同保留期）。
 *
 * 修复痕迹：分片白名单只认 `main|renderer|mobile-*.jsonl`，诊断报告不在其中 ——
 * 若不在同一处清理，报告会无限堆积（日志契约对此有明文警告）。
 * 放在 `sweepOldShards` 内是为了让「新增日志流要同步清理」这件事只有一个地方要看。
 *
 * 只删普通文件（不跟随符号链接、不递归），与分片清理同款防守。
 */
function sweepOldDiagnostics(cutoffMs: number): number {
  const dir = join(logDir(), 'diagnostics');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0; // 目录还不存在（从未触发过诊断）—— 不是错误
  }
  let removed = 0;
  for (const name of names) {
    if (!/^diag-[\w.-]+\.(json|txt)$/.test(name)) continue;
    const target = join(dir, name);
    try {
      if (!lstatSync(target).isFile()) continue;
      if (statSync(target).mtimeMs >= cutoffMs) continue;
      unlinkSync(target);
      removed += 1;
    } catch {
      // 并发删除 / 被占用：跳过，下轮再试
    }
  }
  return removed;
}

/** 启动初始化：建目录、清旧分片、写启动行。必须在 app ready 之后调用。 */
export function initLogger(): void {
  if (!existsSync(logDir())) mkdirSync(logDir(), { recursive: true });
  dirReady = true;
  sweepOldShards();
  log.info('app.startup', 'logger ready', {
    dir: logDir(),
    fileLevel: FILE_LEVEL,
    version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    electron: process.versions.electron,
    node: process.versions.node,
  });
}
