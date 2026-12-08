// @vitest-environment jsdom

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ARRIVAL_SHIMMER_MS,
  HOLD_GRACE_POINTER_MS,
  HOLD_GRACE_ZOOM_MS,
} from '@shared/boardTransitions';
import * as turnSliceMod from '@shared/turnSlice';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import LayerRoot from '../../layers/LayerRoot';
import { reset as resetLayerStore } from '../../layers/layerStore';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import {
  getHistoryPinCount,
  historyTouchedAt,
  pinnedHistories,
  resetQueueDispatchForTest,
  WARM_UP_DELAY,
} from '../../store/chatStoreRuntime';
import { useExecTranscriptStore } from '../../store/execTranscriptStore';
import { useRaceStore } from '../../store/raceStore';
import { useToastStore } from '../../store/toastStore';
import { resetPlanWorktreeIsolateCacheForTest } from '../../hooks/usePlanWorktreeIsolate';
import MissionControl from './MissionControl';
import LiveSessionCard from './LiveSessionCard';
import SessionCard from './SessionCard';
import { SessionStreamBody } from './SessionStreamBody';
import { MOTION_MODAL, resolveMotionMs } from '../../lib/motionTokens';
import PopoverSurface from '../PopoverSurface';
import {
  useBoardLaneTransitions,
  type AuthoritativeBoardColumns,
  type EffectiveBoardResult,
} from './useBoardLaneTransitions';
import {
  LIVE_MAX_PINNED_CARDS,
  LIVE_PIN_BUDGET_BYTES,
  OFFSCREEN_UNPIN_GRACE_MS,
  useViewportHydration,
  type LiveHydrationCandidate,
} from './useViewportHydration';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

function mockMeta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `会话 ${id}`,
    createdAt: 1000,
    updatedAt: 2000,
    status: 'idle',
    cwd: '/mock/ws',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    capabilities: { goal: true, goalLiveEdit: true, swarm: true, steer: true, compact: true, fork: true },
    ...overrides,
  };
}

function makeUi(messages: UnifiedMessage[] = [], over: Partial<SessionUiState> = {}): SessionUiState {
  return {
    hydrated: true,
    messages,
    models: { current: 'gpt-5', available: ['gpt-5', 'gpt-5-mini'] },
    modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
    commands: [],
    usage: { used: 1000, size: 100_000 },
    ...over,
  };
}

function userMsg(id: string, turnId: number, text: string): UnifiedMessage {
  return { kind: 'user', id, turnId, text, createdAt: turnId * 100 };
}

function textMsg(id: string, turnId: number, text: string, extra?: Partial<Extract<UnifiedMessage, { kind: 'text' }>>): UnifiedMessage {
  return { kind: 'text', id, turnId, text, streaming: false, createdAt: turnId * 100 + 1, ...extra };
}

function turnEndMsg(id: string, turnId: number): UnifiedMessage {
  return { kind: 'turn_end', id, turnId, stopReason: 'end_turn', createdAt: turnId * 100 + 2 };
}

function setEditorTextAndCaret(editor: HTMLElement, value: string, caretOffset?: number): void {
  editor.focus();
  editor.textContent = value;
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  if (caretOffset !== undefined && editor.firstChild) {
    const range = document.createRange();
    range.setStart(editor.firstChild, caretOffset);
    range.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
}

describe('MissionControl 实况视图 / Quick Zoom / 宿主所有权 / 租约与流内导航契约', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    localStorage.setItem('cyberslots:mc-view', 'live');
    resetLayerStore();
    resetQueueDispatchForTest();
    resetPlanWorktreeIsolateCacheForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    useToastStore.setState({ active: null });
    useExecTranscriptStore.setState({ target: null });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollTo = vi.fn();

    window.cyberslots = new Proxy(
      {
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        sessionMarkRead: vi.fn().mockResolvedValue(undefined),
        sessionMarkReadBatch: vi.fn().mockResolvedValue(undefined),
        sessionWarmUp: vi.fn().mockResolvedValue(undefined),
        sessionPrompt: vi.fn().mockResolvedValue(undefined),
        sessionSetPlanMode: vi.fn().mockResolvedValue(false),
        sessionSetGoal: vi.fn().mockResolvedValue(undefined),
        sessionGoalControl: vi.fn().mockResolvedValue(undefined),
        sessionCancel: vi.fn().mockResolvedValue({}),
        sessionChangesList: vi.fn().mockResolvedValue([]),
        sessionReadFile: vi.fn().mockResolvedValue({ content: 'const x = 1;', language: 'ts' }),
        sessionCheckFiles: vi.fn().mockResolvedValue({}),
        sessionAnswerPermission: vi.fn().mockResolvedValue(undefined),
        cronList: vi.fn().mockResolvedValue([]),
        cronRunsList: vi.fn().mockResolvedValue([]),
        onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          const obj = target as unknown as Record<string, unknown>;
          if (prop in obj) return obj[prop as string];
          return vi.fn().mockResolvedValue(undefined);
        },
      },
    );

    useChatStore.setState({
      settings: {
        language: 'zh',
        sendKey: 'enter',
        workspaces: [],
        browser: { urlOpenPreference: 'ask' },
        composerLayout: {},
      } as never,
      activeSessionId: null,
      dashboardOpen: true,
      missionZoomSessionId: null,
      sessions: [],
      ui: {},
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      queues: {},
      goals: {},
      efforts: {},
      drafts: {},
      draftAttachments: {},
      draftXAgent: {},
      composerDrafts: {},
      pendingComposerFiles: {},
      selections: {},
      lastActivity: {},
      planDismissed: {},
      planPreview: {},
      rightPanels: {},
      dismissedChanges: {},
      dismissedContextOverflow: {},
      dismissedSwarm: {},
      dismissedTower: {},
      cronRuns: [],
      cronTasks: [],
    });
    useRaceStore.setState({ races: {}, activeRaceId: null, setupOpen: false, tuneOpen: false });
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (roots.length > 0) {
      const root = roots.pop();
      await act(async () => {
        root?.unmount();
      });
    }
    resetLayerStore();
    resetQueueDispatchForTest();
    useExecTranscriptStore.setState({ target: null });
    document.body.innerHTML = '';
  });

  it('实况卡按 sliceRecentTurns(2) 仅渲染最近 2 轮且保持 memo 引用稳定，仅头部标题与 [↗] 导航进完整会话', async () => {
    const messages: UnifiedMessage[] = [
      userMsg('u1', 1, '第一轮提问'),
      textMsg('t1', 1, '第一轮回答'),
      turnEndMsg('e1', 1),
      userMsg('u2', 2, '第二轮提问'),
      textMsg('t2', 2, '第二轮回答'),
      turnEndMsg('e2', 2),
      userMsg('u3', 3, '第三轮提问'),
      textMsg('t3', 3, '第三轮回答'),
      turnEndMsg('e3', 3),
      userMsg('u4', 4, '第四轮进行中'),
      textMsg('t4', 4, '第四轮输出中'),
    ];
    const selectSpy = vi.fn();
    const revealSpy = vi.fn();

    useChatStore.setState({
      sessions: [mockMeta('s-live', { status: 'running', title: '实况长历史' })],
      ui: { 's-live': makeUi(messages) },
      selectSession: selectSpy,
      requestSidebarReveal: revealSpy,
    });

    const { container } = await mount(<MissionControl />);
    const card = container.querySelector<HTMLElement>('[data-mc-card="s-live"]')!;
    expect(card).not.toBeNull();
    expect(card.className).toContain('h-[400px]');

    // 滚动容器绝不带 data-chat-scroll（隔离 ChatView Esc 乒乓）
    expect(card.querySelector('[data-chat-scroll]')).toBeNull();

    // 仅展示最近 2 轮（第 3 轮闭合 + 第 4 轮进行中），第 1/2 轮被折叠提示替代
    expect(card.textContent).not.toContain('第一轮提问');
    expect(card.textContent).not.toContain('第二轮回答');
    expect(card.textContent).toContain('第三轮回答');
    expect(card.textContent).toContain('第四轮输出中');
    const omittedHint = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('还有更早 2 轮'),
    );
    expect(omittedHint).toBeDefined();

    // 点击卡片流区正文绝不跳走
    await act(async () => {
      card.querySelector('.md-body')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(selectSpy).not.toHaveBeenCalled();

    // 点击省略轮次提示打开 Quick Zoom（仍不切走 activeSessionId）
    await act(async () => {
      omittedHint!.click();
    });
    expect(useChatStore.getState().missionZoomSessionId).toBe('s-live');
    expect(selectSpy).not.toHaveBeenCalled();

    // 关掉 Zoom 后点击卡头 [↗] 才真正导航进入完整会话
    await act(async () => {
      useChatStore.getState().setMissionZoomSessionId(null);
    });
    const navBtn = card.querySelector<HTMLButtonElement>('button[aria-label="查看完整对话"]')!;
    await act(async () => {
      navBtn.click();
    });
    expect(selectSpy).toHaveBeenCalledWith('s-live');
    expect(revealSpy).toHaveBeenCalledWith('s-live');
  });

  it('SessionStreamBody 对同一 (messages, maxTurns) 引用记忆化 sliceRecentTurns，不因无关重渲染重新切片', async () => {
    const sliceSpy = vi.spyOn(turnSliceMod, 'sliceRecentTurns');
    const stableMsgs: UnifiedMessage[] = [
      userMsg('u1', 1, 'turn1'),
      textMsg('t1', 1, 'ans1'),
      turnEndMsg('e1', 1),
      userMsg('u2', 2, 'turn2'),
      textMsg('t2', 2, 'ans2'),
      turnEndMsg('e2', 2),
      userMsg('u3', 3, 'turn3'),
      textMsg('t3', 3, 'ans3'),
      turnEndMsg('e3', 3),
    ];

    const { root } = await mount(
      <SessionStreamBody sessionId="s-memo" messages={stableMsgs} maxTurns={2} emptyText="a" />,
    );
    expect(sliceSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <SessionStreamBody sessionId="s-memo" messages={stableMsgs} maxTurns={2} emptyText="b" />,
      );
    });
    expect(sliceSpy).toHaveBeenCalledTimes(1);

    const nextMsgs = [...stableMsgs, userMsg('u4', 4, 'turn4')];
    await act(async () => {
      root.render(
        <SessionStreamBody sessionId="s-memo" messages={nextMsgs} maxTurns={2} emptyText="b" />,
      );
    });
    expect(sliceSpy).toHaveBeenCalledTimes(2);
  });

  it('Quick Zoom 走 window scope DialogFrame + PermissionSheet，禁用遮罩误关，支持 Esc 与 closeNavigationOverlays 清理，且保持单点宿主机', async () => {
    const sessionAnswerSpy = vi.fn().mockResolvedValue(undefined);
    (window.cyberslots as unknown as Record<string, unknown>).sessionAnswerPermission = sessionAnswerSpy;
    const permMsg: UnifiedMessage = {
      kind: 'permission',
      id: 'perm-1',
      turnId: 1,
      requestId: 'req-1',
      title: '允许执行 git status？',
      options: [
        { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
      ],
      createdAt: 100,
    };
    const execToolMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm-exec',
      turnId: 1,
      toolCallId: 'call-exec',
      title: 'Subagent',
      toolKind: 'other',
      toolName: 'task',
      status: 'in_progress',
      createdAt: 101,
    };
    const zoomMsgs = [userMsg('u1', 1, '查一下状态'), execToolMsg, permMsg];
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = vi
      .fn()
      .mockResolvedValue(zoomMsgs);

    useChatStore.setState({
      sessions: [mockMeta('s-zoom', { status: 'awaiting', title: '待审批会话' })],
      ui: {
        's-zoom': makeUi(zoomMsgs, {
          hydrated: false,
          pendingRequest: permMsg,
        }),
      },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    // 实况网格卡片内不渲染 PermissionSheet；实况视图本身已持有 1 份视口 pin
    const gridCard = container.querySelector('[data-mc-card="s-zoom"]')!;
    expect(gridCard.textContent).not.toContain('允许一次');
    expect(getHistoryPinCount('s-zoom')).toBe(1);

    // 点击 [⤢] 放大视图（引用计数升为 2）
    const zoomBtn = gridCard.querySelector<HTMLButtonElement>('button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn.click();
    });

    expect(useChatStore.getState().missionZoomSessionId).toBe('s-zoom');
    expect(pinnedHistories.has('s-zoom')).toBe(true);
    expect(getHistoryPinCount('s-zoom')).toBe(2);

    const windowRoot = document.body.querySelector('[data-layer-root="window"]')!;
    const surface = windowRoot.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    expect(surface).not.toBeNull();
    expect(surface.getAttribute('data-layer-scope')).toBe('window');

    // Zoom 内渲染 PermissionSheet 且可直批
    const allowBtn = Array.from(surface.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('允许一次'),
    )!;
    expect(allowBtn).toBeDefined();
    await act(async () => {
      allowBtn.click();
    });
    expect(sessionAnswerSpy).toHaveBeenCalledWith({
      sessionId: 's-zoom',
      requestId: 'req-1',
      optionId: 'allow_once',
      note: undefined,
    });

    // 点击遮罩不得关闭 Quick Zoom（closeOnBackdrop={false}）
    await act(async () => {
      surface.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useChatStore.getState().missionZoomSessionId).toBe('s-zoom');

    // ExecTranscriptModalHost 只在 MissionControl 顶层单点挂载（打开后只有一个 transcript 弹窗且压在 Quick Zoom 之上）
    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's-zoom',
        msgId: 'm-exec',
        agentId: 'a-exec',
        kind: 'task',
        label: 'Subagent',
      });
    });
    const transcriptLayers = windowRoot.querySelectorAll<HTMLElement>('[data-layer-source="subagent.transcript"]');
    expect(transcriptLayers.length).toBe(1);
    expect(Number(transcriptLayers[0]!.style.zIndex)).toBeGreaterThan(Number(surface.style.zIndex));
    await act(async () => {
      useExecTranscriptStore.getState().close();
    });

    // Escape 关闭 Quick Zoom 并释放 Zoom 自身 pin（回到仅剩实况卡视口的 1 份引用）
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(getHistoryPinCount('s-zoom')).toBe(1);

    // 切回概览视图 + idle 已完成会话：无视口 pin 且非 inbox，打开/Escape 关闭 Quick Zoom 后 pin 引用计数严格归零
    await act(async () => {
      useChatStore.setState({
        sessions: [mockMeta('s-zoom', { status: 'idle', completedAt: 5000, title: '已完成会话' })],
      });
    });
    const viewGroup = container.querySelector('[role="group"][aria-label="视图模式"]')!;
    const overviewBtn = Array.from(viewGroup.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('概览'),
    )!;
    await act(async () => {
      overviewBtn.click();
    });
    expect(pinnedHistories.has('s-zoom')).toBe(false);
    const overviewZoomBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-zoom"] button[aria-label="放大视图"]',
    )!;
    await act(async () => {
      overviewZoomBtn.click();
    });
    expect(getHistoryPinCount('s-zoom')).toBe(1);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(pinnedHistories.has('s-zoom')).toBe(false);
    expect(getHistoryPinCount('s-zoom')).toBe(0);

    // 切回实况视图再打开后调用 closeNavigationOverlays() 同样清掉 missionZoomSessionId
    const liveBtn = Array.from(viewGroup.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('实况'),
    )!;
    await act(async () => {
      liveBtn.click();
    });
    const zoomBtnReopened = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-zoom"] button[aria-label="放大视图"]',
    )!;
    await act(async () => {
      zoomBtnReopened.click();
    });
    expect(useChatStore.getState().missionZoomSessionId).toBe('s-zoom');
    await act(async () => {
      useChatStore.getState().closeNavigationOverlays();
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
  });

  it('全局单 composerOwner 互斥、warmUpSessionDebounced 触发、同步草稿/goalMode/光标交接与回退', async () => {
    vi.useFakeTimers();
    const warmUpSpy = vi.fn().mockResolvedValue(undefined);
    (window.cyberslots as unknown as Record<string, unknown>).sessionWarmUp = warmUpSpy;

    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'running', title: '会话1' }),
        mockMeta('s2', { status: 'idle', completedAt: 3000, title: '会话2' }),
      ],
      ui: {
        s1: makeUi([]),
        s2: makeUi([]),
      },
    });

    const { container } = await mount(<MissionControl />);
    expect(container.querySelectorAll('[data-composer-embedded]').length).toBe(0);

    // 打开 s1 卡内 Composer -> warmUpSessionDebounced('s1')
    const reply1 = container.querySelector<HTMLButtonElement>('[data-mc-card="s1"] button[aria-label="回复或追问"]')!;
    await act(async () => {
      reply1.click();
    });
    expect(container.querySelectorAll('[data-composer-embedded="mission-card"]').length).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(WARM_UP_DELAY);
    });
    expect(warmUpSpy).toHaveBeenCalledWith('s1');

    // 在 s1 写草稿并切换到 s2 -> 仅保留 s2 一个宿主，s1 草稿同步落库
    const s1Editor = container.querySelector<HTMLElement>('[data-mc-card="s1"] [contenteditable="true"]')!;
    await act(async () => {
      setEditorTextAndCaret(s1Editor, '第一张卡草稿');
    });

    const reply2 = container.querySelector<HTMLButtonElement>('[data-mc-card="s2"] button[aria-label="回复或追问"]')!;
    await act(async () => {
      reply2.click();
    });
    expect(container.querySelectorAll('[data-composer-embedded]').length).toBe(1);
    expect(container.querySelector('[data-mc-card="s1"] [data-composer-embedded]')).toBeNull();
    expect(container.querySelector('[data-mc-card="s2"] [data-composer-embedded="mission-card"]')).not.toBeNull();
    expect(useChatStore.getState().drafts.s1).toBe('第一张卡草稿');
    expect(container.querySelector('[data-mc-card="s1"] [data-mc-draft-dot]')).not.toBeNull();

    // 在 s2 输入文本、设置光标偏移=4、点亮 Goal 模式，然后升格到 Quick Zoom
    const s2Card = container.querySelector<HTMLElement>('[data-mc-card="s2"]')!;
    const s2Editor = s2Card.querySelector<HTMLElement>('[contenteditable="true"]')!;
    const goalBtn = Array.from(s2Card.querySelectorAll('button')).find((b) =>
      b.querySelector('svg.lucide-target'),
    )!;
    expect(goalBtn).toBeDefined();

    await act(async () => {
      goalBtn.click();
    });
    await act(async () => {
      setEditorTextAndCaret(s2Editor, '目标任务ABC', 4);
    });

    warmUpSpy.mockClear();
    const zoomBtn2 = s2Card.querySelector<HTMLButtonElement>('button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn2.click();
    });

    // 触发 warmUpSessionDebounced('s2')
    await act(async () => {
      vi.advanceTimersByTime(WARM_UP_DELAY);
    });
    expect(warmUpSpy).toHaveBeenCalledWith('s2');

    // 全页只存在唯一一个 Composer（mission-zoom），网格内已卸下
    expect(document.body.querySelectorAll('[data-composer-embedded]').length).toBe(1);
    expect(document.body.querySelectorAll('[data-composer-embedded="mission-card"]').length).toBe(0);
    const zoomComposer = document.body.querySelector<HTMLElement>('[data-composer-embedded="mission-zoom"]')!;
    expect(zoomComposer).not.toBeNull();

    // 同步交接校验：草稿文本、goalMode 与光标偏移=4 均在 Zoom 中完整恢复
    const zoomEditor = zoomComposer.querySelector<HTMLElement>('[contenteditable="true"]')!;
    expect(zoomEditor.textContent).toBe('目标任务ABC');
    const zoomGoalBtn = Array.from(zoomComposer.querySelectorAll('button')).find((b) =>
      b.querySelector('svg.lucide-target'),
    )!;
    expect(zoomGoalBtn.className).toContain('bg-accent-soft');
    const sel = window.getSelection();
    expect(sel && sel.rangeCount > 0 && zoomEditor.contains(sel.anchorNode)).toBe(true);
    expect(sel?.getRangeAt(0).startOffset).toBe(4);

    // 关闭 Quick Zoom：回落回 s2 网格卡，保持单宿主与 goalMode
    const closeZoomBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭放大视图"]')!;
    await act(async () => {
      closeZoomBtn.click();
    });
    expect(document.body.querySelectorAll('[data-composer-embedded]').length).toBe(1);
    expect(document.body.querySelectorAll('[data-composer-embedded="mission-card"]').length).toBe(1);
    const restoredGoalBtn = Array.from(s2Card.querySelectorAll('button')).find((b) =>
      b.querySelector('svg.lucide-target'),
    )!;
    expect(restoredGoalBtn.className).toContain('bg-accent-soft');
  });

  it('isSessionUnreadVisible 门控 ✓ 按钮与金点，并仅在权威 sent/queued/steered 回执后消未读（failed 不提前清）', async () => {
    const markReadSpy = vi.fn().mockResolvedValue(undefined);
    let rejectNextPrompt = true;
    const promptSpy = vi.fn(async () => {
      if (rejectNextPrompt) throw new Error('network failed');
    });
    (window.cyberslots as unknown as Record<string, unknown>).sessionMarkRead = markReadSpy;
    (window.cyberslots as unknown as Record<string, unknown>).sessionPrompt = promptSpy;

    useChatStore.setState({
      sessions: [
        mockMeta('s-idle-unread', { status: 'idle', completedAt: 5000, updatedAt: 5000, unread: true }),
        mockMeta('s-run-unread', { status: 'running', unread: true }),
        mockMeta('s-bg-unread', { status: 'idle', completedAt: 4000, unread: true }),
        mockMeta('s-int-unread', { status: 'idle', interrupted: { at: 3000 }, unread: true }),
      ],
      ui: {
        's-idle-unread': makeUi([]),
        's-run-unread': makeUi([]),
        's-bg-unread': makeUi([], { bgPending: { alive: 1, pending: 0 } }),
        's-int-unread': makeUi([]),
      },
    });

    const { container } = await mount(<MissionControl />);

    // 只有空闲无后台无打断的 s-idle-unread 展示金点与 [✓] 按钮
    expect(container.querySelector('[data-mc-card="s-idle-unread"] [data-mc-unread-dot]')).not.toBeNull();
    expect(container.querySelector('[data-mc-card="s-idle-unread"] button[aria-label="标记已读"]')).not.toBeNull();

    for (const suppressedId of ['s-run-unread', 's-bg-unread', 's-int-unread']) {
      expect(container.querySelector(`[data-mc-card="${suppressedId}"] [data-mc-unread-dot]`)).toBeNull();
      expect(container.querySelector(`[data-mc-card="${suppressedId}"] button[aria-label="标记已读"]`)).toBeNull();
    }

    // 在 s-idle-unread 打开嵌入式 Composer 发送，首次失败 → 不清未读
    const replyBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-idle-unread"] button[aria-label="回复或追问"]',
    )!;
    await act(async () => {
      replyBtn.click();
    });
    const editor = container.querySelector<HTMLElement>('[data-mc-card="s-idle-unread"] [contenteditable="true"]')!;
    await act(async () => {
      setEditorTextAndCaret(editor, '第一次失败消息');
    });
    const sendBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-idle-unread"] button[aria-label="发送"]',
    )!;
    await act(async () => {
      sendBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(markReadSpy).not.toHaveBeenCalled();
    expect(useChatStore.getState().sessions.find((s) => s.id === 's-idle-unread')?.unread).toBe(true);

    // 点击 [✓] 按钮 → 传 { keepInterrupted: true } 消未读
    const markBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-idle-unread"] button[aria-label="标记已读"]',
    )!;
    await act(async () => {
      markBtn.click();
    });
    expect(markReadSpy).toHaveBeenCalledWith('s-idle-unread', { keepInterrupted: true });

    // 重新置未读后，权威发送成功 ('sent') → 自动调 markSessionRead(id, { keepInterrupted: true })
    markReadSpy.mockClear();
    rejectNextPrompt = false;
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === 's-idle-unread' ? { ...m, status: 'idle', unread: true } : m,
        ),
      }));
    });
    await act(async () => {
      const liveEditor = container.querySelector<HTMLElement>('[data-mc-card="s-idle-unread"] [contenteditable="true"]')!;
      setEditorTextAndCaret(liveEditor, '第二次成功消息');
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-mc-card="s-idle-unread"] button[aria-label="发送"]')!
        .click();
    });
    await vi.waitFor(() => {
      expect(markReadSpy).toHaveBeenCalledWith('s-idle-unread', { keepInterrupted: true });
    });
  });

  it('useBoardLaneTransitions：租约滞留、pointer/zoom 宽限、双向单段微光与 chained 接管零幽灵', async () => {
    vi.useFakeTimers();
    let latest!: EffectiveBoardResult;

    function Harness({
      auth,
      composerOwnerSessionId,
      zoomSessionId,
    }: {
      auth: AuthoritativeBoardColumns;
      composerOwnerSessionId: string | null;
      zoomSessionId: string | null;
    }): null {
      latest = useBoardLaneTransitions(auth, { composerOwnerSessionId, zoomSessionId });
      return null;
    }

    const s1Run = mockMeta('s1', { status: 'running' });
    const s1Done = mockMeta('s1', { status: 'idle', completedAt: 5000 });
    const s2Run = mockMeta('s2', { status: 'running' });
    const s2Done = mockMeta('s2', { status: 'idle', completedAt: 6000 });

    const { root } = await mount(
      <Harness
        auth={{ inbox: [], interrupted: [], running: [s1Run, s2Run], doneAll: [] }}
        composerOwnerSessionId={null}
        zoomSessionId="s2"
      />,
    );

    // s1 拿 pointer 租约，s2 持有 zoom 租约；两者同时完成 → 均原地滞留在 running，无幽灵拷贝
    act(() => {
      latest.acquireCardLease('s1', 'pointer');
    });
    await act(async () => {
      root.render(
        <Harness
          auth={{ inbox: [], interrupted: [], running: [], doneAll: [s1Done, s2Done] }}
          composerOwnerSessionId={null}
          zoomSessionId="s2"
        />,
      );
    });
    expect(latest.heldIds.has('s1')).toBe(true);
    expect(latest.heldIds.has('s2')).toBe(true);
    expect(latest.running.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(latest.done).toEqual([]);
    expect(latest.doneAll.map((s) => s.id)).toEqual(['s1', 's2']);

    // 关闭 s2 zoom → 400ms 宽限期后落地右区并亮起 arrivingRight，800ms 后清除
    await act(async () => {
      root.render(
        <Harness
          auth={{ inbox: [], interrupted: [], running: [], doneAll: [s1Done, s2Done] }}
          composerOwnerSessionId={null}
          zoomSessionId={null}
        />,
      );
    });
    expect(latest.heldIds.has('s2')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(HOLD_GRACE_ZOOM_MS);
    });
    expect(latest.heldIds.has('s2')).toBe(false);
    expect(latest.done.map((s) => s.id)).toEqual(['s2']);
    expect(latest.arrivingRight.has('s2')).toBe(true);

    // pointer 释放后宽限内重悬停取消释放；再次释放满 700ms 落地
    act(() => {
      latest.releaseCardLease('s1', 'pointer');
    });
    await act(async () => {
      vi.advanceTimersByTime(HOLD_GRACE_POINTER_MS - 100);
      latest.acquireCardLease('s1', 'pointer');
      vi.advanceTimersByTime(200);
    });
    expect(latest.heldIds.has('s1')).toBe(true);

    // 若在滞留期间 s1 被 chained 接管（离开权威展示集）→ 立即清除滞留与微光，绝无幽灵
    await act(async () => {
      root.render(
        <Harness
          auth={{ inbox: [], interrupted: [], running: [], doneAll: [s2Done] }}
          composerOwnerSessionId={null}
          zoomSessionId={null}
        />,
      );
    });
    expect(latest.heldIds.has('s1')).toBe(false);
    expect(latest.running).toEqual([]);
    expect(latest.arrivingRight.has('s1')).toBe(false);

    // s2 从右区重回左区（running）→ 触发 arrivingLeft，800ms 后清除
    await act(async () => {
      root.render(
        <Harness
          auth={{ inbox: [], interrupted: [], running: [s2Run], doneAll: [] }}
          composerOwnerSessionId={null}
          zoomSessionId={null}
        />,
      );
    });
    expect(latest.arrivingLeft.has('s2')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(ARRIVAL_SHIMMER_MS);
    });
    expect(latest.arrivingLeft.has('s2')).toBe(false);
  });

  it('useViewportHydration：遵守 LIVE_MAX_PINNED_CARDS(6) 与字节预算帽，离屏宽限回收并在 unmount 清零全部 pin', async () => {
    vi.useFakeTimers();
    type IoInstance = { cb: IntersectionObserverCallback; observed: Set<Element> };
    const ioInstances: IoInstance[] = [];
    const OriginalIO = globalThis.IntersectionObserver;

    class MockIO implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin = '180px 0px';
      readonly thresholds = [0.01];
      private readonly rec: IoInstance;
      constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        this.root = init?.root ?? null;
        this.rec = { cb, observed: new Set() };
        ioInstances.push(this.rec);
      }
      observe(target: Element): void {
        this.rec.observed.add(target);
      }
      unobserve(target: Element): void {
        this.rec.observed.delete(target);
      }
      disconnect(): void {
        this.rec.observed.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

    try {
      const hydrateSpy = vi.fn();
      const ids = Array.from({ length: 8 }, (_, i) => `c-${i + 1}`);
      const sessions = ids.map((id) => mockMeta(id));
      const ui: Record<string, SessionUiState> = {};
      for (const id of ids) {
        ui[id] = makeUi([], { hydrated: false });
      }
      useChatStore.setState({
        sessions,
        ui,
        hydrateSession: hydrateSpy,
      });

      const candidates: LiveHydrationCandidate[] = ids.map((id, i) => ({
        id,
        updatedAt: 1000 + i,
        pane: 'left',
        priority: i,
      }));

      function HydrationHarness({
        owner,
        cands,
      }: {
        owner: string | null;
        cands: LiveHydrationCandidate[];
      }): JSX.Element {
        const leftRef = useRef<HTMLDivElement | null>(null);
        const rightRef = useRef<HTMLDivElement | null>(null);
        const { registerCardElement } = useViewportHydration({
          enabled: true,
          leftRootRef: leftRef,
          rightRootRef: rightRef,
          candidates: cands,
          composerOwnerSessionId: owner,
        });
        return (
          <div ref={leftRef}>
            {ids.map((id) => (
              <div
                key={id}
                data-mc-card={id}
                ref={(node) => registerCardElement(id, 'left', node)}
              />
            ))}
            <div ref={rightRef} />
          </div>
        );
      }

      const { container, root } = await mount(<HydrationHarness owner="c-8" cands={candidates} />);
      const leftObs = ioInstances[0]!;
      const domCards = Array.from(container.querySelectorAll<HTMLElement>('[data-mc-card]'));

      // 8 张全部进入视口：严格最多 pin 6 张，且 composerOwner('c-8') 优先入选
      await act(async () => {
        leftObs.cb(
          domCards.map(
            (target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry,
          ),
          leftObs as unknown as IntersectionObserver,
        );
      });

      expect(pinnedHistories.size).toBe(LIVE_MAX_PINNED_CARDS);
      expect(pinnedHistories.has('c-8')).toBe(true);
      expect(pinnedHistories.has('c-1')).toBe(true);
      expect(pinnedHistories.has('c-6')).toBe(false);
      expect(pinnedHistories.has('c-7')).toBe(false);
      expect(hydrateSpy).toHaveBeenCalledTimes(LIVE_MAX_PINNED_CARDS);

      // c-1 离屏 1200ms 宽限期后取消 pin（替补 c-6 顺位顶上）
      await act(async () => {
        leftObs.cb(
          [{ target: domCards[0]!, isIntersecting: false }] as unknown as IntersectionObserverEntry[],
          leftObs as unknown as IntersectionObserver,
        );
        vi.advanceTimersByTime(OFFSCREEN_UNPIN_GRACE_MS - 1);
      });
      expect(pinnedHistories.has('c-1')).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(pinnedHistories.has('c-1')).toBe(false);
      expect(pinnedHistories.has('c-6')).toBe(true);

      // 字节预算帽测试：注入超 16MiB 历史后，新未水合卡不再无限放行
      const bigText = 'x'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 1024);
      await act(async () => {
        useChatStore.setState((s) => ({
          ui: {
            ...s.ui,
            'c-8': makeUi([textMsg('big', 1, bigText)], { hydrated: true }),
          },
        }));
      });

      // c-1 重新回到视口（由于离屏时已清理 hydratedGenRef，应允许再次协调/补水合或受预算控制）
      hydrateSpy.mockClear();
      await act(async () => {
        leftObs.cb(
          [{ target: domCards[0]!, isIntersecting: true }] as unknown as IntersectionObserverEntry[],
          leftObs as unknown as IntersectionObserver,
        );
        // 触发 candidates 引用变更以进入预算重算
        root.render(<HydrationHarness owner="c-8" cands={[...candidates]} />);
      });
      // 超预算后连最高优先级 re-enter 的未水合卡 c-1 也不被额外 pin/水合
      expect(pinnedHistories.has('c-1')).toBe(false);
      expect(hydrateSpy).not.toHaveBeenCalledWith('c-1');
      expect(hydrateSpy).not.toHaveBeenCalledWith('c-7');

      // 组件卸载时彻底归零所有 pin 引用计数
      await act(async () => {
        root.unmount();
      });
      roots.pop();
      expect(pinnedHistories.size).toBe(0);
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
    }
  });

  it('实况流内点击路由：PlanDocCard 走内置弹窗，EditCard / ReviewCard / FileChip / MdLink 先切入会话再预览', async () => {
    const selectSpy = vi.fn();
    const revealSpy = vi.fn();
    const changePreviewSpy = vi.fn();
    const filePreviewSpy = vi.fn().mockResolvedValue({ ok: true, path: '/mock/ws/src/chip.ts' });

    const planMsg = textMsg('m-plan', 1, '# 实施计划\n\n- 步骤一', { planDoc: true });
    const editMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm-edit',
      turnId: 1,
      toolCallId: 'call-edit',
      title: '编辑 app.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      locations: ['src/app.ts'],
      createdAt: 102,
    };
    const reviewMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm-rev',
      turnId: 1,
      toolCallId: 'call-rev',
      title: '代码评审',
      toolKind: 'review',
      toolName: 'review',
      status: 'completed',
      content: {
        findings: {
          items: [
            {
              file: 'src/review.ts',
              line: 42,
              verdict: 'CONFIRMED',
              summary: 'Null check missing',
              failureScenario: 'Throws on empty payload',
            },
          ],
        },
      },
      createdAt: 103,
    };
    const fileMsg = textMsg(
      'm-files',
      1,
      '请看 `src/chip.ts` 以及 [linked.ts](file:///mock/ws/src/linked.ts)',
    );

    useChatStore.setState({
      activeSessionId: null,
      sessions: [mockMeta('s-route', { status: 'idle', completedAt: 2000, cwd: '/mock/ws', chatMode: 'work' })],
      ui: {
        's-route': makeUi([planMsg, editMsg, reviewMsg, fileMsg]),
      },
      selectSession: selectSpy,
      requestSidebarReveal: revealSpy,
      requestChangePreview: changePreviewSpy,
      requestFilePreview: filePreviewSpy,
    });

    const { container } = await mount(<MissionControl />);
    const card = container.querySelector<HTMLElement>('[data-mc-card="s-route"]')!;
    expect(card).not.toBeNull();

    // 1. 点击 PlanDocCard（无右侧栏宿主时自动开内置弹窗，不调 selectSession）
    const planTitleNode = Array.from(card.querySelectorAll('span')).find(
      (s) => s.textContent?.trim() === 'Plan',
    )!;
    expect(planTitleNode).toBeDefined();
    await act(async () => {
      planTitleNode.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(selectSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('步骤一');

    // 2. 点击 EditCard → 先切会话再打开变更预览
    const editBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('app.ts'),
    )!;
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn.click();
    });
    expect(selectSpy).toHaveBeenCalledWith('s-route');
    expect(revealSpy).toHaveBeenCalledWith('s-route');
    expect(changePreviewSpy).toHaveBeenCalledWith('s-route', 'src/app.ts');

    // 3. 点击 ReviewCard finding → 先切会话再打开变更定位
    selectSpy.mockClear();
    revealSpy.mockClear();
    changePreviewSpy.mockClear();
    const reviewFindingBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('src/review.ts:42'),
    )!;
    expect(reviewFindingBtn).toBeDefined();
    await act(async () => {
      reviewFindingBtn.click();
    });
    expect(selectSpy).toHaveBeenCalledWith('s-route');
    expect(revealSpy).toHaveBeenCalledWith('s-route');
    expect(changePreviewSpy).toHaveBeenCalledWith('s-route', 'src/review.ts', 42);

    // 4. 点击行内 FileChip → 先切会话再打开文件预览
    selectSpy.mockClear();
    revealSpy.mockClear();
    filePreviewSpy.mockClear();
    const chipBtn = Array.from(card.querySelectorAll<HTMLButtonElement>('button.file-chip')).find((b) =>
      b.textContent?.includes('src/chip.ts'),
    )!;
    expect(chipBtn).toBeDefined();
    await act(async () => {
      chipBtn.click();
      await Promise.resolve();
    });
    expect(selectSpy).toHaveBeenCalledWith('s-route');
    expect(revealSpy).toHaveBeenCalledWith('s-route');
    expect(filePreviewSpy).toHaveBeenCalledWith('s-route', 'src/chip.ts', undefined);

    // 5. 点击 MdLink 本地文件链接 → 先切会话再打开文件预览
    selectSpy.mockClear();
    revealSpy.mockClear();
    filePreviewSpy.mockClear();
    const mdAnchor = Array.from(card.querySelectorAll<HTMLAnchorElement>('a')).find((a) =>
      a.textContent?.includes('linked.ts'),
    )!;
    expect(mdAnchor).toBeDefined();
    await act(async () => {
      mdAnchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(selectSpy).toHaveBeenCalledWith('s-route');
    expect(revealSpy).toHaveBeenCalledWith('s-route');
    expect(filePreviewSpy).toHaveBeenCalledWith('s-route', '/mock/ws/src/linked.ts', undefined);
  });

  it('R1/O1/R6: SessionCard 与 LiveSessionCard 卸载/禁用聚焦控件时释放租约，未读圆点用 unreadDoneTitle', async () => {
    vi.useFakeTimers();
    const acquireSpy = vi.fn();
    const releaseSpy = vi.fn();
    const sCard = mockMeta('s-lease-sum', { status: 'idle', unread: true, completedAt: 5000 });
    const sLive = mockMeta('s-lease-live', { status: 'running' });

    useChatStore.setState({
      sessions: [sCard, sLive],
      ui: {
        's-lease-sum': makeUi(),
        's-lease-live': makeUi(),
      },
      cancelling: { 's-lease-live': false },
    });

    // 1. SessionCard：pointer + focus 租约在卸载时归还，且 unread 圆点文案为 unreadDoneTitle
    const mountedSum = await mount(
      <SessionCard
        meta={sCard}
        column="done"
        selected={false}
        hydrate
        onLeaseAcquire={acquireSpy}
        onLeaseRelease={releaseSpy}
      />,
    );
    const sumEl = mountedSum.container.querySelector<HTMLElement>('[data-mc-card="s-lease-sum"]')!;
    const unreadDot = sumEl.querySelector<HTMLElement>('span.bg-accent')!;
    unreadDot.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 8, height: 8, right: 8, bottom: 8, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    await act(async () => {
      sumEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      unreadDot.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 4, clientY: 4 }));
      vi.advanceTimersByTime(450);
    });
    expect(document.body.textContent).toContain('任务已完成，未查看');
    expect(document.body.textContent).not.toContain('仅未读');

    const cardBtn = sumEl.querySelector('button')!;
    await act(async () => {
      cardBtn.focus();
    });
    expect(acquireSpy).toHaveBeenCalledWith('pointer');
    expect(acquireSpy).toHaveBeenCalledWith('focus');

    await act(async () => {
      mountedSum.root.unmount();
    });
    roots.pop();
    expect(releaseSpy).toHaveBeenCalledWith('pointer');
    expect(releaseSpy).toHaveBeenCalledWith('focus');

    // 2. LiveSessionCard：当聚焦按钮因状态转 disabled 而未派发 blur 时，提交后立即释放 focus 租约
    acquireSpy.mockClear();
    releaseSpy.mockClear();
    await mount(
      <LiveSessionCard
        meta={sLive}
        column="running"
        selected={false}
        composerActive={false}
        onActivateComposer={vi.fn()}
        onCollapseComposer={vi.fn()}
        onOpenQuickZoom={vi.fn()}
        onNavigateToSession={vi.fn()}
        onLeaseAcquire={acquireSpy}
        onLeaseRelease={releaseSpy}
      />,
    );
    const stopBtn = document.body.querySelector<HTMLButtonElement>('[data-mc-card="s-lease-live"] button[aria-label="停止"]')!;
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn.focus();
    });
    expect(acquireSpy).toHaveBeenCalledWith('focus');

    await act(async () => {
      useChatStore.setState({ cancelling: { 's-lease-live': true } });
    });
    expect(releaseSpy).toHaveBeenCalledWith('focus');
    vi.useRealTimers();
  });

  it('R3/R5: Quick Zoom 离场期保留内容体平滑退场，且头部列识别计入在途与后台态', async () => {
    vi.useFakeTimers();
    const sZoom = mockMeta('s-zoom-r3', { status: 'idle', completedAt: 5000, title: '后台跑任务' });
    useChatStore.setState({
      sessions: [sZoom],
      sending: { 's-zoom-r3': true },
      ui: { 's-zoom-r3': makeUi() },
    });

    await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const zoomBtn = document.body.querySelector<HTMLButtonElement>('[data-mc-card="s-zoom-r3"] button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn.click();
    });

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const surface = windowRoot.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    expect(surface.textContent).toContain('后台跑任务');
    // R5: sending=true 时识别为 running（而非 done 的「已完成」）
    expect(surface.textContent).toContain('正在启动');
    expect(surface.textContent).not.toContain('已完成');

    // Escape 关闭后，动画期内仍保留内容体，超时后完整卸载
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(windowRoot.querySelector('[data-layer-source="mission.quickZoom"]')?.textContent).toContain('后台跑任务');

    await act(async () => {
      vi.advanceTimersByTime(resolveMotionMs(MOTION_MODAL, 200) + 60);
    });
    expect(windowRoot.querySelector('[data-layer-source="mission.quickZoom"]')).toBeNull();
    vi.useRealTimers();
  });

  it('R4/K7: 交互按钮与打开菜单拦截看板裸键 Enter/j，且 s 键可重聚焦已展开的实况输入框', async () => {
    const selectSpy = vi.fn();
    useChatStore.setState({
      sessions: [mockMeta('s-kbd-live', { status: 'running' })],
      ui: { 's-kbd-live': makeUi() },
      selectSession: selectSpy,
    });

    const anchorEl = document.createElement('button');
    document.body.appendChild(anchorEl);
    const { container, root } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    // 选中唯一卡片
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
    });

    // K7: 首次按 s 展开并聚焦输入框；失焦后再次按 s 重新聚焦到 [data-composer-input]
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
    });
    const composerInput = container.querySelector<HTMLElement>('[data-mc-card="s-kbd-live"] [data-composer-input]')!;
    expect(composerInput).not.toBeNull();
    expect(document.activeElement).toBe(composerInput);

    // R4: 在卡片详情按钮上按 Enter，不得走看板选中导航；焦点仍在该按钮上直接按 s 必须重聚焦回 [data-composer-input]
    const detailBtn = container.querySelector<HTMLButtonElement>('[data-mc-card="s-kbd-live"] button[aria-label="查看完整对话"]')!;
    await act(async () => {
      detailBtn.focus();
      detailBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(selectSpy).not.toHaveBeenCalled();

    const sFromBtn = new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true });
    await act(async () => {
      detailBtn.dispatchEvent(sFromBtn);
    });
    expect(sFromBtn.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(composerInput);

    // 输入框内部按 s 不得拦截输入；顶栏按钮上按 s 不得越界聚焦卡片输入框
    const sInEditor = new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true });
    await act(async () => {
      composerInput.dispatchEvent(sInEditor);
    });
    expect(sInEditor.defaultPrevented).toBe(false);

    const unreadOnlyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.getAttribute('aria-pressed') !== null && !b.closest('[data-mc-card]'),
    )!;
    expect(unreadOnlyBtn).toBeDefined();
    await act(async () => {
      unreadOnlyBtn.focus();
      unreadOnlyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(unreadOnlyBtn);

    // R4: 有 PopoverSurface 打开时屏蔽 Enter 导航
    composerInput.blur();
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <MissionControl />
          <PopoverSurface open anchorRef={{ current: anchorEl }} source="test.mc.r4">
            <div>menu</div>
          </PopoverSurface>
        </>,
      );
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(selectSpy).not.toHaveBeenCalled();
    anchorEl.remove();
  });
});
