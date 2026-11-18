/**
 * RaceManager background-drain lifecycle tests:
 * proves `turn.ended { backgroundPending: true }` keeps `awaitingBgDrain` active,
 * syncs `RaceGroup.bgDrainSessions`, emits `race.bgDrain`, strips transient runtime
 * state on `persist()`, and clears cleanly when drain completes or race finishes.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
// 后台任务台账与本用例无关：本地 stub 掉，避免被引擎层无关改动牵连。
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
// steer 回声追踪与本用例无关：本地 stub 掉，避免被引擎层无关改动牵连。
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
import type { RaceEvent, RaceGroup } from '@shared/race';
import type { EngineEvent, SessionMeta } from '@shared/types';
import { RaceManager } from './RaceManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-bg-drain-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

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

  const sinks = new Map<string, (event: EngineEvent) => void>();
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
      sinks.set(meta.id, sink);
      return {
        commandsReady: Promise.resolve(),
        start: async () => ({ engineSessionId: `kimi-${meta.id}` }),
        prompt: async () => {
          sink({ type: 'turn.started', turnId: 1 });
        },
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      } as EngineAdapter;
    },
  );

  const raceManager = new RaceManager(sm, settings as never);
  const events: Array<{ raceId: string; event: RaceEvent }> = [];
  raceManager.setRemoteEmitter((raceId, event) => {
    events.push({ raceId, event });
  });
  return { sm, raceManager, sinks, events };
}

function registerRace(raceManager: RaceManager, group: RaceGroup): void {
  const internal = raceManager as unknown as {
    orchestrator: { groups: Map<string, RaceGroup> };
  };
  internal.orchestrator.groups.set(group.id, group);
}

describe('RaceManager · awaitingBgDrain 运行态同步与清理', () => {
  it('turn.ended(backgroundPending=true) + session idle 期间维持 bgDrainSessions 并推送 race.bgDrain；落盘剔除且 drain 收尾自动清除', async () => {
    vi.useFakeTimers();
    const { sm, raceManager, sinks, events } = createHarness();
    const meta = await sm.createRaceRole({
      raceId: 'race-1',
      title: 'builder',
      engine: 'kimi',
      cwd: state.dir,
      modelId: 'k3.1-pro',
    });

    const race = {
      id: 'race-1',
      prompt: 'fix bug',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'kimi', modelId: 'k3.1-pro' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'kimi', modelId: 'k3.1-pro' },
        builder: { engine: 'kimi', modelId: 'k3.1-pro' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      stage: 'building',
      sessions: { builder: meta.id },
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 1,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as RaceGroup;
    registerRace(raceManager, race);

    const settled = vi.fn();
    const unsub = raceManager.onTurnEnded(meta.id, settled);
    await raceManager.prompt(meta.id, 'repair');

    const sink = sinks.get(meta.id)!;
    sink({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true });
    sink({ type: 'session.status', status: 'idle' });

    expect(raceManager.isAwaitingBgDrain(meta.id)).toBe(true);
    expect(raceManager.get('race-1')?.bgDrainSessions).toEqual([meta.id]);
    expect(events.some((e) => e.raceId === 'race-1' && e.event.type === 'race.bgDrain' && e.event.sessionId === meta.id && e.event.awaiting)).toBe(true);
    expect(settled).not.toHaveBeenCalled();

    // 持久化必须剔除运行时 bgDrainSessions 与 roleAt，不写入 races.json
    race.roleAt = { builder: Date.now() - 30_000 };
    raceManager.persist(raceManager.list());
    const saved = JSON.parse(readFileSync(join(state.dir, 'races.json'), 'utf8')) as { races: RaceGroup[] };
    expect(saved.races[0]?.bgDrainSessions).toBeUndefined();
    expect(saved.races[0]?.roleAt).toBeUndefined();

    // 后台结果接续回合收尾（backgroundPending=false）→ 解除挂起并清除 bgDrainSessions
    sink({ type: 'turn.started', turnId: 2 });
    sink({ type: 'turn.ended', turnId: 2, stopReason: 'background', backgroundPending: false });
    sink({ type: 'session.status', status: 'idle' });

    expect(raceManager.isAwaitingBgDrain(meta.id)).toBe(false);
    expect(raceManager.get('race-1')?.bgDrainSessions).toBeUndefined();
    expect(events.some((e) => e.raceId === 'race-1' && e.event.type === 'race.bgDrain' && e.event.sessionId === meta.id && !e.event.awaiting)).toBe(true);

    await vi.advanceTimersByTimeAsync(2_100);
    expect(settled).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('race.done 收官自动清理残留的 bgDrainSessions；取消订阅同样清空标记', async () => {
    const { sm, raceManager, sinks, events } = createHarness();
    const meta = await sm.createRaceRole({
      raceId: 'race-2',
      title: 'builder',
      engine: 'kimi',
      cwd: state.dir,
      modelId: 'k3.1-pro',
    });

    const race = {
      id: 'race-2',
      prompt: 'fix bug',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'kimi', modelId: 'k3.1-pro' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'kimi', modelId: 'k3.1-pro' },
        builder: { engine: 'kimi', modelId: 'k3.1-pro' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      stage: 'building',
      sessions: { builder: meta.id },
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as RaceGroup;
    registerRace(raceManager, race);

    const unsub = raceManager.onTurnEnded(meta.id, vi.fn());
    await raceManager.prompt(meta.id, 'repair');
    sinks.get(meta.id)!({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true });
    expect(raceManager.isAwaitingBgDrain(meta.id)).toBe(true);
    expect(raceManager.get('race-2')?.bgDrainSessions).toEqual([meta.id]);

    // simulate race finish
    race.stage = 'done';
    raceManager.emit('race-2', { type: 'race.done', delivered: false });

    expect(raceManager.isAwaitingBgDrain(meta.id)).toBe(false);
    expect(raceManager.get('race-2')?.bgDrainSessions).toBeUndefined();
    expect(events.filter((e) => e.event.type === 'race.bgDrain' && !e.event.awaiting)).toHaveLength(0);
    unsub();
  });
});
