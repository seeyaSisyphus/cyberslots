/**
 * approvalOptions — 审批/提问选项分类真源（纯函数，零平台依赖）。
 *
 * 为什么要共享：手机端审批卡要「挑主按钮 / 挑拒绝项」，桌面权限面板要「按 kind 过滤与着色」，
 * 两边都用同一套选项语义却各自内联，属于会漂移的重复（改一处漏一处）。
 *
 * 两端口径**刻意不同**，因此以两个具名函数并存、由消费端各取所需，不做二选一统一：
 *  - `isRejectOption`：手机端审批卡/提问卡的「拒绝或跳过」判定（kind 前缀 + 固定 optionId + 文案）；
 *  - `isRejectKind`：桌面权限面板的纯 kind 前缀判定（只用于列表过滤与样式着色）。
 */

/** 选项形状（结构接口，双端协议类型都可直接传入）。 */
export interface ApprovalOptionLike {
  optionId: string;
  kind: string;
  name: string;
}

/** 主按钮档位：允许类（一次性 / 长期）。 */
export const KIND_MAIN: Record<string, true> = { allow_once: true, allow_always: true };

/** 是否拒绝/跳过类选项（手机端审批卡与提问卡同款口径）。 */
export function isRejectOption(o: ApprovalOptionLike): boolean {
  return (
    o.kind.startsWith('reject') ||
    o.optionId === 'skip' ||
    o.optionId === '__cancel__' ||
    o.optionId === '__reject__' ||
    o.name === '跳过' ||
    o.name === 'Skip'
  );
}

/** 是否拒绝档（仅按 kind 前缀；桌面权限面板过滤/着色口径，保持原语义）。 */
export function isRejectKind(kind: string): boolean {
  return kind.startsWith('reject');
}
