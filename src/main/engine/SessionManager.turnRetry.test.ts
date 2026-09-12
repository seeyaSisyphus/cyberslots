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
  timer?: ReturnType<typeof setTimeout>;
};

type TurnErrorEntry = { turnId: number; source: 'client' | 'engine' | 'provider'; message: string; quotaExhausted?: boolean };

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
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    const retry = retriesOf(sm).get('s1');
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, maxAttempts: 5, phase: 'waiting', message: '503 Service Unavailable' });
  });

  it('waiting 期无关错误回合不推进链（attempt/文案/相位原样）', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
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
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '503 Service Unavailable');
    endTurn(sm, 's1', 1, 'error');

    endTurn(sm, 's1', 99, 'end_turn');

    const retry = retriesOf(sm).get('s1');
    expect(retry).toMatchObject({ failedTurnId: 1, attempt: 1, phase: 'waiting' });
  });

  it('running 期本链回合错误推进：attempt 递增并回到 waiting', () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'omp');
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
    injectSession(sm, 's1', 'omp');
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
    injectSession(sm, 's1', 'omp');
    seedError(sm, 's1', 1, '401 Unauthorized');
    endTurn(sm, 's1', 1, 'error');

    expect(retriesOf(sm).has('s1')).toBe(false);
  });
});
