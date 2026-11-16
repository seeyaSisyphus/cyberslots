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
    // hydrateSession 先补拉影子 git 判拒（工作区级只读状态），缺了会中断整条水合。
    sessionShadowRefusal: async () => null,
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

function feed(event: EngineEvent, extra?: Pick<EngineEventEnvelope, 'ops' | 'digest' | 'resync'>): void {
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
    // 水合合并口径（mergeHydratedMessages）：库是权威 —— 顺序取库顺序，视图里已
    // 落库的同 id 条目一律让位给库的副本；只有尚未落库的本地乐观消息（turnId -1）
    // 追加在尾部（见 chatStore.truncationNotice.test.ts 的幽灵/乐观两用例）。
    expect(useChatStore.getState().ui[SID]?.messages?.map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('未水合会话收到 digest 不触发重水合（保持轻量）', () => {
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [SID]: { ...s.ui[SID]!, hydrated: false } },
    }) as never);
    feed({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { digest: '9:zz:100' });
    expect(messagesGet).not.toHaveBeenCalled();
  });

  it('resync: true → 已水合会话立即强制重水合自愈，未水合保持轻量', async () => {
    persisted = [textMsg('m1', '权威恢复')];
    feed({ type: 'text.delta', turnId: 1, text: 'dropped' }, { resync: true });
    expect(messagesGet).toHaveBeenCalledWith(SID);
    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[SID]?.messages.map((m) => m.id)).toEqual(['m1']);
    });

    messagesGet.mockClear();
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [SID]: { ...s.ui[SID]!, hydrated: false } },
    }) as never);
    feed({ type: 'text.delta', turnId: 1, text: 'dropped' }, { resync: true });
    expect(messagesGet).not.toHaveBeenCalled();
  });

  it('resync: true 阻断半残 turn.ended/status 副作用，仅重水合不篡改状态', async () => {
    persisted = [textMsg('m1', '权威恢复')];
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((m) => (m.id === SID ? { ...m, status: 'running' as const } : m)),
    }));
    feed({ type: 'turn.ended', turnId: 1, stopReason: 'error' }, { resync: true });
    expect(messagesGet).toHaveBeenCalledWith(SID);
    expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.status).toBe('running');
  });
});
