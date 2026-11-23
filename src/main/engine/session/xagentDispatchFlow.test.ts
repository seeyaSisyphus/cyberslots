import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-test-userdata'), getVersion: () => '0.1.0', getName: () => 'CyberSlots' },
  BrowserWindow: class {},
}));
vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, PromptDeliveryResult, SessionMeta, UnifiedMessage } from '@shared/types';
import { XAgentDispatchUnavailableError, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { OutboxStore } from '../../outbox/OutboxStore';
import { CommandCausalityTracker } from './commandCausality';
import { applyXAgentDispatchEnvelope } from './xagentPromptEnvelope';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from './sessionQueueCoordinator';
import { SteerEchoTracker } from './steerEchoTracker';
import type { LiveSession } from './sessionTypes';

const tmpDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'claude',
    title: 'Queue XAgent Test',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...over,
  };
}

function makeLiveSession(over: Partial<SessionMeta> = {}): LiveSession {
  return {
    meta: makeMeta(over),
    adapter: undefined,
    adapterEpoch: 1,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  };
}

describe('OutboxStore + SessionQueueCoordinator + SteerEchoTracker + foldMessages xagentDispatch flow', () => {
  it('persists xagentDispatch across OutboxStore reloads and rejects access/worktree tampering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'outbox-xa-'));
    tmpDirs.push(dir);
    const filePath = join(dir, 'outbox.json');

    const store1 = new OutboxStore({ filePath, debounceMs: 0 });
    store1.enqueue({
      sessionId: 's1',
      id: 'q1',
      text: 'Delegate task',
      xagentDispatch: { version: 1, dispatchId: 'd-1', targets: [{ engine: 'codex', modelId: 'gpt-5.4' }] },
    });
    store1.flushSync();
    store1.dispose();

    const store2 = new OutboxStore({ filePath, debounceMs: 0 });
    expect(store2.get('s1')[0]?.xagentDispatch).toEqual({
      version: 1,
      dispatchId: 'd-1',
      targets: [{ engine: 'codex', modelId: 'gpt-5.4' }],
    });
    expect(() =>
      store2.enqueue({
        sessionId: 's1',
        id: 'q-bad',
        text: 'bad',
        xagentDispatch: { targets: [{}], access: 'worktree' } as unknown as XAgentDispatchSpec,
      }),
    ).toThrow(XAgentDispatchUnavailableError);
    store2.dispose();
  });

  it('auto-dispatches queued item with single envelope, blocks without spin loop when disabled, and wakes next on remove', async () => {
    vi.useFakeTimers();
    const outbox = new OutboxStore();
    const sessions = new Map<string, LiveSession>([['s1', makeLiveSession()]]);
    const commandCausality = new CommandCausalityTracker();
    let xagentEnabled = true;
    let idSeq = 0;

    const deliveredPrompts: Array<{ text: string; displayText?: string; xagentDispatch?: XAgentDispatchSpec }> = [];
    const errors: Array<{ itemId: string; code: unknown }> = [];

    const prompt = vi.fn<QueueCoordinatorHost['prompt']>(
      async (sessionId, text, attachments, _effort, _userMessageId, _origin, userMsgExtras, _ack, _skip, _cmdId, onAccepted) => {
        const live = sessions.get(sessionId)!;
        if (userMsgExtras?.xagentDispatch !== undefined) {
          const prepared = applyXAgentDispatchEnvelope({
            meta: live.meta,
            xagentEnabled,
            text,
            attachments,
            selections: userMsgExtras.selections,
            extras: userMsgExtras,
            newId: () => `env-${++idSeq}`,
          });
          deliveredPrompts.push({
            text: prepared.text,
            displayText: prepared.extras?.displayText,
            xagentDispatch: prepared.extras?.xagentDispatch,
          });
        } else {
          deliveredPrompts.push({ text, displayText: userMsgExtras?.displayText });
        }
        onAccepted?.();
        return { delivered: true } satisfies PromptDeliveryResult;
      },
    );

    const steer = vi.fn<QueueCoordinatorHost['steer']>(
      async (sessionId, text, attachments, _messageId, displayText, selections, xagentDispatch) => {
        const live = sessions.get(sessionId)!;
        if (xagentDispatch !== undefined) {
          const prepared = applyXAgentDispatchEnvelope({
            meta: live.meta,
            xagentEnabled,
            text,
            attachments,
            selections,
            extras: { displayText, xagentDispatch },
            newId: () => `env-${++idSeq}`,
          });
          deliveredPrompts.push({
            text: prepared.text,
            displayText: prepared.extras?.displayText,
            xagentDispatch: prepared.extras?.xagentDispatch,
          });
        }
        return true;
      },
    );

    const host: QueueCoordinatorHost = {
      sessions,
      outbox,
      commandCausality,
      isDispatching: () => false,
      isUndoing: () => false,
      isClosing: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt,
      steer,
      cancelSteer: vi.fn(async () => 'cancelled' as const),
      setGoal: vi.fn(async () => undefined),
      onQueueDispatchError: (_sid, item, err) => {
        errors.push({ itemId: item.id, code: err instanceof Error ? err.message : err });
      },
      newId: () => `id-${++idSeq}`,
      dispatchDelayMs: 50,
    };

    const coordinator = new SessionQueueCoordinator(host);

    // 1) Normal queued auto-dispatch formats envelope once and keeps displayText clean.
    coordinator.enqueue({
      sessionId: 's1',
      id: 'q-ok',
      text: 'Inspect src/a.ts',
      xagentDispatch: { version: 1, targets: [{ engine: 'codex' }] },
    });
    await vi.advanceTimersByTimeAsync(60);

    expect(outbox.get('s1')).toHaveLength(0);
    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]!.text).toMatch(/^\[CyberSlots UI XAgent Delegation v1\]/);
    expect(deliveredPrompts[0]!.displayText).toBe('Inspect src/a.ts');
    expect(deliveredPrompts[0]!.xagentDispatch?.dispatchId).toBeTruthy();

    // 2) Disable XAgent before next item runs -> kept at queue head, no spin loop, error callback once.
    xagentEnabled = false;
    sessions.get('s1')!.meta.status = 'running';
    coordinator.enqueue({
      sessionId: 's1',
      id: 'q-blocked',
      text: 'Must stay queued',
      xagentDispatch: { version: 1, targets: [{ engine: 'codex' }] },
    });
    coordinator.enqueue({
      sessionId: 's1',
      id: 'q-plain',
      text: 'Plain follow-up',
    });

    sessions.get('s1')!.meta.status = 'idle';
    coordinator.onSessionStatus('s1', 'idle');
    await vi.advanceTimersByTimeAsync(60);

    expect(outbox.get('s1').map((q) => q.id)).toEqual(['q-blocked', 'q-plain']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.itemId).toBe('q-blocked');

    // Advancing 5 seconds must NOT spin or emit repeated errors.
    await vi.advanceTimersByTimeAsync(5000);
    expect(errors).toHaveLength(1);
    expect(prompt).toHaveBeenCalledTimes(2); // 1 initial + 1 rejected attempt

    // 3) Removing blocked head on an idle session wakes the plain follow-up item immediately.
    coordinator.remove('s1', 'q-blocked');
    await vi.advanceTimersByTimeAsync(60);
    expect(outbox.get('s1')).toHaveLength(0);
    expect(deliveredPrompts.at(-1)?.text).toBe('Plain follow-up');

    // 4) SteerQueued preserves and injects spec cleanly.
    xagentEnabled = true;
    sessions.get('s1')!.meta.status = 'running';
    coordinator.enqueue({
      sessionId: 's1',
      id: 'q-steer',
      text: 'Urgent cross-check',
      xagentDispatch: { version: 1, targets: [{ engine: 'claude' }] },
    });
    const steerRes = await coordinator.steerQueued('s1', 'q-steer');
    expect(steerRes.outcome).toBe('steered');
    expect(deliveredPrompts.at(-1)?.displayText).toBe('Urgent cross-check');
    expect(deliveredPrompts.at(-1)?.text).toContain('engine: "claude"');

    coordinator.clearAll();
  });

  it('preserves xagentDispatch in SteerEchoTracker.flush and foldMessages replacement', () => {
    const events: EngineEvent[] = [];
    const tracker = new SteerEchoTracker({
      hasSession: () => true,
      engineOf: () => 'codex',
      forward: (_sid, ev) => events.push(ev),
      recordAudit: () => undefined,
    });
    const spec: XAgentDispatchSpec = { version: 1, dispatchId: 'd-echo', targets: [{ engine: 'claude' }] };
    tracker.track('s1', 'm1', 'Follow up', undefined, undefined, spec);
    tracker.flush('s1', 'm1', 3);

    expect(events[0]).toEqual({
      type: 'user.echo',
      turnId: 3,
      text: 'Follow up',
      attachments: undefined,
      xagentDispatch: spec,
      messageId: 'm1',
    });

    const initial: UnifiedMessage[] = [{ kind: 'user', id: 'm1', turnId: -1, text: 'Hi', createdAt: 1 }];
    const updated = foldMessages(initial, { type: 'user.echo', turnId: 3, text: 'Hi', messageId: 'm1', xagentDispatch: spec });
    expect((updated[0] as Extract<UnifiedMessage, { kind: 'user' }>).xagentDispatch).toEqual(spec);
    // Identical event is idempotent by message ref when signature matches
    expect(foldMessages(updated, { type: 'user.echo', turnId: 3, text: 'Hi', messageId: 'm1', xagentDispatch: { ...spec, targets: [{ engine: 'claude' }] } })).toBe(updated);
  });
});
