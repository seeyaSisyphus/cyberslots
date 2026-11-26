/**
 * antigravityStopPolicy — Antigravity 回合停止原因的**纯判定**（P3 减行第二刀）。
 *
 * 从 `AntigravityAdapter.awaitTurn` 的 `switch (response.stopReason)` 原样搬出：
 * 输入是停止原因 + 本回合正文尾部 + 两个已算好的探针结果，输出是给适配器执行的
 * 判定（适配器只负责副作用：审计、读失败日志、发回合终态）。
 *
 * 为什么单独成模块：这段判定里有**顺序语义**（end_turn 下先查配额伪装、再查终止通知，
 * 二者都优先于「正常结束」）和一批面向用户的错误文案，是回合收尾最容易被改坏的地方；
 * 搬成纯函数后每条分支都能直接单测，不必再靠「集成路径碰巧覆盖」。
 *
 * 注意：`quotaNotice` / `terminalFailure` 由调用方用 `antigravityQuotaNotice` /
 * `antigravityTerminalFailure` 先算好；本模块不读实例状态、不读文件、不发事件。
 */
import { hasAntigravityQuotaReachedHeader } from '../../providers/antigravity/antigravityQuota';
import { L } from '../../i18n';

export interface PromptStopInput {
  /** ACP `PromptResponse.stopReason` 原始值（未知值也照实传入）。 */
  stopReason: string;
  /** 本回合已累积的正文尾部（适配器只留最后 2KB）。 */
  tail: string;
  /** `antigravityQuotaNotice(tail)` 的结果：命中时是通知原文。 */
  quotaNotice?: string;
  /** `antigravityTerminalFailure(tail)` 的结果：命中时带命中的通知文本（真值即「命中」）。 */
  terminalFailure?: string | boolean;
}

export type PromptStopDecision =
  /** 正常结束（unrecognizedQuota 为真时，调用方需审计「未识别的配额后缀」）。 */
  | { kind: 'end'; unrecognizedQuota?: true }
  /** 用户取消。 */
  | { kind: 'cancelled' }
  /** 硬额度通知伪装成正常正文（end_turn + 通知）：必须转成配额错误。 */
  | { kind: 'quota'; notice: string }
  /** 引擎发来终止通知：需要带失败日志的详情才能定性（调用方读日志后决定 code）。 */
  | { kind: 'terminal' }
  /** 已知上限类停止原因：直接给用户可见错误。 */
  | { kind: 'error'; code: string; message: string }
  /** 未知 stopReason：保留原文进错误，便于上游升级后定位。 */
  | { kind: 'unknown'; stopReason: string };

export function decidePromptStop(input: PromptStopInput): PromptStopDecision {
  switch (input.stopReason) {
    case 'end_turn': {
      // 顺序有意义：配额伪装与终止通知都出现在「看起来正常结束」的回合里，
      // 必须先于 end 判掉，否则用户拿到的是「成功」而实际被配额/崩溃截断。
      if (input.quotaNotice !== undefined && input.quotaNotice !== '') {
        return { kind: 'quota', notice: input.quotaNotice };
      }
      if (Boolean(input.terminalFailure)) return { kind: 'terminal' };
      return hasAntigravityQuotaReachedHeader(input.tail)
        ? { kind: 'end', unrecognizedQuota: true }
        : { kind: 'end' };
    }
    case 'cancelled':
      return { kind: 'cancelled' };
    case 'max_tokens':
      return {
        kind: 'error',
        code: 'antigravity-max-tokens',
        message: L('Antigravity 达到最大输出 token 上限', 'Antigravity reached the output token limit'),
      };
    case 'max_turn_requests':
      return {
        kind: 'error',
        code: 'antigravity-max-turn-requests',
        message: L('Antigravity 达到最大工具请求次数', 'Antigravity reached the tool request limit'),
      };
    case 'refusal':
      return {
        kind: 'error',
        code: 'antigravity-refusal',
        message: L('Antigravity 模型拒绝了本次请求', 'Antigravity model refused the request'),
      };
    default:
      return { kind: 'unknown', stopReason: input.stopReason };
  }
}
