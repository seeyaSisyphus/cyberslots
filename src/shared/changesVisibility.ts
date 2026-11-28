/**
 * changesVisibility — 输入框上方「N 个文件改动」行条的可见性判定（纯函数）。
 *
 * 唯一真源：桌面 ChangesBar / Composer 与手机端 ChangesStatusPill / SessionPage
 * 一律从这里 import，改一处即全端生效。桌面 SessionChangeEntry 与手机端
 * RemoteSessionChangeEntry 字段相同，故此处只声明两端共有的最小结构子集，
 * 不把任一端协议类型带进 shared。
 */

/** settle 补拉节奏：工具终态/回合收尾通知可能早于台账落账，立即读取后再按
 *  此节奏补拉两拍（大仓库的回合末 git 扫尾可能超过 900ms）。双端三处消费
 *  （桌面 useChangedFiles / 手机 SessionPage / 变更抽屉）唯一真源，勿单边改。 */
export const CHANGES_SETTLE_DELAYS_MS: readonly number[] = [900, 1800];

/** 单文件相对真实 Git 仓库 HEAD 的提交态（与 ChangeTracker 的 status 正交；
 *  非 Git 仓库 / 0 commit 空仓 / 嵌套子仓 / 无法探测时省略 undefined）。 */
export type ChangeGitState = 'uncommitted' | 'staged' | 'partial' | 'committed' | 'ignored';

/** 变更条目最小结构（两端协议类型的共有字段子集）。 */
export interface ChangeEntryLike {
  path: string;
  adds: number;
  dels: number;
  /** 省略 = true；false = 引擎事件直报但影子 git 不可见（无行数、不提供 diff 与回退）。 */
  tracked?: boolean;
  /** 相对真实 Git 仓库的提交态（省略 = 非 Git / 空仓 / 未知）。 */
  gitState?: ChangeGitState;
}

/** 变更清单签名：排序后 `path:adds:dels:tracked[:gitState]` 行拼接 —— 清单真更新
 *  （增删文件、行数变化、tracked 或提交态翻转）才变，顺序抖动不算。
 *  `gitState` 缺省时严格保持旧四段格式（向后兼容旧关闭记忆与既有签名断言）。 */
export function changesSignature(entries: readonly ChangeEntryLike[]): string {
  return entries
    .map((e) => {
      const base = `${e.path}:${e.adds}:${e.dels}:${e.tracked === false ? 0 : 1}`;
      return e.gitState !== undefined ? `${base}:${e.gitState}` : base;
    })
    .sort()
    .join('\n');
}

export interface ChangesSummary<T extends ChangeEntryLike & { status?: string }> {
  /** 尚未干净提交的文件（含 uncommitted / staged / partial / ignored 及无 git 态文件）。 */
  uncommitted: T[];
  /** 已干净提交到真实 Git HEAD 的文件。 */
  committed: T[];
  /** 未提交文件数。 */
  uncommittedCount: number;
  /** 已提交文件数。 */
  committedCount: number;
  /** 非空且全部文件均已提交。 */
  allCommitted: boolean;
  /** 同时存在未提交与已提交文件（部分已提交）。 */
  partialCommitted: boolean;
  /** 待办角标计数：既未接受也未提交的文件数（RightDock / 手机 Tab 统一真源）。 */
  pendingCount: number;
  /** 仅已接受但尚未提交的文件数。 */
  acceptedOnlyCount: number;
  /** 当前应展示在主汇总位的行数（部分提交时仅计未提交 tracked 文件；全未提交或全已提交计全部 tracked 文件）。 */
  activeAdds: number;
  activeDels: number;
  /** 全部 tracked 文件累计行数。 */
  totalAdds: number;
  totalDels: number;
}

/**
 * 双端共享的变更分组与统计摘要（唯一真源）：
 * 桌面 ChangesBar / RightDock / WorkspacePanel 与手机 ChangesStatusPill / WorkspaceFilesSheet
 * 一律消费本函数，保证计数、分组与统计口径 100% 一致。
 */
export function summarizeChanges<T extends ChangeEntryLike & { status?: string }>(
  entries: readonly T[],
): ChangesSummary<T> {
  const uncommitted: T[] = [];
  const committed: T[] = [];
  let pendingCount = 0;
  let acceptedOnlyCount = 0;
  let uncommittedAdds = 0;
  let uncommittedDels = 0;
  let totalAdds = 0;
  let totalDels = 0;

  for (const e of entries) {
    const isCommitted = e.gitState === 'committed';
    const isTracked = e.tracked !== false;
    const a = isTracked ? e.adds || 0 : 0;
    const d = isTracked ? e.dels || 0 : 0;
    totalAdds += a;
    totalDels += d;
    if (isCommitted) {
      committed.push(e);
    } else {
      uncommitted.push(e);
      uncommittedAdds += a;
      uncommittedDels += d;
      if (e.status === 'accepted') acceptedOnlyCount += 1;
      else pendingCount += 1;
    }
  }

  const allCommitted = entries.length > 0 && committed.length === entries.length;
  const partialCommitted = uncommitted.length > 0 && committed.length > 0;
  return {
    uncommitted,
    committed,
    uncommittedCount: uncommitted.length,
    committedCount: committed.length,
    allCommitted,
    partialCommitted,
    pendingCount,
    acceptedOnlyCount,
    activeAdds: partialCommitted ? uncommittedAdds : totalAdds,
    activeDels: partialCommitted ? uncommittedDels : totalDels,
    totalAdds,
    totalDels,
  };
}

/** 只读双端消息投影所需的工具卡最小结构（正文/命令原文不进签名）。 */
export interface ChangeToolMessageLike {
  kind: string;
  turnId: number;
  toolCallId?: string;
  id?: string;
  title?: string;
  toolKind?: string;
  toolName?: string;
  status?: string;
  diff?: { path: string };
  content?: { diff?: { path: string } };
}

const EDIT_TOOL_KINDS = new Set(['edit', 'write', 'delete', 'move']);
const EDIT_TOOL_NAME_RE = /(?:^|[_\s\-/:.])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch|multiedit|multi_edit|edit)(?:$|[_\s\-/:.])/i;
const EDIT_TOOL_TITLE_RE = /^(?:writ(?:e|ing)|edit(?:ing)?|creat(?:e|ing)|delet(?:e|ing)|mov(?:e|ing)|修改|创建|删除|写入)/i;

/** 文件编辑活动只由明确写文件的工具产生；shell/测试虽可能改盘，由清单变化
 *  与 settle 补拉负责，不凭「跑过命令」反复唤醒已隐藏 rail。 */
export function isEditTool(message: ChangeToolMessageLike): boolean {
  if (EDIT_TOOL_KINDS.has(message.toolKind ?? '')) return true;
  if (EDIT_TOOL_NAME_RE.test(message.toolName ?? '')) return true;
  if (EDIT_TOOL_TITLE_RE.test(message.title ?? '')) return true;
  return !!(message.diff ?? message.content?.diff);
}

/** 消息输入：完整消息数组（尾扫最近一张编辑卡）或调用方预派生的活动串。 */
export type ChangesActivityInput = readonly ChangeToolMessageLike[] | string;

/** 解析活动输入 → 活动串（字符串原样透传；数组尾扫编辑卡）。 */
function activityOf(messages: ChangesActivityInput | undefined): string {
  if (messages === undefined) return '';
  if (typeof messages === 'string') return messages;
  return changesEditActivity(messages);
}

/** 编辑活动尾扫的回看上限：编辑证据不会离「现在」太远——关闭键只关心最近
 *  的编辑进展，回看更长只会在纯文本/bash 长会话上白扫（契约 315 每拍成本）。
 *  语义上等价于「最近 N 条内无编辑卡 = 活动证据暂不可得」，走签名段兜底。 */
const EDIT_ACTIVITY_LOOKBACK = 400;

/** 最近一张编辑卡的「回合:调用身份:状态」。同一调用进行中 → 终态、或新
 *  调用到达都是新进展；普通文本与 bash 不会遮蔽/冒充文件编辑证据。
 *  failed/canceled 不算进展（失败的编辑不唤醒已隐藏行条），回退到更早的
 *  编辑卡（同回合多工具时）保持证据连续。 */
export function changesEditActivity(messages: readonly ChangeToolMessageLike[]): string {
  const from = Math.max(0, messages.length - EDIT_ACTIVITY_LOOKBACK);
  for (let i = messages.length - 1; i >= from; i--) {
    const message = messages[i]!;
    if (message.kind !== 'tool_call' || message.turnId <= 0 || !isEditTool(message)) continue;
    if (message.status === 'failed' || message.status === 'canceled') continue;
    return `${message.turnId}:${message.toolCallId ?? message.id ?? 'edit'}:${message.status ?? 'in_progress'}`;
  }
  return '';
}

/** 关闭键 = 清单内容签名@最新编辑活动。消息上下文暂不可得（水合首帧 /
 *  尾窗无编辑卡）时退化为裸内容签名 —— 匹配语义见 resolveVisibleChanges
 *  的签名段兜底（旧格式键继续命中，不闪烁复活）。 */
export function changesDismissKey<T extends ChangeEntryLike>(
  entries: readonly T[],
  messages?: ChangesActivityInput,
): string {
  const activity = activityOf(messages);
  return activity ? `${changesSignature(entries)}@${activity}` : changesSignature(entries);
}

/**
 * 返回当前应展示的变更清单；不应展示时返回 null。规则：
 * - 空清单 → 隐藏。
 * - 手动关闭（dismissed === 清单签名@最新编辑活动）→ 保持隐藏，直至清单
 *   内容真更新，或同一运行回合出现新编辑/编辑终态（净行数可保持不变）。
 * - 活动证据暂不可得（消息异步水合首帧 / 尾窗无编辑卡）→ 按「签名段」匹配
 *   既有关闭记忆（sig 或 sig@历史活动均命中）：旧格式键继续有效，首帧不会
 *   把已隐藏行条闪烁复活；清单真变化时签名段不同，行条仍自然重现。
 *   （失败关闭：证据缺失时宁可保持隐藏，不拿空窗口当新进展。）
 */
export function resolveVisibleChanges<T extends ChangeEntryLike>(
  entries: T[],
  dismissed: string | undefined,
  messages?: ChangesActivityInput,
): T[] | null {
  if (entries.length === 0) return null;
  if (!dismissed) return entries;
  const activity = activityOf(messages);
  if (dismissed === (activity ? `${changesSignature(entries)}@${activity}` : changesSignature(entries))) return null;
  // 活动证据暂不可得（水合首帧/尾窗无编辑卡）：按签名段匹配旧关闭键 ——
  // 旧格式裸 sig 与新格式 sig@历史活动 都命中，首帧不闪烁复活；清单真变化
  // 时签名段不同，行条自然重现（失败关闭：不拿空窗口当新进展）。
  if (activity === '' && dismissed.startsWith(`${changesSignature(entries)}@`)) return null;
  return entries;
}
