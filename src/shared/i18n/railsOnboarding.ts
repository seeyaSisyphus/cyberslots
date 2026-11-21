/**
 * Goal 弹窗与上下文超窗行条共享词条（桌面 onboarding / 手机共用）
 *
 * 唯一真源（契约 206 · 纯数据、遵守 check-reuse R2）。
 */
export const railsOnboardingZh = {
  goalDetailTitle: "目标内容",
  goalPause: "暂停",
  goalResume: "继续",
  goalEdit: "编辑",
  goalDelete: "清除目标",
  goalDeleteTitle: "清除 Goal",
  goalDeleteBody: "清除后引擎不再按此目标自动续跑；当前正在执行的回合不受影响，会照常跑完。对话内容保留。",
  goalDeleteStopAlso: "同时停止当前正在执行的回合",
  goalDeleteConfirm: "清除",
  sentAsGoal: "已作为 Goal 发送",
  ctxOverflowRail: "上下文占用 {used} 已超出当前模型窗口 {size}，继续使用可能报错",
  ctxOverflowCompact: "立即压缩",
  ctxOverflowSwitch: "换大模型",
  ctxOverflowCompacting: "压缩中…",
  ctxOverflowCompactHint: "压缩当前会话上下文，释放占用",
  ctxOverflowDismissHint: "隐藏这条提示（超窗状态解除后再次超出会重新提示）",
} as const;

export type RailsOnboardingI18nKey = keyof typeof railsOnboardingZh;

export const railsOnboardingEn: Record<RailsOnboardingI18nKey, string> = {
  goalDetailTitle: "Goal Details",
  goalPause: "Pause",
  goalResume: "Resume",
  goalEdit: "Edit",
  goalDelete: "Clear goal",
  goalDeleteTitle: "Clear goal",
  goalDeleteBody: "The engine will stop auto-continuing toward this goal. The currently running turn is unaffected and will finish. Messages are kept.",
  goalDeleteStopAlso: "Also stop the currently running turn",
  goalDeleteConfirm: "Clear",
  sentAsGoal: "Sent as goal",
  ctxOverflowRail: "Context ({used}) exceeds the current model window ({size}) — compact before continuing",
  ctxOverflowCompact: "Compact",
  ctxOverflowSwitch: "Switch model",
  ctxOverflowCompacting: "Compacting…",
  ctxOverflowCompactHint: "Compact this conversation to free context",
  ctxOverflowDismissHint: "Hide this notice (reappears if context exceeds the window again)",
};
