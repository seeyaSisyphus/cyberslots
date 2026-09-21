// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 后台任务完成公告已移交主进程（SessionManager 合并窗口统一投递：
// 落库 + noteAppended 回声进视图）。渲染层的职责只剩两件：
//  - background.status 只更新 bgPending 账本快照，绝不本地合成公告
//    （否则与主进程回声双份）；
//  - 公告经 session.noteAppended 回声按 id 去重进入视图。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

const SID = 's-bgnotice';

const meta = (): SessionMeta =>
  ({
    id: SID,
    engine: 'claude',
    title: 't',
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  }) as SessionMeta;

beforeEach(() => {
  vi.useFakeTimers();
  // 桥里刻意不放任何消息写通道：渲染层若尝试本地合成公告/落盘会直接抛错。
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    outboxSave: async () => undefined,
  };
  useChatStore.setState({
    sessions: [meta()],
    settings: { language: 'zh' },
    ui: { [SID]: { bgPending: { alive: 1, pending: 0 }, messages: [], hydrated: true } },
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function feed(change: 'started' | 'terminated' | 'timeout' | 'reset', alive: number, pending: number, title?: string): void {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event: { type: 'background.status', change, alive, pending, title },
    ts: Date.now(),
  });
}

describe('background.status：渲染层不再本地合成公告', () => {
  it('terminated（含任务名）→ 只更新 bgPending，消息流零插入', () => {
    feed('terminated', 0, 1, '桌面端 vitest 全量回归');
    vi.advanceTimersByTime(5_000);
    expect(useChatStore.getState().ui[SID]?.bgPending).toEqual({ alive: 0, pending: 1 });
    expect(useChatStore.getState().ui[SID]?.messages).toHaveLength(0);
  });

  it('同轮多条 terminated → 依然零插入（合并窗口在主进程，不在渲染层）', () => {
    feed('terminated', 0, 1, '跑全量测试');
    feed('terminated', 0, 1);
    feed('terminated', 0, 1, 'Review WS frame upgrade');
    vi.advanceTimersByTime(5_000);
    expect(useChatStore.getState().ui[SID]?.messages).toHaveLength(0);
  });

  it('公告经 noteAppended 回声进入视图（结构化 notice 保真）', () => {
    feed('terminated', 0, 1, '跑全量测试');
    const note: UnifiedMessage = {
      kind: 'system',
      id: 'bg-note-1',
      turnId: -1,
      text: '后台任务已完成：跑全量测试，结果将在本轮结束后自动接续。',
      notice: { type: 'bgDone', names: ['跑全量测试'], count: 1 },
      createdAt: 1,
    };
    applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: SID,
      event: { type: 'session.noteAppended', message: note },
      ts: Date.now(),
    });
    const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ id: 'bg-note-1', notice: { type: 'bgDone', count: 1 } });
  });
});
