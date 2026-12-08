/**
 * turnSlice — 对话消息流的纯函数「最近 N 轮」切片器（跨端共用，零平台依赖）。
 *
 * 用于看板卡片等轻量只读视图只加载最近几轮消息，避免长对话在卡片水合时把上千条
 * 历史全量送进折叠与渲染管道。
 *
 * 硬约束：
 *  - 只在 `turn_end` 闭合边界切段（紧随 `m.kind === 'turn_end'` 之后收尾；末段若有
 *    非空尾部消息则为当前进行中的回合）。
 *  - **严禁**按 `m.kind === 'user'` 切分：steer 回显与 goal 途中改写会在同一回合内
 *    以当前 `turnId` 发出 `user` 消息，按 `user` 切会拆散回合内活动组与 `Worked for`。
 *  - 安全兜底：任何未作答的 `permission` 或 `ask_user`（`answeredOptionId === undefined`）
 *    绝不省略；若落在初始切点之前，把切点回拉到包含最早未答请求的回合起点。
 */

import type { UnifiedMessage } from './types';

export interface TurnSliceResult {
  messages: UnifiedMessage[];
  omittedCount: number;
  omittedTurns: number;
}

interface TurnSegment {
  start: number;
  end: number;
}

function isUnansweredInteraction(m: UnifiedMessage): boolean {
  return (m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined;
}

/**
 * 截取最近 `maxTurns` 个回合段（只按 `turn_end` 划分；`maxTurns <= 0` 返回全量）。
 * 未发生裁剪时原样返回输入数组引用，避免触发调用方多余的下游重算。
 */
export function sliceRecentTurns(
  messages: readonly UnifiedMessage[],
  maxTurns = 2,
): TurnSliceResult {
  if (messages.length === 0 || maxTurns <= 0 || Number.isNaN(maxTurns)) {
    return {
      messages: messages as UnifiedMessage[],
      omittedCount: 0,
      omittedTurns: 0,
    };
  }

  const segments: TurnSegment[] = [];
  let segStart = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.kind === 'turn_end') {
      segments.push({ start: segStart, end: i + 1 });
      segStart = i + 1;
    }
  }
  if (segStart < messages.length) {
    segments.push({ start: segStart, end: messages.length });
  }

  const isContentTurn = (seg: TurnSegment): boolean => {
    for (let k = seg.start; k < seg.end; k++) {
      if (messages[k]!.kind !== 'turn_end') return true;
    }
    return false;
  };

  // 按有实际内容的回合倒数保留最近 maxTurns 个回合；相邻重复/孤立 turn_end 不占位计数，
  // 防止重复 turn_end_only 段把保留窗口吃空而裁丢最后一个完整回合（契约 O2）。
  const keepTurns = Number.isFinite(maxTurns) ? Math.max(1, Math.floor(maxTurns)) : segments.length;
  let seenContentTurns = 0;
  let startSegmentIdx = 0;
  for (let i = segments.length - 1; i >= 0; i--) {
    if (isContentTurn(segments[i]!)) {
      seenContentTurns += 1;
      if (seenContentTurns >= keepTurns) {
        startSegmentIdx = i;
        break;
      }
    }
  }
  const hasOmittedContentBefore = (segIdx: number): boolean => {
    for (let i = 0; i < segIdx; i++) {
      if (isContentTurn(segments[i]!)) return true;
    }
    return false;
  };
  if (startSegmentIdx === 0 || !hasOmittedContentBefore(startSegmentIdx)) {
    return {
      messages: messages as UnifiedMessage[],
      omittedCount: 0,
      omittedTurns: 0,
    };
  }

  const initialCut = segments[startSegmentIdx]!.start;
  let earliestUnansweredIdx = -1;
  for (let i = 0; i < initialCut; i++) {
    if (isUnansweredInteraction(messages[i]!)) {
      earliestUnansweredIdx = i;
      break;
    }
  }

  if (earliestUnansweredIdx >= 0) {
    for (let s = 0; s < startSegmentIdx; s++) {
      const seg = segments[s]!;
      if (earliestUnansweredIdx >= seg.start && earliestUnansweredIdx < seg.end) {
        startSegmentIdx = s;
        break;
      }
    }
  }

  const cutIndex = segments[startSegmentIdx]!.start;
  let omittedTurns = 0;
  for (let s = 0; s < startSegmentIdx; s++) {
    if (isContentTurn(segments[s]!)) omittedTurns += 1;
  }
  if (cutIndex === 0 || omittedTurns === 0) {
    return {
      messages: messages as UnifiedMessage[],
      omittedCount: 0,
      omittedTurns: 0,
    };
  }

  return {
    messages: messages.slice(cutIndex),
    omittedCount: cutIndex,
    omittedTurns,
  };
}
