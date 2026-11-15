/**
 * sidechat 分支系统通知抑制测试 —— 不启动 Electron，直接实例化
 * SessionManager 并以注入的 sidechat/普通 meta 对比驱动事件流，
 * 断言通知统一出口（notifyWithSession）对 sidechat 分支零调用。
 * 复用 checkpoint 测试的 electron mock / 依赖空桩模式。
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
// 通知统一出口打桩：本测试只关心「调用与否」，不关心落库/弹窗副作用。
const notify = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../notify', () => ({ notifyWithSession: (opts: Record<string, unknown>) => notify.calls.push(opts) }));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  notify.calls = [];
  state.dir = mkdtempSync(join(tmpdir(), 'sm-sidechat-notify-'));
  dirs.push(state.dir);
});

/** 构造被测对象：8 个构造依赖在本功能路径上零调用，空桩即可
 *（settings.workspaces 必须存在 —— 构造函数会跑 sweepWorktreeWorkspaceEntities）。 */
function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ notifications: { taskComplete: true, question: true, error: true }, errorRetry: { enabled: false }, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId, sidechat: boolean): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    sidechat: sidechat || undefined,
  } as SessionMeta;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, sidechat: boolean): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine, sidechat),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

const emit = (sm: SessionManager, sessionId: string, event: EngineEvent): void =>
  (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent(sessionId, event);

/** 四路通知事件全量（字段按 EngineEvent 类型必填项补齐）。
 *
 * turnId 必须错开：`turn.ended` 会把该回合登记为「已退休」，同 turnId 的后续事件会被
 * 回合闸门按 `retired-turn` 丢弃（连通知都不发）—— 真实流里它们本来就分属不同回合。
 * 全用 turnId 1 会把「4 路出口都到」的对照组判成只剩 taskComplete 的假红。 */
function fullEvents(): EngineEvent[] {
  return [
    { type: 'turn.ended', turnId: 1, stopReason: 'stop' },
    { type: 'permission.request', turnId: 2, requestId: 'r1', isQuestion: true, title: '确认?', options: [] },
    { type: 'error', turnId: 2, source: 'engine', message: 'boom' },
    { type: 'turn.retry.exhausted', turnId: 3, retryId: 'retry-1', attempts: 3, message: 'still failing' },
  ];
}

describe('SessionManager sidechat 通知抑制', () => {
  it('sidechat 分支：turn.ended 完成 / permission.request / error / retry.exhausted 全部不通知', () => {
    const sm = makeSM();
    injectSession(sm, 'branch-1', 'kimi', true);
    for (const ev of fullEvents()) emit(sm, 'branch-1', ev);
    expect(notify.calls).toHaveLength(0);
  });

  it('对照：同事件流打到普通会话仍正常通知（4 路出口都到）', () => {
    const sm = makeSM();
    injectSession(sm, 'main-1', 'kimi', false);
    for (const ev of fullEvents()) emit(sm, 'main-1', ev);
    expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete', 'question', 'error', 'error']);
  });

  it('sidechat 分支 goal 完成通知抑制（notifyGoalComplete 入口）', () => {
    const sm = makeSM();
    injectSession(sm, 'branch-2', 'kimi', true);
    // goalStatus 先置 active 再收 complete 快照 —— notifyGoalComplete 只对
    // 「曾活跃」的 goal 报完成（resume 快照重放不通知）。
    const goals = (sm as unknown as { goalStatus: Map<string, string> }).goalStatus;
    goals.set('branch-2', 'active');
    emit(sm, 'branch-2', { type: 'goal.update', goal: { status: 'complete', objective: 'done', tokensUsed: 0, timeUsedSeconds: 0 } });
    expect(notify.calls).toHaveLength(0);
  });
});
