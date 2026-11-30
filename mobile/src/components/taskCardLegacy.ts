/**
 * taskCardLegacy — 旧版批量卡（`transcriptIds.length > 1`）的派生值（纯函数）。
 *
 * 为什么抽出来：卡头标题与放大抽屉入参在新拆卡与 legacy 两种形态下语义不同
 * （legacy 的卡级 `taskPrompt` / `summary` / `receipt` / 合并转录全是 **last-writer
 * 单成员值**，绝不能当成整卡真值）。把这组「legacy 该屏蔽什么」的判据收在一处，
 * 宿主组件只做取值，不再散落 `legacyBatch ? a : b` 三元（契约 202 收口；同时压住
 * `TurnParts.tsx` / `MessageItem.tsx` 的分支增长，见 arch-budget-guard 棘轮）。
 *
 * 判据本身仍是 `members.length > 1`，调用点直接写该表达式 —— 它足够短，包一层
 * `isLegacyBatch` 只会增加一次跳转。
 */
import type { RemoteTranscriptEntry } from '../rpc/protocol';

export interface LegacyTaskCardInput {
  /** `content.subagent.transcriptIds`（legacy 判据唯一真源）。 */
  members: readonly string[];
  /** 抽屉当前选中的成员（`undefined` = 取首个）。 */
  selected?: string;
  /** 卡级标题（新拆卡/普通卡用）。 */
  title?: string;
  /** 标题兜底文案（i18n 由调用方给）。 */
  fallbackTitle: string;
  /** 卡级任务书（legacy 下不得用于非主成员）。 */
  cardTaskPrompt?: string;
  cardTaskPromptTruncated?: boolean;
  /** 卡级结果摘要（legacy 下是 last-writer，不呈现）。 */
  summary?: string;
  /** 派发回执标记（legacy 下不呈现）。 */
  receipt?: boolean;
  /** 按成员拉到的完整历史（未到位时 `undefined`）。 */
  fullEntries?: readonly RemoteTranscriptEntry[];
  /** 卡内 live 转录（legacy 下是多成员合并流，不得冒充单成员）。 */
  liveEntries: readonly RemoteTranscriptEntry[];
  /** 按成员拉到的任务书（文件/RPC 首条 user）。 */
  memberTaskPrompt?: string;
}

/** 卡头标题：legacy 列出成员名（卡级标题是 last-writer 的第一个成员，会冒认整批）。 */
export function taskCardTitle(input: {
  members: readonly string[];
  title?: string;
  fallbackTitle: string;
}): string {
  return input.members.length > 1 ? input.members.join(' · ') : input.title || input.fallbackTitle;
}

/** 完整历史降级说明（双端同口径的判据只此一份）。
 *
 *  三态：① 完整历史到位 → 只报 missing/unavailable/tooLarge；
 *  ② 未到位且读取失败 → legacy 卡直接如实说「读不到该成员记录」（它的 live 流是
 *  多成员合并，不能拿来顶替），新卡在已有 live 窗口时才提示「暂不可用，先看实时」；
 *  ③ 未到位且仍在读 → 不给提示（避免首帧闪一句「不可用」）。 */
export function taskTranscriptNotice(input: {
  hasTarget: boolean;
  view: { missing?: boolean; unavailable?: boolean; tooLarge?: boolean } | null | undefined;
  hasFullEntries: boolean;
  hasLiveEntries: boolean;
  legacyBatch: boolean;
  t: (
    key:
      | 'workflowProcessMissing'
      | 'workflowProcessUnavailable'
      | 'workflowProcessTooLarge'
      | 'subagentFullHistoryUnavailableLive',
  ) => string;
}): string | undefined {
  if (!input.hasTarget) return undefined;
  const view = input.view;
  if (input.hasFullEntries) {
    if (view?.missing) return input.t('workflowProcessMissing');
    if (view?.unavailable) return input.t('workflowProcessUnavailable');
    return view?.tooLarge ? input.t('workflowProcessTooLarge') : undefined;
  }
  if (!view?.unavailable && !view?.missing) return undefined;
  if (input.legacyBatch) {
    return view.missing ? input.t('workflowProcessMissing') : input.t('workflowProcessUnavailable');
  }
  return input.hasLiveEntries ? input.t('subagentFullHistoryUnavailableLive') : undefined;
}

/** 卡头徽标可见性（legacy 卡的角色/模型/重试都是 last-writer 单成员值，必须屏蔽；
 *  执行态微标是卡级事实，照常显示）。返回**已过滤**的值，宿主里不再散落
 *  `!legacyBatch &&` 三元。 */
export function legacyBadgeVisibility<R, M, T, N = unknown>(input: {
  legacyBatch: boolean;
  role?: R;
  model?: M;
  retry?: T;
  name?: N;
  execBadge: string;
}): { role?: R; model?: M; retry?: T; name?: N; metadataRow: boolean } {
  const role = input.legacyBatch ? undefined : input.role;
  const model = input.legacyBatch ? undefined : input.model;
  const retry = input.legacyBatch ? undefined : input.retry;
  const name = input.legacyBatch ? undefined : input.name;
  return {
    role,
    model,
    retry,
    name,
    metadataRow: !!(role || model || retry || name) || input.execBadge !== 'none',
  };
}

/** 卡头标题块纵向对齐（移动端 TaskCard）：`self-start` 仅在「有徽标行」或「有 ⤢ 放大
 *  按钮」时生效 —— ① 有徽标行时本块最高（42.25px > 24px 图标圈），标题从内容盒顶
 *  （py-2 = 8px）起排，中心 18px 与 ⤢ 严格同轴；② 无徽标行但有 ⤢ 时保持顶对齐，标题
 *  行中心仍 18px 与 ⤢ 同轴（契约 381）；③ 纯单行且无 ⤢ 放大入口时（如后台等待任务卡）
 *  必须居中：中心 20px 与左侧 24px 图标圈同心，上下留白各 10px，严禁挂 `self-start`
 *  导致文字上偏 2px。判据收在此处（契约 202），宿主 JSX 不再散落三元
 *  （arch-budget-guard 棘轮）。 */
export function taskTitleAlignClass(hasMetadataRow: boolean, hasZoom: boolean): 'self-start' | 'self-center' {
  return hasMetadataRow || hasZoom ? 'self-start' : 'self-center';
}

/** 放大抽屉入参：legacy 只认**该成员自己的**转录/任务书，屏蔽卡级 last-writer 字段。 */
export function taskSheetProps(input: LegacyTaskCardInput): {
  title: string;
  entries: readonly RemoteTranscriptEntry[];
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  summary?: string;
  receipt?: boolean;
} {
  if (input.members.length <= 1) {
    return {
      title: taskCardTitle(input),
      entries: input.fullEntries ?? input.liveEntries,
      ...(input.memberTaskPrompt ?? input.cardTaskPrompt
        ? { taskPrompt: input.memberTaskPrompt ?? input.cardTaskPrompt }
        : {}),
      ...(input.cardTaskPromptTruncated !== undefined
        ? { taskPromptTruncated: input.cardTaskPromptTruncated }
        : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
    };
  }
  return {
    title: input.selected ?? input.members[0] ?? input.fallbackTitle,
    // legacy 的 live 流是多成员合并，未拿到该成员完整历史时宁可为空（绝不串台）。
    entries: input.fullEntries ?? [],
    ...(input.memberTaskPrompt !== undefined ? { taskPrompt: input.memberTaskPrompt } : {}),
    taskPromptTruncated: false,
  };
}
