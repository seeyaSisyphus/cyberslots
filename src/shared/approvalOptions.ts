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

/** 会话级全自动授权选项 ID（高权限，桌面审批卡独立隔离、不参与数字快捷键直答）。 */
export const ALLOW_SESSION_ALL_OPTION_ID = 'allow_session_all';

/** 桌面审批按钮语义层级（单源真源：SessionCard / RaceLane / PermissionSheet 共用）。 */
export type ApprovalButtonRole = 'allow_once' | 'allow_session' | 'allow_all' | 'reject' | 'choice';

export function classifyApprovalButtonRole(
  o: Pick<ApprovalOptionLike, 'optionId' | 'kind'>,
): ApprovalButtonRole {
  if (isRejectKind(o.kind)) return 'reject';
  if (o.optionId === ALLOW_SESSION_ALL_OPTION_ID) return 'allow_all';
  if (o.kind === 'allow_always') return 'allow_session';
  if (o.kind.startsWith('allow')) return 'allow_once';
  return 'choice';
}

/** 紧凑卡片（总控台 / 赛马泳道）视觉排序：常规选项 → 本会话允许全部 → 拒绝恒置末。 */
export function orderApprovalOptionsForCompactCard<
  T extends Pick<ApprovalOptionLike, 'optionId' | 'kind'>,
>(options: readonly T[]): T[] {
  const nonReject: T[] = [];
  const allowAll: T[] = [];
  const rejects: T[] = [];
  for (const o of options) {
    const role = classifyApprovalButtonRole(o);
    if (role === 'reject') rejects.push(o);
    else if (role === 'allow_all') allowAll.push(o);
    else nonReject.push(o);
  }
  return [...nonReject, ...allowAll, ...rejects];
}

/**
 * 对话内审批卡拆分：
 * - `primary`：非 `allow_session_all` 选项，拒绝恒排到主行末尾，并按与 `shortcuts.ts`
 *   同口径的过滤下标给出 1..9 快捷键号（自然保持 1=允许 / 2=本会话允许 / 3=拒绝）；
 * - `elevated`：`allow_session_all` 独立成区渲染、只接受显式点击、避免按数字键误触提权。
 */
export function splitPermissionSheetOptions<
  T extends Pick<ApprovalOptionLike, 'optionId' | 'kind'>,
>(options: readonly T[]): {
  primary: Array<{ option: T; shortcutKey?: number }>;
  elevated: T[];
} {
  const nonReject: Array<{ option: T; keyIndex: number }> = [];
  const rejects: Array<{ option: T; keyIndex: number }> = [];
  const elevated: T[] = [];
  let keyIndex = 0;
  for (const o of options) {
    const role = classifyApprovalButtonRole(o);
    if (role === 'allow_all') {
      elevated.push(o);
      continue;
    }
    const entry = { option: o, keyIndex };
    keyIndex++;
    if (role === 'reject') rejects.push(entry);
    else nonReject.push(entry);
  }
  const primary = [...nonReject, ...rejects].map(({ option, keyIndex: idx }) => ({
    option,
    shortcutKey: idx < 9 ? idx + 1 : undefined,
  }));
  return { primary, elevated };
}
