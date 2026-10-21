// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 投递期中止的**视图收敛**契约（2026-10-01 幽灵提问事故的渲染层半）。
//
// 事故实证：用户在引擎冷启期（实测 8.35s）点停止 → 主进程 `appendUser()` 从未
// 执行（落库点在 `await runtime` 之后）→ `prompt()` 取消分支静默 resolve →
// 渲染层收不到任何失败信号，乐观气泡（`turnId: -1`）永驻；用户点它的
// 「↺ 回退到此处」即报「未找到该提问」（主进程库里根本没有该 id）。
//
// 本文件钉死两条修复：
//  1. `session.dispatchAborted` 事件到达 → 撤下该气泡 + 内容回填输入框；
//  2. `undoToMessage` 报「未找到该提问」→ 就地移除该气泡（主进程已权威否定），
//     不再只靠重水合（`mergeHydratedMessages` 会保留 `turnId:-1`，救不回来）。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';

import { useChatStore, applySessionDispatchAborted } from './chatStore';

const SID = 's-abort';

const meta = (): SessionMeta =>
  ({
    id: SID,
    engine: 'omp-rpc',
    title: 't',
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  }) as SessionMeta;

const userMsg = (id: string, turnId: number, text = `q-${id}`): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId,
  text,
  createdAt: turnId * 100,
});

const textMsg = (id: string, turnId: number): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text: `a-${id}`,
  streaming: false,
  createdAt: turnId * 100 + 1,
});

let persisted: UnifiedMessage[];

beforeEach(() => {
  persisted = [];
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: vi.fn(async () => persisted),
    sessionMarkRead: async () => undefined,
    outboxSave: async () => undefined,
    sessionShadowRefusal: async () => null,
    sessionAppendNote: async () => undefined,
  };
});

function seed(messages: UnifiedMessage[]): void {
  useChatStore.setState({
    sessions: [meta()],
    settings: { language: 'zh' },
    activeSessionId: SID,
    ui: {
      [SID]: {
        messages,
        models: { current: '', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
        hydrated: true,
      },
    },
    queues: {},
    turnRetry: {},
    undoing: {},
    composerDrafts: {},
  } as never);
}

const view = (): UnifiedMessage[] => useChatStore.getState().ui[SID]?.messages ?? [];

const abort = (sessionId: string, messageId: string | undefined, origin: 'user' | 'auto'): void =>
  applySessionDispatchAborted((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId,
    ...(messageId ? { messageId } : {}),
    origin,
  });

describe('投递期中止（session.dispatchAborted）', () => {
  it('撤下幽灵气泡，并把内容回填输入框（用户不丢字）', () => {
    // 事故形态：引擎冷启期点停止 → 这条从未送达，也从未落库。
    seed([userMsg('u1', 1), textMsg('a1', 1), userMsg('ghost', -1, '一片黄啊')]);

    abort(SID, 'ghost', 'user');

    // 气泡撤下（不再是可点回退的幽灵）。
    expect(view().map((m) => m.id)).toEqual(['u1', 'a1']);
    // 内容回填：与回退成功后的 composerDrafts 链路同构（nonce 驱动、消费即清）。
    const draft = useChatStore.getState().composerDrafts[SID];
    expect(draft?.text).toBe('一片黄啊');
    expect(typeof draft?.nonce).toBe('number');
  });

  it('只移除指定那一条，不误伤其后已发出的消息', () => {
    // 与 messages-truncated 的区别：那条是「锚点及之后全移除」，本条只删一条。
    seed([userMsg('u1', 1), userMsg('ghost', -1), userMsg('u3', 3), textMsg('a3', 3)]);

    abort(SID, 'ghost', 'user');

    expect(view().map((m) => m.id)).toEqual(['u1', 'u3', 'a3']);
  });

  it('自动来源（cron/赛马）不回填输入框，避免污染用户正在编辑的草稿', () => {
    seed([userMsg('u1', 1), userMsg('auto-1', 2, '定时任务正文')]);

    abort(SID, 'auto-1', 'auto');

    // 自动来源的气泡由 announceUser 先落库，本就不产生幽灵；这里只断言不回填。
    expect(useChatStore.getState().composerDrafts[SID]).toBeUndefined();
  });

  it('找不到该 id（未水合视图 / 已被别的路径移除）时幂等跳过，不抛错', () => {
    seed([userMsg('u1', 1)]);

    expect(() => abort(SID, 'not-there', 'user')).not.toThrow();
    expect(view().map((m) => m.id)).toEqual(['u1']);
  });

  it('会话不在视图（ui 无条目）时不凭空创建条目', () => {
    useChatStore.setState({ ui: {} } as never);

    abort('s-other', 'ghost', 'user');

    expect(useChatStore.getState().ui['s-other']).toBeUndefined();
  });
});

describe('undo 失败即撤幽灵气泡（主进程权威否定）', () => {
  it('报「未找到该提问」时移除该气泡并回填，不再反复点反复失败', async () => {
    const undoError = new Error('Error invoking remote method \'session:undo\': Error: 未找到该提问');
    (window.cyberslots as unknown as Record<string, unknown>).sessionUndo = vi.fn(async () => {
      throw undoError;
    });
    persisted = [userMsg('u1', 1), textMsg('a1', 1)];
    seed([userMsg('u1', 1), textMsg('a1', 1), userMsg('ghost', -1, '幽灵提问')]);

    await expect(useChatStore.getState().undoToMessage(SID, 'ghost')).rejects.toThrow(/未找到该提问/);

    // 关键：幽灵**当场消失**（旧实现只强制重水合，而 mergeHydratedMessages
    // 刻意保留 turnId===-1 的本地消息 → 幽灵原地不动、用户反复点反复失败）。
    await vi.waitFor(() => expect(view().some((m) => m.id === 'ghost')).toBe(false));
    expect(view().map((m) => m.id)).toEqual(['u1', 'a1']);
  });
});
