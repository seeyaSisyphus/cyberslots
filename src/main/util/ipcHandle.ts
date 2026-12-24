/**
 * ipcHandle — 主进程 IPC handler 的统一包装（全仓唯一实现）。
 *
 * 行为：handler 抛错一律记 error 日志（含通道名 + 入参摘要）后**原样回抛**渲染层
 * —— 任何 UI 操作失败都能在日志里定位到具体通道与调用形状。此前 `ipc.ts` 与
 * `remote/remoteIpc.ts` 各持一份，而 `webbrowser/WebBrowserService.ts` 的 68 个
 * handler 完全绕过包装，那些通道抛错时日志里查不到通道名（可观测性缺口）。
 *
 * 入参摘要的口径（**只记形状，不记正文**）：字段名全量保留（定位靠它），值按
 * 「可定位且不违规」处理 ——
 *  - ASCII 无空白的短串（id / 路径 / URL / 枚举）原样记，截断 200 字符；
 *  - 其余字符串（含 CJK 的正文、消息流）只记长度；
 *  - 数组记长度 + 前两项形状，嵌套深度封顶 3；
 *  - number / boolean 直记。
 * 密钥类字段名（password / secret / token / …）由 `log/logger` 的递归脱敏再兜一层，
 * 本函数不依赖它 —— 摘要阶段就已把长文本降级为长度。
 */

import { ipcMain } from 'electron';

import { checkChannelPayload, ipcBudgetFor, PerfBudgetViolationError, perfStrictEnabled } from '@shared/channelPerfPolicy';
import { IPC } from '@shared/ipc';
import { PERF_THROTTLE_MS, perfLoggingEnabled } from '@shared/perfBudgets';
import { PerfWindowRegistry, perfNow } from '@shared/perfWindow';
import * as loggerModule from '../log/logger';

const { log } = loggerModule;

let safeLogFieldsRegistered = false;
function ensureSafeLogFieldsRegistered(): void {
  if (safeLogFieldsRegistered) return;
  safeLogFieldsRegistered = true;
  // 部分既有单测只 mock 了 `{ log }`；保留属性读取保护，避免破坏无关测试替身。
  try {
    const register = loggerModule.registerSafeLogFieldValues;
    if (typeof register === 'function') {
      const channels = Object.values(IPC);
      const ipcActivities = channels.map((ch) => `ipc:${ch}`);
      register('channel', channels);
      register('kind', ipcActivities);
      register('last', ipcActivities);
    }
  } catch {
    // 替身未提供 registerSafeLogFieldValues 时跳过登记。
  }
}
ensureSafeLogFieldsRegistered();
import { registerManagedInterval, type ManagedIntervalHandle } from '../system/managedRuntime';
import * as perfMonitorModule from '../system/perfMonitor';

function recordIpcActivity(channel: string): void {
  if (!perfLoggingEnabled()) return;
  // 部分既有单测可能只 mock 了 perfMonitor 的部分导出；保护读取避免破坏无关测试替身。
  try {
    const note = perfMonitorModule.noteMainActivity;
    if (typeof note === 'function') note(`ipc:${channel}`);
  } catch {
    // 替身未导出 noteMainActivity 时安全跳过。
  }
}
import {
  assertHarnessIpcAllowed,
  beginHarnessIpc,
  endHarnessIpc,
  HarnessIsolationError,
  harnessEnabled,
  trackHarnessIpcResult,
} from '../devHarness/isolationPolicy';
import { recordHarnessBoundary } from '../devHarness/boundary';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type IpcHandler = (e: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

/** 值可原样记的字段名（以这些词结尾 = 标识/路径/枚举类，日志规范明确允许）。 */
const IDENT_KEY = /(id|path|url|origin|dir|file|name|kind|mode|type|lang|channel|action|tier|scope|host|provider|engine)$/i;
/** 原样记的值：ASCII 可打印、无空白、长度上限 —— 正文（含空格的英文句、CJK）一律被排除。 */
const SCALAR_MAX = 200;
const ASCII_NO_SPACE = /^[\x21-\x7e]{1,200}$/;

/** 可作为定位线索的标量：返回原串，否则返回 undefined（调用方改记长度）。 */
function asLocator(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length > SCALAR_MAX) return undefined;
  return ASCII_NO_SPACE.test(value) ? value : undefined;
}

/** 只记长度（正文 / 密钥的兜底形态）。 */
function lenOnly(value: string): { len: number } {
  return { len: value.length };
}

/**
 * 对象 / 数组**内部**的值：字符串默认只记长度 —— 这是正文与密钥的防线
 * （只有字段名像标识/路径时才用 `locatorOrLen` 放行，见下）。
 */
function summarizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return lenOnly(value);
  if (typeof value !== 'object') return value;
  if (depth >= 3) return '<deep>';
  if (Array.isArray(value)) {
    // 数组元素多为 id 列表 → 走宽松的顶层口径（正文串仍会被降级为长度）。
    return { arr: value.length, head: value.slice(0, 2).map((v) => summarizeArg(v, depth + 1)) };
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (IDENT_KEY.test(key)) {
      out[key] = locatorOrLen(val, depth + 1);
      continue;
    }
    out[key] = summarizeValue(val, depth + 1);
  }
  return out;
}

/**
 * 标识名字段 / 裸串的宽松口径：ASCII 无空白短串原样，其余记长度。
 *
 * `depth` 必须由调用方透传（**不得归零**）：入参经 Electron structured clone
 * 而来，循环引用是真会到的形状，而标识名字段恰好是最容易成环的位置
 * （`a.url = b; b.url = a`）。归零会让环永远走不到封顶 → 摘要自身栈溢出，
 * 顶掉原始错误、日志也落不下来 —— 恰是本模块要防的事。
 */
function locatorOrLen(value: unknown, depth: number): unknown {
  if (typeof value !== 'string') return summarizeValue(value, depth);
  return asLocator(value) ?? lenOnly(value);
}

/** 顶层入参：裸串默认只记长度；仅显式登记的通道 + 下标允许作为定位信息。 */
function summarizeArg(arg: unknown, depth = 0, allowLocator = false): unknown {
  if (typeof arg === 'string') return allowLocator ? locatorOrLen(arg, depth) : lenOnly(arg);
  return summarizeValue(arg, depth);
}

function allowPositionalLocator(channel: string, index: number): boolean {
  if (channel === 'fs:write') return index === 0 || index === 2;
  if (channel.startsWith('session:')) return index === 0 && channel !== 'session:create';
  if (channel.startsWith('fs:') || channel.startsWith('data-dir:') || channel.startsWith('worktree:')) return index === 0;
  return false;
}

/** 入参摘要（仅失败与已封顶的慢告警路径调用，不进正常热路径）。 */
export function summarizeIpcArgs(args: unknown[], channel = ''): unknown {
  return args.map((arg, index) => summarizeArg(arg, 0, allowPositionalLocator(channel, index)));
}

function summarizePerfIpcArgs(args: unknown[]): unknown {
  return args.map((arg) => (typeof arg === 'string' ? lenOnly(arg) : summarizeArg(arg)));
}

export interface IpcRawPerformanceSummary {
  channel: string;
  count: number;
  totalCount: number;
  droppedSamples: number;
  unit: 'handler-ms';
  p50: number;
  p95: number;
  p99: number;
  max: number;
  totalMs: number;
}

function percentileOf(sorted: readonly number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)] ?? 0;
}

export class IpcPerformanceTracker {
  private readonly windows = new PerfWindowRegistry();
  private readonly rawSamples = new Map<string, { values: number[]; totalCount: number; droppedSamples: number }>();

  constructor(
    private readonly logger: Pick<typeof log, 'info' | 'warn'> = log,
    private readonly now: () => number = perfNow,
    private readonly rawEnabled = harnessEnabled(),
  ) {}

  private noteRaw(channel: string, ms: number): void {
    if (!this.rawEnabled) return;
    const entry = this.rawSamples.get(channel) ?? { values: [], totalCount: 0, droppedSamples: 0 };
    entry.totalCount += 1;
    entry.values.push(ms);
    if (entry.values.length > 512) {
      entry.values.splice(0, entry.values.length - 512);
      entry.droppedSamples += 1;
    }
    this.rawSamples.set(channel, entry);
  }

  snapshotAll(): IpcRawPerformanceSummary[] {
    return [...this.rawSamples.entries()].map(([channel, entry]) => {
      const sorted = [...entry.values].sort((a, b) => a - b);
      return {
        channel,
        count: entry.values.length,
        totalCount: entry.totalCount,
        droppedSamples: entry.droppedSamples,
        unit: 'handler-ms' as const,
        p50: percentileOf(sorted, 0.5),
        p95: percentileOf(sorted, 0.95),
        p99: percentileOf(sorted, 0.99),
        max: sorted.at(-1) ?? 0,
        totalMs: entry.values.reduce((sum, value) => sum + value, 0),
      };
    });
  }

  async measure<T>(channel: string, args: unknown[], fn: () => Promise<T>, summarize?: (args: unknown[]) => unknown): Promise<T> {
    const startedAt = this.now();
    if (!perfLoggingEnabled()) {
      try {
        return await fn();
      } finally {
        this.noteRaw(channel, Math.max(0, this.now() - startedAt));
      }
    }
    try {
      return await fn();
    } finally {
      const ms = Math.max(0, this.now() - startedAt);
      this.noteRaw(channel, ms);
      const { budgetMs } = ipcBudgetFor(channel);
      const observation = this.windows.observe(channel, ms, budgetMs, this.now());
      if (observation.reportSlow) {
        recordHarnessBoundary({ kind: 'slow', channel, ms });
        const safeArgs = summarize ? summarize(args) : summarizePerfIpcArgs(args);
        this.logger.warn('perf.ipc', 'ipc slow', { channel, ms: Math.round(ms * 10) / 10, budgetMs, args: safeArgs });
      }
    }
  }

  drain(): void {
    const now = this.now();
    const ready = this.windows.drainReady(now);
    const droppedChannels = this.windows.drainDroppedKeys();
    if (ready.length === 0 && droppedChannels === 0) return;
    const ops = ready
      .sort(([, a], [, b]) => b.count - a.count)
      .slice(0, 8)
      .map(([channel, summary]) => ({ channel, ...summary }));
    this.logger.info('perf.ipc', 'window', { ops, additionalChannels: Math.max(0, ready.length - ops.length), droppedChannels });
  }
}

const ipcPerformance = new IpcPerformanceTracker();

export function snapshotIpcPerformance(): IpcRawPerformanceSummary[] {
  return ipcPerformance.snapshotAll();
}

let ipcPerfTimer: ManagedIntervalHandle | undefined;
const lastPayloadWarnAt = new Map<string, number>();

function ensureIpcPerfTimer(): void {
  if (ipcPerfTimer?.active || !perfLoggingEnabled()) return;
  ipcPerfTimer = registerManagedInterval('ipc-perf-window', PERF_THROTTLE_MS.ipcDrain, () => ipcPerformance.drain());
}

function guardResponsePayload(channel: string, value: unknown): void {
  if (!perfStrictEnabled() && !perfLoggingEnabled()) return;
  const { sample, violation } = checkChannelPayload('ipc', channel, value);
  if (!violation) return;
  const now = Date.now();
  if (now - (lastPayloadWarnAt.get(channel) ?? Number.NEGATIVE_INFINITY) < PERF_THROTTLE_MS.ipcDrain) return;
  lastPayloadWarnAt.set(channel, now);
  recordHarnessBoundary({ kind: 'payload', channel, bytes: sample.bytes });
  log.warn('perf.ipc', 'payload bloat', {
    channel,
    estimatedBytes: sample.bytes,
    limitBytes: violation.limitBytes,
    sampledNodes: sample.nodes,
    truncated: sample.truncated,
  });
}

/** 注册一个带统一错误日志（含通道名 + 入参摘要）的 invoke handler。`scope` 缺省 `ipc`。 */
export function handleIpc(
  channel: string,
  fn: IpcHandler,
  scope = 'ipc',
  summarize: (args: unknown[]) => unknown = summarizeIpcArgs,
): void {
  ensureIpcPerfTimer();
  ipcMain.handle(channel, async (e, ...args) => {
    beginHarnessIpc();
    recordIpcActivity(channel);
    try {
      assertHarnessIpcAllowed(channel, args);
      const result = await ipcPerformance.measure(
        channel,
        args,
        async () => fn(e, ...args),
        summarize === summarizeIpcArgs ? undefined : summarize,
      );
      guardResponsePayload(channel, result);
      trackHarnessIpcResult(channel, result);
      return result;
    } catch (err) {
      if (err instanceof HarnessIsolationError) {
        recordHarnessBoundary({ kind: 'denied', channel });
        log.warn('harness', 'ipc denied by isolation policy', { channel });
        throw err;
      }
      if (err instanceof PerfBudgetViolationError) {
        recordHarnessBoundary({ kind: 'strict', channel, bytes: err.estimatedBytes });
        log.warn('perf.ipc', 'perf.strict', {
          channel,
          detail: err.detail,
          estimatedBytes: err.estimatedBytes,
          limitBytes: err.limitBytes,
        });
        throw err;
      }
      // err 原样交给 logger（不筛 Error）：`throw 'string'` 这类非 Error 抛值
      // 也要能落进 err 字段 —— logger 的 serializeErr 接受任意值，此前的
      // `instanceof Error` 筛法会把它们静默丢成 undefined。
      recordHarnessBoundary({ kind: 'error', channel, errorName: err instanceof Error ? err.name : typeof err });
      log.error(scope, 'handler failed', { channel, args: summarize === summarizeIpcArgs ? summarizeIpcArgs(args, channel) : summarize(args) }, err);
      throw err;
    } finally {
      endHarnessIpc();
    }
  });
}
