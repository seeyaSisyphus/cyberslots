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
  ts: number;
  level: MobileLogLevel;
  scope: string;
  msg: string;
  data?: MobileLogData;
  err?: { name?: string; message: string; stack?: string };
}

export type MobileLogSink = (entries: MobileLogEntry[]) => void;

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

/** 注册上报出口（由 remoteStore 在连接 ready 时调用）。 */
export function setSink(fn: MobileLogSink | null): void {
  sink = fn;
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

/** 冲刷缓冲到 sink。**sink 未注册时保留缓冲不清空**（见文件头约束 1）。 */
export function flush(): void {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (!sink) return;
  // 只上报 warn/error：纯 info/debug 不进网络（约束 3）。
  const batch = buffer.filter((e) => REPORT_LEVELS.has(e.level));
  buffer = [];
  if (batch.length === 0) return;
  lastFlushAt = Date.now();
  try {
    sink(batch);
  } catch {
    /* 日志通道故障静默 —— 不能反过来影响业务 */
  }
}

function scheduleFlush(): void {
  if (flushTimer !== undefined) return;
  flushTimer = setTimeout(flush, FLUSH_MS);
}

function push(level: MobileLogLevel, scope: string, msg: string, data?: MobileLogData, err?: unknown): void {
  mirror(level, scope, msg, data, err);
  buffer.push({
    ts: Date.now(),
    level,
    scope: scope.slice(0, 64),
    msg: msg.slice(0, 500),
    ...(data !== undefined ? { data } : {}),
    ...(err !== undefined ? { err: serializeErr(err) } : {}),
  });
  if (buffer.length > BUFFER_LIMIT) buffer.splice(0, buffer.length - BUFFER_LIMIT);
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
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
}
