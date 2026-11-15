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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta, UnifiedMessage } from '@shared/types';

import { SessionManager } from '../../../main/engine/SessionManager';
import { useChatStore, applyEnvelope, applySessionDispatchAborted } from './chatStore';

const mainState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => mainState.dir } }));

const SID = 's-abort';

const meta = (): SessionMeta =>
  ({
    id: SID,
    engine: 'omp',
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
    pendingMessages: {},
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

  it('pending 中的未送达气泡被撤下并恢复草稿', () => {
    seed([userMsg('u1', 1)]);
    useChatStore.setState({ pendingMessages: { [SID]: [userMsg('ghost', -1, '待恢复正文')] } } as never);

    abort(SID, 'ghost', 'user');

    expect(useChatStore.getState().pendingMessages[SID]).toEqual([]);
    expect(useChatStore.getState().composerDrafts[SID]?.text).toBe('待恢复正文');
  });

  it('冷启动发送先写独立 pending，user.echo 到达后移除', async () => {
    seed([]);
    let resolvePrompt!: (value: { delivered: boolean }) => void;
    (window.cyberslots as unknown as Record<string, unknown>).sessionPrompt = vi.fn(
      () => new Promise<{ delivered: boolean }>((resolve) => {
        resolvePrompt = resolve;
      }),
    );

    const dispatch = useChatStore.getState().sendPromptTo(SID, '冷启动提问');
    expect(view()).toEqual([]);
    expect(useChatStore.getState().pendingMessages[SID]?.map((m) => (m.kind === 'user' ? m.text : ''))).toEqual(['冷启动提问']);
    resolvePrompt({ delivered: true });
    await dispatch;

    applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: SID,
      event: { type: 'user.echo', turnId: -1, text: '冷启动提问', messageId: useChatStore.getState().pendingMessages[SID]![0]!.id },
      ts: Date.now(),
    });
    expect(useChatStore.getState().pendingMessages[SID]).toEqual([]);
  });

  it('ops 缺锚不尾插，防抖强水合对齐主进程', async () => {
    const a = textMsg('a', 1);
    const b = textMsg('b', 1);
    persisted = [a, b];
    seed([a]);

    applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: SID,
      event: { type: 'tool.upsert', turnId: 1, toolCallId: 'tool-b', status: 'completed' },
      ops: [{ op: 'put', id: 'b', afterId: 'missing-anchor', msg: b }],
      ts: Date.now(),
    });
    expect(view().map((m) => m.id)).toEqual(['a']);
    await vi.waitFor(() => expect(view().map((m) => m.id)).toEqual(['a', 'b']));
  });
});

describe('SessionManager 真实广播与 pending 收敛', () => {
  async function withManager(run: (sm: SessionManager) => Promise<void>): Promise<void> {
    mainState.dir = mkdtempSync(join(tmpdir(), 'sm-ui-echo-'));
    const sm = new SessionManager(
      { get: () => ({ cnyRate: 7.2, errorRetry: { enabled: false }, notifications: {}, workspaces: [] }) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { entries: () => [], record: () => undefined } as never,
    );
    try {
      await run(sm);
    } finally {
      await sm.disposeAll().catch(() => undefined);
      rmSync(mainState.dir, { recursive: true, force: true });
    }
  }

  function wirePrompt(sm: SessionManager): void {
    const fire = (event: EngineEventEnvelope['event']): void => {
      (sm as unknown as { onEngineEvent: (sessionId: string, event: EngineEventEnvelope['event']) => void }).onEngineEvent(SID, event);
    };
    (sm as unknown as { sessions: Map<string, { meta: SessionMeta; adapter?: unknown }> }).sessions.set(SID, {
      meta: meta(),
      adapter: {
        prompt: async () => {
          fire({ type: 'turn.started', turnId: 1 });
          fire({ type: 'text.delta', turnId: 1, text: '回答' });
          fire({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
        },
        cancel: async () => undefined,
        dispose: async () => undefined,
      },
    });
    (sm as unknown as {
      attach: (target: { isDestroyed: () => boolean; send: (channel: string, batch: EngineEventEnvelope[]) => void }) => void;
    }).attach({
      isDestroyed: () => false,
      send: (_channel, batch) => {
        for (const envelope of batch) applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, envelope);
      },
    });
  }

  it('冷启动：echo 先产生末尾 put，pending 移除后消息仍在，turn.started 不头插', async () => {
    seed([]);
    useChatStore.setState({ pendingMessages: { [SID]: [userMsg('u-cold', -1, '冷启动提问')] } } as never);
    await withManager(async (sm) => {
      wirePrompt(sm);
      await sm.prompt(SID, '冷启动提问', undefined, undefined, 'u-cold', 'user', undefined, 'dispatch');
      await vi.waitFor(() => expect(view()).toHaveLength(3));
    });

    expect(view().map((message) => [message.kind, message.id])).toEqual([
      ['user', 'u-cold'],
      ['text', view()[1]!.id],
      ['turn_end', view()[2]!.id],
    ]);
    expect(view()[0]).toMatchObject({ turnId: 1 });
    expect(useChatStore.getState().pendingMessages[SID]).toEqual([]);
  });

  it('普通/远程同源及分支 seed：新消息留在历史之后而非索引 0', async () => {
    seed([userMsg('u-old', 1), textMsg('a-old', 1)]);
    useChatStore.setState({ pendingMessages: { [SID]: [userMsg('u-new', -1, '继续')] } } as never);
    await withManager(async (sm) => {
      const store = (sm as unknown as { messageStore: { append: (id: string, message: UnifiedMessage) => void } }).messageStore;
      store.append(SID, userMsg('u-old', 1));
      store.append(SID, textMsg('a-old', 1));
      (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = vi.fn(async () => sm.getMessages(SID));
      wirePrompt(sm);
      await sm.prompt(SID, '继续', undefined, undefined, 'u-new', 'user', undefined, 'dispatch');
      await vi.waitFor(() => expect(view()).toHaveLength(5));
    });

    expect(view().slice(0, 2).map((message) => message.id)).toEqual(['u-old', 'a-old']);
    expect(view()[2]).toMatchObject({ id: 'u-new', turnId: 1 });
    expect(view().slice(2).map((message) => message.kind)).toEqual(['user', 'text', 'turn_end']);
    expect(view().slice(2)[0]).toMatchObject({ id: 'u-new' });
    expect(useChatStore.getState().pendingMessages[SID]).toEqual([]);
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
