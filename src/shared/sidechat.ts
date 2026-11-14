/**
 * Sidechat（只读分支对话）共享常量。
 *
 * sidechat = 带 sidechat:true 标记的 fork 分支会话：桌面右侧 SideChatPanel /
 * 移动端 SideChatOverlay 共用同一条主进程链路。kimi/opencode 没有 read-only
 * 沙箱（plan agent 会写计划文件），靠每条消息前置硬指令软约束；codex 分支
 * 用 plan 模式硬隔离，无需此前缀。
 *
 * 两个谓词分工（guard 态刻意重叠，不得互并）：
 *  - {@link sidechatIsolation} 判**路由**：开 sidechat 时用哪种隔离（plan / guard / none）；
 *  - {@link sidechatNeedsGuard} 判**拼文**：发送侧是否在每条消息前拼 `SIDECHAT_GUARD`。
 * `none` 组（claude / dsh / omp）是已登记的隔离缺口（既不进
 * plan 也不挂 guard），收紧属行为变更，需产品裁决。
 */

import type { EngineId } from './types';

/** kimi/opencode 分支的只读护栏：逐条消息前置（不进气泡，由发送方拼接）。 */
export const SIDECHAT_GUARD =
  '【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。';

/** sidechat 的隔离形态（引擎级三态）：
 *  - `plan`：codex —— 分支以 plan 模式硬隔离；
 *  - `guard`：kimi / opencode —— 无只读沙箱，靠逐条消息前置 `SIDECHAT_GUARD` 软约束；
 *  - `none`：claude / dsh / omp / pi / antigravity / qoder —— 已登记的隔离缺口：
 *    当前行为是既不进 plan 也不挂 guard；收紧需产品裁决（本谓词只把现状显式化，
 *    不改变行为）。 */
export type SidechatIsolation = 'plan' | 'guard' | 'none';

export const SIDECHAT_ISOLATION: Record<EngineId, SidechatIsolation> = {
  codex: 'plan',
  kimi: 'guard',
  opencode: 'guard',
  claude: 'none',
  dsh: 'none',
  omp: 'none',
  pi: 'none',
  antigravity: 'none',
  qoder: 'none',
};

/** 需要文本护栏的引擎（其余引擎由 plan 模式或自身机制隔离）。 */
export function sidechatNeedsGuard(engine: string): boolean {
  return sidechatIsolation(engine) === 'guard';
}

/** 开 sidechat 时该引擎用哪种隔离（判路由）。
 *  与 {@link sidechatNeedsGuard}（判拼文）在 `guard` 态刻意重叠：前者决定走哪条
 *  链路，后者决定是否前置护栏文本。 */
export function sidechatIsolation(engine: string | undefined): SidechatIsolation {
  return engine && Object.hasOwn(SIDECHAT_ISOLATION, engine) ? SIDECHAT_ISOLATION[engine as EngineId] : 'none';
}
