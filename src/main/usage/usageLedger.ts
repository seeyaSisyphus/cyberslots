/**
 * UsageLedger — 已删除 / 已回退会话的用量台账。
 *
 * 删除：SessionManager.delete 在删消息文件前把其中抽取的 turn_end 用量行
 * 沉淀到独立台账（默认 userData/usage-ledger.json）。回退：undoToMessage
 * 在截断消息前把被移除回合的用量行以 merge 模式沉淀到
 * userData/usage-rollback-ledger.json。usageStats 聚合时叠加两份台账 ——
 * 删除 / 回退都不再抹掉已发生的提问 / 请求 / token / 费用；归档会话仍留在
 * sessions 内、消息文件仍在，走原有聚合路径。
 *
 * 追加语义：append 串行化（读-改-写整文件，防并发删除/回退丢失更新），同名
 * sessionId 覆盖式去重（幂等）；merge 模式按行标识（turnId/questionId/内容指纹）
 * 合并，同一 session 多次回退不互相覆盖。rows 为空时 no-op。entries() 带 mtime
 * 缓存，台账写入后自动失效。文件损坏时按空表对待并告警（不阻塞删除/回退）。
 *
 * 本类共三个实例：usage-ledger / usage-rollback-ledger 之外还有
 * usage-checkpoint-ledger（在途回合兜底台账，error/background 收尾终账、
 * 退出冲账、周期检查点；见 SessionManager.trackUsageCheckpoint）。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';

import type { EngineId, UsageModelSegment } from '@shared/types';
import { LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import { log } from '../log/logger';
import { writeFileAtomic } from '../util/atomicFile';

/** 台账 engine 维度：真引擎 + 主进程直连 API 调用源（标题生成）。
 *  `'vision'` / `'qoder'` 是**历史只读**字面量：对应子系统/引擎已下线，不再产生新行，但
 *  既有台账里的历史行仍需可解析、且不得被当成未知引擎漏出/误入引擎桶。 */
export type LedgerEngineId = EngineId | 'vision' | 'titlegen' | 'qoder';


/** 从消息文件抽取的单回合用量行（turn_end 折叠）。 */
export type CheckpointSource = 'message' | 'adapter' | 'inflight';

export interface UsageRow {
  ts: number;
  /** 回合号。用于跨来源（消息文件 / 回退台账）按会话去重。旧台账可能缺省。 */
  turnId?: number;
  /** 回合内真实 API 调用次数；无逐调用信号（omp/老数据）按 1 回合兜底。 */
  calls: number;
  input: number;
  output: number;
  cached: number;
  /** 请求上下文长度（tokens；用于按上下文分档计费）。缺省 = 引擎未上报。 */
  contextUsed?: number;
  /** 模型名（turn_end 快照 modelId，回退会话 meta.modelId；空 = 引擎默认）。
   *  **计费键**：读时经 `normalizeModelName` 归一（去 provider 前缀/剥变体后缀/
   *  解析 claude 别名）后查费率表 —— 展示请用 `display`，勿用本字段。 */
  model: string;
  /** 忠实显示名（引擎上报的原样模型名：`wb:global:deepseek-v4.1-flash` 这类
   *  带供应商分段的形态，与模型选择器所见一致）。**仅用于展示**：
   *  按模型聚合行以它为桶键（用户裁决「用了哪个模型就显示哪个名字」），费率
   *  一律按 `model` 查。缺省 = 旧数据/台账未记，展示时回落 `model`。
   *  **落账时原样冻结**（可含 `[1M]`/`[262k]` 变体后缀，那是引擎上报形态）——
   *  展示侧读时经 `stripModelVariantSuffix` 剥掉（旧台账一并归一，幂等）。
   *  刻意不参与 `usageRowKey` 与内容指纹 —— 二者是身份/去重键，加展示字段会让
   *  同一行的历史副本认不出来（双计）。 */
  display?: string;
  /** 回合真实发生的引擎快照（turn_end 快照 engine，回退会话 meta.engine）。
   *  支持会话切引擎/分叉后跨引擎用量精准归属；旧数据缺省由条目级 engine 兜底。 */
  engine?: LedgerEngineId;
  /** 该回合对应提问的发起时刻（ms）。无对应提问的引擎自发回合缺省。 */
  questionTs?: number;
  /** 该回合对应提问的消息 id（回退台账幂等合并用）。 */
  questionId?: string;
  /** 是否计 1 次提问：1 = 有用户提问；0 = 引擎自发/自动续跑且无用户提问；
   *  缺省 = 旧台账无此字段，usageStats 读取时按 1 兜底以保持历史口径。 */
  questions?: number;
  /** 该行的 token 值已过**累计口径修复**（claude 的 `turn_end.usage.byModel`
   *  曾按进程累计快照落盘，见 `main/engine/claude/cumulativeUsageRepair`）。
   *  读侧据此跳过二次差分：修复后的值是逐回合增量，与其它增量行无法从数值上
   *  区分，重放会把它当累计再差一次。缺省 = 旧数据（累计口径，需差分）。 */
  usageRepaired?: true;
  /** 按模型分账（多模型回合才有：子代理 / 次级模型同回合并发调用）。 */
  byModel?: UsageModelSegment[];
  /** 检查点来源权威度（message > adapter > inflight）：只参与合并择优，严禁进 usageRowKey/内容指纹。 */
  checkpointSource?: CheckpointSource;
  /** 该行全部模型流生成时长（ms；主线 + 派生流）：缺省 / ≤ 0 视为未计时。
   *  **严禁进入 `usageRowKey` 与内容指纹**（契约 215/298：身份/去重键加字段会让
   *  同一行的历史副本认不出来而双计）。 */
  genMs?: number;
  /** 本行下行 token 中未计时的部分（ms 无真值时显式扣除出速率分子，防除零/除爆）。
   *  **严禁进入 `usageRowKey` 与内容指纹**。 */
  untimedOutput?: number;
  /** 本行对应的墙钟耗时（ms；与 `turn_end.durationMs` 同口径，供跨回退/恢复面板核对）。
   *  **严禁进入 `usageRowKey` 与内容指纹**。 */
  wallMs?: number;
  /** 该行内**子会话**发生的工具调用次数（dsh 子代理/workflow 成员补读；父侧无对应
   *  帧）。只作统计列（会话累计面板「工具调用」格的台账段），不参与 token/费用算术。
   *  **严禁进入 `usageRowKey` 与内容指纹**（同 `genMs`：身份键加字段会让同一行的
   *  历史副本认不出来而双计）。缺省 = 旧行/引擎未提供 = 0。 */
  toolCalls?: number;
}

/** 台账条目：一个已删除/已回退会话的用量行（附引擎供筛选）。 */
export interface UsageLedgerEntry {
  sessionId: string;
  engine: LedgerEngineId;
  rows: UsageRow[];
}

/** 单行标识：新行优先用 turnId；无 turnId 时退 questionId / 内容指纹。 */
function usageRowKey(r: UsageRow): string {
  if (r.turnId !== undefined) return `turn:${r.turnId}`;
  if (r.questionId) return `question:${r.questionId}`;
  return `legacy:${r.ts}|${r.model}|${r.calls}|${r.input}|${r.output}|${r.cached}|${r.contextUsed ?? ''}`;
}

/** 副本对账用的**内容身份**（跨来源去重：消息行 vs 已删/回退/检查点台账副本）。
 *
 *  指纹含 `ts`（毫秒级落盘时刻）—— 两次独立回合撞同一毫秒的概率可忽略，
 *  故指纹相同即同一次调用。`turnId` 参与是为了让「同 ts 不同回合」不误并。
 *
 *  **为什么是「变体集」而不是单键**：`input` 在历史上存在两种表示 ——
 *  「不含缓存」（旧 omp 出口原样透传引擎值）与「含缓存」（规范形，两者相差
 *  恰好 `cached`，见 `main/engine/usageInputNormalization`）。副本对账是
 *  **内容身份**判定，不能因表示差异而失配：被修复过的活行必须仍能认出
 *  未修复表示的历史副本，否则同一批 API 调用会被计两次（实测 6 行 / 50 万 token）。
 *  故两种表示都登记/查找；`cached === 0` 时退化为单键（历史行为零变化）。 */
export function usageRowFpVariants(r: {
  ts: number;
  turnId?: number;
  input: number;
  output: number;
  cached: number;
}): string[] {
  const head = `${r.ts}|${r.turnId ?? ''}|`;
  const tail = `|${r.output}|${r.cached}`;
  const raw = `${head}${r.input}${tail}`;
  if (!(r.cached > 0)) return [raw];
  const normalized = `${head}${r.input + r.cached}${tail}`;
  return normalized === raw ? [raw] : [raw, normalized];
}

const CHECKPOINT_SOURCE_RANK: Record<CheckpointSource, number> = {
  inflight: 1,
  adapter: 2,
  message: 3,
};

function rowTotalTokens(r: UsageRow): number {
  return r.input + r.output + r.cached;
}

function pickMergedRow(prev: UsageRow | undefined, next: UsageRow): UsageRow {
  if (!prev) return next;
  const prevRank = prev.checkpointSource ? CHECKPOINT_SOURCE_RANK[prev.checkpointSource] : 0;
  const nextRank = next.checkpointSource ? CHECKPOINT_SOURCE_RANK[next.checkpointSource] : 0;
  if (nextRank !== prevRank) return nextRank > prevRank ? next : prev;
  const prevTok = rowTotalTokens(prev);
  const nextTok = rowTotalTokens(next);
  if (nextTok !== prevTok) return nextTok > prevTok ? next : prev;
  const prevGen = prev.genMs ?? 0;
  const nextGen = next.genMs ?? 0;
  const mergedGen = Math.max(prevGen, nextGen);
  const mergedWall = Math.max(prev.wallMs ?? 0, next.wallMs ?? 0);
  let mergedUntimed: number | undefined;
  if (nextGen > prevGen) {
    mergedUntimed = next.untimedOutput;
  } else if (prevGen > nextGen) {
    mergedUntimed = prev.untimedOutput;
  } else if (prev.untimedOutput !== undefined || next.untimedOutput !== undefined) {
    const minUntimed = Math.min(prev.untimedOutput ?? 0, next.untimedOutput ?? 0);
    mergedUntimed = minUntimed > 0 ? minUntimed : undefined;
  }
  const out: UsageRow = { ...next };
  if (mergedGen > 0) out.genMs = mergedGen;
  else delete out.genMs;
  if (mergedWall > 0) out.wallMs = mergedWall;
  else delete out.wallMs;
  if (mergedUntimed !== undefined && mergedUntimed > 0) out.untimedOutput = mergedUntimed;
  else delete out.untimedOutput;
  return out;
}

/** merge 模式合并：同标识行按来源权威度与 token 单调性择优，按时间排序。 */
function mergeUsageRows(existing: UsageRow[], incoming: UsageRow[]): UsageRow[] {
  const byKey = new Map<string, UsageRow>();
  for (const r of existing) byKey.set(usageRowKey(r), r);
  for (const r of incoming) {
    const k = usageRowKey(r);
    byKey.set(k, pickMergedRow(byKey.get(k), r));
  }
  return [...byKey.values()].sort((a, b) => a.ts - b.ts);
}

export class UsageLedger {
  /** 台账异步写串行链：读-改-写整文件，防并发删除/回退丢失更新。 */
  private writeChain: Promise<void> = Promise.resolve();
  private cache: { mtimeMs: number; entries: UsageLedgerEntry[] } | null = null;
  /** 会话 ID 增量索引（实例内维护，严禁提升为模块顶层缓存）：恒与 cache.entries 同步。 */
  private readonly bySessionId = new Map<string, UsageLedgerEntry>();

  constructor(private readonly file: string) {}

  /** 追加（默认覆盖同名会话）用量行；merge=true 时与同名条目合并去重。
   *  rows 为空时 no-op。 */
  append(
    sessionId: string,
    engine: LedgerEngineId,
    rows: UsageRow[],
    opts: { merge?: boolean } = {},
  ): Promise<void> {
    if (rows.length === 0) return Promise.resolve();
    const file = this.file;
    const run = async (): Promise<void> => {
      try {
        const entries = this.readEntries(file);
        const index = this.buildSessionIndex(entries);
        // 幂等：同名会话去重（异常重试/重复删除不双计）；merge 模式先经索引 O(1) 取旧行合并。
        const existing = opts.merge ? index.get(sessionId) : undefined;
        const nextEntries = index.has(sessionId) ? entries.filter((e) => e.sessionId !== sessionId) : entries;
        const existingRows = existing && Array.isArray(existing.rows) ? existing.rows : [];
        const mergedRows = opts.merge ? mergeUsageRows(existingRows, rows) : rows;
        const nextEntry: UsageLedgerEntry = { sessionId, engine, rows: mergedRows };
        nextEntries.push(nextEntry);
        index.set(sessionId, nextEntry);
        await writeFileAtomic(file, JSON.stringify(nextEntries));
        await this.syncCacheAfterWrite(file, nextEntries, index);
        log.info('session', 'usage ledger appended', {
          file,
          sessionId,
          rows: mergedRows.length,
          entries: nextEntries.length,
          merge: opts.merge === true,
        });
      } catch (err) {
        log.error('session', 'usage ledger append failed', { file, sessionId, rows: rows.length }, err);
      }
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  /** 全部台账条目（mtime 命中复用缓存；文件缺失/损坏按空表对待）。 */
  entries(): UsageLedgerEntry[] {
    return this.ensureLoaded();
  }

  /** 按 sessionId O(1) 查询台账条目（经实例内增量索引，避免全表线性扫描）。 */
  getBySessionId(sessionId: string): UsageLedgerEntry | undefined {
    this.ensureLoaded();
    return this.bySessionId.get(sessionId);
  }

  /** 测试专用：清空内存缓存与会话索引，强制下次读取重新加载磁盘文件。 */
  resetForTest(): void {
    this.clearCache();
  }

  /** 等待在途写入完成（app 退出前 flush，防丢尾部沉淀）。 */
  flush(): Promise<void> {
    return this.writeChain;
  }

  /** 移除指定回合的台账行。两个既有调用方不使用本方法；第三实例
   *  usage-checkpoint-ledger（在途兜底台账，见 SessionManager.trackUsageCheckpoint）
   *  用它清理「正常收尾后已被消息文件正式 turn_end 行覆盖」的作废检查点。
   *  进同一 writeChain 串行；条目不存在 / 无命中行时不写盘（no-op，防无谓
   *  mtime 抖动）；过滤后 rows 为空则删除整个条目；无 turnId 的 legacy 行
   *  不受影响。失败仅 log.error 不抛（同 append）。 */
  removeTurns(sessionId: string, turnIds: number[]): Promise<void> {
    if (turnIds.length === 0) return Promise.resolve();
    const file = this.file;
    const run = async (): Promise<void> => {
      try {
        const entries = this.readEntries(file);
        const index = this.buildSessionIndex(entries);
        const entry = index.get(sessionId);
        if (!entry || !Array.isArray(entry.rows)) return;
        const rows = entry.rows.filter((r) => !(r.turnId !== undefined && turnIds.includes(r.turnId)));
        if (rows.length === entry.rows.length) return;
        let next: UsageLedgerEntry[];
        if (rows.length > 0) {
          let updated: UsageLedgerEntry | undefined;
          next = entries.map((e) => {
            if (e.sessionId !== sessionId) return e;
            const copy: UsageLedgerEntry = { ...e, rows };
            if (!updated) updated = copy;
            return copy;
          });
          if (updated) index.set(sessionId, updated);
        } else {
          next = entries.filter((e) => e.sessionId !== sessionId);
          index.delete(sessionId);
        }
        await writeFileAtomic(file, JSON.stringify(next));
        await this.syncCacheAfterWrite(file, next, index);
        log.info('session', 'usage ledger turns removed', {
          file,
          sessionId,
          removed: entry.rows.length - rows.length,
          entries: next.length,
        });
      } catch (err) {
        log.error('session', 'usage ledger removeTurns failed', { file, sessionId }, err);
      }
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  private ensureLoaded(): UsageLedgerEntry[] {
    const file = this.file;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      this.clearCache();
      return [];
    }
    if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.entries;
    const entries = this.readEntries(file);
    this.setCache(mtimeMs, entries, this.buildSessionIndex(entries));
    return entries;
  }

  private buildSessionIndex(entries: readonly UsageLedgerEntry[]): Map<string, UsageLedgerEntry> {
    const index = new Map<string, UsageLedgerEntry>();
    for (const entry of entries) {
      if (!index.has(entry.sessionId)) index.set(entry.sessionId, entry);
    }
    return index;
  }

  private setCache(
    mtimeMs: number,
    entries: UsageLedgerEntry[],
    index: ReadonlyMap<string, UsageLedgerEntry>,
  ): void {
    this.cache = { mtimeMs, entries };
    this.bySessionId.clear();
    for (const [sid, entry] of index) this.bySessionId.set(sid, entry);
  }

  private clearCache(): void {
    this.cache = null;
    this.bySessionId.clear();
  }

  private async syncCacheAfterWrite(
    file: string,
    entries: UsageLedgerEntry[],
    index: ReadonlyMap<string, UsageLedgerEntry>,
  ): Promise<void> {
    try {
      const st = await stat(file);
      this.setCache(st.mtimeMs, entries, index);
    } catch {
      this.clearCache();
    }
  }

  private readEntries(file: string): UsageLedgerEntry[] {
    try {
      if (!existsSync(file)) return [];
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      // 退役引擎 id 归一（`omp-rpc` → `omp`，2026-10-21 正名）：不归一则那批历史行
      // 在 `usageStats({engine:'omp'})` 里按未知引擎被漏掉。只读侧就地收敛，下次
      // append 整表回写时自然落盘。
      for (const entry of raw as UsageLedgerEntry[]) {
        if ((entry.engine as string) === LEGACY_ENGINE_ID_OMP_RPC) entry.engine = 'omp';
      }
      return raw as UsageLedgerEntry[];
    } catch (err) {
      log.warn('session', 'usage ledger read failed, treated as empty', { file }, err);
      return [];
    }
  }
}
