/**
 * Real SessionManager + RaceManager regression tests for race interrupt takeover
 * (`mode: 'interrupt'` and `promoteSteerId`) when an engine adapter's `prompt()`
 * stays pending across the turn and unwinds asynchronously after `turn.ended`
 * (mirroring DSH / Codex / Claude / Kimi / Opencode / Pi / Omp / Antigravity).
 *
 * Covers:
 * - Exact 2026-12-01 production race (`AUTOMATED_PROMPT_BLOCKED:running` with
 *   `status: "idle", dispatchingCount: 2` + orphan user bubble)
 * - 0ms microtask-only unwind race & `promoteSteerId`
 * - Rapid back-to-back `mode: 'interrupt'` while Turn 2 awaits `waitTurnQuiescence`
 * - `stopRole` during `waitTurnQuiescence` (zero stray `adapter.cancel()`, clean
 *   `user-abort` classification, Contract 94 `buildingStartedFor` rollback)
 * - `mode: 'interrupt'` on `auditor` (`auditing`) and `builder` (`repairing`)
 * - Genuine running turn still immediately blocked with zero orphan bubble
 * - `race.cancel()` while Turn 2 awaits previous turn unwind
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/modelContextWindow', () => ({
  resolveModelContextWindow: async () => 128_000,
}));
vi.mock('../engine/backgroundTaskRegistry', () => ({
  BackgroundTaskRegistry: class {
    constructor(_sessionId: string, _onChange: (snapshot: unknown) => void) {}
    applyEvent(_event: unknown): void {}
    snapshot(): unknown {
      return { sessionId: '', tasks: [], updatedAt: 0 };
    }
    dispose(): void {}
  },
  isBackgroundTaskEvent: (_event: unknown) => false,
}));
vi.mock('../engine/session/steerEchoTracker', () => ({
  SteerEchoTracker: class {
    track(): void {}
    cancel(): void {}
    flush(): void {}
    clear(): void {}
    clearAll(): void {}
    hasPending(): boolean {
      return false;
    }
    pendingIds(): string[] {
      return [];
    }
  },
}));

import { SessionManager } from '../engine/SessionManager';
import type { EngineAdapter } from '../engine/EngineAdapter';
import type { RaceGroup } from '@shared/race';
import type { EngineEvent, SessionMeta } from '@shared/types';
import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';
import { RaceManager } from './RaceManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-interrupt-takeover-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface TurnHandle {
  turnId: number;
  text: string;
  finish: (stopReason?: string, assistantText?: string) => void;
}

interface SessionAdapterController {
  turns: TurnHandle[];
  cancelCalls: number;
  overlapDetected: boolean;
  cancelDelayMs: number;
  finallyDelayMs: number;
  finallyGate?: Promise<void>;
  onTurnEnded?: (turnId: number, stopReason: string) => void;
  autoFinishAssistantText?: string;
}

const ROLES: RaceGroup['roles'] = {
  racerA: { engine: 'dsh', modelId: 'deepseek-official/deepseek-flash' },
  racerB: { engine: 'dsh', modelId: 'deepseek-official/deepseek-flash' },
  judge: { engine: 'dsh', modelId: 'deepseek-official/deepseek-flash' },
  builder: { engine: 'dsh', modelId: 'deepseek-official/deepseek-flash', effort: 'max' },
  auditor: { engine: 'dsh', modelId: 'deepseek-official/deepseek-flash' },
};

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitUntil timed out');
}

function createHarness() {
  const settings = {
    get: () => ({
      cnyRate: 7.2,
      displayCurrency: 'cny',
      antigravityAutoSwitch: false,
      antigravityCliPath: '',
      workspaceAutoTrust: true,
      workspaces: [],
      engineDefaults: {},
      browserUse: { enabled: false },
      computerUse: false,
      errorRetry: { enabled: false },
      mcpManager: false,
      mcpServers: [],
      notifications: { completed: false, error: false, permission: false },
      race: { roles: {} },
    }),
  };
  const sm = new SessionManager(
    settings as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);

  const controllers = new Map<string, SessionAdapterController>();
  const smInternal = sm as unknown as {
    adapterEventSink: (sessionId: string, adapterEpoch: number) => (event: EngineEvent) => void;
    buildAdapter: (
      meta: SessionMeta,
      resumeSessionId?: string,
      startupFacts?: unknown,
      adapterEpoch?: number,
    ) => Promise<EngineAdapter>;
  };

  vi.spyOn(smInternal, 'buildAdapter').mockImplementation(
    async (meta: SessionMeta, _resumeSessionId?: string, _startupFacts?: unknown, adapterEpoch = 0) => {
      const sink = smInternal.adapterEventSink(meta.id, adapterEpoch);
      const ctrl: SessionAdapterController = {
        turns: [],
        cancelCalls: 0,
        overlapDetected: false,
        cancelDelayMs: 10,
        finallyDelayMs: 15,
      };
      controllers.set(meta.id, ctrl);

      let nextTurnId = 0;
      let inPrompt = false;
      let activeTurn: { turnId: number; resolve: () => void; finished: boolean } | undefined;

      const emitFinish = (stopReason: string, assistantText?: string): void => {
        const cur = activeTurn;
        if (!cur || cur.finished) return;
        cur.finished = true;
        if (assistantText) {
          sink({ type: 'text.delta', turnId: cur.turnId, text: assistantText });
        }
        // Mirror DshAdapter.finishTurn: emit turn.ended with emitIdle:false BEFORE resolving done,
        // so session.status('idle') and SessionPromptCoordinator's dispatchingEnd happen asynchronously
        // in the adapter prompt() finally chain.
        sink({ type: 'turn.ended', turnId: cur.turnId, stopReason, backgroundPending: false });
        ctrl.onTurnEnded?.(cur.turnId, stopReason);
        cur.resolve();
      };

      return {
        commandsReady: Promise.resolve(),
        start: async () => ({ engineSessionId: `dsh-${meta.id}` }),
        prompt: async (text: string) => {
          if (inPrompt) ctrl.overlapDetected = true;
          inPrompt = true;
          const turnId = ++nextTurnId;
          sink({ type: 'session.status', status: 'running' });
          sink({ type: 'turn.started', turnId });

          let resolveDone!: () => void;
          const done = new Promise<void>((resolve) => {
            resolveDone = resolve;
          });
          activeTurn = { turnId, resolve: resolveDone, finished: false };
          ctrl.turns.push({
            turnId,
            text,
            finish: (stopReason = 'end_turn', assistantText?: string) => emitFinish(stopReason, assistantText),
          });

          if (ctrl.autoFinishAssistantText !== undefined) {
            queueMicrotask(() => emitFinish('end_turn', ctrl.autoFinishAssistantText));
          }

          try {
            await done;
          } finally {
            if (ctrl.finallyGate) {
              await ctrl.finallyGate;
            }
            if (ctrl.finallyDelayMs > 0) {
              await new Promise<void>((resolve) => setTimeout(resolve, ctrl.finallyDelayMs));
            }
            sink({ type: 'session.status', status: 'idle' });
            inPrompt = false;
          }
        },
        cancel: async () => {
          ctrl.cancelCalls += 1;
          const cur = activeTurn;
          if (!cur || cur.finished) return;
          if (ctrl.cancelDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, ctrl.cancelDelayMs));
          }
          setTimeout(() => emitFinish('cancelled'), 10);
        },
        setModel: async () => undefined,
        setMode: async () => undefined,
        answerPermission: async () => undefined,
        dispose: async () => undefined,
      } as unknown as EngineAdapter;
    },
  );

  vi.spyOn(sm, 'changesDigest').mockResolvedValue('M src/foo.ts (+5 -2)');
  vi.spyOn(sm, 'changesDigestMany').mockResolvedValue('M src/foo.ts (+5 -2)');

  const rm = new RaceManager(sm, settings as never, { settleMsOverride: 20 });
  return { sm, rm, controllers };
}

async function seedStageRace(
  rm: RaceManager,
  sm: SessionManager,
  controllers: Map<string, SessionAdapterController>,
  stage: 'building' | 'auditing' | 'repairing' = 'building',
) {
  const host = await sm.create({ engine: 'dsh', cwd: state.dir, title: 'host' });
  const g: RaceGroup = rm.create({
    prompt: '修复文件预览宽度重叠问题',
    cwd: state.dir,
    roles: ROLES,
    parentSessionId: host.id,
  });
  g.stage = stage;
  g.finalPlan = '# Final Plan\nFix file preview width overlap.';
  g.finalPlanVersion = 1;
  if (stage === 'auditing') {
    g.sessions.builder = host.id;
  }
  if (stage === 'repairing') {
    const trigger = { passed: false, issues: ['Fix narrow pane overlap'], body: 'VERDICT: FAIL\n- Fix narrow pane overlap' };
    g.audit = trigger;
    g.repairRound = 1;
    g.repairHistory = [{ round: 1, trigger, startedAt: Date.now() }];
  }
  g.interrupted = true;
  rm.resume(g.id);
  const activeRole = stage === 'auditing' ? 'auditor' : 'builder';
  await waitUntil(() => {
    const sid = g.sessions[activeRole];
    return Boolean(sid && (controllers.get(sid)?.turns.length ?? 0) === 1);
  });
  const sid = g.sessions[activeRole]!;
  const ctrl = controllers.get(sid)!;
  return { g, sid, ctrl };
}

describe('RaceManager · interrupt takeover quiescence with real SessionManager', () => {
  it('mode=interrupt cleanly awaits ended turn unwind without AUTOMATED_PROMPT_BLOCKED, Returned unread, or orphan bubbles', async () => {
    const { sm, rm, controllers } = createHarness();
    const { g, sid: builderSid, ctrl: builderCtrl } = await seedStageRace(rm, sm, controllers, 'building');

    await expect(
      rm.sendSteering(g.id, builderSid, '快点啊，不要过度思考', [], {
        clientId: 'steer-int-1',
        mode: 'interrupt',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });

    await waitUntil(() => builderCtrl.turns.length === 2);

    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();
    expect(g.stage).toBe('building');
    expect(g.pendingSteers?.builder).toBeUndefined();
    expect(builderCtrl.overlapDetected).toBe(false);
    expect(builderCtrl.turns[1]?.text).toContain('刚才已按用户要求暂停当前执行步骤');
    expect(builderCtrl.turns[1]?.text).toContain('快点啊，不要过度思考');

    const followUpUserMsgs = sm
      .getMessages(builderSid)
      .filter((m) => m.kind === 'user' && m.text.includes('快点啊，不要过度思考'));
    expect(followUpUserMsgs).toHaveLength(1);

    builderCtrl.turns[1]!.finish('end_turn', 'Fixed width overlap.');
    await waitUntil(() => {
      const auditorSid = g.sessions.auditor;
      return Boolean(auditorSid && (controllers.get(auditorSid)?.turns.length ?? 0) === 1);
    });
    controllers.get(g.sessions.auditor!)!.turns[0]!.finish('end_turn', 'VERDICT: PASS\nAll verified.');

    await waitUntil(() => g.stage === 'done');
    expect(g.delivered).toBe(true);
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();
  });

  it('promoteSteerId from queued after_turn cleanly interrupts and continues without AUTOMATED_PROMPT_BLOCKED', async () => {
    const { sm, rm, controllers } = createHarness();
    const { g, sid: builderSid, ctrl: builderCtrl } = await seedStageRace(rm, sm, controllers, 'building');

    await expect(
      rm.sendSteering(g.id, builderSid, '优先复用现有宽度计算函数', [], {
        clientId: 'steer-prom-1',
        mode: 'after_turn',
      }),
    ).resolves.toEqual({ delivery: 'queued_after_turn' });

    await expect(
      rm.sendSteering(g.id, builderSid, '', [], {
        mode: 'interrupt',
        promoteSteerId: 'steer-prom-1',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });

    await waitUntil(() => builderCtrl.turns.length === 2);
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();
    expect(g.pendingSteers?.builder).toBeUndefined();
    expect(builderCtrl.overlapDetected).toBe(false);
    expect(builderCtrl.turns[1]?.text).toContain('优先复用现有宽度计算函数');

    builderCtrl.turns[1]!.finish('end_turn', 'Done.');
    await waitUntil(() => {
      const auditorSid = g.sessions.auditor;
      return Boolean(auditorSid && (controllers.get(auditorSid)?.turns.length ?? 0) === 1);
    });
    controllers.get(g.sessions.auditor!)!.turns[0]!.finish('end_turn', 'VERDICT: PASS');
    await waitUntil(() => g.stage === 'done');
    expect(g.delivered).toBe(true);
  });

  it('microtask-only unwind (0ms delay, exact production race) cleanly dispatches Turn 2 without AUTOMATED_PROMPT_BLOCKED', async () => {
    const { sm, rm, controllers } = createHarness();
    const { g, sid: builderSid, ctrl: builderCtrl } = await seedStageRace(rm, sm, controllers, 'building');
    builderCtrl.cancelDelayMs = 0;
    builderCtrl.finallyDelayMs = 0;

    await expect(
      rm.sendSteering(g.id, builderSid, '不要过度思考直接改', [], {
        clientId: 'steer-int-0ms',
        mode: 'interrupt',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });

    await waitUntil(() => builderCtrl.turns.length === 2);
    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();
    expect(g.pendingSteers?.builder).toBeUndefined();
    expect(builderCtrl.overlapDetected).toBe(false);
    expect(builderCtrl.turns[1]?.text).toContain('不要过度思考直接改');
  });

  it('rapid back-to-back mode=interrupt while Turn 2 awaits waitTurnQuiescence merges both instructions without halting or stray cancel', async () => {
    const { sm, rm, controllers } = createHarness();
    const { g, sid: builderSid, ctrl: builderCtrl } = await seedStageRace(rm, sm, controllers, 'building');

    let releaseFinally!: () => void;
    builderCtrl.finallyDelayMs = 0;
    builderCtrl.finallyGate = new Promise<void>((resolve) => {
      releaseFinally = resolve;
    });

    const quiescenceSpy = vi.spyOn(sm, 'waitTurnQuiescence');
    await rm.sendSteering(g.id, builderSid, '指令一：快点改', [], {
      clientId: 'steer-rapid-1',
      mode: 'interrupt',
    });

    // Wait deterministically until Turn 2 has entered waitTurnQuiescence (held by Turn 1's finallyGate).
    await waitUntil(() => quiescenceSpy.mock.calls.length >= 1);
    const cancelsBeforeSecond = builderCtrl.cancelCalls;

    await expect(
      rm.sendSteering(g.id, builderSid, '指令二：补单测', [], {
        clientId: 'steer-rapid-2',
        mode: 'interrupt',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });

    // Stopping pre-dispatch Turn 2 must NOT send a stray adapter.cancel() to the already-ended adapter.
    expect(builderCtrl.cancelCalls).toBe(cancelsBeforeSecond);

    // Release Turn 1 unwind: Turn 2 should dispatch cleanly with BOTH merged instructions.
    releaseFinally();
    await waitUntil(() => builderCtrl.turns.length === 2);

    expect(g.error).toBeUndefined();
    expect(g.interrupted).toBeFalsy();
    expect(g.pendingSteers?.builder).toBeUndefined();
    expect(builderCtrl.overlapDetected).toBe(false);
    expect(builderCtrl.turns[1]?.text).toContain('指令一：快点改');
    expect(builderCtrl.turns[1]?.text).toContain('指令二：补单测');
  });

  it('stopRole while Turn 2 awaits waitTurnQuiescence immediately stops without stray adapter.cancel(), preserves user-abort classification, and returns steer unread', async () => {
    const { sm, rm, controllers } = createHarness();
    const { g, sid: builderSid, ctrl: builderCtrl } = await seedStageRace(rm, sm, controllers, 'building');

    let releaseFinally!: () => void;
    builderCtrl.finallyDelayMs = 0;
    builderCtrl.finallyGate = new Promise<void>((resolve) => {
      releaseFinally = resolve;
    });

    const quiescenceSpy = vi.spyOn(sm, 'waitTurnQuiescence');
    await rm.sendSteering(g.id, builderSid, '待停指令', [], {
      clientId: 'steer-stop-pre',
      mode: 'interrupt',
    });

    await waitUntil(() => quiescenceSpy.mock.calls.length >= 1);
    const cancelsBeforeStop = builderCtrl.cancelCalls;

    expect(rm.stopRole(g.id, 'builder')).toBe(true);
    // Wait BEFORE releasing finallyGate — stopRole must abort waitTurnQuiescence immediately, not block 4s!
    await waitUntil(() => Boolean(g.interrupted));

    expect(builderCtrl.cancelCalls).toBe(cancelsBeforeStop);
    expect(g.error).toMatch(/已手动停止|stopped manually/i);
    expect(g.pendingSteers?.builder?.[0]).toMatchObject({
      id: 'steer-stop-pre',
      status: 'returned',
      returnReason: 'halted',
    });

    releaseFinally();
    await flushMicrotasks(6);
    expect(builderCtrl.turns).toHaveLength(1);
    expect(sm.getMessages(builderSid).some((m) => m.kind === 'user' && m.text.includes('待停指令'))).toBe(false);
  });

  it('mode=interrupt works seamlessly on auditor (auditing) and builder (repairing) stages', async () => {
    const { sm, rm, controllers } = createHarness();

    // 1. Auditor in auditing stage
    const aud = await seedStageRace(rm, sm, controllers, 'auditing');
    await expect(
      rm.sendSteering(aud.g.id, aud.sid, '重点核查窄屏边界', [], {
        clientId: 'aud-int-1',
        mode: 'interrupt',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });
    await waitUntil(() => aud.ctrl.turns.length === 2);
    expect(aud.g.error).toBeUndefined();
    expect(aud.g.interrupted).toBeFalsy();
    expect(aud.ctrl.overlapDetected).toBe(false);
    expect(aud.ctrl.turns[1]?.text).toContain('重点核查窄屏边界');
    expect(aud.ctrl.turns[1]?.text).toContain('VERDICT: PASS');
    aud.ctrl.turns[1]!.finish('end_turn', 'VERDICT: PASS');
    await waitUntil(() => aud.g.stage === 'done');
    expect(aud.g.delivered).toBe(true);

    // 2. Builder in repairing stage
    const rep = await seedStageRace(rm, sm, controllers, 'repairing');
    await expect(
      rm.sendSteering(rep.g.id, rep.sid, '直接修宽窄阈值', [], {
        clientId: 'rep-int-1',
        mode: 'interrupt',
      }),
    ).resolves.toEqual({ delivery: 'interrupted_and_sent' });
    await waitUntil(() => rep.ctrl.turns.length === 2);
    expect(rep.g.error).toBeUndefined();
    expect(rep.g.interrupted).toBeFalsy();
    expect(rep.ctrl.overlapDetected).toBe(false);
    expect(rep.ctrl.turns[1]?.text).toContain('直接修宽窄阈值');
    expect(rep.ctrl.turns[1]?.text).toContain('REPAIR_DECISION');
  });

  it('genuine running turn still rejects direct RaceManager.prompt immediately with AUTOMATED_PROMPT_BLOCKED and zero orphan bubble', async () => {
    const { sm, rm, controllers } = createHarness();
    const { sid: builderSid } = await seedStageRace(rm, sm, controllers, 'building');

    const beforeCount = sm.getMessages(builderSid).length;
    await expect(rm.prompt(builderSid, 'rogue concurrent prompt')).rejects.toThrow(AUTOMATED_PROMPT_BLOCKED);
    expect(sm.getMessages(builderSid)).toHaveLength(beforeCount);
    expect(sm.getMessages(builderSid).some((m) => m.kind === 'user' && m.text.includes('rogue concurrent prompt'))).toBe(
      false,
    );
  });

  it('cancelling the race while Turn 2 awaits previous turn unwind aborts before announceUser and adapter.prompt', async () => {
    const { sm, rm, controllers } = createHarness();
    const { g, sid: builderSid, ctrl: builderCtrl } = await seedStageRace(rm, sm, controllers, 'building');
    let releaseFinally!: () => void;
    builderCtrl.finallyDelayMs = 0;
    builderCtrl.finallyGate = new Promise<void>((resolve) => {
      releaseFinally = resolve;
    });

    const quiescenceSpy = vi.spyOn(sm, 'waitTurnQuiescence');
    await rm.sendSteering(g.id, builderSid, '改用方案 B', [], {
      clientId: 'steer-cancel-race',
      mode: 'interrupt',
    });

    await waitUntil(() => quiescenceSpy.mock.calls.length >= 1);
    const cancelsBeforeRaceCancel = builderCtrl.cancelCalls;
    rm.cancel(g.id);
    expect(builderCtrl.cancelCalls).toBe(cancelsBeforeRaceCancel);
    releaseFinally();
    await flushMicrotasks(8);

    expect(g.stage).toBe('done');
    expect(g.outcome).toBe('aborted');
    expect(builderCtrl.turns).toHaveLength(1);
    expect(sm.getMessages(builderSid).some((m) => m.kind === 'user' && m.text.includes('改用方案 B'))).toBe(false);
  });

  it('stopRole during pre-dispatch waitTurnQuiescence on first turn rolls back buildingStartedFor (Contract 94)', async () => {
    const { sm, rm, controllers } = createHarness();
    const host = await sm.create({ engine: 'dsh', cwd: state.dir, title: 'host' });
    const g: RaceGroup = rm.create({
      prompt: '首轮未送达回滚检查',
      cwd: state.dir,
      roles: ROLES,
      parentSessionId: host.id,
    });
    g.stage = 'building';
    g.finalPlan = '# Final Plan\nDo work.';
    g.finalPlanVersion = 1;
    g.interrupted = true;

    let releaseQuiescence!: () => void;
    const quiescenceGate = new Promise<void>((resolve) => {
      releaseQuiescence = resolve;
    });
    let enteredWait = false;
    vi.spyOn(sm, 'waitTurnQuiescence').mockImplementation(async (_sid, signal) => {
      enteredWait = true;
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener('abort', () => resolve(), { once: true });
        void quiescenceGate.then(resolve);
      });
    });

    rm.resume(g.id);
    await waitUntil(() => enteredWait);
    expect(g.buildingStartedFor).toBe(g.sessions.builder);

    expect(rm.stopRole(g.id, 'builder')).toBe(true);
    await waitUntil(() => Boolean(g.interrupted));
    releaseQuiescence();
    await flushMicrotasks(4);

    expect(g.buildingStartedFor).toBeUndefined();
    expect(g.error).toMatch(/已手动停止|stopped manually/i);
    expect(controllers.get(g.sessions.builder!)?.turns ?? []).toHaveLength(0);
  });
});
