import { describe, expect, it } from 'vitest';

import {
  canSessionTriggerXAgent,
  formatXAgentDispatchEnvelope,
  isXAgentDispatchUnavailableError,
  sanitizeXAgentDispatch,
  summarizeXAgentDispatchTargets,
  withoutXAgentDispatchId,
  xagentDispatchSignature,
  XAgentDispatchUnavailableError,
  type XAgentDispatchSpec,
} from './xagentDispatch';

const codex = { engine: 'codex' } as const;
const claude = { engine: 'claude', modelId: 'opus', effort: 'max' } as const;

describe('canSessionTriggerXAgent', () => {
  it('allows supported top-level sessions and the host version gate', () => {
    expect(canSessionTriggerXAgent({ engine: 'codex', hostDispatchVersion: 1 })).toBe(true);
    expect(canSessionTriggerXAgent({ engine: 'claude', hostDispatchVersion: 0 })).toBe(false);
    expect(canSessionTriggerXAgent({ engine: 'kimi', hostDispatchVersion: 1 })).toBe(false);
  });

  it.each([
    [{ archived: true }, 'archived'],
    [{ sidechat: true }, 'sidechat'],
    [{ derivedKind: 'xagent' as const }, 'derived'],
    [{ raceId: 'legacy-race' }, 'legacy race'],
    [{ xagentEnabled: false }, 'disabled'],
  ])('rejects %s', (extra, _label) => {
    expect(canSessionTriggerXAgent({ engine: 'codex', ...extra })).toBe(false);
  });

  it('does not confuse goalActive with the input goal mode', () => {
    expect(canSessionTriggerXAgent({ engine: 'codex', xagentEnabled: true })).toBe(true);
  });
});

describe('sanitizeXAgentDispatch', () => {
  it('rejects access/worktree injection and unsupported versions', () => {
    expect(sanitizeXAgentDispatch({ targets: [{}], access: 'worktree' })).toBeUndefined();
    expect(sanitizeXAgentDispatch({ targets: [{ engine: 'codex', worktree: true }] })).toBeUndefined();
    expect(sanitizeXAgentDispatch({ version: 2, targets: [codex] })).toBeUndefined();
  });

  it('requires manually selected concrete engines, drops auto entries and deduplicates engines', () => {
    expect(sanitizeXAgentDispatch({ targets: [{}, codex, codex, claude, {}] })).toEqual({
      version: 1,
      targets: [codex, claude],
    });
    expect(sanitizeXAgentDispatch({ targets: [{}, { engine: 'not-an-engine' }] })).toBeUndefined();
    expect(sanitizeXAgentDispatch({ targets: [{ engine: 'kimi' }] }, { availableEngines: ['codex'] })).toBeUndefined();
    expect(sanitizeXAgentDispatch({ targets: [{ engine: '' }] })).toBeUndefined();
    expect(sanitizeXAgentDispatch({ targets: [{ engine: '  ' }] })).toBeUndefined();
    expect(sanitizeXAgentDispatch({ targets: [{ engine: 42 }] })).toBeUndefined();
  });

  it('caps target count, strips irrelevant fields and still scans later entries for injection', () => {
    const engines = ['codex', 'claude', 'dsh', 'omp', 'antigravity', 'pi', 'opencode', 'kimi'];
    const targets = engines.map((engine, index) => ({
      engine,
      modelId: `m${index}`,
      agentPreset: 'standard',
    }));
    const spec = sanitizeXAgentDispatch({ targets, dispatchId: 'abc_DEF-123' });
    expect(spec?.targets).toHaveLength(6);
    expect(spec?.targets[0]).toEqual({ engine: 'codex', modelId: 'm0' });
    expect(spec?.dispatchId).toBe('abc_DEF-123');
    expect(sanitizeXAgentDispatch({
      targets: [...targets.slice(0, 6), { engine: 'opencode', access: 'worktree' }],
    })).toBeUndefined();
  });

  it('rejects malformed dispatch ids instead of truncating them into collisions', () => {
    for (const dispatchId of ['has space', 'x'.repeat(65), '', '   ', 42]) {
      expect(sanitizeXAgentDispatch({ targets: [codex], dispatchId })).toBeUndefined();
    }
  });

  it('only retains agentPreset for engines that support it', () => {
    expect(sanitizeXAgentDispatch({ targets: [{ engine: 'dsh', agentPreset: 'minimal' }] })?.targets[0]?.agentPreset).toBe('minimal');
    expect(sanitizeXAgentDispatch({ targets: [{ engine: 'codex', agentPreset: 'minimal' }] })?.targets[0]?.agentPreset).toBeUndefined();
  });
});

describe('formatXAgentDispatchEnvelope', () => {
  it('maps exact MCP fields, keeps shared access and omits defaults and auto-selection', () => {
    const text = formatXAgentDispatchEnvelope({
      dispatchId: 'dispatch-1',
      targets: [codex, claude, { engine: 'dsh', agentPreset: 'minimal' }],
    });
    expect(text).toContain('engine: "codex"');
    expect(text).toContain('OMIT "model"');
    expect(text).toContain('model: "opus"');
    expect(text).toContain('effort: "max"');
    expect(text).toContain('agent: "minimal"');
    expect(text).toContain('dispatch_id: "dispatch-1"');
    expect(text).toContain('target_index: 0');
    expect(text).toContain('target_index: 2');
    expect(text).toContain('access: "shared"');
    expect(text).not.toContain('modelId:');
    expect(text).not.toContain('agentPreset:');
    expect(text).not.toContain('auto-select');
    expect(text).not.toContain('Call `agent_status` first');
    expect(() => formatXAgentDispatchEnvelope({ targets: [{}] } as unknown as XAgentDispatchSpec)).toThrow('invalid_spec');
  });

  it('matches typed, structured and real Electron IPC unavailable errors', () => {
    const error = new XAgentDispatchUnavailableError('invalid_spec');
    expect(isXAgentDispatchUnavailableError(error)).toBe(true);
    expect(isXAgentDispatchUnavailableError({ code: 'XAGENT_DISPATCH_UNAVAILABLE' })).toBe(true);
    expect(isXAgentDispatchUnavailableError(new Error(
      "Error invoking remote method 'session:prompt': XAgentDispatchUnavailableError: XAGENT_DISPATCH_UNAVAILABLE: session_capability",
    ))).toBe(true);
    expect(isXAgentDispatchUnavailableError('XAGENT_DISPATCH_UNAVAILABLE: session_capability')).toBe(true);
    expect(isXAgentDispatchUnavailableError(new Error('prefixXAGENT_DISPATCH_UNAVAILABLE_suffix'))).toBe(false);
    expect(() => formatXAgentDispatchEnvelope({ targets: [] })).toThrow('XAGENT_DISPATCH_UNAVAILABLE');
  });
});

describe('signature, undo and summaries', () => {
  it('strips only the old dispatch id on undo/edit', () => {
    expect(withoutXAgentDispatchId({ dispatchId: 'old', targets: [claude] })).toEqual({ version: 1, targets: [claude] });
    expect(xagentDispatchSignature({ targets: [codex] })).toBe(xagentDispatchSignature({ targets: [codex] }));
    expect(xagentDispatchSignature({ targets: [codex] })).not.toBe(xagentDispatchSignature({ targets: [claude] }));
  });

  it('summarizes manually selected targets with explicit model overrides', () => {
    expect(summarizeXAgentDispatchTargets({ targets: [claude, codex] })).toEqual([
      'claude (opus · max)',
      'codex',
    ]);
  });
});
