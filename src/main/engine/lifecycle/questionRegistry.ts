/**
 * 提问门面的公开类型（原 `QuestionRegistry` 运行类已清退）。
 *
 * K6（`QuestionKernelController`）是唯一权威账：待答/作答/结清与跨代不串
 * 全部由内核负责。本文件只保留 `QuestionFlowController` 对外暴露的纯类型，
 * 避免调用方与已删除的双台账实现耦合。
 */

/** 提问卡收卡结论（`answered` = 带回作答；`skipped` = 用户/系统跳过；`cancelled` = 取消）。 */
export type QuestionOutcome = 'answered' | 'skipped' | 'cancelled';

/** 回合终态 / 取消 / dispose 的结清原因（决定未答问题落成 skipped 还是 cancelled）。 */
export type QuestionSettleReason = 'turn-end' | 'cancel' | 'dispose' | 'error';

/** 提问卡选项视图（结构上兼容 `PermissionOptionView`）。 */
export interface QuestionOptionView {
  optionId: string;
  name: string;
  kind?: string;
}

/** 开卡入参：header 是补充说明，multi 标记多选题，options 是本题可选答案。 */
export interface QuestionOpenInput {
  header?: string;
  multi?: boolean;
  options: readonly QuestionOptionView[];
  /** 所属提问流（一个 flow 可含 1..N 个子问题卡；kimi 用 `${flowId}#${idx}` 命名）。 */
  flowId?: string;
  /** 本地回合 id —— 跨回合 id 串号的硬判据（同 id 另起回合仍 pending 会抛错）。 */
  turnId?: number;
}

/**
 * 作答入参。`selected` 为空数组是**显式的「跳过」语义**（不是「没答」）：
 * 账上仍然记录这条答案（`answer.selected = []`），收卡时结算为 `skipped`。
 */
export interface QuestionAnswerInput {
  selected: string[];
  custom?: string;
}

export interface QuestionAnswerSnapshot {
  selected: readonly string[];
  custom?: string;
}

export type QuestionStatus = 'pending' | 'settled';

/** 一张提问卡的门面状态（由 K6 record 映射，数组不共享可变引用）。 */
export interface QuestionState {
  requestId: string;
  flowId?: string;
  turnId?: number;
  header?: string;
  multi: boolean;
  options: readonly QuestionOptionView[];
  status: QuestionStatus;
  /** 仅在 settled 后存在。 */
  outcome?: QuestionOutcome;
  /** 用户作答（含显式跳过 = 空 selected）；settle 之后仍保留 —— 这就是「回带」的源。 */
  answer?: QuestionAnswerSnapshot;
  openedAt: number;
  settledAt?: number;
}
