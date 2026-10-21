/**
 * subagentUsage — omp 家族子代理转写的**共享解析件**（唯一实现）。
 *
 * omp 与 omp-rpc 是同一二进制的两条协议壳：子代理转写落在会话 artifacts 目录
 * （`<会话文件去掉 .jsonl>/<agentId>.jsonl`），行内带引擎原生三桶用量与时间戳。
 * 本模块只提供与协议无关的解析原语：
 *   · `usageSampleFromLine` —— 单行 → 归一三元组样本；
 *   · `SubagentGenClock` —— 相邻用量行时间戳区间累加（契约 412 的生成时长分母）；
 *   · `statSafe` / `readRange` —— 惰性落盘文件的存在性探测与有界增量读。
 *
 * 采集策略（增量游标、基线判定、防双计）在各自的适配器侧：omp-rpc 走
 * `../ompRpc/subagentUsage` 的 `OmpRpcSubagentUsage`；本模块刻意不认识 ACP 事件、
 * 不认识回合，只回答「这一行是不是用量、这段时间生成了多久」。
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';

import { bucketsToBreakdown, type UsageBreakdown } from '../turnUsage';

/** 单次采集单文件的读取上限：子代理转写可达数 MB（实证 4.1MB），但仍给路径
 *  级兜底防病态文件把主进程读爆；超出部分留待下次采集（offset 只推进已读部分）。 */
const MAX_READ_BYTES = 32 * 1024 * 1024;

/** 一条已解析的用量记录（模型 + 已归一三元组）。 */
export interface SubagentUsageSample {
  /** 模型名（子代理文件里 `message.model` 的原样值，裸名如 `deepseek-v4.1-flash`）；
   *  空串 = 该行未自报模型，调用方按「只计总量、不建分账段」处理（残差归行模型）。 */
  model: string;
  breakdown: UsageBreakdown;
  /** API 调用次数（每个 assistant / model_usage 行 = 一次真实请求）。 */
  calls: number;
  /** 该行时间戳（ms epoch，由 `entry.timestamp` ISO 串解析）；缺省 = 该行无可用时间戳。 */
  ts?: number;
}

/** 子代理「生成活跃时长」相邻区间阈值（ms）：相邻两条**用量行**的时间戳间距 ≤ 此值
 *  才计入生成时长，超过则判为「子代理在等工具/等调度」剔除（只向少计方向容错）。
 *
 * 阈值由本机真实转写分布裁定（2026-10-16 实测 `~/.omp/agent/sessions` 16 个子代理
 * 文件 / 1123 条用量行 / 1107 个相邻间隔）：min 9ms、p50 5.9s、p90 19.4s、p95 27.0s、
 * p99 66.6s、max 274.8s；区间分布 [60s,120s) 11 个、[120s,300s) 2 个、≥300s 0 个。
 * 取 120s：已覆盖 p99 之外仅剩 2 个样本，再大放进来的只能是等待/工具窗口。
 * 回归锚点见 `subagentUsage.test.ts`（跨阈值两侧的区间必须一进一出）。 */
export const SUBAGENT_GEN_GAP_THRESHOLD_MS = 120_000;

interface FileState {
  offset: number;
  carry: string;
  /** 该文件的生成活跃时长钟（与增量采集同行喂入，跨 harvest 桥接）。 */
  clock: SubagentGenClock;
  /** 已随 harvest 上报过的时长 latch：时长与 token 同批次、同入口入账，
   *  增量语义 = max(0, 当前累计 − 本 latch)，进程内幂等（offset 不重读 ⇒ 钟不倒退）。 */
  reportedGenMs: number;
}

/** 转写行时间戳（`entry.timestamp` ISO 串 → ms epoch）；无字段/解析失败 = undefined。 */
function entryTimestampMs(entry: Record<string, unknown>): number | undefined {
  const raw = entry.timestamp;
  if (typeof raw !== 'string' || !raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

/** 解析一行 JSONL → 一条用量记录；非用量行返回 undefined（纯函数，单测直取）。 */
export function usageSampleFromLine(line: string): SubagentUsageSample | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return undefined; // 截断/损坏行：丢这一行，绝不让整份采集失败
  }
  const type = entry.type;
  const usage =
    type === 'model_usage'
      ? (entry.usage as Record<string, unknown> | undefined)
      : (() => {
          const message = entry.message as Record<string, unknown> | undefined;
          return message?.role === 'assistant' ? (message.usage as Record<string, unknown> | undefined) : undefined;
        })();
  if (!usage || typeof usage !== 'object') return undefined;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const breakdown = bucketsToBreakdown({
    input: num(usage.input),
    cacheRead: num(usage.cacheRead),
    cacheWrite: num(usage.cacheWrite),
    output: num(usage.output),
  });
  const modelSource = type === 'model_usage' ? entry.model : (entry.message as Record<string, unknown> | undefined)?.model;
  // 全零用量行：**请求已发出但没产生 token**（实测形态 = `stopReason: 'error'` 的
  // 失败/被拒调用）。引擎自己的 `SingleResult.requests` 把这类 message_end 一并计数，
  // 故只计请求、不建三元组 —— `TurnUsageAccumulator.add` 对零三元组只走 calls 槽，
  // 不产生分账段（Σ段 ≡ 总量 不受影响）。
  return { model: typeof modelSource === 'string' ? modelSource : '', breakdown, calls: 1, ts: entryTimestampMs(entry) };
}

/**
 * 单文件「生成活跃时长」钟（唯一钳制口径，发射端增量采集与存量离线回算共用
 * 同一把尺 —— 契约 412）。
 *
 * 主口径 = 相邻**用量行**时间戳区间累加：区间 ≤ `SUBAGENT_GEN_GAP_THRESHOLD_MS`
 * 计入，超过判为等待/工具窗口剔除；时钟回退（d ≤ 0）跳过且锚点不前进（单调
 * latch，误差只向少计方向）。
 * 回退 = 可用用量时间戳不足 2 个时（拿不到条间边界），取**一切带时间戳行**的
 * 整段 span `max(0, last − first)` 作保守估计；连时间戳都没有 = `undefined`
 * （调用方不上报，回落现状）。
 */
export class SubagentGenClock {
  private genMs = 0;
  private lastUsageTs: number | undefined;
  private usageTsCount = 0;
  private spanFirst: number | undefined;
  private spanLast: number | undefined;

  /** 喂一行原始转写文本；返回该行的用量样本（非用量行 = undefined，其时间戳
   *  仍进 span 回退池）。残行/坏行整体忽略（与采集侧的跳过语义一致）。 */
  observeLine(line: string): SubagentUsageSample | undefined {
    const sample = usageSampleFromLine(line);
    const ts = sample ? sample.ts : entryTimestampMsFromLine(line);
    if (ts !== undefined) {
      if (this.spanFirst === undefined || ts < this.spanFirst) this.spanFirst = ts;
      if (this.spanLast === undefined || ts > this.spanLast) this.spanLast = ts;
    }
    if (sample?.ts !== undefined) {
      this.usageTsCount += 1;
      const prev = this.lastUsageTs;
      if (prev !== undefined) {
        const d = sample.ts - prev;
        if (d > 0) {
          if (d <= SUBAGENT_GEN_GAP_THRESHOLD_MS) this.genMs += d;
          this.lastUsageTs = sample.ts;
        }
        // d <= 0 = 时钟回退：跳过且不推进锚点（单调 latch）。
      } else {
        this.lastUsageTs = sample.ts;
      }
    }
    return sample;
  }

  /** 当前累计生成活跃时长（ms）；无任何可用时间戳 = undefined（不上报）。 */
  totalMs(): number | undefined {
    if (this.usageTsCount >= 2) return this.genMs;
    if (this.spanFirst !== undefined && this.spanLast !== undefined) return Math.max(0, this.spanLast - this.spanFirst);
    return undefined;
  }
}

/** 非用量行的时间戳解析（span 回退池用；解析失败/无字段 = undefined）。 */
function entryTimestampMsFromLine(line: string): number | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return entryTimestampMs(JSON.parse(trimmed) as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

/** 文件存在性与尺寸（读失败即视同不存在 —— 目录惰性落盘、文件正在写都属正常）。
 *  （resumeUsage 的会话文件尾部倒扫也复用它。） */
export function statSafe(path: string): { size: number; mtimeMs: number; birthtimeMs: number } | undefined {
  try {
    const s = statSync(path);
    return { size: s.size, mtimeMs: s.mtimeMs, birthtimeMs: s.birthtimeMs };
  } catch {
    return undefined;
  }
}

/** 从文件读 `[from, to)` 字节（单次上限 `MAX_READ_BYTES`），返回文本与消费者长度。
 *  （resumeUsage 的尾部窗口读取也复用它。） */
export function readRange(path: string, from: number, to: number): { text: string; consumed: number } | undefined {
  const length = Math.min(to - from, MAX_READ_BYTES);
  if (length <= 0) return { text: '', consumed: 0 };
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.allocUnsafe(length);
    const read = readSync(fd, buffer, 0, length, from);
    return { text: buffer.subarray(0, read).toString('utf8'), consumed: read };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 关不上不影响已读内容 */
      }
    }
  }
}
