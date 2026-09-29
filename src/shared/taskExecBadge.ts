/**
 * taskExecBadge — 子代理任务卡「执行态微标」的唯一判据（双端共用纯逻辑）。
 *
 * 用户裁定（2026-09-22，词面于 2026-09-24 收窄）的三态：
 *   · `bg-running`  「后台」：确实在引擎侧后台跑着，且本应用能收到它的终态。
 *                   **「运行中」不写进词面** —— 该标只在运行期出现，而运行态已由卡头
 *                   星轨公转 + 底缘 card-sweep 动效承载（badge 可见 ⟹ `active && !wait`
 *                   ⟹ 动效必然在跑），文案再写一遍是冗余（用户 2026-09-24 指出）；
 *   · `bg-detached` 「已派发 · 不再跟踪」：引擎没有逐任务终态事件 —— 本应用只能确认
 *                   派发成功，**绝不能让这张卡看起来「会等到结果」**；
 *   · `none`        其余（前台卡 / 等待卡 / **已结束的卡**）。
 *
 * 「结束后一律清标、不留痕」是刻意裁定：同一个词面只换颜色会让人读成「还在跑」
 * （与「≈ 推断值绝不与权威值同形」同一条纪律）。所以判据里 phase 是硬条件。
 *
 * 为什么判据必须在这儿：桌面与手机各写一份 if 必然分叉（模型徽标的 ≈ 前缀就是这么漂的）。
 * 移动端经 `mobile/vite.config.ts` 的 `@shared` 别名复用本文件同一份源码。
 */

/** 卡生命周期：渲染层用自身 status 归约（in_progress/pending = running，其余 = settled）。 */
export type TaskExecPhase = 'running' | 'settled';

/** 微标形态。 */
export type TaskExecBadgeKind = 'bg-running' | 'bg-detached' | 'none';

/** 入参：各端把自己的视图字段归一到这里（桌面 `content.bgWait` / 手机 `task.wait` 都归一为 wait）。 */
export interface TaskExecBadgeView {
  /** 跨回合后台运行（源 `ToolCallContent.background`）。 */
  background?: boolean;
  /** 跟踪能力（源 `ToolCallContent.bgTracking`）：detached = 引擎无逐任务终态事件。 */
  tracking?: 'live' | 'detached';
  /** 后台任务**等待卡**（源 `bgWait` / `TaskCardView.wait`）—— 这张卡是「等」不是「跑」。 */
  wait?: boolean;
}

/**
 * 微标判据（唯一实现）。优先级：等待卡 → 结束态 → 后台运行中 → 无终态通道。
 * 注意 `background` 与 `bgTracking` 取值互斥：后台运行中的卡必然可跟踪（缺省 live），
 * 无终态通道的卡不打 `background`（否则会被 turn.ended 兜底错误豁免）。
 */
export function taskExecBadge(view: TaskExecBadgeView | undefined | null, phase: TaskExecPhase): TaskExecBadgeKind {
  if (!view || view.wait === true) return 'none';
  if (phase !== 'running') return 'none';
  if (view.background === true) return 'bg-running';
  if (view.tracking === 'detached') return 'bg-detached';
  return 'none';
}

/** 微标文案键（各端字典同名键；`none` 无文案）。 */
export const TASK_EXEC_BADGE_KEYS = {
  'bg-running': { label: 'subagentBackground', tip: 'subagentBackgroundTip' },
  'bg-detached': { label: 'subagentDetached', tip: 'subagentDetachedTip' },
} as const;
