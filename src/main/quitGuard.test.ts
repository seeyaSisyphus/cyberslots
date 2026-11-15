import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import {
  QuitConfirmation,
  countQueuedMessages,
  inspectQuitWork,
  prepareQuitDialogParent,
  resolveQuitPrompt,
  type QuitDialogCopy,
  type QuitDialogParentWindow,
  type QuitWorkSnapshot,
  type RaceQuitFacts,
} from './quitGuard';

function race(stage: RaceQuitFacts['stage'], patch: Partial<RaceQuitFacts> = {}): RaceQuitFacts {
  return { stage, annotations: [], finalPlanVersion: 1, ...patch };
}

describe('inspectQuitWork（契约 508：退出闸门判据单一真源）', () => {
  const idle = {
    activeSessionCount: 0,
    races: [],
    runningCronCount: 0,
    runningCliUpdateCount: 0,
    queuedCliUpdateCount: 0,
    queuedMessageCount: 0,
    tasks: [],
  } as const;

  it('reports nothing to interrupt for an idle application', () => {
    expect(inspectQuitWork(idle)).toEqual({ activeTasks: false, scheduledTasks: false });
  });

  it.each([
    { activeSessionCount: 1 },
    { races: [race('planning')] },
    { races: [race('building')] },
    { runningCronCount: 1 },
    { runningCliUpdateCount: 1 },
    { queuedCliUpdateCount: 1 },
    { queuedMessageCount: 1 },
  ])('reports active work for %j', (patch) => {
    expect(inspectQuitWork({ ...idle, ...patch }).activeTasks).toBe(true);
  });

  it('ignores races that are only being configured or already done', () => {
    expect(inspectQuitWork({ ...idle, races: [race('config'), race('done')] }).activeTasks).toBe(false);
  });

  it('ignores interrupted, failed, and waiting-user races', () => {
    expect(inspectQuitWork({
      ...idle,
      races: [
        race('planning', { interrupted: true }),
        race('building', { error: 'failed' }),
        race('judging'),
      ],
    }).activeTasks).toBe(false);
  });

  it('keeps an in-flight pre-judge review active', () => {
    expect(inspectQuitWork({
      ...idle,
      races: [race('judging', { preJudgeMode: 'auto' })],
    }).activeTasks).toBe(true);
  });

  it('counts only enabled scheduled tasks that are not archived and not manual-only', () => {
    const scheduled = inspectQuitWork({
      ...idle,
      tasks: [
        { enabled: true, cron: '0 9 * * *' },
        { enabled: false, cron: '0 9 * * *' },
        { enabled: true, pausedByArchive: true, cron: '0 9 * * *' },
        { enabled: true, cron: '', crons: [], onceAt: undefined },
      ],
    });
    expect(scheduled).toEqual({ activeTasks: false, scheduledTasks: true });
  });

  it('does not count disabled or archive-paused scheduled tasks', () => {
    expect(inspectQuitWork({
      ...idle,
      tasks: [
        { enabled: false, cron: '0 9 * * *' },
        { enabled: true, pausedByArchive: true, cron: '0 9 * * *' },
      ],
    }).scheduledTasks).toBe(false);
  });

  it('ignores a task set that has no automatic schedule', () => {
    expect(inspectQuitWork({
      ...idle,
      tasks: [
        { enabled: false, cron: '0 9 * * *' },
        { enabled: true, pausedByArchive: true, cron: '0 9 * * *' },
        { enabled: true, cron: '', crons: [''], onceAt: undefined },
      ],
    }).scheduledTasks).toBe(false);
  });

  it('reports both categories together', () => {
    expect(inspectQuitWork({
      ...idle,
      activeSessionCount: 2,
      tasks: [{ enabled: true, onceAt: Date.now() + 60_000, cron: '' }],
    })).toEqual({ activeTasks: true, scheduledTasks: true });
  });
});

describe('countQueuedMessages', () => {
  it('counts every queued message across sessions without mutating the outbox', () => {
    const outbox = { a: [{}, {}], b: [{}], empty: [] };
    expect(countQueuedMessages(outbox)).toBe(3);
    expect(outbox.a).toHaveLength(2);
  });
});

describe('resolveQuitPrompt', () => {
  it.each<[QuitWorkSnapshot, string | undefined]>([
    [{ activeTasks: false, scheduledTasks: false }, undefined],
    [{ activeTasks: true, scheduledTasks: false }, 'active'],
    [{ activeTasks: false, scheduledTasks: true }, 'scheduled'],
    [{ activeTasks: true, scheduledTasks: true }, 'both'],
  ])('maps %j to %s', (snapshot, expected) => {
    expect(resolveQuitPrompt(snapshot)).toBe(expected);
  });
});

const copy: QuitDialogCopy = {
  title: 'CyberSlots',
  message: 'Quit CyberSlots?',
  active: 'Active work detail',
  scheduled: 'Scheduled detail',
  both: 'Both detail',
  quit: 'Quit',
  cancel: 'Cancel',
};

function fixture(
  inspect: () => QuitWorkSnapshot | Promise<QuitWorkSnapshot>,
  initialAnswer = 0,
) {
  const shown: MessageBoxOptions[] = [];
  const focus = vi.fn();
  const onError = vi.fn();
  let answer = initialAnswer;
  const confirmation = new QuitConfirmation({
    copy,
    inspect,
    focus,
    onError,
    show: async (options): Promise<MessageBoxReturnValue> => {
      shown.push(options);
      return { response: answer, checkboxChecked: false };
    },
  });
  return {
    confirmation,
    shown,
    focus,
    onError,
    answer: (next: number) => { answer = next; },
  };
}

describe('QuitConfirmation', () => {
  it('quits silently when nothing is active', async () => {
    const inspect = vi.fn(() => ({ activeTasks: false, scheduledTasks: false }));
    const f = fixture(inspect);
    await expect(f.confirmation.confirm()).resolves.toBe(true);
    expect(inspect).toHaveBeenCalledOnce();
    expect(f.shown).toEqual([]);
  });

  it('shows active work with cancel as the default and quit only on explicit approval', async () => {
    const f = fixture(() => ({ activeTasks: true, scheduledTasks: false }), 0);
    await expect(f.confirmation.confirm()).resolves.toBe(true);
    expect(f.shown).toEqual([expect.objectContaining({
      title: 'CyberSlots',
      message: 'Quit CyberSlots?',
      detail: 'Active work detail',
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    })]);

    const cancelled = fixture(() => ({ activeTasks: true, scheduledTasks: false }), 1);
    await expect(cancelled.confirmation.confirm()).resolves.toBe(false);
  });

  it.each<[QuitWorkSnapshot, string]>([
    [{ activeTasks: false, scheduledTasks: true }, 'Scheduled detail'],
    [{ activeTasks: true, scheduledTasks: true }, 'Both detail'],
  ])('uses the matching detail for %j', async (snapshot, detail) => {
    const f = fixture(() => snapshot);
    await f.confirmation.confirm();
    expect(f.shown[0]?.detail).toBe(detail);
  });

  it('fails closed when inspection throws', async () => {
    const f = fixture(() => { throw new Error('inspection failed'); });
    await expect(f.confirmation.confirm()).resolves.toBe(true);
    expect(f.shown[0]?.detail).toBe('Active work detail');
    expect(f.onError).toHaveBeenCalledWith('inspect', expect.any(Error));
  });

  it('keeps the application open when the native dialog fails', async () => {
    const onError = vi.fn();
    const confirmation = new QuitConfirmation({
      copy,
      inspect: () => ({ activeTasks: true, scheduledTasks: false }),
      onError,
      show: async () => { throw new Error('dialog unavailable'); },
    });
    await expect(confirmation.confirm()).resolves.toBe(false);
    expect(onError).toHaveBeenCalledWith('show', expect.any(Error));
  });

  it('joins a pending decision and inspects only once', async () => {
    let resolveInspection: ((snapshot: QuitWorkSnapshot) => void) | undefined;
    const inspect = vi.fn(() => new Promise<QuitWorkSnapshot>((resolve) => { resolveInspection = resolve; }));
    const f = fixture(inspect);
    const first = f.confirmation.confirm();
    const second = f.confirmation.confirm();
    expect(second).toBe(first);
    expect(f.focus).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledOnce();
    resolveInspection?.({ activeTasks: false, scheduledTasks: false });
    await expect(first).resolves.toBe(true);
    expect(f.shown).toEqual([]);
  });

  it('does not show a box or approve after disposal', async () => {
    let decide: ((snapshot: QuitWorkSnapshot) => void) | undefined;
    const f = fixture(() => new Promise<QuitWorkSnapshot>((resolve) => { decide = resolve; }));
    const pending = f.confirmation.confirm();
    f.confirmation.dispose();
    decide?.({ activeTasks: true, scheduledTasks: false });
    await expect(pending).resolves.toBe(false);
    expect(f.shown).toEqual([]);
    await expect(f.confirmation.confirm()).resolves.toBe(false);
  });

  it('cannot approve a quit from a dialog answered after disposal', async () => {
    let answerDialog: ((result: MessageBoxReturnValue) => void) | undefined;
    const confirmation = new QuitConfirmation({
      copy,
      inspect: () => ({ activeTasks: true, scheduledTasks: false }),
      show: () => new Promise<MessageBoxReturnValue>((resolve) => { answerDialog = resolve; }),
    });
    const pending = confirmation.confirm();
    await vi.waitFor(() => expect(answerDialog).toBeTypeOf('function'));
    confirmation.dispose();
    answerDialog?.({ response: 0, checkboxChecked: false });
    await expect(pending).resolves.toBe(false);
  });
});

function fakeParentWindow(patch: Partial<{
  destroyed: boolean;
  visible: boolean;
  minimized: boolean;
}> = {}): QuitDialogParentWindow & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    isDestroyed: () => patch.destroyed ?? false,
    isVisible: () => patch.visible ?? true,
    isMinimized: () => patch.minimized ?? false,
    restore: () => { calls.push('restore'); },
    moveTop: () => { calls.push('moveTop'); },
    focus: () => { calls.push('focus'); },
  };
}

describe('prepareQuitDialogParent', () => {
  it('returns undefined when window is missing, destroyed, or hidden', () => {
    const focusApp = vi.fn();
    expect(prepareQuitDialogParent(undefined, focusApp)).toBeUndefined();
    expect(prepareQuitDialogParent(null, focusApp)).toBeUndefined();

    const destroyed = fakeParentWindow({ destroyed: true });
    expect(prepareQuitDialogParent(destroyed, focusApp)).toBeUndefined();
    expect(destroyed.calls).toEqual([]);

    const hidden = fakeParentWindow({ visible: false });
    expect(prepareQuitDialogParent(hidden, focusApp)).toBeUndefined();
    expect(hidden.calls).toEqual([]);
    expect(focusApp).toHaveBeenCalledTimes(4);
  });

  it('raises and focuses a visible window before attaching the quit dialog', () => {
    const win = fakeParentWindow({ visible: true, minimized: false });
    const calls = win.calls;
    const result = prepareQuitDialogParent(win, () => calls.push('focusApp'));
    expect(result).toBe(win);
    expect(calls).toEqual(['moveTop', 'focus', 'focusApp']);
  });

  it('restores a minimized visible window before raising and focusing it', () => {
    const win = fakeParentWindow({ visible: true, minimized: true });
    const calls = win.calls;
    const result = prepareQuitDialogParent(win, () => calls.push('focusApp'));
    expect(result).toBe(win);
    expect(calls).toEqual(['restore', 'moveTop', 'focus', 'focusApp']);
  });
});
