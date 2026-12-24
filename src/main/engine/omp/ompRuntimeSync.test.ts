import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { SettledTools } from '../toolCard';
import { OmpCompactCards } from './compactCard';
import * as ompIdentity from './identity';
import { QuestionKernelController } from '../ir';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpHostToolsBridge } from './hostToolsBridge';
import { OmpControlPlane } from './ompControlPlane';
import { OmpRuntimeSync, readSavedResumeModelAsync, validateModelBeforeSpawn } from './ompRuntimeSync';
import { hasExplicitOmpDefaultModelChange } from './dialect/wireParse';

function setup(
  opts: {
    initialPlanModeEnabled?: boolean | 'missing';
    nextPlanMode?: boolean | 'reject' | 'missing';
    goal?: Record<string, unknown>;
  } = {},
) {
  const events: EngineEvent[] = [];
  const settled = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'rs-test',
    engine: 'omp',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/project', settled },
  });
  let planModeEnabled: boolean | undefined =
    opts.initialPlanModeEnabled === 'missing' ? undefined : (opts.initialPlanModeEnabled ?? false);
  const requestMock = vi.fn().mockImplementation(async (cmd: { type: string; message?: string; op?: string }) => {
    if (cmd.type === 'get_state') {
      return {
        success: true,
        data: {
          sessionFile: '/tmp/sess.jsonl',
          model: { provider: 'openai', id: 'gpt-5', contextWindow: 128000, thinking: { efforts: ['low', 'high'] } },
          todoPhases: [{ name: 'Phase 1', tasks: [{ content: 'Do task', status: 'in_progress' }] }],
          ...(opts.goal ? { goal: { enabled: true, mode: 'active', goal: opts.goal } } : {}),
          ...(planModeEnabled !== undefined ? { planModeEnabled } : {}),
        },
      };
    }
    if (cmd.type === 'prompt' && (cmd.message === '/plan on' || cmd.message === '/plan off')) {
      if (opts.nextPlanMode === 'reject') {
        sync.onCommandOutput({ type: 'command_output', text: 'Exit goal mode first.' });
        return { success: true, data: { agentInvoked: false } };
      }
      if (opts.nextPlanMode === 'missing') {
        planModeEnabled = undefined;
        return { success: true, data: { agentInvoked: false } };
      }
      const next = opts.nextPlanMode ?? cmd.message === '/plan on';
      planModeEnabled = next;
      sync.onCommandOutput({ type: 'command_output', text: next ? 'Plan mode on.' : 'Plan mode off.' });
      return { success: true, data: { agentInvoked: false } };
    }
    if (cmd.type === 'get_session_stats') {
      return { success: true, data: { contextUsage: { tokens: 2048, contextWindow: 128000 } } };
    }
    if (cmd.type === 'get_available_commands') {
      return { success: true, data: { commands: [{ name: 'review', description: 'Review diff' }] } };
    }
    return { success: true, data: {} };
  });

  let sync!: OmpRuntimeSync;
  const transport = { request: requestMock };
  const compactCards = new OmpCompactCards({
    emitFrame: (frame) => kernel.applyIntent(frame),
    turnId: () => 1,
    windows: () => ({ engine: sync.engineContextWindow, fallback: sync.fallbackContextWindow }),
    refreshUsage: (ms) => sync.refreshContextUsage(undefined, ms),
  });

  sync = new OmpRuntimeSync({
    emitFrame: (f) => kernel.applyIntent(f),
    compactCards,
    getInitialModelId: () => 'openai/gpt-5',
    getResumeSessionIdOpt: () => undefined,
    isDisposed: () => false,
    getTransport: () => transport,
    requireTransport: () => transport,
    getActiveTurn: () => undefined,
    openTurn: () => 1,
    settleTurn: () => {},
    setEngineSessionId: () => {},
    requestQuiet: async (cmd) => {
      await requestMock(cmd);
    },
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitPlanUpdate: (turnId, entries, sessionLevel) =>
      events.push({ type: 'plan.update', turnId, ...(sessionLevel ? { sessionLevel: true } : {}), entries }),
    emitUsageUpdate: (used, size, origin) =>
      events.push({ type: 'usage.update', used, size, ...(origin ? { origin } : {}) }),
    emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
    emitThinkingUpdate: (current, available, model) =>
      events.push({ type: 'thinking.update', current, available, ...(model ? { model } : {}) }),
    emitModes: () =>
      events.push({ type: 'modes.update', current: 'default', available: ['default', 'auto', 'yolo'], planMode: sync.planMode }),
  });

  return { sync, events, requestMock };
}

describe('OmpRuntimeSync', () => {
  it('hydrates model info, plan todo seed, and context usage during handshake', async () => {
    const { sync, events } = setup();
    await sync.postSpawnHandshake();
    await sync.commandsReady;
    expect(sync.engineContextWindow).toBe(128000);
    expect(sync.modelEfforts).toEqual(['low', 'high']);
    expect(events.some((e) => e.type === 'plan.update' && e.sessionLevel === true)).toBe(true);
    expect(events.some((e) => e.type === 'commands.update')).toBe(true);

    const tokens = await sync.refreshContextUsage('model-switch');
    expect(tokens).toBe(2048);
    expect(events).toContainEqual({ type: 'usage.update', used: 2048, size: 128000, origin: 'model-switch' });
  });

  it('deduplicates repeated goal snapshots and updates thinking level', () => {
    const { sync, events } = setup();
    sync.emitGoal({ objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 });
    sync.emitGoal({ objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 });
    expect(events.filter((e) => e.type === 'goal.update')).toHaveLength(1);

    sync.onThinkingLevelChanged({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    expect(events).toContainEqual({
      type: 'thinking.update',
      current: 'high',
      available: [],
      model: 'openai/gpt-5',
    });
  });

  it('19.8.8 requiresEffort 模型不提供 Off，suppressWhenOff 仍保留 Off', () => {
    const { sync } = setup();
    sync.applyModelInfo({
      provider: 'openai',
      id: 'gpt-5',
      thinking: { efforts: ['off', 'low', 'high'], requiresEffort: true },
    });
    expect(sync.modelEfforts).toEqual(['low', 'high']);
    sync.applyModelInfo({
      provider: 'openai',
      id: 'gpt-5',
      thinking: { efforts: ['off', 'low'], requiresEffort: true, suppressWhenOff: true },
    });
    expect(sync.modelEfforts).toEqual(['off', 'low']);
  });

  it('恢复时从 get_state.goal 水合目标，后续编辑走 /goal set 而非 create', async () => {
    const { sync, requestMock } = setup({
      goal: { objective: '旧目标', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 },
    });
    await sync.postSpawnHandshake();
    await sync.setGoal('新目标');
    expect(
      requestMock.mock.calls.some(
        ([cmd]) => cmd.type === 'prompt' && cmd.message === '/goal set 新目标',
      ),
    ).toBe(true);
    expect(requestMock.mock.calls.some(([cmd]) => cmd.type === 'goal' && cmd.op === 'create')).toBe(false);
  });

  it('hydrates planModeEnabled, toggles via /plan on|off without notice noise, and surfaces refusals or missing fields', async () => {
    const okCtx = setup({ initialPlanModeEnabled: true });
    await okCtx.sync.postSpawnHandshake();
    expect(okCtx.sync.planMode).toBe(true);
    await okCtx.sync.setPlanMode(false);
    expect(okCtx.sync.planMode).toBe(false);
    expect(okCtx.events.some((e) => e.type === 'system.notice')).toBe(false);
    expect(okCtx.events.filter((e) => e.type === 'modes.update').at(-1)).toMatchObject({ planMode: false });

    okCtx.sync.onCommandOutput({ type: 'command_output', text: 'Plan mode on.' });
    expect(okCtx.sync.planMode).toBe(true);
    expect(okCtx.events.some((e) => e.type === 'system.notice' && e.text === 'Plan mode on.')).toBe(true);

    const rejectCtx = setup({ nextPlanMode: 'reject' });
    await expect(rejectCtx.sync.setPlanMode(true)).rejects.toThrow(/Exit goal mode first/);
    expect(rejectCtx.sync.planMode).toBe(false);
    expect(rejectCtx.events.some((e) => e.type === 'system.notice')).toBe(false);

    const legacyCtx = setup({ initialPlanModeEnabled: 'missing', nextPlanMode: 'missing' });
    await expect(legacyCtx.sync.setPlanMode(true)).rejects.toThrow(/19\.8\.3/);
  });

  it('validateModelBeforeSpawn 仅新鲜缓存零阻塞放行；过期/缺席/错误冷却最多强刷一次并按 preferredModelId 回退', async () => {
    const peekSpy = vi.spyOn(ompIdentity, 'peekOmpCatalogCached');
    const fetchSpy = vi.spyOn(ompIdentity, 'fetchOmpCatalogCached');
    try {
      // 1) 新鲜缓存命中：零 fetch 调用
      peekSpy.mockReturnValue({
        stale: false,
        data: { models: [{ slug: 'openai/gpt-5', provider: 'openai', modelID: 'gpt-5' }] },
      });
      fetchSpy.mockClear();
      expect(await validateModelBeforeSpawn('openai/gpt-5', 's1')).toBe('openai/gpt-5');
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2) 过期 SWR 缓存：必须等待刷新；若模型已被移除则按契约 173 回退，不得陈旧直通
      peekSpy.mockReturnValue({
        stale: true,
        data: { models: [{ slug: 'openai/removed', provider: 'openai', modelID: 'removed' }] },
      });
      fetchSpy.mockResolvedValue({
        models: [{ slug: 'openai/next', provider: 'openai', modelID: 'next' }],
      });
      expect(await validateModelBeforeSpawn('openai/removed', 's1')).toBe('openai/next');
      expect(fetchSpy.mock.calls).toEqual([[false], [true]]);

      // 3) 缓存未命中且命中错误冷却：强刷一次自愈
      peekSpy.mockReturnValue(undefined);
      fetchSpy.mockReset();
      fetchSpy
        .mockResolvedValueOnce({ models: [], error: 'cached failure' })
        .mockResolvedValueOnce({
          models: [
            { slug: 'p/first', provider: 'p', modelID: 'first' },
            { slug: 'p/default-pref', provider: 'p', modelID: 'default-pref' },
          ],
        });
      const recovered = await validateModelBeforeSpawn('p/removed', 's1', { preferredModelId: 'p/default-pref' });
      expect(recovered).toBe('p/default-pref');
      expect(fetchSpy.mock.calls).toEqual([[false], [true]]);

      // 4) 缓存未命中目标模型：先读非 force，仍缺席则强刷一次，并按 preferredModelId 优先回退（契约 173）
      peekSpy.mockReturnValue(undefined);
      fetchSpy.mockReset();
      fetchSpy.mockResolvedValue({
        models: [
          { slug: 'p/first', provider: 'p', modelID: 'first' },
          { slug: 'p/default-pref', provider: 'p', modelID: 'default-pref' },
        ],
      });
      const replaced = await validateModelBeforeSpawn('p/removed', 's1', { preferredModelId: 'p/default-pref' });
      expect(replaced).toBe('p/default-pref');
      expect(fetchSpy.mock.calls).toEqual([[false], [true]]);
    } finally {
      peekSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('readSavedResumeModelAsync 对 >128KB 大会话文件与 extractOmpSavedResumeModel 严格等价', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-tail-'));
    try {
      // 1) 尾部存在显式非 fallback model_change：直接命中尾部窗口
      const file = join(dir, 'big.jsonl');
      const padLine = JSON.stringify({ type: 'message', message: { role: 'user', text: 'x'.repeat(2048) } });
      const lines = [
        JSON.stringify({ type: 'model_change', role: 'default', model: 'p/old-model' }),
        ...Array.from({ length: 80 }, () => padLine),
        JSON.stringify({ type: 'model_change', role: 'default', model: 'p/latest-model' }),
      ];
      writeFileSync(file, lines.join('\r\n'), 'utf8');
      expect(await readSavedResumeModelAsync(file)).toBe('p/latest-model');
      expect(hasExplicitOmpDefaultModelChange(lines.join('\r\n'))).toBe(true);

      // 2) 窗口外存在显式 model_change、窗口内只有 assistant message：必须回退全文而非被 message 覆盖
      const file2 = join(dir, 'explicit-before-tail.jsonl');
      const lines2 = [
        JSON.stringify({ type: 'model_change', role: 'default', model: 'p/explicit-outside' }),
        ...Array.from({ length: 80 }, () => padLine),
        JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'p', model: 'fallback-msg' } }),
      ];
      writeFileSync(file2, lines2.join('\n'), 'utf8');
      expect(await readSavedResumeModelAsync(file2)).toBe('p/explicit-outside');

      // 3) 窗口恰好落在行首：完整首行不得被丢弃
      const file3 = join(dir, 'exact-boundary.jsonl');
      const boundaryLine = `${JSON.stringify({ type: 'model_change', role: 'default', model: 'p/at-boundary' })}\n`;
      const tailPad = ' '.repeat(128 * 1024 - Buffer.byteLength(boundaryLine, 'utf8'));
      const prefix = `${JSON.stringify({ type: 'model_change', role: 'default', model: 'p/earlier' })}\n`;
      writeFileSync(file3, prefix + boundaryLine + tailPad, 'utf8');
      expect(await readSavedResumeModelAsync(file3)).toBe('p/at-boundary');

      // 4) 单条超长行无换行且文件不存在边界
      const file4 = join(dir, 'single-long-line.jsonl');
      writeFileSync(
        file4,
        JSON.stringify({ type: 'model_change', role: 'default', model: 'p/giant', pad: 'z'.repeat(140 * 1024) }),
        'utf8',
      );
      expect(await readSavedResumeModelAsync(file4)).toBe('p/giant');
      expect(await readSavedResumeModelAsync(join(dir, 'missing.jsonl'))).toBeUndefined();
      expect(
        hasExplicitOmpDefaultModelChange(
          JSON.stringify({ type: 'model_change', role: 'default', model: 'p/fallback', resolvedModelIsFallback: true }),
        ),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('契约 286：只读会话不发 set_model；非只读会话 set_model 失败仅留痕不阻断启动', async () => {
    const makeSync = (readOnly: boolean, setModelFails = false) => {
      const requestMock = vi.fn().mockImplementation(async (cmd: { type: string }) => {
        if (cmd.type === 'get_state') {
          return {
            success: true,
            data: {
              sessionFile: '/tmp/sess.jsonl',
              model: { provider: 'openai', id: 'old-model', contextWindow: 128000 },
            },
          };
        }
        if (cmd.type === 'set_model') {
          if (setModelFails) return { success: false, error: 'denied' };
          return { success: true, data: {} };
        }
        return { success: true, data: {} };
      });
      const transport = { request: requestMock };
      const compactCards = new OmpCompactCards({
        emitFrame: () => {},
        turnId: () => 1,
        windows: () => ({ engine: 0, fallback: 0 }),
        refreshUsage: () => Promise.resolve(undefined),
      });
      const sync = new OmpRuntimeSync({
        emitFrame: () => {},
        compactCards,
        getInitialModelId: () => 'anthropic/new-model',
        getResumeSessionIdOpt: () => '/tmp/sess.jsonl',
        getReadOnly: () => readOnly,
        isDisposed: () => false,
        getTransport: () => transport,
        requireTransport: () => transport,
        getActiveTurn: () => undefined,
        openTurn: () => 1,
        settleTurn: () => {},
        setEngineSessionId: () => {},
        requestQuiet: async (cmd) => {
          await requestMock(cmd);
        },
        emitError: () => {},
        emitPlanUpdate: () => {},
        emitUsageUpdate: () => {},
        emitGoalUpdate: () => {},
        emitThinkingUpdate: () => {},
      });
      return { sync, requestMock };
    };

    const ro = makeSync(true);
    await ro.sync.postSpawnHandshake();
    expect(ro.requestMock.mock.calls.some(([cmd]) => cmd.type === 'set_model')).toBe(false);

    const failRw = makeSync(false, true);
    await expect(failRw.sync.postSpawnHandshake()).resolves.toBeUndefined();
    expect(failRw.requestMock.mock.calls.some(([cmd]) => cmd.type === 'set_model')).toBe(true);
  });

  it('契约 286：resume 握手 get_state 回报旧持久化模型时，主动调用 set_model 对齐期望模型', async () => {
    const events: EngineEvent[] = [];
    const settled = new SettledTools();
    const kernel = new TurnLifecycleKernel({
      sessionId: 'rs-286',
      engine: 'omp',
      emit: (e) => events.push(e),
      toolCardOptions: { getCwd: () => '/tmp/project', settled },
    });
    const requestMock = vi.fn().mockImplementation(async (cmd: { type: string; provider?: string; modelId?: string }) => {
      if (cmd.type === 'get_state') {
        return {
          success: true,
          data: {
            sessionFile: '/tmp/sess.jsonl',
            model: { provider: 'openai', id: 'old-model', contextWindow: 128000 },
          },
        };
      }
      if (cmd.type === 'set_model') {
        return {
          success: true,
          data: { provider: cmd.provider, id: cmd.modelId, contextWindow: 200000 },
        };
      }
      return { success: true, data: {} };
    });
    const transport = { request: requestMock };
    let sync!: OmpRuntimeSync;
    const compactCards = new OmpCompactCards({
      emitFrame: (frame) => kernel.applyIntent(frame),
      turnId: () => 1,
      windows: () => ({ engine: sync.engineContextWindow, fallback: sync.fallbackContextWindow }),
      refreshUsage: () => Promise.resolve(undefined),
    });
    sync = new OmpRuntimeSync({
      emitFrame: (f) => kernel.applyIntent(f),
      compactCards,
      getInitialModelId: () => 'anthropic/new-model',
      getResumeSessionIdOpt: () => '/tmp/sess.jsonl',
      isDisposed: () => false,
      getTransport: () => transport,
      requireTransport: () => transport,
      getActiveTurn: () => undefined,
      openTurn: () => 1,
      settleTurn: () => {},
      setEngineSessionId: () => {},
      requestQuiet: async (cmd) => {
        await requestMock(cmd);
      },
      emitError: () => {},
      emitPlanUpdate: () => {},
      emitUsageUpdate: () => {},
      emitGoalUpdate: () => {},
      emitThinkingUpdate: () => {},
    });

    await sync.postSpawnHandshake();
    expect(sync.currentModelId).toBe('anthropic/new-model');
    expect(
      requestMock.mock.calls.some(
        ([cmd]) => cmd.type === 'set_model' && cmd.provider === 'anthropic' && cmd.modelId === 'new-model',
      ),
    ).toBe(true);
  });

  it('OmpControlPlane.setupHostTools 在并发 dispose 后立即关闭晚到的 bridge 防止子进程泄漏', async () => {
    let disposed = false;
    const closeMock = vi.fn(async () => undefined);
    const realBridge = await OmpHostToolsBridge.connect(
      [
        {
          name: 'demo',
          type: 'in-process',
          listTools: () => [{ name: 't1', inputSchema: { type: 'object' } }],
          callTool: async () => ({ content: [] }),
          close: closeMock,
        },
      ],
      { cwd: '/tmp', audit: vi.fn() },
    );
    const requestMock = vi.fn(async () => ({ success: true, data: {} }));
    const questionKernel = new QuestionKernelController();
    const turnWatchdog = new TurnWatchdog(() => 0, vi.fn(), vi.fn());
    const approvalMode = new OmpApprovalMode('default', {
      hasActiveTurn: () => false,
      hasSession: () => true,
      isDisposed: () => disposed,
      emitModes: vi.fn(),
      pendingApprovalIds: () => [],
      approve: vi.fn(),
      respawn: async () => 'default',
      reportError: vi.fn(),
      reportStatus: vi.fn(),
      logError: vi.fn(),
    });
    const plane = new OmpControlPlane({
      kernel: { applyIntent: vi.fn(), setStatus: vi.fn() },
      applyDecodeResult: vi.fn(),
      questionKernel,
      settleQuestionsOnTurnEnd: (opts) =>
        questionKernel.submit({
          kind: 'question.control',
          op: 'turn-ended',
          reason: opts?.reason ?? 'turn-end',
          ...(opts?.turnId === undefined ? {} : { turnId: opts.turnId }),
          forceSettle: true,
          emitResolved: opts?.emitResolved !== false,
        }),
      turnWatchdog,
      approvalMode,
      getCwd: () => '/tmp',
      getUnattended: () => false,
      getReadOnly: () => false,
      isDisposed: () => disposed,
      getHostMcpServers: () => undefined,
      getTurnId: () => 1,
      hasActiveTurn: () => false,
      getTransport: () => undefined,
      requireTransport: () => ({ request: requestMock }),
      emitError: vi.fn(),
      emitQuestionRequest: vi.fn(),
    });

    let resolveConnect!: (b: OmpHostToolsBridge) => void;
    const preconnected = new Promise<OmpHostToolsBridge>((r) => {
      resolveConnect = r;
    });
    const setupPromise = plane.setupHostTools(preconnected);
    disposed = true;
    resolveConnect(realBridge);
    await setupPromise;

    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(plane.hostTools).toBeUndefined();
    expect(requestMock).not.toHaveBeenCalled();
  });
});
