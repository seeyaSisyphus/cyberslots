/**
 * antigravityTurnEnd — 回合终态事件载荷（P3 第十六刀，回合状态机第二小步）。
 *
 * 从 `AntigravityAdapter.finishTurn` 搬出两个事件的**纯构建**：
 *   · `error`（若本回合有错）：`code` 缺省回落 message（消费侧据 code 做重试/提示）；
 *   · `turn.ended`：自起接续回合（`selfResumed`）在 `background` 收尾时带
 *     `backgroundKind:'task'`，并按剩余子代理活性透传 `backgroundPending`，
 *     配额错误同时透传到 error 与 turn.ended，usage 只在真有值时出现。
 *
 * 为什么不把 emit 一起搬：事件顺序（先 cancelPending → usage 广播 → error → turn.ended →
 * idle）是编排职责，留在适配器；这里只保证**载荷形状**正确且可单测。
 */
import type { UsageInfo } from '@shared/types';
import type { CanonicalFrame } from '../ir';

export interface AntigravityTurnEndInput {
  turnId: number;
  stopReason: string;
  /** 回合是引擎自起接续（后台任务续跑），不是用户新回合。 */
  selfResumed: boolean;
  /** 本回合错误（已分类）；无错为 undefined。 */
  error?: { message: string; code?: string; transient?: boolean; quotaExhausted?: boolean };
  /** 本回合用量（`turnUsage.finish()`）；无用量为 undefined。 */
  usage?: UsageInfo;
  /** 回合时长；0/未起表时为 undefined（不伪造 0ms）。 */
  durationMs?: number;
  /** 本回合结束后仍有后台子代理或待接续结果。 */
  backgroundPending?: boolean;
  /** 解析出的模型；空串为 undefined。 */
  resolvedModel?: string;
}

export interface AntigravityTurnEndFrames {
  errorFrame?: Extract<CanonicalFrame, { kind: 'error' }>;
  turnEndedFrame: Extract<CanonicalFrame, { kind: 'turn.ended' }>;
}

export function buildAntigravityTurnEnd(input: AntigravityTurnEndInput): AntigravityTurnEndFrames {
  const { turnId, stopReason, error } = input;
  const errorFrame: AntigravityTurnEndFrames['errorFrame'] = error
    ? {
        kind: 'error',
        turnId,
        source: 'provider',
        message: error.message,
        code: error.code ?? error.message,
        ...(error.transient !== undefined ? { transient: error.transient } : {}),
        ...(error.quotaExhausted ? { quotaExhausted: true } : {}),
      }
    : undefined;
  return {
    ...(errorFrame ? { errorFrame } : {}),
    turnEndedFrame: {
      kind: 'turn.ended',
      turnId,
      stopReason,
      // 自起接续回合按引擎自起回合的统一口径收尾（background/task）。
      ...(input.selfResumed && stopReason === 'background'
        ? { backgroundKind: 'task' as const, backgroundPending: input.backgroundPending === true }
        : input.backgroundPending === true
          ? { backgroundPending: true }
          : {}),
      ...(error?.quotaExhausted ? { quotaExhausted: true } : {}),
      ...(input.usage ? { usage: input.usage } : {}),
      durationMs: input.durationMs && input.durationMs > 0 ? input.durationMs : undefined,
      resolvedModel: input.resolvedModel ? input.resolvedModel : undefined,
    },
  };
}
