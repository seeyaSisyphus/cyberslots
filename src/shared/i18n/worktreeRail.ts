/**
 * worktree 合流行条与分支徽标（桌面 WorktreeMergeBar/WorktreeBranchChip / 手机 WorktreeMergePill 共用）。
 *
 * 唯一真源（契约 206 · 纯数据、遵守 check-reuse R2）。
 */
export const worktreeRailZh = {
  worktreeBarPending: "隔离区有 {n} 个提交待合流",
  worktreeBarConflict: "冲突解决中…",
} as const;

export type WorktreeRailI18nKey = keyof typeof worktreeRailZh;

export const worktreeRailEn: Record<WorktreeRailI18nKey, string> = {
  worktreeBarPending: "{n} commits in the isolated checkout pending merge",
  worktreeBarConflict: "Resolving conflicts…",
};
