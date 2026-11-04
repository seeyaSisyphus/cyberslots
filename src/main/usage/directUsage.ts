/**
 * directUsage — 主进程直连 OpenAI 兼容 API 调用的用量记账。
 *
 * 覆盖不经引擎会话管线的调用：AI 标题生成（titleGen）。每笔成功请求沉淀
 * 一行 UsageRow 进独立台账（userData/usage-direct-ledger.json），
 * SessionManager.usageStats 叠加进时间桶/总量/按模型聚合 —— 按引擎聚合与
 * 引擎筛选不含它们（直连调用不属于任何引擎，engine 维度存伪源标识）。
 *
 * 历史台账里可能仍有视觉转写时期写入的 `engine:'vision'` 行：读侧照常返回
 * （总量不丢），但本类型不再允许产生新视觉行（视觉子系统已移除）。
 *
 * 单一写入者：台账文件只归本类持有的这一个 UsageLedger 实例（多个实例各有
 * 独立写链 + mtime 缓存会互相覆盖）。record 只记成功请求；失败/重试中的
 * attempt 无 usage 数据可取，不计。端点未回 usage 帧时 token 记 0、次数照记。
 */

import type { LedgerEngineId, UsageLedgerEntry, UsageRow } from './usageLedger';
import { UsageLedger } from './usageLedger';

export type DirectUsageSource = 'titlegen';

/** OpenAI 兼容 chat/completions 响应的 usage 字段（流式 usage 帧/非流式响应同形）。 */
export interface CompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export class DirectUsageRecorder {
  private readonly ledger: UsageLedger;
  /** 每源单调递增 turnId（行标识，merge 幂等去重靠它不撞号）。 */
  private readonly nextTurn = new Map<DirectUsageSource, number>();

  constructor(file: string) {
    this.ledger = new UsageLedger(file);
  }

  /** 记一次成功的直连 API 调用。token 缺省按 0 记，次数恒为 1。 */
  async record(
    source: DirectUsageSource,
    model: string,
    usage?: CompletionUsage,
  ): Promise<void> {
    const sid = `__${source}__`;
    if (!this.nextTurn.has(source)) {
      // 冷启动计数器从持久化行恢复：进程重启后从 1 重计会与旧行撞号，
      // merge 按 turnId 幂等去重会把新行当旧行丢弃。
      let max = 0;
      for (const e of this.ledger.entries()) {
        if (e.sessionId !== sid) continue;
        for (const r of e.rows) if ((r.turnId ?? 0) > max) max = r.turnId ?? 0;
      }
      this.nextTurn.set(source, max);
    }
    const turnId = (this.nextTurn.get(source) ?? 0) + 1;
    this.nextTurn.set(source, turnId);
    const row: UsageRow = {
      ts: Date.now(),
      turnId,
      calls: 1,
      input: usage?.prompt_tokens ?? 0,
      output: usage?.completion_tokens ?? 0,
      cached: usage?.prompt_tokens_details?.cached_tokens ?? 0,
      model,
      questions: 0, // 必须显式 0：usageStats.accum 对缺省按 1 次提问兜底
    };
    await this.ledger.append(sid, source as LedgerEngineId, [row], { merge: true });
  }

  /** 全部直连台账条目（usageStats 聚合读取；mtime 命中复用缓存）。 */
  entries(): UsageLedgerEntry[] {
    return this.ledger.entries();
  }
}
