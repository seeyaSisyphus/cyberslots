/**
 * mcpToolName — 跨引擎 MCP 工具名归一化与解析。
 *
 * 不同引擎对注入的 MCP 工具名会做不同的命名重写：
 *   - Claude / Codex / Pi / Qoder：`mcp__cyberslots-agents__agent_spawn`
 *     或将 `-` 转为 `_`：`mcp__cyberslots_agents__agent_spawn`
 *   - Antigravity / 部分 ACP：`mcp__cyberslots_agents_agent_spawn`、
 *     `mcp:cyberslots-agents:agent_spawn`、`cyberslots-agents/agent_spawn`
 *   - omp host tools：裸工具名 `agent_spawn`
 *
 * 本模块提供统一解析入口，避免主进程、XAgent、UI 等各处重复写正则。
 */

export const XAGENT_TOOL_NAMES = [
  'agent_spawn',
  'agent_wait',
  'agent_send',
  'agent_resume',
  'agent_retask',
  'agent_cancel',
  'agent_status',
] as const;

export type XAgentToolName = (typeof XAGENT_TOOL_NAMES)[number];

const XAGENT_TOOL_SET: ReadonlySet<string> = new Set(XAGENT_TOOL_NAMES);

export interface ParsedMcpToolName {
  server?: string;
  tool: string;
}

const BUILTIN_SERVER_PREFIX = /^(cyberslots[-_](?:agents|browser|computer))$/i;
const MCP_RUN_PREFIX_RE = /^(?:mcp__|mcp_|mcp:|cyberslots[-_](?:agents|browser|computer)[:/._])/i;

export function isBuiltinAgentsServerName(server: string | undefined): boolean {
  if (!server) return false;
  const normalized = server.toLowerCase().replace(/_/g, '-');
  return normalized === 'cyberslots-agents';
}

export function isBuiltinMcpTool(rawName: string | undefined): boolean {
  const parsed = parseMcpToolName(rawName);
  return parsed?.server !== undefined && BUILTIN_SERVER_PREFIX.test(parsed.server);
}

export function isXAgentToolName(tool: string | undefined): tool is XAgentToolName {
  return tool !== undefined && XAGENT_TOOL_SET.has(tool.toLowerCase());
}

/**
 * 从各引擎格式的 MCP 工具名中拆出 `{ server?, tool }`（保留 `tool` 原始小写形式）。
 * 若既不是 `mcp__...` 形态也不是已知 xagent/builtin 形态，返回 undefined。
 */
export function parseMcpToolName(rawName: string | undefined): ParsedMcpToolName | undefined {
  const trimmed = rawName?.trim();
  if (!trimmed) return undefined;
  let name = trimmed.replace(/^xd:\/\//i, '');
  // Antigravity ACP 常在展示工具名前拼 `"Run "`（如 `"Run mcp_cyberslots-agents_agent_wait"`），
  // 仅当后续片段明确为 MCP 前缀/内置服务器名时才剥除，避免误伤 `"Run npm test"` 等命令标题。
  const runMatch = /^run\s+(.+)$/i.exec(name);
  if (runMatch?.[1] && MCP_RUN_PREFIX_RE.test(runMatch[1])) {
    name = runMatch[1];
  }

  // 1. Standard `mcp__<server>__<tool>` (handles `xd://mcp__cyberslots-agents__agent_spawn` too)
  const dbl = /^mcp__(.+?)__(.+)$/.exec(name);
  if (dbl && dbl[1] && dbl[2]) {
    return { server: dbl[1], tool: dbl[2] };
  }

  // 2. Colon form `mcp:<server>:<tool>`
  const colon = /^mcp:([^:]+):(.+)$/.exec(name);
  if (colon && colon[1] && colon[2]) {
    return { server: colon[1], tool: colon[2] };
  }

  // 3. Flattened builtin prefix `mcp__cyberslots_agents_agent_spawn` or `mcp_cyberslots-agents_agent_spawn`
  const flatBuiltin = /^mcp__?(cyberslots[-_](?:agents|browser|computer))_(.+)$/i.exec(name);
  if (flatBuiltin && flatBuiltin[1] && flatBuiltin[2] && BUILTIN_SERVER_PREFIX.test(flatBuiltin[1])) {
    return { server: flatBuiltin[1], tool: flatBuiltin[2] };
  }

  // 4. Single-underscore MCP prefix `mcp_<server>_<tool>` (e.g. Antigravity ACP external MCP)
  const single = /^mcp_([a-z0-9][a-z0-9-]*)_(.+)$/i.exec(name);
  if (single && single[1] && single[2]) {
    return { server: single[1], tool: single[2] };
  }

  // 5. Direct builtin server prefix: `cyberslots-agents/agent_spawn`, `cyberslots-agents.agent_wait`, `cyberslots-agents_agent_send`
  const directServer = /^(cyberslots[-_](?:agents|browser|computer))[:/._](.+)$/i.exec(name);
  if (directServer && directServer[1] && directServer[2]) {
    return { server: directServer[1], tool: directServer[2] };
  }

  // 6. Bare xagent tool name (e.g. omp host tools)
  const lower = name.toLowerCase();
  if (XAGENT_TOOL_SET.has(lower)) {
    return { server: 'cyberslots-agents', tool: lower };
  }

  return undefined;
}

/**
 * 若工具名属于内置 `cyberslots-agents` 的 7 个工具之一，返回其规范工具名；否则返回 undefined。
 */
export function extractXAgentToolName(rawName: string | undefined): XAgentToolName | undefined {
  const parsed = parseMcpToolName(rawName);
  if (!parsed) return undefined;
  if (parsed.server && !isBuiltinAgentsServerName(parsed.server)) return undefined;
  const lower = parsed.tool.toLowerCase();
  return isXAgentToolName(lower) ? lower : undefined;
}

/**
 * 从 MCP 工具名中提取适合人类阅读的简短名称（去 `mcp__server__` 前缀并将 `_` 转空格）。
 */
export function readableMcpToolName(rawName: string | undefined): string | undefined {
  const parsed = parseMcpToolName(rawName);
  if (!parsed) return rawName?.trim() || undefined;
  return parsed.tool.replace(/_/g, ' ');
}
