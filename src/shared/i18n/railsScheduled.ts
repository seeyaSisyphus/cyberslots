/**
 * 定时任务去向行条与调度类型共享词条（桌面 scheduled / 手机共用）
 *
 * 唯一真源（契约 206 · 纯数据、遵守 check-reuse R2）。
 */
export const railsScheduledZh = {
  cronRailTitle: "原对话有 {n} 个自动任务",
  cronRailAct: "处理",
  cronRailMove: "移动到本对话",
  cronRailCopy: "复制一份",
  cronRailKeep: "保持原样",
  cronRailCopyBlocked: "含一次性任务：复制会两边都触发，改用「移动」",
  cronRailRunningLeft: "{n} 个任务正在触发中，稍后再试",
  cronRailLeft: "还有 {n} 个任务未处理",
  cronRailFailed: "操作失败，请重试",
  cronRailDisabled: "已停用",
  cronRailDone: "已执行",
  cronKindRepeat: "重复",
  cronKindOnce: "一次性",
  cronKindManual: "手动",
} as const;

export type RailsScheduledI18nKey = keyof typeof railsScheduledZh;

export const railsScheduledEn: Record<RailsScheduledI18nKey, string> = {
  cronRailTitle: "{n} automation(s) in the original chat",
  cronRailAct: "Review",
  cronRailMove: "Move here",
  cronRailCopy: "Copy here",
  cronRailKeep: "Keep as is",
  cronRailCopyBlocked: "Includes a one-time task: copying would fire twice — use Move instead",
  cronRailRunningLeft: "{n} task(s) are running — try again later",
  cronRailLeft: "{n} task(s) still pending",
  cronRailFailed: "Failed — try again",
  cronRailDisabled: "Disabled",
  cronRailDone: "Ran",
  cronKindRepeat: "Recurring",
  cronKindOnce: "One-time",
  cronKindManual: "Manual",
};
