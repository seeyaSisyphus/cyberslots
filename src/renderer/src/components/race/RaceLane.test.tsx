// @vitest-environment jsdom
/**
 * RaceLane 泳道内容区布局与底部留白测试：
 * - 验证消息内容容器挂载 pb-6（24px 底部呼吸留白，对齐 ChatView 主对话口径，消除紧贴底边）
 * - 验证内容正常渲染
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RaceLane from './RaceLane';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useToastStore } from '../../store/toastStore';
import type { RacePendingSteer } from '@shared/race';
import type { SteerCancelResult } from '@shared/types';

const roots: Root[] = [];

describe('RaceLane · 泳道内容区底部留白', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    Object.assign(window, {
      cyberslots: {
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({
      sessions: [{ id: 'sess-builder', engine: 'dsh', title: '执行者', cwd: 'C:/work', chatMode: 'work', modelId: 'deepseek-v4.1-flash', permissionMode: 'default', planMode: false, status: 'running', createdAt: 1, updatedAt: 1, pinned: false }],
      ui: {
        'sess-builder': {
          hydrated: true,
          messages: [
            { kind: 'user', id: 'm1', turnId: 1, text: '最终方案实施要求', createdAt: 10 },
            { kind: 'text', id: 'm2', turnId: 1, text: '开始执行改动', streaming: false, createdAt: 20 },
          ],
          models: { current: 'deepseek-v4.1-flash', available: ['deepseek-v4.1-flash'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('内部消息容器挂载 pb-6 底部留白，消除底边内容贴死缺陷', async () => {
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="DeepSeek · flash"
          sessionId="sess-builder"
          running={true}
          fill
        />,
      );
    });

    // 验证内部滚动区与消息内容容器
    const scrollContainer = container.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();

    // 内部消息容器必须挂载 pb-6，消除贴死底边框缺陷
    const contentBox = scrollContainer?.querySelector('.flex.min-w-0.flex-col');
    expect(contentBox, '找不到内部消息容器').not.toBeNull();
    expect(contentBox?.className).toContain('pb-6');
    expect(contentBox?.className).toContain('pt-3');
    expect(contentBox?.className).toContain('px-3');
  });

  it('完整对话脉络：继承消息不渲染，顶部显示真实原生交接回执', async () => {
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((m) => ({ ...m, forkSeedCount: 2, raceHandoverReceipt: { channel: 'native' as const, turns: 1, seedCount: 2, chars: 100 } })),
      ui: {
        'sess-builder': {
          ...state.ui['sess-builder']!,
          messages: [
            { kind: 'user', id: 'host-u', turnId: -1, text: 'HOST_QUESTION_MUST_HIDE', createdAt: 1 },
            { kind: 'text', id: 'host-a', turnId: -1, text: 'HOST_ANSWER_MUST_HIDE', streaming: false, createdAt: 2 },
            ...state.ui['sess-builder']!.messages,
          ],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running={false} fill />);
    });
    expect(container.textContent).not.toContain('HOST_QUESTION_MUST_HIDE');
    expect(container.textContent).not.toContain('HOST_ANSWER_MUST_HIDE');
    expect(container.textContent).toContain('开始执行改动');
    expect(container.querySelector('[data-testid="race-context-handover"]')?.textContent).toContain('已注入筛选后的对话上下文 · 1 轮');
    expect(container.querySelector('[data-testid="race-context-handover"]')?.textContent).toContain('原生交接');
  });

  it('文本交接空态也披露工具裁剪', async () => {
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((m) => ({ ...m, forkSeedCount: 2, raceHandoverReceipt: { channel: 'text' as const, turns: 2, seedCount: 2, chars: 100, droppedToolOutputs: 3 } })),
      ui: {
        'sess-builder': {
          ...state.ui['sess-builder']!,
          messages: [
            { kind: 'user', id: 'host-u', turnId: 1, text: 'HOST_MUST_HIDE', createdAt: 1 },
            { kind: 'text', id: 'host-a', turnId: 1, text: 'HOST_MUST_HIDE', streaming: false, createdAt: 2 },
          ],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running={false} fill />);
    });
    const hint = container.querySelector('[data-testid="race-context-handover"]');
    expect(hint?.textContent).toContain('文本重放');
    expect(hint?.textContent).toContain('· 2 轮');
    expect(hint?.textContent).toContain('ⓘ');
  });

  it('原生协议待注入不提前宣称完成', async () => {
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((m) => ({ ...m, forkSeedCount: 2, raceHandoverReceipt: { channel: 'native' as const, turns: 2, seedCount: 2, chars: 0, pending: true } })),
      ui: {
        'sess-builder': {
          ...state.ui['sess-builder']!,
          messages: [
            { kind: 'user', id: 'host-u', turnId: 1, text: 'HOST_MUST_HIDE', createdAt: 1 },
            { kind: 'text', id: 'host-a', turnId: 1, text: 'HOST_MUST_HIDE', streaming: false, createdAt: 2 },
          ],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running={false} fill />);
    });
    const hint = container.querySelector('[data-testid="race-context-handover"]');
    expect(hint?.textContent).toContain('等待首条任务投递');
    expect(hint?.textContent).toContain('· 2 轮');
    expect(hint?.textContent).not.toContain('已注入筛选后的对话上下文');
  });

  it('继承的未答审批不变成选手泳道幽灵待办', async () => {
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((m) => ({ ...m, forkSeedCount: 1 })),
      ui: {
        'sess-builder': {
          ...state.ui['sess-builder']!,
          messages: [
            { kind: 'permission', id: 'host-permission', turnId: 1, requestId: 'host-request', title: '宿主审批', options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }], createdAt: 1 },
            { kind: 'user', id: 'task', turnId: 2, text: '真实任务', createdAt: 2 },
          ],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running fill />);
    });
    expect(container.textContent).not.toContain('宿主审批');
  });

  it('首个真实回合的走针只从继承边界后的新消息起算', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00Z').getTime();
    vi.setSystemTime(now);
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((m) => ({ ...m, forkSeedCount: 2, status: 'running' as const })),
      ui: {
        'sess-builder': {
          ...state.ui['sess-builder']!,
          messages: [
            { kind: 'user', id: 'host-u', turnId: 1, text: 'HOST_OLD', createdAt: now - 6 * 60 * 60 * 1000 },
            { kind: 'text', id: 'host-a', turnId: 1, text: 'HOST_OLD', streaming: false, createdAt: now - 6 * 60 * 60 * 1000 + 1 },
            { kind: 'user', id: 'task', turnId: 2, text: '真实任务', createdAt: now - 12_000 },
          ],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running fill />);
    });
    expect(container.textContent).toContain('12s');
    expect(container.textContent).not.toContain('360m');
  });

  it('hideHeader 与 borderless 模式：隐藏内置标题栏且消除小方盒边框（契约 2）', async () => {
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="DeepSeek · flash"
          sessionId="sess-builder"
          running={true}
          fill
          hideHeader
          borderless
        />,
      );
    });

    // 内置标题栏不渲染（无标题与副标题）
    expect(container.textContent).not.toContain('DeepSeek · flash');

    // 滚动容器不带嵌套边框和背景面板
    const scrollContainer = container.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).not.toContain('border-line');
    expect(scrollContainer?.className).not.toContain('bg-bg-panel');

    // 内部消息容器仍保持 pb-6 底部留白
    const contentBox = scrollContainer?.querySelector('.flex.min-w-0.flex-col');
    expect(contentBox?.className).toContain('pb-6');
    expect(contentBox?.className).toContain('px-0');
  });

  it('★ 会话回 idle 但存在 bgPending 或 raceStore.bgDrainSessions 时，泳道保持「进行中」+ 中止按钮，不误显示「已停止」', async () => {
    useChatStore.setState((state) => ({
      sessions: state.sessions.map((m) => ({ ...m, status: 'idle' as const })),
      ui: {
        ...state.ui,
        'sess-builder': {
          ...state.ui['sess-builder']!,
          bgPending: { alive: 1, pending: 0 },
        },
      },
    }));
    const onStop = vi.fn();
    const onRetry = vi.fn();
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Kimi · k3.1-pro"
          sessionId="sess-builder"
          running
          onStop={onStop}
          onRetry={onRetry}
          fill
        />,
      );
    });

    expect(container.textContent).toContain('进行中');
    expect(container.textContent).not.toContain('已停止');
    expect(container.textContent).not.toContain('重试');
    expect(container.querySelector('svg.lucide-square')).not.toBeNull();

    // 清除 ui.bgPending 后仅靠 raceStore.bgDrainSessions 同样保持「进行中」（模拟热重载恢复）
    useChatStore.setState((state) => ({
      ui: {
        ...state.ui,
        'sess-builder': {
          ...state.ui['sess-builder']!,
          bgPending: undefined,
          turnStartedAt: undefined,
          messages: [
            { kind: 'user', id: 'u1', turnId: 1, text: '反驳对手方案', createdAt: Date.now() - 42_000 },
            { kind: 'text', id: 'a1', turnId: 1, text: '反驳正文', createdAt: Date.now() - 10_000, streaming: false },
            { kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: Date.now() - 5_000 },
          ],
        },
      },
    }));
    useRaceStore.setState({
      races: {
        r1: makeTestRaceViewModel(
          {
            id: 'r1',
            stage: 'building',
            sessions: { builder: 'sess-builder' },
            bgDrainSessions: ['sess-builder'],
            roleAt: { builder: Date.now() - 95_000 },
          },
          {},
          { sessionStatuses: { builder: 'idle' } },
        ),
      },
    });
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Kimi · k3.1-pro"
          sessionId="sess-builder"
          running
          onStop={onStop}
          onRetry={onRetry}
          fill
        />,
      );
    });
    expect(container.textContent).toContain('进行中');
    expect(container.textContent).not.toContain('已停止');
    // 前台子回合已落 turn_end 且 turnStartedAt 已清空时，仍按 roleAt 显示本阶段角色用时（1m 35s），不断表
    expect(container.textContent).toMatch(/1m 3[45]s/);

    useRaceStore.setState({ races: {} });
  });

  it('首条消息尚未到达前即从 chatStore.ui.turnStartedAt 起表走针', async () => {
    Object.assign(window.cyberslots, { sessionShadowRefusal: vi.fn().mockResolvedValue(null) });
    const now = Date.now();
    const prevUi = useChatStore.getState().ui['sess-builder'];
    useChatStore.setState({
      ui: { 'sess-builder': { ...prevUi, messages: [], turnStartedAt: now - 15_000 } },
    } as never);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="执行者" subtitle="" badge="🔨" sessionId="sess-builder" tone="neutral" running />);
    });
    expect(container.textContent).toMatch(/1[45]s/);
  });

  it('泳道头副标题（引擎/模型）独立占满第二行宽度，不被右侧状态栏挤压', async () => {
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <RaceLane
          title="选手 C"
          subtitle="Oh My Pi · relay-a/claude-opus-4-6 · xhigh"
          badge="C"
          sessionId="sess-builder"
          running
          fill
        />,
      );
    });
    const sub = container.querySelector('.pl-8.font-mono');
    expect(sub).not.toBeNull();
    expect(sub?.textContent).toBe('Oh My Pi · relay-a/claude-opus-4-6 · xhigh');
    // 确认副标题与右侧状态不在同一行容器里（避免横向挤压）
    expect(sub?.parentElement?.textContent).toContain('进行中');
    expect(sub?.previousElementSibling?.textContent).toContain('选手 C');
  });

  it('赛马泳道直接渲染标准提问气泡（不再套单行缩略折叠条，避免双层折叠）', async () => {
    const prevUi = useChatStore.getState().ui['sess-builder']!;
    useChatStore.setState({
      ui: {
        'sess-builder': {
          ...prevUi,
          messages: [
            {
              kind: 'user',
              id: 'm-long',
              turnId: 1,
              text: '【只读约束】本轮只做分析与规划。\n第二行详细要求正文内容_EXPANDED_DETAIL',
              createdAt: 10,
            },
            { kind: 'text', id: 'm-ans', turnId: 1, text: '开始分析', streaming: false, createdAt: 20 },
          ],
        },
      },
    });
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<RaceLane title="选手 B" subtitle="Kimi" badge="B" sessionId="sess-builder" running fill />);
    });

    expect(container.querySelector('[data-testid="race-prompt-collapsed"]')).toBeNull();
    expect(container.textContent).toContain('【只读约束】本轮只做分析与规划。');
    expect(container.textContent).toContain('第二行详细要求正文内容_EXPANDED_DETAIL');
    expect(container.textContent).toContain('开始分析');
    expect(Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('收起'))).toBeUndefined();
  });

  it('底部 RaceSteerRail：accepted 状态、不可确认提示、撤回与 consumed 语义不误消', async () => {
    useToastStore.getState().dismiss();
    const cancelMock = vi.fn<(_id: string) => Promise<SteerCancelResult>>().mockResolvedValueOnce('consumed');
    const pendingSteers: RacePendingSteer[] = [
      {
        id: 's-wait',
        sessionId: 'sess-builder',
        text: '请补充空态单元测试',
        attachmentCount: 0,
        createdAt: 1,
        elapsedMs: 12_000,
        status: 'accepted',
        confirmable: false,
        cancellable: true,
      },
      {
        id: 's-lock',
        sessionId: 'sess-builder',
        text: '不可撤回的队列项',
        attachmentCount: 0,
        createdAt: 1,
        elapsedMs: 4_000,
        status: 'accepted',
        confirmable: true,
        cancellable: false,
      },
    ];
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Kimi · k3.1-pro"
          sessionId="sess-builder"
          running
          sendSteering={vi.fn(async () => ({ delivery: 'steered' as const }))}
          pendingSteers={pendingSteers}
          onCancelSteering={cancelMock}
          fill
        />,
      );
    });

    const rail = container.querySelector('[data-race-steer-rail]');
    expect(rail).not.toBeNull();
    expect(rail?.textContent).toContain('2 条待读取');
    expect(rail?.textContent).toContain('请补充空态单元测试');
    expect(rail?.textContent).toContain('12s');
    expect(rail?.textContent).toContain('ⓘ');

    // 点击 s-wait 的撤回钮 → 返回 'consumed' 时展示离开等待提示而不自行删项
    const cancelBtn = rail?.querySelector('[data-race-steer-item="s-wait"] button[aria-label="撤回"]') as HTMLButtonElement | null;
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn?.click();
      await Promise.resolve();
    });
    expect(cancelMock).toHaveBeenCalledWith('s-wait');
    expect(rail?.textContent).toContain('当前指令已从等待列表移出');
    // s-lock 不可撤回时无撤回 button
    expect(rail?.querySelector('[data-race-steer-item="s-lock"] button[aria-label="撤回"]')).toBeNull();
  });

  it('底部 RaceSteerRail：退回条目在停跑时仍可移除；运行中支持重发、编辑回填附件与诚实 toast', async () => {
    useToastStore.getState().dismiss();
    const returnedItem: RacePendingSteer = {
      id: 's-ret',
      sessionId: 'sess-builder',
      text: '先修边界再跑编译',
      attachmentCount: 1,
      attachments: ['/tmp/steer-edit.png'],
      createdAt: 1,
      status: 'returned',
      returnReason: 'stage-changed',
      confirmable: true,
      cancellable: false,
    };
    const sendMock = vi.fn(async () => ({ delivery: 'steered' as const }));
    const dismissMock = vi.fn(async () => true);

    const root = createRoot(container);
    roots.push(root);
    // 非运行态：仍展示退回项与移除钮，但不开放重发/编辑
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Codex"
          sessionId="sess-builder"
          running={false}
          pendingSteers={[returnedItem]}
          onDismissSteering={dismissMock}
          fill
        />,
      );
    });
    expect(container.querySelector('[data-race-steer-item="s-ret"]')?.textContent).toContain('环节已切换或结束');
    expect(container.querySelector('button[aria-label="重发"]')).toBeNull();
    expect(container.querySelector('button[aria-label="编辑"]')).toBeNull();
    await act(async () => {
      (container.querySelector('button[aria-label="移除"]') as HTMLButtonElement | null)?.click();
      await Promise.resolve();
    });
    expect(dismissMock).toHaveBeenCalledWith('s-ret');

    // 切到可引导运行态：点重发直通 sendSteering（带 attachments + replaceSteerId），点编辑回填草稿与附件并重提
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Codex"
          sessionId="sess-builder"
          running
          sendSteering={sendMock}
          pendingSteers={[returnedItem]}
          onDismissSteering={dismissMock}
          fill
        />,
      );
    });
    await act(async () => {
      (container.querySelector('button[aria-label="重发"]') as HTMLButtonElement | null)?.click();
      await Promise.resolve();
    });
    expect(sendMock).toHaveBeenLastCalledWith(
      '先修边界再跑编译',
      ['/tmp/steer-edit.png'],
      expect.objectContaining({ clientId: expect.any(String), replaceSteerId: 's-ret' }),
    );
    expect(useToastStore.getState().active?.message).toBe('✓ 引擎已受理，等待读取');

    await act(async () => {
      (container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement | null)?.click();
    });
    const ta = container.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(ta?.value).toBe('先修边界再跑编译');
    // 已恢复图片预览占位 → 不加文字只点发送也可送出原附件 + replaceSteerId
    const submitBtn = container.querySelector<HTMLButtonElement>('button[data-race-steer-submit][aria-label="发送"]');
    expect(submitBtn?.disabled).toBe(false);
    await act(async () => {
      submitBtn?.click();
      await Promise.resolve();
    });
    expect(sendMock).toHaveBeenLastCalledWith(
      '先修边界再跑编译',
      ['/tmp/steer-edit.png'],
      expect.objectContaining({ clientId: expect.any(String), replaceSteerId: 's-ret' }),
    );
  });

  it('泳道头按钮遵循「补充指令 → 调整角色 → 停止/重试 → 放大」统一顺序', async () => {
    const isBefore = (a: Element | null, b: Element | null): boolean =>
      Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);

    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Codex"
          sessionId="sess-builder"
          running
          onStop={() => undefined}
          onTune={() => undefined}
          onZoom={() => undefined}
          sendSteering={vi.fn()}
          fill
        />,
      );
    });

    const steerBtn = container.querySelector('button[aria-label="追加指令"]');
    const tuneBtn = container.querySelector('button[aria-label="调整角色"]');
    const stopBtn = container.querySelector('svg.lucide-square')?.closest('button') ?? null;
    const zoomBtn = container.querySelector('button[aria-label="放大查看"]');
    expect(isBefore(steerBtn, tuneBtn)).toBe(true);
    expect(isBefore(tuneBtn, stopBtn)).toBe(true);
    expect(isBefore(stopBtn, zoomBtn)).toBe(true);

    useChatStore.setState((s) => ({
      sessions: s.sessions.map((m) => ({ ...m, status: 'idle' as const })),
    }));
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Codex"
          sessionId="sess-builder"
          running={false}
          finished={false}
          onRetry={() => undefined}
          onTune={() => undefined}
          onZoom={() => undefined}
          fill
        />,
      );
    });

    const stoppedTune = container.querySelector('button[aria-label="调整角色"]');
    const retryBtn = container.querySelector('svg.lucide-rotate-ccw')?.closest('button') ?? null;
    const stoppedZoom = container.querySelector('button[aria-label="放大查看"]');
    expect(isBefore(stoppedTune, retryBtn)).toBe(true);
    expect(isBefore(retryBtn, stoppedZoom)).toBe(true);
  });

  it('泳道停止按钮（如执行者）：首次点击仅进入 3 秒原地确认态，再次点击才触发 onStop；超时或切会话自动复位', async () => {
    vi.useFakeTimers();
    const onStop = vi.fn();
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Kimi · k3.1-pro"
          sessionId="sess-builder"
          running
          onStop={onStop}
          stopTitle="中止执行者当前回合"
          fill
        />,
      );
    });

    const stopBtn = container.querySelector('svg.lucide-square')?.closest('button') as HTMLButtonElement | null;
    expect(stopBtn).not.toBeNull();
    expect(stopBtn?.textContent).not.toContain('确认停止？');
    expect(stopBtn?.getAttribute('aria-label')).toBe('中止执行者当前回合');

    // 首次点击：仅原地武装，不触发 onStop
    await act(async () => {
      stopBtn!.click();
    });
    expect(onStop).not.toHaveBeenCalled();
    expect(stopBtn?.textContent).toContain('确认停止？');
    expect(stopBtn?.getAttribute('aria-label')).toBe('再次点击确认停止当前回合');

    // 超过 3 秒未确认：自动复位为图标，未触发 onStop
    await act(async () => {
      vi.advanceTimersByTime(3100);
    });
    expect(onStop).not.toHaveBeenCalled();
    expect(stopBtn?.textContent).not.toContain('确认停止？');
    expect(stopBtn?.getAttribute('aria-label')).toBe('中止执行者当前回合');

    // 再次武装后切会话：武装态自动清空，不沿用到新会话
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopBtn?.textContent).toContain('确认停止？');

    useChatStore.setState((s) => ({
      sessions: [
        ...s.sessions,
        { id: 'sess-builder-2', engine: 'codex', title: '执行者2', cwd: 'C:/work', chatMode: 'work', modelId: 'gpt-5', permissionMode: 'default', planMode: false, status: 'running', createdAt: 2, updatedAt: 2, pinned: false },
      ],
      ui: {
        ...s.ui,
        'sess-builder-2': {
          hydrated: true,
          messages: [],
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
    }));
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Codex · gpt-5"
          sessionId="sess-builder-2"
          running
          onStop={onStop}
          stopTitle="中止执行者当前回合"
          fill
        />,
      );
    });
    expect(stopBtn?.textContent).not.toContain('确认停止？');
    expect(onStop).not.toHaveBeenCalled();

    // 完整二段确认：首次点击武装 → 3 秒内二次点击触发 onStop
    await act(async () => {
      stopBtn!.click();
    });
    expect(stopBtn?.textContent).toContain('确认停止？');
    await act(async () => {
      stopBtn!.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(stopBtn?.textContent).not.toContain('确认停止？');
  });

  it('底部一体式介入坞：支持点击底部收起条展开、切换「本轮后追加」、不支持 steer 引擎默认安全排队且队列支持「立即打断执行」', async () => {
    useToastStore.getState().dismiss();
    const sendMock = vi.fn(async (_text, _atts, opts) => ({
      delivery: opts?.mode === 'after_turn' ? ('queued_after_turn' as const) : opts?.mode === 'interrupt' ? ('interrupted_and_sent' as const) : ('steered' as const),
    }));
    const queuedItem: RacePendingSteer = {
      id: 'q-1',
      sessionId: 'sess-builder',
      text: '补上超时边界单测',
      attachmentCount: 0,
      createdAt: 1,
      status: 'queued_after_turn',
      mode: 'after_turn',
      confirmable: true,
      cancellable: true,
    };

    const root = createRoot(container);
    roots.push(root);
    // 1) 不支持原生 steer 的引擎（steerNative=false）：底部默认微标为「本轮后追加」，队列项支持一键提速「立即打断执行」
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Antigravity · gemini"
          sessionId="sess-builder"
          running
          steerNative={false}
          sendSteering={sendMock}
          pendingSteers={[queuedItem]}
          onCancelSteering={vi.fn(async () => 'cancelled' as const)}
          fill
        />,
      );
    });

    const trigger = container.querySelector('[data-race-steer-dock-trigger]') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('本轮后追加');

    // 单条 queued_after_turn 胶囊直接展示（无多余折叠头），带「立即打断执行」按钮
    const promoteBtn = container.querySelector('[data-race-steer-item="q-1"] button[aria-label="立即打断执行"]') as HTMLButtonElement | null;
    expect(promoteBtn).not.toBeNull();
    await act(async () => {
      promoteBtn!.click();
      await Promise.resolve();
    });
    expect(sendMock).toHaveBeenLastCalledWith('', undefined, { mode: 'interrupt', promoteSteerId: 'q-1' });

    // 点击底部收起条原地展开介入坞：默认选中 after_turn，可切换到 interrupt 警示态
    await act(async () => {
      trigger!.click();
    });
    const afterRadio = container.querySelector('[data-steer-mode="after_turn"]') as HTMLButtonElement | null;
    const interruptRadio = container.querySelector('[data-steer-mode="interrupt"]') as HTMLButtonElement | null;
    expect(afterRadio?.getAttribute('aria-checked')).toBe('true');
    expect(interruptRadio?.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      interruptRadio!.click();
    });
    expect(interruptRadio?.getAttribute('aria-checked')).toBe('true');
    const ta = container.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(ta?.getAttribute('placeholder')).toContain('中止当前步骤');
  });

  it('steerNative=true 时介入坞开放全部三档（立即插话 / 本轮后追加 / 打断并发送）并支持文档附件与图片并存', async () => {
    const sendMock = vi.fn(async () => ({ delivery: 'steered' as const }));
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="Codex · gpt-5"
          sessionId="sess-builder"
          running
          steerNative
          sendSteering={sendMock}
          fill
        />,
      );
    });

    const trigger = container.querySelector('[data-race-steer-dock-trigger]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const dockCard = container.querySelector('[data-race-steer-card]') as HTMLDivElement | null;
    expect(dockCard).not.toBeNull();
    // 禁 Tailwind v3 无效透明度类（ring-accent/12 失效会让 focus-within:ring-2 回落默认蓝框）与重焦点环
    expect(dockCard?.className).toContain('border-line/70');
    expect(dockCard?.className).toContain('focus-within:border-accent/40');
    expect(dockCard?.className).not.toContain('focus-within:ring-2');
    expect(dockCard?.className).not.toContain('ring-accent/12');
    expect(dockCard?.innerHTML).not.toContain('bg-warn/18');
    expect(dockCard?.innerHTML).not.toContain('shadow-xs');

    const toolbar = container.querySelector('[data-race-steer-toolbar]');
    expect(toolbar).not.toBeNull();
    expect(toolbar?.className).not.toContain('flex-wrap');
    const collapseBtn = container.querySelector('[data-race-steer-dock] button[aria-label="收起输入框"]') as HTMLButtonElement | null;
    expect(collapseBtn).not.toBeNull();

    const steerRadio = container.querySelector('[data-steer-mode="steer"]') as HTMLButtonElement | null;
    const afterRadio = container.querySelector('[data-steer-mode="after_turn"]') as HTMLButtonElement | null;
    const interruptRadio = container.querySelector('[data-steer-mode="interrupt"]') as HTMLButtonElement | null;
    expect(steerRadio).not.toBeNull();
    expect(afterRadio).not.toBeNull();
    expect(interruptRadio).not.toBeNull();
    expect(container.querySelector('button[aria-label="选择文件…"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="添加图片"]')).not.toBeNull();

    const submitBtn = container.querySelector('[data-race-steer-submit]') as HTMLButtonElement | null;
    expect(submitBtn?.className).toContain('rounded-full');
    expect(submitBtn?.getAttribute('aria-label')).toBe('发送');
    expect(submitBtn?.querySelector('svg.lucide-corner-down-right')).not.toBeNull();

    await act(async () => {
      afterRadio!.click();
    });
    expect(submitBtn?.getAttribute('aria-label')).toBe('排队发送');
    expect(submitBtn?.querySelector('svg.lucide-clock')).not.toBeNull();

    await act(async () => {
      interruptRadio!.click();
    });
    expect(submitBtn?.getAttribute('aria-label')).toBe('打断发送');
    expect(submitBtn?.querySelector('svg.lucide-zap')).not.toBeNull();
    expect(dockCard?.className).toContain('border-warn/45');
    expect(dockCard?.className).not.toContain('focus-within:ring-2');
    expect(dockCard?.innerHTML).toContain('bg-warn/15');

    // 点击底栏收起按钮可原地收起回触发条
    await act(async () => {
      collapseBtn!.click();
    });
    expect(container.querySelector('[data-race-steer-dock]')).toBeNull();
    expect(container.querySelector('[data-race-steer-dock-trigger]')).not.toBeNull();
  });

  it('Round-7 P0：无 onZoom 时（LaneZoom 场景）延迟审批自动水合并可点击作答', async () => {
    const prevBridge = (window as unknown as { cyberslots?: unknown }).cyberslots;
    const bodyGet = vi.fn().mockResolvedValue({
      sessionId: 'sess-builder',
      storeRev: 1,
      messageId: 'perm-deferred',
      kind: 'permission',
      body: {
        text: 'Allow running deploy script?',
        options: [
          { optionId: 'allow-1', name: '允许一次', kind: 'allow_once' },
          { optionId: 'deny-1', name: '拒绝', kind: 'reject_once' },
        ],
      },
    });
    const answerSpy = vi.fn().mockResolvedValue(undefined);
    const prevAnswer = useChatStore.getState().answerPermissionTo;
    (window as unknown as { cyberslots?: unknown }).cyberslots = {
      ...(typeof prevBridge === 'object' && prevBridge ? prevBridge : {}),
      sessionMessageBodyGet: bodyGet,
    };
    const deferredPerm = {
      kind: 'permission' as const,
      id: 'perm-deferred',
      turnId: 1,
      requestId: 'req-deferred',
      title: '延迟审批',
      options: [],
      bodyRef: { kind: 'sidecar-blob' as const, ref: '__inline__', bytes: 4096 },
      createdAt: 1,
    };
    useChatStore.setState((state) => ({
      answerPermissionTo: answerSpy,
      ui: {
        ...state.ui,
        'sess-builder': {
          ...state.ui['sess-builder']!,
          pendingRequest: deferredPerm,
          messages: [deferredPerm],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    try {
      await act(async () => {
        root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running fill />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(bodyGet).toHaveBeenCalledWith('sess-builder', 'perm-deferred');
      expect(container.textContent).toContain('Allow running deploy script?');
      // Round-8/9 P0：水合必须同步写回 ui.messages 与 ui.pendingRequest 并清除 bodyRef，
      // 否则真实 answerPermissionTo 会命中旧 ui.pendingRequest.bodyRef 被 fail-closed 拦截
      const nextUi = useChatStore.getState().ui['sess-builder'];
      const hydratedMsg = nextUi?.messages.find((m) => m.id === 'perm-deferred');
      expect(hydratedMsg && hydratedMsg.kind === 'permission' ? hydratedMsg.bodyRef : 'missing').toBeUndefined();
      expect(nextUi?.pendingRequest?.bodyRef).toBeUndefined();
      const allowBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '允许一次');
      expect(allowBtn).toBeDefined();
      await act(async () => {
        allowBtn!.click();
      });
      expect(answerSpy).toHaveBeenCalledWith('sess-builder', 'req-deferred', 'allow-1');
    } finally {
      (window as unknown as { cyberslots?: unknown }).cyberslots = prevBridge;
      useChatStore.setState({ answerPermissionTo: prevAnswer });
    }
  });

  it('Round-8 P1：零选项 ask_user 延迟水合不误报错误且支持自由文本提交', async () => {
    const prevBridge = (window as unknown as { cyberslots?: unknown }).cyberslots;
    const bodyGet = vi.fn().mockResolvedValue({
      sessionId: 'sess-builder',
      storeRev: 1,
      messageId: 'ask-deferred',
      kind: 'ask_user',
      body: {
        question: '请输入目标环境名',
        options: [],
      },
    });
    const answerSpy = vi.fn().mockResolvedValue(undefined);
    const prevAnswer = useChatStore.getState().answerPermissionTo;
    (window as unknown as { cyberslots?: unknown }).cyberslots = {
      ...(typeof prevBridge === 'object' && prevBridge ? prevBridge : {}),
      sessionMessageBodyGet: bodyGet,
    };
    useChatStore.setState((state) => ({
      answerPermissionTo: answerSpy,
      ui: {
        ...state.ui,
        'sess-builder': {
          ...state.ui['sess-builder']!,
          messages: [
            {
              kind: 'ask_user',
              id: 'ask-deferred',
              turnId: 1,
              requestId: 'req-ask-deferred',
              question: '延迟提问',
              options: [],
              bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 4096 },
              createdAt: 1,
            },
          ],
        },
      },
    }));
    const root = createRoot(container);
    roots.push(root);
    try {
      await act(async () => {
        root.render(<RaceLane title="选手 A" subtitle="Codex" sessionId="sess-builder" running fill />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.textContent).toContain('请输入目标环境名');
      expect(container.textContent).not.toContain('读取失败');
      const input = container.querySelector('input[type="text"]') as HTMLInputElement | null;
      expect(input).not.toBeNull();
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, 'staging');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const sendBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '发送');
      expect(sendBtn).toBeDefined();
      await act(async () => {
        sendBtn!.click();
      });
      expect(answerSpy).toHaveBeenCalledWith('sess-builder', 'req-ask-deferred', undefined, 'staging');
    } finally {
      (window as unknown as { cyberslots?: unknown }).cyberslots = prevBridge;
      useChatStore.setState({ answerPermissionTo: prevAnswer });
    }
  });
});
