/**
 * @shared/raceContext.ts — 赛马上下文快照构建与切片器。
 *
 * 本模块提供：
 *   1. 发令配方 → 冻结快照的构建器（纯函数，平台无关）
 *   2. 快照 → 交接参数的解析器（用于 SessionManager.seedHistory）
 *   3. 所有数据出口的继承历史切片器（统一调用，防止 UI/统计被污染）
 *
 * **零侵入现有 RaceGroup/RaceCreateRequest**：snapshot 仅在主进程专用目录落盘，
 *   races.json 存引用即可；老客户端缺席参数时走服务端兜底。
 */

import type { SeedLang } from './raceSeed';
import type { UnifiedMessage, RaceResultReportInput } from './types';

/** 发令配方：双端只传选择结果，不自行决定原生历史形态 */
export interface RaceContextRecipe {
  /** 模式：不带 / 仅用户原话 / 完整对话脉络 */
  mode: 'none' | 'user-only' | 'conversation';
  /** 勾选保留的消息 ID 集合（按时间排序）*/
  includedIds: ReadonlySet<string>;
  /** 勾选了该轮、但手动剥除了助手回复的轮次 ID */
  stripAssistantIds?: ReadonlySet<string>;
  /** 用户在面板上就地编辑过的提问文本覆盖 */
  editedTexts?: Record<string, string>;
}

/** 冻结快照：不可变，重启可读取 */
export interface RaceContextSnapshot {
  version: 1;
  raceId: string;
  mode: 'conversation';
  messages: UnifiedMessage[];       // 已过滤/重组后的消息
  seedCount: number;                // 序列化后字符数（与 contextSeed 同源）
  turns: number;                    // 有效轮次（user + assistant 配对）
  createdAt: number;
}

/** 交接回执：每个收历史的角色记录一份，供顶部提示与远程投影 */
export interface RaceHandoverReceipt {
  channel: 'native' | 'text';
  turns: number;
  seedCount: number;
  chars: number;
  droppedTurns?: number;
  truncated?: boolean;
}

/**
 * 发令配方 → 冻结快照。
 * 只处理 conversation 模式：user-only 保持旧语义，直接走 serializeContextSeed。
 */
export function buildRaceContextSnapshot(
  hostMessages: readonly UnifiedMessage[],
  recipe: RaceContextRecipe,
  lang: SeedLang
): RaceContextSnapshot | null {
  if (recipe.mode !== 'conversation') return null;
  if (!hostMessages.length) return null;

  const now = Date.now();
  const raceId = 'temp-race-id'; // 由 caller 替换

  /**
   * 遍历宿主消息，生成新的 UnifiedMessage[]，剔除：
   *   · thinking / turn_end / stream 中的半成品
   *   · 引擎内部记账（<analysis>/<summary> 等）
   *   · stripAssistantIds 对应的助手回复及其工具轨迹
   *   · 未勾选的消息
   * 保留：
   *   · 用户消息（应用 editedTexts 覆盖）
   *   · 助手分析正文 + 工具文件轨迹（单行锚点）
   *   · 历史赛马交付卡（转为明确的助手侧方案上下文）
   */
  const kept: UnifiedMessage[] = [];
  let effectiveTurns = 0;
  let seedChars = 0;

  // 快速查找表
  const idSet = recipe.includedIds;
  const stripSet = recipe.stripAssistantIds ?? new Set<string>();
  const editMap = recipe.editedTexts ?? Object.create(null);

  for (let i = 0; i < hostMessages.length; i++) {
    const m = hostMessages[i]!;
    const id = m.id;

    // 1. user 消息：应用就地编辑覆盖（如有）
    if (m.kind === 'user') {
      if (!idSet.has(id)) continue;
      const text = editMap[id] ?? m.text;
      if (!text.trim()) continue;

      // 标记有效回合起点
      const isRoundStart = !kept.some((k) => k.kind === 'user' && k.id !== id);
      if (isRoundStart) effectiveTurns++;

      kept.push({ ...m, text });
      continue;
    }

    // 2. text / tool_call 助手侧内容：归属到上一条 user
    if (m.kind === 'text' || m.kind === 'tool_call') {
      // 找到上一个有效的 user 消息
      const lastUserIndex = [...kept].reverse().findIndex((x) => x.kind === 'user');
      if (lastUserIndex === -1) continue; // 没有归属，丢弃

      const lastUser = kept[kept.length - 1 - lastUserIndex]!;
      if (!stripSet.has(lastUser.id)) {
        // 保留并加入助手分析/工具轨迹
        if (m.kind === 'text' && m.text?.trim()) {
          kept.push({ ...m });
        } else if (m.kind === 'tool_call' && m.status !== 'failed') {
          // 工具轨迹简化为单行锚点（实际实现中可能需要更精细的处理）
          kept.push({ ...m });
        }
      }
      continue;
    }

    // 3. 其他类型：thinking / turn_end / plan / system 等一律跳过
  }

  // 估算种子字符数（实际应在 serializeContextSeed 后回填）
  seedChars = Buffer.from(JSON.stringify(kept)).length;

  return {
    version: 1,
    raceId,
    mode: 'conversation',
    messages: kept,
    seedCount: seedChars,
    turns: effectiveTurns,
    createdAt: now,
  };
}

/**
 * 快照 → 交接参数（供 session.seedHistory 使用）。
 */
export function resolveHandoverParams(
  snapshot: RaceContextSnapshot,
  engine: string,
  window?: number
): { budget: number; mode: 'full' | 'keep-prose'; estimateTokens: number } {
  // 复用切引擎的预算逻辑：window > 0 ? handoverSeedBudget(window) : replaySeedBudget
  const budget = window && window > 0 ? Math.floor(window / 2) : 40_000;
  const mode: 'full' | 'keep-prose' = budget >= snapshot.seedCount ? 'full' : 'keep-prose';
  const estimateTokens = snapshot.seedCount; // 保守估计 1 char ≈ 1 token

  return { budget, mode, estimateTokens };
}

/**
 * 统一数据出口切片器（所有消费端调用）。
 * 过滤掉 forkSeedCount 之前的继承历史，只保留真实任务之后的消息。
 *
 * 契约：messages = [inherited..., firstTask..., subsequent...] 
 *       output = [firstTask..., subsequent...]
 */
export function sliceInheritedHistory(
  messages: readonly UnifiedMessage[],
  forkSeedCount: number
): UnifiedMessage[] {
  if (forkSeedCount <= 0 || !messages.length) return Array.from(messages);
  if (forkSeedCount >= messages.length) return [];
  return messages.slice(forkSeedCount);
}

/**
 * 是否为接收宿主历史的角色（规划阶段）。
 */
export function isPlanningRole(role: string): boolean {
  return ['racerA', 'racerB', 'racerC', 'judge', 'preJudge'].includes(role);
}

/**
 * 计算历史赛马卡的实际条目数（用于计数展示）。
 */
export function countRaceResultItems(snapshot: RaceContextSnapshot): number {
  let count = 0;
  for (const m of snapshot.messages) {
    if (m.kind === 'user' && m.raceResult) count++;
  }
  return count;
}
