// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 后台任务完成公告（bgDone）：
//  - 同轮多条在 1.2s 合并窗口内合成一条（1 条带名 / 1 条无名 / N 条带名 / N 条无名）；
//  - 公告带结构化 notice（各端按本地 locale 重渲染，桌面的定型 text 只作旧端回退）；
//  - 窗口期会话被删 → 整条丢弃（不复活 ghost 消息文件）。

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
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionMessagesSave: async () => undefined,
    outboxSave: async () => undefined,
  };
  useChatStore.setState({
    sessions: [meta()],
    settings: { language: 'zh' },
    // hydrated: 公告会走 schedulePersist —— 未水合会转 hydrateSession（本测试
    // 只关心公告文案，显式置真让落盘走 persistNow 的桩）。
    ui: { [SID]: { bgPending: { alive: 1, pending: 0 }, messages: [], hydrated: true } },
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function terminate(title?: string): void {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event: { type: 'background.status', change: 'terminated', alive: 0, pending: 1, title },
    ts: Date.now(),
  });
}

/** 兑现合并窗口（1.2s）后取最后一条系统公告。 */
function settled(): UnifiedMessage | undefined {
  vi.advanceTimersByTime(1300);
  return (useChatStore.getState().ui[SID]?.messages ?? []).at(-1);
}

const textOf = (m: UnifiedMessage | undefined): string => (m?.kind === 'system' ? m.text : '');

describe('后台任务完成公告：同轮合并 + 任务名', () => {
  it('单条带 title → 一条公告写明是哪个后台任务', () => {
    terminate('桌面端 vitest 全量回归');
    const m = settled();
    expect(textOf(m)).toBe('后台任务已完成：桌面端 vitest 全量回归，结果将在本轮结束后自动接续。');
    expect(m?.kind === 'system' ? m.notice : undefined).toEqual({
      type: 'bgDone',
      names: ['桌面端 vitest 全量回归'],
      count: 1,
    });
  });

  it('单条无 title → 无名原文（不出现空冒号/空占位）', () => {
    terminate(undefined);
    const text = textOf(settled());
    expect(text).toBe('后台任务已完成，结果将在本轮结束后自动接续。');
    expect(text).not.toContain('：，');
  });

  it('单条空白 title → 同无名原文', () => {
    terminate('   ');
    expect(textOf(settled())).toBe('后台任务已完成，结果将在本轮结束后自动接续。');
  });

  it('窗口内多条 → 合并成一条（带数量与前几个任务名）', () => {
    terminate('跑全量测试');
    terminate('Review WS frame upgrade');
    terminate(undefined);
    const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
    // 窗口未到点前不插流（合并中）。
    expect(msgs).toHaveLength(0);
    const m = settled();
    expect(textOf(m)).toBe('后台任务已完成：跑全量测试、Review WS frame upgrade（共 3 个），结果将在本轮结束后自动接续。');
    expect(m?.kind === 'system' ? m.notice : undefined).toEqual({
      type: 'bgDone',
      names: ['跑全量测试', 'Review WS frame upgrade'],
      count: 3,
    });
    expect(useChatStore.getState().ui[SID]?.messages).toHaveLength(1);
  });

  it('多条全部无名 → 只报数量，不出现空名占位', () => {
    terminate();
    terminate();
    expect(textOf(settled())).toBe('2 个后台任务已完成，结果将在本轮结束后自动接续。');
  });

  it('任务名最多列 3 个，超出只计数', () => {
    for (const n of ['一', '二', '三', '四', '五']) terminate(n);
    const m = settled();
    expect(textOf(m)).toBe('后台任务已完成：一、二、三（共 5 个），结果将在本轮结束后自动接续。');
    expect(m?.kind === 'system' ? m.notice?.names : undefined).toHaveLength(3);
  });

  it('窗口期会话被删 → 整条丢弃（不复活 ghost 消息文件）', () => {
    terminate('跑全量测试');
    useChatStore.setState((s) => ({ sessions: s.sessions.filter((x) => x.id !== SID) }) as never);
    vi.advanceTimersByTime(1300);
    expect(useChatStore.getState().ui[SID]?.messages ?? []).toHaveLength(0);
  });

  it('英文设置下文案与分隔符跟随语言', () => {
    useChatStore.setState({ settings: { language: 'en' } } as never);
    terminate('run full suite');
    terminate('review frame upgrade');
    expect(textOf(settled())).toBe(
      'Background tasks finished: run full suite, review frame upgrade (2 total); their results will continue in a follow-up turn.',
    );
  });
});
