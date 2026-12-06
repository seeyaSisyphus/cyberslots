/**
 * RaceManager + SessionManager + AntigravityRecovery integration tests:
 * proves Antigravity automatic account failover works end-to-end for Race role sessions
 * without settling early on quota failure or falsely treating handover close as cancellation.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountSlotId } from '@shared/antigravity';

const state = vi.hoisted(() => ({
  dir: '',
  activeSlot: 3 as AntigravityAccountSlotId,
  autoSwitch: true,
  multiAccountSupported: true,
  findFailover: vi.fn(),
  pickBalancedSlot: vi.fn(),
  cancelUsage: vi.fn(async (_slot?: number) => undefined),
  markRestricted: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../engine/modelContextWindow', () => ({
  resolveModelContextWindow: async () => 128_000,
}));
vi.mock('../providers/antigravity/accountPool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/antigravity/accountPool')>();
  const mockPool = () => ({
    get activeSlot() {
      return state.activeSlot;
    },
    snapshot: () => ({
      multiAccountSupported: state.multiAccountSupported,
      activeSlot: state.activeSlot,
      accounts: [],
    }),
    account: (slot: AntigravityAccountSlotId) => ({ slot, isolated: slot !== 1, homeDir: join(state.dir, `slot-${slot}`) }),
    setActiveSlot: vi.fn((slot: AntigravityAccountSlotId) => {
      state.activeSlot = slot;
      return { multiAccountSupported: state.multiAccountSupported, activeSlot: slot, accounts: [] };
    }),
    findFailover: (slot: number, modelId: string) => state.findFailover(slot, modelId),
    cancelUsage: (slot: number) => state.cancelUsage(slot),
    markRestricted: (slot: number) => state.markRestricted(slot),
  });
  return {
    ...actual,
    antigravityAccountPool: mockPool,
    createAntigravityRecoveryPoolPort: () => ({
      multiAccountSupported: () => state.multiAccountSupported,
      findFailover: (slot: number, modelId?: string) => state.findFailover(slot, modelId),
      pickBalancedSlot: (options?: unknown) => state.pickBalancedSlot(options),
      cancelUsage: (slot: number) => state.cancelUsage(slot),
      markRestricted: (slot: number) => state.markRestricted(slot),
      activateSlot: (slot: AntigravityAccountSlotId) => {
        state.activeSlot = slot;
      },
    }),
    disposeAntigravityAccountPool: vi.fn(),
  };
});

import { SessionManager } from '../engine/SessionManager';
import { TURN_RETRY_TEXT } from '../engine/turnRetry';
import { RaceManager } from './RaceManager';
import type { EngineAdapter } from '../engine/EngineAdapter';
import type { EngineEvent, SessionMeta, UsageInfo } from '@shared/types';

interface PromptInvocation {
  slot?: AntigravityAccountSlotId;
  text: string;
  contextSeed?: string;
  resumeSessionId?: string;
}

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-agy-failover-'));
  dirs.push(state.dir);
  state.activeSlot = 3;
  state.autoSwitch = true;
  state.multiAccountSupported = true;
  state.findFailover.mockReset();
  state.pickBalancedSlot.mockReset();
  state.cancelUsage.mockClear();
  state.markRestricted.mockClear();
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.disposeAll()));
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function createHarness(
  onPrompt: (ctx: {
    slot?: AntigravityAccountSlotId;
    text: string;
    contextSeed?: string;
    resumeSessionId?: string;
    turnNumber: number;
    emit: (event: EngineEvent) => void;
  }) => Promise<void>,
  opts?: { failStartOnSlots?: Set<number> },
) {
  const settings = {
    get: () => ({
      cnyRate: 7.2,
      displayCurrency: 'cny',
      antigravityAutoSwitch: state.autoSwitch,
      antigravityCliPath: '',
      workspaceAutoTrust: true,
      workspaces: [],
      engineDefaults: { antigravity: { modelId: 'gemini-4-hydrogen' } },
      browserUse: { enabled: false },
      computerUse: false,
      errorRetry: { enabled: false },
      mcpManager: false,
      mcpServers: [],
      notifications: { completed: false, error: false, permission: false },
      race: { roles: {} },
    }),
    onChanged: () => () => undefined,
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
  const invocations: PromptInvocation[] = [];
  let seq = 0;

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
    async (meta: SessionMeta, resumeSessionId?: string, _startupFacts?: unknown, adapterEpoch = 0) => {
      const slot = (meta.antigravityAccountSlot ??= state.activeSlot);
      const sink = smInternal.adapterEventSink(meta.id, adapterEpoch);
      const adapter: EngineAdapter = {
        start: async () => {
          if (slot !== undefined && opts?.failStartOnSlots?.has(slot)) {
            throw new Error(`mock start failed on slot ${slot}`);
          }
          return { engineSessionId: `agy-ses-${++seq}` };
        },
        prompt: async (text: string) => {
          const turnNumber = invocations.length + 1;
          invocations.push({ slot, text, contextSeed: meta.contextSeed, resumeSessionId });
          sink({ type: 'turn.started', turnId: turnNumber });
          await onPrompt({ slot, text, contextSeed: meta.contextSeed, resumeSessionId, turnNumber, emit: sink });
          sink({ type: 'session.status', status: 'idle' });
        },
        cancel: async () => undefined,
        setModel: async () => undefined,
        setMode: async () => undefined,
        setPlanMode: async () => undefined,
        answerPermission: () => undefined,
        dispose: async () => undefined,
      };
      return adapter;
    },
  );

  const raceManager = new RaceManager(sm, settings as never);
  return { sm, raceManager, invocations };
}

function waitForTurnEnd(
  raceManager: RaceManager,
  sessionId: string,
  expectedCommandId?: string,
): Promise<{ stopReason: string; usage?: UsageInfo; quotaExhausted?: boolean; costUsd?: number }> {
  return new Promise((resolve) => {
    const off = raceManager.onTurnEnded(
      sessionId,
      (stopReason, usage, quotaExhausted, costUsd) => {
        off();
        resolve({ stopReason, usage, quotaExhausted, costUsd });
      },
      expectedCommandId,
    );
  });
}

describe('RaceManager + SessionManager Antigravity 自动切号', () => {
  it('赛马角色遇配额耗尽自动切号续跑，忽略交接 close(destroyed) 并在最终回合收尾交卷', async () => {
    state.findFailover.mockResolvedValue({ kind: 'switch', slot: 4 });
    const { sm, raceManager, invocations } = createHarness(async ({ slot, turnNumber, emit }) => {
      if (slot === 3) {
        emit({
          type: 'error',
          source: 'provider',
          turnId: turnNumber,
          code: 'antigravity-quota-exhausted',
          quotaExhausted: true,
          message: 'Individual quota reached',
        });
        emit({
          type: 'turn.ended',
          turnId: turnNumber,
          stopReason: 'error',
          quotaExhausted: true,
          usage: { inputTokens: 100, outputTokens: 10 },
        });
        return;
      }
      emit({ type: 'text.delta', turnId: turnNumber, text: 'built on slot 4' });
      emit({
        type: 'turn.ended',
        turnId: turnNumber,
        stopReason: 'end_turn',
        usage: { inputTokens: 200, outputTokens: 50 },
      });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-1',
      title: 'builder',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
      effort: 'xhigh',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'implement feature X', 'xhigh');
    const result = await settledPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(result.quotaExhausted).toBeUndefined();
    expect(result.usage?.inputTokens).toBe(300);
    expect(result.usage?.outputTokens).toBe(60);
    expect(sm.metaOf(meta.id)?.antigravityAccountSlot).toBe(4);
    expect(state.activeSlot).toBe(4);
    expect(invocations).toHaveLength(2);
    expect(invocations[0]).toMatchObject({ slot: 3, text: 'implement feature X' });
    expect(invocations[1]?.slot).toBe(4);
    expect(invocations[1]?.text).toContain('implement feature X');
  }, 60_000);

  it('工具已执行过（toolSeen=true）时切号保留工具历史并发送继续提示', async () => {
    state.findFailover.mockResolvedValue({ kind: 'switch', slot: 4 });
    const { sm, raceManager, invocations } = createHarness(async ({ slot, turnNumber, emit }) => {
      if (slot === 3) {
        emit({
          type: 'tool.upsert',
          turnId: turnNumber,
          toolCallId: 't1',
          toolName: 'bash',
          toolKind: 'execute',
          title: 'Run ls',
          status: 'completed',
        });
        emit({ type: 'text.delta', turnId: turnNumber, text: 'partial progress' });
        emit({
          type: 'error',
          source: 'provider',
          turnId: turnNumber,
          code: 'antigravity-quota-exhausted',
          quotaExhausted: true,
          message: 'Individual quota reached',
        });
        emit({ type: 'turn.ended', turnId: turnNumber, stopReason: 'error', quotaExhausted: true });
        return;
      }
      emit({ type: 'text.delta', turnId: turnNumber, text: 'finished' });
      emit({ type: 'turn.ended', turnId: turnNumber, stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-2',
      title: 'builder',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'continue task');
    const result = await settledPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(invocations).toHaveLength(2);
    expect(invocations[1]?.slot).toBe(4);
    expect(invocations[1]?.text).toContain(`用户消息：${TURN_RETRY_TEXT}`);
    expect(invocations[1]?.text).toContain('Run ls');
    expect(invocations[1]?.text).toContain('continue task');
  }, 60_000);

  it('无可用备用账号（exhausted）或关闭自动切号时仍按 quotaExhausted 失败结算', async () => {
    state.findFailover.mockResolvedValue({ kind: 'exhausted' });
    const { sm, raceManager, invocations } = createHarness(async ({ turnNumber, emit }) => {
      emit({
        type: 'error',
        source: 'provider',
        turnId: turnNumber,
        code: 'antigravity-quota-exhausted',
        quotaExhausted: true,
        message: 'Quota exhausted',
      });
      emit({ type: 'turn.ended', turnId: turnNumber, stopReason: 'error', quotaExhausted: true });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-3',
      title: 'racerA',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'plan feature');
    const exhaustedRes = await settledPromise;

    expect(exhaustedRes.stopReason).toBe('error');
    expect(exhaustedRes.quotaExhausted).toBe(true);
    expect(invocations).toHaveLength(1);
    expect(state.findFailover).toHaveBeenCalledTimes(1);

    // 关闭 antigravityAutoSwitch：不调用 findFailover，立即按 error + quotaExhausted 结算。
    state.autoSwitch = false;
    state.findFailover.mockClear();
    const settledOffPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'retry plan');
    const disabledRes = await settledOffPromise;

    expect(disabledRes.stopReason).toBe('error');
    expect(disabledRes.quotaExhausted).toBe(true);
    expect(state.findFailover).not.toHaveBeenCalled();
  }, 60_000);

  it('非配额瞬时错误仍保持赛马策略不走 SessionManager 自动重试', async () => {
    const { sm, raceManager, invocations } = createHarness(async ({ turnNumber, emit }) => {
      emit({
        type: 'error',
        source: 'provider',
        turnId: turnNumber,
        transient: true,
        message: 'socket hang up',
      });
      emit({ type: 'turn.ended', turnId: turnNumber, stopReason: 'error' });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-nonquota',
      title: 'racerA',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'plan feature');
    const result = await settledPromise;

    expect(result.stopReason).toBe('error');
    expect(result.quotaExhausted).toBeFalsy();
    expect(state.findFailover).not.toHaveBeenCalled();
    expect(invocations).toHaveLength(1);
  }, 60_000);

  it('探测备号期间取消赛马角色回合时按 cancelled 结算且不触发交接续跑', async () => {
    let resolveProbe!: (val: { kind: 'switch'; slot: 4 }) => void;
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((r) => {
      probeStarted = r;
    });
    state.findFailover.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
          probeStarted();
        }),
    );

    const { sm, raceManager, invocations } = createHarness(async ({ turnNumber, emit }) => {
      emit({
        type: 'error',
        source: 'provider',
        turnId: turnNumber,
        code: 'antigravity-quota-exhausted',
        quotaExhausted: true,
        message: 'Quota exhausted',
      });
      emit({ type: 'turn.ended', turnId: turnNumber, stopReason: 'error', quotaExhausted: true });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-cancel',
      title: 'builder',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'build');
    await probeStartedPromise;

    await raceManager.cancelTurn(meta.id);
    resolveProbe({ kind: 'switch', slot: 4 });
    const result = await settledPromise;

    expect(result.stopReason).toBe('cancelled');
    expect(state.cancelUsage).toHaveBeenCalledWith(3);
    expect(invocations).toHaveLength(1);
    expect(sm.metaOf(meta.id)?.antigravityAccountSlot).toBe(3);
  }, 60_000);

  it('切到目标账号后若启动新运行时抛错，不会永久挂死并按 error 收尾', async () => {
    state.findFailover.mockResolvedValue({ kind: 'switch', slot: 4 });
    const { sm, raceManager } = createHarness(
      async ({ turnNumber, emit }) => {
        emit({
          type: 'error',
          source: 'provider',
          turnId: turnNumber,
          code: 'antigravity-quota-exhausted',
          quotaExhausted: true,
          message: 'Quota exhausted',
        });
        emit({ type: 'turn.ended', turnId: turnNumber, stopReason: 'error', quotaExhausted: true });
      },
      { failStartOnSlots: new Set([4]) },
    );

    const meta = await sm.createRaceRole({
      raceId: 'race-spawn-fail',
      title: 'builder',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'build');
    const result = await settledPromise;

    expect(result.stopReason).toBe('error');
    expect(sm.metaOf(meta.id)?.antigravityAccountSlot).toBe(4);
  }, 60_000);

  it('连续切号（3 -> 4 -> 2）：新槽位仍遇配额耗尽可继续串联切号直到成功', async () => {
    state.findFailover
      .mockResolvedValueOnce({ kind: 'switch', slot: 4 })
      .mockResolvedValueOnce({ kind: 'switch', slot: 2 });

    const { sm, raceManager, invocations } = createHarness(async ({ slot, turnNumber, emit }) => {
      if (slot === 3 || slot === 4) {
        emit({
          type: 'error',
          source: 'provider',
          turnId: turnNumber,
          code: 'antigravity-quota-exhausted',
          quotaExhausted: true,
          message: `Quota exhausted on ${slot}`,
        });
        emit({
          type: 'turn.ended',
          turnId: turnNumber,
          stopReason: 'error',
          quotaExhausted: true,
          usage: { inputTokens: 10, outputTokens: 5 },
        });
        return;
      }
      emit({ type: 'text.delta', turnId: turnNumber, text: 'done on slot 2' });
      emit({
        type: 'turn.ended',
        turnId: turnNumber,
        stopReason: 'end_turn',
        usage: { inputTokens: 50, outputTokens: 25 },
      });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-chain',
      title: 'builder',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id);
    await raceManager.prompt(meta.id, 'implement chained');
    const result = await settledPromise;

    expect(result.stopReason).toBe('end_turn');
    expect(result.usage?.inputTokens).toBe(70);
    expect(result.usage?.outputTokens).toBe(35);
    expect(sm.metaOf(meta.id)?.antigravityAccountSlot).toBe(2);
    expect(invocations.map((i) => i.slot)).toEqual([3, 4, 2]);
  }, 60_000);

  it('带 RoleTurnRunner 显式 commandId 路径：单次与连续切号沿用原 commandId 不丢交卷，exhausted 时准确结清命令', async () => {
    state.findFailover
      .mockResolvedValueOnce({ kind: 'switch', slot: 4 })
      .mockResolvedValueOnce({ kind: 'switch', slot: 2 })
      .mockResolvedValueOnce({ kind: 'exhausted' });

    const { sm, raceManager, invocations } = createHarness(async ({ slot, turnNumber, emit }) => {
      if (slot === 3 || slot === 4) {
        emit({
          type: 'error',
          source: 'provider',
          turnId: turnNumber,
          code: 'antigravity-quota-exhausted',
          quotaExhausted: true,
          message: `Quota exhausted on ${slot}`,
        });
        emit({
          type: 'turn.ended',
          turnId: turnNumber,
          stopReason: 'error',
          quotaExhausted: true,
          usage: { inputTokens: 10, outputTokens: 5 },
        });
        return;
      }
      if (turnNumber === 3) {
        emit({ type: 'text.delta', turnId: turnNumber, text: 'done on slot 2 with cmdId' });
        emit({
          type: 'turn.ended',
          turnId: turnNumber,
          stopReason: 'end_turn',
          usage: { inputTokens: 50, outputTokens: 25 },
        });
        return;
      }
      emit({
        type: 'error',
        source: 'provider',
        turnId: turnNumber,
        code: 'antigravity-quota-exhausted',
        quotaExhausted: true,
        message: 'Quota exhausted on slot 2',
      });
      emit({
        type: 'turn.ended',
        turnId: turnNumber,
        stopReason: 'error',
        quotaExhausted: true,
      });
    });

    const meta = await sm.createRaceRole({
      raceId: 'race-cmd-id',
      title: 'builder',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'gemini-4-hydrogen',
      effort: 'xhigh',
    });

    const chainCmdId = 'race-cmd-chain-1';
    const chainSettlements: Array<{ ok: boolean; reason: string }> = [];
    const offChainSettle = sm.onCommandSettled(chainCmdId, (s) => {
      chainSettlements.push({ ok: s.ok, reason: s.reason });
    });

    const settledPromise = waitForTurnEnd(raceManager, meta.id, chainCmdId);
    await raceManager.prompt(meta.id, 'implement with commandId', 'xhigh', undefined, undefined, chainCmdId);
    const result = await settledPromise;
    offChainSettle();

    expect(result.stopReason).toBe('end_turn');
    expect(result.quotaExhausted).toBeUndefined();
    expect(result.usage?.inputTokens).toBe(70);
    expect(result.usage?.outputTokens).toBe(35);
    expect(sm.metaOf(meta.id)?.antigravityAccountSlot).toBe(2);
    expect(invocations.map((i) => i.slot)).toEqual([3, 4, 2]);
    // 绝不在槽 3/4 报错时提前结算，只在最终槽 2 成功时结算一次
    expect(chainSettlements).toEqual([{ ok: true, reason: 'completed' }]);

    // 第二轮带显式 commandId 遇 exhausted：onTurnEnded 与 onCommandSettled 均可靠收敛
    const failCmdId = 'race-cmd-exhausted-2';
    const failSettlements: Array<{ ok: boolean; reason: string }> = [];
    const offFailSettle = sm.onCommandSettled(failCmdId, (s) => {
      failSettlements.push({ ok: s.ok, reason: s.reason });
    });
    const failSettledPromise = waitForTurnEnd(raceManager, meta.id, failCmdId);
    await raceManager.prompt(meta.id, 'second turn exhausted', 'xhigh', undefined, undefined, failCmdId);
    const failResult = await failSettledPromise;
    offFailSettle();

    expect(failResult.stopReason).toBe('error');
    expect(failResult.quotaExhausted).toBe(true);
    expect(failSettlements).toHaveLength(1);
    expect(failSettlements[0]).toMatchObject({ ok: false, reason: 'error' });
  }, 60_000);

  it('并发创建赛马角色按账号池负载均衡与模型能力分摊初始槽位，且不受 antigravityAutoSwitch 开关限制', async () => {
    state.pickBalancedSlot
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(2)
      .mockReturnValueOnce(4);

    const { sm } = createHarness(async () => undefined);
    const [racerA, racerB, racerC] = await Promise.all([
      sm.createRaceRole({ raceId: 'race-bal', title: 'racerA', engine: 'antigravity', cwd: state.dir, modelId: '' }),
      sm.createRaceRole({ raceId: 'race-bal', title: 'racerB', engine: 'antigravity', cwd: state.dir, modelId: 'gemini-4-hydrogen' }),
      sm.createRaceRole({ raceId: 'race-bal', title: 'racerC', engine: 'antigravity', cwd: state.dir, modelId: 'gemini-4-hydrogen' }),
    ]);
    expect([racerA.antigravityAccountSlot, racerB.antigravityAccountSlot, racerC.antigravityAccountSlot]).toEqual([1, 2, 4]);
    expect(state.pickBalancedSlot).toHaveBeenCalledTimes(3);
    // modelId:''（引擎默认）回落到 engineDefaults.antigravity.modelId 传给 pickBalancedSlot
    expect(state.pickBalancedSlot).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ modelId: 'gemini-4-hydrogen' }),
    );

    // 关闭 antigravityAutoSwitch（只控制已启动对话运行期无额度后切号）：
    // 新建赛马角色仍按总集所选模型走 pickBalancedSlot 开局调度到支持槽位
    state.autoSwitch = false;
    state.pickBalancedSlot.mockClear().mockReturnValueOnce(3);
    const racerOff = await sm.createRaceRole({
      raceId: 'race-bal-off',
      title: 'racerOff',
      engine: 'antigravity',
      cwd: state.dir,
      modelId: 'claude-opus-4-6',
    });
    expect(state.pickBalancedSlot).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'claude-opus-4-6' }),
    );
    expect(racerOff.antigravityAccountSlot).toBe(3);
  }, 60_000);
});
