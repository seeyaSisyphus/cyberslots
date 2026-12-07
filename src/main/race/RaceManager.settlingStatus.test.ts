/**
 * RaceManager settling-status integration tests:
 * proves that with real RaceManager + real SessionManager + real settleEngineTurn,
 * when `judge` (or `preJudge`) finishes a turn (`turn.ended` + `session.status: 'idle'`)
 * in `designate` or `auto` mode, EVERY `RaceEventEnvelope.viewModel` emitted during:
 *   1. the quiet window (`race.sync` via `RaceViewPushCoalescer`),
 *   2. synchronous `closeWindow()` / `recordUsage()` emits inside `onTurnEnded` (`race.roleTimer` / `race.stats` / `race.timer`),
 *   3. up to `stage === 'building'`
 * NEVER flashes `memberStatus === 'stopped'`, and `designate` never projects `preJudge`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/modelContextWindow', () => ({
  resolveModelContextWindow: async () => 128_000,
}));
vi.mock('../trust/trustService', () => ({
  UntrustedWorkspaceError: class extends Error {},
  trustService: {
    setKimiTrustBridge: () => undefined,
    listTrusted: () => [],
    isTrusted: async () => ({ trusted: true, source: 'store' }),
    confirm: async () => ({ propagated: true }),
    inheritTrusted: async () => undefined,
  },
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

import { IPC } from '@shared/ipc';
import type { RaceEventEnvelope, RaceRole } from '@shared/race';
import type { EngineEvent, SessionMeta } from '@shared/types';
import type { EngineAdapter } from '../engine/EngineAdapter';
import { SessionManager } from '../engine/SessionManager';
import { RaceManager } from './RaceManager';

const dirs: string[] = [];
const sessionManagers: SessionManager[] = [];
const raceManagers: RaceManager[] = [];

const VALID_FINAL_PLAN = [
  '# Final Implementation Plan',
  '',
  '## Goal',
  'Implement the requested widget change cleanly with full test coverage and verified types.',
  '',
  '## Approach and Steps',
  '1. Update the core module state handler to preserve active status across turn settlement.',
  '2. Verify view-model projection consistency across desktop and remote payloads.',
  '3. Run targeted vitest suites to ensure no regressions occur across stage transitions.',
  '',
  '## Acceptance Criteria',
  '- Zero status regressions during quiet-window and synchronous teardown emissions.',
].join('\n');

const VALID_PREJUDGE_OUTPUT = [
  '## 推荐策略',
  'adoptA',
  '',
  '## 一句话结论',
  'Racer A provides the cleanest implementation path.',
].join('\n');

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-settling-status-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const rm of raceManagers.splice(0)) rm.dispose();
  await Promise.all(sessionManagers.splice(0).map((m) => m.disposeAll()));
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function createHarness(settleMsOverride = 600) {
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
  sessionManagers.push(sm);

  const sinks = new Map<string, (event: EngineEvent) => void>();
  const prompts = new Map<string, { turnCount: number; resolveWait?: () => void }>();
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
        start: async () => ({ engineSessionId: `codex-${meta.id}` }),
        prompt: async () => {
          const entry = prompts.get(meta.id) ?? { turnCount: 0 };
          entry.turnCount += 1;
          prompts.set(meta.id, entry);
          sink({ type: 'turn.started', turnId: entry.turnCount });
          sink({ type: 'session.status', status: 'running' });
          entry.resolveWait?.();
          entry.resolveWait = undefined;
        },
        cancel: vi.fn(async () => undefined),
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      } as EngineAdapter;
    },
  );

  const raceManager = new RaceManager(sm, settings as never, {
    settleMsOverride,
    verifyMsOverride: settleMsOverride,
  });
  raceManagers.push(raceManager);

  const ipcEnvelopes: RaceEventEnvelope[] = [];
  const remoteEnvelopes: RaceEventEnvelope[] = [];
  raceManager.attach({
    isDestroyed: () => false,
    send: (channel: string, payload: RaceEventEnvelope) => {
      if (channel === IPC.raceEvent) ipcEnvelopes.push(payload);
    },
  } as unknown as WebContents);
  raceManager.setRemoteEmitter((_raceId, _event, envelope) => {
    remoteEnvelopes.push(envelope);
  });

  async function waitForRoleTurn(raceId: string, role: RaceRole, minTurn = 1): Promise<string> {
    // 预算 600 轮（每轮推进 20ms 虚拟时间并让出一次真实宏任务）：fake timers 下真正慢的是
    // 真实 fs / 子进程异步，满载 CI 上 100 轮真实耗时可能不够等它们落账 —— 实测在等 builder
    // 回合时超时（run 47789658943）。条件一满足就立刻返回，通过路径的行为与原来完全一致。
    for (let i = 0; i < 600; i++) {
      const g = raceManager.get(raceId);
      if (g?.error) throw new Error(`Race entered error while waiting for ${role}: ${g.error}`);
      const sid = g?.sessions[role];
      if (sid && (prompts.get(sid)?.turnCount ?? 0) >= minTurn) return sid;
      await vi.advanceTimersByTimeAsync(20);
    }
    throw new Error(`Timed out waiting for ${role} turn >= ${minTurn}`);
  }

  function finishSessionTurn(sessionId: string, text: string): void {
    const turnId = prompts.get(sessionId)?.turnCount ?? 1;
    const sink = sinks.get(sessionId)!;
    sink({ type: 'text.delta', turnId, text });
    sink({
      type: 'turn.ended',
      turnId,
      stopReason: 'end_turn',
      usage: { inputTokens: 120, outputTokens: 40 },
    });
    sink({ type: 'session.status', status: 'idle' });
  }

  return { sm, raceManager, ipcEnvelopes, remoteEnvelopes, waitForRoleTurn, finishSessionTurn };
}

describe('RaceManager · settling status prevents stopped flash during turn settlement', () => {
  it('designate mode: judge turn.ended + session.status=idle never flashes stopped across quiet window, closeWindow/recordUsage, up to building', async () => {
    vi.useFakeTimers();
    const { sm, raceManager, ipcEnvelopes, remoteEnvelopes, waitForRoleTurn, finishSessionTurn } = createHarness(600);

    const race = raceManager.create({
      prompt: 'Fix widget status',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      preJudgeMode: 'designate',
      designateStrategy: 'adoptA',
    });

    // 1. planning
    const sA1 = await waitForRoleTurn(race.id, 'racerA', 1);
    const sB1 = await waitForRoleTurn(race.id, 'racerB', 1);
    finishSessionTurn(sA1, 'Plan A implementation steps');
    finishSessionTurn(sB1, 'Plan B implementation steps');
    await vi.advanceTimersByTimeAsync(700);

    // 2. rebuttal
    expect(raceManager.get(race.id)?.stage).toBe('rebuttal');
    const sA2 = await waitForRoleTurn(race.id, 'racerA', 2);
    const sB2 = await waitForRoleTurn(race.id, 'racerB', 2);
    finishSessionTurn(sA2, 'Rebuttal A');
    finishSessionTurn(sB2, 'Rebuttal B');
    await vi.advanceTimersByTimeAsync(700);

    // 3. judging (designate auto-adopts and runs judge)
    expect(raceManager.get(race.id)?.stage).toBe('judging');
    const sJ = await waitForRoleTurn(race.id, 'judge', 1);
    const judgeWatchStartIdx = ipcEnvelopes.length;

    // Judge finishes its engine turn and SessionManager flips status -> 'idle'
    finishSessionTurn(sJ, VALID_FINAL_PLAN);
    expect(sm.metaOf(sJ)?.status).toBe('idle');
    expect(raceManager.isRoleTurnSettling(race.id, 'judge', sJ)).toBe(true);

    // Advance 300ms (past 250ms coalescer window, still inside 600ms quiet window) -> race.sync fires!
    await vi.advanceTimersByTimeAsync(300);
    expect(raceManager.get(race.id)?.stage).toBe('judging');
    expect(raceManager.get(race.id)?.finalPlan).toBeUndefined();

    const syncDuringQuiet = ipcEnvelopes
      .slice(judgeWatchStartIdx)
      .filter((e) => e.event.type === 'race.sync');
    expect(syncDuringQuiet.length).toBeGreaterThanOrEqual(1);
    for (const env of syncDuringQuiet) {
      expect(env.viewModel?.roleViews.judge?.memberStatus).toBe('running');
    }

    // Advance remaining 400ms -> settleEngineTurn fires onSettled -> closeWindow/recordUsage -> microtasks -> stage === 'building'
    await vi.advanceTimersByTimeAsync(400);
    await waitForRoleTurn(race.id, 'builder', 1);
    expect(raceManager.get(race.id)?.stage).toBe('building');

    const watchedIpc = ipcEnvelopes.slice(judgeWatchStartIdx);
    const watchedRemote = remoteEnvelopes.slice(judgeWatchStartIdx);
    expect(watchedIpc.length).toBe(watchedRemote.length);

    // Verify synchronous closeWindow/recordUsage emits happened while finalPlan was not yet finalized and kept judge running
    const statsOrTimerEnvs = watchedIpc.filter(
      (e) =>
        (e.event.type === 'race.stats' || e.event.type === 'race.timer' || e.event.type === 'race.roleTimer') &&
        e.viewModel?.stage === 'judging' &&
        !e.viewModel?.hasFinalPlan,
    );
    expect(statsOrTimerEnvs.length).toBeGreaterThanOrEqual(1);
    for (const env of statsOrTimerEnvs) {
      expect(env.viewModel?.roleViews.judge?.memberStatus).toBe('running');
    }

    // Verify EVERY single RaceEventEnvelope.viewModel in this window NEVER had judge === 'stopped' and NEVER leaked preJudge
    for (const env of [...watchedIpc, ...watchedRemote]) {
      const vm = env.viewModel;
      expect(vm).toBeDefined();
      expect(vm?.roleViews.judge?.memberStatus).not.toBe('stopped');
      expect(vm?.roles.preJudge).toBeUndefined();
      expect(vm?.roleViews.preJudge).toBeUndefined();
      expect(vm?.pitRoles).not.toContain('preJudge');
    }

    const buildingStageEnv = watchedIpc.find(
      (e) => e.event.type === 'race.stage' && e.event.stage === 'building',
    );
    expect(buildingStageEnv?.viewModel?.roleViews.judge?.memberStatus).toBe('finished');
  });

  it('auto mode: preJudge and judge never flash stopped during quiet window, closeWindow/recordUsage, up to building', async () => {
    vi.useFakeTimers();
    const { sm, raceManager, ipcEnvelopes, waitForRoleTurn, finishSessionTurn } = createHarness(600);

    const race = raceManager.create({
      prompt: 'Fix widget status in auto mode',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        preJudge: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      preJudgeMode: 'auto',
    });

    // 1. planning
    const sA1 = await waitForRoleTurn(race.id, 'racerA', 1);
    const sB1 = await waitForRoleTurn(race.id, 'racerB', 1);
    finishSessionTurn(sA1, 'Plan A implementation steps');
    finishSessionTurn(sB1, 'Plan B implementation steps');
    await vi.advanceTimersByTimeAsync(700);

    // 2. rebuttal
    const sA2 = await waitForRoleTurn(race.id, 'racerA', 2);
    const sB2 = await waitForRoleTurn(race.id, 'racerB', 2);
    finishSessionTurn(sA2, 'Rebuttal A');
    finishSessionTurn(sB2, 'Rebuttal B');
    await vi.advanceTimersByTimeAsync(700);

    // 3. judging -> preJudge runs first
    expect(raceManager.get(race.id)?.stage).toBe('judging');
    const sPre = await waitForRoleTurn(race.id, 'preJudge', 1);
    const preWatchIdx = ipcEnvelopes.length;
    finishSessionTurn(sPre, VALID_PREJUDGE_OUTPUT);
    expect(sm.metaOf(sPre)?.status).toBe('idle');

    // Inside quiet window for preJudge
    await vi.advanceTimersByTimeAsync(300);
    const preSyncs = ipcEnvelopes.slice(preWatchIdx).filter((e) => e.event.type === 'race.sync');
    expect(preSyncs.length).toBeGreaterThanOrEqual(1);
    for (const env of preSyncs) {
      expect(env.viewModel?.roleViews.preJudge?.memberStatus).toBe('running');
    }
    const remotePre = raceManager.remoteViewModel(race.id);
    expect(remotePre?.roleViews.preJudge?.status).toBe('idle');
    expect(remotePre?.roleViews.preJudge?.active).toBe(true);
    expect(remotePre?.viewModel?.roleViews.preJudge?.memberStatus).toBe('running');

    // Settle preJudge -> auto-adopts -> judge starts
    await vi.advanceTimersByTimeAsync(400);
    for (const env of ipcEnvelopes.slice(preWatchIdx)) {
      expect(env.viewModel?.roleViews.preJudge?.memberStatus).not.toBe('stopped');
    }

    const sJ = await waitForRoleTurn(race.id, 'judge', 1);
    const judgeWatchIdx = ipcEnvelopes.length;
    finishSessionTurn(sJ, VALID_FINAL_PLAN);
    expect(sm.metaOf(sJ)?.status).toBe('idle');

    // Quiet window race.sync for judge
    await vi.advanceTimersByTimeAsync(300);
    const judgeSyncs = ipcEnvelopes.slice(judgeWatchIdx).filter((e) => e.event.type === 'race.sync');
    expect(judgeSyncs.length).toBeGreaterThanOrEqual(1);
    for (const env of judgeSyncs) {
      expect(env.viewModel?.roleViews.judge?.memberStatus).toBe('running');
    }
    const remoteJudge = raceManager.remoteViewModel(race.id);
    expect(remoteJudge?.roleViews.judge?.status).toBe('idle');
    expect(remoteJudge?.roleViews.judge?.active).toBe(true);
    expect(remoteJudge?.viewModel?.roleViews.judge?.memberStatus).toBe('running');
    const explicitHead = raceManager.nextRemoteViewHead(race.id);
    const remoteJudgeWithHead = raceManager.remoteViewModel(race.id, { head: explicitHead });
    expect(remoteJudgeWithHead?.seq).toBe(explicitHead.seq);
    expect(remoteJudgeWithHead?.roleViews.judge?.active).toBe(true);
    expect(remoteJudgeWithHead?.viewModel?.roleViews.judge?.memberStatus).toBe('running');

    // Settle judge -> building
    await vi.advanceTimersByTimeAsync(400);
    await waitForRoleTurn(race.id, 'builder', 1);
    expect(raceManager.get(race.id)?.stage).toBe('building');

    for (const env of ipcEnvelopes.slice(judgeWatchIdx)) {
      expect(env.viewModel?.roleViews.judge?.memberStatus).not.toBe('stopped');
    }
  });
});

describe('RaceManager · host deletion cascade', () => {
  it('onSessionDeleted terminates active and interrupted races of the deleted host without touching other hosts or writing to deleted host', async () => {
    vi.useFakeTimers();
    const { sm, raceManager, ipcEnvelopes, remoteEnvelopes, waitForRoleTurn, finishSessionTurn } = createHarness(600);

    const host = await sm.create({ engine: 'codex', cwd: state.dir, title: 'Host 1' });
    const hostInterrupted = await sm.create({ engine: 'codex', cwd: state.dir, title: 'Host Int' });
    const otherHost = await sm.create({ engine: 'codex', cwd: state.dir, title: 'Host 2' });

    const promptSpy = vi.spyOn(sm, 'prompt');
    const appendSystemSpy = vi.spyOn(sm, 'appendSystemText');
    const linkChangesSpy = vi.spyOn(sm, 'linkChanges');

    const roles = {
      racerA: { engine: 'codex' as const, modelId: 'gpt-5' },
      racerB: { engine: 'codex' as const, modelId: 'gpt-5' },
      judge: { engine: 'codex' as const, modelId: 'gpt-5' },
      builder: { engine: 'codex' as const, modelId: 'gpt-5' },
      auditor: { engine: 'codex' as const, modelId: 'gpt-5' },
    };

    // §4.3A：同一宿主同时最多 1 场未完结赛马；先建并取消 raceAlreadyDone，随后再建 raceActive
    const raceAlreadyDone = raceManager.create({
      parentSessionId: host.id,
      prompt: 'Already finished race on deleted host',
      cwd: state.dir,
      roles,
    });
    raceManager.cancel(raceAlreadyDone.id);
    await raceManager.flushHostDeliveries();

    const raceActive = raceManager.create({
      parentSessionId: host.id,
      prompt: 'Active race on deleted host',
      cwd: state.dir,
      roles,
    });
    const raceInterrupted = raceManager.create({
      parentSessionId: hostInterrupted.id,
      prompt: 'Interrupted race on deleted host',
      cwd: state.dir,
      roles,
    });
    const raceOtherHost = raceManager.create({
      parentSessionId: otherHost.id,
      prompt: 'Race on surviving host',
      cwd: state.dir,
      roles,
    });

    await waitForRoleTurn(raceActive.id, 'racerA', 1);
    const intA = await waitForRoleTurn(raceInterrupted.id, 'racerA', 1);
    await waitForRoleTurn(raceOtherHost.id, 'racerA', 1);

    // Put raceInterrupted into halted state (`interrupted = true` before deletion)
    raceManager.stopRole(raceInterrupted.id, 'racerA');
    finishSessionTurn(intA, 'partial');
    await vi.advanceTimersByTimeAsync(100);

    promptSpy.mockClear();
    appendSystemSpy.mockClear();
    linkChangesSpy.mockClear();
    const beforeDeleteIpcCount = ipcEnvelopes.length;
    const beforeDeleteRemoteCount = remoteEnvelopes.length;

    // Simulate host deletion while `hasSession(host.id)` is deleted before/after
    await sm.delete(host.id);
    raceManager.onSessionDeleted(host.id);
    await sm.delete(hostInterrupted.id);
    raceManager.onSessionDeleted(hostInterrupted.id);
    await raceManager.flushHostDeliveries();

    expect(raceManager.get(raceActive.id)?.stage).toBe('done');
    expect(raceManager.get(raceInterrupted.id)?.stage).toBe('done');
    expect(raceManager.get(raceOtherHost.id)?.stage).toBe('planning');

    const newIpcDone = ipcEnvelopes.slice(beforeDeleteIpcCount).filter((e) => e.event.type === 'race.done');
    const newRemoteDone = remoteEnvelopes.slice(beforeDeleteRemoteCount).filter((e) => e.event.type === 'race.done');
    expect(newIpcDone.map((e) => e.raceId).sort()).toEqual([raceActive.id, raceInterrupted.id].sort());
    expect(newRemoteDone.map((e) => e.raceId).sort()).toEqual([raceActive.id, raceInterrupted.id].sort());
    expect(newIpcDone.every((e) => e.event.type === 'race.done' && e.event.delivered === false && !e.event.overridden)).toBe(true);

    expect(promptSpy).not.toHaveBeenCalledWith(host.id, expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(appendSystemSpy).not.toHaveBeenCalledWith(host.id, expect.anything());
    expect(linkChangesSpy).not.toHaveBeenCalledWith(host.id, expect.anything());
    expect(appendSystemSpy).not.toHaveBeenCalledWith(hostInterrupted.id, expect.anything());

    // Even if onSessionDeleted is called BEFORE `sm.delete` flips `hasSession(otherHost.id)` to false,
    // `deletingHosts` synchronously suppresses delivery against `otherHost.id`.
    raceManager.onSessionDeleted(otherHost.id);
    await raceManager.flushHostDeliveries();
    expect(raceManager.get(raceOtherHost.id)?.stage).toBe('done');
    expect(appendSystemSpy).not.toHaveBeenCalledWith(otherHost.id, expect.anything());
    expect(promptSpy).not.toHaveBeenCalledWith(otherHost.id, expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
  });

  it('R11 P1-1：存活空闲裁判触发 revise（含 hadBanner 报错后二次修订）时，同步发出的每一条 IPC/Remote 信封均不得出现 judge.memberStatus=stopped', async () => {
    vi.useFakeTimers();
    const { sm, raceManager, ipcEnvelopes, remoteEnvelopes, waitForRoleTurn, finishSessionTurn } = createHarness(600);

    const race = raceManager.create({
      prompt: 'Revise envelope settling order test',
      cwd: state.dir,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'codex', modelId: 'gpt-5' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      preJudgeMode: 'off',
    });

    // 1. planning & rebuttal
    const sA1 = await waitForRoleTurn(race.id, 'racerA', 1);
    const sB1 = await waitForRoleTurn(race.id, 'racerB', 1);
    finishSessionTurn(sA1, 'Plan A');
    finishSessionTurn(sB1, 'Plan B');
    await vi.advanceTimersByTimeAsync(700);

    const sA2 = await waitForRoleTurn(race.id, 'racerA', 2);
    const sB2 = await waitForRoleTurn(race.id, 'racerB', 2);
    finishSessionTurn(sA2, 'Rebuttal A');
    finishSessionTurn(sB2, 'Rebuttal B');
    await vi.advanceTimersByTimeAsync(700);
    expect(raceManager.get(race.id)?.stage).toBe('judging');

    // 2. adopt → judge produces v1 and settles to idle
    raceManager.adopt(race.id, 'adoptA');
    const sJ = await waitForRoleTurn(race.id, 'judge', 1);
    finishSessionTurn(sJ, VALID_FINAL_PLAN);
    await vi.advanceTimersByTimeAsync(700);
    expect(raceManager.get(race.id)?.finalPlanVersion).toBe(1);
    expect(sm.metaOf(sJ)?.status).toBe('idle');

    // 3. 首次正常 revise：截获同步期间发出的全部 IPC 与 Remote 信封（含 race.timer / race.roleTimer）
    const start1 = ipcEnvelopes.length;
    const remoteStart1 = remoteEnvelopes.length;
    raceManager.revise(race.id, '补充边界回退校验');
    const syncIpc1 = ipcEnvelopes.slice(start1);
    const syncRemote1 = remoteEnvelopes.slice(remoteStart1);
    expect(syncIpc1.length).toBeGreaterThanOrEqual(1);
    expect(syncRemote1.length).toBeGreaterThanOrEqual(1);
    for (const env of [...syncIpc1, ...syncRemote1]) {
      expect(env.viewModel?.roleViews.judge?.memberStatus).toBe('running');
      expect(env.viewModel?.roleViews.judge?.canStop).toBe(true);
    }

    // 4. 裁判输出不可审计方案 → 落 race.error 保留 v1（hadBanner=true），再发二次 revise → 含 race.stage 在内全部信封零帧 stopped
    await waitForRoleTurn(race.id, 'judge', 2);
    finishSessionTurn(sJ, '已完成');
    await vi.advanceTimersByTimeAsync(700);
    expect(raceManager.get(race.id)?.error).toBeTruthy();
    expect(sm.metaOf(sJ)?.status).toBe('idle');

    const start2 = ipcEnvelopes.length;
    const remoteStart2 = remoteEnvelopes.length;
    raceManager.revise(race.id, '请输出完整可审计方案');
    const syncIpc2 = ipcEnvelopes.slice(start2);
    const syncRemote2 = remoteEnvelopes.slice(remoteStart2);
    expect(syncIpc2.some((e) => e.event.type === 'race.stage')).toBe(true);
    for (const env of [...syncIpc2, ...syncRemote2]) {
      expect(env.viewModel?.roleViews.judge?.memberStatus).toBe('running');
      expect(env.viewModel?.roleViews.judge?.canStop).toBe(true);
    }
  });
});
