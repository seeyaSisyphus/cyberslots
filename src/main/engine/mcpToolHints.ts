/**
 * mcpToolHints — browser/computer use MCP 工具注入面相关的两段一次性文案组装：
 *  ① 无注入面通道的降级系统提示（推会话消息流，用户可见）；
 *  ② 注入成功会话的工具使用提示（追加 contextSeed，发给引擎）。
 * 纯函数、无 electron 依赖，SessionManager.buildAdapter 的各注入/降级分支调用。
 */

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { L } from '../i18n';

/** 无 MCP 注入面的降级通道（kimi-KAP 单列：关掉 kimiPreferKap 回 ACP 即可恢复注入）。 */
export type McpDegradedChannel = 'kimi-kap' | 'opencode' | 'antigravity';

/** 降级系统提示（zh/en 随当前界面语言）。 */
export function mcpDegradedNotice(channel: McpDegradedChannel): string {
  if (channel === 'kimi-kap') {
    return L(
      '本会话 kimi 走 KAP 通道，暂无 MCP 注入面，browser/computer use 工具不可用（已降级）。关闭设置里的 kimiPreferKap 走 ACP 通道可使用。',
      'This session runs kimi over the KAP channel, which has no MCP injection surface yet — browser/computer use tools are unavailable (degraded). Turn off kimiPreferKap in Settings to use the ACP channel.',
    );
  }
  return L(
    `本会话引擎（${channel}）无 MCP 注入面，browser/computer use 工具不可用（已降级）。换 claude / codex / kimi / omp 会话可使用这些工具。`,
    `This session's engine (${channel}) has no MCP injection surface — browser/computer use tools are unavailable (degraded). Use a claude / codex / kimi / omp session for these tools.`,
  );
}

/** 注入成功会话的 contextSeed 工具使用提示；按实际注入列出 MCP server。
 *  两者均未注入返回空串（调用方据此跳过，不往 contextSeed 追加空提示）。 */
export function mcpInjectedToolHint(tools: { browser: boolean; computer: boolean }): string {
  const names: string[] = [];
  if (tools.browser) names.push(`browser use（${BUILTIN_MCP_SERVER_NAMES.browser}）`);
  if (tools.computer) names.push(`computer use（${BUILTIN_MCP_SERVER_NAMES.computer}）`);
  if (names.length === 0) return '';
  const list = names.join(' / ');
  // 可直接试调的工具名锚点（codex/claude 统一 mcp__<server>__<tool> 命名）+ 反探测
  // 声明：codex 会话曾以 list_mcp_resources 为空 + 按错名查找误判「无工具」停摆。
  const probes: string[] = [];
  if (tools.computer) probes.push(`mcp__${BUILTIN_MCP_SERVER_NAMES.computer}__screenshot`);
  if (tools.browser) probes.push(`mcp__${BUILTIN_MCP_SERVER_NAMES.browser}__navigate_page`);
  const probe = probes.join(' / ');
  return L(
    `【工具提示】本会话已注入 ${list} MCP 工具。凡浏览器/桌面操作任务必须优先使用这些 MCP 工具；禁止用 shell/命令行/PowerShell 绕行（绕行不受用户审批管控）。写动作触发审批弹窗属正常流程。工具名形如 ${probe}；确认工具是否存在请直接试调一次，不要用 list_mcp_resources 探测判定（resources 清单与 tools 无关，探测为空不代表工具缺失）。`,
    `[Tool notice] This session has ${list} MCP tools injected. For any browser/desktop operation task, always prefer these MCP tools; do NOT route around them via shell/command line/PowerShell (bypassing escapes user approval). A write action triggering an approval prompt is part of the normal flow. Tool names look like ${probe}. To verify a tool exists, just call it once — do NOT judge by list_mcp_resources (resources are unrelated to tools; an empty probe does NOT mean the tools are missing).`,
  );
}
