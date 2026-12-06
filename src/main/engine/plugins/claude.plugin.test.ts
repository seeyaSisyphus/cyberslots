import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const capturedOpts: Array<Record<string, unknown>> = [];

vi.mock('../claude/ClaudeAdapter', () => ({
  ClaudeAdapter: class FakeClaudeAdapter {
    constructor(opts: Record<string, unknown>) {
      capturedOpts.push(opts);
    }
  },
}));

vi.mock('../builtinMcp', () => ({
  mergeClaudeMcpConfigs: () => ({ path: undefined, serverNames: [] }),
}));

import type { AppSettings } from '@shared/types';
import { makeTestSessionMeta } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { CLAUDE_PLUGIN } from './claude.plugin';
import type { EngineHostRefs } from './types';

const dirs: string[] = [];

afterEach(() => {
  capturedOpts.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('CLAUDE_PLUGIN.createAdapter', () => {
  it('passes meta.effort to ClaudeAdapter so spawn uses --effort directly instead of injecting /effort on first prompt', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'cs-claude-plugin-'));
    dirs.push(userDataDir);

    const settings = { language: 'zh' } as AppSettings;
    const hosts = {} as EngineHostRefs;
    const builtinMcp = {
      active: [],
      hintFlags: { browser: false, computer: false, agents: false },
      acpMcpServers: [],
      ompHostMcpServers: [],
      codexConfigArgs: [],
      logDegraded: () => {},
      prewarm: () => {},
    };

    await CLAUDE_PLUGIN.createAdapter({
      meta: makeTestSessionMeta('sess-claude-plugin', 'claude', { effort: 'max' }),
      settings,
      userDataDir,
      sink: () => {},
      hosts,
      resumeSessionId: 'resume-1',
      quietResumeFallback: false,
      extraRoots: [],
      builtinMcp,
      mcpEntries: [],
      subagentDefs: [],
    });

    await CLAUDE_PLUGIN.createAdapter({
      meta: makeTestSessionMeta('sess-claude-plugin', 'claude', { effort: undefined }),
      settings,
      userDataDir,
      sink: () => {},
      hosts,
      resumeSessionId: 'resume-1',
      quietResumeFallback: false,
      extraRoots: [],
      builtinMcp,
      mcpEntries: [],
      subagentDefs: [],
    });

    expect(capturedOpts).toHaveLength(2);
    expect(capturedOpts[0]?.effort).toBe('max');
    expect(capturedOpts[1]?.effort).toBeUndefined();
  });
});
