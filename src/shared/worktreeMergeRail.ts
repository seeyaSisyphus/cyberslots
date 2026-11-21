/**
 * worktreeMergeRail — 对话内合流行条（WorktreeMergeBar / WorktreeMergePill）的
 * 状态推导（纯函数，双端唯一真源）。
 *
 * 桌面 `src/renderer/src/components/WorktreeMergeBar.tsx` 与手机
 * `mobile/src/pages/SessionPage.tsx` 此前各自手写同一套 `mergeInProgress` /
 * `totalAhead` / 可见性判断；任何一处口径漂移都会让两端对「是否有待合流提交 /
 * 是否在冲突解决中」给出不同答案。这里收口成唯一实现，两端只传 entries，
 * 不再各抄一份。
 *
 * 只声明两端协议的共有字段子集，不把任一端协议类型带进 shared：桌面
 * `WorktreeMergePrecheckEntry` 与手机 `RemoteWorktreeMergePrecheckEntry`
 * （即 `@shared/ipc` 的同构投影）都能直接传入。
 */

/** 合流预检条目的最小结构（两端协议类型的共有字段子集）。 */
export interface WorktreeMergeEntryLike {
  /** 检出内有进行中的合并（MERGE_HEAD 存在）——行条进入冲突解决态。 */
  readonly mergeInProgress: boolean;
  /** 分支领先基分支的提交数。 */
  readonly commitsAhead: number;
  /** 分支已全并入基线（外部合并）：不计入待合流提交数。 */
  readonly alreadyMerged?: boolean;
  /** 检出内未提交文件（已并入基线的检出不算待处理脏工作区）。 */
  readonly dirtyFiles?: readonly string[];
}

/** 是否存在仍需处理的脏工作区：已外部合入的检出不再闪待处理提示。 */
export function hasDirtyWorktreeEntries(entries: readonly WorktreeMergeEntryLike[] | undefined | null): boolean {
  return !!entries?.some((entry) => !entry.alreadyMerged && (entry.dirtyFiles?.length ?? 0) > 0);
}

/** 合流行条呈现态；null = 不渲染。 */
export interface WorktreeMergeRailSummary {
  readonly mergeInProgress: boolean;
  readonly totalAhead: number;
}

/**
 * 推导合流行条状态（双端唯一真源）。
 *
 * - `entries` 为 null / undefined / 空数组 → `null`（无预检数据可比）；
 * - `mergeInProgress`：任一条目在合并中即进入冲突解决态；
 * - `totalAhead`：未 `alreadyMerged` 条目的 `commitsAhead` 之和
 *   （已并入基线的条目不算待合流）；
 * - 既无进行中合并、又无待合流提交 → `null`（行条隐藏）。
 */
export function deriveWorktreeMergeRail(
  entries: readonly WorktreeMergeEntryLike[] | undefined | null,
): WorktreeMergeRailSummary | null {
  if (!entries || entries.length === 0) return null;
  const mergeInProgress = entries.some((e) => e.mergeInProgress);
  const totalAhead = entries.reduce((n, e) => n + (e.alreadyMerged ? 0 : e.commitsAhead), 0);
  if (!mergeInProgress && totalAhead <= 0) return null;
  return { mergeInProgress, totalAhead };
}
