// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 「后台任务已完成」公告带任务名（适配器 background.status 的 title）：
//  - terminated 且本会话在跑 → 公告带上引擎给的任务名；
//  - 无 title（未登记可读名）→ 回落到无名原文，不出现空占位。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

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
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionMessagesSave: async () => undefined,
    outboxSave: async () => undefined,
  };
  useChatStore.setState({
    sessions: [meta()],
    // hydrated: 公告会走 schedulePersist —— 未水合会转 hydrateSession（本测试
    // 只关心公告文案，显式置真让落盘走 persistNow 的桩）。
    ui: { [SID]: { bgPending: { alive: 1, pending: 0 }, messages: [], hydrated: true } },
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function terminate(title?: string): string {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event: { type: 'background.status', change: 'terminated', alive: 0, pending: 1, title },
    ts: Date.now(),
  });
  const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
  const last = msgs.at(-1);
  return last?.kind === 'system' ? last.text : '';
}

describe('background.status terminated 公告带任务名', () => {
  it('有 title → 公告写明是哪个后台任务', () => {
    expect(terminate('桌面端 vitest 全量回归')).toBe('后台任务已完成：桌面端 vitest 全量回归，结果将在本轮结束后自动接续。');
  });

  it('无 title → 无名原文（不出现空冒号/空占位）', () => {
    const text = terminate(undefined);
    expect(text).toBe('后台任务已完成，结果将在本轮结束后自动接续。');
    expect(text).not.toContain('：，');
  });

  it('空白 title → 同无名原文', () => {
    expect(terminate('   ')).toBe('后台任务已完成，结果将在本轮结束后自动接续。');
  });
});
