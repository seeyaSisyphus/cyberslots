import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServer, McpServerStdio } from '@agentclientprotocol/sdk';

import type { AppSettings, EngineId, McpServerEntry, SessionMeta } from '@shared/types';

import { mergeMcpServerMaps, registryAcpServers, registryClaudeServers } from '../extension/mcpProjection';
import { log } from '../log/logger';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { readMcpServersFile } from './claude/claudeMcpConfig';
import type { McpToolHintFlags } from './mcpToolHints';
import type { HostMcpServerSpec } from './omp/hostToolsBridge';
import { mergePiMcpServers, piMcpConfigFromAcp, piMcpServersFromRegistry } from './pi/piMcp';
import type { BrowserToolProvider } from './toolProviders';

export interface BuiltinMcpContext {
  sessionId: string;
  meta: SessionMeta;
  settings: AppSettings;
  engine: EngineId;
}

export type BuiltinMcpHintFlag = keyof McpToolHintFlags;

/** N 路内置 MCP provider 抽象（browser / computer / agents / 未来扩展）。 */
export interface BuiltinMcpProvider {
  /** 稳定标识（作 mergeMcpServerMaps origin 与 Map 去重键）。 */
  readonly id: string;
  /** 可选 system-prompt hint 标志位。 */
  readonly hintFlag?: BuiltinMcpHintFlag;
  isEnabled(ctx: BuiltinMcpContext): boolean;
  acpMcpServers(sessionId: string): McpServerStdio[];
  /** 可选 OMP 宿主直调规格（优先走进程内直调，免派生 CyberSlots 子进程）。 */
  ompHostMcpServers?(sessionId: string): HostMcpServerSpec[];
  claudeMcpConfigPath(sessionId: string): string;
  codexConfigArgs(sessionId: string): string[];
  logDegraded(engine: EngineId): void;
  prewarm?(): void;
  releaseSession?(sessionId: string): Promise<void>;
  releaseOwnerForSession?(sessionId: string): void;
  turnEnded?(sessionId: string): void;
}

export interface CollectedBuiltinMcp {
  active: BuiltinMcpProvider[];
  acpMcpServers: McpServerStdio[];
  ompHostMcpServers: HostMcpServerSpec[];
  codexConfigArgs: string[];
  hintFlags: McpToolHintFlags;
  logDegraded(engine: EngineId): void;
  prewarm(): void;
}

/** 将既有 `BrowserToolProvider`/`ComputerToolProvider` 适配为通用 `BuiltinMcpProvider`。 */
export function adaptLegacyToolProvider(
  id: 'browser' | 'computer',
  hintFlag: BuiltinMcpHintFlag,
  provider: BrowserToolProvider,
  isEnabled: (ctx: BuiltinMcpContext) => boolean,
): BuiltinMcpProvider {
  return {
    id,
    hintFlag,
    isEnabled,
    acpMcpServers: (sessionId) => provider.acpMcpServers(sessionId),
    ...(provider.ompHostMcpServers ? { ompHostMcpServers: (sessionId) => provider.ompHostMcpServers!(sessionId) } : {}),
    claudeMcpConfigPath: (sessionId) => provider.claudeMcpConfigPath(sessionId),
    codexConfigArgs: (sessionId) => provider.codexConfigArgs(sessionId),
    logDegraded: (engine) => provider.logDegraded(engine),
    prewarm: () => provider.prewarm?.(),
    releaseSession: (sessionId) => provider.releaseSession?.(sessionId) ?? Promise.resolve(),
    releaseOwnerForSession: (sessionId) => provider.releaseOwnerForSession?.(sessionId),
    turnEnded: (sessionId) => provider.turnEnded?.(sessionId),
  };
}

/** 收集当前会话生效的全部内置 MCP provider 及其 ACP / Codex / hint 投影。 */
export function collectBuiltinMcp(
  providers: Iterable<BuiltinMcpProvider>,
  ctx: BuiltinMcpContext,
): CollectedBuiltinMcp {
  const active: BuiltinMcpProvider[] = [];
  for (const p of providers) {
    if (p.isEnabled(ctx)) active.push(p);
  }
  const hintFlags: McpToolHintFlags = {};
  for (const p of active) {
    if (p.hintFlag) hintFlags[p.hintFlag] = true;
  }
  return {
    active,
    acpMcpServers: active.flatMap((p) => p.acpMcpServers(ctx.sessionId)),
    ompHostMcpServers: active.flatMap((p) => {
      if (p.ompHostMcpServers) return p.ompHostMcpServers(ctx.sessionId);
      return p.acpMcpServers(ctx.sessionId).flatMap((s) => {
        const spec = acpServerToHostSpec(s);
        return spec ? [spec] : [];
      });
    }),
    codexConfigArgs: active.flatMap((p) => p.codexConfigArgs(ctx.sessionId)),
    hintFlags,
    logDegraded(engine: EngineId) {
      for (const p of active) p.logDegraded(engine);
    },
    prewarm() {
      for (const p of active) p.prewarm?.();
    },
  };
}

/**
 * N 源 claude `--mcp-config` 合并并按会话物化：
 * 1) 若既无激活 provider 又无扩展注册表服务器，原样透传 legacyPath（注入前行为）；
 * 2) 若含 browser/computer（其各自 JSON 已合并 legacyPath），沿用既有去重口径；否则先读 legacyPath (`origin: 'user'`)；
 * 3) 按注册顺序叠加每个 provider 的 `claudeMcpConfigPath` 与扩展注册表 (`origin: 'ext'`)，经 `mergeMcpServerMaps` 合并后原子落盘。
 */
export function mergeClaudeMcpConfigs(input: {
  sessionId: string;
  providers: readonly BuiltinMcpProvider[];
  mcpEntries: McpServerEntry[];
  legacyPath?: string;
  userDataDir: string;
}): { path: string | undefined; serverNames: string[] | undefined } {
  const registryServers = registryClaudeServers(input.mcpEntries);
  const haveRegistry = Object.keys(registryServers).length > 0;
  if (input.providers.length === 0 && !haveRegistry) {
    return { path: input.legacyPath, serverNames: undefined };
  }
  const sources: Array<{ origin: string; servers: Record<string, unknown> }> = [];
  const includesMergedLegacy = input.providers.some((p) => p.id === 'browser' || p.id === 'computer');
  if (!includesMergedLegacy && input.legacyPath) {
    const legacy = readMcpServersFile(input.legacyPath, input.sessionId);
    if (legacy) sources.push({ origin: 'user', servers: legacy });
  }
  for (const provider of input.providers) {
    try {
      const file = provider.claudeMcpConfigPath(input.sessionId);
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
      sources.push({ origin: provider.id, servers: parsed.mcpServers ?? {} });
    } catch (err) {
      log.warn('session', 'tool-provider claude mcp config merge failed', {
        sessionId: input.sessionId,
        origin: provider.id,
      }, err);
    }
  }
  if (haveRegistry) sources.push({ origin: 'ext', servers: registryServers });
  const { merged, renames } = mergeMcpServerMaps(sources);
  for (const r of renames) {
    log.warn('extension.mcp', 'mcp server name conflict renamed', {
      from: r.from,
      to: r.to,
      origin: r.origin,
      sessionId: input.sessionId,
    });
  }
  const dir = join(input.userDataDir, 'claude-mcp');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `claude-mcp-${input.sessionId}.json`);
  writeJsonAtomicSync(file, { mcpServers: merged });
  return { path: file, serverNames: Object.keys(merged) };
}

export function acpServerToHostSpec(server: McpServer): HostMcpServerSpec | undefined {
  if ('type' in server && server.type === 'http') return { name: server.name, type: 'http', url: server.url, headers: server.headers };
  if ('type' in server && server.type === 'sse') return { name: server.name, type: 'sse', url: server.url, headers: server.headers };
  if ('command' in server) return { name: server.name, command: server.command, args: server.args, env: server.env };
  return undefined;
}

export function projectOmpHostMcpServers(
  sessionId: string,
  builtinServers: readonly (McpServerStdio | HostMcpServerSpec)[],
  mcpEntries: McpServerEntry[],
): HostMcpServerSpec[] {
  const builtinSpecs = builtinServers.flatMap((server) => {
    if ('type' in server && server.type === 'in-process') return [server];
    const spec = acpServerToHostSpec(server as McpServer);
    if (!spec) {
      log.warn('extension.mcp', 'mcp server has unsupported transport for omp host tools, skipped', {
        sessionId,
        name: server.name,
      });
    }
    return spec ? [spec] : [];
  });
  const registrySpecs = registryAcpServers(mcpEntries, 'omp').flatMap((server) => {
    const spec = acpServerToHostSpec(server);
    if (!spec) {
      log.warn('extension.mcp', 'mcp server has unsupported transport for omp host tools, skipped', {
        sessionId,
        name: server.name,
      });
    }
    return spec ? [spec] : [];
  });
  return [...builtinSpecs, ...registrySpecs];
}

export function projectPiMcpServers(
  sessionId: string,
  acpMcpServers: readonly McpServerStdio[],
  mcpEntries: McpServerEntry[],
): ReturnType<typeof mergePiMcpServers> {
  const builtin = acpMcpServers.flatMap((server) => {
    const config = piMcpConfigFromAcp(server);
    if (!config) {
      log.warn('extension.mcp', 'mcp server has unsupported transport for pi, skipped', {
        sessionId,
        name: server.name,
      });
      return [];
    }
    return [{ name: server.name, config }];
  });
  return mergePiMcpServers(builtin, piMcpServersFromRegistry(mcpEntries));
}

export function notifyBuiltinMcpTurnEnded(providers: Iterable<BuiltinMcpProvider>, sessionId: string): void {
  for (const p of providers) {
    p.releaseOwnerForSession?.(sessionId);
    p.turnEnded?.(sessionId);
  }
}

export function releaseBuiltinMcpSession(providers: Iterable<BuiltinMcpProvider>, sessionId: string): void {
  for (const p of providers) {
    void p.releaseSession?.(sessionId)?.catch(() => undefined);
  }
}

export function logRegistryMcpDegraded(engine: EngineId, entries: McpServerEntry[]): void {
  const count = entries.filter((e) => e.engines.kimi).length;
  if (count > 0) {
    log.info('extension.mcp', 'engine MCP surface not wired on this channel, registry MCP servers degraded off', { engine, count });
  }
}
