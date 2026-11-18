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
          subtitle="Oh My Pi · provider-b/claude-opus-4-6 · xhigh"
          badge="C"
          sessionId="sess-builder"
          running
          fill
        />,
      );
    });
    const sub = container.querySelector('.pl-8.font-mono');
    expect(sub).not.toBeNull();
    expect(sub?.textContent).toBe('Oh My Pi · provider-b/claude-opus-4-6 · xhigh');
    // 确认副标题与右侧状态不在同一行容器里（避免横向挤压）
    expect(sub?.parentElement?.textContent).toContain('进行中');
    expect(sub?.previousElementSibling?.textContent).toContain('选手 C');
  });

  it('长/多行赛马指令在泳道内默认折叠为单行摘要，点击可展开并可再收起', async () => {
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

    const toggle = container.querySelector('[data-testid="race-prompt-collapsed"]') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.textContent).toContain('【只读约束】本轮只做分析与规划。');
    expect(container.textContent).not.toContain('第二行详细要求正文内容_EXPANDED_DETAIL');
    expect(container.textContent).toContain('开始分析');

    await act(async () => {
      toggle?.click();
    });
    expect(container.querySelector('[data-testid="race-prompt-collapsed"]')).toBeNull();
    expect(container.textContent).toContain('第二行详细要求正文内容_EXPANDED_DETAIL');

    const collapseBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('收起'));
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn?.click();
    });
    expect(container.querySelector('[data-testid="race-prompt-collapsed"]')).not.toBeNull();
  });
});
