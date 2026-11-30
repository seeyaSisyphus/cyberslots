// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

/**
 * 瞬态操作反馈去持久化回归测试（契约 306 泛化）。
 *
 * 用户报障（2026-10-01）：点击不存在的工作区文件链接后，聊天记录尾部连续追加
 * 三条「在工作区内找不到文件: ...」；用户口径「这个提示也不用持久化吧？弹个
 * message 就好了」。同一形态的病灶在 chatStore / ChatView 共 19 处：操作失败
 * 与导出回执这类**一次性 UI 反馈**被 `announceSystem` 写进了会话消息流
 *（`messages.jsonl`，kind:'system'），既污染对话又跨重启重刷。
 *
 * 本文件钉住「出口归属」这一件事：
 *   1. 失败路径必须弹 Toast（`useToastStore.active`），**绝不** `sessionAppendNote`；
 *   2. 成功路径（导出回执）同理，且 kind 反映成败；
 *   3. 会话事实类公告（赛马交付 / 自动切号 / 上下文降级披露）**继续**落库
 *      —— 它们是发生过的事实，翻旧对话时仍然有意义。
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { announceSystem, useChatStore } from './chatStore';
import { useToastStore } from './toastStore';

const SID = 's-transient';

type Bridge = {
  sessionAppendNote: Mock;
  sessionCancel: Mock;
  sessionUndo: Mock;
  sessionGoalControl: Mock;
  sessionSetModel: Mock;
  sessionSetMode: Mock;
  sessionSetPlanMode: Mock;
  sessionCompact: Mock;
  sessionMessagesGet: Mock;
};
let bridge: Bridge;

/** 断言：Toast 上屏 + 未落库。 */
function expectToastOnly(fragment: string): void {
  const active = useToastStore.getState().active;
  expect(active, '应弹 Toast').not.toBeNull();
  expect(active?.message).toContain(fragment);
  expect(bridge.sessionAppendNote, '瞬态反馈绝不可落消息流').not.toHaveBeenCalled();
}

beforeEach(() => {
  useToastStore.setState({ active: null });
  bridge = {
    sessionAppendNote: vi.fn(async () => undefined),
    sessionCancel: vi.fn(async () => ({ goalPauseFailed: false })),
    sessionUndo: vi.fn(async () => ({ text: '', attachments: [], selections: [] })),
    sessionGoalControl: vi.fn(async () => undefined),
    sessionSetModel: vi.fn(async () => undefined),
    sessionSetMode: vi.fn(async () => 'default'),
    sessionSetPlanMode: vi.fn(async () => true),
    sessionCompact: vi.fn(async () => undefined),
    sessionMessagesGet: vi.fn(async () => []),
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(bridge, {
    get: (target, key) =>
      key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined),
  });
  useChatStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'claude',
        title: 't',
        cwd: '',
        chatMode: 'chat',
        modelId: 'default',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 0,
        updatedAt: 0,
        capabilities: { compact: true },
      } as never,
    ],
    activeSessionId: SID,
    settings: { language: 'zh' } as never,
    cancelling: {},
    undoing: {},
    ui: {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useToastStore.setState({ active: null });
});

describe('瞬态操作反馈 → Toast（不落消息流）', () => {
  it('compactSession：引擎不支持压缩 → Toast 提示，不落库', async () => {
    useChatStore.setState({
      sessions: [{ ...(useChatStore.getState().sessions[0] as object), capabilities: { compact: false } } as never],
    });

    await useChatStore.getState().compactSession();

    expectToastOnly('不支持上下文压缩');
    expect(bridge.sessionCompact).not.toHaveBeenCalled();
  });

  it('compactSession：IPC 失败 → 剥掉 invoke 包装前缀后 Toast', async () => {
    bridge.sessionCompact = vi.fn(async () => {
      throw new Error("Error invoking remote method 'session:compact': Error: 引擎未就绪");
    });

    await useChatStore.getState().compactSession();

    expectToastOnly('引擎未就绪');
    expect(useToastStore.getState().active?.message).not.toContain('Error invoking remote method');
  });

  it('cancelSession：中止失败 → Toast，且复位 cancelling 允许重试', async () => {
    bridge.sessionCancel = vi.fn(async () => {
      throw new Error('engine refused');
    });

    await useChatStore.getState().cancelSession(SID);

    expectToastOnly('中止失败');
    expect(useToastStore.getState().active?.message).toContain('engine refused');
    expect(useChatStore.getState().cancelling[SID]).toBe(false);
  });

  it('cancelSession：停止已发但 goal 暂停失败 → Toast 告知可能自动续跑', async () => {
    bridge.sessionCancel = vi.fn(async () => ({ goalPauseFailed: true }));

    await useChatStore.getState().cancelSession(SID);

    expectToastOnly('goal 暂停失败');
  });

  it('undoToMessage：失败 → Toast 后仍 rethrow（确认弹窗就地展示 + 瞬态兜底）', async () => {
    bridge.sessionUndo = vi.fn(async () => {
      throw new Error('disk exploded');
    });

    await expect(useChatStore.getState().undoToMessage(SID, 'm1')).rejects.toThrow('disk exploded');

    expectToastOnly('回退失败');
    expect(useChatStore.getState().undoing[SID]).toBe(false);
  });

  it('setModel：失败 → Toast（「切模型没反应」可排查），不落库', async () => {
    bridge.sessionSetModel = vi.fn(async () => {
      throw new Error('model not available');
    });

    await useChatStore.getState().setModel('gpt-5', SID);

    expectToastOnly('切换模型失败');
    expect(useToastStore.getState().active?.message).toContain('gpt-5');
  });

  it('setModel：连续 O → A → B，A 被让位/先返回而 B 失败 → 回滚到最后权威模型 O，不残留乐观值 A', async () => {
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((m) => (m.id === SID ? { ...m, modelId: 'model-O' } : m)),
      ui: {
        ...s.ui,
        [SID]: { ...s.ui[SID]!, models: { current: 'model-O', available: ['model-O', 'model-A', 'model-B'] } },
      },
    }));

    let resolveA!: () => void;
    let rejectB!: (err: Error) => void;
    bridge.sessionSetModel = vi.fn((_sid: string, modelId: string) => {
      if (modelId === 'model-A') {
        return new Promise<void>((res) => {
          resolveA = res;
        });
      }
      return new Promise<void>((_res, rej) => {
        rejectB = rej;
      });
    });

    const pA = useChatStore.getState().setModel('model-A', SID);
    const pB = useChatStore.getState().setModel('model-B', SID);
    expect(useChatStore.getState().ui[SID]?.models.current).toBe('model-B');

    resolveA();
    await pA;
    rejectB(new Error('model-B rejected'));
    await pB;

    expect(useChatStore.getState().ui[SID]?.models.current).toBe('model-O');
    expect(useChatStore.getState().sessions.find((m) => m.id === SID)?.modelId).toBe('model-O');
    expect(useToastStore.getState().active?.message).toContain('model-B');
  });

  it('setMode / setPlanMode：失败 → Toast，不落库', async () => {
    bridge.sessionSetMode = vi.fn(async () => {
      throw new Error('mode rejected');
    });
    bridge.sessionSetPlanMode = vi.fn(async () => {
      throw new Error('plan rejected');
    });

    await useChatStore.getState().setMode('auto');
    expectToastOnly('切换权限模式失败');
    useToastStore.setState({ active: null });

    await useChatStore.getState().setPlanMode(true);
    expectToastOnly('切换计划模式失败');
  });

  it('controlGoal：失败 → Toast，不落库', async () => {
    bridge.sessionGoalControl = vi.fn(async () => {
      throw new Error('goal busy');
    });

    await useChatStore.getState().controlGoal('pause');

    expectToastOnly('Goal 操作失败');
  });

  it('成功路径不弹 Toast（正常操作保持静默）', async () => {
    await useChatStore.getState().compactSession();
    await useChatStore.getState().cancelSession(SID);

    expect(useToastStore.getState().active).toBeNull();
    expect(bridge.sessionAppendNote).not.toHaveBeenCalled();
  });
});

describe('保留面：会话事实类公告仍走 announceSystem 落库', () => {
  it('announceSystem 仍然落库（自动切号 / 赛马交付 / 上下文降级披露的正当出口）', async () => {
    announceSystem(SID, '🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…');
    await Promise.resolve();

    expect(bridge.sessionAppendNote).toHaveBeenCalledWith(
      SID,
      '🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…',
    );
    expect(useToastStore.getState().active).toBeNull();
  });
});
