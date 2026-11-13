import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnWatchdog } from '../turnWatchdog';
import { AcpSessionCore } from './acpSessionCore';

function makeCore(opts?: { toolOpenMode?: 'patch' | 'full'; onToolNonTerminal?: (id: string) => void; onToolTerminal?: (id: string) => void }) {
  const events: EngineEvent[] = [];
  const core = new AcpSessionCore<{ resolve: (v: string) => void }>({
    emit: (ev) => events.push(ev),
    getCwd: () => '/repo',
    toolOpenMode: opts?.toolOpenMode ?? 'patch',
    initialContextSize: 200_000,
    onToolNonTerminal: opts?.onToolNonTerminal,
    onToolTerminal: opts?.onToolTerminal,
  });
  const watchdog = new TurnWatchdog(() => 5, () => {}, () => {});
  return { core, events, watchdog };
}

describe('AcpSessionCore', () => {
  it('merges rawInput per toolCallId and cleans up on terminal tool status', () => {
    const nonTerm: string[] = [];
    const term: string[] = [];
    const { core, events, watchdog } = makeCore({
      toolOpenMode: 'patch',
      onToolNonTerminal: (id) => nonTerm.push(id),
      onToolTerminal: (id) => term.push(id),
    });
    const holdSpy = vi.spyOn(watchdog, 'holdTool');
    const releaseSpy = vi.spyOn(watchdog, 'releaseTool');

    const first = core.mergeToolArgs('t-1', { command: 'ls' });
    expect(first).toEqual({ command: 'ls' });
    const second = core.mergeToolArgs('t-1', { cwd: '/repo' });
    expect(second).toEqual({ command: 'ls', cwd: '/repo' });

    core.emitToolUpdate({
      toolCallId: 't-1',
      turnId: 1,
      toolName: 'Bash',
      title: 'ls',
      toolKind: 'execute',
      status: 'in_progress',
      content: { command: 'ls' },
      watchdog,
    });
    expect(nonTerm).toEqual(['t-1']);
    expect(holdSpy).toHaveBeenCalledWith('t-1');
    expect(core.toolArgs.has('t-1')).toBe(true);

    core.emitToolUpdate({
      toolCallId: 't-1',
      turnId: 1,
      status: 'completed',
      content: { text: 'ok' },
      watchdog,
    });
    expect(term).toEqual(['t-1']);
    expect(releaseSpy).toHaveBeenCalledWith('t-1');
    expect(core.toolArgs.has('t-1')).toBe(false);

    const terminalUpsert = events.filter((e) => e.type === 'tool.upsert').at(-1);
    expect(terminalUpsert?.type).toBe('tool.upsert');
    if (terminalUpsert?.type === 'tool.upsert') {
      expect(terminalUpsert.content?.command).toBe('ls');
      expect(terminalUpsert.content?.text).toBe('ok');
    }
    watchdog.disarm();
  });

  it('tracks usage updates, context window, and config option lookups', () => {
    const { core } = makeCore();
    core.applyUsageUpdate({ used: 1200, size: 0, costUsd: 0.25 });
    expect(core.usageUpdateSnapshot()).toEqual({ used: 1200, size: 200_000, costUsd: 0.25 });

    expect(core.setContextWindow(0)).toBe(false);
    expect(core.setContextWindow(1_000_000)).toBe(true);
    expect(core.usageUpdateSnapshot().size).toBe(1_000_000);

    core.setConfigOptions([
      { id: 'cfg-1', category: 'thought_level', currentValue: 'high', options: [] },
    ]);
    expect(core.findConfigOption('thought_level')?.id).toBe('cfg-1');
    expect(core.findConfigOption('cfg-1')?.currentValue).toBe('high');

    core.turnUsage.add({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 });
    const usage = core.finishTurnUsage();
    expect(usage?.contextUsed).toBe(1200);
    expect(usage?.contextMax).toBe(1_000_000);
  });

  it('cancels pending permissions and resets turn/generation state cleanly', () => {
    const { core } = makeCore();
    const cancelled: string[] = [];
    core.pendingPermissions.set('p-1', { resolve: (v) => cancelled.push(v) });
    expect(core.cancelPermissions((id, entry) => entry.resolve(id))).toBe(1);
    expect(cancelled).toEqual(['p-1']);
    expect(core.pendingPermissions.size).toBe(0);

    expect(core.capturePlanText('tool-p', 'Step 1', true)).toBe(false);
    expect(core.capturePlanText('tool-p', 'Step 1', false)).toBe(true);
    expect(core.planTextByTool.get('tool-p')).toBe('Step 1');

    core.mergeToolArgs('tool-a', { a: 1 });
    core.resetTurnState();
    expect(core.planTextByTool.size).toBe(0);
    expect(core.toolArgs.size).toBe(0);
  });
});
