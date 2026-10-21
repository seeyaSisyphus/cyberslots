// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 跨端回退（手机端 session.undo / 桌面主进程 undoToMessage）的**视图收敛**契约。
//
// 事故实证（2026-09-23 本机会话 0dee78c6）：手机端回退截断后，桌面渲染层点击
// 同一提问回退报「未找到该提问」——主进程库里该提问早已不存在，而桌面视图里
// 还留着它。两条缺陷叠加：
//
//  1. 截断通知被 `hydrated` 门禁吞掉：未水合的视图并非没有消息（引擎事件经
//     mutateUi 照常进 ui.messages），门禁一挡，截断就永远落不到这份视图上；
//  2. 水合是「磁盘历史 + 内存 live 段」的简单拼接，live 段里的陈旧消息
//     （库中已删）会被原样保留在尾部 —— 越陈旧的视图越会把幽灵拼回尾部。
//
// 本文件钉死：截断通知无条件生效；水合消灭「库里已不存在」的陈旧消息；
// 未确认的乐观气泡（发送在途）不被误杀。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';

import { useChatStore, applySessionMessagesTruncated } from './chatStore';

const SID = 's-trunc';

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

/** 视图里有消息、但 hydrated 仍为 false —— 引擎事件早于首次水合到达的真实形态。 */
function seedUnhydrated(messages: UnifiedMessage[]): void {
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
        hydrated: false,
      },
    },
    queues: {},
    turnRetry: {},
    undoing: {},
  } as never);
}

const view = (): UnifiedMessage[] => useChatStore.getState().ui[SID]?.messages ?? [];

/** 直喂导出的事件应用口（与 applyEnvelope 测试同口径；listener 注册在 init 内）。 */
const truncate = (sessionId: string, messageId: string): void =>
  applySessionMessagesTruncated((fn) => useChatStore.setState(fn), useChatStore.getState, { sessionId, messageId });

describe('跨端回退截断通知（session:messages-truncated）', () => {
  it('未水合视图同样应用截断：锚点及之后的消息立即移除', () => {
    // 事故形态：手机端回退 u2 → 主进程截断并广播；桌面视图尚未水合
    // （hydrated=false）但已通过引擎事件持有 u1/a1/u2/a2 —— 旧实现直接 return，
    // 截断永久落不到这份视图上。
    seedUnhydrated([userMsg('u1', 1), textMsg('a1', 1), userMsg('u2', 2), textMsg('a2', 2)]);

    truncate(SID, 'u2');

    expect(view().map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('锚点不在视图里（已是最新）时幂等跳过，不误删任何消息', () => {
    seedUnhydrated([userMsg('u1', 1), textMsg('a1', 1)]);

    truncate(SID, 'u2');

    expect(view().map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('会话未在当前视图（ui 无条目）时不凭空创建条目', () => {
    useChatStore.setState({ ui: {} } as never);

    truncate('s-other', 'u2');

    expect(useChatStore.getState().ui['s-other']).toBeUndefined();
  });
});

describe('水合收敛：视图陈旧段不得覆盖/复活库中已删消息', () => {
  it('库已回退（u2 被截断）而视图仍持旧尾部 → 水合后幽灵消失', async () => {
    // 关键回归断言（事故直接成因）：旧实现 `[...persisted, ...live]` 把视图里的
    // u2/a2 拼回尾部，用户在幽灵气泡上点回退 → 主进程报「未找到该提问」。
    persisted = [userMsg('u1', 1), textMsg('a1', 1)];
    seedUnhydrated([userMsg('u1', 1), textMsg('a1', 1), userMsg('u2', 2), textMsg('a2', 2)]);

    useChatStore.getState().hydrateSession(SID, { force: true });
    await vi.waitFor(() => expect(useChatStore.getState().ui[SID]?.hydrated).toBe(true));

    expect(view().map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('未确认的乐观气泡（发送在途、库中尚无）不被误杀', async () => {
    // 乐观气泡只在 uuid 维度存在于视图：库里还没有它，但它代表一条真实在途消息。
    persisted = [userMsg('u1', 1)];
    const optimistic = userMsg('opt-1', -1, '刚发出的消息');
    seedUnhydrated([userMsg('u1', 1), optimistic]);

    useChatStore.getState().hydrateSession(SID, { force: true });
    await vi.waitFor(() => expect(useChatStore.getState().ui[SID]?.hydrated).toBe(true));

    // 库中已有的保留、库中尚无的尾部乐观段保留；两者顺序与视图一致。
    expect(view().map((m) => m.id)).toEqual(['u1', 'opt-1']);
  });

  it('晚期到达的引擎消息（库中已存在但视图是更旧副本）以库为准', async () => {
    // 库中同 id 消息已更新（streaming 收尾）：视图持旧副本时水合应采纳库版本。
    const finished = { ...textMsg('a1', 1), text: '最终正文', streaming: false } as UnifiedMessage;
    persisted = [userMsg('u1', 1), finished];
    seedUnhydrated([userMsg('u1', 1), { ...textMsg('a1', 1), text: '半截正文' } as UnifiedMessage]);

    useChatStore.getState().hydrateSession(SID, { force: true });
    await vi.waitFor(() => expect(useChatStore.getState().ui[SID]?.hydrated).toBe(true));

    expect(view()).toEqual([userMsg('u1', 1), finished]);
  });

  it('读取期间刚落库的新消息不丢：补一次读取收口（在途折叠竞态）', async () => {
    // 打开流式中的会话：视图已被 ops 更新（a2 已上屏），而本次读取返回的旧快照
    // 还没有它。丢弃即丢消息 —— 补一次读取应把它找回来。
    const a2 = textMsg('a2', 2);
    persisted = [userMsg('u1', 1), textMsg('a1', 1)];
    seedUnhydrated([userMsg('u1', 1), textMsg('a1', 1), a2]);
    // 第二次读取才包含刚落库的 a2（模拟读取窗口内的折叠落库）。
    let call = 0;
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = vi.fn(async () => {
      call += 1;
      return call === 1 ? persisted : [...persisted, a2];
    });

    useChatStore.getState().hydrateSession(SID, { force: true });
    // 先等首次水合落地（否则断言在「读取尚未返回」的旧视图上即刻通过，恒真）。
    await vi.waitFor(() => expect(useChatStore.getState().ui[SID]?.hydrated).toBe(true));

    await vi.waitFor(() => expect(view().map((m) => m.id)).toEqual(['u1', 'a1', 'a2']));
  });

  it('主进程报「未找到该提问」→ 强制重水合对齐，幽灵气泡即刻消失', async () => {
    // 自愈出口：截断通知被漏收/迟到时，视图持幽灵历史，用户点幽灵回退必然失败
    // （主进程库里根本没有该提问）。失败即分叉证据 → 就地强制重水合，不留
    // 「反复点反复失败」的死循环。
    const undoError = new Error('Error invoking remote method \'session:undo\': Error: 未找到该提问');
    (window.cyberslots as unknown as Record<string, unknown>).sessionUndo = vi.fn(async () => {
      throw undoError;
    });
    persisted = [userMsg('u1', 1), textMsg('a1', 1)];
    seedUnhydrated([userMsg('u1', 1), textMsg('a1', 1), userMsg('ghost', 2), textMsg('ga', 2)]);
    useChatStore.setState({ ui: { [SID]: { ...useChatStore.getState().ui[SID]!, hydrated: true } } } as never);

    await expect(useChatStore.getState().undoToMessage(SID, 'ghost')).rejects.toThrow(/未找到该提问/);

    await vi.waitFor(() => expect(view().map((m) => m.id)).toEqual(['u1', 'a1']));
  });
});
