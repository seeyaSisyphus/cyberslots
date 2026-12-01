/**
 * piMcp — 把 CyberSlots 的 MCP 来源（内置 browser/computer 工具服务 + 用户
 * MCP 注册表）归一成 Pi 的 `mcpServers` 配置形状（`docs/mcp.md`，1.6.0 与 1.4.0 同形）。
 *
 * 通道选择（为什么不是配置文件）：Pi 的配置文件只有用户全局 `~/.pi/agent/mcp.json`
 * 与项目 `.pi/mcp.json`（后者需 project trust，且会在用户仓库落文件）。两者都越过
 * 本程序「不写用户领地」的红线，故走**官方扩展 API** `pi.registerMcpServer`
 * （`docs/extensions.md#mcp-servers`：注册只对当前会话生效、不保存）。
 *
 * 暴露度：`exposure: 'direct'` —— 工具直接声明给模型（与其它引擎的 MCP 注入语义一致）。
 * `codemode`/`deferred` 会让模型先经脚本/搜索发现工具，改变既有提示词与工具名可见性。
 * **显式未覆盖**：Pi 原生的 codemode / deferred / tool_search 工具发现路径未接入
 *（用户若需要 Pi 自己的 MCP 目录，仍可在 `~/.pi/agent/mcp.json` 配置，由 Pi 直接加载）。
 *
 * 传输：Pi 支持 stdio 与 streamable HTTP；**SSE 明确不支持**（文档 `sse` 被拒），
 * 故 SSE 条目逐条跳过并留痕（绝不猜成 http —— 猜错 = 工具静默不可用）。
 */

import type { McpServerEntry } from '@shared/types';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { McpServer } from '@agentclientprotocol/sdk';

import { MCP_SCRIPT_TIMEOUT_MS } from '../../infra/mcpServerScript';
import { log } from '../../log/logger';
import type { PiMcpServerSpec } from './resolvePi';

/** Pi `mcpServers` 条目里本程序用到的字段。 */
type PiMcpConfig = Record<string, unknown>;

/** Pi builtin ACP MCP call timeout (seconds); overrides Pi's 60s default so CyberSlots' 120s approval + 30s action budget (`MCP_SCRIPT_TIMEOUT_MS`) finishes cleanly first. */
export const PI_ACP_MCP_TIMEOUT_SECONDS = Math.ceil(MCP_SCRIPT_TIMEOUT_MS / 1000) + 15;
/** Pi `cyberslots-agents` MCP call timeout (seconds); matches `AgentsMcpProvider`'s 3_660_000ms budget (up to 3600s `waitTimeoutSec`). */
export const PI_AGENTS_MCP_TIMEOUT_SECONDS = 3_660 + 15;

function acpTimeoutSeconds(server: McpServer): number {
  return server.name === BUILTIN_MCP_SERVER_NAMES.agents
    ? PI_AGENTS_MCP_TIMEOUT_SECONDS
    : PI_ACP_MCP_TIMEOUT_SECONDS;
}

function nameValuePairsToRecord(pairs: Array<{ name: string; value: string }> | undefined): Record<string, string> | undefined {
  if (!pairs?.length) return undefined;
  const out: Record<string, string> = {};
  for (const p of pairs) {
    if (!p?.name) continue;
    out[p.name] = p.value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** ACP 形态（内置工具服务 + 注册表投影的公共形状）→ Pi 配置。
 *  `type: 'sse'` 与无 command/url 的畸形条目返回 undefined（调用方留痕）。 */
export function piMcpConfigFromAcp(server: McpServer): PiMcpConfig | undefined {
  if ('type' in server && server.type === 'sse') return undefined;
  if ('type' in server && server.type === 'http') {
    const headers = nameValuePairsToRecord(server.headers);
    return { url: server.url, ...(headers ? { headers } : {}), exposure: 'direct', timeout: acpTimeoutSeconds(server) };
  }
  if ('command' in server && server.command) {
    const env = nameValuePairsToRecord(server.env);
    return {
      command: server.command,
      ...(server.args?.length ? { args: server.args } : {}),
      ...(env ? { env } : {}),
      exposure: 'direct',
      timeout: acpTimeoutSeconds(server),
    };
  }
  return undefined;
}

/** 用户 MCP 注册表 → Pi 配置（只收 `engines.pi === true` 且非 builtin 的条目）。
 *  builtin 条目由内置工具服务链路（BrowserService/ComputerService）
 *  单独产出，注册表层不重复投影（与其它引擎同口径）。 */
export function piMcpServersFromRegistry(entries: McpServerEntry[]): PiMcpServerSpec[] {
  const out: PiMcpServerSpec[] = [];
  for (const entry of entries) {
    if (entry.builtin) continue;
    if (entry.engines?.pi !== true) continue;
    const t = entry.transport;
    let config: PiMcpConfig | undefined;
    if (t.type === 'stdio') {
      const env = Object.keys(t.env ?? {}).length ? { ...t.env } : undefined;
      config = { command: t.command, ...(t.args?.length ? { args: t.args } : {}), ...(env ? { env } : {}), exposure: 'direct' };
    } else if (t.type === 'streamableHttp') {
      const headers = Object.keys(t.headers ?? {}).length ? { ...t.headers } : undefined;
      config = { url: t.url, ...(headers ? { headers } : {}), exposure: 'direct' };
    } else if (t.type === 'sse') {
      // Pi 不支持旧 SSE 传输（mcp.md 明示 `sse` 被拒）：跳过并留痕，不猜成 http。
      log.warn('extension.mcp', 'mcp server uses unsupported sse transport for pi, skipped', { name: entry.name });
      continue;
    }
    if (config) out.push({ name: entry.name, config });
  }
  return out;
}

/** 合并多来源（内置 + 注册表）：同名后者覆盖前者（与 Pi 的「同名注册替换」一致）。 */
export function mergePiMcpServers(...lists: PiMcpServerSpec[][]): PiMcpServerSpec[] {
  const byName = new Map<string, PiMcpServerSpec>();
  for (const list of lists) for (const spec of list) byName.set(spec.name, spec);
  return [...byName.values()];
}
