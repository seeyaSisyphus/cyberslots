/**
 * antigravityTurnFinish — 回合收尾的**顺序编排**（P3 第十七刀，状态机第三小步）。
 *
 * 把 `finishTurn` 的最后五步固定成一个可注入、可测的顺序：
 *   `cancelPending('turn-end') → emitUsageUpdate → [error] → turn.ended → session.status(idle)`
 *
 * 为什么顺序要单独抽出来测：消费侧对顺序敏感 ——
 *   · 未答提问必须先按 turn-end 结清，否则卡会挂到下一个回合；
 *   · 用量广播必须早于终态（手机端胶囊/窗口环按 usage 的时点外推）；
 *   · error 必须早于 turn.ended（渲染层先展示失败原因再收卡）；
 *   · **idle 之后不得再有任何帧**（终态后再发 = 二次收尾）。
 * 载荷形状由 `antigravityTurnEnd` 保证；这里只保证**调用顺序**与「状态清理在广播之前」。
 */
import type { EngineEvent } from '@shared/types';

import { buildAntigravityTurnEnd, type AntigravityTurnEndInput } from './antigravityTurnEnd';

export interface TurnFinishDeps {
  /** 未答提问按回合收尾结清（会发 permission.resolved 等帧）。 */
  cancelPending: () => void;
  /** 广播本回合用量/上下文（早于终态）。 */
  emitUsageUpdate: () => void;
  emit: (event: EngineEvent) => void;
}

export type TurnFinishInput = Omit<AntigravityTurnEndInput, 'stopReason'> & { stopReason: string };

/**
 * 执行收尾编排。调用方负责**先**做状态清理（turnActive=false、watchdog、取 usage 快照等），
 * 再调用本函数 —— 因此所有「状态已切换」的副作用都发生在任何广播之前。
 */
export function finishAntigravityTurn(input: TurnFinishInput, deps: TurnFinishDeps): void {
  deps.cancelPending();
  deps.emitUsageUpdate();
  const { errorEvent, turnEnded } = buildAntigravityTurnEnd(input);
  if (errorEvent) deps.emit(errorEvent);
  deps.emit(turnEnded);
  deps.emit({ type: 'session.status', status: 'idle' });
}
