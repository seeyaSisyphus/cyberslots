import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuiltinMcpProvider } from './builtinMcp';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({
  dir: '',
  claudeArgs: [] as Array<Record<string, unknown>>,
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

vi.mock('./claude/ClaudeAdapter', () => ({
  ClaudeAdapter: class {
    constructor(opts: Record<string, unknown>) {
      state.claudeArgs.push(opts);
    }
    dispose = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock('./kimi/KimiKapAdapter', () => ({
  KimiKapAdapter: class {
    dispose = vi.fn().mockResolvedValue(undefined);
  },
}));

import { SessionManager } from './SessionManager';

describe('SessionManager S1 builtin MCP seam', () => {
  const dirs: string[] = [];

  beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'sm-builtin-mcp-'));
    state.claudeArgs.length = 0;
    dirs.push(state.dir);
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeSM(opts: { browser?: boolean; computer?: boolean } = {}): SessionManager {
    const { sm, settings } = createTestSessionManager(state.dir, {
      engineDefaults: {},
      mcpManager: false,
      computerUse: opts.computer ?? false,
    });
    settings.set({ browserUse: { ...settings.get().browserUse, enabled: opts.browser ?? false } });
    return sm;
  }

  it('merges legacy browser/computer + custom registered providers in claude buildAdapter and invokes lifecycle hooks', async () => {
    const sm = makeSM({ browser: true, computer: false });
    const browserFile = join(state.dir, 'browser-claude.json');
    const agentsFile = join(state.dir, 'agents-claude.json');
    writeFileSync(browserFile, JSON.stringify({ mcpServers: { 'cyberslots-browser': { command: 'b' } } }));
    writeFileSync(agentsFile, JSON.stringify({ mcpServers: { 'cyberslots-agents': { command: 'a' } } }));

    const browserTurnEnded = vi.fn();
    const browserRelease = vi.fn().mockResolvedValue(undefined);
    sm.setBrowserTools({
      acpMcpServers: () => [{ name: 'cyberslots-browser', command: 'b', args: [], env: [] }],
      claudeMcpConfigPath: () => browserFile,
      codexConfigArgs: () => [],
      logDegraded: vi.fn(),
      turnEnded: browserTurnEnded,
      releaseSession: browserRelease,
    });

    const agentsTurnEnded = vi.fn();
    const agentsReleaseOwner = vi.fn();
    const agentsRelease = vi.fn().mockResolvedValue(undefined);
    const agentsLogDegraded = vi.fn();
    const agentsProvider: BuiltinMcpProvider = {
      id: 'agents',
      hintFlag: 'agents',
      isEnabled: () => true,
      acpMcpServers: () => [{ name: 'cyberslots-agents', command: 'a', args: [], env: [] }],
      claudeMcpConfigPath: () => agentsFile,
      codexConfigArgs: () => [],
      logDegraded: agentsLogDegraded,
      turnEnded: agentsTurnEnded,
      releaseOwnerForSession: agentsReleaseOwner,
      releaseSession: agentsRelease,
    };
    const disposeAgents = sm.registerBuiltinMcpProvider(agentsProvider);

    const claudeMeta = makeTestSessionMeta('s-claude', 'claude', { cwd: state.dir, chatMode: 'work' });
    const kimiMeta = makeTestSessionMeta('s-kimi', 'kimi', { cwd: state.dir, chatMode: 'work' });

    await sessionManagerSeam(sm).buildAdapter(claudeMeta);
    expect(state.claudeArgs).toHaveLength(1);
    expect(state.claudeArgs[0]?.mcpServerNames).toEqual(['cyberslots-browser', 'cyberslots-agents']);
    expect(String(state.claudeArgs[0]?.systemPrompt)).toContain('cyberslots-agents');
    const mergedCfg = JSON.parse(readFileSync(String(state.claudeArgs[0]?.mcpConfigPath), 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(mergedCfg.mcpServers)).toEqual(['cyberslots-browser', 'cyberslots-agents']);

    // Non-MCP engine (kimi KAP) invokes logDegraded on enabled providers
    await sessionManagerSeam(sm).buildAdapter(kimiMeta);
    expect(agentsLogDegraded).toHaveBeenCalledWith('kimi');

    // Register session in internal map & verify turn.ended / cancel / close lifecycle propagation
    sessionManagerSeam(sm).sessions.set('s-claude', createTestLiveSession(claudeMeta));

    sessionManagerSeam(sm).onEngineEvent('s-claude', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
    });
    expect(browserTurnEnded).toHaveBeenCalledWith('s-claude');
    expect(agentsTurnEnded).toHaveBeenCalledWith('s-claude');
    expect(agentsReleaseOwner).toHaveBeenCalledWith('s-claude');

    await sm.cancel('s-claude');
    expect(agentsTurnEnded).toHaveBeenCalledTimes(2);

    await sm.close('s-claude');
    expect(browserRelease).toHaveBeenCalledWith('s-claude');
    expect(agentsRelease).toHaveBeenCalledWith('s-claude');

    // Dispose unregisters custom provider
    disposeAgents();
    await sessionManagerSeam(sm).buildAdapter(kimiMeta);
    expect(agentsLogDegraded).toHaveBeenCalledTimes(1);
  });
});
