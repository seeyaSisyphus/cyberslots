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
import { classifyRaceSnapshotPush, type RaceSnapshotCursor } from '@shared/raceSnapshotSync';
import type { EngineEvent, SessionMeta } from '@shared/types';
import { RaceManager } from './RaceManager';
import { RaceViewPushCoalescer } from './raceViewModel';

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

    const cancels = new Map<string, ReturnType<typeof vi.fn>>();
    vi.spyOn(smInternal, 'buildAdapter').mockImplementation(
    async (meta: SessionMeta, _resumeSessionId?: string, _startupFacts?: unknown, adapterEpoch = 0) => {
      const sink = smInternal.adapterEventSink(meta.id, adapterEpoch);
      sinks.set(meta.id, sink);
      const cancelSpy = vi.fn(async () => undefined);
      cancels.set(meta.id, cancelSpy);
      return {
        commandsReady: Promise.resolve(),
        start: async () => ({ engineSessionId: `kimi-${meta.id}` }),
        prompt: async () => {
          sink({ type: 'turn.started', turnId: 1 });
        },
        cancel: cancelSpy,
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
  return { sm, raceManager, sinks, events, cancels };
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

  it('空闲会话在 awaitingBgDrain 期间调 cancelTurn：立刻按 cancelled 结算且不透传 adapter.cancel 污染下一回合', async () => {
    const { sm, raceManager, sinks, cancels } = createHarness();
    const meta = await sm.createRaceRole({
      raceId: 'race-cancel-bg',
      title: 'builder',
      engine: 'claude',
      cwd: state.dir,
      modelId: 'sonnet',
    });

    const race = {
      id: 'race-cancel-bg',
      prompt: 'fix bug',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'claude', modelId: 'sonnet' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'claude', modelId: 'sonnet' },
        builder: { engine: 'claude', modelId: 'sonnet' },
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

    const settled = vi.fn();
    const unsub = raceManager.onTurnEnded(meta.id, settled);
    await raceManager.prompt(meta.id, 'implement');
    sinks.get(meta.id)!({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true });
    sinks.get(meta.id)!({ type: 'session.status', status: 'idle' });
    expect(sm.isSessionBusy(meta.id)).toBe(false);
    expect(raceManager.isAwaitingBgDrain(meta.id)).toBe(true);

    raceManager.cancelTurn(meta.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(cancels.get(meta.id)).not.toHaveBeenCalled();
    expect(raceManager.isAwaitingBgDrain(meta.id)).toBe(false);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]?.[0]).toBe('cancelled');
    unsub();
  });

  it('SessionManager.messageStampForRemote 在 pendingEvict 异步落盘窗口期间返回权威 rev 且覆盖 cold journal', async () => {
    const { sm } = createHarness();
    const meta = await sm.createRaceRole({
      raceId: 'race-stamp',
      title: 'auditor',
      engine: 'kimi',
      cwd: state.dir,
      modelId: 'k3.1-pro',
    });
    const store = (sm as unknown as {
      messageStore: {
        fold(id: string, ev: EngineEvent): unknown;
        evict(id: string): Promise<void>;
      };
    }).messageStore;
    store.fold(meta.id, { type: 'turn.started', turnId: 1 });
    store.fold(meta.id, { type: 'text.delta', turnId: 1, text: 'working' });
    const residentStamp = sm.messageStampForRemote(meta.id);
    expect(residentStamp).toMatch(/^r\d+$/);

    const evictPromise = store.evict(meta.id);
    // While async disk write is in flight, stamp stays authoritative rev rather than regressing to '0'/stale file
    expect(sm.messageStampForRemote(meta.id)).toBe(residentStamp);
    await evictPromise;

    const coldStamp = sm.messageStampForRemote(meta.id);
    expect(coldStamp).toBeDefined();
    expect(coldStamp).not.toBe('0');

    // Appending a journal file in cold state changes the stamp immediately
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(state.dir, 'messages', `${meta.id}.journal.jsonl`), '{"op":"noop"}\n', 'utf8');
    const journaledStamp = sm.messageStampForRemote(meta.id);
    expect(journaledStamp).toContain('+j');
    expect(journaledStamp).not.toBe(coldStamp);
  });

  it('远程合并推送通过 nextRemoteViewHead 保持 (producerEpoch, seq) 连续，不因 250ms 合并吞帧触发假 gap', () => {
    vi.useFakeTimers();
    const { raceManager } = createHarness();
    const race: RaceGroup = {
      id: 'race-seq',
      prompt: 'seq check',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'kimi', modelId: 'k3.1-pro' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'kimi', modelId: 'k3.1-pro' },
        builder: { engine: 'kimi', modelId: 'k3.1-pro' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      stage: 'planning',
      sessions: {},
      finalPlanVersion: 0,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    registerRace(raceManager, race);

    let cursor: RaceSnapshotCursor | undefined;
    const decisions: string[] = [];
    const pushedSeqs: number[] = [];
    const coalescer = new RaceViewPushCoalescer({
      windowMs: 250,
      onFlush: (raceId) => {
        const g = raceManager.get(raceId)!;
        const head = raceManager.nextRemoteViewHead(raceId, g.revision ?? 0);
        pushedSeqs.push(head.seq);
        const res = classifyRaceSnapshotPush(cursor, { ...head, hasSnapshot: true });
        decisions.push(res.kind);
        if (res.kind === 'apply' && res.nextCursor) cursor = res.nextCursor;
      },
    });
    raceManager.setRemoteEmitter((raceId, event) => coalescer.schedule(raceId, event));

    expect(raceManager.remoteViewHead('race-seq')?.seq).toBe(0);

    // 多个非即时事件在 250ms 窗口内合并
    raceManager.emit('race-seq', { type: 'race.timer', stageAt: 100 });
    raceManager.emit('race-seq', { type: 'race.roleTimer', roleAt: { racerA: 101 } });
    raceManager.emit('race-seq', { type: 'race.sync' });
    expect(pushedSeqs).toEqual([]);
    expect(raceManager.viewHead('race-seq')?.seq).toBe(3);
    expect(raceManager.remoteViewHead('race-seq')?.seq).toBe(0);

    vi.advanceTimersByTime(250);
    expect(pushedSeqs).toEqual([1]);
    expect(raceManager.remoteViewHead('race-seq')?.seq).toBe(1);

    // 再来一个非即时事件被紧随其后的即时事件抢占合并，仍应连续分配 seq=2
    raceManager.emit('race-seq', { type: 'race.timer', stageAt: 200 });
    raceManager.emit('race-seq', { type: 'race.stage', stage: 'judging' });
    expect(raceManager.viewHead('race-seq')?.seq).toBe(5);
    expect(pushedSeqs).toEqual([1, 2]);
    expect(decisions).toEqual(['apply', 'apply']);
    expect(raceManager.remoteViewHead('race-seq')?.seq).toBe(2);

    coalescer.dispose();
  });
});
