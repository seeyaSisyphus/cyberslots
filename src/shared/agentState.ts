/**
 * agentState — 卡级 `ToolCallStatus` → 子代理状态词汇的唯一映射（双端共用纯逻辑）。
 *
 * 契约 343 明文要求「卡级 `ToolCallStatus` 必须经显式映射归一」：TaskCard 没有逐成员
 * 快照，但卡自身状态就是这张卡的执行状态，且两者语义一一对应 —— 收敛到同一套
 * `WorkflowAgentState` 词汇，大窗徽标与卡头 / agent 行读起来才是同一件事。
 *
 * 为什么映射必须在这儿：这段 switch 原先只存在于 `ExecTranscriptModalHost` 的本地
 * `cardState`；一旦手机端或别的宿主也要「卡级状态 → 徽标」，端内各写一份就是
 * 「同一事实两说」的起点（同 `isReceiptRowRedundant` 的收口理由）。
 *
 * `proposed`（尚未获批）按「排队中」呈现：它同样不是「在跑」，也还不是终态。
 * 未知 / 缺省状态返回 `undefined` —— 调用端据此**不挂徽标**，绝不猜一个词。
 */
import type { ToolCallStatus, WorkflowAgentState } from './types';

/** 卡级执行状态归一（唯一实现）。 */
export function agentStateOfToolStatus(status: ToolCallStatus | undefined): WorkflowAgentState | undefined {
  switch (status) {
    case 'in_progress':
      return 'running';
    case 'pending':
    case 'proposed':
      return 'queued';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    default:
      return undefined;
  }
}
