/**
 * 文件变更行条与隐藏提示（桌面 files + misc.changesDismissHint / 手机 ChangesStatusPill 共用）
 *
 * 唯一真源（契约 206 · 纯数据、遵守 check-reuse R2）。
 */
export const changesZh = {
  wsChangesCount: "{n} 个文件变更",
  changesDismissHint: "隐藏这条变更栏（变更更新后自动恢复）",
} as const;

export type ChangesI18nKey = keyof typeof changesZh;

export const changesEn: Record<ChangesI18nKey, string> = {
  wsChangesCount: "{n} file change(s)",
  changesDismissHint: "Hide this changes bar (reappears when updated)",
};
