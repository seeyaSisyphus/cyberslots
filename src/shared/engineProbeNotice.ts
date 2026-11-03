/**
 * engineProbeNotice — 引擎内部「工具面状态回显」公告的识别判据（纯函数，单一真源）。
 *
 * 背景（2026-11-03 用户报障）：omp 的 `tools.xdevNotices`（type boolean，默认 true，
 * 用户未设过）会在 MCP / 扩展工具每次挂载或卸载时推一条
 * `xd://: mounted mcp__chrome_devtools_click, …` 的纯状态回显。适配器**每次重建**
 * （含 idle-sweep 挂起后的恢复）都会重新连 MCP、再发一次 —— 旧实现无条件透传成
 * `system.notice` 并落库，于是同一条公告按恢复次数线性堆在会话流第 0 条（实测
 * 单会话 10 份、全库 46 份跨 14 个会话，文本逐字节相同）。
 *
 * 它描述的是**引擎进程内部的工具面现状**，不是「这个会话里发生过的事」：翻旧对话
 * 时没有任何意义，用户首屏却只能看到 32 个工具名撑满 13 行灰字。故按契约 306
 * 「瞬态 UI 反馈禁持久化」处理，两处共用本判据（主进程 `messageStore` 的折叠是
 * 唯一持久化入口，适配器仍照实上报、不在引擎层做专属过滤）：
 *   1. `@shared/messageFold` 的 `system.notice` 分支 —— 任何引擎重发都不落消息库；
 *   2. `@shared/legacyNotes.isLegacyStrippedNote` —— 加载期 / 搜索面剥离历史残留。
 *
 * 判据纪律（契约 306）：只认**精确前缀**，绝不放松成子串匹配 —— 用户正文里引用
 * `xd://: mounted …` 这一句（例如让模型排查它）必须原样保留。
 *
 * 前缀取自 omp 的 wire 原文（`Show an \`xd://: mounted …\` notice when MCP or
 * extension tools are mounted or unmounted.`）；只取 mounted / unmounted 两态，
 * 不扩大到整个 `xd://:` 家族（`xd://propose` 等属审批面，另有通道）。
 */

const ENGINE_PROBE_NOTICE_PREFIXES = ['xd://: mounted ', 'xd://: unmounted '] as const;

/** 是否为引擎内部工具面状态回显公告（omp `tools.xdevNotices` 产物）。 */
export function isEngineProbeNotice(text: string): boolean {
  const t = text.trimStart();
  // 裸前缀（空工具清单）也命中：真实 wire 带工具名列表，但判据不该依赖列表非空。
  return ENGINE_PROBE_NOTICE_PREFIXES.some((p) => t.startsWith(p) || t.trimEnd() === p.trimEnd());
}
