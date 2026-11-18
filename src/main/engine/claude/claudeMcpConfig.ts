import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { McpServerEntry } from '@shared/types';

import { mergeMcpServerMaps, McpProjectionError, registryClaudeServers, registryCodexArgs } from '../../extension/mcpProjection';
import { log } from '../../log/logger';
import { writeJsonAtomicSync } from '../../util/atomicFile';
import type { BrowserToolProvider, ComputerToolProvider } from '../toolProviders';
import { parseClaudePlainJson } from './dialect/wireParse';

export function readMcpServersFile(path: string, sessionId: string): Record<string, unknown> | undefined {
  try {
    const parsed = parseClaudePlainJson<{ mcpServers?: Record<string, unknown> }>(readFileSync(path, 'utf8'));
    return parsed.mcpServers ?? {};
  } catch (err) {
    log.warn('extension.mcp', 'user claudeMcpConfig parse failed, skipped', { path, sessionId }, err);
    return undefined;
  }
}

export function claudeMergedMcpConfigPath(input: {
  sessionId: string;
  browserTools?: BrowserToolProvider;
  computerTools?: ComputerToolProvider;
  mcpEntries: McpServerEntry[];
  legacyPath?: string;
  userDataDir: string;
}): { path: string | undefined; serverNames: string[] | undefined } {
  const registryServers = registryClaudeServers(input.mcpEntries);
  const haveRegistry = Object.keys(registryServers).length > 0;
  if (!input.browserTools && !input.computerTools && !haveRegistry) {
    return { path: input.legacyPath, serverNames: undefined };
  }
  const sources: Array<{ origin: string; servers: Record<string, unknown> }> = [];
  if (!input.browserTools && !input.computerTools && input.legacyPath) {
    const legacy = readMcpServersFile(input.legacyPath, input.sessionId);
    if (legacy) sources.push({ origin: 'user', servers: legacy });
  }
  for (const [origin, provider] of [['browser', input.browserTools], ['computer', input.computerTools]] as const) {
    if (!provider) continue;
    try {
      const file = provider.claudeMcpConfigPath(input.sessionId);
      const parsed = parseClaudePlainJson<{ mcpServers?: Record<string, unknown> }>(readFileSync(file, 'utf8'));
      sources.push({ origin, servers: parsed.mcpServers ?? {} });
    } catch (err) {
      log.warn('session', 'tool-provider claude mcp config merge failed', { sessionId: input.sessionId, origin }, err);
    }
  }
  if (haveRegistry) sources.push({ origin: 'ext', servers: registryServers });
  const { merged, renames } = mergeMcpServerMaps(sources);
  for (const r of renames) log.warn('extension.mcp', 'mcp server name conflict renamed', { from: r.from, to: r.to, origin: r.origin, sessionId: input.sessionId });
  const dir = join(input.userDataDir, 'claude-mcp');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `claude-mcp-${input.sessionId}.json`);
  writeJsonAtomicSync(file, { mcpServers: merged });
  return { path: file, serverNames: Object.keys(merged) };
}

export function registryCodexArgsSafe(entries: McpServerEntry[]): string[] {
  if (!entries.length) return [];
  try {
    const { args, skipped } = registryCodexArgs(entries);
    for (const s of skipped) log.warn('extension.mcp', 'mcp server skipped for codex', { name: s.name, reason: s.reason });
    return args;
  } catch (err) {
    if (err instanceof McpProjectionError) {
      log.error('extension.mcp', 'registry codex mcp args exceed budget, degraded off', { detail: err.message });
      return [];
    }
    throw err;
  }
}
