/**
 * Sidechat（只读分支对话）共享常量。
 *
 * sidechat = 带 sidechat:true 标记的 fork 分支会话：桌面右侧 SideChatPanel /
 * 移动端 SideChatOverlay 共用同一条主进程链路。kimi/opencode 没有 read-only
 * 沙箱（plan agent 会写计划文件），靠每条消息前置硬指令软约束；codex 分支
 * 用 plan 模式硬隔离，无需此前缀。
 */

/** kimi/opencode 分支的只读护栏：逐条消息前置（不进气泡，由发送方拼接）。 */
export const SIDECHAT_GUARD =
  '【只读分支约束】本消息来自只读 sidechat：只允许阅读文件与回答问题，禁止一切写入/编辑/执行命令/创建计划文件等有副作用操作，也不要进入任何 Plan 工作流，直接用文字作答。';

/** 需要文本护栏的引擎（其余引擎由 plan 模式或自身机制隔离）。 */
export function sidechatNeedsGuard(engine: string): boolean {
  return engine === 'kimi' || engine === 'opencode';
}
