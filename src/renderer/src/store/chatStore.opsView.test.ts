// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// ops 驱动视图契约（渲染层不再折叠/落盘）：
//  - 不带 ops 的信封对消息视图零影响（渲染层无折叠兜底，防新旧双写）；
//  - 信封 ops 经 applyOpsTolerant 应用进视图（put 插入 / appendText 增量）；
//  - turn.ended 携带的 digest 与视图一致 → 不重水合；不一致 → 强制重水合自愈。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { messagesDigest, type MessageOp } from '@shared/messageOps';
import type { EngineEvent, EngineEventEnvelope, SessionMeta, UnifiedMessage } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

const SID = 's-opsview';

const meta = (): SessionMeta =>
  ({
    id: SID,
    engine: 'codex',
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

let messagesGet: ReturnType<typeof vi.fn>;
let persisted: UnifiedMessage[];

beforeEach(() => {
  persisted = [];
  messagesGet = vi.fn(async () => persisted);
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: messagesGet,
    sessionMarkRead: async () => undefined,
    outboxSave: async () => undefined,
  };
  useChatStore.setState({
    sessions: [meta()],
    settings: { language: 'zh' },
    activeSessionId: SID,
    ui: {
      [SID]: {
        messages: [],
        models: { current: '', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
        hydrated: true,
      },
    },
    queues: {},
    turnRetry: {},
  } as never);
});

function feed(event: EngineEvent, extra?: Pick<EngineEventEnvelope, 'ops' | 'digest'>): void {
  applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
    sessionId: SID,
    event,
    ts: Date.now(),
    ...extra,
  });
}

const textMsg = (id: string, text: string, turnId = 1): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text,
  streaming: false,
  createdAt: 1,
});

describe('ops 驱动消息视图', () => {
  it('不带 ops 的信封对消息视图零影响（渲染层不再折叠）', () => {
    feed({ type: 'text.delta', turnId: 1, text: '你好' });
    expect(useChatStore.getState().ui[SID]?.messages).toHaveLength(0);
  });

  it('put / appendText ops 应用进视图', () => {
    feed({ type: 'text.delta', turnId: 1, text: '你' }, { ops: [{ op: 'put', id: 'm1', afterId: null, msg: textMsg('m1', '你') }] });
    feed({ type: 'text.delta', turnId: 1, text: '好' }, { ops: [{ op: 'appendText', id: 'm1', text: '好' }] });
    const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: 'text', id: 'm1', text: '你好' });
  });

  it('乐观气泡与主进程 ops 同 id 收敛（put 原位替换而非双份）', () => {
    // 渲染层乐观插入的用户气泡（主进程还不知道）。
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [SID]: { ...s.ui[SID]!, messages: [textMsg('u1', '问题', -1)] } },
    }) as never);
    // 主进程落库后按 userMessageId 回声 put（同 id）。
    feed({ type: 'turn.started', turnId: 1 }, { ops: [{ op: 'put', id: 'u1', afterId: null, msg: { ...textMsg('u1', '问题', 1) } }] });
    const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ id: 'u1', turnId: 1 });
  });

  it('turn.ended digest 一致 → 不重水合', () => {
    const view = [textMsg('m1', '你好')];
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [SID]: { ...s.ui[SID]!, messages: view } },
    }) as never);
    feed({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { digest: messagesDigest(view) });
    expect(messagesGet).not.toHaveBeenCalled();
  });

  it('turn.ended digest 不一致 → 强制重水合自愈（视图对齐主进程库）', async () => {
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [SID]: { ...s.ui[SID]!, messages: [textMsg('m1', '旧视图')] } },
    }) as never);
    persisted = [textMsg('m1', '旧视图'), textMsg('m2', '主进程多出来的一条')];
    feed({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { digest: messagesDigest(persisted) });
    expect(messagesGet).toHaveBeenCalledWith(SID);
    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[SID]?.messages).toHaveLength(2);
    });
    // 水合合并口径：持久化里缺失的条目补在前，live 尾部保持原位（按 id 去重）。
    expect(useChatStore.getState().ui[SID]?.messages?.map((m) => m.id)).toEqual(['m2', 'm1']);
  });

  it('未水合会话收到 digest 不触发重水合（保持轻量）', () => {
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [SID]: { ...s.ui[SID]!, hydrated: false } },
    }) as never);
    feed({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { digest: '9:zz:100' });
    expect(messagesGet).not.toHaveBeenCalled();
  });
});
