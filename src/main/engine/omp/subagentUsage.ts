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
 * 刻意不做的事（保持本模块纯粹、可单测）：不认识 ACP 事件、不认识回合，
 * 只回答「到目前为止，这些子代理新增了多少、分别属于哪个模型」。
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
}

interface FileState {
  offset: number;
  carry: string;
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
  return { model: typeof modelSource === 'string' ? modelSource : '', breakdown, calls: 1 };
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

  /** 采集增量（幂等推进 offset；无新增返回空数组）。 */
  harvest(): SubagentUsageSample[] {
    if (this.harvestable.size === 0) return [];
    if (!this.root) this.root = this.resolveRoot(); // 目录惰性落盘：命中前每次重试
    if (!this.root) return [];
    const samples: SubagentUsageSample[] = [];
    for (const path of this.collectFiles(this.root)) {
      const stat = statSafe(path);
      if (!stat) continue;
      let state = this.files.get(path);
      if (!state) {
        // 首见基线：本次实例启动后出生的文件从 0 采（全新内容）；更早出生的从
        // 当前 EOF 采（既有内容归上一实例/引擎，重复采集即双计）。birthtime 不可用
        // （个别文件系统返回 0）时退回 mtime 判定 —— 两向都只可能少计。
        const bornBeforeStart = stat.birthtimeMs > 0 ? stat.birthtimeMs < this.startedAt : stat.mtimeMs < this.startedAt;
        state = { offset: bornBeforeStart ? stat.size : 0, carry: '' };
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
        const sample = usageSampleFromLine(line);
        if (sample) samples.push(sample);
      }
    }
    return samples;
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
