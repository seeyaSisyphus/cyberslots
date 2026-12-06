import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, SessionMeta, SessionUsageCost } from '@shared/types';
import {
  createTestLiveSession,
  createTestSessionManager,
  installMethodSpy,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

interface OwnUsageCost {
  cost: SessionUsageCost;
  rows: { calls: number; input: number; output: number; cached: number };
  genMs: number;
  rateMs: number;
  rateOutput: number;
}

import { projectMetasForBroadcast, SessionManager } from './SessionManager';
import { createXAgentSessionPort } from '../xagent/sessionPortImpl';

describe('SessionManager S2/S3/S4/S5 seams', () => {
  const dirs: string[] = [];
  const managers: SessionManager[] = [];

  beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'sm-xagent-seams-'));
    dirs.push(state.dir);
  });

  afterEach(async () => {
    for (const sm of managers.splice(0)) {
      await sm.flushMessageWrites().catch(() => undefined);
      await sm.disposeAll().catch(() => undefined);
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function makeSM(): SessionManager {
    const { sm } = createTestSessionManager(state.dir, { engineDefaults: {}, mcpManager: false });
    managers.push(sm);
    return sm;
  }

  it('S2: PermissionRouter routes prefixes cleanly while keeping legacy interceptor compatible', () => {
    const sm = makeSM();
    const xagentHandler = vi.fn().mockReturnValue(true);
    const legacyInterceptor = vi.fn().mockReturnValue(true);

    const dispose = sm.registerPermissionHandler('xagent:', xagentHandler);
    sm.setPermissionInterceptor(legacyInterceptor);

    // 本用例守的是 PermissionRouter 的**同步**前缀路由：路由命中即返回，不产生 Promise；
    // 刻意不 await，否则「路由被推迟到微任务」的退化会被放行。
    void sm.answerPermission('s1', 'xagent:t1:r1', ['allow_once']);
    expect(xagentHandler).toHaveBeenCalledWith('xagent:t1:r1', 'allow_once');
    expect(legacyInterceptor).not.toHaveBeenCalled();

    void sm.answerPermission('s1', 'other:r2', 'allow');
    expect(legacyInterceptor).toHaveBeenCalledWith('other:r2', 'allow');

    dispose();
    void sm.answerPermission('s1', 'xagent:t1:r1', 'allow_once');
    expect(xagentHandler).toHaveBeenCalledTimes(1);
    expect(legacyInterceptor).toHaveBeenCalledWith('xagent:t1:r1', 'allow_once');
  });

  it('S3 & S4: injectHostEvent folds tool.upsert / permission / host background tasks safely without engine reset wipe', () => {
    const sm = makeSM();
    const sMeta = makeTestSessionMeta('parent-1', 'codex', {
      cwd: state.dir,
      chatMode: 'work',
      title: 'parent',
    });
    const seam = sessionManagerSeam(sm);
    seam.sessions.set('parent-1', createTestLiveSession(sMeta, { adapterEpoch: 1 }));
    seam.turnIdBase.set('parent-1', 100);

    const localEvents: EngineEvent[] = [];
    sm.subscribe('parent-1', (ev) => localEvents.push(ev));

    // Rejects unsupported event type
    expect(sm.injectHostEvent('parent-1', { type: 'turn.started', turnId: 1 })).toBe(false);

    // Injects tool.upsert WITHOUT double-adding turnIdBase=100
    expect(
      sm.injectHostEvent('parent-1', {
        type: 'tool.upsert',
        turnId: 5,
        toolCallId: 'xagent:t1',
        toolName: 'mcp__cyberslots-agents__delegate',
        toolKind: 'task',
        status: 'in_progress',
        title: 'Run helper',
      }),
    ).toBe(true);
    expect(localEvents.at(-1)).toMatchObject({ type: 'tool.upsert', turnId: 5, toolCallId: 'xagent:t1' });

    // Injects host background task and verifies it survives engine reset
    expect(
      sm.injectHostEvent('parent-1', {
        type: 'background.task.upsert',
        task: {
          id: 't1',
          kind: 'subagent',
          engine: 'codex',
          title: 'Delegate codex',
          status: 'running',
          startedAt: 10,
          updatedAt: 10,
          cancellable: true,
          tracking: 'live',
          source: 'derived',
          owner: 'host',
        },
      }),
    ).toBe(true);

    // Engine emits background.task.reset -> host task survives
    seam.onEngineEvent('parent-1', { type: 'background.task.reset' });
    const bgSnap = sm.backgroundTasksSnapshot('parent-1');
    expect(bgSnap?.tasks.map((t) => t.id)).toEqual(['t1']);

    // Closed session rejects injection
    sMeta.status = 'closed';
    expect(
      sm.injectHostEvent('parent-1', {
        type: 'permission.resolved',
        requestId: 'xagent:t1:r1',
        optionId: 'allow',
      }),
    ).toBe(false);
  });

  it('S5: derivedKind xagent hides from broadcast, avoids fork-branch treatment, and folds usage without inflating race bucket', async () => {
    const sm = makeSM();
    const parent = await sm.create({ engine: 'codex', cwd: state.dir, title: 'Host' });
    const child = await sm.create({
      engine: 'claude',
      cwd: state.dir,
      title: 'Child',
      derivedKind: 'xagent',
      parentSessionId: parent.id,
    });

    expect(child.derivedKind).toBe('xagent');
    expect(child.parentId).toBe(parent.id);
    expect(projectMetasForBroadcast(sm.list()).map((m) => m.id)).toEqual([parent.id]);

    const base = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    } satisfies SessionUsageCost;
    const ownUsageCost = (id: string): OwnUsageCost | undefined =>
      id === parent.id
        ? {
            cost: { ...base, costUsd: 2, byModel: [{ model: 'gpt-5', costUsd: 2, input: 10, output: 5, cached: 0 }] },
            rows: { calls: 1, input: 10, output: 5, cached: 0 },
            genMs: 100,
            rateMs: 100,
            rateOutput: 5,
          }
        : id === child.id
          ? {
              cost: { ...base, costUsd: 3, byModel: [{ model: 'sonnet', costUsd: 3, input: 20, output: 10, cached: 0 }] },
              rows: { calls: 1, input: 20, output: 10, cached: 0 },
              genMs: 200,
              rateMs: 200,
              rateOutput: 10,
            }
          : undefined;
    installMethodSpy(
      sm,
      'ownUsageCost',
      (_orig: (id: string) => OwnUsageCost | null) => (id: string) => ownUsageCost(id) ?? null,
    );

    sm.registerDerivedSessionsResolver('xagent', (pid) => (pid === parent.id ? [child.id] : []));
    const usage = sm.sessionUsageCost(parent.id);
    expect(usage.costUsd).toBe(5);
    expect(usage.byModel.map((m) => m.model).sort()).toEqual(['gpt-5', 'sonnet']);
    expect(usage.race.sessions).toBe(0);
    expect(usage.race.costUsd).toBe(0);
  });

  it('S6: derivedFamilyTimestamps bubbles registered resolver timestamps across ancestor chain without mutating meta.updatedAt', () => {
    const sm = makeSM();
    const baseMeta = (id: string, updatedAt: number, extra: Partial<SessionMeta> = {}): SessionMeta =>
      makeTestSessionMeta(id, 'codex', {
        cwd: state.dir,
        chatMode: 'work',
        updatedAt,
        ...extra,
      });
    const root = baseMeta('root', 100);
    const mid = baseMeta('mid', 200, { parentId: 'root', archived: true });
    const host = baseMeta('host', 300, { parentId: 'mid' });
    const other = baseMeta('other', 5000);

    const seam = sessionManagerSeam(sm);
    for (const m of [root, mid, host, other]) {
      seam.sessions.set(m.id, createTestLiveSession(m, { adapterEpoch: 1 }));
    }

    const dispose = sm.registerDerivedFamilyResolver('xagent', () => [
      { id: '__xagent__host', parentId: 'host', updatedAt: 9000 },
    ]);

    const sortedWithDerived = sm.list().filter((m) => !m.archived).map((m) => m.id);
    expect(sortedWithDerived).toEqual(['root', 'host', 'other']);
    const tsMap = sm.derivedFamilyTimestamps([root, mid, host, other]);
    expect(tsMap.get('root')).toBe(9000);
    expect(tsMap.get('host')).toBe(9000);
    // 契约 24：绝不改写宿主/祖先物理 updatedAt
    expect(root.updatedAt).toBe(100);
    expect(host.updatedAt).toBe(300);

    dispose();
    const sortedWithoutDerived = sm.list().filter((m) => !m.archived).map((m) => m.id);
    expect(sortedWithoutDerived).toEqual(['other', 'root', 'host']);
  });

  it('S7: snapshotSessionUsage folds live message turns and fresher in-flight usage without double-counting or grouping distortion', async () => {
    const { sm } = createTestSessionManager(state.dir, {
      cnyRate: 7.2,
      usageGrouping: { enabled: true },
      engineDefaults: {},
      mcpManager: false,
    });
    const seam = sessionManagerSeam(sm);
    const now = Date.now();
    const adapter = makeFakeEngineAdapter({
      snapshotInFlightUsage: () => ({
        inputTokens: 300_000,
        outputTokens: 3_000,
        cachedInputTokens: 100_000,
        apiCalls: 5,
        contextUsed: 42_000,
      }),
    });
    const childMeta = makeTestSessionMeta('child-snap', 'kimi', {
      modelId: 'kimi/k3.1-pro',
      derivedKind: 'xagent',
      parentId: 'parent-1',
    });
    seam.sessions.set('child-snap', createTestLiveSession(childMeta, { adapter, adapterLastUsedAt: now }));

    // Completed turn 1 written to message file with highspeed model
    const msgDir = join(state.dir, 'messages');
    mkdirSync(msgDir, { recursive: true });
    writeFileSync(
      join(msgDir, 'child-snap.json'),
      JSON.stringify([
        {
          kind: 'turn_end',
          id: 'te-1',
          turnId: 1,
          stopReason: 'end_turn',
          createdAt: now - 10_000,
          modelId: 'kimi/k3.1-pro-highspeed',
          usage: { inputTokens: 200_000, outputTokens: 2_000, cachedInputTokens: 50_000, apiCalls: 3 },
        },
      ]),
      'utf8',
    );

    // Older 30s disk checkpoint for in-flight turn 2 (smaller than live snapshotInFlightUsage)
    seam.trackUsageCheckpoint('child-snap', { type: 'turn.started', turnId: 2 });
    seam.sweepUsageCheckpoints();
    await seam.usageCheckpointLedger.flush();

    // Update live in-flight usage higher via same adapter closure? Wait: re-verify live > disk by mutating adapter:
    // Notice disk checkpoint already wrote 300k/5 calls; simulate additional calls since last sweep:
    const adapterWithMore = makeFakeEngineAdapter({
      snapshotInFlightUsage: () => ({
        inputTokens: 500_000,
        outputTokens: 5_000,
        cachedInputTokens: 200_000,
        apiCalls: 9,
        contextUsed: 55_000,
      }),
    });
    seam.sessions.get('child-snap')!.adapter = adapterWithMore;

    const snap = sm.snapshotSessionUsage('child-snap');
    expect(snap).toBeDefined();
    expect(snap!.usage).toEqual({
      inputTokens: 700_000,
      outputTokens: 7_000,
      cachedInputTokens: 250_000,
      apiCalls: 12,
      contextUsed: 55_000,
      byModel: [
        {
          model: 'kimi/k3.1-pro-highspeed',
          inputTokens: 200_000,
          outputTokens: 2_000,
          cachedInputTokens: 50_000,
          calls: 3,
        },
        {
          model: 'kimi/k3.1-pro',
          inputTokens: 500_000,
          outputTokens: 5_000,
          cachedInputTokens: 200_000,
          calls: 9,
        },
      ],
    });
    expect(snap!.costUsd).toBeGreaterThan(0);
    expect(snap!.resolvedModel).toBe('kimi/k3.1-pro');
  });

  it('S8: createXAgentSessionPort prices multi-model byModel segments even when primary model is unpriced', async () => {
    const { createXAgentSessionPort } = await import('../xagent/sessionPortImpl');
    const { normalizeModelName } = await import('./session/sessionUsageLedgerCoordinator');
    const { sm, settings } = createTestSessionManager(state.dir, {
      cnyRate: 7.2,
      engineDefaults: {},
      mcpManager: false,
    });
    const seam = sessionManagerSeam(sm);
    seam.sessions.set(
      'child-p',
      createTestLiveSession(makeTestSessionMeta('child-p', 'kimi', { modelId: 'unpriced-wrapper' }), {
        adapterLastUsedAt: Date.now(),
      }),
    );

    const port = createXAgentSessionPort(sm, settings, normalizeModelName, () => 10);
    const snapCost = port.estimateCostUsd?.(
      'child-p',
      {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        byModel: [
          { model: 'unpriced-sub', inputTokens: 500_000, outputTokens: 50_000, calls: 1 },
          { model: 'kimi/k3.1-pro-highspeed', inputTokens: 500_000, outputTokens: 50_000, calls: 1 },
        ],
      },
      undefined,
      'unpriced-wrapper',
    );
    expect(snapCost).toBeGreaterThan(0);
    const segOnly = port.estimateCostUsd?.(
      'child-p',
      {
        inputTokens: 500_000,
        outputTokens: 50_000,
        byModel: [{ model: 'kimi/k3.1-pro', inputTokens: 500_000, outputTokens: 50_000, calls: 1 }],
      },
      undefined,
      'unpriced-wrapper',
    );
    expect(segOnly).toBeGreaterThan(0);
    // highspeed costs 2x standard k3.1-pro for same tokens
    expect(snapCost!).toBeGreaterThan(segOnly!);
  });

  it('S8: reused derived session closes, applies config, and lazily resumes the native engine context', async () => {
    const { sm, settings } = createTestSessionManager(state.dir, { engineDefaults: {}, mcpManager: false });
    const seam = sessionManagerSeam(sm);
    const oldDispose = vi.fn(async () => undefined);
    const meta = makeTestSessionMeta('child-reuse', 'codex', {
      cwd: state.dir,
      chatMode: 'work',
      modelId: 'gpt-5.4',
      permissionMode: 'default',
      engineSessionId: 'native-context',
      derivedKind: 'xagent',
      parentId: 'parent-1',
    });
    seam.sessions.set(meta.id, createTestLiveSession(meta, { adapter: makeFakeEngineAdapter({ dispose: oldDispose }) }));
    const resumedAdapter = makeFakeEngineAdapter({
      start: vi.fn(async () => ({ engineSessionId: 'native-context' })),
      prompt: vi.fn(async () => undefined),
    });
    const buildAdapter = vi.fn(async () => resumedAdapter);
    seam.setBuildAdapter(buildAdapter);
    const port = createXAgentSessionPort(sm, settings, (raw) => raw, () => 10);

    await port.closeDerived(meta.id);
    expect(oldDispose).toHaveBeenCalledTimes(1);
    await port.configureDerivedForReuse(meta.id, { modelId: 'gpt-5.5', effort: 'high', permissionMode: 'yolo' });
    const result = await port.prompt(meta.id, 'continue with a new objective', undefined, 'high', 'auto');

    expect(result).toMatchObject({ delivered: true });
    expect(buildAdapter).toHaveBeenCalledTimes(1);
    expect(resumedAdapter.start).toHaveBeenCalledTimes(1);
    expect(resumedAdapter.prompt).toHaveBeenCalledTimes(1);
    expect(sm.metaOf(meta.id)).toMatchObject({
      engineSessionId: 'native-context',
      modelId: 'gpt-5.5',
      effort: 'high',
      permissionMode: 'yolo',
    });
    expect(seam.sessions.get(meta.id)?.closedByUser).toBe(false);
    await sm.disposeAll();
  });
});
