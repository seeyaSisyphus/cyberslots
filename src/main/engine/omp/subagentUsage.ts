/**
 * subagentUsage — omp **异步 task 子代理**用量采集（唯一实现）。
 *
 * ## 为什么需要它（2026-09-23 实证，缺口在这条链上）
 *
 * omp 的子代理消耗**不会**随父会话的 `res.usage` 带上来 —— 异步 spawn
 * （`task.async.enabled` 缺省开）跑在独立的 agent 会话里，父会话的
 * `getUsageStatistics()` 只在**同步** spawn 时折叠 `toolResult.details.usage`
 * （引擎 `session-manager.ts` 的 `entryUsage`：`message.role === 'toolResult' &&
 * toolName === 'task'` → `taskUsageFrom(details)`；而 `details.usage` 只在
 * `mergeSyncPayloads` 里由 **blocking** 子集填，异步子集恒 `undefined`）。
 * → 父会话 JSONL 里**一个字节都没有**子代理的 token，ACP `prompt.usage`
 *   （`#buildTurnUsage` = 会话累计差分）自然也不含它。
 *
 * 实证（本机真实 store，父文件
 * `~/.omp/agent/sessions/--D--ai-agent-cyberslots--/2026-09-23T01-17-22-287Z_01a0cbd6-…jsonl`
 * + 其子代理 `ScheduledViewReview.jsonl`）：
 *   · 父文件全量 assistant 用量求和 = `input 2203410 / output 91032 /
 *     cacheRead 56945228 / total 59239670` —— 与界面「本对话累计用量 5924.0万」
 *     逐位相同，说明统计侧读的就是这一份、且里面**确实没有**子代理；
 *   · 子代理文件自身 = `input 82106 / output 641785 / cacheRead 3205888 /
 *     total 3929779`（68 次 assistant 调用，模型 `deepseek-v4.1-flash`）；
 *   · 该 3929779 及其分项**未出现在父文件的任何一行**（全文搜索零命中），
 *     父文件里 `details.usage` 也只出现在 0 条 task toolResult 上。
 *
 * 子代理的转写落在**父会话的 artifacts 目录**里（引擎 `artifactsDirectoryFor`：
 * 会话文件去掉 `.jsonl` 后缀 = 同名目录；子代理写 `<该目录>/<agentId>.jsonl`）——
 * 那是我们唯一能拿到真实 token 的地方，本模块即从那里按行增量采集。
 *
 * ## 口径（必须与 `../turnUsage` 完全同源）
 *
 * 子代理文件的 assistant 行带的正是 omp 原生三桶
 * （`input` **不含**缓存 / `cacheRead` / `cacheWrite` / `output` 且 **output 已含
 * reasoning**）—— 与 ACP 面 `res.usage` 同一语义，故一律经
 * `bucketsToBreakdown` 归一（实测对账：`input 12731 + output 246 + cacheRead 1536
 * = totalTokens 14513`，与该行自报的 `totalTokens` 逐位相等）。
 *
 * ## 「已折进父会话」的量绝不重复采集（防双计）
 *
 * 同步 spawn / `async.enabled=false` / 无 job manager 三种形态下，引擎**已经把**
 * 子代理用量折进父会话（见上）。判据不是「文件存在与否」（同步 spawn 也分配
 * agentId、也落文件），而是回执里的两个信号：
 *   · `details.async.state === 'running'` = 本次派发确有后台 spawn（只有这类帧才
 *     登记 `progress[].id`）；
 *   · `details.results[]` 非空 = 该次调用含**同步**子集，其 `usage` 已被引擎折过 ——
 *     而回执里同步/异步槽位**无法逐一分辨**（`AgentProgress` 不带 blocking 标记），
 *     故该调用**整批拉黑**（`foldedCalls`），以后续帧也再不登记。
 * 宁可少计不可多计（本仓一贯口径）：混合调用（同步 + 异步同批）里连异步那半也
 * 放弃，换来「绝不双计」。
 *
 * ## 增量与幂等
 *
 * 每文件记 `{offset, carry}`：只读新增字节，按最后一个 `\n` 切齐、残行留到下次
 * （JSONL 追加写，半个 JSON 行不能当数据）。**首次见到**某文件时按 adapter 实例
 * 起始时刻判定基线：文件出生早于本次启动 = 上一实例已报过（或引擎已折过）→ 从
 * 当前 EOF 起算；本次启动后出生 = 从 0 起算。进程重启后不重复吞旧内容。
 *
 * ## 生成活跃时长（契约 412：分子里的子代理 token，分母必须含其生成时长）
 *
 * omp 从不上报子代理时长，唯一真源是转写行自带的时间戳。每个文件挂一只
 * `SubagentGenClock`（相邻用量行区间累加 + 超阈值 gap 剔除 + span 保守回退，
 * 口径见该类注释），随增量采集**同行喂入**、`harvest()` 以 latch 差额与 token
 * 同批次返回 —— 时长与 token 同集合由构造保证。拿不到任何时间戳 = 不上报
 * （回落现状，只向少计容错）。存量（基线前旧区间）由 `subagentGenMsFromFiles`
 * 离线同口径回算补足。
 *
 * 刻意不做的事（保持本模块纯粹、可单测）：不认识 ACP 事件、不认识回合，
 * 只回答「到目前为止，这些子代理新增了多少、分别属于哪个模型、新生成活跃了多久」。
 */

import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ompSessionSlug } from '../codec/ompCodec';
import { ompSessionsRoot } from './ompHome';
import { bucketsToBreakdown, type UsageBreakdown } from '../turnUsage';

/** 单次采集单文件的读取上限：子代理转写可达数 MB（实证 4.1MB），但仍给路径
 *  级兜底防病态文件把主进程读爆；超出部分留待下次采集（offset 只推进已读部分）。 */
const MAX_READ_BYTES = 32 * 1024 * 1024;

/** 子代理自身再派子代理（孙代）时，其 artifacts 目录嵌套在父 artifacts 目录下
 *  （实证 `<root>/<id>/<name>.jsonl`、再下一层 `<root>/<id>/<name>/<n>.<Agent>.jsonl`）——
 *  递归收集深度封顶，防符号链接环与病态嵌套。 */
const WALK_MAX_DEPTH = 3;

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

/**
 * 会话 artifacts 目录（= 父会话文件去掉 `.jsonl` 后缀的同名目录）—— 子代理转写
 * 的落点。会话文件是惰性落盘的（写首条 assistant 消息时才建），故目录**可能还不
 * 存在**：此时返回 `undefined`（调用方下次再试，绝不缓存否定结果）。
 *
 * 目录名带引擎侧的时间戳前缀（`<stamp>_<sessionId>`），时间戳只有引擎知道 ——
 * 故按 `_<sessionId>` 后缀在 slug 目录里认，不自己拼时间戳。
 */
export function ompSubagentRoot(
  cwd: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!sessionId || !cwd) return undefined;
  const dir = join(ompSessionsRoot(env), ompSessionSlug(cwd, homedir(), tmpdir()));
  const suffix = `_${sessionId}`;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith(suffix)) return join(dir, entry.name);
  }
  return undefined;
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

/** 递归收集 `*.jsonl`（深度封顶；目录读失败即放弃该枝）。 */
function collectJsonl(dir: string, depth: number, out: string[]): void {
  if (depth > WALK_MAX_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) collectJsonl(child, depth + 1, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(child);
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

/** 一次采集的产出：token 增量样本 + 同批次生成活跃时长增量（ms）。
 *  两者出自同一批新读字节 —— 时长与 token 同批次、同入口入账由构造保证
 * （契约 412：哪批 token 进哪个回合，其时长就进哪个回合）。 */
export interface SubagentHarvest {
  samples: SubagentUsageSample[];
  /** 本次新增的子代理生成活跃时长（ms；各文件 delta 之和，latch 幂等）。 */
  durationMs: number;
}

/**
 * 异步子代理用量采集器（每个 adapter 实例一个）。
 *
 * 生命周期：`begin()` 记实例起始时刻（判定首见文件基线）→ 每次 task 工具帧
 * `observe()` → 结算/快照点 `harvest()` 取增量 → `clear()` 随适配器销毁。
 */
export class SubagentUsageTracker {
  /** 本实例盯上的子代理 agentId（异步 spawn 的转写文件）。 */
  private readonly harvestable = new Set<string>();
  /** **已被判定为「引擎折过」的调用**（toolCallId）：该次派发里出现过
   *  `results[]`（同步子集终态行）——同步/异步槽位在回执里**无法逐一分辨**
   *  （`AgentProgress` 不带 blocking 标记），误采同步子集就是双计（引擎已折进
   *  父会话）。故整批拉黑、**永不**再登记（终帧迟到的 running 帧也招不回来）：
   *  只向「少计」方向容错，与 `bgJobs` 一族同向。 */
  private readonly foldedCalls = new Set<string>();
  private readonly calls = new Map<string, Set<string>>();
  private readonly files = new Map<string, FileState>();
  private startedAt = 0;
  private root: string | undefined;

  constructor(private readonly resolveRoot: () => string | undefined) {}

  /** 记实例起始时刻（adapter `start()` 调用）：早于此刻出生的子代理文件，其既有
   *  内容按「已报过」跳过，只采本次实例盯上之后的增量 —— 进程重启/热重启不重吞。 */
  begin(at: number = Date.now()): void {
    this.startedAt = at;
  }

  /**
   * 观察一帧 task 工具回执（同一帧可反复到达，幂等）。
   *
   *  · 帧里带 `results[]`（同步子集终态行，其 `usage` 已被引擎折进父会话）→ 该
   *    **调用**整批拉黑（见 `foldedCalls`），已登记的 id 一并撤销；
   *  · 否则在 `asyncRunning` 为真（帧里 `details.async.state === 'running'`，即
   *    本次派发确有后台 spawn）时登记 `progress[].id`。
   *
   * 两个判据都由适配器给：`asyncRunning` 是回执语义（哪些帧算后台派发），
   * 本模块只维护 id 台账与文件 offset。 */
  observe(callKey: string, details: Record<string, unknown> | undefined, asyncRunning: boolean): void {
    if (!details || !callKey) return;
    const results = details.results;
    if (Array.isArray(results) && results.length > 0) {
      for (const id of this.calls.get(callKey) ?? []) this.harvestable.delete(id);
      this.calls.delete(callKey);
      this.foldedCalls.add(callKey);
      return;
    }
    if (!asyncRunning || this.foldedCalls.has(callKey)) return;
    const progress = details.progress;
    if (!Array.isArray(progress)) return;
    let bucket = this.calls.get(callKey);
    if (!bucket) {
      bucket = new Set<string>();
      this.calls.set(callKey, bucket);
    }
    for (const item of progress as Array<Record<string, unknown> | null>) {
      const id = item?.id;
      if (typeof id !== 'string' || !id) continue;
      bucket.add(id);
      this.harvestable.add(id);
    }
  }

  /** 采集增量（幂等推进 offset；无新增返回空批次）。 */
  harvest(): SubagentHarvest {
    if (this.harvestable.size === 0) return { samples: [], durationMs: 0 };
    if (!this.root) this.root = this.resolveRoot(); // 目录惰性落盘：命中前每次重试
    if (!this.root) return { samples: [], durationMs: 0 };
    const samples: SubagentUsageSample[] = [];
    let durationMs = 0;
    for (const path of this.collectFiles(this.root)) {
      const stat = statSafe(path);
      if (!stat) continue;
      let state = this.files.get(path);
      if (!state) {
        // 首见基线：本次实例启动后出生的文件从 0 采（全新内容）；更早出生的从
        // 当前 EOF 采（既有内容归上一实例/引擎，重复采集即双计）。birthtime 不可用
        // （个别文件系统返回 0）时退回 mtime 判定 —— 两向都只可能少计。
        // 时长同挂这条基线：基线前的旧区间本实例整段不读，自然不会重吞（其存量
        // 由读侧回算通道补，见 SessionManager 的 backfillGenMs）。
        const bornBeforeStart = stat.birthtimeMs > 0 ? stat.birthtimeMs < this.startedAt : stat.mtimeMs < this.startedAt;
        state = { offset: bornBeforeStart ? stat.size : 0, carry: '', clock: new SubagentGenClock(), reportedGenMs: 0 };
        this.files.set(path, state);
      }
      if (stat.size <= state.offset) continue;
      const chunk = readRange(path, state.offset, stat.size);
      if (!chunk || chunk.consumed <= 0) continue;
      state.offset += chunk.consumed;
      const text = state.carry + chunk.text;
      // 末段无换行 = 引擎正在写这一行：留到下次（offset 已过，续读的下一块从该行
      // 中段接着来，carry 拼回去才是完整 JSON）。有换行则整块都是完整行。
      const lines = text.split('\n');
      state.carry = text.endsWith('\n') ? '' : (lines.pop() ?? '');
      for (const line of lines) {
        const sample = state.clock.observeLine(line);
        if (sample) samples.push(sample);
      }
      // 时长增量与 token 同批次出账：latch 差额法，进程重启后旧内容被基线跳过、
      // 不倒退不重吞；主口径(span→相邻区间)切换导致总额回落时 delta 夹 0（少计方向）。
      const total = state.clock.totalMs();
      if (total !== undefined) {
        const delta = Math.max(0, total - state.reportedGenMs);
        if (delta > 0) {
          state.reportedGenMs = total;
          durationMs += delta;
        }
      }
    }
    return { samples, durationMs };
  }

  /** 清空台账（适配器销毁）。 */
  clear(): void {
    this.harvestable.clear();
    this.foldedCalls.clear();
    this.calls.clear();
    this.files.clear();
    this.root = undefined;
  }

  /** 已登记子代理的转写文件（`<root>/<id>.jsonl` + 孙代递归目录）。 */
  private collectFiles(root: string): string[] {
    const out: string[] = [];
    for (const id of this.harvestable) {
      const file = join(root, `${id}.jsonl`);
      if (statSafe(file)) out.push(file);
      collectJsonl(join(root, id), 0, out);
    }
    return out;
  }
}

/**
 * 存量回算（只读、离线）：对会话 artifacts 目录下**现存的全部**子代理转写文件，
 * 用与发射端完全同一把尺（`SubagentGenClock`）求生成活跃时长总和。
 *
 * 与在线采集的分工：在线侧按实例基线只采增量（进程重启不重吞），本函数全量重读 ——
 * 调用方（SessionManager 的 backfillGenMs）负责从中减去已被消息/台账覆盖的部分，
 * 双通道因此不双计。文件已清理 / 无时间戳 / 正在写的残行一律只向 0 收敛（不造假）。
 */
export function subagentGenMsFromFiles(root: string): number {
  const files: string[] = [];
  collectJsonl(root, 0, files);
  let total = 0;
  for (const path of files) {
    const stat = statSafe(path);
    if (!stat || stat.size <= 0) continue;
    const chunk = readRange(path, 0, stat.size);
    if (!chunk || chunk.consumed <= 0) continue;
    const lines = chunk.text.split('\n');
    // 与发射端同口径：末段无换行 = 引擎正在写，残行整段丢弃。
    if (!chunk.text.endsWith('\n')) lines.pop();
    const clock = new SubagentGenClock();
    for (const line of lines) clock.observeLine(line);
    total += clock.totalMs() ?? 0;
  }
  return total;
}

/** 存量回算的缓存指纹：目录下全部 `*.jsonl` 的 `路径:size:mtimeMs` 汇总串 ——
 *  文件增长 / 新增 / 清理 / 改写都会改变它（内容与落盘时刻任一变化即失效重算）。
 *  目录不存在或无可读文件返回 `undefined`（调用方对否定结果**不缓存**，下次重试）。 */
export function subagentFilesFingerprint(root: string): string | undefined {
  const files: string[] = [];
  collectJsonl(root, 0, files);
  if (files.length === 0) return undefined;
  const parts: string[] = [];
  for (const path of files.sort()) {
    const stat = statSafe(path);
    if (stat) parts.push(`${path}:${stat.size}:${stat.mtimeMs}`);
  }
  return parts.length > 0 ? parts.join('|') : undefined;
}
