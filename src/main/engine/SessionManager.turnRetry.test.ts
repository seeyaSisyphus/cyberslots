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

import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  vi.useFakeTimers();
  state.dir = mkdtempSync(join(tmpdir(), 'sm-turnretry-'));
  dirs.push(state.dir);
});

const ERROR_RETRY = { enabled: true, maxAttempts: 5, initialDelayMs: 5_000, maxDelayMs: 300_000, jitterRatio: 0.25 };

/** 构造被测对象：其余 7 个构造依赖在本功能路径上零调用，空桩即可
 *（settings.workspaces 必须存在 —— 构造函数会跑 sweepWorktreeWorkspaceEntities）。 */
function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ errorRetry: ERROR_RETRY, notifications: {}, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: {
      id,
      engine,
      title: id,
      cwd: '',
      chatMode: 'chat',
      modelId: 'glm',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    } as SessionMeta,
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

type RetryEntry = {
  retryId: string;
  failedTurnId: number;
  attempt: number;
  maxAttempts: number;
  phase: 'waiting' | 'running';
  activeTurnId?: number;
  message: string;
  retryText?: string;
  retryDisplayText?: string;
  timer?: ReturnType<typeof setTimeout>;
};

type TurnErrorEntry = {
  turnId: number;
  source: 'client' | 'engine' | 'provider';
  message: string;
  quotaExhausted?: boolean;
  code?: string;
  transient?: boolean;
  retryText?: string;
  retryDisplayText?: string;
  retryMaxAttempts?: number;
};

const turnErrorOf = (sm: SessionManager): Map<string, TurnErrorEntry> =>
  (sm as unknown as { turnError: Map<string, TurnErrorEntry> }).turnError;

const retriesOf = (sm: SessionManager): Map<string, RetryEntry> =>
  (sm as unknown as { turnRetries: Map<string, RetryEntry> }).turnRetries;

const endTurn = (sm: SessionManager, sessionId: string, turnId: number, stopReason: string): void =>
  (sm as unknown as { handleTurnEndedRetry: (s: string, e: EngineEvent) => void }).handleTurnEndedRetry(sessionId, {
    type: 'turn.ended',
    turnId,
    stopReason,
  } as EngineEvent);

const seedError = (sm: SessionManager, sessionId: string, turnId: number, message: string): void => {
  turnErrorOf(sm).set(sessionId, { turnId, source: 'provider', message });
};

describe('SessionManager 回合自动重试状态机', () => {
  it('可重试错误回合起链：waiting、attempt=1、记住失败回合与文案', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    const retry = retriesOf(sm).get('s1');
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, maxAttempts: 5, phase: 'waiting', message: '503 Service Unavailable' });
  });

  it('产出点可指定纠正提示与更小的重试上限（伪工具转录只值得再试一次）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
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

    const retry = retriesOf(sm).get('s1');
    expect(retry).toMatchObject({
      maxAttempts: 1,
      retryText: '请改用真实工具调用',
      retryDisplayText: '自动重试：纠正伪工具转录',
      phase: 'waiting',
    });
  });

  it('fireTurnRetry 把纠正提示发给引擎，用户气泡只用本地化短标签', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    const promptSpy = vi.spyOn(sm, 'prompt').mockResolvedValue({} as never);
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
      { displayText: '自动重试：纠正伪工具转录' },
    );
  });

  it('waiting 期无关错误回合不推进链（attempt/文案/相位原样）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    // 重试定时器还没点火，引擎自发/后台回合以错误收尾 —— 与本链无关。
    seedError(sm, 's1', 99, 'ECONNRESET');
    endTurn(sm, 's1', 99, 'error');

    const retry = retriesOf(sm).get('s1');
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, phase: 'waiting', message: '503 Service Unavailable' });
  });

  it('waiting 期无关正常收尾不误判 recovered（链保留待点火）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    endTurn(sm, 's1', 99, 'end_turn');

    const retry = retriesOf(sm).get('s1');
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, phase: 'waiting' });
  });

  it('running 期本链回合错误推进：attempt 递增并回到 waiting', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    const retry = retriesOf(sm).get('s1')!;
    retry.phase = 'running';
    retry.activeTurnId = 2;

    seedError(sm, 's1', 2, '502 Bad Gateway');
    endTurn(sm, 's1', 2, 'error');

    expect(retriesOf(sm).get('s1')).toMatchObject({ failedTurnId: 1, attempt: 2, phase: 'waiting', message: '502 Bad Gateway' });
  });

  it('running 期无关回合错误不推进链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    const retry = retriesOf(sm).get('s1')!;
    retry.phase = 'running';
    retry.activeTurnId = 2;

    seedError(sm, 's1', 3, 'ECONNRESET');
    endTurn(sm, 's1', 3, 'error');

    expect(retriesOf(sm).get('s1')).toMatchObject({ attempt: 1, phase: 'running', activeTurnId: 2, message: '503 Service Unavailable' });
  });

  it('不可重试错误（auth）不起链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp-rpc');
    seedError(sm, 's1', 1, '401 Unauthorized');
    endTurn(sm, 's1', 1, 'error');

    expect(retriesOf(sm).has('s1')).toBe(false);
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

  type Sink = { forward: (id: string, e: EngineEvent) => void };
  type Emitter = { onEngineEvent: (id: string, e: EngineEvent) => void; lastUsageSnapshot: Map<string, { used: number; size: number }> };

  function captureFrames(sm: SessionManager): EngineEvent[] {
    const frames: EngineEvent[] = [];
    (sm as unknown as Sink).forward = (_id, e) => frames.push(e);
    return frames;
  }

  it('★ 400 超窗：回灌 used=in the messages、size 用本层已知窗口、盖码且不起链', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    // 现场还原：旧路由的读数（1M 窗口、环上 60%）
    (sm as unknown as Emitter).lastUsageSnapshot.set('s1', { used: 602_372, size: 1_000_000 });
    const frames = captureFrames(sm);

    (sm as unknown as Emitter).onEngineEvent('s1', {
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
    expect(retriesOf(sm).has('s1')).toBe(false);
  });

  it('非超窗错误不动占用读数（429/503 照旧可重试）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude');
    (sm as unknown as Emitter).lastUsageSnapshot.set('s1', { used: 602_372, size: 1_000_000 });
    const frames = captureFrames(sm);

    (sm as unknown as Emitter).onEngineEvent('s1', {
      type: 'error',
      turnId: 3,
      source: 'provider',
      message: 'API Error: Request rejected (429) · status code (no body)',
    });

    expect(frames.some((e) => e.type === 'usage.update')).toBe(false);
    expect(turnErrorOf(sm).get('s1')?.code).toBeUndefined();
    endTurn(sm, 's1', 3, 'error');
    expect(retriesOf(sm).get('s1')).toMatchObject({ failedTurnId: 3, phase: 'waiting' });
  });
});
