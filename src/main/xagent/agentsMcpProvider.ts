/**
 * agentsMcpProvider — 将 XAgentService 包装成通用 `BuiltinMcpProvider`（serverId = 'agents'）。
 *
 * 复用统一基础设施：
 *   - `McpLoopback`（loopback HTTP + token + endpoint.json）；
 *   - `buildMcpServerScript`（3_660_000ms 长调用超时预算，覆盖 agent_wait 长阻塞）；
 *   - `@shared/extensionRegistry` 的 `BUILTIN_MCP_SERVER_NAMES.agents`（`'cyberslots-agents'`）。
 *
 * 深度守卫：任何 `derivedKind` 会话（包含 `xagent` 子代理及 `raceRole`）一律不注入，硬保证 depth <= 1（I4）。
 */

import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import type { EngineId } from '@shared/types';
import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import { isCallerEngineSupportedForXAgent } from '@shared/xagentResolve';
import type { BuiltinMcpContext, BuiltinMcpProvider } from '../engine/builtinMcp';
import { MCP_CALL_BODY_MAX, McpLoopback } from '../infra/mcpLoopback';
import { buildMcpServerScript } from '../infra/mcpServerScript';
import { log } from '../log/logger';
import type { XAgentSettingsPort } from './ports';
import type { XAgentService } from './XAgentService';

export interface AgentsMcpProviderOptions {
  dir: string;
  service: XAgentService;
  settings: XAgentSettingsPort;
}

export class AgentsMcpProvider implements BuiltinMcpProvider {
  readonly id = 'agents';
  readonly hintFlag = 'agents' as const;

  private readonly mcp: McpLoopback;

  constructor(private readonly opts: AgentsMcpProviderOptions) {
    const serverName = BUILTIN_MCP_SERVER_NAMES.agents;
    const serverScript = buildMcpServerScript({
      name: serverName,
      statusUri: 'cyberslots-agents://status',
      statusName: 'CyberSlots Cross-Engine Subagent Status',
      notReadyText: `${serverName} is not running (endpoint file missing)`,
      timeoutTextPrefix: `${serverName} timed out after `,
      callTimeoutMs: 3_660_000,
    });

    this.mcp = new McpLoopback({
      dir: opts.dir,
      scope: 'xagent.call',
      manifestJson: () => opts.service.manifestJson(),
      onCall: (sessionId, name, args, meta) => opts.service.handleToolCall(sessionId, name, args, meta),
      serverName,
      serverScript,
      maxBodyBytes: Math.max(MCP_CALL_BODY_MAX, 1024 * 1024),
    });
  }

  isEnabled(ctx: BuiltinMcpContext): boolean {
    if (ctx.meta.derivedKind) return false;
    const xagentCfg = ctx.settings.xagent ?? DEFAULT_XAGENT_SETTINGS;
    if (!xagentCfg.enabled) return false;
    return isCallerEngineSupportedForXAgent(ctx.engine, 0);
  }

  acpMcpServers(sessionId: string): McpServerStdio[] {
    return [this.mcp.acpServer(sessionId)];
  }

  /** OMP host tools 进程内直调规格（免派生 CyberSlots 子进程与 loopback 回环）。 */
  ompHostMcpServers(sessionId: string): ReturnType<McpLoopback['inProcessHostServer']>[] {
    return [this.mcp.inProcessHostServer(sessionId)];
  }

  claudeMcpConfigPath(sessionId: string): string {
    return this.mcp.claudeConfigPath(sessionId, this.opts.settings.getSettings().claudeMcpConfig);
  }

  codexConfigArgs(sessionId: string): string[] {
    return this.mcp.codexArgs(sessionId);
  }

  logDegraded(engine: EngineId): void {
    log.info('xagent.call', 'engine MCP surface not wired, cyberslots-agents degraded off for this engine', { engine });
  }

  prewarm(): void {
    void this.opts.service.refreshCatalogSummary().then(() => this.mcp.ensure()).catch(() => undefined);
  }

  async releaseSession(sessionId: string): Promise<void> {
    this.mcp.forgetSession(sessionId);
  }

  async stop(): Promise<void> {
    await this.mcp.close();
  }
}
