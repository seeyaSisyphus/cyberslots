/**
 * mcpToolHints — browser/computer use MCP 工具注入成功会话的一次性文案组装：
 *  追加 contextSeed 的工具使用提示（发给引擎）。
 * 纯函数、无 electron 依赖，SessionManager.buildAdapter 的注入分支调用。
 *
 * 注：无注入面通道（kimi-KAP / opencode）不再往会话消息流推
 *  降级系统提示；可见说明改由渲染层「+」菜单置灰 + 悬浮提示承载
 *  （Composer.AddMenu 与渲染层 i18n 的 mcpToolUnsupportedHint）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';

import type { CodexConfigSnapshot } from '@shared/types';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { L } from '../i18n';
import { tomlScalar } from '../extension/mcpProjection';

/** codex `-c developer_instructions=` 覆盖参数：把工具使用提示注入 codex 会话
 *  developer 消息（codex 0.146 Settings 顶层字符串字段，二进制 string 实证；
 *  无 CLI --system-prompt flag，唯一 system 注入面是配置覆盖）。AGENTS.md 是
 *  codex 独立通道（repo memory），不受本字段影响。
 *  -c 覆盖是替换语义：用户 config.toml 已配 developer_instructions 时前缀合并
 *  （用户值优先，不丢用户内容）；hint 为空返回 []；config.toml 读取/解析失败
 *  降级为仅注入 hint（不阻塞引擎启动）。 */
export function codexDeveloperInstructionsArgs(codexCfg: CodexConfigSnapshot, hint: string): string[] {
  if (!hint) return [];
  let merged = hint;
  try {
    const configPath = join(codexCfg.home, 'config.toml');
    if (existsSync(configPath)) {
      const doc = parse(readFileSync(configPath, 'utf8'));
      const existing = (doc as Record<string, unknown>).developer_instructions;
      if (typeof existing === 'string' && existing.trim().length > 0) {
        merged = `${existing}\n\n${hint}`;
      }
    }
  } catch {
    // 读取/解析失败：降级为仅注入 hint，不阻塞。
  }
  return ['-c', `developer_instructions=${tomlScalar(merged)}`];
}

export interface McpToolHintFlags {
  browser?: boolean;
  computer?: boolean;
  agents?: boolean;
}

/** 注入成功会话的 contextSeed 工具使用提示；按实际注入列出 MCP server。
 *  均未注入返回空串（调用方据此跳过，不往 contextSeed 追加空提示）。 */
export function mcpInjectedToolHint(tools: McpToolHintFlags): string {
  const parts: string[] = [];
  const names: string[] = [];
  if (tools.browser) names.push(`browser use（${BUILTIN_MCP_SERVER_NAMES.browser}）`);
  if (tools.computer) names.push(`computer use（${BUILTIN_MCP_SERVER_NAMES.computer}）`);
  if (names.length > 0) {
    const list = names.join(' / ');
    // 工具名锚点（codex/claude 统一 mcp__<server>__<tool> 命名）+ 反探测声明：
    // codex 会话曾以 list_mcp_resources 为空 + 按错名查找误判「无工具」停摆。
    // 但不鼓励「试调一次」——探测性调用（如空 URL 的 navigate_page）会拉起
    // 空白 Chrome 后无后续动作。改为声明工具已由系统注入，等真实任务再调用。
    const probes: string[] = [];
    if (tools.computer) probes.push(`mcp__${BUILTIN_MCP_SERVER_NAMES.computer}__screenshot`);
    if (tools.browser) probes.push(`mcp__${BUILTIN_MCP_SERVER_NAMES.browser}__navigate_page`);
    const probe = probes.join(' / ');
    parts.push(
      L(
        `【工具提示】本会话已注入 ${list} MCP 工具。凡浏览器/桌面操作任务必须优先使用这些 MCP 工具；禁止用 shell/命令行/PowerShell 绕行（绕行不受用户审批管控）。写动作触发审批弹窗属正常流程。工具名形如 ${probe}。工具已由系统注入确认可用，无需主动探测；收到明确的浏览/桌面任务后再调用对应工具。不要用 list_mcp_resources 判定工具是否存在（resources 清单与 tools 无关）。`,
        `[Tool notice] This session has ${list} MCP tools injected. For any browser/desktop operation task, always prefer these MCP tools; do NOT route around them via shell/command line/PowerShell (bypassing escapes user approval). A write action triggering an approval prompt is part of the normal flow. Tool names look like ${probe}. Tools are confirmed available by the system — do NOT probe them speculatively; call the appropriate tool only when you have a concrete browser/desktop task. Do NOT use list_mcp_resources to judge tool existence (resources are unrelated to tools).`,
      ),
    );
  }
  if (tools.agents) {
    const srv = BUILTIN_MCP_SERVER_NAMES.agents;
    parts.push(
      L(
        `【跨引擎子代理提示】本会话已注入 ${srv} MCP 工具（mcp__${srv}__agent_spawn / agent_wait / agent_status / agent_send / agent_cancel）。需要把独立子任务委派给其他 AI 引擎或模型协同完成时，先调 agent_status（不传 task_id）查看当前可用引擎与模型，再调 agent_spawn 异步派单，并用 agent_wait / agent_send / agent_cancel 管理生命周期；若单次 agent_wait 可能耗时较长，建议传 timeout_sec <= 120 分段等待或依托完成后自动回传，避免触发宿主单次 MCP 调用超时。日常小任务无需委派。不要用 list_mcp_resources 判定工具是否存在。`,
        `[Cross-engine subagent notice] This session has ${srv} MCP tools injected (mcp__${srv}__agent_spawn / agent_wait / agent_status / agent_send / agent_cancel). When delegating an independent subtask to another AI engine or model, call agent_status (without task_id) first to inspect available engines and models, then call agent_spawn to dispatch asynchronously and manage it with agent_wait / agent_send / agent_cancel. For longer runs, pass timeout_sec <= 120 per agent_wait call (or rely on automatic return) so caller MCP call timeouts are not exceeded. Do not delegate trivial tasks. Do NOT use list_mcp_resources to judge tool existence.`,
      ),
    );
  }
  return parts.join('\n\n');
}
