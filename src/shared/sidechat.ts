/**
 * Sidechat（右侧 / 移动端临时分支对话）共享常量。
 *
 * sidechat = 带 sidechat:true 标记的 fork 分支会话：桌面右侧 SideChatPanel /
 * 移动端 SideChatOverlay 共用同一条主进程链路。各引擎统一取消只读隔离（全部为
 * `none`，继承父会话权限并可在输入框独立切换权限档），不再强行切进 plan 模式或
 * 拼接只读提示词。
 *
 * `SIDECHAT_GUARD` 保留用于历史消息加载期剥离旧版已落盘的护栏前缀（契约 309）；
 * 两个谓词分工仍保持独立：
 *  - {@link sidechatIsolation} 判**路由**：开 sidechat 时用哪种隔离（当前全引擎 `none`）；
 *  - {@link sidechatNeedsGuard} 判**拼文**：发送侧是否在每条消息前拼 `SIDECHAT_GUARD`（当前全引擎 `false`）。
 */

import { mapEngineManifests } from './engines';
import type { EngineId, EngineMap } from './types';

/** 历史版本 kimi/opencode 分支的只读护栏文案：当前不再注入，仅保留供历史落盘消息加载期剥离。 */
export const SIDECHAT_GUARD =
  '【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。';

/** sidechat 的隔离形态（引擎级三态，当前全引擎统一为 `none`）：
 *  - `plan`：分支以 plan 模式硬隔离；
 *  - `guard`：逐条消息前置 `SIDECHAT_GUARD` 软约束；
 *  - `none`：无只读隔离（继承父会话权限，用户可在分支输入框内自行切换权限档）。 */
export type SidechatIsolation = 'plan' | 'guard' | 'none';

export const SIDECHAT_ISOLATION: EngineMap<SidechatIsolation> = mapEngineManifests((m) => m.sidechatIsolation);

/** 需要文本护栏的引擎（当前全引擎为 false）。 */
export function sidechatNeedsGuard(engine: string): boolean {
  return sidechatIsolation(engine) === 'guard';
}

/** 开 sidechat 时该引擎用哪种隔离（判路由）。
 *  与 {@link sidechatNeedsGuard}（判拼文）在 `guard` 态刻意重叠：前者决定走哪条
 *  链路，后者决定是否前置护栏文本。 */
export function sidechatIsolation(engine: string | undefined): SidechatIsolation {
  return engine && Object.hasOwn(SIDECHAT_ISOLATION, engine) ? SIDECHAT_ISOLATION[engine as EngineId] : 'none';
}
