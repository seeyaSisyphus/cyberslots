/**
 * MCP server 名提取 — 'engine spawned' 日志结构化 mcpServers 字段的数据源。
 *
 * 背景：logger sanitize 把字符串截到 500 字符，spawn args 里 browser manifest
 * env 常占满截断、排在后面的 server 配置被切掉 —— 改在日志带结构化短字段
 * （server 名数组，必过 sanitize），排查时一眼确认注入了哪些 MCP server。
 * 纯函数无 Electron/node 依赖（对齐 mcpProjection，可单测）。
 */

import type { McpServer } from '@agentclientprotocol/sdk';

/** codex `-c mcp_servers.<name>.command/url=…` 覆盖参数 → server 名（去重保序）。
 *  名可含连字符（如 cyberslots-computer，TOML bare key 合法字符）；
 *  env/args/http_headers 等伴随键不匹配，避免重复计数。 */
export function mcpServerNamesFromCodexArgs(args: readonly string[]): string[] {
  const re = /mcp_servers\.([A-Za-z0-9_-]+)\.(?:command|url)/g;
  const names = new Set<string>();
  for (const arg of args) {
    for (const m of arg.matchAll(re)) names.add(m[1]!);
  }
  return [...names];
}

/** ACP（kimi/omp）newSession/resume/fork 注入规格 → server 名（去重保序）。 */
export function acpMcpServerNames(servers: readonly McpServer[] | undefined): string[] {
  const names = new Set<string>();
  for (const s of servers ?? []) names.add(s.name);
  return [...names];
}
