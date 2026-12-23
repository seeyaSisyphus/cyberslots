/**
 * mlog — 手机端 PWA 运行期日志（经 RPC 回传桌面落 `mobile-*.jsonl`）。
 *
 * 与 `src/renderer/src/log/logger.ts` 同构（buffer + 节流 + 页面隐藏冲刷），
 * 但有三处**必须**不同的地方 —— 都是从手机端特有约束推出来的，勿照抄渲染层：
 *
 *  1. **sink 未注册时 flush 不清空 buffer**。渲染层走 IPC 是本地管道、随时可用；
 *     手机端 sink 要等 WebSocket 连上并 auth 成功才注册（异步）。若照抄渲染层
 *     无条件 `buffer = []`，首屏日志会在 sink 注册前被静默丢弃。
 *  2. **error 级 flush 带最小间隔门控**。渲染层 error 立即冲刷没问题；手机端每次
 *     flush 是一个 WebSocket 帧，连发 error 会撞桌面限流
 *     （RATE_BURST=90 / RATE_REFILL_PER_SEC=3 / RATE_OVER_LIMIT_CLOSE=50，
 *     见 src/main/remote/remoteService.ts），触发 `rate limit streak exceeded,
 *     closing conn` —— 日志系统把连接打死是最讽刺的自伤。
 *  3. **仅 warn/error 触发上报**。纯 info/debug 的启动产生 0 个网络帧 ——
 *     观测链路绝不能变成新的流量源（AGENTS.md 契约 224）。
 *
 * 依赖注入（`setSink`）而非直接 import client：避免与 store/remoteStore 循环导入
 * （remoteStore 要 import 本模块来注册 sink）。
 */

import { BOOT_MARKS } from '@shared/bootTrace';

import { endBoot, mark, reachedReady, recordError } from './bootTrace';

export type MobileLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface MobileLogData {
  [key: string]: unknown;
}

/** 单条待上报日志（与桌面 `RendererLogEntry` 同形，桌面侧复用同一落盘通道）。 */
export interface MobileLogEntry {
  logId?: string;
  ts: number;
  level: MobileLogLevel;
  scope: string;
  msg: string;
  data?: MobileLogData;
  err?: { name?: string; message: string; stack?: string };
}

export interface MobileLogAck {
  accepted: string[];
  legacy?: boolean;
  attemptedLogIds?: string[];
  counts?: {
    droppedLogIds?: string[];
    failedLogIds?: string[];
  };
}

export type MobileLogSink = (entries: MobileLogEntry[]) => unknown;

export function normalizeMobileLogWireAck(raw: unknown, entries: MobileLogEntry[]): unknown {
  if (!raw || typeof raw !== 'object') {
    return { accepted: [], counts: { droppedLogIds: [], failedLogIds: entries.map((entry) => entry.logId ?? '').filter(Boolean) } };
  }
  const ack = raw as {
    ok?: unknown;
    logIds?: unknown;
    counts?: unknown;
  };
  if (Array.isArray(ack.logIds)) {
    return {
      accepted: ack.logIds.filter((id): id is string => typeof id === 'string'),
      ...(ack.counts && typeof ack.counts === 'object' ? { counts: ack.counts } : {}),
    };
  }
  if (ack.ok === true) {
    return { accepted: entries.map((entry) => entry.logId ?? '').filter(Boolean), legacy: true };
  }
  return { accepted: [], counts: { droppedLogIds: [], failedLogIds: entries.map((entry) => entry.logId ?? '').filter(Boolean) } };
}

const FLUSH_MS = 800;
const BUFFER_LIMIT = 100;
/** error 级立即冲刷的最小间隔（防连发 error 打成流量风暴撞桌面限流）。 */
const ERROR_FLUSH_MIN_INTERVAL_MS = 500;
/** 只有这些级别才值得占流量上报。 */
const REPORT_LEVELS = new Set<MobileLogLevel>(['warn', 'error']);

let sink: MobileLogSink | null = null;
let buffer: MobileLogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let lastFlushAt = 0;
let handlersInstalled = false;
let sending: Promise<MobileLogAck | undefined> | undefined;
let deliveryGeneration = 0;
let droppedEntries = 0;
let failedBatches = 0;
let failedEntries = 0;
let retryDelayMs = ERROR_FLUSH_MIN_INTERVAL_MS;
let retryAt = 0;

/** 注册上报出口（由 remoteStore 在连接 ready 时调用）。 */
export function setSink(fn: MobileLogSink | null): void {
  sink = fn;
  deliveryGeneration += 1;
  sending = undefined;
  retryDelayMs = ERROR_FLUSH_MIN_INTERVAL_MS;
  retryAt = 0;
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  // 出口就绪即把积压的日志送出去（首屏日志在这里补发）。
  if (sink && buffer.some((e) => REPORT_LEVELS.has(e.level))) flush();
}

function serializeErr(err: unknown): { name?: string; message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message.slice(0, 500),
      stack: err.stack?.slice(0, 2000),
    };
  }
  return { message: String(err).slice(0, 500) };
}

function mirror(level: MobileLogLevel, scope: string, msg: string, data?: MobileLogData, err?: unknown): void {
  const text = `[${scope}] ${msg}`;
  const extra: unknown[] = [];
  if (data !== undefined) extra.push(data);
  if (err !== undefined) extra.push(err);
  if (level === 'error') console.error(text, ...extra);
  else if (level === 'warn') console.warn(text, ...extra);
  else console.log(text, ...extra);
}

function finishAck(raw: unknown, batch: MobileLogEntry[]): MobileLogAck {
  const attemptedLogIds = batch.map((entry) => entry.logId ?? '').filter(Boolean);
  const batchIds = new Set(attemptedLogIds);
  const ack: MobileLogAck | undefined =
    raw && typeof raw === 'object' && Array.isArray((raw as MobileLogAck).accepted) ? (raw as MobileLogAck) : undefined;
  if (!ack) {
    buffer = [...batch, ...buffer].slice(-BUFFER_LIMIT);
    return { accepted: [], attemptedLogIds };
  }
  if (ack.legacy) {
    return { accepted: attemptedLogIds, legacy: true, attemptedLogIds };
  }
  const acceptedList = ack.accepted.filter((id) => batchIds.has(id));
  const droppedList = (ack.counts?.droppedLogIds ?? []).filter((id) => batchIds.has(id));
  const failedList = (ack.counts?.failedLogIds ?? []).filter((id) => batchIds.has(id));
  const accepted = new Set(acceptedList);
  const dropped = new Set(droppedList);
  const retry = batch.filter((entry) => {
    const id = entry.logId ?? '';
    return !accepted.has(id) && !dropped.has(id);
  });
  droppedEntries += droppedList.length;
  failedEntries += failedList.length;
  buffer = [...retry, ...buffer].slice(-BUFFER_LIMIT);
  return {
    ...ack,
    accepted: acceptedList,
    attemptedLogIds,
    counts: {
      ...(ack.counts ?? {}),
      droppedLogIds: droppedList,
      failedLogIds: failedList,
    },
  };
}

function deliver(): MobileLogAck | undefined | Promise<MobileLogAck | undefined> {
  if (!sink) return undefined;
  const batch = buffer.filter((e) => REPORT_LEVELS.has(e.level));
  buffer = buffer.filter((e) => !REPORT_LEVELS.has(e.level));
  if (batch.length === 0) return { accepted: [], attemptedLogIds: [] };
  lastFlushAt = Date.now();
  try {
    const raw = sink(batch);
    if (raw && typeof (raw as Promise<unknown>).then === 'function') {
      return Promise.resolve(raw).then((value) => finishAck(value, batch)).catch((error: unknown) => {
        failedBatches += 1;
        buffer = [...batch, ...buffer].slice(-BUFFER_LIMIT);
        throw error;
      });
    }
    return finishAck(raw, batch);
  } catch (error) {
    failedBatches += 1;
    buffer = [...batch, ...buffer].slice(-BUFFER_LIMIT);
    throw error;
  }
}

function scheduleNext(autoContinue: boolean, ack: MobileLogAck | undefined): void {
  if (!autoContinue || !sink) return;
  if (!buffer.some((entry) => REPORT_LEVELS.has(entry.level))) {
    retryDelayMs = ERROR_FLUSH_MIN_INTERVAL_MS;
    retryAt = 0;
    return;
  }
  const madeProgress = (ack?.accepted.length ?? 0) > 0 || (ack?.counts?.droppedLogIds?.length ?? 0) > 0;
  retryDelayMs = madeProgress ? ERROR_FLUSH_MIN_INTERVAL_MS : Math.min(30_000, retryDelayMs * 2);
  retryAt = Date.now() + retryDelayMs;
  scheduleFlush(retryDelayMs);
}

function startDelivery(autoContinue: boolean): Promise<MobileLogAck | undefined> {
  if (sending) return sending;
  const generation = ++deliveryGeneration;
  let result: MobileLogAck | undefined | Promise<MobileLogAck | undefined>;
  try {
    result = deliver();
  } catch (error) {
    scheduleNext(autoContinue, undefined);
    return Promise.reject(error);
  }
  if (!result || typeof (result as Promise<MobileLogAck | undefined>).then !== 'function') {
    sending = undefined;
    scheduleNext(autoContinue, result as MobileLogAck | undefined);
    return Promise.resolve(result as MobileLogAck | undefined);
  }
  sending = Promise.resolve(result)
    .then((ack) => {
      scheduleNext(autoContinue, ack);
      return ack;
    }, (error: unknown) => {
      scheduleNext(autoContinue, undefined);
      throw error;
    })
    .finally(() => {
      if (generation === deliveryGeneration) sending = undefined;
    });
  return sending;
}

/** 冲刷缓冲到 sink。**sink 未注册时保留缓冲不清空**（见文件头约束 1）。 */
export function flush(): void {
  if (!sink) return;
  if (retryAt > Date.now()) {
    scheduleFlush(Math.max(1, retryAt - Date.now()));
    return;
  }
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  void startDelivery(true).catch(() => undefined);
}

export async function flushAndAck(): Promise<MobileLogAck | undefined> {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  retryAt = 0;
  const attempted = new Set<string>();
  let last: MobileLogAck | undefined;
  for (;;) {
    const progress = await startDelivery(false);
    last = progress ?? last;
    for (const id of progress?.attemptedLogIds ?? []) attempted.add(id);
    if (!sink) return last;
    const pending = buffer.filter(
      (entry) => REPORT_LEVELS.has(entry.level) && entry.logId && !attempted.has(entry.logId),
    );
    if (pending.length === 0) return last;
  }
}

function scheduleFlush(delayMs = FLUSH_MS): void {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(flush, delayMs);
}

function push(level: MobileLogLevel, scope: string, msg: string, data?: MobileLogData, err?: unknown): void {
  mirror(level, scope, msg, data, err);
  if (!REPORT_LEVELS.has(level)) return;
  buffer.push({
    logId: crypto.randomUUID(),
    ts: Date.now(),
    level,
    scope: scope.slice(0, 64),
    msg: msg.slice(0, 500),
    ...(data !== undefined ? { data } : {}),
    ...(err !== undefined ? { err: serializeErr(err) } : {}),
  });
  if (buffer.length > BUFFER_LIMIT) {
    const dropped = buffer.length - BUFFER_LIMIT;
    buffer.splice(0, dropped);
    droppedEntries += dropped;
  }
  if (level === 'error') {
    // 约束 2：门控，避免连发 error 打成风暴。
    if (Date.now() - lastFlushAt >= ERROR_FLUSH_MIN_INTERVAL_MS) flush();
    else scheduleFlush();
  } else if (level === 'warn') {
    scheduleFlush();
  }
}

/** 手机端日志入口。scope 建议：app / ui.error / conn / race … */
export const mlog = {
  debug: (scope: string, msg: string, data?: MobileLogData): void => push('debug', scope, msg, data),
  info: (scope: string, msg: string, data?: MobileLogData): void => push('info', scope, msg, data),
  warn: (scope: string, msg: string, data?: MobileLogData): void => push('warn', scope, msg, data),
  error: (scope: string, msg: string, data?: MobileLogData, err?: unknown): void => push('error', scope, msg, data, err),
  flush,
  flushAndAck,
  stats: (): { buffered: number; droppedEntries: number; failedEntries: number; failedBatches: number } => ({
    buffered: buffer.length,
    droppedEntries,
    failedEntries,
    failedBatches,
  }),
};

/**
 * 安装全局钩子（ErrorBoundary 之外的最后一道网）。
 *
 * 每条错误都**同时**进两处：`recordError` 写进启动面包屑（供下次启动分类时
 * 带出上下文），`mlog.error` 进运行期缓冲（连上后立即回传）。
 */
export function installMobileLogHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;

  window.addEventListener('error', (e) => {
    const err = e.error ?? e.message;
    recordError('ui.error', err);
    mlog.error('ui.error', 'uncaught error', { source: e.filename, line: e.lineno }, err);
  });
  window.addEventListener('unhandledrejection', (e) => {
    recordError('ui.error', e.reason);
    mlog.error('ui.error', 'unhandled rejection', undefined, e.reason);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      mark(BOOT_MARKS.hidden);
      flush();
    }
  });
  window.addEventListener('pagehide', (e) => {
    // **只在真正卸载时**标 clean（2026-09-30 真机修正）。
    //
    // pagehide 会在三种截然不同的场景触发，其中两种**不是**「正常结束」：
    //  ① 用户主动划掉/关闭 → 正常；
    //  ② 进 bfcache（`e.persisted === true`）→ 页面会被原样恢复，不是结束；
    //  ③ **被系统回收 / 进程被杀前的通告** → 异常，正是我们要抓的闪退。
    // 原来无条件 `endBoot()` 会把 ②③ 一并标成 clean，让它们下次启动被判
    // 「正常结束」而**完全不上报** —— 真机实测「认证成功后只活 3–6 秒、用户几秒后
    // 又重开」的成串连击（09-03/09-04/09-22 等，间隔 0–29s）恰好落在这一类。
    //
    // 判据：`persisted` 为假才视为真卸载。②由 persisted 挡掉；③与①在事件层面
    // 无法区分，故仅在**已到达 ready**（页面确实可用过）时才敢标 clean —— 未到
    // ready 就 pagehide 说明页面还没能用就被收走，保持「未正常结束」交由分类判异常。
    if (e.persisted !== true && reachedReady()) endBoot();
    flush();
  });
}

/** 仅单测使用：清空模块级状态。 */
export function __resetMlogForTest(): void {
  sink = null;
  buffer = [];
  handlersInstalled = false;
  lastFlushAt = 0;
  sending = undefined;
  deliveryGeneration = 0;
  droppedEntries = 0;
  failedBatches = 0;
  failedEntries = 0;
  retryDelayMs = ERROR_FLUSH_MIN_INTERVAL_MS;
  retryAt = 0;
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
}
