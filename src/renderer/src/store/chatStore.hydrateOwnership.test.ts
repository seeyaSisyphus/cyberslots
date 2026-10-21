// @vitest-environment jsdom
// 水合是**纯读视图合并**：原样采用主进程消息库送来的消息，绝不自行改判终态。
//
// 回归背景（omp 2026-09-22 实测）：这里曾按「会话状态」判引擎是否还活着，把非
// running/starting/awaiting 会话的进行态工具卡一律归一为 canceled。而后台子代理/
// 后台命令跨回合在跑时，会话状态本就恒为 idle —— 「后台还在跑」被当成「进程已死」，
// 用户一点进会话，磁盘上恒为 in_progress 的 6 张 fan-out 子卡全被涂成 Canceled；
// 改判产物还会并入 live 列表、按 id 覆盖持久化真值，此后连 force 重水合也拿不回
// 真态（不可逆）。终态收敛的唯一真源在主进程消息库的加载期收敛
// （SessionManager.reconcilePersistedMessages）——只有它知道引擎是否真的死了，
// 且与磁盘/手机端同口径；引擎侧真死时由适配器自己发终态事件。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';

import { useChatStore } from './chatStore';

const SID = 's-hydrate';

const meta = (status: SessionMeta['status']): SessionMeta =>
  ({
    id: SID,
    engine: 'omp-rpc',
    title: 't',
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  }) as SessionMeta;

let persisted: UnifiedMessage[];

beforeEach(() => {
  persisted = [];
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => persisted,
    sessionMarkRead: async () => undefined,
    outboxSave: async () => undefined,
    sessionShadowRefusal: async () => null,
  };
});

function seed(status: SessionMeta['status']): void {
  useChatStore.setState({
    sessions: [meta(status)],
    settings: { language: 'zh' },
    activeSessionId: SID,
    ui: {
      [SID]: {
        messages: [],
        models: { current: '', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
        hydrated: false,
      },
    },
    queues: {},
    turnRetry: {},
  } as never);
}

const hydratedMessages = (): UnifiedMessage[] => useChatStore.getState().ui[SID]?.messages ?? [];

describe('水合不得改判终态（终态收敛唯一真源在主进程消息库）', () => {
  it('会话 idle：跨回合在跑的后台子卡保持 in_progress，不被涂成 canceled', async () => {
    // 磁盘真相：后台 spawn 的子卡（fan-out 形态）恒为 in_progress —— turn.ended 兜底
    // 显式豁免 background 卡，真实终态由引擎后续事件驱动。
    const bgCard = {
      kind: 'tool_call',
      id: 'm-bg',
      turnId: 1,
      toolCallId: 'tc::0',
      title: '穷举 loadHistory',
      toolKind: 'task',
      toolName: 'task',
      status: 'in_progress',
      content: { background: true },
      createdAt: 1,
    } as unknown as UnifiedMessage;
    persisted = [bgCard];
    seed('idle');

    useChatStore.getState().hydrateSession(SID);
    await vi.waitFor(() => expect(useChatStore.getState().ui[SID]?.hydrated).toBe(true));

    expect(hydratedMessages()).toEqual([bgCard]);
  });

  it('会话 closed：照样原样采用（收不收 canceled 由主进程库决定，不在这里编造）', async () => {
    // 主进程库送来的就是它加载期收敛后的结果 —— 渲染层连「照抄」之外的判断都不做。
    const converged = {
      kind: 'tool_call',
      id: 'm-done',
      turnId: 1,
      toolCallId: 'tc::1',
      title: '子任务',
      toolKind: 'task',
      toolName: 'task',
      status: 'canceled',
      content: { background: false },
      createdAt: 1,
    } as unknown as UnifiedMessage;
    persisted = [converged];
    seed('closed');

    useChatStore.getState().hydrateSession(SID);
    await vi.waitFor(() => expect(useChatStore.getState().ui[SID]?.hydrated).toBe(true));

    expect(hydratedMessages()).toEqual([converged]);
  });
});
