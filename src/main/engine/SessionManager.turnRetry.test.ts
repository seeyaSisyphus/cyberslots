/**
 * SessionManager 回合级自动重试（turn.retry.* 事件链）状态机测试 —— 不启动
 * Electron，直接实例化（tmp userData）并直灌私有钩子（同 checkpoint 测试风格）。
 *
 * 覆盖：错误回合起链、waiting 期无关回合（错误/正常收尾）不推进不消解、
 * running 期只认本链认领的回合、不可重试错误不起链。定时器走 fake timers，
 * 从不推进——fireTurnRetry 的 prompt 派发不在本文件覆盖。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineEvent, EngineId } from '@shared/types';
import { SessionManager } from './SessionManager';
import type { RetryChain } from './lifecycle/retryChain';
import type { TurnErrorEntry } from './session/sessionTypes';
import * as notifyMod from '../notify';
import {
  createTestLiveSession,
  createTestSessionManager,
  installMethodSpy,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
    await sm.disposeAll().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  vi.useFakeTimers();
  state.dir = mkdtempSync(join(tmpdir(), 'sm-turnretry-'));
  dirs.push(state.dir);
});

const ERROR_RETRY: AppSettings['errorRetry'] = {
  enabled: true,
  maxAttempts: 5,
  initialDelayMs: 5_000,
  maxDelayMs: 300_000,
  jitterRatio: 0.25,
};

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir, { errorRetry: ERROR_RETRY });
  managers.push(sm);
  return sm;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  const meta = makeTestSessionMeta(id, engine, {
    chatMode: 'chat',
    modelId: 'glm',
    createdAt: 1,
    updatedAt: 1,
  });
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession(meta, { adapterLastUsedAt: Date.now() }));
}

const turnErrorOf = (sm: SessionManager): Map<string, TurnErrorEntry> => sessionManagerSeam(sm).turnError;

/** 只读取链实例（生产接缝 `retryChainFor`，不暴露可变记录）；状态操作走 RetryChain API。 */
const chainOf = (sm: SessionManager, sessionId: string): RetryChain | undefined =>
  sm.retryChainFor(sessionId);

/** 把链推进到 running（真实 API：waiting → running），再回填引擎认领的回合号。 */
const beginWithTurn = (sm: SessionManager, sessionId: string, turnId: number): void => {
  const chain = chainOf(sm, sessionId);
  if (!chain) throw new Error(`no retry chain for ${sessionId}`);
  expect(chain.begin(chain.get()!.retryId)).toBe(true);
  chain.get()!.activeTurnId = turnId;
};

type TurnEndedEvent = Extract<EngineEvent, { type: 'turn.ended' }>;

const endTurn = (sm: SessionManager, sessionId: string, turnId: number, stopReason: TurnEndedEvent['stopReason']): void =>
  sessionManagerSeam(sm).handleTurnEndedRetry(sessionId, { type: 'turn.ended', turnId, stopReason });

const seedError = (sm: SessionManager, sessionId: string, turnId: number, message: string): void => {
  turnErrorOf(sm).set(sessionId, { turnId, source: 'provider', message });
};

describe('SessionManager 回合自动重试状态机', () => {
  it('可重试错误回合起链：waiting、attempt=1、记住失败回合与文案', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    const retry = chainOf(sm, 's1')?.get();
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, maxAttempts: 5, phase: 'waiting', message: '503 Service Unavailable' });
  });

  it('产出点可指定纠正提示与更小的重试上限（伪工具转录只值得再试一次）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      source: 'provider',
      message: '模型把工具调用写成了文本',
      code: 'omp-text-tool-transcript',
      transient: true,
      retryText: '请改用真实工具调用',
      retryDisplayText: '自动重试：纠正伪工具转录',
      retryMaxAttempts: 1,
    });
    endTurn(sm, 's1', 1, 'error');

    const retry = chainOf(sm, 's1')?.get();
    expect(retry).toMatchObject({
      maxAttempts: 1,
      retryText: '请改用真实工具调用',
      retryDisplayText: '自动重试：纠正伪工具转录',
      phase: 'waiting',
    });
  });

  it('fireTurnRetry 把纠正提示发给引擎，用户气泡只用本地化短标签', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const promptSpy = vi.spyOn(sm, 'prompt').mockResolvedValue({ delivered: true });
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      source: 'provider',
      message: '模型把工具调用写成了文本',
      code: 'omp-text-tool-transcript',
      transient: true,
      retryText: '请改用真实工具调用',
      retryDisplayText: '自动重试：纠正伪工具转录',
      retryMaxAttempts: 1,
    });
    endTurn(sm, 's1', 1, 'error');
    // 退避带 ±jitterRatio 抖动：按首次退避的上界推进，避免随机值把用例打成偶发红。
    await vi.advanceTimersByTimeAsync(ERROR_RETRY.initialDelayMs * (1 + ERROR_RETRY.jitterRatio) + 1);

    expect(promptSpy).toHaveBeenCalledWith(
      's1',
      '请改用真实工具调用',
      undefined,
      undefined,
      undefined,
      'auto',
      { displayText: '自动重试：纠正伪工具转录', dispatchKind: 'transient-retry' },
    );
  });

  it('waiting 期无关错误回合不推进链（attempt/文案/相位原样）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    // 重试定时器还没点火，引擎自发/后台回合以错误收尾 —— 与本链无关。
    seedError(sm, 's1', 99, 'ECONNRESET');
    endTurn(sm, 's1', 99, 'error');

    const retry = chainOf(sm, 's1')?.get();
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, phase: 'waiting', message: '503 Service Unavailable' });
  });

  it('waiting 期无关正常收尾不误判 recovered（链保留待点火）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    endTurn(sm, 's1', 99, 'end_turn');

    const retry = chainOf(sm, 's1')?.get();
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, phase: 'waiting' });
  });

  it('running 期本链回合错误推进：attempt 递增并回到 waiting', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    beginWithTurn(sm, 's1', 2);

    seedError(sm, 's1', 2, '502 Bad Gateway');
    endTurn(sm, 's1', 2, 'error');

    expect(chainOf(sm, 's1')?.get()).toMatchObject({ failedTurnId: 1, attempt: 2, phase: 'waiting', message: '502 Bad Gateway' });
  });

  it('running 期无关回合错误不推进链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    beginWithTurn(sm, 's1', 2);

    seedError(sm, 's1', 3, 'ECONNRESET');
    endTurn(sm, 's1', 3, 'error');

    expect(chainOf(sm, 's1')?.get()).toMatchObject({ attempt: 1, phase: 'running', activeTurnId: 2, message: '503 Service Unavailable' });
  });

  it('不可重试错误（auth）不起链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '401 Unauthorized');
    endTurn(sm, 's1', 1, 'error');

    expect(chainOf(sm, 's1')?.get()).toBeUndefined();
  });
});

// ------------------------------------------------- 上游超窗拒收：真值回灌占用环

/**
 * 2026-09-30 事故锚点（会话「赛马继续按钮失效」）：同引擎换模型别名 = 换上游路由，
 * 两条路由对同一段对话的计数可差 1.86×（chat 桥丢历史思考 → 环上 602.4k/60%；
 * 协议直连原样转发 → 上游判 1,121,198 → 400）。此时请求发不出去，而占用卡仍显示
 * 「没超」，压缩也救不了（压缩请求本身同样被拒）。修法：**拒收文案里的数字是这份
 * 路由下唯一可信的真值**，回灌占用环 —— `used > size` 即双端超窗行条/输入框闸门的
 * 唯一判据，故两端零新增 UI；同时盖语言无关的不可重试码（重试只是把同一份超大
 * 请求原样再发一遍）。
 */
describe('SessionManager 上游超窗拒收的真值回灌', () => {
  const OVERFLOW_400 =
    "API Error: 400 This model's maximum context length is 1048576 tokens. However, you requested 1153198 tokens (1121198 in the messages, 32000 in the completion). Please reduce the length of the messages or completion. (request_id: e0def8b7-d9c9-4ce5-96de-ff6dca8867be)";

  function captureFrames(sm: SessionManager): EngineEvent[] {
    const frames: EngineEvent[] = [];
    installMethodSpy<[string, EngineEvent], void, (_id: string, e: EngineEvent) => void>(
      sm,
      'forward',
      () => (_id, e) => {
        frames.push(e);
      },
    );
    return frames;
  }

  it('★ 400 超窗：回灌 used=in the messages、size 用本层已知窗口、盖码且不起链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    // 现场还原：旧路由的读数（1M 窗口、环上 60%）
    sessionManagerSeam(sm).lastUsageSnapshot.set('s1', { used: 602_372, size: 1_000_000 });
    const frames = captureFrames(sm);

    sessionManagerSeam(sm).onEngineEvent('s1', {
      type: 'error',
      turnId: 17,
      source: 'engine',
      message: OVERFLOW_400,
    });

    // ① used 取「in the messages」（不含 32k completion 预留），size 由本层补齐 ——
    //    不是文案里的 1048576：那是「这家上游怎么算」，与引擎/目录给的窗口不是一回事。
    //    toContainEqual 是深比较 → 同时锁住「刻意不打 origin」（origin 非空 = 非实时
    //    读数，见 usage.update 的 origin 语义）。
    expect(frames).toContainEqual({ type: 'usage.update', used: 1_121_198, size: 1_000_000 });
    // ② 语言无关的不可重试码（中英文界面判定一致，不靠本地化文案正则）
    expect(turnErrorOf(sm).get('s1')).toMatchObject({
      turnId: 17,
      source: 'engine',
      code: 'context length exceeded',
      message: OVERFLOW_400,
    });
    // ③ 该错误回合收尾不起重试链
    endTurn(sm, 's1', 17, 'error');
    expect(chainOf(sm, 's1')?.get()).toBeUndefined();
  });

  it('非超窗错误不动占用读数（429/503 照旧可重试）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    sessionManagerSeam(sm).lastUsageSnapshot.set('s1', { used: 602_372, size: 1_000_000 });
    const frames = captureFrames(sm);

    sessionManagerSeam(sm).onEngineEvent('s1', {
      type: 'error',
      turnId: 3,
      source: 'provider',
      message: 'API Error: Request rejected (429) · status code (no body)',
    });

    expect(frames.some((e) => e.type === 'usage.update')).toBe(false);
    expect(turnErrorOf(sm).get('s1')?.code).toBeUndefined();
    endTurn(sm, 's1', 3, 'error');
    expect(chainOf(sm, 's1')?.get()).toMatchObject({ failedTurnId: 3, phase: 'waiting' });
  });
});

// ------------------------------------------- 产出点指定首次退避（上游排队 65s）

/**
 * BYOK 网关的排队预算是 60s：重试若仍按全局 5s 起步，会在队列里空转并把
 * 「排队」误报成失败。产出点用 `retryDelayMs` 声明首次退避的基准，后续尝试
 * 仍走全局指数退避 + jitter。
 */
describe('SessionManager 回合重试的产出点退避基准', () => {
  function captureFrames(sm: SessionManager): EngineEvent[] {
    const frames: EngineEvent[] = [];
    installMethodSpy<[string, EngineEvent], void, (_id: string, e: EngineEvent) => void>(
      sm,
      'forward',
      () => (_id, e) => {
        frames.push(e);
      },
    );
    return frames;
  }

  it('★ retryDelayMs=65000 → scheduled.delayMs 落在 65s ± jitter 内（不是全局 5s）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const frames = captureFrames(sm);
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      source: 'provider',
      message: '上游模型排队/限流',
      code: 'upstream-queue',
      transient: true,
      retryMaxAttempts: 1,
      retryDelayMs: 65_000,
    });
    endTurn(sm, 's1', 1, 'error');

    const scheduled = frames.find((e) => e.type === 'turn.retry.scheduled');
    expect(scheduled).toBeDefined();
    const delayMs = scheduled && 'delayMs' in scheduled ? scheduled.delayMs : 0;
    expect(delayMs).toBeGreaterThanOrEqual(65_000 * (1 - ERROR_RETRY.jitterRatio));
    expect(delayMs).toBeLessThanOrEqual(65_000 * (1 + ERROR_RETRY.jitterRatio));
    // 基准落在链上：第二次失败仍以 65s 为起点，不悄悄退回全局 5s。
    expect(chainOf(sm, 's1')?.get()?.baseDelayMs).toBe(65_000);
  });

  it('★ retryMaxAttempts=1 → 只调度一次；第二次失败直接 exhausted', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const frames = captureFrames(sm);
    const promptSpy = vi.spyOn(sm, 'prompt').mockResolvedValue({ delivered: true });
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      source: 'provider',
      message: '上游模型排队/限流',
      code: 'upstream-queue',
      transient: true,
      retryMaxAttempts: 1,
      retryDelayMs: 65_000,
    });
    endTurn(sm, 's1', 1, 'error');
    expect(frames.filter((e) => e.type === 'turn.retry.scheduled')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(65_000 * (1 + ERROR_RETRY.jitterRatio) + 1);
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(chainOf(sm, 's1')?.get()?.phase).toBe('running');

    // 重试回合再次失败（activeTurnId 尚未回填也接受）→ 上限 1，直接耗尽。
    seedError(sm, 's1', 2, '上游模型排队/限流');
    endTurn(sm, 's1', 2, 'error');
    expect(frames.some((e) => e.type === 'turn.retry.exhausted')).toBe(true);
    expect(frames.filter((e) => e.type === 'turn.retry.scheduled')).toHaveLength(1);
    expect(chainOf(sm, 's1')?.get()).toBeUndefined();
  });

  it('★ 官方额度耗尽（quotaExhausted）不调度重试', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const frames = captureFrames(sm);
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      source: 'provider',
      message: '账号额度已用完',
      code: 'provider-quota-exhausted',
      transient: false,
      quotaExhausted: true,
    });
    endTurn(sm, 's1', 1, 'error');

    expect(frames.some((e) => e.type === 'turn.retry.scheduled')).toBe(false);
    expect(chainOf(sm, 's1')?.get()).toBeUndefined();
  });

  it('★ 第二次失败未带 retryDelayMs → 沿用链上 65s 基准（attempt=2 退避 ≈130s）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const frames = captureFrames(sm);
    vi.spyOn(sm, 'prompt').mockResolvedValue({ delivered: true });
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      source: 'provider',
      message: '上游模型排队/限流',
      code: 'upstream-queue',
      transient: true,
      retryDelayMs: 65_000,
    });
    endTurn(sm, 's1', 1, 'error');
    await vi.advanceTimersByTimeAsync(65_000 * (1 + ERROR_RETRY.jitterRatio) + 1);

    // 重试回合再次失败，但这次产出点没带基准延迟 → 必须沿用链上的 65s。
    turnErrorOf(sm).set('s1', {
      turnId: 2,
      source: 'provider',
      message: '上游模型排队/限流',
      code: 'upstream-queue',
      transient: true,
    });
    endTurn(sm, 's1', 2, 'error');

    const scheduled = frames.filter((e) => e.type === 'turn.retry.scheduled').at(-1);
    const delayMs = scheduled && 'delayMs' in scheduled ? scheduled.delayMs : 0;
    expect(delayMs).toBeGreaterThanOrEqual(130_000 * (1 - ERROR_RETRY.jitterRatio));
    expect(delayMs).toBeLessThanOrEqual(130_000 * (1 + ERROR_RETRY.jitterRatio));
    expect(chainOf(sm, 's1')?.get()?.baseDelayMs).toBe(65_000);
  });

  it('★ 定时 Cron 瞬时重试快照 unattendedAuto=true 并跨二次失败持续以 origin=cron 派发；后续普通 auto/user 回合恢复 origin=auto', async () => {
    const sm = makeSM();
    injectSession(sm, 's-cron-retry', 'antigravity');
    const promptSpy = vi.spyOn(sm, 'prompt').mockResolvedValue({ delivered: true });
    const agyRecovery = sessionManagerSeam(sm).agyRecovery;

    // 1) 定时 Cron 回合瞬时失败：起链即快照 unattendedAuto=true，第 1 次与第 2 次重放均走 'cron'
    agyRecovery.notePrompt('s-cron-retry', { text: 'nightly task', unattendedAuto: true });
    seedError(sm, 's-cron-retry', 1, '503 Service Unavailable');
    endTurn(sm, 's-cron-retry', 1, 'error');
    expect(chainOf(sm, 's-cron-retry')?.get()?.unattendedAuto).toBe(true);

    await vi.advanceTimersByTimeAsync(ERROR_RETRY.initialDelayMs * (1 + ERROR_RETRY.jitterRatio) + 1);
    expect(promptSpy).toHaveBeenLastCalledWith('s-cron-retry', '继续', undefined, undefined, undefined, 'cron', { dispatchKind: 'transient-retry' });

    // 模拟重试第 1 次再次瞬时失败（attempt 2）：仍保留 unattendedAuto=true，第二次重放继续走 'cron'
    seedError(sm, 's-cron-retry', 2, '502 Bad Gateway');
    endTurn(sm, 's-cron-retry', 2, 'error');
    expect(chainOf(sm, 's-cron-retry')?.get()?.unattendedAuto).toBe(true);
    await vi.advanceTimersByTimeAsync(ERROR_RETRY.initialDelayMs * 2 * (1 + ERROR_RETRY.jitterRatio) + 1);
    expect(promptSpy).toHaveBeenLastCalledWith('s-cron-retry', '继续', undefined, undefined, undefined, 'cron', { dispatchKind: 'transient-retry' });

    // 收尾该链
    endTurn(sm, 's-cron-retry', 3, 'end_turn');
    promptSpy.mockClear();

    // 2) 同会话随后由 XAgent 回传 / 赛马交付 / 用户发起新回合（unattendedAuto 未置位）：
    //    必须清除旧 Cron 标记，重试快照不再带 unattendedAuto，派发走 'auto'
    agyRecovery.notePrompt('s-cron-retry', { text: 'xagent return payload' });
    seedError(sm, 's-cron-retry', 4, '503 Service Unavailable');
    endTurn(sm, 's-cron-retry', 4, 'error');
    expect(chainOf(sm, 's-cron-retry')?.get()?.unattendedAuto).toBeUndefined();

    await vi.advanceTimersByTimeAsync(ERROR_RETRY.initialDelayMs * (1 + ERROR_RETRY.jitterRatio) + 1);
    expect(promptSpy).toHaveBeenLastCalledWith('s-cron-retry', '继续', undefined, undefined, undefined, 'auto', { dispatchKind: 'transient-retry' });
  });
});

describe('SessionManager 429 限流 / 硬配额 / 立即重试', () => {
  it('硬配额 429（Token Plan 用量上限）即使 transient:true 也不起重试链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056) (type=rate_limit_error)',
      code: 'rate_limit_error',
      status: 429,
      transient: true,
      source: 'provider',
    });
    endTurn(sm, 's1', 1, 'error');
    expect(chainOf(sm, 's1')).toBeUndefined();
  });

  it('普通 429 使用长冷却（60s / 最多 3 次 / reason=rate-limit），策略设为 never 时不起链', () => {
    const smDelay = makeSM();
    injectSession(smDelay, 's1', 'omp');
    turnErrorOf(smDelay).set('s1', {
      turnId: 1,
      message: 'HTTP 429 Too Many Requests',
      status: 429,
      transient: true,
      source: 'provider',
    });
    endTurn(smDelay, 's1', 1, 'error');
    expect(chainOf(smDelay, 's1')?.get()).toMatchObject({
      failedTurnId: 1,
      attempt: 1,
      maxAttempts: 3,
      baseDelayMs: 60_000,
      phase: 'waiting',
      reason: 'rate-limit',
    });

    const smNever = makeSM();
    sessionManagerSeam(smNever).settings.set({
      errorRetry: {
        ...sessionManagerSeam(smNever).settings.get().errorRetry,
        rateLimitPolicy: 'never',
      },
    });
    injectSession(smNever, 's1', 'omp');
    turnErrorOf(smNever).set('s1', {
      turnId: 1,
      message: 'HTTP 429 Too Many Requests',
      status: 429,
      transient: true,
      source: 'provider',
    });
    endTurn(smNever, 's1', 1, 'error');
    expect(chainOf(smNever, 's1')).toBeUndefined();
  });

  it('retryAutoRetryNow 在 waiting 态立即跳过冷却并防重复触发', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    const promptSpy = vi.spyOn(sm, 'prompt').mockResolvedValue({ delivered: true });

    expect(sm.retryAutoRetryNow('s1')).toBe(false);

    turnErrorOf(sm).set('s1', {
      turnId: 1,
      message: 'HTTP 429 Too Many Requests',
      status: 429,
      transient: true,
      source: 'provider',
    });
    endTurn(sm, 's1', 1, 'error');
    expect(chainOf(sm, 's1')?.get()?.phase).toBe('waiting');
    expect(promptSpy).not.toHaveBeenCalled();

    expect(sm.retryAutoRetryNow('s1')).toBe(true);
    expect(chainOf(sm, 's1')?.get()).toMatchObject({ phase: 'running', reason: 'rate-limit' });
    // 已进入 running 态，重复点击立即重试返回 false。
    expect(sm.retryAutoRetryNow('s1')).toBe(false);

    await Promise.resolve();
    await Promise.resolve();
    expect(promptSpy).toHaveBeenCalledTimes(1);

    // 原先的 60s 定时器已被清除，推进时间不再重复派发。
    await vi.advanceTimersByTimeAsync(70_000);
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });

  it('fireTurnRetry catch 只在 running 态补结算（不双扣 attempt），且 429 变为 502 后刷新 reason=transient', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    let rejectPrompt!: (e: Error) => void;
    vi.spyOn(sm, 'prompt').mockImplementation(
      () =>
        new Promise((_res, rej) => {
          rejectPrompt = rej;
        }),
    );

    turnErrorOf(sm).set('s1', {
      turnId: 1,
      message: 'HTTP 429 Too Many Requests',
      status: 429,
      transient: true,
      source: 'provider',
    });
    endTurn(sm, 's1', 1, 'error');
    expect(chainOf(sm, 's1')?.get()).toMatchObject({ attempt: 1, phase: 'waiting', reason: 'rate-limit' });

    // 开始第 1 次立即重试 -> running；然后模拟回合先通过 error + turn.ended(502) 推进为 attempt=2 waiting，
    // 随后原先的 prompt promise 才 reject：catch 看到 phase=waiting，严禁再 fail() 一次把 attempt 加到 3。
    expect(sm.retryAutoRetryNow('s1')).toBe(true);
    await Promise.resolve();
    const retry = chainOf(sm, 's1')!.get()!;
    expect(retry.phase).toBe('running');
    retry.activeTurnId = 2;
    turnErrorOf(sm).set('s1', {
      turnId: 2,
      message: '502 Bad Gateway',
      status: 502,
      transient: true,
      source: 'provider',
    });
    endTurn(sm, 's1', 2, 'error');
    expect(chainOf(sm, 's1')?.get()).toMatchObject({ attempt: 2, phase: 'waiting', reason: 'transient' });

    rejectPrompt(new Error('HTTP 429 rate limit'));
    await Promise.resolve();
    await Promise.resolve();
    expect(chainOf(sm, 's1')?.get()).toMatchObject({ attempt: 2, phase: 'waiting', reason: 'transient' });
  });

  it('fireTurnRetry running 态抛 client 429 异常时走 evaluateTurnErrorRetry 写 rate-limit 冷却', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
    // 先由普通 503 起链（maxAttempts=5），再在首次执行 prompt 时抛出 429 client 错误。
    vi.spyOn(sm, 'prompt').mockRejectedValueOnce(new Error('HTTP 429 Too Many Requests'));
    turnErrorOf(sm).set('s1', {
      turnId: 1,
      message: '503 Service Unavailable',
      status: 503,
      transient: true,
      source: 'provider',
    });
    endTurn(sm, 's1', 1, 'error');
    expect(sm.retryAutoRetryNow('s1')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(chainOf(sm, 's1')?.get()).toMatchObject({
      attempt: 2,
      maxAttempts: 3,
      phase: 'waiting',
      reason: 'rate-limit',
    });
  });

  it('可自动重试错误在回合内不提前弹通知；硬配额不可重试错误仅在 turn.ended 后通知一次', () => {
    const sm = makeSM();
    sessionManagerSeam(sm).settings.set({
      notifications: { taskComplete: false, question: false, error: true },
    });
    injectSession(sm, 's1', 'omp');
    const notifySpy = vi.spyOn(notifyMod, 'notifyWithSession').mockImplementation(() => undefined);
    const seam = sessionManagerSeam(sm);

    // 1. 回合内出现可重试 503：error 到来与 turn.ended 起链都不弹系统通知。
    seam.onEngineEvent('s1', { type: 'turn.started', turnId: 1 });
    seam.onEngineEvent('s1', { type: 'error', turnId: 1, source: 'provider', message: '503 Service Unavailable', status: 503, transient: true });
    expect(notifySpy).not.toHaveBeenCalled();
    seam.onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(chainOf(sm, 's1')?.get()?.phase).toBe('waiting');
    expect(notifySpy).not.toHaveBeenCalled();

    // 取消该链，再测试硬配额不可重试场景：error 时延后，turn.ended 判不重试后弹一次通知。
    sm.cancelAutoRetry('s1');
    notifySpy.mockClear();
    seam.onEngineEvent('s1', { type: 'turn.started', turnId: 2 });
    seam.onEngineEvent('s1', {
      type: 'error',
      turnId: 2,
      source: 'provider',
      message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056)',
      status: 429,
      transient: false,
    });
    expect(notifySpy).not.toHaveBeenCalled();
    seam.onEngineEvent('s1', { type: 'turn.ended', turnId: 2, stopReason: 'error' });
    expect(chainOf(sm, 's1')).toBeUndefined();
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({ kind: 'error', sessionId: 's1' });
  });

  it('SessionEventRouter 在 rateLimitPolicy=never 时阻断 Cancelable 引擎 429 重试：补发唯一 error(transient:false)、aborted 终态仍单次通知、并抑制后续重复 error', async () => {
    const sm = makeSM();
    sessionManagerSeam(sm).settings.set({
      errorRetry: {
        ...sessionManagerSeam(sm).settings.get().errorRetry,
        rateLimitPolicy: 'never',
      },
      notifications: { taskComplete: false, question: false, error: true },
    });
    const notifySpy = vi.spyOn(notifyMod, 'notifyWithSession').mockImplementation(() => undefined);
    const cancelEngineRetry = vi.fn().mockResolvedValue(undefined);
    const meta = makeTestSessionMeta('s-eng', 'omp', { status: 'running' });
    sessionManagerSeam(sm).sessions.set(
      's-eng',
      createTestLiveSession(meta, {
        adapter: makeFakeEngineAdapter({ cancelEngineRetry }),
      }),
    );
    const events: EngineEvent[] = [];
    sm.subscribe('s-eng', (e) => events.push(e));
    const seam = sessionManagerSeam(sm);
    // 1. 普通 429 scheduled -> cancelEngineRetry -> 无 error 帧的 cancelled 收口（OMP/Pi aborted 形态）
    seam.onEngineEvent('s-eng', { type: 'turn.started', turnId: 1 });
    seam.onEngineEvent('s-eng', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'omp-retry-1',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 5000,
      nextAt: Date.now() + 5000,
      message: 'HTTP 429 Too Many Requests',
    });
    seam.onEngineEvent('s-eng', { type: 'system.notice', turnId: 1, text: 'Retrying…' });
    seam.onEngineEvent('s-eng', { type: 'turn.retry.cancelled', turnId: 1, retryId: 'omp-retry-1' });
    seam.onEngineEvent('s-eng', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' });
    await Promise.resolve();

    expect(cancelEngineRetry).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'turn.retry.scheduled')).toBe(false);
    expect(events.some((e) => e.type === 'system.notice')).toBe(false);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(chainOf(sm, 's-eng')).toBeUndefined();

    // 2. 若引擎收口前又额外发出同回合 error 帧，总闸必须去重，保持仅一张错误卡、一次通知
    notifySpy.mockClear();
    events.length = 0;
    seam.onEngineEvent('s-eng', { type: 'turn.started', turnId: 2 });
    seam.onEngineEvent('s-eng', {
      type: 'turn.retry.scheduled',
      turnId: 2,
      retryId: 'omp-retry-2',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 5000,
      nextAt: Date.now() + 5000,
      message: 'HTTP 429 Too Many Requests',
    });
    seam.onEngineEvent('s-eng', {
      type: 'error',
      turnId: 2,
      source: 'provider',
      message: 'HTTP 429 Too Many Requests',
      status: 429,
      transient: true,
    });
    seam.onEngineEvent('s-eng', { type: 'turn.ended', turnId: 2, stopReason: 'error' });
    await Promise.resolve();
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(chainOf(sm, 's-eng')).toBeUndefined();
  });

  it('SessionEventRouter 阻断引擎重试取消失败时不锁死：cancelEngineRetry 失败升级 cancel()→dispose()，全失败时第二帧可重试且仅发一次 error', async () => {
    const sm = makeSM();
    sessionManagerSeam(sm).settings.set({
      errorRetry: {
        ...sessionManagerSeam(sm).settings.get().errorRetry,
        rateLimitPolicy: 'never',
      },
    });
    const cancelEngineRetry = vi.fn().mockRejectedValue(new Error('abort_retry rejected'));
    const cancel = vi.fn().mockRejectedValueOnce(new Error('cancel failed')).mockResolvedValue(undefined);
    const dispose = vi.fn().mockRejectedValueOnce(new Error('dispose failed')).mockResolvedValue(undefined);
    const meta = makeTestSessionMeta('s-esc', 'pi', { status: 'running' });
    sessionManagerSeam(sm).sessions.set(
      's-esc',
      createTestLiveSession(meta, {
        adapter: makeFakeEngineAdapter({ cancelEngineRetry, cancel, dispose }),
      }),
    );
    const events: EngineEvent[] = [];
    sm.subscribe('s-esc', (e) => events.push(e));
    const seam = sessionManagerSeam(sm);

    seam.onEngineEvent('s-esc', { type: 'turn.started', turnId: 1 });
    seam.onEngineEvent('s-esc', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'pi-retry-1',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 2000,
      nextAt: Date.now() + 2000,
      message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await vi.waitFor(() => {
      expect(dispose).toHaveBeenCalledTimes(1);
    });
    expect(cancelEngineRetry).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);

    // 首次三级取消全部失败，cancelState 回到 failed；第二帧到达必须再次介入取消且不得发第二张 error 卡
    seam.onEngineEvent('s-esc', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'pi-retry-2',
      attempt: 2,
      maxAttempts: 5,
      delayMs: 4000,
      nextAt: Date.now() + 4000,
      message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
    });
    await vi.waitFor(() => {
      expect(cancel).toHaveBeenCalledTimes(2);
    });
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.some((e) => e.type === 'turn.retry.scheduled')).toBe(false);
  });

  it('SessionEventRouter 优先走 BlockedRetryAbortable：首次确认后若引擎推进到更高级 attempt，作废旧确认并触发 escalate=true', async () => {
    const sm = makeSM();
    sessionManagerSeam(sm).settings.set({
      errorRetry: {
        ...sessionManagerSeam(sm).settings.get().errorRetry,
        rateLimitPolicy: 'never',
      },
    });
    const abortBlockedRetry = vi.fn().mockResolvedValue(undefined);
    const meta = makeTestSessionMeta('s-strict', 'opencode', { status: 'running' });
    sessionManagerSeam(sm).sessions.set(
      's-strict',
      createTestLiveSession(meta, {
        adapter: makeFakeEngineAdapter({ abortBlockedRetry }),
      }),
    );
    const events: EngineEvent[] = [];
    sm.subscribe('s-strict', (e) => events.push(e));
    const seam = sessionManagerSeam(sm);

    seam.onEngineEvent('s-strict', { type: 'turn.started', turnId: 1 });
    seam.onEngineEvent('s-strict', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'oc-retry-1',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 2000,
      nextAt: Date.now() + 2000,
      message: 'HTTP 429 Too Many Requests',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(abortBlockedRetry).toHaveBeenCalledTimes(1);
    expect(abortBlockedRetry).toHaveBeenNthCalledWith(1, 1, { escalate: false });

    // 同 attempt=1 重复帧仍去重
    seam.onEngineEvent('s-strict', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'oc-retry-1',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 2000,
      nextAt: Date.now() + 2000,
      message: 'HTTP 429 Too Many Requests',
    });
    await Promise.resolve();
    expect(abortBlockedRetry).toHaveBeenCalledTimes(1);

    // 确认后引擎连续推进 2→3→4 及换新 retryId，绝不被普通次数上限(3)吞掉，始终触发 escalate=true 且保持唯一错卡与唯一终态
    for (const [idx, next] of [
      { attempt: 2, retryId: 'oc-retry-1' },
      { attempt: 3, retryId: 'oc-retry-1' },
      { attempt: 4, retryId: 'oc-retry-1' },
      { attempt: 4, retryId: 'oc-retry-2' },
    ].entries()) {
      seam.onEngineEvent('s-strict', {
        type: 'turn.retry.scheduled',
        turnId: 1,
        retryId: next.retryId,
        attempt: next.attempt,
        maxAttempts: 5,
        delayMs: 4000,
        nextAt: Date.now() + 4000,
        message: 'HTTP 429 Too Many Requests',
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(abortBlockedRetry).toHaveBeenNthCalledWith(idx + 2, 1, { escalate: true });
    }
    expect(abortBlockedRetry).toHaveBeenCalledTimes(5);
    seam.onEngineEvent('s-strict', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'turn.ended')).toEqual([expect.objectContaining({ stopReason: 'error' })]);
    expect(events.some((e) => e.type === 'turn.retry.scheduled')).toBe(false);
  });

  it('SessionEventRouter 对非 Cancelable 引擎阻断硬配额/429 never 重试：补发 error(transient:false)、单次 cancel()、零不变量违例、单次通知', async () => {
    const sm = makeSM();
    sessionManagerSeam(sm).settings.set({
      errorRetry: {
        ...sessionManagerSeam(sm).settings.get().errorRetry,
        rateLimitPolicy: 'never',
      },
      notifications: { taskComplete: false, question: false, error: true },
    });
    const notifySpy = vi.spyOn(notifyMod, 'notifyWithSession').mockImplementation(() => undefined);
    const runtimeViolations: string[] = [];
    sessionManagerSeam(sm).turnInvariants.setViolationHandlers({
      onRuntimeViolation: (_sid, _eng, v) => runtimeViolations.push(v.code),
    });

    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const meta = makeTestSessionMeta('s-opencode', 'opencode', { status: 'running' });
    sessionManagerSeam(sm).sessions.set(
      's-opencode',
      createTestLiveSession(meta, {
        adapter: makeFakeEngineAdapter({ cancel: cancelSpy }),
      }),
    );

    const events: EngineEvent[] = [];
    sm.subscribe('s-opencode', (e) => events.push(e));
    const seam = sessionManagerSeam(sm);

    seam.onEngineEvent('s-opencode', { type: 'turn.started', turnId: 1 });
    seam.onEngineEvent('s-opencode', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'opencode-retry-1',
      attempt: 1,
      maxAttempts: 5,
      delayMs: 5_000,
      nextAt: Date.now() + 5_000,
      message: 'HTTP 429 Too Many Requests',
    });
    // 同回合重复 scheduled 不得二次 cancel 或二次报错
    seam.onEngineEvent('s-opencode', {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'opencode-retry-1',
      attempt: 2,
      maxAttempts: 5,
      delayMs: 10_000,
      nextAt: Date.now() + 10_000,
      message: 'HTTP 429 Too Many Requests',
    });
    seam.onEngineEvent('s-opencode', { type: 'system.notice', turnId: 1, text: 'Retrying…' });
    seam.onEngineEvent('s-opencode', { type: 'turn.retry.cancelled', turnId: 1, retryId: 'opencode-retry-1' });
    seam.onEngineEvent('s-opencode', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' });

    await Promise.resolve();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    expect(events.some((e) => e.type === 'turn.retry.scheduled')).toBe(false);
    expect(events.some((e) => e.type === 'turn.retry.cancelled')).toBe(false);
    expect(events.some((e) => e.type === 'system.notice')).toBe(false);
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(chainOf(sm, 's-opencode')).toBeUndefined();
    expect(runtimeViolations).toEqual([]);
    const silentRetryViolations = seam.turnInvariants
      .evaluateSilentFinalize('s-opencode', 'opencode')
      .filter((v) => v.code.startsWith('turn.retry.'));
    expect(silentRetryViolations).toEqual([]);
  });

  it('错误通知按回合跨 exhausted 崩溃兜底、late exhausted 与重复崩溃状态严格去重（各仅通知一次）', () => {
    const sm = makeSM();
    sessionManagerSeam(sm).settings.set({
      errorRetry: {
        ...sessionManagerSeam(sm).settings.get().errorRetry,
        enabled: false,
      },
      notifications: { taskComplete: false, question: false, error: true },
    });
    injectSession(sm, 's1', 'omp');
    const notifySpy = vi.spyOn(notifyMod, 'notifyWithSession').mockImplementation(() => undefined);
    const seam = sessionManagerSeam(sm);

    // 1. error -> turn.retry.exhausted -> session.status('error')（无 turn.ended）：只发 1 次通知
    seam.onEngineEvent('s1', { type: 'turn.started', turnId: 1 });
    seam.onEngineEvent('s1', { type: 'error', turnId: 1, source: 'provider', message: '502 upstream down', transient: true });
    seam.onEngineEvent('s1', { type: 'turn.retry.exhausted', turnId: 1, retryId: 'r1', attempts: 3, message: '502 upstream down', source: 'engine' });
    seam.onEngineEvent('s1', { type: 'session.status', status: 'error', detail: 'crashed' });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // 2. error -> turn.ended('error') -> 迟到 turn.retry.exhausted：只发 1 次通知
    notifySpy.mockClear();
    seam.onEngineEvent('s1', { type: 'session.status', status: 'running' });
    seam.onEngineEvent('s1', { type: 'turn.started', turnId: 2 });
    seam.onEngineEvent('s1', { type: 'error', turnId: 2, source: 'provider', message: '429 quota reached', status: 429, transient: false });
    seam.onEngineEvent('s1', { type: 'turn.ended', turnId: 2, stopReason: 'error' });
    seam.onEngineEvent('s1', { type: 'turn.retry.exhausted', turnId: 2, retryId: 'r2', attempts: 1, message: '429 quota reached', source: 'engine' });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // 3. error -> session.status('error') -> session.status('closed')（无 exhausted 与 turn.ended）：只发 1 次通知
    notifySpy.mockClear();
    seam.onEngineEvent('s1', { type: 'session.status', status: 'running' });
    seam.onEngineEvent('s1', { type: 'turn.started', turnId: 3 });
    seam.onEngineEvent('s1', { type: 'error', turnId: 3, source: 'provider', message: 'connection dropped', transient: false });
    seam.onEngineEvent('s1', { type: 'session.status', status: 'error', detail: 'process-died' });
    seam.onEngineEvent('s1', { type: 'session.status', status: 'closed', detail: 'process-closed' });
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });
});
