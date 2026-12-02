import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, EngineId, McpServerEntry, SessionMeta } from '@shared/types';

import {
  adaptLegacyToolProvider,
  collectBuiltinMcp,
  mergeClaudeMcpConfigs,
  projectOmpHostMcpServers,
  type BuiltinMcpProvider,
} from './builtinMcp';

function makeProvider(id: string, opts: { enabled?: boolean; acpName?: string; codexArgs?: string[]; claudeFile?: string } = {}): BuiltinMcpProvider {
  return {
    id,
    hintFlag: id === 'browser' || id === 'computer' || id === 'agents' ? id : undefined,
    isEnabled: () => opts.enabled ?? true,
    acpMcpServers: () =>
      opts.acpName
        ? [{ name: opts.acpName, command: 'node', args: [id], env: [] }]
        : [],
    claudeMcpConfigPath: () => opts.claudeFile ?? '',
    codexConfigArgs: () => opts.codexArgs ?? [],
    logDegraded: vi.fn(),
    prewarm: vi.fn(),
  };
}

describe('builtinMcp', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it('collects N enabled providers for ACP/Codex/hints and skips disabled ones', () => {
    const p1 = makeProvider('browser', { enabled: true, acpName: 'cyberslots-browser', codexArgs: ['-c', 'b=1'] });
    const p2 = makeProvider('computer', { enabled: false, acpName: 'cyberslots-computer', codexArgs: ['-c', 'c=1'] });
    const p3 = makeProvider('agents', { enabled: true, acpName: 'cyberslots-agents', codexArgs: ['-c', 'a=1'] });

    const collected = collectBuiltinMcp([p1, p2, p3], {
      sessionId: 's1',
      meta: { id: 's1', engine: 'codex' } as SessionMeta,
      settings: {} as AppSettings,
      engine: 'codex',
    });

    expect(collected.active.map((p) => p.id)).toEqual(['browser', 'agents']);
    expect(collected.acpMcpServers.map((s) => s.name)).toEqual(['cyberslots-browser', 'cyberslots-agents']);
    expect(collected.codexConfigArgs).toEqual(['-c', 'b=1', '-c', 'a=1']);
    expect(collected.hintFlags).toEqual({ browser: true, agents: true });

    collected.logDegraded('kimi' as EngineId);
    collected.prewarm();
    expect(p1.logDegraded).toHaveBeenCalledWith('kimi');
    expect(p2.logDegraded).not.toHaveBeenCalled();
    expect(p3.prewarm).toHaveBeenCalledTimes(1);
  });

  it('adapts legacy BrowserToolProvider cleanly', () => {
    const legacy = {
      acpMcpServers: () => [{ name: 'b', command: 'node', args: [], env: [] }],
      claudeMcpConfigPath: () => '/tmp/b.json',
      codexConfigArgs: () => ['-c', 'x=1'],
      logDegraded: vi.fn(),
      turnEnded: vi.fn(),
      releaseOwnerForSession: vi.fn(),
      releaseSession: vi.fn().mockResolvedValue(undefined),
    };
    const adapted = adaptLegacyToolProvider('browser', 'browser', legacy, (ctx) => ctx.sessionId === 'yes');
    expect(adapted.isEnabled({ sessionId: 'yes', meta: {} as SessionMeta, settings: {} as AppSettings, engine: 'claude' })).toBe(true);
    expect(adapted.isEnabled({ sessionId: 'no', meta: {} as SessionMeta, settings: {} as AppSettings, engine: 'claude' })).toBe(false);
    expect(adapted.acpMcpServers('yes')).toHaveLength(1);
    adapted.turnEnded?.('yes');
    expect(legacy.turnEnded).toHaveBeenCalledWith('yes');
  });

  it('merges claude configs from N providers + legacy user config + registry entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'builtin-mcp-'));
    dirs.push(dir);
    const legacyFile = join(dir, 'user.json');
    const browserFile = join(dir, 'browser.json');
    const agentsFile = join(dir, 'agents.json');

    writeFileSync(legacyFile, JSON.stringify({ mcpServers: { github: { command: 'gh' } } }));
    writeFileSync(browserFile, JSON.stringify({ mcpServers: { github: { command: 'gh' }, 'cyberslots-browser': { command: 'b' } } }));
    writeFileSync(agentsFile, JSON.stringify({ mcpServers: { 'cyberslots-agents': { command: 'a' } } }));

    // Case 1: no providers and no registry -> passthrough legacyPath
    expect(
      mergeClaudeMcpConfigs({ sessionId: 's0', providers: [], mcpEntries: [], legacyPath: legacyFile, userDataDir: dir }),
    ).toEqual({ path: legacyFile, serverNames: undefined });

    // Case 2: agents-only + legacy user file -> both preserved
    const agentsOnly = mergeClaudeMcpConfigs({
      sessionId: 's1',
      providers: [makeProvider('agents', { claudeFile: agentsFile })],
      mcpEntries: [],
      legacyPath: legacyFile,
      userDataDir: dir,
    });
    expect(agentsOnly.serverNames).toEqual(['github', 'cyberslots-agents']);

    // Case 3: browser + agents + registry -> N sources merged cleanly
    const entries: McpServerEntry[] = [
      {
        id: 'e1',
        name: 'custom',
        transport: { type: 'stdio', command: 'npx', args: ['custom-mcp'], env: {} },
        engines: {
          codex: false,
          claude: true,
          omp: false,
          pi: false,
          antigravity: false,
          kimi: false,
          opencode: false,
          dsh: false,
        },
      } as McpServerEntry,
    ];
    const combined = mergeClaudeMcpConfigs({
      sessionId: 's2',
      providers: [makeProvider('browser', { claudeFile: browserFile }), makeProvider('agents', { claudeFile: agentsFile })],
      mcpEntries: entries,
      legacyPath: legacyFile,
      userDataDir: dir,
    });
    expect(combined.serverNames).toEqual(['github', 'cyberslots-browser', 'cyberslots-agents', 'custom']);
    const parsed = JSON.parse(readFileSync(combined.path!, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed.mcpServers)).toEqual(['github', 'cyberslots-browser', 'cyberslots-agents', 'custom']);
  });

  it('prefers in-process ompHostMcpServers over stdio acpMcpServers when provider supplies them', () => {
    const inProcProvider: BuiltinMcpProvider = {
      ...makeProvider('browser', { acpName: 'cyberslots-browser' }),
      ompHostMcpServers: () => [
        {
          name: 'cyberslots-browser',
          type: 'in-process',
          listTools: () => [],
          callTool: async () => ({ content: [] }),
        },
      ],
    };
    const fallbackProvider = makeProvider('agents', { acpName: 'cyberslots-agents' });

    const collected = collectBuiltinMcp([inProcProvider, fallbackProvider], {
      sessionId: 's-omp',
      meta: { id: 's-omp', engine: 'omp' } as SessionMeta,
      settings: {} as AppSettings,
      engine: 'omp',
    });

    const projected = projectOmpHostMcpServers('s-omp', collected.ompHostMcpServers, []);
    expect(projected).toHaveLength(2);
    expect('type' in projected[0]! && projected[0]!.type).toBe('in-process');
    expect('command' in projected[1]! && projected[1]!.command).toBe('node');
  });
});
