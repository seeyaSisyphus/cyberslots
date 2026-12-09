/**
 * sessionsMcpProvider — 将 SessionLinkService 包装为通用 `BuiltinMcpProvider`（serverId = 'sessions'）。
 *
 * 复用统一基础设施：
 *   - `McpLoopback`（loopback HTTP + token + endpoint.json）；
 *   - `buildMcpServerScript`（60_000ms 调用超时，足够覆盖读切片与异步派发）；
 *   - `@shared/extensionRegistry` 的 `BUILTIN_MCP_SERVER_NAMES.sessions`（`'cyberslots-sessions'`）；
 *   - `@shared/sessionLink` 的 `isSessionLinkMcpCapable`（基于 `MCP_TOOL_SUPPORT`，零引擎字面量硬编码）。
 */

import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import {
  DEFAULT_SESSION_LINK_SETTINGS,
  isSessionHiddenFromLinkCatalog,
  isSessionLinkMcpCapable,
} from '@shared/sessionLink';
import type { EngineId } from '@shared/types';
import type { BuiltinMcpContext, BuiltinMcpProvider } from '../engine/builtinMcp';
import { MCP_CALL_BODY_MAX, McpLoopback } from '../infra/mcpLoopback';
import { buildMcpServerScript } from '../infra/mcpServerScript';
import { log } from '../log/logger';
import type { SessionLinkSettingsPort } from './ports';
import type { SessionLinkService } from './SessionLinkService';

export interface SessionsMcpProviderOptions {
  dir: string;
  service: SessionLinkService;
  settings: SessionLinkSettingsPort;
}

export class SessionsMcpProvider implements BuiltinMcpProvider {
  readonly id = 'sessions';
  readonly hintFlag = 'sessions' as const;

  private readonly mcp: McpLoopback;

  constructor(private readonly opts: SessionsMcpProviderOptions) {
    const serverName = BUILTIN_MCP_SERVER_NAMES.sessions;
    const serverScript = buildMcpServerScript({
      name: serverName,
      statusUri: 'cyberslots-sessions://status',
      statusName: 'CyberSlots Cross-Session Link Status',
      notReadyText: `${serverName} is not running (endpoint file missing)`,
      timeoutTextPrefix: `${serverName} timed out after `,
      callTimeoutMs: 60_000,
    });

    this.mcp = new McpLoopback({
      dir: opts.dir,
      scope: 'sessionLink',
      manifestJson: () => opts.service.manifestJson(),
      onCall: (sessionId, name, args, meta) => opts.service.handleToolCall(sessionId, name, args, meta),
      serverName,
      serverScript,
      maxBodyBytes: Math.max(MCP_CALL_BODY_MAX, 512 * 1024),
    });
  }

  isEnabled(ctx: BuiltinMcpContext): boolean {
    if (ctx.meta.archived || isSessionHiddenFromLinkCatalog(ctx.meta)) return false;
    const cfg = ctx.settings.sessionLink ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!cfg.enabled || !cfg.mcpToolsEnabled) return false;
    return isSessionLinkMcpCapable(ctx.engine);
  }

  acpMcpServers(sessionId: string): McpServerStdio[] {
    return [this.mcp.acpServer(sessionId)];
  }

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
    log.info('sessionLink', 'engine MCP surface not wired, cyberslots-sessions degraded off for this engine', {
      engine,
    });
  }

  prewarm(): void {
    void this.mcp.ensure().catch(() => undefined);
  }

  turnEnded(sessionId: string): void {
    this.opts.service.onTurnEnded(sessionId);
  }

  async releaseSession(sessionId: string): Promise<void> {
    this.mcp.forgetSession(sessionId);
  }

  async stop(): Promise<void> {
    await this.mcp.close();
  }
}
