/**
 * raceTranscript — 赛马角色会话的**消息区间切分**（纯函数，双端可复用）。
 *
 * 为什么需要：build 回合与每一轮修复在 builder 会话里是**同一条会话流**，
 * 事后要「只看第 n 轮修复做了什么」就必须按轮次边界切分。边界不靠新数据
 * 就能拿到 —— 编排器每次下发 prompt 都会在会话里回显一条用户气泡
 * （RaceManager.prompt），所以用户消息天然是轮次分隔符。
 */

import type { RaceRepairRound, RaceStage } from './race';
import type { UnifiedMessage } from './types';

/**
 * 切出「从 anchorId 那条消息起，到下一轮起点前」的区间。
 *
 * 右界取**下一条用户消息**而不是「下一个锚点」：这样不要求全部锚点齐全，
 * 末轮（没有后续用户消息）自然切到末尾。锚点不存在（升级前的存量数据、
 * 被 undo 截掉、重试回显被替换）时返回原数组 —— 退化为整条泳道，比给用户
 * 一个空泳道强。
 */
export function sliceRepairRound(
  messages: readonly UnifiedMessage[],
  anchorId: string | undefined,
): readonly UnifiedMessage[] {
  if (!anchorId) return messages;
  const start = messages.findIndex((m) => m.id === anchorId);
  if (start < 0) return messages;
  let end = messages.length;
  for (let i = start + 1; i < messages.length; i++) {
    if (messages[i]?.kind === 'user') {
      end = i;
      break;
    }
  }
  return messages.slice(start, end);
}

/**
 * 修复回环支线点击时该回看哪一轮（无可回看时 undefined）。
 *
 * **「正在跑的那一轮」不算可回看** —— 它是现场不是历史，且与 RaceView 的
 * 自动归位规则撞车（stage 与轮次都相同 → 立刻弹回），点了等于没点。故可回看
 * = 台账里除 live 轮之外的最近一轮。
 *
 * 台账缺失的存量赛马（升级前落盘、repairRound>0、且不在 repairing）退化为看
 * 最后一轮：它的触发报告就是 `race.audit`，回看视图有兜底分支。
 *
 * 单一真源：回看入口的**可点性**与**点击目标**必须同源，否则会出现「看着能点
 * 却点不动」或「点了弹回现场」这类只有上手才发现的错位。
 */
export function repairReviewRound(
  g: { stage: RaceStage; repairRound: number; repairHistory?: RaceRepairRound[] },
): number | undefined {
  const live = g.stage === 'repairing' ? g.repairRound : -1;
  const history = g.repairHistory ?? [];
  const closed = history.filter((h) => h.round !== live).pop();
  if (closed) return closed.round;
  if (history.length === 0 && g.repairRound > 0 && g.stage !== 'repairing') return g.repairRound;
  return undefined;
}
