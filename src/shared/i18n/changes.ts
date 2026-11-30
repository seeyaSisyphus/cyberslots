/**
 * 文件变更行条与隐藏提示（桌面 files + misc.changesDismissHint / 手机 ChangesStatusPill 共用）
 *
 * 唯一真源（契约 206 · 纯数据、遵守 check-reuse R2）。
 */
export const changesZh = {
  wsChangesCount: "{n} 个文件变更",
  wsChangesPendingCount: "{n} 个待提交",
  wsChangesCommittedCount: "{n} 已提交",
  wsChangesIgnoredCount: "{n} 已忽略",
  wsChangesAllCommitted: "{n} 个变更已全部提交",
  wsChangesAllIgnored: "{n} 个已忽略文件变更",
  wsChangesPendingSection: "待提交 ({n})",
  wsChangesCommittedSection: "已提交 ({n})",
  wsChangesIgnoredSection: "已忽略 ({n})",
  wsCommittedFile: "已提交",
  wsCommittedTip: "本会话对此文件的改动已提交（只读回顾，不参与回退）",
  changesStagedChip: "已暂存",
  changesStagedTip: "改动已暂存到暂存区，尚未提交",
  changesPartialChip: "部分已提交",
  changesPartialTip: "部分改动已提交，当前工作区或暂存区仍有未提交改动（对比视图展示本会话累计改动）",
  changesIgnoredChip: "已忽略",
  changesIgnoredTip: "该文件已被忽略规则排除，不会被提交",
  wsIgnoredPreviewTip: "该文件已被忽略规则排除，无影子基线对比；点击预览当前文件内容",
  wsAcceptUncommittedTitle: "接受 {n} 个未提交改动（已提交文件不受影响）",
  wsRevertUncommittedTitle: "仅回退 {n} 个未提交改动（已提交文件不受影响）",
  wsAcceptSkipIgnoredTitle: "接受 {n} 个文件改动（已忽略文件不受影响）",
  wsRevertSkipIgnoredTitle: "仅回退 {n} 个文件改动（已忽略文件不受影响）",
  wsAcceptUncommittedSkipAllTitle: "接受 {n} 个未提交改动（已提交与已忽略文件不受影响）",
  wsRevertUncommittedSkipAllTitle: "仅回退 {n} 个未提交改动（已提交与已忽略文件不受影响）",
  changesDismissHint: "隐藏这条变更栏（变更更新后自动恢复）",
} as const;

export type ChangesI18nKey = keyof typeof changesZh;

export const changesEn: Record<ChangesI18nKey, string> = {
  wsChangesCount: "{n} file change(s)",
  wsChangesPendingCount: "{n} uncommitted",
  wsChangesCommittedCount: "{n} committed",
  wsChangesIgnoredCount: "{n} ignored",
  wsChangesAllCommitted: "All {n} change(s) committed",
  wsChangesAllIgnored: "{n} ignored file change(s)",
  wsChangesPendingSection: "Uncommitted ({n})",
  wsChangesCommittedSection: "Committed ({n})",
  wsChangesIgnoredSection: "Ignored ({n})",
  wsCommittedFile: "Committed",
  wsCommittedTip: "This session's changes to this file are committed (read-only review; excluded from revert)",
  changesStagedChip: "Staged",
  changesStagedTip: "Changes are staged in the index but not yet committed",
  changesPartialChip: "Partially committed",
  changesPartialTip: "Part of this file is committed, with remaining uncommitted edits in the working tree or index (diff shows cumulative session changes)",
  changesIgnoredChip: "Ignored",
  changesIgnoredTip: "This file is excluded by ignore rules and will not be committed",
  wsIgnoredPreviewTip: "Excluded by ignore rules with no shadow baseline diff; click to preview current file",
  wsAcceptUncommittedTitle: "Accept {n} uncommitted change(s) (committed files unaffected)",
  wsRevertUncommittedTitle: "Revert only {n} uncommitted change(s) (committed files unaffected)",
  wsAcceptSkipIgnoredTitle: "Accept {n} file change(s) (ignored files unaffected)",
  wsRevertSkipIgnoredTitle: "Revert only {n} file change(s) (ignored files unaffected)",
  wsAcceptUncommittedSkipAllTitle: "Accept {n} uncommitted change(s) (committed and ignored files unaffected)",
  wsRevertUncommittedSkipAllTitle: "Revert only {n} uncommitted change(s) (committed and ignored files unaffected)",
  changesDismissHint: "Hide this changes bar (reappears when updated)",
};
