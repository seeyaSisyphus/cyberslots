/**
 * G5 用量时长检查点完备性一致性测试。
 *
 * 硬约束：严禁手造虚假 `InFlightUsageSnapshot`（例如手写 `durationMs`）绕过适配器，
 * 所有检查点行必须由真实 `TurnUsageAccumulator` 或真实 `OmpAdapter`（经公开 `FakeOmpTransport`）
 * 驱动 5 条检查点路径与 `flushBackgroundUsage`，逐条断言 `row.genMs` / `row.wallMs` /
 * `row.untimedOutput` 与账本汇总口径精确一致。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineEvent, SessionMeta } from '@shared/types';
import { mergeSessionUsageTotals, summarizeMessages } from '@shared/usageSummary';
import type { FacetedEngineAdapter } from '../../src/main/engine/EngineAdapter';
import { resolvePluginProtocolProfile } from '../../src/main/engine/plugins';
import { SessionManager } from '../../src/main/engine/SessionManager';
import { feedUsage, TurnUsageAccumulator } from '../../src/main/engine/turnUsage';
import { OmpAdapter } from '../../src/main/engine/omp/OmpAdapter';
import { assistantMessageEnd } from '../../src/main/engine/omp/fixtures/rpcSamples';
import { KapEventStream, type KapEventStreamHost } from '../../src/main/engine/kimi/kapEventStream';
import { KapSubagentEvents, type KapSubagentEventsHost } from '../../src/main/engine/kimi/kapSubagentEvents';
import { TurnLifecycleKernel } from '../../src/main/engine/ir';
import { DshAdapter } from '../../src/main/engine/dsh/DshAdapter';
import type { UsageRow } from '../../src/main/usage/usageLedger';
import {
  FakeDshHost,
  createTestLiveSession,
  createTestSessionManager,
  dshAdapterSeam,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../helpers/engineCompatibility/adapterTestSeams';
import { FakeOmpTransport } from '../helpers/engineCompatibility/ompDriver';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-usage-timing-conf-'));
  dirs.push(state.dir);
});

afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function makeSM(): SessionManager {
  return createTestSessionManager(state.dir, {
    cnyRate: 7.2,
    workspaces: [],
  }).sm;
}

function makeOmpMeta(id: string, cwd: string, modelId = 'wb/deepseek-v4.1-flash'): SessionMeta {
  return makeTestSessionMeta(id, 'omp', { cwd, modelId });
}

interface RealOmpRig {
  adapter: OmpAdapter;
  transport: FakeOmpTransport;
  events: EngineEvent[];
}

async function startRealOmpAdapter(
  sessionId: string,
  subDir: string,
  onEvent?: (event: EngineEvent) => void,
): Promise<RealOmpRig> {
  const work = join(state.dir, subDir);
  const cwd = join(work, 'cwd');
  const sessionDir = join(work, 'sessions');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });

  const events: EngineEvent[] = [];
  let transport: FakeOmpTransport | undefined;
  const adapter = new OmpAdapter(
    {
      cwd,
      sessionDir,
      turnTimeoutMin: 0,
      modelId: 'wb/deepseek-v4.1-flash',
      protocolProfile: resolvePluginProtocolProfile('omp')!,
      createTransport: (opts) => {
        transport = new FakeOmpTransport(opts, {
          sessionFile: join(sessionDir, `${sessionId}.jsonl`),
          autoCompletePrompts: false,
        });
        return transport;
      },
    },
    (event) => {
      events.push(event);
      onEvent?.(event);
    },
  );
  await adapter.start();
  if (!transport) throw new Error('FakeOmpTransport not instantiated on adapter.start()');
  return { adapter, transport, events };
}

function injectSession(
  sm: SessionManager,
  meta: SessionMeta,
  adapter: FacetedEngineAdapter,
): void {
  sessionManagerSeam(sm).sessions.set(
    meta.id,
    createTestLiveSession(meta, { adapter, adapterLastUsedAt: Date.now() }),
  );
}

async function flushLedger(sm: SessionManager): Promise<void> {
  await sessionManagerSeam(sm).usageCheckpointLedger.flush();
}

function checkpointRows(sm: SessionManager, sessionId: string): UsageRow[] {
  return (
    sessionManagerSeam(sm)
      .usageCheckpointLedger.entries()
      .find((entry) => entry.sessionId === sessionId)?.rows ?? []
  );
}

describe('G5 真实适配器与 TurnUsageAccumulator 驱动的检查点完备性', () => {
  it('路径1 (trackUsageCheckpoint · lossy usage)：真实 OmpAdapter 中止回合把去重 message_end.duration 写入 row.genMs 与 wallMs', async () => {
    const sm = makeSM();
    const meta = makeOmpMeta('s-lossy-usage', state.dir);
    const rig = await startRealOmpAdapter(meta.id, 'lossy-usage', (ev) => {
      if (ev.type === 'turn.started' || ev.type === 'turn.ended') {
        sessionManagerSeam(sm).trackUsageCheckpoint(meta.id, ev);
      }
    });
    injectSession(sm, meta, rig.adapter);

    const promptPromise = rig.adapter.prompt('first');
    await vi.waitFor(() => expect(rig.transport.promptRequestId).toBeTruthy());

    rig.transport.emitLate({ type: 'agent_start' });
    // 两条独立 assistant 消息分别带 duration，中间夹一条同 responseId 重复上报（应去重）
    rig.transport.emitLate(
      assistantMessageEnd(
        { input: 100, output: 25, cacheRead: 10 },
        { responseId: 'resp-1', duration: 1_400 },
      ),
    );
    rig.transport.emitLate(
      assistantMessageEnd(
        { input: 100, output: 25, cacheRead: 10 },
        { responseId: 'resp-1', duration: 1_400 },
      ),
    );
    rig.transport.emitLate(
      assistantMessageEnd(
        { input: 20, output: 15, cacheRead: 0 },
        { responseId: 'resp-2', duration: 600 },
      ),
    );
    rig.transport.emitLate({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'error', errorMessage: 'boom' },
    });
    rig.transport.emitLate({
      type: 'prompt_result',
      id: rig.transport.promptRequestId!,
      agentInvoked: true,
      status: 'error',
      error: 'boom',
      sessionSettled: true,
    });
    await promptPromise;

    await flushLedger(sm);
    const rows = checkpointRows(sm, meta.id);
    expect(rows).toHaveLength(1);
    const ended = rig.events.find((e) => e.type === 'turn.ended');
    expect(ended?.type).toBe('turn.ended');
    if (ended?.type === 'turn.ended') {
      expect(ended.apiDurationMs).toBe(2_000);
      expect(rows[0]).toMatchObject({
        genMs: 2_000,
        output: 40,
      });
      if ((ended.durationMs ?? 0) > 0) {
        expect(rows[0]!.wallMs).toBe(ended.durationMs);
      }
    }
    expect(rows[0]!.untimedOutput).toBeUndefined();
    expect(Reflect.get(rows[0]!, 'outputDurationMs')).toBeUndefined();
    await sm.disposeAll();
  });

  it('路径2 (trackUsageCheckpoint · lossy snapshot 兜底)：真实 OmpAdapter 无 event.usage 失败回合从 snapshotInFlightUsage 写入 genMs', async () => {
    const sm = makeSM();
    const meta = makeOmpMeta('s-lossy-snap', state.dir);
    const rig = await startRealOmpAdapter(meta.id, 'lossy-snap');
    injectSession(sm, meta, rig.adapter);

    const promptPromise = rig.adapter.prompt('crash mid turn');
    await vi.waitFor(() => expect(rig.transport.promptRequestId).toBeTruthy());

    rig.transport.emitLate({ type: 'agent_start' });
    rig.transport.emitLate(
      assistantMessageEnd(
        { input: 200, output: 40, cacheRead: 50 },
        { responseId: 'resp-snap-1', duration: 1_500 },
      ),
    );

    const seam = sessionManagerSeam(sm);
    seam.trackUsageCheckpoint(meta.id, { type: 'turn.started', turnId: 1 });
    // 模拟崩溃兜底：turn.ended(error) 不带 usage → 协调器调用真实 adapter.snapshotInFlightUsage(1)
    seam.trackUsageCheckpoint(meta.id, { type: 'turn.ended', turnId: 1, stopReason: 'error' });

    await flushLedger(sm);
    const rows = checkpointRows(sm, meta.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turnId: 1,
      input: 250,
      output: 40,
      cached: 50,
      genMs: 1_500,
      checkpointSource: 'inflight',
    });
    expect(rows[0]!.untimedOutput).toBeUndefined();
    expect(sm.sessionUsageCost(meta.id).ledger).toMatchObject({
      genMs: 1_500,
      rateMs: 1_500,
      rateOutput: 40,
    });

    await sm.disposeAll();
    await promptPromise.catch(() => undefined);
  });

  it('路径3 (sweepUsageCheckpoints)：真实 TurnUsageAccumulator 下 token 不变仅 genMs / untimedOutput 增长仍触发检查点更新', async () => {
    const sm = makeSM();
    const meta = makeOmpMeta('s-sweep', state.dir);
    const acc = new TurnUsageAccumulator({ profile: resolvePluginProtocolProfile('omp')!.usage });
    acc.openTurn(1);
    acc.add(
      { inputTokens: 100, outputTokens: 30, cachedInputTokens: 0 },
      { calls: 1, model: meta.modelId, timing: { genMs: 1_200 }, turnId: 1 },
    );

    const adapter = makeFakeEngineAdapter({
      snapshotInFlightUsage: (turnId) => acc.snapshotTurnInFlight(turnId ?? 1),
      takeBackgroundUsage: () => acc.takeBackground(),
    });
    injectSession(sm, meta, adapter);
    const seam = sessionManagerSeam(sm);
    seam.trackUsageCheckpoint(meta.id, { type: 'turn.started', turnId: 1 });
    seam.sweepUsageCheckpoints();
    await flushLedger(sm);

    expect(checkpointRows(sm, meta.id)).toHaveLength(1);
    expect(checkpointRows(sm, meta.id)[0]).toMatchObject({
      output: 30,
      genMs: 1_200,
    });

    // 第二步 A：仅增加 0-token genMs（token 与 calls 都不变），也必须单独触发检查点更新
    acc.add(
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      { calls: 0, model: meta.modelId, timing: { genMs: 800 }, turnId: 1 },
    );
    seam.sweepUsageCheckpoints();
    await flushLedger(sm);
    const genOnlyRows = checkpointRows(sm, meta.id);
    expect(genOnlyRows).toHaveLength(1);
    expect(genOnlyRows[0]).toMatchObject({
      output: 30,
      genMs: 2_000,
    });

    // 第二步 B：再追加一笔明确 untimed 的 output=20，验证速率分子扣出未计时下行
    acc.add(
      { inputTokens: 10, outputTokens: 20, cachedInputTokens: 0 },
      { calls: 1, model: meta.modelId, timing: { untimed: 'engine-no-signal' }, turnId: 1 },
    );

    seam.sweepUsageCheckpoints();
    await flushLedger(sm);
    const rows = checkpointRows(sm, meta.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      output: 50,
      genMs: 2_000,
      untimedOutput: 20,
    });
    // 速率分母=2_000，分子只计已计时的 30（扣除 untimedOutput 20）
    const cost = sm.sessionUsageCost(meta.id);
    expect(cost.ledger).toMatchObject({
      genMs: 2_000,
      rateMs: 2_000,
      rateOutput: 30,
    });
    const totals = mergeSessionUsageTotals(summarizeMessages([]), { ledger: cost.ledger });
    expect(totals.tokensPerSec).toBeCloseTo(15, 5);
    await sm.disposeAll();
  });

  it('路径4 (sm.close → checkpointInFlightUsage)：真实 OmpAdapter 在途关闭时准确转存 genMs 与 wallMs', async () => {
    const sm = makeSM();
    const meta = makeOmpMeta('s-close-inflight', state.dir);
    const rig = await startRealOmpAdapter(meta.id, 'close-inflight');
    injectSession(sm, meta, rig.adapter);

    const promptPromise = rig.adapter.prompt('closing mid turn');
    await vi.waitFor(() => expect(rig.transport.promptRequestId).toBeTruthy());

    sessionManagerSeam(sm).trackUsageCheckpoint(meta.id, { type: 'turn.started', turnId: 1 });
    await new Promise((r) => setTimeout(r, 15));
    rig.transport.emitLate({ type: 'agent_start' });
    rig.transport.emitLate(
      assistantMessageEnd(
        { input: 300, output: 55, cacheRead: 20 },
        { responseId: 'resp-close-1', duration: 2_300 },
      ),
    );

    await sm.close(meta.id);
    await flushLedger(sm);

    const rows = checkpointRows(sm, meta.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turnId: 1,
      input: 320,
      output: 55,
      cached: 20,
      genMs: 2_300,
      checkpointSource: 'inflight',
    });
    expect(rows[0]!.wallMs).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.untimedOutput).toBeUndefined();
    await promptPromise.catch(() => undefined);
    await sessionManagerSeam(sm).metaWriteChain;
    await sm.disposeAll();
  });

  it('路径5 (sm.disposeAll → checkpointAllInFlight)：真实 OmpAdapter 退出冲账落盘后新实例重建精确还原 genMs 与速率', async () => {
    const sm1 = makeSM();
    const meta = makeOmpMeta('s-dispose-all', state.dir);
    const rig = await startRealOmpAdapter(meta.id, 'dispose-all');
    injectSession(sm1, meta, rig.adapter);

    const promptPromise = rig.adapter.prompt('exit while running');
    await vi.waitFor(() => expect(rig.transport.promptRequestId).toBeTruthy());

    sessionManagerSeam(sm1).trackUsageCheckpoint(meta.id, { type: 'turn.started', turnId: 1 });
    await new Promise((r) => setTimeout(r, 15));
    rig.transport.emitLate({ type: 'agent_start' });
    rig.transport.emitLate(
      assistantMessageEnd(
        { input: 400, output: 70, cacheRead: 100 },
        { responseId: 'resp-dispose-1', duration: 3_100 },
      ),
    );

    await sm1.disposeAll();
    await promptPromise.catch(() => undefined);

    const sm2 = makeSM();
    sessionManagerSeam(sm2).sessions.set(meta.id, createTestLiveSession(meta));
    const rows = checkpointRows(sm2, meta.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turnId: 1,
      input: 500,
      output: 70,
      cached: 100,
      genMs: 3_100,
      checkpointSource: 'inflight',
    });
    expect(rows[0]!.wallMs).toBeGreaterThanOrEqual(1);
    const totals = mergeSessionUsageTotals(summarizeMessages([]), {
      ledger: sm2.sessionUsageCost(meta.id).ledger,
    });
    expect(totals.genMs).toBe(3_100);
    expect(totals.tokensPerSec).toBeCloseTo(70 / 3.1, 3);
    await sm2.disposeAll();
  });

  it('路径6 (flushBackgroundUsage)：真实 TurnUsageAccumulator 与 OmpAdapter 异步子代理携带池精准保留 genMs 与 untimedOutput', async () => {
    // A. 真实 TurnUsageAccumulator（含已计时 + 未计时子代理混合携带）
    const sm1 = makeSM();
    const meta1 = makeOmpMeta('s-bg-acc', state.dir);
    const acc = new TurnUsageAccumulator({ profile: resolvePluginProtocolProfile('omp')!.usage });
    acc.addBackground(
      { inputTokens: 120, outputTokens: 40, cachedInputTokens: 0 },
      { calls: 1, timing: { genMs: 2_000 } },
    );
    acc.addBackground(
      { inputTokens: 80, outputTokens: 60, cachedInputTokens: 0 },
      { calls: 1, timing: { untimed: 'engine-no-signal' } },
    );

    injectSession(
      sm1,
      meta1,
      makeFakeEngineAdapter({ takeBackgroundUsage: () => acc.takeBackground() }),
    );
    sessionManagerSeam(sm1).flushBackgroundUsage(meta1.id);
    await flushLedger(sm1);

    const rows1 = checkpointRows(sm1, meta1.id);
    expect(rows1).toHaveLength(1);
    expect(rows1[0]).toMatchObject({
      input: 200,
      output: 100,
      genMs: 2_000,
      untimedOutput: 60,
      checkpointSource: 'adapter',
    });
    expect(rows1[0]!.wallMs).toBeUndefined();
    expect(sm1.sessionUsageCost(meta1.id).ledger).toMatchObject({
      genMs: 2_000,
      rateMs: 2_000,
      rateOutput: 40,
    });
    await sm1.disposeAll();

    // B. 真实 OmpAdapter 回合后迟到 detached 子代理转写增量（含多时间戳）+ async-result → flushBackgroundUsage
    const sm2 = makeSM();
    const rig = await startRealOmpAdapter('s-bg-omp', 'bg-omp');
    const meta2 = makeOmpMeta('s-bg-omp', state.dir);
    injectSession(sm2, meta2, rig.adapter);

    const promptPromise = rig.adapter.prompt('main turn before late async');
    await vi.waitFor(() => expect(rig.transport.promptRequestId).toBeTruthy());
    const subFile = join(state.dir, 'bg-omp', 'LateJob.jsonl');
    writeFileSync(subFile, '', 'utf8');
    rig.transport.emitLate({ type: 'agent_start' });
    rig.transport.emitLate({
      type: 'tool_execution_start',
      toolCallId: 'call_bg_1',
      toolName: 'task',
      args: { tasks: [{ id: 'LateJob', description: 'late bg subagent' }] },
    });
    rig.transport.emitLate({
      type: 'subagent_lifecycle',
      payload: {
        id: 'LateJob',
        agent: 'task',
        parentToolCallId: 'call_bg_1',
        detached: true,
        status: 'started',
        sessionFile: subFile,
        index: 0,
      },
    });
    rig.transport.emitLate(
      assistantMessageEnd({ input: 50, output: 10 }, { responseId: 'resp-main', duration: 500 }),
    );
    rig.transport.emitLate({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' } });
    rig.transport.emitLate({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: true });
    rig.transport.emitLate({
      type: 'prompt_result',
      id: rig.transport.promptRequestId!,
      agentInvoked: true,
      status: 'completed',
      sessionSettled: true,
    });
    await promptPromise;

    // 回合结束后子代理继续写入转写增量（含 >= beginAt 的两条相邻时间戳）→ flushBackgroundUsage 入后台携带池
    const t0 = Date.now() + 100;
    writeFileSync(
      subFile,
      [
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0).toISOString(),
          message: {
            role: 'assistant',
            model: 'deepseek-v4.1-flash',
            usage: { input: 60, output: 15, cacheRead: 20, cacheWrite: 0 },
          },
        }),
        JSON.stringify({
          type: 'message',
          timestamp: new Date(t0 + 4_500).toISOString(),
          message: {
            role: 'assistant',
            model: 'deepseek-v4.1-flash',
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    sessionManagerSeam(sm2).flushBackgroundUsage(meta2.id, rig.adapter);
    await flushLedger(sm2);

    const rows2 = checkpointRows(sm2, meta2.id);
    expect(rows2).toHaveLength(1);
    expect(rows2[0]).toMatchObject({
      input: 90,
      cached: 20,
      output: 20,
      genMs: 4_500,
      checkpointSource: 'adapter',
    });
    expect(rows2[0]!.wallMs).toBeUndefined();
    await sm2.disposeAll();
  });

  it('Kimi 与 DSH 活跃回合子代理用量进入 subagent 槽（记入 untimedSubagentOutputTokens），不误算主线输出', async () => {
    // 1) Kimi: KapSubagentEvents -> KapEventStream.addSubagentStepUsage -> subagent lane
    const kimiEvents: EngineEvent[] = [];
    const kimiProfile = resolvePluginProtocolProfile('kimi')!.usage;
    const kimiKernel = new TurnLifecycleKernel({
      sessionId: 'kimi-conf-1',
      engine: 'kimi',
      emit: (e) => kimiEvents.push(e),
      toolCardOptions: { getCwd: () => state.dir, cleanTitle: 'always' },
    });
    let kimiStream!: KapEventStream;
    const kimiSubHost: KapSubagentEventsHost = {
      emitFrame: (frame) => kimiKernel.applyIntent(frame),
      displayView: () => ({ title: 'scan', toolKind: 'other' }),
      getCwd: () => state.dir,
      getSessionId: () => 'kimi-conf-1',
      getTurnId: () => 1,
      getCurrentTurn: () => 1,
      getWireGen: () => 0,
      isDisposed: () => false,
      isTerminated: () => false,
      feedWatchdog: () => undefined,
      audit: () => undefined,
      api: async () => ({ items: [] }),
      markSubagentHistoryReady: () => undefined,
      applyTaskFrame: () => undefined,
      applyTaskList: () => undefined,
      addSubagentStepUsage: (u, opts, tid) => kimiStream.addSubagentStepUsage(u, opts, tid),
    };
    const kimiSub = new KapSubagentEvents(kimiSubHost);
    const kimiHost: KapEventStreamHost = {
      applyDecodeResult: (result) => kimiKernel.applyDecodeResult(result),
      settleQuestionsOnTurnEnd: () => undefined,
      emitModels: () => undefined,
      syncModeFromEngine: () => false,
      requestPendingInteractions: () => undefined,
      displayView: () => ({ title: 'tool', toolKind: 'other' }),
      getCatalogEntries: () => [],
      getConfiguredModelId: () => 'kimi-k2',
      getCurModel: () => 'kimi-k2',
      setCurModel: () => undefined,
      getCurSwarm: () => false,
      setCurSwarm: () => undefined,
      getCurTower: () => false,
      setCurTower: () => undefined,
      getTurnId: () => 1,
      incrementTurnId: () => 1,
      setTurnIdIfGreater: () => undefined,
      getActive: () => undefined,
      clearActive: () => undefined,
      cancelPendingSteersOnTurnEnd: () => undefined,
      getBgTurns: () => [],
      setBgTurn: () => undefined,
      clearBgTurn: () => undefined,
      getCompactTurn: () => undefined,
      setCompactTurn: () => undefined,
      getLastMainEngineTurnId: () => undefined,
      setLastMainEngineTurnId: () => undefined,
      getLastGoalStatus: () => undefined,
      setLastGoalStatus: () => undefined,
      isTerminated: () => false,
      emitIdleIfSessionQuiescent: () => undefined,
      holdTool: () => undefined,
      releaseTool: () => undefined,
      refreshStatus: () => undefined,
    };
    kimiStream = new KapEventStream(kimiHost, kimiSub, kimiKernel, undefined, undefined, kimiProfile);
    kimiStream.resetTurnUsage(1);
    kimiSub.onSubagentLifecycle('subagent.spawned', {
      subagentId: 'k-sub-1',
      description: 'scan',
    });
    kimiSub.onSubagentLifecycle('subagent.completed', {
      subagentId: 'k-sub-1',
      usage: { inputOther: 100, inputCacheRead: 0, inputCacheCreation: 0, output: 80 },
    });
    const kimiSettled = kimiStream.finishTurnUsage(1);
    expect(kimiEvents.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'subagent:k-sub-1')).toBe(true);
    expect(kimiSettled).toMatchObject({
      inputTokens: 100,
      outputTokens: 80,
      untimedSubagentOutputTokens: 80,
      untimedOutputTokens: 80,
    });

    // 2) DSH: active turn subagent usage routes through addSubagentRaw
    const dshAdapter = new DshAdapter(
      { sessionId: 'dsh-conf-1', cwd: state.dir, permissionMode: 'default', turnTimeoutMin: 0 },
      new FakeDshHost(),
      () => undefined,
    );
    dshAdapterSeam(dshAdapter).onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    const internals = dshAdapter as unknown as {
      turnUsage: TurnUsageAccumulator;
      subagentRuntime: {
        host: {
          addTurnUsage: (
            raw: { input: number; cacheRead: number; cacheWrite: number; output: number },
            opts: { calls?: number; model?: string; toolCalls?: number },
          ) => void;
        };
      };
    };
    internals.subagentRuntime.host.addTurnUsage(
      { input: 60, cacheRead: 0, cacheWrite: 0, output: 45 },
      { calls: 1, model: 'deepseek-chat', toolCalls: 2 },
    );
    const dshSettled = internals.turnUsage.finish();
    expect(dshSettled).toMatchObject({
      inputTokens: 60,
      outputTokens: 45,
      toolCalls: 2,
      untimedSubagentOutputTokens: 45,
      untimedOutputTokens: 45,
    });
    await dshAdapter.dispose();
  });

  it('feedUsage 对多模型 byModel 分段不乘以 N 倍 genMs（总量精确守恒）', () => {
    const acc = new TurnUsageAccumulator({ profile: resolvePluginProtocolProfile('claude')!.usage });
    feedUsage(
      acc,
      {
        inputTokens: 300,
        outputTokens: 150,
        apiCalls: 3,
        byModel: [
          { model: 'm-a', inputTokens: 100, outputTokens: 100, calls: 2 },
          { model: 'm-b', inputTokens: 200, outputTokens: 50, calls: 1 },
        ],
      },
      { timing: { genMs: 3_000 } },
    );
    const settled = acc.finish();
    expect(settled).toMatchObject({
      inputTokens: 300,
      outputTokens: 150,
      genMs: 3_000,
      mainGenMs: 3_000,
    });
    expect(settled?.untimedOutputTokens).toBeUndefined();
  });
});
