// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SwarmBoardView, SwarmSnapshot, WorkflowAgentTranscript } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { useExecTranscriptStore } from '../store/execTranscriptStore';
import { useToastStore } from '../store/toastStore';
import ExecTranscriptModalHost from './ExecTranscriptModalHost';
import SwarmRail, { SwarmBoardModalHost } from './SwarmRail';

let SID = '';
let sidSeq = 0;
const roots: Root[] = [];

function makeSnapshot(over: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return {
    status: 'ok',
    title: '移动端魔法贴效果统一',
    swarmId: 'sw-1',
    headSeq: 4,
    postCount: 4,
    swarmDone: false,
    members: [
      {
        name: 'coordinator',
        conversationId: 'conv-coord',
        role: 'coordinator',
        state: 'waiting',
        auxiliary: false,
        completed: false,
        killed: false,
      },
      {
        name: 'worker-ui',
        conversationId: 'conv-ui',
        role: 'Frontend Author',
        model: 'gemini-3.1-pro',
        state: 'working',
        auxiliary: false,
        completed: false,
        killed: false,
      },
      {
        name: 'worker-rpc',
        conversationId: 'conv-rpc',
        role: 'worker',
        state: 'waiting',
        auxiliary: false,
        completed: true,
        killed: false,
      },
      {
        name: 'monitor',
        conversationId: 'conv-mon',
        role: 'Stall Monitor',
        state: 'waiting',
        auxiliary: true,
        completed: false,
        killed: false,
      },
    ],
    recentPosts: [
      { seq: 3, agent: 'worker-rpc', text: '@coordinator [done] RPC handlers verified.', time: '2026-11-18T09:40:00Z' },
      { seq: 4, agent: 'worker-ui', text: 'Updating SelectionViewSheet styles.', time: '2026-11-18T09:42:00Z' },
    ],
    plan: {
      goalTitle: '统一魔法贴胶囊',
      goalLine: '双端视觉与交互对齐',
      threads: [{ id: 't-platform-engines', title: '胶囊渲染与灯箱', tasks: ['T1.1', 'T1.2'] }],
    },
    readAt: 1_763_458_920_000,
    ...over,
  };
}

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<SwarmRail sessionId={SID} />);
  });
  return { container, root };
}

describe('SwarmRail (Desktop)', () => {
  const origCyberslots: unknown = Reflect.get(window, 'cyberslots');
  const sessionSwarmSnapshot = vi.fn<(_id: string) => Promise<SwarmSnapshot | null>>();
  const sessionSwarmBoard = vi.fn<(_id: string) => Promise<SwarmBoardView>>();
  const sessionWorkflowTranscript = vi.fn<
    (_sid: string, _msgId: string, _agentId: string) => Promise<WorkflowAgentTranscript>
  >();

  beforeEach(() => {
    SID = `s-swarm-rail-${++sidSeq}`;
    localStorage.clear();
    useToastStore.getState().dismiss();
    sessionSwarmSnapshot.mockReset();
    sessionSwarmSnapshot.mockImplementation(async () => useChatStore.getState().ui[SID]?.swarmSnapshot ?? null);
    sessionSwarmBoard.mockReset();
    sessionSwarmBoard.mockResolvedValue({
      ok: true,
      title: '移动端魔法贴效果统一',
      headSeq: 4,
      omitted: 2,
      posts: [
        { seq: 3, agent: 'worker-rpc', text: '**[done]** RPC handlers verified.', time: '2026-11-18T09:40:00Z' },
        { seq: 4, agent: 'worker-ui', text: 'Updating `SelectionViewSheet` styles.', time: '2026-11-18T09:42:00Z' },
      ],
    });
    sessionWorkflowTranscript.mockReset();
    sessionWorkflowTranscript.mockResolvedValue({
      taskPrompt: 'Implement SelectionViewSheet styles',
      entries: [{ seq: 1, kind: 'text', ts: 1_763_458_900_000, text: 'Auditing SelectionViewSheet layout.' }],
    });
    const baseApi = typeof origCyberslots === 'object' && origCyberslots !== null ? origCyberslots : {};
    Reflect.set(window, 'cyberslots', {
      ...baseApi,
      sessionSwarmSnapshot,
      sessionSwarmBoard,
      sessionWorkflowTranscript,
    });
    useExecTranscriptStore.setState({ target: null });
    useChatStore.setState({
      settings: { language: 'zh' } as never,
      sessions: [{ id: SID, status: 'idle' } as never],
      ui: { [SID]: { swarmSnapshot: makeSnapshot() } } as never,
      dismissedSwarm: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      for (const root of roots.splice(0)) root.unmount();
    });
    document.body.innerHTML = '';
    localStorage.clear();
    useToastStore.getState().dismiss();
    if (origCyberslots === undefined) {
      Reflect.deleteProperty(window, 'cyberslots');
    } else {
      Reflect.set(window, 'cyberslots', origCyberslots);
    }
  });

  it('渲染行条态势汇总、展开计划/成员/最近消息，并支持点击 ⤢ 打开成员执行过程', async () => {
    const { container } = mount();
    const titleEl = container.querySelector('[data-rail-title]');
    expect(titleEl?.textContent).toBe('Swarm');
    expect(container.querySelector('[data-rail-header]')?.textContent).not.toContain('协作');
    expect(container.textContent).toContain('移动端魔法贴效果统一');
    // 标题徽标只留内容：不得再套四周边框 / 圆角 / 底色（用户 2026-12-08 裁决）
    const titleBadge = [...container.querySelectorAll('span')]
      .filter((el) => el.textContent === '移动端魔法贴效果统一')
      .pop();
    expect(titleBadge).toBeTruthy();
    expect(titleBadge?.className).not.toContain('border');
    expect(titleBadge?.className).not.toContain('rounded');
    expect(titleBadge?.className).not.toContain('bg-');
    const summaryEl = container.querySelector('[data-swarm-rail-summary="1"]');
    expect(summaryEl?.textContent).toContain('1 在跑');
    expect(summaryEl?.textContent).toContain('1/2 完成');
    expect(summaryEl?.textContent).not.toContain('条消息');

    const headerBtn = container.querySelector('[data-rail-title]')?.closest('button') as HTMLButtonElement | null;
    expect(headerBtn).not.toBeNull();
    await act(async () => {
      headerBtn!.click();
    });

    expect(container.textContent).toContain('协作计划');
    expect(container.textContent).toContain('统一魔法贴胶囊');
    expect(container.textContent).toContain('双端视觉与交互对齐');
    const goalBox = container.querySelector('[data-swarm-plan-goal="1"]');
    expect(goalBox).not.toBeNull();
    expect(goalBox?.textContent).not.toContain('·');
    expect([...(goalBox?.children ?? [])].map((el) => [el.tagName, el.textContent])).toEqual([
      ['DIV', '统一魔法贴胶囊'],
      ['DIV', '双端视觉与交互对齐'],
    ]);
    expect(container.textContent).toContain('胶囊渲染与灯箱');
    const threadRow = container.querySelector('[data-swarm-plan-thread="t-platform-engines"]');
    expect(threadRow).not.toBeNull();
    expect(threadRow?.textContent).not.toContain('t-platform-engines');
    expect(threadRow?.textContent).toContain('2');
    expect(container.textContent).toContain('成员');
    expect(container.textContent).toContain('worker-ui');
    expect(container.textContent).toContain('守护');
    expect(container.textContent).toContain('最近消息');
    // 中文界面剔除引擎默认的裸 'worker' 英文角色字面量
    const rpcInspectBtn = container.querySelector('[data-swarm-inspect="worker-rpc"]');
    expect(rpcInspectBtn?.parentElement?.textContent).not.toContain('worker ·');
    expect(rpcInspectBtn?.parentElement?.textContent?.replace('worker-rpc', '')).not.toContain('worker');

    // coordinator 无 ⤢，非 coordinator 成员（含 monitor）有 ⤢
    expect(container.querySelector('[data-swarm-inspect="coordinator"]')).toBeNull();
    const inspectUi = container.querySelector('[data-swarm-inspect="worker-ui"]') as HTMLButtonElement | null;
    expect(inspectUi).not.toBeNull();
    expect(container.querySelector('[data-swarm-inspect="monitor"]')).not.toBeNull();

    act(() => {
      inspectUi!.click();
    });
    expect(useExecTranscriptStore.getState().target).toEqual({
      sessionId: SID,
      msgId: 'swarm-board',
      kind: 'swarm',
      agentId: 'conv-ui',
      label: 'worker-ui — Frontend Author',
    });
  });

  it('支持 Snooze 隐藏并在消息板或成员状态推进时自动重现', () => {
    const { container } = mount();
    const hideBtn = container.querySelector('button[aria-label*="隐藏 Swarm 行条"]') as HTMLButtonElement | null;
    expect(hideBtn).not.toBeNull();

    act(() => {
      hideBtn!.click();
    });
    expect(container.textContent).toBe('');

    // 仅 readAt 变化不得把已隐藏的行条顶回
    act(() => {
      useChatStore.setState({
        ui: { [SID]: { swarmSnapshot: makeSnapshot({ readAt: Date.now() + 99_999 }) } } as never,
      });
    });
    expect(container.textContent).toBe('');

    // 新消息上板（headSeq 4 → 5）立即自动恢复显示，且标题栏继续隐藏消息计数
    act(() => {
      useChatStore.setState({
        ui: { [SID]: { swarmSnapshot: makeSnapshot({ headSeq: 5, postCount: 5 }) } } as never,
      });
    });
    expect(container.querySelector('[data-rail-title]')?.textContent).toBe('Swarm');
    expect(container.querySelector('[data-swarm-rail-summary="1"]')?.textContent).toContain('1 在跑');
    expect(container.querySelector('[data-swarm-rail-summary="1"]')?.textContent).not.toContain('条消息');
  });

  it('0 个业务成员但已有消息板消息时，标题栏回落展示「待命」', () => {
    useChatStore.setState({
      ui: {
        [SID]: {
          swarmSnapshot: makeSnapshot({ members: [], headSeq: 3, postCount: 3 }),
        },
      } as never,
    });
    const { container } = mount();
    expect(container.querySelector('[data-rail-title]')?.textContent).toBe('Swarm');
    const summaryEl = container.querySelector('[data-swarm-rail-summary="1"]');
    expect(summaryEl?.textContent).toBe('待命');
  });

  it('点击「打开消息板」按需读取完整消息板并渲染 Markdown 与省略提示，且随 headSeq 推进自动刷新、托管弹窗不因行条收起而硬切卸载', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(
        <>
          <SwarmRail sessionId={SID} />
          <SwarmBoardModalHost sessionId={SID} />
        </>,
      );
    });
    const openBtn = container.querySelector('[data-swarm-open-board="1"]') as HTMLButtonElement | null;
    expect(openBtn).not.toBeNull();

    await act(async () => {
      openBtn!.click();
    });

    expect(sessionSwarmBoard).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('较早的 2 条消息已省略');
    expect(document.body.textContent).toContain('RPC handlers verified.');
    expect(document.body.textContent).toContain('SelectionViewSheet');

    // headSeq 推进自动触发消息板重载
    sessionSwarmBoard.mockResolvedValueOnce({
      ok: true,
      title: '移动端魔法贴效果统一',
      headSeq: 5,
      omitted: 2,
      posts: [
        { seq: 5, agent: 'worker-ui', text: 'Latest live post #5 arrived.', time: '2026-11-18T09:44:00Z' },
      ],
    });
    await act(async () => {
      useChatStore.setState({
        ui: { [SID]: { swarmSnapshot: makeSnapshot({ headSeq: 5, postCount: 5 }) } } as never,
      });
    });
    expect(sessionSwarmBoard).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('Latest live post #5 arrived.');

    // 点击隐藏行条时，已打开的 SwarmBoardModalHost 大窗继续保持挂载，不被硬切销毁
    const hideBtn = container.querySelector('button[aria-label*="隐藏 Swarm 行条"]') as HTMLButtonElement | null;
    act(() => {
      hideBtn?.click();
    });
    expect(document.body.textContent).toContain('Latest live post #5 arrived.');
  });

  it('支持 plan.tasks 回退渲染、model 非溢出 Tooltip 展示与手动刷新报错 Toast 提示', async () => {
    vi.useFakeTimers();
    useChatStore.setState({
      ui: {
        [SID]: {
          swarmSnapshot: makeSnapshot({
            plan: {
              goalTitle: 'Plan Tasks Fallback',
              tasks: { 'opencode-agy-dsh-fixer': 'Verify desktop fallback card' },
              threads: [],
            },
          }),
        },
      } as never,
    });
    const { container } = mount();
    const headerBtn = container.querySelector('[data-rail-title]')?.closest('button') as HTMLButtonElement;
    await act(async () => {
      headerBtn.click();
    });
    const taskRow = container.querySelector('[data-swarm-plan-task="opencode-agy-dsh-fixer"]');
    expect(taskRow).not.toBeNull();
    expect(taskRow?.textContent).toContain('opencode-agy-dsh-fixer');
    expect(taskRow?.textContent).toContain('Verify desktop fallback card');
    const taskKeySpan = taskRow?.querySelector('span');
    expect(taskKeySpan?.className).toContain('truncate');
    expect(taskKeySpan?.className).not.toContain('w-8');

    // m.model 设值时即使在无溢出的 jsdom 环境也能悬停显示 model Tooltip
    const memberSpan = [...container.querySelectorAll('span')].find((el) => el.textContent === 'worker-ui');
    expect(memberSpan).toBeTruthy();
    act(() => {
      memberSpan!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 10, clientY: 10 }));
      memberSpan!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 10, clientY: 10 }));
      vi.advanceTimersByTime(600);
    });
    expect(document.body.textContent).toContain('worker-ui (gemini-3.1-pro)');

    // 手动刷新失败弹出 warn Toast
    sessionSwarmSnapshot.mockRejectedValueOnce(new Error('Swarm RPC timeout'));
    const refreshBtn = container.querySelector('button[aria-label*="刷新"]') as HTMLButtonElement;
    await act(async () => {
      refreshBtn.click();
    });
    expect(useToastStore.getState().active?.kind).toBe('warn');
    expect(useToastStore.getState().active?.message).toContain('Swarm RPC timeout');
  });

  it('SwarmBoardModalHost 在行条 snooze 卸载后保持轮询与异常容错，且销毁时无定时器残留', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    const renderHostTree = async (withRail: boolean) => {
      await act(async () => {
        root.render(
          <>
            {withRail && <SwarmRail sessionId={SID} />}
            <SwarmBoardModalHost sessionId={SID} />
          </>,
        );
      });
    };

    await renderHostTree(true);

    const headerBtn = container.querySelector('[data-rail-title]')?.closest('button');
    expect(headerBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      headerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const openBtn = container.querySelector('[data-swarm-open-board="1"]');
    expect(openBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      openBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('Updating SelectionViewSheet styles.');

    // 模拟 snooze 隐藏行条（SwarmRail 卸载，同槽位 SwarmBoardModalHost 常驻不卸载）
    await renderHostTree(false);
    expect(document.body.querySelector('[aria-label="Swarm 消息板"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Updating SelectionViewSheet styles.');

    // 3s 定时轮询继续触发 snapshot 刷新
    const snapCallsBefore = sessionSwarmSnapshot.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(sessionSwarmSnapshot.mock.calls.length).toBeGreaterThan(snapCallsBefore);

    // 畸形消息板回包安全降级展示 unreadable 提示而不崩 UI
    const malformedBoard: SwarmBoardView = JSON.parse('{}');
    sessionSwarmBoard.mockResolvedValueOnce(malformedBoard);
    useChatStore.setState((s) => {
      const prev = s.ui[SID];
      return prev
        ? { ui: { ...s.ui, [SID]: { ...prev, swarmSnapshot: makeSnapshot({ headSeq: 5, postCount: 5 }) } } }
        : s;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(document.body.textContent).toContain('无法读取 Swarm 状态目录');

    // 卸载宿主后定时器清零
    await act(async () => {
      root.unmount();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ExecTranscriptModalHost 加载 kind=swarm 成员转录，并在 Undo 或成员移除时自动收起', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <SwarmRail sessionId={SID} />
          <ExecTranscriptModalHost sessionId={SID} messages={[]} />
        </>,
      );
    });

    const headerBtn = container.querySelector('[data-rail-title]')?.closest('button');
    await act(async () => {
      headerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const inspectBtn = container.querySelector('[data-swarm-inspect="worker-ui"]');
    expect(inspectBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      inspectBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(sessionWorkflowTranscript).toHaveBeenCalledWith(SID, 'swarm-board', 'conv-ui');
    expect(document.body.textContent).toContain('Auditing SelectionViewSheet layout.');
    expect(useExecTranscriptStore.getState().target?.agentId).toBe('conv-ui');

    // Undo / 重置使 snapshot 变为 not-initialized 时自动关闭成员转录弹窗
    await act(async () => {
      useChatStore.setState((s) => {
        const prev = s.ui[SID];
        return prev
          ? {
              ui: {
                ...s.ui,
                [SID]: {
                  ...prev,
                  swarmSnapshot: makeSnapshot({
                    status: 'not-initialized',
                    headSeq: 0,
                    postCount: 0,
                    members: [],
                    recentPosts: [],
                  }),
                },
              },
            }
          : s;
      });
    });
    expect(useExecTranscriptStore.getState().target).toBeNull();

    // 重新打开后若成员从 snapshot.members 移除，同样自动关闭
    await act(async () => {
      useChatStore.setState((s) => {
        const prev = s.ui[SID];
        return prev ? { ui: { ...s.ui, [SID]: { ...prev, swarmSnapshot: makeSnapshot() } } } : s;
      });
      useExecTranscriptStore.getState().open({
        sessionId: SID,
        msgId: 'swarm-board',
        kind: 'swarm',
        agentId: 'conv-ui',
        label: 'worker-ui',
      });
    });
    expect(useExecTranscriptStore.getState().target?.agentId).toBe('conv-ui');

    await act(async () => {
      useChatStore.setState((s) => {
        const prev = s.ui[SID];
        return prev
          ? {
              ui: {
                ...s.ui,
                [SID]: {
                  ...prev,
                  swarmSnapshot: makeSnapshot({
                    members: makeSnapshot().members!.filter((m) => m.conversationId !== 'conv-ui'),
                  }),
                },
              },
            }
          : s;
      });
    });
    expect(useExecTranscriptStore.getState().target).toBeNull();
  });
});
