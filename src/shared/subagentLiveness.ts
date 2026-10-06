/**
 * subagentLiveness — 子代理任务卡「是否还活着」的唯一判据（双端共用纯逻辑）。
 *
 * 为什么存在（2026-10-04 用户报障「omp 子代理卡死没响应」）：卡头星轨公转与底缘
 * `card-sweep` 只表达「卡处于运行态」，**与子代理实际有没有在推进无关** —— 引擎侧
 * 死了/卡住了它照转不误；而 omp 经 ACP 只发一次 `Running background task X...` 回执，
 * 之后整段静默，用户看到的是一行永不变的文字。实测同一子代理 19 分钟跑了 38 轮、单轮
 * 思考最长 104s：它没卡，但界面无法证明这一点。
 *
 * 信号源是**子代理自己的转写文件的真实写入**（主进程 `omp/subagentTail` 采集），
 * 本模块只做判据，不碰 IO：
 *   · `phase`：最后一次写入后在等什么 —— `starting`（尚无任何写入）/ `model`（等模型
 *     响应，最后一行是 toolResult 或用户任务书）/ `tool`（有未收结果的工具调用）。
 *   · `quiet`：距最后一次写入超过 `SUBAGENT_QUIET_AFTER_MS`。阈值刻意取 5 分钟：
 *     单轮 max 思考的实测上限是 104s，取小了会把「正在长思考」误报成静默。
 *
 * 口径（与契约 212 同源纪律）：**绝不下「已死」结论** —— 本应用只知道「多久没写入」，
 * 不知道进程是不是真的死了（真死由引擎进程退出扫卡处理）。所以静默态只如实陈述
 * 「已静默 N」，不换红、不加新徽标（212 规定执行态微标只有三态）。
 *
 * 钟差：桌面渲染进程与主进程同机，直接用 `at` 绝对时刻；手机端与桌面**非 NTP 对齐**
 * （契约 44），投影层在下发时把 `at` 折算成 `idleMs`（主进程时钟下的「已静默毫秒」），
 * 手机端按**收帧时刻**起算本地流逝 —— 两端都不裸减对方的时钟。
 */

/** 最后一次写入后子代理在等什么。 */
export type SubagentPhase = 'starting' | 'model' | 'tool';

/** 子代理活动快照（`ToolCallContent.progress.activity`，主进程采集器产出）。 */
export interface SubagentActivity {
  /** 最后一次真实写入的时刻（epoch ms，主进程时钟）。 */
  at: number;
  phase: SubagentPhase;
  /** `phase === 'tool'` 时最近一个未收结果的工具名。 */
  tool?: string;
}

/** 手机端投影：`at` 折算成「投影时刻的已静默毫秒」（见文件头「钟差」）。 */
export interface RemoteSubagentActivity {
  idleMs: number;
  phase: SubagentPhase;
  tool?: string;
}

/** 静默判据阈值（ms）。见文件头：高于实测单轮 max 思考上限（104s）的安全余量。 */
export const SUBAGENT_QUIET_AFTER_MS = 5 * 60_000;

/** `active` = 近期有写入；`quiet` = 已静默超过阈值（只陈述事实，不代表已死）。 */
export type SubagentLiveness = 'active' | 'quiet';

export function subagentLiveness(idleMs: number): SubagentLiveness {
  return idleMs >= SUBAGENT_QUIET_AFTER_MS ? 'quiet' : 'active';
}

/** 桌面端：绝对时刻 → 已静默毫秒（负值归零，防本机时钟回拨）。 */
export function subagentIdleMs(activity: Pick<SubagentActivity, 'at'>, now: number): number {
  return Math.max(0, now - activity.at);
}

/** 投影层：主进程活动快照 → 手机端视图（在**主进程时钟**下折算，手机端不见 `at`）。 */
export function toRemoteSubagentActivity(activity: SubagentActivity, now: number): RemoteSubagentActivity {
  return {
    idleMs: subagentIdleMs(activity, now),
    phase: activity.phase,
    ...(activity.tool ? { tool: activity.tool } : {}),
  };
}

/** 手机端：收帧时刻起算本地流逝（`receivedAt` = 本端观察到该 `idleMs` 的本地时刻）。 */
export function remoteIdleMs(view: Pick<RemoteSubagentActivity, 'idleMs'>, receivedAt: number, now: number): number {
  return view.idleMs + Math.max(0, now - receivedAt);
}

/** 文案键（各端字典同名键；与 `taskExecBadge` 的 TASK_EXEC_BADGE_KEYS 同款约定）。 */
export const SUBAGENT_LIVENESS_KEYS = {
  starting: 'subagentPhaseStarting',
  model: 'subagentPhaseModel',
  tool: 'subagentPhaseTool',
  quiet: 'subagentQuiet',
} as const;

/** 当前应展示的文案键：静默压过阶段（静默时「等模型」已不是有信息量的说法）。 */
export function subagentLivenessKey(
  phase: SubagentPhase,
  liveness: SubagentLiveness,
): (typeof SUBAGENT_LIVENESS_KEYS)[keyof typeof SUBAGENT_LIVENESS_KEYS] {
  return liveness === 'quiet' ? SUBAGENT_LIVENESS_KEYS.quiet : SUBAGENT_LIVENESS_KEYS[phase];
}
