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
import { DEFAULT_SESSION_LINK_SETTINGS } from '@shared/sessionLink';
import { makeSessionLinkMarker } from '@shared/sessionLinkChips';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import LayerRoot from '../../layers/LayerRoot';
import { reset as resetLayerStore } from '../../layers/layerStore';
import {
  applyEnvelope,
  applyEnvelopeBatch,
  applyRaceResultPatched,
  applySessionMessagesTruncated,
  useChatStore,
  type SessionUiState,
} from '../../store/chatStore';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { buildSessionDragPayload, SESSION_NODE_MIME } from '../../utils/sessionDrag';
import {
  evictSessionHistories,
  getHistoryPinCount,
  historyTouchedAt,
  pinnedHistories,
  resetQueueDispatchForTest,
  WARM_UP_DELAY,
} from '../../store/chatStoreRuntime';
import { useExecTranscriptStore } from '../../store/execTranscriptStore';
import {
  applyLiveTailOps,
  invalidateLiveTail,
  LIVE_TAIL_MAX_BYTES,
  LIVE_TAIL_MAX_CONCURRENCY,
  LIVE_TAIL_MAX_ENTRIES,
  patchLiveTailRaceResult,
  requestLiveTail,
  resetLiveTailStoreForTest,
  seedLiveTailFromMessages,
  setProtectedLiveTailIds,
  useLiveTailStore,
} from '../../store/chatStoreLiveTail';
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
  SCROLL_SETTLE_MS,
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
  const ORIGINAL_HYDRATE_SESSION = useChatStore.getState().hydrateSession;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    localStorage.setItem('cyberslots:mc-view', 'live');
    resetLayerStore();
    resetQueueDispatchForTest();
    resetLiveTailStoreForTest();
    resetPlanWorktreeIsolateCacheForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    useChatStore.setState({ hydrateSession: ORIGINAL_HYDRATE_SESSION });
    useToastStore.setState({ active: null });
    useExecTranscriptStore.setState({ target: null });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollTo = vi.fn();

    window.cyberslots = new Proxy(
      {
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        sessionMessagesTail: vi.fn().mockResolvedValue({
          messages: [],
          omittedTurns: 0,
          hasEarlier: false,
          complete: true,
        }),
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
      homeView: 'dashboard',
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
    expect(card.querySelector<HTMLElement>('[data-mc-stream-frame]')!.className).toContain('min-h-[72px]');

    // 滚动容器绝不带 data-chat-scroll（隔离 ChatView Esc 乒乓），且网格实况卡不挂 overscroll-contain 以免阻断看板滚轮链
    expect(card.querySelector('[data-chat-scroll]')).toBeNull();
    const cardScroller = card.querySelector<HTMLElement>('.scroll-quiet');
    expect(cardScroller).not.toBeNull();
    expect(cardScroller!.className).not.toContain('overscroll-contain');
    const replyBtn = card.querySelector<HTMLButtonElement>('button[aria-label="回复或追问"]');
    expect(replyBtn?.className).not.toContain('backdrop-blur');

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

    // 点击省略轮次提示在卡片内原地续加载更早轮次（不弹 Quick Zoom，不切走 activeSessionId）
    await act(async () => {
      omittedHint!.click();
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(selectSpy).not.toHaveBeenCalled();
    expect(card.textContent).toContain('第一轮提问');
    expect(card.textContent).toContain('第二轮回答');

    // 点击卡片右上 [放大视图] 按钮仍可打开 Quick Zoom（仍不切走 activeSessionId）
    const zoomBtn = card.querySelector<HTMLButtonElement>('button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn.click();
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
      <SessionStreamBody surface="mission-card" sessionId="s-memo" messages={stableMsgs} maxTurns={2} emptyText="a" />,
    );
    expect(sliceSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <SessionStreamBody surface="mission-card" sessionId="s-memo" messages={stableMsgs} maxTurns={2} emptyText="b" />,
      );
    });
    expect(sliceSpy).toHaveBeenCalledTimes(1);

    const nextMsgs = [...stableMsgs, userMsg('u4', 4, 'turn4')];
    await act(async () => {
      root.render(
        <SessionStreamBody surface="mission-card" sessionId="s-memo" messages={nextMsgs} maxTurns={2} emptyText="b" />,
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

    // 实况网格卡片内直接拉取 PermissionSheet（mission-card 紧凑模式），且实况视图本身已持有 1 份视口 pin
    const gridCard = container.querySelector('[data-mc-card="s-zoom"]')!;
    const cardSheet = gridCard.querySelector('[data-permission-sheet="mission-card"]');
    expect(cardSheet).not.toBeNull();
    expect(gridCard.textContent).toContain('允许一次');
    expect(getHistoryPinCount('s-zoom')).toBe(1);

    // 点击 [⤢] 放大视图（引用计数升为 2）：底层网格卡让渡 PermissionSheet 给 Quick Zoom，全页保持单点作答框
    const zoomBtn = gridCard.querySelector<HTMLButtonElement>('button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn.click();
    });

    expect(useChatStore.getState().missionZoomSessionId).toBe('s-zoom');
    expect(pinnedHistories.has('s-zoom')).toBe(true);
    expect(getHistoryPinCount('s-zoom')).toBe(2);
    expect(gridCard.querySelector('[data-permission-sheet]')).toBeNull();

    const windowRoot = document.body.querySelector('[data-layer-root="window"]')!;
    const surface = windowRoot.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    expect(surface).not.toBeNull();
    expect(surface.getAttribute('data-layer-scope')).toBe('window');
    expect(surface.querySelector('.scroll-quiet')?.className).toContain('overscroll-contain');
    expect(surface.querySelector('[data-permission-sheet="chat"]')).not.toBeNull();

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

  it('Composer 展开的完成卡在宽限后迁出活跃区，计数归零且草稿保留', async () => {
    vi.useFakeTimers();
    const sessionId = 's-composer-done';
    useChatStore.setState({
      sessions: [mockMeta(sessionId, { status: 'running', title: '完成后自动迁移' })],
      ui: { [sessionId]: makeUi([]) },
      drafts: {},
      draftSegments: {},
    });

    const { container } = await mount(<MissionControl />);
    const board = container.querySelector('[data-mc-board]')!;
    const leftZone = board.children[0] as HTMLElement;
    const activeCount = (): string | undefined =>
      leftZone.firstElementChild?.querySelectorAll('span')[1]?.textContent?.trim();
    expect(activeCount()).toBe('1');

    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-mc-card="${sessionId}"] button[aria-label="回复或追问"]`)!.click();
    });
    expect(container.querySelector('[data-composer-embedded="mission-card"]')).not.toBeNull();
    const runningInput = container.querySelector<HTMLElement>('[data-composer-input]')!;
    expect(document.activeElement).toBe(runningInput);
    // 模拟在 running 卡里实时打字未发送（store.drafts 仍为空，仅在旧 Composer 卸载时 flush）
    await act(async () => {
      runningInput.textContent = '尚未发送的草稿';
      runningInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(useChatStore.getState().drafts[sessionId] ?? '').toBe('');

    await act(async () => {
      useChatStore.setState({
        sessions: [
          mockMeta(sessionId, {
            status: 'idle',
            completedAt: 5000,
            updatedAt: 5000,
            title: '完成后自动迁移',
          }),
        ],
      });
    });
    expect(board.querySelector(`[data-mc-running-grid] [data-mc-card="${sessionId}"]`)).not.toBeNull();
    expect(activeCount()).toBe('1');

    await act(async () => {
      vi.advanceTimersByTime(HOLD_GRACE_ZOOM_MS - 1);
    });
    expect(board.querySelector(`[data-mc-running-grid] [data-mc-card="${sessionId}"]`)).not.toBeNull();
    expect(activeCount()).toBe('1');

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(board.querySelector(`[data-mc-running-grid] [data-mc-card="${sessionId}"]`)).toBeNull();
    expect(board.querySelector(`[data-mc-done-grid] [data-mc-card="${sessionId}"]`)).not.toBeNull();
    expect(board.querySelectorAll(`[data-mc-card="${sessionId}"]`)).toHaveLength(1);
    expect(activeCount()).toBe('0');
    expect(container.querySelector('[data-composer-embedded="mission-card"]')).not.toBeNull();
    expect(useChatStore.getState().drafts[sessionId]).toBe('尚未发送的草稿');
    expect(
      board.querySelector<HTMLElement>(`[data-mc-done-grid] [data-mc-card="${sessionId}"] [data-composer-input]`)
        ?.textContent,
    ).toBe('尚未发送的草稿');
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

  it('useBoardLaneTransitions：Composer 完成后有界放行，宽限内回合重开取消旧释放定时器', async () => {
    vi.useFakeTimers();
    let latest!: EffectiveBoardResult;

    function Harness({ auth }: { auth: AuthoritativeBoardColumns }): null {
      latest = useBoardLaneTransitions(auth, { composerOwnerSessionId: 's1', zoomSessionId: null });
      return null;
    }

    const running = mockMeta('s1', { status: 'running' });
    const done = mockMeta('s1', { status: 'idle', completedAt: 5000 });
    const runningAuth = { inbox: [], interrupted: [], running: [running], doneAll: [] };
    const doneAuth = { inbox: [], interrupted: [], running: [], doneAll: [done] };
    const { root } = await mount(<Harness auth={runningAuth} />);

    await act(async () => {
      root.render(<Harness auth={doneAuth} />);
    });
    expect(latest.heldIds.has('s1')).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(HOLD_GRACE_ZOOM_MS - 200);
      root.render(<Harness auth={runningAuth} />);
      vi.advanceTimersByTime(HOLD_GRACE_ZOOM_MS);
    });
    await act(async () => {
      root.render(<Harness auth={doneAuth} />);
    });
    expect(latest.heldIds.has('s1')).toBe(true);
    expect(latest.running.map((s) => s.id)).toEqual(['s1']);

    await act(async () => {
      vi.advanceTimersByTime(HOLD_GRACE_ZOOM_MS - 1);
    });
    expect(latest.heldIds.has('s1')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(latest.heldIds.has('s1')).toBe(false);
    expect(latest.running).toEqual([]);
    expect(latest.done.map((s) => s.id)).toEqual(['s1']);
    expect(latest.arrivingRight.has('s1')).toBe(true);
  });

  it('useViewportHydration：遵守 LIVE_MAX_PINNED_CARDS(16) 与字节预算帽，离屏宽限回收、双区均衡与卸载防误删', async () => {
    vi.useFakeTimers();
    type IoInstance = { root: Element | Document | null; cb: IntersectionObserverCallback; observed: Set<Element> };
    const ioInstances: IoInstance[] = [];
    const OriginalIO = globalThis.IntersectionObserver;

    class MockIO implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin = '100px 0px';
      readonly thresholds = [0.01];
      private readonly rec: IoInstance;
      constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        this.root = init?.root ?? null;
        this.rec = { root: this.root, cb, observed: new Set() };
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
      const totalCards = LIVE_MAX_PINNED_CARDS + 2;
      const ownerId = `c-${totalCards}`;
      const replaceTargetId = `c-${LIVE_MAX_PINNED_CARDS}`;
      const overflowLastId = `c-${LIVE_MAX_PINNED_CARDS + 1}`;
      const ids = Array.from({ length: totalCards }, (_, i) => `c-${i + 1}`);
      const sessions = ids.map((id) => mockMeta(id));
      const ui: Record<string, SessionUiState> = {};
      for (const id of ids) {
        ui[id] = makeUi([], { hydrated: false });
      }
      // 模拟概览模式下遗留了大量未 pin 的可淘汰历史（> 24 MiB），不得误阻断当前实况视口水合
      const hugeIdleText = 'z'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 2048);
      sessions.push(mockMeta('c-idle-evictable'));
      ui['c-idle-evictable'] = makeUi([textMsg('ev-big', 1, hugeIdleText)], { hydrated: true });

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

      const { container, root } = await mount(<HydrationHarness owner={ownerId} cands={candidates} />);
      const leftObs = ioInstances[0]!;
      const domCards = Array.from(container.querySelectorAll<HTMLElement>('[data-mc-card]'));

      // 全部进入视口：严格最多 pin 16 张，且 composerOwner 优先入选（不受 c-idle-evictable 未 pin 字节拖累）
      await act(async () => {
        leftObs.cb(
          domCards.map(
            (target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry,
          ),
          leftObs as unknown as IntersectionObserver,
        );
      });

      expect(pinnedHistories.size).toBe(LIVE_MAX_PINNED_CARDS);
      expect(pinnedHistories.has(ownerId)).toBe(true);
      expect(pinnedHistories.has('c-1')).toBe(true);
      expect(pinnedHistories.has(replaceTargetId)).toBe(false);
      expect(pinnedHistories.has(overflowLastId)).toBe(false);
      expect(hydrateSpy).toHaveBeenCalledTimes(LIVE_MAX_PINNED_CARDS);

      // c-1 离屏时，在屏候补 replaceTargetId 立即接管 pin 名额（离屏宽限卡不挤占在屏新卡）
      await act(async () => {
        leftObs.cb(
          [{ target: domCards[0]!, isIntersecting: false }] as unknown as IntersectionObserverEntry[],
          leftObs as unknown as IntersectionObserver,
        );
      });
      expect(pinnedHistories.has('c-1')).toBe(false);
      expect(pinnedHistories.has(replaceTargetId)).toBe(true);

      // 宽限测试：当总可见未满上限时（只让 c-2 与 c-3 留屏外，剩余 < 16），离屏卡保留满 1200ms 才解 pin
      await act(async () => {
        leftObs.cb(
          domCards.slice(3).map(
            (target) => ({ target, isIntersecting: false }) as unknown as IntersectionObserverEntry,
          ),
          leftObs as unknown as IntersectionObserver,
        );
        vi.advanceTimersByTime(OFFSCREEN_UNPIN_GRACE_MS - 1);
      });
      expect(pinnedHistories.has('c-4')).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(pinnedHistories.has('c-4')).toBe(false);

      // 字节预算帽测试：注入超 LIVE_PIN_BUDGET_BYTES 的已 pin 历史后，新未水合卡不再无限放行
      const bigText = 'x'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 1024);
      await act(async () => {
        useChatStore.setState((s) => ({
          ui: {
            ...s.ui,
            [ownerId]: makeUi([textMsg('big', 1, bigText)], { hydrated: true }),
          },
        }));
      });

      // c-1 重新回到视口：受已 pin 字节帽控制不被额外 pin/水合
      hydrateSpy.mockClear();
      await act(async () => {
        leftObs.cb(
          [{ target: domCards[0]!, isIntersecting: true }] as unknown as IntersectionObserverEntry[],
          leftObs as unknown as IntersectionObserver,
        );
        root.render(<HydrationHarness owner={ownerId} cands={[...candidates]} />);
      });
      expect(pinnedHistories.has('c-1')).toBe(false);
      expect(hydrateSpy).not.toHaveBeenCalledWith('c-1');
      expect(hydrateSpy).not.toHaveBeenCalledWith(overflowLastId);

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

  it('useViewportHydration：左右双区交替水合不饿死右区滚动卡，且跨栏重挂载旧卸载不误退订新节点', async () => {
    type IoInstance = { root: Element | Document | null; cb: IntersectionObserverCallback; observed: Set<Element> };
    const ioInstances: IoInstance[] = [];
    const OriginalIO = globalThis.IntersectionObserver;

    class MockIO implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin = '100px 0px';
      readonly thresholds = [0.01];
      private readonly rec: IoInstance;
      constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        this.root = init?.root ?? null;
        this.rec = { root: this.root, cb, observed: new Set() };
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
      const leftIds = Array.from({ length: 12 }, (_, i) => `l-${i + 1}`);
      const rightIds = Array.from({ length: 12 }, (_, i) => `r-${i + 1}`);
      const allIds = [...leftIds, ...rightIds];
      const ui: Record<string, SessionUiState> = {};
      for (const id of allIds) {
        ui[id] = makeUi([], { hydrated: false });
      }
      useChatStore.setState({
        sessions: allIds.map((id) => mockMeta(id)),
        ui,
        hydrateSession: hydrateSpy,
      });

      const candidates: LiveHydrationCandidate[] = [
        ...leftIds.map((id, i) => ({ id, updatedAt: 1000, pane: 'left' as const, priority: i })),
        ...rightIds.map((id, i) => ({ id, updatedAt: 1000, pane: 'right' as const, priority: 100 + i })),
      ];

      let regFn!: ReturnType<typeof useViewportHydration>['registerCardElement'];
      function DualPaneHarness(): JSX.Element {
        const leftRef = useRef<HTMLDivElement | null>(null);
        const rightRef = useRef<HTMLDivElement | null>(null);
        const { registerCardElement } = useViewportHydration({
          enabled: true,
          leftRootRef: leftRef,
          rightRootRef: rightRef,
          candidates,
          composerOwnerSessionId: null,
        });
        regFn = registerCardElement;
        return (
          <>
            <div ref={leftRef} data-pane="left">
              {leftIds.map((id) => (
                <div key={id} data-mc-card={id} ref={(node) => registerCardElement(id, 'left', node)} />
              ))}
            </div>
            <div ref={rightRef} data-pane="right">
              {rightIds.map((id) => (
                <div key={id} data-mc-card={id} ref={(node) => registerCardElement(id, 'right', node)} />
              ))}
            </div>
          </>
        );
      }

      const { container } = await mount(<DualPaneHarness />);
      const leftObs = ioInstances[0]!;
      const rightObs = ioInstances[1]!;

      const leftCards = Array.from(container.querySelectorAll<HTMLElement>('[data-pane="left"] [data-mc-card]'));
      const rightCards = Array.from(container.querySelectorAll<HTMLElement>('[data-pane="right"] [data-mc-card]'));

      // 左区 12 张与右区 12 张同时在视口内（合计 24 > 16）：交替配额下各水合 8 张，右区绝不被左区饿死
      await act(async () => {
        leftObs.cb(
          leftCards.map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry),
          leftObs as unknown as IntersectionObserver,
        );
        rightObs.cb(
          rightCards.map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry),
          rightObs as unknown as IntersectionObserver,
        );
      });

      const hydratedLeft = leftIds.filter((id) => pinnedHistories.has(id));
      const hydratedRight = rightIds.filter((id) => pinnedHistories.has(id));
      expect(hydratedLeft.length).toBe(8);
      expect(hydratedRight.length).toBe(8);
      expect(hydrateSpy).toHaveBeenCalledWith('r-1');
      expect(hydrateSpy).toHaveBeenCalledWith('r-8');

      // 跨栏迁移竞态保护：新节点已登记在 right 后，旧节点在 left 晚到的 ref(null, oldEl) 不得误删新节点观测
      const oldEl = leftCards[0]!;
      const newRightEl = document.createElement('div');
      newRightEl.dataset.mcCard = 'l-1';
      regFn('l-1', 'right', newRightEl);
      regFn('l-1', 'left', null, oldEl);
      expect(rightObs.observed.has(newRightEl)).toBe(true);
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
    }
  });

  it('LiveSessionCard 在未水合/加载失败时展示加载中或报错，而非误导性空白「暂无消息流」', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s-loading', { status: 'idle', completedAt: 5000 }),
        mockMeta('s-err', { status: 'idle', completedAt: 4000 }),
      ],
      ui: {
        's-loading': makeUi([], { hydrated: false }),
        's-err': makeUi([], { hydrated: false, hydrateError: '读取历史失败' }),
      },
    });

    const { container } = await mount(
      <>
        <LiveSessionCard
          meta={mockMeta('s-loading', { status: 'idle', completedAt: 5000 })}
          column="done"
          selected={false}
          composerActive={false}
          onActivateComposer={vi.fn()}
          onCollapseComposer={vi.fn()}
          onOpenQuickZoom={vi.fn()}
          onNavigateToSession={vi.fn()}
        />
        <LiveSessionCard
          meta={mockMeta('s-err', { status: 'idle', completedAt: 4000 })}
          column="done"
          selected={false}
          composerActive={false}
          onActivateComposer={vi.fn()}
          onCollapseComposer={vi.fn()}
          onOpenQuickZoom={vi.fn()}
          onNavigateToSession={vi.fn()}
        />
      </>,
    );

    const loadingCard = container.querySelector('[data-mc-card="s-loading"]')!;
    const errCard = container.querySelector('[data-mc-card="s-err"]')!;
    expect(loadingCard.textContent).toContain('加载中…');
    expect(loadingCard.textContent).not.toContain('暂无消息流');
    expect(errCard.textContent).toContain('读取历史失败');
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
    expect(stopBtn.className).toContain('h-6');
    expect(stopBtn.className).toContain('w-6');
    expect(stopBtn.className).toContain('hover:text-err');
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

  it('F1: interrupted SessionCard & LiveSessionCard expand ⟦SL:id⟧ markers and standalone sessionLinks without raw marker leakage', async () => {
    const marker = makeSessionLinkMarker('sl_mc_1');
    const links = [
      { id: 'sl_mc_1', targetSessionId: 's_other', targetTitle: 'Auth Repo', mode: 'read' as const, readScope: 'recent_3' as const },
    ];
    const sInt = mockMeta('s-int-sl', {
      status: 'idle',
      title: 'Interrupted Link Card',
      interrupted: { at: 5000 },
    });
    const sIntEmpty = mockMeta('s-int-sl-empty', {
      status: 'idle',
      title: 'Interrupted Standalone Link Card',
      interrupted: { at: 5000 },
    });
    useChatStore.setState({
      sessions: [sInt, sIntEmpty],
      ui: {
        's-int-sl': makeUi([
          {
            kind: 'user',
            id: 'u-int-1',
            turnId: 1,
            text: `Compare ${marker} with diff`,
            sessionLinks: links,
            createdAt: 1000,
          },
        ]),
        's-int-sl-empty': makeUi([
          {
            kind: 'user',
            id: 'u-int-2',
            turnId: 1,
            text: '',
            sessionLinks: links,
            createdAt: 1000,
          },
        ]),
      },
    });

    await mount(
      <>
        <SessionCard meta={sInt} column="interrupted" selected={false} hydrate={true} />
        <SessionCard meta={sIntEmpty} column="interrupted" selected={false} hydrate={true} />
        <LiveSessionCard
          meta={sInt}
          column="interrupted"
          selected={false}
          composerActive={false}
          onActivateComposer={vi.fn()}
          onCollapseComposer={vi.fn()}
          onOpenQuickZoom={vi.fn()}
          onNavigateToSession={vi.fn()}
        />
      </>,
    );

    const card1 = document.body.querySelector<HTMLElement>('[data-mc-card="s-int-sl"]')!;
    const card2 = document.body.querySelector<HTMLElement>('[data-mc-card="s-int-sl-empty"]')!;
    expect(card1.textContent).toContain('Compare [📖 Auth Repo] with diff');
    expect(card1.textContent).not.toContain('⟦SL:');
    expect(card2.textContent).toMatch(/📖\s*Auth Repo/);
    expect(card2.textContent).not.toContain('⟦SL:');
    const liveCards = document.body.querySelectorAll<HTMLElement>('[data-mc-card="s-int-sl"]');
    expect(liveCards[1]?.textContent).toContain('Compare [📖 Auth Repo] with diff');
    expect(liveCards[1]?.textContent).not.toContain('⟦SL:');
  });

  it('LiveSessionCard 收起卡内输入框时一律完整收起（含 sessionLink 草稿也不缩为小输入条），仅收起态主动拖入才弹出 SessionLinkCardBar', async () => {
    localStorage.setItem('cyberslots:mc-view', 'live');
    const sHost = mockMeta('s-sl-host', { status: 'running', title: 'Host Card', cwd: '/ws/same' });
    const sOther = mockMeta('s-sl-other', { status: 'idle', title: 'Other Card', cwd: '/ws/same' });
    useChatStore.setState({
      sessions: [sHost, sOther],
      ui: {
        's-sl-host': makeUi([]),
        's-sl-other': makeUi([]),
      },
    });
    useSessionLinkStore.setState({
      settings: { ...DEFAULT_SESSION_LINK_SETTINGS, enabled: true },
      drafts: {
        's-sl-host': [
          {
            id: 'sl_collapse_1',
            targetSessionId: 's-sl-other',
            targetTitle: 'Other Card',
            mode: 'read',
            readScope: 'recent_3',
          },
        ],
      },
    });

    const { container } = await mount(<MissionControl />);
    const hostCard = (): HTMLElement => container.querySelector<HTMLElement>('[data-mc-card="s-sl-host"]')!;

    // 初次渲染即带 sessionLink 草稿时保持收起态，不主动弹出迷你输入条，并点亮草稿金点
    expect(hostCard().querySelector('[data-sessionlink-card-bar]')).toBeNull();
    expect(hostCard().querySelector('[data-composer-embedded]')).toBeNull();
    expect(hostCard().querySelector('[data-mc-draft-dot]')).not.toBeNull();

    // 展开卡内 Composer 后点击「收起输入框」→ 一律收起，不缩成 SessionLinkCardBar，且草稿仍在 store
    await act(async () => {
      hostCard().querySelector<HTMLButtonElement>('button[aria-label="回复或追问"]')!.click();
    });
    expect(hostCard().querySelector('[data-composer-embedded="mission-card"]')).not.toBeNull();

    await act(async () => {
      hostCard().querySelector<HTMLButtonElement>('button[aria-label="收起输入框"]')!.click();
    });
    expect(hostCard().querySelector('[data-composer-embedded]')).toBeNull();
    expect(hostCard().querySelector('[data-sessionlink-card-bar]')).toBeNull();
    expect(useSessionLinkStore.getState().getDraftLinks('s-sl-host')).toHaveLength(1);
    expect(hostCard().querySelector('[data-mc-draft-dot]')).not.toBeNull();

    // 收起态主动从另一张卡拖入 session → 允许弹出 SessionLinkCardBar；随后点开 Composer 再收起时仍彻底收起
    const dragPayload = JSON.stringify(buildSessionDragPayload(sOther, sOther.title, 'mission-card'));
    await act(async () => {
      const dropEv = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
      Object.defineProperty(dropEv, 'dataTransfer', {
        value: {
          types: [SESSION_NODE_MIME],
          getData: (mime: string) => (mime === SESSION_NODE_MIME ? dragPayload : ''),
          dropEffect: 'copy',
        },
      });
      hostCard().dispatchEvent(dropEv);
    });
    expect(hostCard().querySelector('[data-sessionlink-card-bar]')).not.toBeNull();

    await act(async () => {
      hostCard().querySelector<HTMLButtonElement>('button[aria-label="回复或追问"]')!.click();
    });
    expect(hostCard().querySelector('[data-composer-embedded="mission-card"]')).not.toBeNull();
    expect(hostCard().querySelector('[data-sessionlink-card-bar]')).toBeNull();

    await act(async () => {
      hostCard().querySelector<HTMLButtonElement>('button[aria-label="收起输入框"]')!.click();
    });
    expect(hostCard().querySelector('[data-composer-embedded]')).toBeNull();
    expect(hostCard().querySelector('[data-sessionlink-card-bar]')).toBeNull();

    useSessionLinkStore.setState({ drafts: {} });
  });

  it('LiveSessionCard 与 SessionCard 对齐统一卡头设计：12px 上/侧内边距、状态与相对时间留驻首行、操作钮收于右上悬浮胶囊', async () => {
    const sDone = mockMeta('s-hdr-align', {
      status: 'idle',
      unread: true,
      completedAt: Date.now() - 13 * 60_000,
      updatedAt: Date.now() - 13 * 60_000,
      cwd: '/mock/ws/alpha',
      title: '对齐测试卡',
    });
    useChatStore.setState({
      sessions: [sDone],
      ui: { 's-hdr-align': makeUi([]) },
    });

    const { container } = await mount(
      <LiveSessionCard
        meta={sDone}
        column="done"
        selected={false}
        composerActive={false}
        onActivateComposer={vi.fn()}
        onCollapseComposer={vi.fn()}
        onOpenQuickZoom={vi.fn()}
        onNavigateToSession={vi.fn()}
      />,
    );

    const card = container.querySelector<HTMLElement>('[data-mc-card="s-hdr-align"]')!;
    const header = card.firstElementChild as HTMLElement;
    expect(header.className).toContain('pt-3');
    expect(header.className).toContain('px-3');

    const row1 = header.firstElementChild as HTMLElement;
    expect(row1.className).toContain('gap-2');
    const unreadDot = row1.querySelector('[data-mc-unread-dot]')!;
    expect(unreadDot).not.toBeNull();
    const fadeCluster = unreadDot.closest('div.transition-opacity')!;
    expect(fadeCluster.className).toContain('group-hover:opacity-0');
    expect(fadeCluster.textContent).toContain('已完成');
    expect(fadeCluster.textContent).toContain('13');

    // 第二行仅承载 origin，不再重复落状态与时间
    const row2 = header.children[1] as HTMLElement;
    expect(row2.textContent).toContain('alpha');
    expect(row2.textContent).not.toContain('已完成');

    // 操作胶囊锚定右上角 right-2.5 top-2.5（与 SessionCard 同位），采用防误触 24px 按钮与 gap-1 间距；link 拖拽手柄收于胶囊首位与右侧按钮水平对齐、等距
    expect(row1.querySelector('[data-session-drag-handle]')).toBeNull();
    const navBtn = card.querySelector<HTMLButtonElement>('button[aria-label="查看完整对话"]')!;
    const actionPill = navBtn.closest('div.absolute')!;
    expect(actionPill.className).toContain('right-2.5');
    expect(actionPill.className).toContain('top-2.5');
    expect(actionPill.className).toContain('gap-1');
    expect(actionPill.className).toContain('items-center');
    const pillButtons = Array.from(actionPill.querySelectorAll('button'));
    expect(pillButtons.length).toBeGreaterThanOrEqual(2);
    expect(pillButtons[0]?.hasAttribute('data-session-drag-handle')).toBe(true);
    for (const btn of pillButtons) {
      expect(btn.className).toContain('h-6');
      expect(btn.className).toContain('w-6');
    }
  });

  it('QuickZoom 弹窗点击标题也能跳转到完整对话', async () => {
    const selectSpy = vi.fn();
    const revealSpy = vi.fn();
    const sZoomNav = mockMeta('s-zoom-title-nav', { status: 'idle', title: '弹窗标题跳转测试' });
    useChatStore.setState({
      sessions: [sZoomNav],
      missionZoomSessionId: 's-zoom-title-nav',
      ui: { 's-zoom-title-nav': makeUi([]) },
      selectSession: selectSpy,
      requestSidebarReveal: revealSpy,
    });

    await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const surface = document.body.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    const titleBtn = Array.from(surface.querySelectorAll('button')).find(
      (b) => b.textContent === '弹窗标题跳转测试',
    )!;
    expect(titleBtn).toBeDefined();

    await act(async () => {
      titleBtn.click();
    });
    expect(selectSpy).toHaveBeenCalledWith('s-zoom-title-nav');
    expect(revealSpy).toHaveBeenCalledWith('s-zoom-title-nav');
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
  });

  it('QuickZoom 弹窗中提问气泡滚出顶部视口时自动浮现 QuestionPin 并支持点击回跳（实况网格卡不挂 QuestionPin）', async () => {
    vi.useFakeTimers();
    const sPin = mockMeta('s-zoom-qpin', { status: 'idle', title: '弹窗提问浮现测试' });
    const pinMsgs: UnifiedMessage[] = [
      userMsg('u-zoom-pin', 1, '请问如何优化缓存命中率'),
      textMsg('a-zoom-pin', 1, '长回复内容'.repeat(40)),
      turnEndMsg('e-zoom-pin', 1),
    ];
    useChatStore.setState({
      sessions: [sPin],
      missionZoomSessionId: 's-zoom-qpin',
      ui: { 's-zoom-qpin': makeUi(pinMsgs) },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const surface = document.body.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    const scroller = surface.querySelector<HTMLElement>('.scroll-quiet')!;
    expect(scroller.className).toContain('relative');

    const msgNode = scroller.querySelector<HTMLElement>('[data-msg-id="u-zoom-pin"]')!;
    expect(msgNode).not.toBeNull();
    Object.defineProperty(msgNode, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgNode, 'offsetHeight', { value: 40, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    scroller.scrollTop = 200;
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(50);
    });

    const pinBtn = surface.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pinBtn).not.toBeNull();
    expect(pinBtn.textContent).toBe('请问如何优化缓存命中率');

    await act(async () => {
      pinBtn.click();
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });

    // 实况网格卡内不挂载 QuestionPin
    const cardScroller = container.querySelector<HTMLElement>('[data-mc-card="s-zoom-qpin"] .scroll-quiet');
    if (cardScroller) {
      const cardMsg = cardScroller.querySelector<HTMLElement>('[data-msg-id="u-zoom-pin"]');
      if (cardMsg) {
        Object.defineProperty(cardMsg, 'offsetTop', { value: 10, configurable: true });
        Object.defineProperty(cardMsg, 'offsetHeight', { value: 40, configurable: true });
      }
      cardScroller.scrollTop = 200;
      await act(async () => {
        cardScroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(50);
      });
      expect(container.querySelector('[data-mc-card="s-zoom-qpin"] button[title="回到这条提问"]')).toBeNull();
    }

    vi.useRealTimers();
  });

  it('QuickZoom 弹窗内点击 SessionLink 魔法贴时 SessionLinkPopover 必须精准锚定到该胶囊位置（而非右上角或卡片回退）', async () => {
    const sHost = mockMeta('s-zoom-sl', { status: 'running', title: '弹窗魔法贴锚定测试' });
    const sTarget = mockMeta('s-target-sl', { status: 'idle', completedAt: 5000, title: '目标对话' });
    const marker = makeSessionLinkMarker('sl_zoom_1');
    (window.cyberslots as unknown as Record<string, unknown>).sessionLinkOutline = vi.fn().mockResolvedValue({
      sessionId: 's-target-sl',
      title: '目标对话',
      engine: 'codex',
      kind: 'project',
      workspaceKey: 'dir:/mock/ws',
      totalTurns: 1,
      offset: 0,
      turns: [{ id: 'u1', turnIndex: 0, question: 'Q1' }],
      changedFiles: [],
      hasCompactionSummary: false,
    });

    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

    useSessionLinkStore.setState({
      settings: DEFAULT_SESSION_LINK_SETTINGS,
      records: [],
      alerts: [],
      drafts: {
        's-zoom-sl': [
          {
            id: 'sl_zoom_1',
            targetSessionId: 's-target-sl',
            targetTitle: '目标对话',
            targetEngine: 'codex',
            mode: 'read',
            readScope: 'recent_3',
          },
        ],
      },
      linkNonces: {},
      hydrated: true,
    });
    useChatStore.setState({
      sessions: [sHost, sTarget],
      drafts: { 's-zoom-sl': `请参考 ${marker} 继续` },
      ui: {
        's-zoom-sl': makeUi([]),
        's-target-sl': makeUi([]),
      },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const zoomBtn = container.querySelector<HTMLButtonElement>('[data-mc-card="s-zoom-sl"] button[aria-label="放大视图"]')!;
    expect(zoomBtn).not.toBeNull();
    await act(async () => {
      zoomBtn.click();
    });

    const zoomSurface = document.body.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    expect(zoomSurface).not.toBeNull();
    const chip = zoomSurface.querySelector<HTMLElement>('[data-link-id="sl_zoom_1"]')!;
    expect(chip).not.toBeNull();
    const card = zoomSurface.querySelector<HTMLElement>('[data-composer-card]')!;
    expect(card).not.toBeNull();

    // 模拟真实布局：卡片贴底 (left=200..900, top=660..760)，胶囊在卡片内偏右位置 (left=420..540, top=680..704)
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
      left: 200,
      top: 660,
      right: 900,
      bottom: 760,
      width: 700,
      height: 100,
      x: 200,
      y: 660,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(chip, 'getBoundingClientRect').mockReturnValue({
      left: 420,
      top: 680,
      right: 540,
      bottom: 704,
      width: 120,
      height: 24,
      x: 420,
      y: 680,
      toJSON: () => ({}),
    } as DOMRect);

    await act(async () => {
      chip.click();
    });

    const popPanel = document.body.querySelector<HTMLElement>('[data-airspace-popover]')!;
    expect(popPanel).not.toBeNull();
    expect(popPanel.closest('[data-layer-root]')?.getAttribute('data-layer-root')).toBe('window');
    expect(popPanel.style.left).toBe('420px');
    expect(popPanel.style.bottom).toBe(`${800 - (680 - 8)}px`);
    expect(popPanel.style.right).toBe('');
    expect(popPanel.style.top).toBe('');
  });

  it('左栏持有超 24 MiB 运行中大会话时，右栏已完成冷卡片仍经 sessionMessagesTail 即时加载且不截断 ui.messages，点击放大仍触发全量水合', async () => {
    const hugeDiffText = 'x'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 8192);
    const hugeRunningToolMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'big-diff-tool',
      turnId: 1,
      toolCallId: 'call-big-diff',
      title: 'Edit huge.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 101,
      content: {
        diff: { path: 'src/huge.ts', oldText: hugeDiffText, newText: 'ok' },
        additions: 1,
        deletions: 1,
      },
    };
    const tailReplyMsgs = [
      userMsg('done-u2', 12, '请排查实况卡加载'),
      textMsg('done-a2', 12, '已定位根因并验证完成'),
      turnEndMsg('done-te2', 12),
    ];
    const fullDoneMsgs = [
      userMsg('done-u1', 1, '早期第一轮提问'),
      textMsg('done-a1', 1, '早期第一轮回答'),
      turnEndMsg('done-te1', 1),
      ...tailReplyMsgs,
    ];

    const tailSpy = vi.fn(async (sid: string) => {
      if (sid === 's-done-cold') {
        return {
          messages: tailReplyMsgs,
          omittedTurns: null,
          hasEarlier: true,
          complete: false,
        };
      }
      return { messages: [], omittedTurns: 0, hasEarlier: false, complete: true };
    });
    const fullGetSpy = vi.fn(async (sid: string) => (sid === 's-done-cold' ? fullDoneMsgs : []));
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = fullGetSpy;

    useChatStore.setState({
      sessions: [
        mockMeta('s-big-run', { status: 'running', title: '超大运行中会话', updatedAt: 9000 }),
        mockMeta('s-done-cold', { status: 'idle', title: '右栏冷已完成会话', updatedAt: 8000, completedAt: 8000 }),
      ],
      ui: {
        's-big-run': makeUi([hugeRunningToolMsg, textMsg('big-1', 1, '仍在执行中')], { hydrated: true }),
        's-done-cold': makeUi([], { hydrated: false }),
      },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    // 等待尾段 IPC resolve 并渲染
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const doneCard = container.querySelector('[data-mc-card="s-done-cold"]')!;
    expect(doneCard).not.toBeNull();
    // 绝不因左栏 >24 MiB 卡住「加载中…」，直接展示尾段内容 + 大文件局部读的卡内续加载提示
    expect(tailSpy).toHaveBeenCalledWith('s-done-cold', 2);
    expect(doneCard.textContent).toContain('已定位根因并验证完成');
    expect(doneCard.textContent).toContain('还有更早对话 · 上滑或点击加载');
    expect(doneCard.textContent).not.toContain('加载中…');
    // 契约 757：绝不篡改或截断 ui[id].messages，也绝不把未全量水合会话误标 hydrated=true
    expect(useChatStore.getState().ui['s-done-cold']?.hydrated).toBe(false);
    expect(useChatStore.getState().ui['s-done-cold']?.messages).toEqual([]);
    expect(fullGetSpy).not.toHaveBeenCalledWith('s-done-cold');

    // 点击「还有更早对话 · 上滑或点击加载」只走卡内尾段扩轮（不弹 Quick Zoom，也不污染 ui.messages）
    const earlierBtn = Array.from(doneCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('还有更早对话'),
    )!;
    expect(earlierBtn).toBeDefined();
    await act(async () => {
      earlierBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tailSpy).toHaveBeenCalledWith('s-done-cold', 10);
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(fullGetSpy).not.toHaveBeenCalledWith('s-done-cold');

    // 点击卡头 [放大视图] 打开 Quick Zoom → 才触发权威全量 sessionMessagesGet
    const zoomBtn = doneCard.querySelector<HTMLButtonElement>('button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useChatStore.getState().missionZoomSessionId).toBe('s-done-cold');
    expect(fullGetSpy).toHaveBeenCalledWith('s-done-cold');
    expect(useChatStore.getState().ui['s-done-cold']?.hydrated).toBe(true);
  });

  it('快速滚动期间静置防抖跳过中间划过的卡片，停稳后仅并发限流加载当前停驻视口内卡片', async () => {
    vi.useFakeTimers();
    type IoInstance = { root: Element | Document | null; cb: IntersectionObserverCallback; observed: Set<Element> };
    const ioInstances: IoInstance[] = [];
    const OriginalIO = globalThis.IntersectionObserver;

    class MockIO implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin = '100px 0px';
      readonly thresholds = [0.01];
      private readonly rec: IoInstance;
      constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        this.root = init?.root ?? null;
        this.rec = { root: this.root, cb, observed: new Set() };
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
      const resolvers = new Map<string, () => void>();
      let maxInFlight = 0;
      let curInFlight = 0;
      const tailSpy = vi.fn((sid: string) => {
        curInFlight += 1;
        maxInFlight = Math.max(maxInFlight, curInFlight);
        return new Promise((resolve) => {
          resolvers.set(sid, () => {
            curInFlight -= 1;
            resolve({
              messages: [textMsg(`t-${sid}`, 1, `内容 ${sid}`), turnEndMsg(`te-${sid}`, 1)],
              omittedTurns: 0,
              hasEarlier: false,
              complete: true,
            });
          });
        });
      });
      (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;

      const rightIds = Array.from({ length: 12 }, (_, i) => `r-${i + 1}`);
      const ui: Record<string, SessionUiState> = {};
      for (const id of rightIds) ui[id] = makeUi([], { hydrated: false });
      useChatStore.setState({
        sessions: rightIds.map((id, i) => mockMeta(id, { updatedAt: 1000 + i })),
        ui,
      });

      const candidates: LiveHydrationCandidate[] = rightIds.map((id, i) => ({
        id,
        updatedAt: 1000 + i,
        pane: 'right',
        priority: i,
        preferTailPreview: true,
      }));

      function ScrollHarness(): JSX.Element {
        const leftRef = useRef<HTMLDivElement | null>(null);
        const rightRef = useRef<HTMLDivElement | null>(null);
        const { registerCardElement } = useViewportHydration({
          enabled: true,
          leftRootRef: leftRef,
          rightRootRef: rightRef,
          candidates,
          composerOwnerSessionId: null,
        });
        return (
          <>
            <div ref={leftRef} data-pane="left" />
            <div ref={rightRef} data-pane="right">
              {rightIds.map((id) => (
                <div key={id} data-mc-card={id} ref={(node) => registerCardElement(id, 'right', node)} />
              ))}
            </div>
          </>
        );
      }

      const { container } = await mount(<ScrollHarness />);
      const rightPane = container.querySelector<HTMLElement>('[data-pane="right"]')!;
      const rightObs = ioInstances[1]!;
      const rightCards = Array.from(rightPane.querySelectorAll<HTMLElement>('[data-mc-card]'));

      // 模拟用户快速连滑：先派发 scroll，随后 r-1..r-6 快速进入又离开视口，最终停在 r-7..r-11
      await act(async () => {
        rightPane.dispatchEvent(new Event('scroll'));
        rightObs.cb(
          rightCards.slice(0, 6).map((target) => ({ target, isIntersecting: true }) as unknown as IntersectionObserverEntry),
          rightObs as unknown as IntersectionObserver,
        );
        vi.advanceTimersByTime(50);
        rightPane.dispatchEvent(new Event('scroll'));
        rightObs.cb(
          [
            ...rightCards.slice(0, 6).map((target) => ({ target, isIntersecting: false })),
            ...rightCards.slice(6, 11).map((target) => ({ target, isIntersecting: true })),
          ] as unknown as IntersectionObserverEntry[],
          rightObs as unknown as IntersectionObserver,
        );
      });

      // 滚动尚未静置：零 IPC 发出，沿途划过的 r-1..r-6 全部跳过
      expect(tailSpy).not.toHaveBeenCalled();

      // 停稳满 SCROLL_SETTLE_MS：只对停驻的 r-7..r-11 入队，且并发数严格不超过 LIVE_TAIL_MAX_CONCURRENCY
      await act(async () => {
        vi.advanceTimersByTime(SCROLL_SETTLE_MS);
      });
      expect(tailSpy).toHaveBeenCalledTimes(LIVE_TAIL_MAX_CONCURRENCY);
      expect(maxInFlight).toBe(LIVE_TAIL_MAX_CONCURRENCY);
      expect(tailSpy.mock.calls.map((c) => c[0])).toEqual(['r-7', 'r-8', 'r-9']);

      // 在排队中的 r-11 还没开始发 IPC 前又滑出视口 → 轮到它时直接丢弃，绝不补发无用 IPC
      await act(async () => {
        rightObs.cb(
          [{ target: rightCards[10]!, isIntersecting: false }] as unknown as IntersectionObserverEntry[],
          rightObs as unknown as IntersectionObserver,
        );
        resolvers.get('r-7')?.();
        resolvers.get('r-8')?.();
        resolvers.get('r-9')?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(tailSpy.mock.calls.map((c) => c[0])).toEqual(['r-7', 'r-8', 'r-9', 'r-10']);
      expect(tailSpy).not.toHaveBeenCalledWith('r-11', expect.anything());
      expect(useLiveTailStore.getState().entries['r-7']?.messages[0]).toMatchObject({ id: 't-r-7' });
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
      vi.useRealTimers();
    }
  });

  it('无尾段接口且超 24 MiB 预算暂缓时，LiveSessionCard 展示诚实暂缓提示与手动点击加载按钮，绝不无限假「加载中…」', async () => {
    const forceSpy = vi.fn();
    useChatStore.setState({
      sessions: [mockMeta('s-deferred', { status: 'idle', completedAt: 5000 })],
      ui: {
        's-deferred': makeUi([], { hydrated: false }),
      },
    });

    const { container } = await mount(
      <LiveSessionCard
        meta={mockMeta('s-deferred', { status: 'idle', completedAt: 5000 })}
        column="done"
        selected={false}
        composerActive={false}
        hydrationDeferred={true}
        onForceLoad={forceSpy}
        onActivateComposer={vi.fn()}
        onCollapseComposer={vi.fn()}
        onOpenQuickZoom={vi.fn()}
        onNavigateToSession={vi.fn()}
      />,
    );

    const card = container.querySelector('[data-mc-card="s-deferred"]')!;
    expect(card.textContent).toContain('已暂缓自动加载以控制内存');
    expect(card.textContent).not.toContain('加载中…');
    const loadBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('点击加载'),
    )!;
    expect(loadBtn).toBeDefined();
    await act(async () => {
      loadBtn.click();
    });
    expect(forceSpy).toHaveBeenCalledWith('s-deferred');
  });

  it('回归 #1：可见 tail 卡片收到回退截断（invalidateLiveTail）且 updatedAt 未变时，立即重新拉取新尾段而非卡死加载中', async () => {
    let phase = 1;
    const tailSpy = vi.fn(async () => {
      if (phase === 1) {
        return {
          messages: [userMsg('u1', 1, '首问'), textMsg('a1', 1, '第一版回答'), turnEndMsg('te1', 1)],
          omittedTurns: 0,
          hasEarlier: false,
          complete: true,
        };
      }
      return {
        messages: [userMsg('u0', 1, '截断后保留轮'), textMsg('a0', 1, '截断后的权威新尾段'), turnEndMsg('te0', 1)],
        omittedTurns: 0,
        hasEarlier: false,
        complete: true,
      };
    });
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;

    useChatStore.setState({
      sessions: [mockMeta('s-trunc-tail', { status: 'idle', updatedAt: 5000, completedAt: 5000 })],
      ui: { 's-trunc-tail': makeUi([], { hydrated: false }) },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const card = container.querySelector('[data-mc-card="s-trunc-tail"]')!;
    expect(card.textContent).toContain('第一版回答');

    // 模拟远程回退触发 session:messages-truncated（meta.updatedAt 保持 5000 不变）
    phase = 2;
    await act(async () => {
      invalidateLiveTail('s-trunc-tail');
      applySessionMessagesTruncated(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        { sessionId: 's-trunc-tail', messageId: 'u1' },
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(tailSpy).toHaveBeenCalledTimes(2);
    expect(card.textContent).toContain('截断后的权威新尾段');
    expect(card.textContent).not.toContain('加载中…');
  });

  it('回归 #2：未水合卡片收到 session.noteAppended 不抹掉 2 轮尾段预览且保持更早提示，未水合脏 ui 不覆写尾段，missingAnchor 不绕过 24 MiB 预算强拉全量', async () => {
    const tailMsgs: UnifiedMessage[] = [
      userMsg('u-tail-1', 1, '首轮提问'),
      textMsg('a-tail-1', 1, '首轮回答内容'),
      turnEndMsg('te-tail-1', 1),
      userMsg('u-tail-2', 2, '次轮提问'),
      {
        kind: 'text',
        id: 'race-card-tail',
        turnId: 2,
        text: '赛马已放行权威尾段',
        streaming: false,
        createdAt: 201,
        planImplemented: true,
      },
      turnEndMsg('te-tail-2', 2),
    ];
    const tailSpy = vi.fn().mockResolvedValue({
      messages: tailMsgs,
      omittedTurns: 0,
      hasEarlier: false,
      complete: true,
    });
    const fullGetSpy = vi.fn().mockResolvedValue([]);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = fullGetSpy;

    // 预设未水合 ui.messages 里残存陈旧同 id 副本与已去重旧卡：权威 liveTail 就绪后绝不可被陈旧 ui.messages 覆写或复活
    useChatStore.setState({
      sessions: [
        mockMeta('s-note-tail', { status: 'idle', updatedAt: 4000, completedAt: 4000 }),
        mockMeta('s-unhydrated-run', { status: 'running', updatedAt: 4500 }),
      ],
      ui: {
        's-note-tail': makeUi(
          [
            {
              kind: 'text',
              id: 'race-card-tail',
              turnId: 2,
              text: '陈旧未水合副本不应覆盖权威尾段',
              streaming: false,
              createdAt: 201,
            },
            textMsg('stale-removed-dup', 2, '已被去重的幽灵旧卡不应复活'),
          ],
          { hydrated: false },
        ),
        's-unhydrated-run': makeUi([], { hydrated: false }),
      },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const card = container.querySelector('[data-mc-card="s-note-tail"]')!;
    expect(card.textContent).toContain('赛马已放行权威尾段');
    expect(card.textContent).not.toContain('陈旧未水合副本不应覆盖权威尾段');
    expect(card.textContent).not.toContain('已被去重的幽灵旧卡不应复活');

    // session.noteAppended 同步追加进 liveTail 后：原有第 2 轮保留、新公告可见，且被挤出 2 轮窗口的首轮会触发「还有更早 1 轮」提示
    await act(async () => {
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: 's-note-tail',
        ts: Date.now(),
        event: {
          type: 'session.noteAppended',
          message: {
            kind: 'system',
            id: 'note-new-1',
            turnId: -1,
            text: '📌 合流已落盘',
            createdAt: 4100,
          },
        },
      });
    });
    expect(card.textContent).toContain('赛马已放行权威尾段');
    expect(card.textContent).toContain('📌 合流已落盘');
    expect(card.textContent).toContain('还有更早 1 轮 · 上滑或点击加载');

    // 对预算暂缓（未全量水合且未 pin）的 running 卡片喂入缺锚点 put op，不得触发 scheduleMissingAnchorHydration 强拉全量绕过 24 MiB 帽
    const hugeLeft = 'h'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 8192);
    const hugeToolMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'big-l-tool',
      turnId: 1,
      toolCallId: 'call-big-l',
      title: 'Edit big.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 101,
      content: { diff: { path: 'big.ts', oldText: hugeLeft, newText: 'ok' }, additions: 1, deletions: 1 },
    };
    fullGetSpy.mockClear();
    await act(async () => {
      useChatStore.setState({
        sessions: [
          mockMeta('s-big-left', { status: 'running', updatedAt: 9000 }),
          mockMeta('s-unhydrated-bg', { status: 'running', updatedAt: 4600 }),
        ],
        ui: {
          's-big-left': makeUi([hugeToolMsg], { hydrated: true }),
          's-unhydrated-bg': makeUi([], { hydrated: false }),
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.useFakeTimers();
    try {
      fullGetSpy.mockClear();
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: 's-unhydrated-bg',
        ts: Date.now(),
        event: { type: 'text.delta', turnId: 9, text: 'hello' },
        ops: [
          {
            op: 'put',
            id: 'm-9',
            afterId: 'missing-prev-turn',
            msg: textMsg('m-9', 9, 'hello'),
          },
        ],
      });
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(fullGetSpy).not.toHaveBeenCalledWith('s-unhydrated-bg');
    } finally {
      vi.useRealTimers();
    }
  });

  it('回归 #3/#5/#9/#10：队列合并保留 force/priority、重叠并发不突破上限、LRU 淘汰与失败重试/赛马修补正常', async () => {
    const resolvers: Array<() => void> = [];
    let maxConcurrent = 0;
    let currentConcurrent = 0;
    const calls: string[] = [];

    const tailSpy = vi.fn((sid: string) => {
      calls.push(sid);
      currentConcurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
      return new Promise<{
        messages: UnifiedMessage[];
        omittedTurns: number | null;
        hasEarlier: boolean;
        complete: boolean;
      }>((resolve, reject) => {
        resolvers.push(() => {
          currentConcurrent -= 1;
          if (sid === 's-fail-once' && calls.filter((x) => x === 's-fail-once').length === 1) {
            reject(new Error('network timeout'));
            return;
          }
          resolve({
            messages: [textMsg(`m-${sid}`, 1, `内容 ${sid}`), turnEndMsg(`te-${sid}`, 1)],
            omittedTurns: 0,
            hasEarlier: false,
            complete: true,
          });
        });
      });
    });
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;

    // 占满 3 路在途并发后，对第 4 个排队项先以 force=true/priority=-1 入队，再以 force=false/priority=8 重入队
    expect(requestLiveTail({ sessionId: 'c1', updatedAt: 1, priority: 0 })).toBe(true);
    expect(requestLiveTail({ sessionId: 'c2', updatedAt: 1, priority: 1 })).toBe(true);
    expect(requestLiveTail({ sessionId: 'c3', updatedAt: 1, priority: 2 })).toBe(true);
    // 已有缓存的 s-retry 先制造一个正常条目再验证 force:true 不被降级跳过
    seedLiveTailFromMessages('c4', [textMsg('old', 1, '旧'), turnEndMsg('old-te', 1)], 10);
    expect(requestLiveTail({ sessionId: 'c4', updatedAt: 10, priority: -1, force: true })).toBe(true);
    expect(requestLiveTail({ sessionId: 'c4', updatedAt: 10, priority: 9, force: false, isWanted: () => false })).toBe(true);
    // 再给正在飞的 c1 追加一次 force:true 并立即排第 5 个，验证并发总数不超 3
    expect(requestLiveTail({ sessionId: 'c1', updatedAt: 2, priority: -1, force: true })).toBe(true);
    expect(requestLiveTail({ sessionId: 'c5', updatedAt: 1, priority: 5 })).toBe(true);

    expect(calls).toEqual(['c1', 'c2', 'c3']);
    // 放行 c2，c4(force:true, priority:-1) 必须抢在 c1(force) 或 c5 前且不被 isWanted=false 丢弃
    await act(async () => {
      resolvers[1]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toContain('c4');
    // 全部放行期间最大并发不得超过 LIVE_TAIL_MAX_CONCURRENCY
    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      await act(async () => {
        next();
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(maxConcurrent).toBeLessThanOrEqual(LIVE_TAIL_MAX_CONCURRENCY);

    // 验证 seedLiveTailFromMessages 在同 updatedAt 下内容变化时立即更新，以及 patchLiveTailRaceResult
    const origCard: UnifiedMessage = { kind: 'text', id: 'rc-1', turnId: 2, text: '赛马旧卡', streaming: false, createdAt: 20 };
    const patchedCard: UnifiedMessage = { kind: 'text', id: 'rc-1', turnId: 2, text: '赛马已放行新卡', streaming: false, createdAt: 20 };
    seedLiveTailFromMessages('s-race-tail', [origCard, turnEndMsg('te-r', 2)], 500);
    seedLiveTailFromMessages('s-race-tail', [patchedCard, turnEndMsg('te-r', 2)], 500);
    expect(useLiveTailStore.getState().entries['s-race-tail']?.messages[0]).toMatchObject({ text: '赛马已放行新卡' });
    patchLiveTailRaceResult({
      sessionId: 's-race-tail',
      message: { ...patchedCard, text: '二次翻案' },
    });
    expect(useLiveTailStore.getState().entries['s-race-tail']?.messages[0]).toMatchObject({ text: '二次翻案' });
    applyRaceResultPatched((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: 's-race-tail',
      message: patchedCard,
    });

    // 验证 seedLiveTailFromMessages 使在途较旧 IPC 失效，且 patchLiveTailRaceResult 在未落盘在途请求时递增 invalidationSeq
    resetLiveTailStoreForTest();
    let resolveSlowSeedRace!: () => void;
    let resolvePatchRace!: () => void;
    const raceSeedSpy = vi.fn((sid: string) => {
      return new Promise<{
        messages: UnifiedMessage[];
        omittedTurns: number | null;
        hasEarlier: boolean;
        complete: boolean;
      }>((resolve) => {
        const handler = () =>
          resolve({
            messages: [textMsg(`stale-${sid}`, 1, `旧磁盘 ${sid}`), turnEndMsg(`te-${sid}`, 1)],
            omittedTurns: 0,
            hasEarlier: false,
            complete: true,
          });
        if (sid === 's-seed-race') resolveSlowSeedRace = handler;
        else resolvePatchRace = handler;
      });
    });
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = raceSeedSpy;
    expect(requestLiveTail({ sessionId: 's-seed-race', updatedAt: 100, priority: 0 })).toBe(true);
    seedLiveTailFromMessages(
      's-seed-race',
      [textMsg('fresh-1', 2, '权威水合最新内容'), turnEndMsg('te-fresh', 2)],
      200,
    );
    await act(async () => {
      resolveSlowSeedRace();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useLiveTailStore.getState().entries['s-seed-race']?.messages[0]).toMatchObject({
      text: '权威水合最新内容',
    });
    expect(useLiveTailStore.getState().entries['s-seed-race']?.updatedAt).toBe(200);
    // 较旧 updatedAt 请求应直接命中 updatedAt >= 判断而跳过 IPC
    const callsBeforeOlder = raceSeedSpy.mock.calls.length;
    expect(requestLiveTail({ sessionId: 's-seed-race', updatedAt: 150, priority: 0 })).toBe(true);
    expect(raceSeedSpy.mock.calls.length).toBe(callsBeforeOlder);

    const seqBeforePatch = useLiveTailStore.getState().invalidationSeq;
    expect(requestLiveTail({ sessionId: 's-patch-inflight', updatedAt: 300, priority: 0 })).toBe(true);
    patchLiveTailRaceResult({ sessionId: 's-patch-inflight', message: patchedCard });
    expect(useLiveTailStore.getState().invalidationSeq).toBe(seqBeforePatch + 1);
    await act(async () => {
      resolvePatchRace();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useLiveTailStore.getState().entries['s-patch-inflight']).toBeUndefined();
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;

    // 验证 LRU 条数/字节淘汰（保护 protectedIds，淘汰最早触达条目）
    setProtectedLiveTailIds(new Set(['lru-0']));
    for (let i = 0; i < LIVE_TAIL_MAX_ENTRIES + 4; i += 1) {
      seedLiveTailFromMessages(
        `lru-${i}`,
        [textMsg(`lm-${i}`, 1, 'y'.repeat(1024)), turnEndMsg(`lte-${i}`, 1)],
        100 + i,
      );
    }
    const afterCount = Object.keys(useLiveTailStore.getState().entries);
    expect(afterCount.length).toBeLessThanOrEqual(LIVE_TAIL_MAX_ENTRIES);
    expect(afterCount).toContain('lru-0');

    // 验证字节超 LIVE_TAIL_MAX_BYTES 时同样按 LRU 淘汰非保护大条目
    resetLiveTailStoreForTest();
    setProtectedLiveTailIds(new Set(['big-keep']));
    const bigPayload = 'b'.repeat((LIVE_TAIL_MAX_BYTES / 2) + 2048);
    seedLiveTailFromMessages('big-old', [textMsg('bo', 1, bigPayload), turnEndMsg('bo-te', 1)], 1);
    seedLiveTailFromMessages('big-keep', [textMsg('bk', 1, bigPayload), turnEndMsg('bk-te', 1)], 2);
    expect(useLiveTailStore.getState().entries['big-old']).toBeUndefined();
    expect(useLiveTailStore.getState().entries['big-keep']).toBeDefined();

    // 验证 LiveSessionCard 在尾段请求失败时展示「重新加载」并点击成功恢复
    resetLiveTailStoreForTest();
    useChatStore.setState({
      sessions: [mockMeta('s-fail-once', { status: 'idle', updatedAt: 9000, completedAt: 9000 })],
      ui: { 's-fail-once': makeUi([], { hydrated: false }) },
    });
    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    const retryCard = container.querySelector('[data-mc-card="s-fail-once"]')!;
    const reloadBtn = Array.from(retryCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新加载'),
    )!;
    expect(reloadBtn).toBeDefined();
    await act(async () => {
      reloadBtn.click();
    });
    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(retryCard.textContent).toContain('内容 s-fail-once');
    expect(retryCard.textContent).not.toContain('重新加载');
  });

  it('回归 #4：手动 forceLoadCard 不被 LIVE_MAX_PINNED_CARDS 踢出，且已水合未 pin 大历史按真实字节计数防同帧放行超载', async () => {
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = undefined;
    const hydrateSpy = vi.fn();
    const total = LIVE_MAX_PINNED_CARDS + 1;
    const ids = Array.from({ length: total }, (_, i) => `m-${i + 1}`);
    const ui: Record<string, SessionUiState> = {};
    for (const id of ids) ui[id] = makeUi([], { hydrated: false });
    // 第 1 张已从 ChatView 水合但尚未 pin，体积超过 24 MiB
    const hugeOld = 'q'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 4096);
    const hugeUnpinnedTool: UnifiedMessage = {
      kind: 'tool_call',
      id: 'big-unpinned-tool',
      turnId: 1,
      toolCallId: 'call-big-unpinned',
      title: 'Edit big2.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 101,
      content: { diff: { path: 'big2.ts', oldText: hugeOld, newText: 'ok' }, additions: 1, deletions: 1 },
    };
    ui['m-1'] = makeUi([hugeUnpinnedTool], { hydrated: true });

    useChatStore.setState({
      sessions: ids.map((id, i) => mockMeta(id, { status: 'running', updatedAt: 5000 - i })),
      ui,
      hydrateSession: hydrateSpy,
    });

    const { root } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    // m-1 真实字节超 24 MiB，m-2..m-17 应被字节预算暂缓，不致同帧一起全量水合
    expect(hydrateSpy).not.toHaveBeenCalledWith('m-2');
    expect(hydrateSpy).not.toHaveBeenCalledWith(`m-${total}`);

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    // 换一组全部轻量的卡以填满 16 个 pin 名额，验证第 17 张通过「点击加载」手动加载后稳驻 pin
    hydrateSpy.mockClear();
    pinnedHistories.clear();
    const uiSmall: Record<string, SessionUiState> = {};
    for (const id of ids) uiSmall[id] = makeUi([], { hydrated: false });
    useChatStore.setState({
      sessions: ids.map((id, i) => mockMeta(id, { status: 'running', updatedAt: 6000 - i })),
      ui: uiSmall,
    });
    const { container: container2 } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const lastCard = container2.querySelector(`[data-mc-card="m-${total}"]`)!;
    const manualBtn = Array.from(lastCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('点击加载'),
    )!;
    expect(manualBtn).toBeDefined();
    await act(async () => {
      manualBtn.click();
    });
    expect(hydrateSpy).toHaveBeenCalledWith(`m-${total}`, { force: true });
    expect(pinnedHistories.has(`m-${total}`)).toBe(true);
  });

  it('回归 R3 #1：预算暂缓活跃卡 liveTail 实时同步流式 ops、待审批与崩溃状态，且继续发送乐观气泡不被旧 liveTail 遮挡', async () => {
    const hugeLeft = 'x'.repeat((LIVE_PIN_BUDGET_BYTES / 2) + 8192);
    const hugeToolMsg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'r3-big-tool',
      turnId: 1,
      toolCallId: 'call-r3-big',
      title: 'Edit big.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 101,
      content: { diff: { path: 'big.ts', oldText: hugeLeft, newText: 'ok' }, additions: 1, deletions: 1 },
    };

    let crashStage = 0;
    const tailSpy = vi.fn(async (sid: string) => {
      if (sid === 's-r3-deferred') {
        if (crashStage === 0) {
          return {
            messages: [userMsg('u-1', 1, '首轮问题'), textMsg('a-1', 1, '首轮初始回复'), turnEndMsg('te-1', 1)],
            omittedTurns: 2,
            hasEarlier: true,
            complete: false,
          };
        }
        return {
          messages: [
            userMsg('u-1', 1, '首轮问题'),
            { kind: 'error', id: 'err-crash', turnId: 2, message: '进程异常退出', createdAt: 300 },
          ],
          omittedTurns: 2,
          hasEarlier: true,
          complete: false,
        };
      }
      return { messages: [], omittedTurns: 0, hasEarlier: false, complete: true };
    });
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;

    useChatStore.setState({
      sessions: [
        mockMeta('s-r3-big', { status: 'awaiting', updatedAt: 9000 }),
        mockMeta('s-r3-deferred', { status: 'running', updatedAt: 8000 }),
      ],
      ui: {
        's-r3-big': makeUi([hugeToolMsg], { hydrated: true }),
        's-r3-deferred': makeUi([], { hydrated: false }),
      },
      pendingMessages: {},
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const deferredCard = container.querySelector('[data-mc-card="s-r3-deferred"]')!;
    expect(deferredCard.textContent).toContain('首轮初始回复');

    // 1. 乐观 pendingMessages 立即上屏，不被已缓存的 liveTail 遮挡；随后 user.echo + 流式 batch ops 实时同步到 liveTail
    await act(async () => {
      useChatStore.setState({
        pendingMessages: {
          's-r3-deferred': [userMsg('u-opt', -1, '继续追加新指令')],
        },
      });
    });
    expect(deferredCard.textContent).toContain('继续追加新指令');

    await act(async () => {
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: 's-r3-deferred',
        ts: Date.now(),
        event: { type: 'user.echo', turnId: 2, text: '继续追加新指令', messageId: 'u-opt' },
        ops: [{ op: 'put', id: 'u-opt', afterId: 'te-1', msg: userMsg('u-opt', 2, '继续追加新指令') }],
      });
      applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, [
        {
          sessionId: 's-r3-deferred',
          ts: Date.now(),
          event: { type: 'text.delta', turnId: 2, text: '流式第一段' },
          ops: [{ op: 'put', id: 'a-2', afterId: 'u-opt', msg: textMsg('a-2', 2, '流式第一段') }],
        },
        {
          sessionId: 's-r3-deferred',
          ts: Date.now(),
          event: { type: 'text.delta', turnId: 2, text: '·第二段增量' },
          ops: [{ op: 'appendText', id: 'a-2', text: '·第二段增量' }],
        },
      ]);
    });
    expect(useChatStore.getState().pendingMessages['s-r3-deferred'] ?? []).toHaveLength(0);
    expect(deferredCard.textContent).toContain('流式第一段·第二段增量');

    // 2. 不经 turn.ended 直接以 session.status = 'error' 崩溃（meta.updatedAt 不变）→ 使 liveTail 失效并重拉错误态
    crashStage = 1;
    await act(async () => {
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: 's-r3-deferred',
        ts: Date.now(),
        event: { type: 'session.status', status: 'error' },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tailSpy).toHaveBeenCalledTimes(2);
    const crashedCard = container.querySelector('[data-mc-card="s-r3-deferred"]')!;
    expect(crashedCard.textContent).toContain('进程异常退出');
  });

  it('回归 R4 #1：第 17 张已水合未 pin 活跃卡在真实 LRU 淘汰后不卡「加载中…」：有尾段通道保留 liveTail 同步、无尾段通道即时转 deferred', async () => {
    const topIds = Array.from({ length: LIVE_MAX_PINNED_CARDS }, (_, i) => `top-${i + 1}`);
    const archIds = Array.from({ length: 9 }, (_, i) => `arch-${i + 1}`);
    const s17Initial = [userMsg('n17-u', 1, '第17卡提问'), textMsg('n17-a', 1, '第17卡已水合原文'), turnEndMsg('n17-te', 1)];

    const buildState = () => {
      const ui: Record<string, SessionUiState> = {};
      for (const id of topIds) ui[id] = makeUi([], { hydrated: false });
      ui['n-17'] = makeUi(s17Initial, { hydrated: true });
      for (const id of archIds) ui[id] = makeUi([textMsg(`am-${id}`, 1, '归档占槽')], { hydrated: true });

      const sessions: SessionMeta[] = [
        ...topIds.map((id, i) => mockMeta(id, { status: 'awaiting', updatedAt: 9000 - i })),
        mockMeta('n-17', { status: 'error', updatedAt: 5000 }),
        ...archIds.map((id, i) => mockMeta(id, { status: 'idle', archived: true, updatedAt: 100 + i })),
      ];
      return { sessions, ui };
    };

    // 场景 A：有 sessionMessagesTail 时，第 17 张已水合卡被同步留种并受 protectedIds 保护；
    // 期间虽 uiHydrated=true，applyLiveTailOps 仍同步维护尾段；随后真淘汰 ui['n-17'] 时无缝回落 liveTail。
    useChatStore.setState(buildState());
    historyTouchedAt.clear();
    historyTouchedAt.set('n-17', 1);
    archIds.forEach((id, i) => historyTouchedAt.set(id, 100 + i));

    const { container, root } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    const cardA = container.querySelector('[data-mc-card="n-17"]')!;
    expect(cardA.textContent).toContain('第17卡已水合原文');
    expect(useLiveTailStore.getState().entries['n-17']?.messages[1]).toMatchObject({ id: 'n17-a' });

    await act(async () => {
      // 验证 protectedIds 保护下，uiHydrated=true 时 applyLiveTailOps 不会被 forgetLiveTail 抹掉
      applyLiveTailOps(
        'n-17',
        [{ op: 'put', id: 'n17-tail-sync', afterId: 'n17-te', msg: textMsg('n17-tail-sync', 2, '尾段同步保留') }],
        true,
      );
    });
    expect(useLiveTailStore.getState().entries['n-17']?.messages.map((m) => m.id)).toContain('n17-tail-sync');

    await act(async () => {
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: 'n-17',
        ts: Date.now(),
        event: { type: 'text.delta', turnId: 2, text: '在途水合期间新增量' },
        ops: [{ op: 'put', id: 'n17-live', afterId: 'n17-te', msg: textMsg('n17-live', 2, '在途水合期间新增量') }],
      });
      // applyEnvelope 会 touchHistory('n-17')；把 n-17 设为最老 LRU 项以触发真实淘汰
      historyTouchedAt.set('n-17', 1);
      evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    });
    expect(useChatStore.getState().ui['n-17']?.hydrated).toBe(false);
    expect(cardA.textContent).toContain('在途水合期间新增量');
    expect(cardA.textContent).not.toContain('加载中…');

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    // 场景 B：无 sessionMessagesTail 时，第 17 张已水合卡在真实淘汰后由 onHistoriesEvicted 唤醒转入 deferredIds
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = undefined;
    resetLiveTailStoreForTest();
    pinnedHistories.clear();
    historyTouchedAt.clear();
    useChatStore.setState(buildState());
    historyTouchedAt.set('n-17', 1);
    archIds.forEach((id, i) => historyTouchedAt.set(id, 100 + i));

    const { container: containerB } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    const cardB = containerB.querySelector('[data-mc-card="n-17"]')!;
    expect(cardB.textContent).toContain('第17卡已水合原文');

    await act(async () => {
      evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    });
    expect(useChatStore.getState().ui['n-17']?.hydrated).toBe(false);
    expect(cardB.textContent).toContain('已暂缓自动加载以控制内存');
    expect(cardB.textContent).toContain('点击加载');
    expect(cardB.textContent).not.toContain('加载中…');
  });

  it('回归 R5 #1：LRU 淘汰未水合会话残留的 ui.messages 时，不得反向覆盖受保护的权威 liveTail', async () => {
    const tailSpy = vi.fn().mockResolvedValue({
      messages: [
        userMsg('u1', 1, '首轮问题'),
        textMsg('a1', 1, '首轮回答'),
        turnEndMsg('te1', 1),
        userMsg('u2', 2, '次轮问题'),
        textMsg('a2', 2, '权威次轮回答'),
        turnEndMsg('te2', 2),
      ],
      omittedTurns: 3,
      hasEarlier: true,
      complete: false,
    });
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;

    const archIds = Array.from({ length: 9 }, (_, i) => `r5-arch-${i + 1}`);
    const ui: Record<string, SessionUiState> = {
      // 未水合会话因增量/公告残留局部 ui.messages，但实际权威预览在 useLiveTailStore
      's-r5-evict': makeUi([textMsg('partial-frag', 9, '未水合局部残片')], { hydrated: false }),
    };
    for (const id of archIds) ui[id] = makeUi([textMsg(`am-${id}`, 1, '归档占槽')], { hydrated: true });

    useChatStore.setState({
      sessions: [
        mockMeta('s-r5-evict', { status: 'idle', updatedAt: 5000, completedAt: 5000 }),
        ...archIds.map((id, i) => mockMeta(id, { status: 'idle', archived: true, updatedAt: 100 + i })),
      ],
      ui,
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const card = container.querySelector('[data-mc-card="s-r5-evict"]')!;
    expect(tailSpy).toHaveBeenCalledTimes(1);
    expect(card.textContent).toContain('权威次轮回答');
    expect(card.textContent).toContain('还有更早 3 轮');

    await act(async () => {
      historyTouchedAt.clear();
      historyTouchedAt.set('s-r5-evict', 1);
      archIds.forEach((id, i) => historyTouchedAt.set(id, 100 + i));
      evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // ui.messages 被回收清零，但 liveTail 不得被未水合残片覆盖，也不会无故重复拉盘
    expect(useChatStore.getState().ui['s-r5-evict']?.messages ?? []).toHaveLength(0);
    expect(useChatStore.getState().ui['s-r5-evict']?.hydrated).toBe(false);
    const tailEntry = useLiveTailStore.getState().entries['s-r5-evict'];
    expect(tailEntry?.omittedTurns).toBe(3);
    expect(tailEntry?.hasEarlier).toBe(true);
    expect(tailEntry?.messages.map((m) => m.id)).toContain('a2');
    expect(tailEntry?.messages.map((m) => m.id)).not.toContain('partial-frag');
    expect(card.textContent).toContain('权威次轮回答');
    expect(card.textContent).toContain('还有更早 3 轮');
    expect(card.textContent).not.toContain('未水合局部残片');
    expect(tailSpy).toHaveBeenCalledTimes(1);
  });

  it('回归 R5 #2：未水合 liveTail 会话遭遇 seq 丢包缺口（flushGapRecovery）与 resync: true 时均使其失效并重拉', async () => {
    let stage = 0;
    const tailSpy = vi.fn(async () => {
      if (stage === 0) {
        return {
          messages: [userMsg('g-u1', 1, '问题1'), textMsg('g-a1', 1, '初始尾段内容'), turnEndMsg('g-te1', 1)],
          omittedTurns: 0,
          hasEarlier: false,
          complete: true,
        };
      }
      if (stage === 1) {
        return {
          messages: [
            userMsg('g-u1', 1, '问题1'),
            textMsg('g-a2', 2, '缺口重拉最新内容'),
            turnEndMsg('g-te2', 2),
          ],
          omittedTurns: 0,
          hasEarlier: false,
          complete: true,
        };
      }
      return {
        messages: [
          userMsg('g-u1', 1, '问题1'),
          textMsg('g-a3', 3, 'fold-resync恢复内容'),
          turnEndMsg('g-te3', 3),
        ],
        omittedTurns: 0,
        hasEarlier: false,
        complete: true,
      };
    });
    const fullGetSpy = vi.fn().mockResolvedValue([]);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = fullGetSpy;

    useChatStore.setState({
      sessions: [mockMeta('s-r5-gap', { status: 'idle', updatedAt: 6000, completedAt: 6000 })],
      ui: { 's-r5-gap': makeUi([], { hydrated: false }) },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const card = container.querySelector('[data-mc-card="s-r5-gap"]')!;
    expect(tailSpy).toHaveBeenCalledTimes(1);
    expect(card.textContent).toContain('初始尾段内容');

    vi.useFakeTimers();
    try {
      // 1. 建立游标 seq=1 后跳过 seq=2 直接收 seq=3（无 ops），超时触发 flushGapRecovery -> invalidateLiveTailIfActive
      stage = 1;
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: 's-r5-gap',
          ts: Date.now(),
          producerEpoch: 1,
          seq: 1,
          event: { type: 'text.delta', turnId: 2, text: 'seq1' },
        });
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: 's-r5-gap',
          ts: Date.now(),
          producerEpoch: 1,
          seq: 3,
          event: { type: 'text.delta', turnId: 2, text: 'seq3' },
        });
      });
      await act(async () => {
        vi.advanceTimersByTime(60);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(tailSpy).toHaveBeenCalledTimes(2);
      expect(fullGetSpy).not.toHaveBeenCalled();
      expect(card.textContent).toContain('缺口重拉最新内容');

      // 2. 收到 resync: true 信封时，未水合会话亦须使 liveTail 失效重拉
      stage = 2;
      await act(async () => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: 's-r5-gap',
          ts: Date.now(),
          producerEpoch: 1,
          seq: 4,
          resync: true,
          event: { type: 'text.delta', turnId: 3, text: '' },
        });
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(tailSpy).toHaveBeenCalledTimes(3);
      expect(fullGetSpy).not.toHaveBeenCalled();
      expect(card.textContent).toContain('fold-resync恢复内容');
    } finally {
      vi.useRealTimers();
    }
  });

  it('LiveSessionCard 卡内直接弹出 ask_user 作答框：支持选项作答、自由文本提交与「稍后决定」收起/恢复', async () => {
    const answerSpy = vi.fn().mockResolvedValue(undefined);
    (window.cyberslots as unknown as Record<string, unknown>).sessionAnswerPermission = answerSpy;

    const askMsg: UnifiedMessage = {
      kind: 'ask_user',
      id: 'ask-card-1',
      turnId: 1,
      requestId: 'req-ask-card-1',
      question: '(1/2) 候选 steer 缺 modelId，怎么处理？',
      options: [
        { optionId: 'opt-skip', name: '跳过该候选', kind: 'allow_once' },
        { optionId: 'opt-fallback', name: '回落默认模型', kind: 'allow_once' },
        { optionId: 'opt-reject', name: '跳过', kind: 'reject_once' },
      ],
      createdAt: 100,
    };

    useChatStore.setState({
      sessions: [mockMeta('s-card-ask', { engine: 'dsh', status: 'awaiting', title: 'Codex更新适配' })],
      ui: {
        's-card-ask': makeUi([userMsg('u1', 1, '检查 steer'), askMsg]),
      },
      snoozedDecisions: {},
    });

    const { container } = await mount(
      <LiveSessionCard
        meta={useChatStore.getState().sessions[0]!}
        column="inbox"
        selected={false}
        composerActive={false}
        onActivateComposer={vi.fn()}
        onCollapseComposer={vi.fn()}
        onOpenQuickZoom={vi.fn()}
        onNavigateToSession={vi.fn()}
      />,
    );

    const card = container.querySelector<HTMLElement>('[data-mc-card="s-card-ask"]')!;
    const sheet = card.querySelector<HTMLElement>('[data-permission-sheet="mission-card"]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.textContent).toContain('(1/2) 候选 steer 缺 modelId，怎么处理？');
    expect(sheet.textContent).toContain('跳过该候选');
    expect(sheet.textContent).toContain('回落默认模型');

    // 1. 点击选项直接卡内作答（不跳出总控台，精确透传 sessionId）
    const optBtn = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('回落默认模型'),
    )!;
    await act(async () => {
      optBtn.click();
    });
    expect(answerSpy).toHaveBeenCalledWith({
      sessionId: 's-card-ask',
      requestId: 'req-ask-card-1',
      optionId: 'opt-fallback',
      note: undefined,
    });

    // 2. 点击「稍后决定」在卡内收起为待批复条，再点「回答」重新展开
    const snoozeBtn = sheet.querySelector<HTMLButtonElement>('button[aria-label="先收起，不答复引擎；读完内容后点下方待批复条继续"]')!;
    expect(snoozeBtn).not.toBeNull();
    await act(async () => {
      snoozeBtn.click();
    });
    expect(sheet.textContent).toContain('回答');
    expect(sheet.textContent).not.toContain('回落默认模型');

    const resumeBtn = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '回答',
    )!;
    await act(async () => {
      resumeBtn.click();
    });
    expect(sheet.textContent).toContain('回落默认模型');

    // 3. 自由文本作答也直接走 card 内 input 提交
    const noteInput = sheet.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(noteInput, '改用主会话 modelId');
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = Array.from(sheet.querySelectorAll('button')).find((b) => b.textContent?.includes('发送'))!;
    expect(sendBtn).toBeDefined();
    await act(async () => {
      sendBtn.click();
    });
    expect(answerSpy).toHaveBeenCalledWith({
      sessionId: 's-card-ask',
      requestId: 'req-ask-card-1',
      note: '改用主会话 modelId',
    });
  });

  it('LiveSessionCard 未全量水合仅持 uiPendingRequest 或 liveTail 时仍拉出作答框，且已应答 tail 拦截陈旧 pendingRequest', async () => {
    const askReq: Extract<UnifiedMessage, { kind: 'ask_user' }> = {
      kind: 'ask_user',
      id: 'ask-pending-1',
      turnId: 1,
      requestId: 'req-pending-1',
      question: '未水合时也要弹出选项吗？',
      options: [{ optionId: 'yes', name: '是的', kind: 'allow_once' }],
      createdAt: 200,
    };

    useChatStore.setState({
      sessions: [mockMeta('s-card-unhydrated', { status: 'awaiting', title: '未水合提问' })],
      ui: {
        's-card-unhydrated': makeUi([], {
          hydrated: false,
          pendingRequest: askReq,
        }),
      },
    });

    const { container, root } = await mount(
      <LiveSessionCard
        meta={useChatStore.getState().sessions[0]!}
        column="inbox"
        selected={false}
        composerActive={false}
        onActivateComposer={vi.fn()}
        onCollapseComposer={vi.fn()}
        onOpenQuickZoom={vi.fn()}
        onNavigateToSession={vi.fn()}
      />,
    );

    const card = container.querySelector<HTMLElement>('[data-mc-card="s-card-unhydrated"]')!;
    expect(card.querySelector('[data-permission-sheet="mission-card"]')).not.toBeNull();
    expect(card.textContent).toContain('是的');

    // 若 liveTail 已包含该 requestId 的已作答记录，陈旧 pendingRequest 不得重新弹出
    await act(async () => {
      useLiveTailStore.setState({
        entries: {
          's-card-unhydrated': {
            messages: [
              userMsg('u1', 1, '问题'),
              { ...askReq, answeredOptionId: 'yes' },
              turnEndMsg('te1', 1),
            ],
            maxTurns: 2,
            omittedTurns: 0,
            hasEarlier: false,
            updatedAt: 2000,
            bytes: 128,
            loading: false,
          },
        },
      });
      root.render(
        <LiveSessionCard
          meta={useChatStore.getState().sessions[0]!}
          column="inbox"
          selected={false}
          composerActive={false}
          onActivateComposer={vi.fn()}
          onCollapseComposer={vi.fn()}
          onOpenQuickZoom={vi.fn()}
          onNavigateToSession={vi.fn()}
        />,
      );
    });
    expect(card.querySelector('[data-permission-sheet]')).toBeNull();
  });

  it('实况卡滚到顶部自动续加载更早轮次：保持滚动锚点、支持失败保留正文并重试，短卡在外层顶区上滚也可触发', async () => {
    const buildTurns = (count: number): UnifiedMessage[] => {
      const list: UnifiedMessage[] = [];
      for (let i = 1; i <= count; i += 1) {
        list.push(userMsg(`auto-u-${i}`, i, `轮次问题-${i}`));
        list.push(textMsg(`auto-a-${i}`, i, `轮次回答-${i}`));
        list.push(turnEndMsg(`auto-te-${i}`, i));
      }
      return list;
    };
    const all12 = buildTurns(12);
    const pendingTailResolvers: Array<(ok: boolean) => void> = [];
    let failTenOnce = true;
    const tailSpy = vi.fn(
      (sid: string, maxTurns = 2) =>
        new Promise<{ messages: UnifiedMessage[]; omittedTurns: number | null; hasEarlier: boolean; complete: boolean }>(
          (resolve, reject) => {
            if (sid !== 's-auto-older') {
              resolve({ messages: [], omittedTurns: 0, hasEarlier: false, complete: true });
              return;
            }
            if (maxTurns === 2) {
              const s = turnSliceMod.sliceRecentTurns(all12, 2);
              resolve({
                messages: s.messages,
                omittedTurns: s.omittedTurns,
                hasEarlier: true,
                complete: false,
              });
              return;
            }
            pendingTailResolvers.push((ok) => {
              if (!ok) {
                reject(new Error('tail read temporary error'));
                return;
              }
              const s = turnSliceMod.sliceRecentTurns(all12, maxTurns);
              resolve({
                messages: s.messages,
                omittedTurns: s.omittedTurns,
                hasEarlier: s.omittedTurns > 0,
                complete: s.omittedTurns === 0,
              });
            });
          },
        ),
    );
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesTail = tailSpy;
    useChatStore.setState({
      sessions: [mockMeta('s-auto-older', { status: 'idle', title: '滚动续加载卡', updatedAt: 7000, completedAt: 7000 })],
      ui: { 's-auto-older': makeUi([], { hydrated: false }) },
    });

    const { container } = await mount(<MissionControl />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const card = container.querySelector<HTMLElement>('[data-mc-card="s-auto-older"]')!;
    const scroller = card.querySelector<HTMLElement>('.scroll-quiet')!;
    expect(card.textContent).toContain('轮次回答-11');
    expect(card.textContent).toContain('轮次回答-12');
    expect(card.textContent).not.toContain('轮次回答-10');
    expect(card.textContent).toContain('还有更早 10 轮 · 上滑或点击加载');

    // 模拟真实 DOM 布局度量：行高随实际已渲染的 [data-msg-id] 节点数动态变化，并在 getSnapshotBeforeUpdate → componentDidUpdate 之间发生增长
    const rowHeightPx = 100;
    const measureContentRows = (): HTMLElement[] =>
      Array.from(scroller.querySelectorAll<HTMLElement>('[data-msg-id]')).filter(
        (n) => n.parentElement?.parentElement === scroller,
      );
    const computeDynamicHeight = (): number => 200 + measureContentRows().length * rowHeightPx;
    const clientHeight = 300;
    let scrollTop = 0;
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: clientHeight, left: 0, right: 300, width: 300, height: clientHeight, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    Object.defineProperty(scroller, 'scrollHeight', { get: computeDynamicHeight, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(v, Math.max(0, computeDynamicHeight() - clientHeight)));
      },
      configurable: true,
    });
    // 初始先对齐底部
    scrollTop = computeDynamicHeight() - clientHeight;

    // 为当前与新前插的消息行提供视口坐标（依赖实时 DOM 顺序与 scrollTop）
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const getRectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === scroller) {
        return { top: 0, bottom: clientHeight, left: 0, right: 300, width: 300, height: clientHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if (this.dataset?.msgId && scroller.contains(this)) {
        const rows = measureContentRows();
        const idx = rows.indexOf(this);
        if (idx >= 0) {
          const top = idx * rowHeightPx - scrollTop;
          return { top, bottom: top + rowHeightPx, left: 0, right: 300, width: 300, height: rowHeightPx, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
        }
      }
      return origGetRect.call(this);
    });

    try {
      // 用户上滑到接近卡片顶部 (scrollTop -> 40) -> 自动触发 maxTurns=10 请求
      const bottomBeforeScroll = computeDynamicHeight() - clientHeight;
      await act(async () => {
        scrollTop = bottomBeforeScroll;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
        scrollTop = 40;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      expect(tailSpy).toHaveBeenCalledWith('s-auto-older', 10);
      // 请求在途：已有 11/12 轮保持可见，顶部展示「正在加载更早对话…」
      expect(card.textContent).toContain('正在加载更早对话…');
      expect(card.textContent).toContain('轮次回答-12');

      // 本次 10 轮请求失败：正文保留，顶部展示失败重试提示；点击重试仍请求 10 轮（不跳成 18）
      if (failTenOnce) {
        failTenOnce = false;
        await act(async () => {
          pendingTailResolvers.shift()?.(false);
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(card.textContent).toContain('轮次回答-12');
      expect(card.textContent).toContain('加载更早对话失败 · 点击重试');
      const retryPill = card.querySelector<HTMLButtonElement>('button[data-mc-load-earlier]')!;
      await act(async () => {
        retryPill.click();
      });
      expect(tailSpy).toHaveBeenLastCalledWith('s-auto-older', 10);

      // 记录前插前首条可见行，10 轮成功落盘后 DOM 头部增加 8 轮（24 条消息、24 行 = +2400px），锚点应把 scrollTop 精确归位到 40 + delta
      const rowsBeforeTen = measureContentRows().length;
      await act(async () => {
        pendingTailResolvers.shift()?.(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      const rowsAddedTen = measureContentRows().length - rowsBeforeTen;
      expect(rowsAddedTen).toBeGreaterThan(0);
      expect(card.textContent).toContain('轮次回答-3');
      expect(card.textContent).toContain('轮次回答-10');
      expect(card.textContent).toContain('还有更早 2 轮 · 上滑或点击加载');
      expect(scrollTop).toBe(40 + rowsAddedTen * rowHeightPx);
      expect(useChatStore.getState().missionZoomSessionId).toBeNull();
      expect(useChatStore.getState().ui['s-auto-older']?.hydrated).toBe(false);

      // 继续上滑到新顶部 -> 自动触发 18 轮，彻底加载完第 1/2 轮并移除顶部胶囊
      await act(async () => {
        scrollTop = 30;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      expect(tailSpy).toHaveBeenLastCalledWith('s-auto-older', 18);
      await act(async () => {
        pendingTailResolvers.shift()?.(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(card.textContent).toContain('轮次回答-1');
      expect(card.textContent).toContain('轮次回答-2');
      expect(card.querySelector('[data-mc-load-earlier]')).toBeNull();
    } finally {
      getRectSpy.mockRestore();
    }

    // 验证全量已水合运行卡（uiHydrated=true）滚到顶部直接本地步进扩轮（零额外 IPC，且不重置贴底）
    tailSpy.mockClear();
    await act(async () => {
      useChatStore.setState({
        sessions: [mockMeta('s-hydrated-run', { status: 'running', title: '运行中长会话', updatedAt: 9999 })],
        ui: { 's-hydrated-run': makeUi(buildTurns(12), { hydrated: true }) },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    const runCard = container.querySelector<HTMLElement>('[data-mc-card="s-hydrated-run"]')!;
    const runScroller = runCard.querySelector<HTMLElement>('.scroll-quiet')!;
    expect(runCard.textContent).not.toContain('轮次回答-10');
    expect(runCard.textContent).toContain('还有更早 10 轮 · 上滑或点击加载');
    let runScrollTop = 500;
    Object.defineProperty(runScroller, 'scrollHeight', { get: () => 800, configurable: true });
    Object.defineProperty(runScroller, 'clientHeight', { get: () => 300, configurable: true });
    Object.defineProperty(runScroller, 'scrollTop', {
      get: () => runScrollTop,
      set: (v: number) => { runScrollTop = v; },
      configurable: true,
    });
    await act(async () => {
      runScrollTop = 500;
      runScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      runScrollTop = 20;
      runScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(runCard.textContent).toContain('轮次回答-3');
    expect(runCard.textContent).toContain('还有更早 2 轮 · 上滑或点击加载');
    expect(tailSpy).not.toHaveBeenCalled();

    // 验证短卡（scrollHeight <= clientHeight）在无外层滚动偏移时 wheel 上滚也能自动触发，而在外层已滚动时不劫持外层滚动
    const shortCardParent = document.createElement('div');
    shortCardParent.style.overflowY = 'auto';
    let outerScrollHeight = 1200;
    let outerClientHeight = 600;
    let outerScrollTop = 200;
    Object.defineProperty(shortCardParent, 'scrollHeight', { get: () => outerScrollHeight, configurable: true });
    Object.defineProperty(shortCardParent, 'clientHeight', { get: () => outerClientHeight, configurable: true });
    Object.defineProperty(shortCardParent, 'scrollTop', { get: () => outerScrollTop, configurable: true });
    const shortLoadSpy = vi.fn(async () => true);

    const shortMountHost = document.createElement('div');
    shortCardParent.appendChild(shortMountHost);
    document.body.appendChild(shortCardParent);
    const shortRoot = createRoot(shortMountHost);
    try {
      await act(async () => {
        shortRoot.render(
          <SessionStreamBody
            surface="mission-card"
            sessionId="s-short-wheel"
            messages={buildTurns(4)}
            maxTurns={2}
            onLoadEarlier={shortLoadSpy}
          />,
        );
      });
      const shortScroller = shortMountHost.querySelector<HTMLElement>('.scroll-quiet')!;
      Object.defineProperty(shortScroller, 'scrollHeight', { get: () => 200, configurable: true });
      Object.defineProperty(shortScroller, 'clientHeight', { get: () => 300, configurable: true });
      Object.defineProperty(shortScroller, 'scrollTop', { get: () => 0, configurable: true });

      // 外层看板不在顶部 (outerScrollTop=200)：短卡内 wheel 上滚不劫持外层滚轮
      await act(async () => {
        shortScroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      });
      expect(shortLoadSpy).not.toHaveBeenCalled();

      // 外层看板回到顶部 (outerScrollTop=0)：短卡内 wheel 上滚立即触发卡内续加载
      outerScrollTop = 0;
      await act(async () => {
        shortScroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      });
      expect(shortLoadSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        shortRoot.unmount();
      });
      shortCardParent.remove();
    }

    // 验证已展开到 10 轮的尾段卡片收到流式 delta/put op 时仍保持 10 轮窗口，不被 applyLiveTailOps 裁回 2 轮
    const opsTail: UnifiedMessage[] = buildTurns(10);
    resetLiveTailStoreForTest();
    const s10 = turnSliceMod.sliceRecentTurns(opsTail, 10);
    useLiveTailStore.setState({
      entries: {
        's-ops-keep': {
          messages: s10.messages,
          maxTurns: 10,
          omittedTurns: 2,
          hasEarlier: true,
          updatedAt: 5000,
          bytes: 512,
          loading: false,
        },
      },
      turnLimits: { 's-ops-keep': 10 },
    });
    const newMsg = userMsg('ops-u-11', 11, '第11轮新消息');
    applyLiveTailOps('s-ops-keep', [{ op: 'put', id: newMsg.id, afterId: 'auto-te-10', msg: newMsg }], false);
    const updatedEntry = useLiveTailStore.getState().entries['s-ops-keep'];
    expect(updatedEntry?.maxTurns).toBe(10);
    expect(updatedEntry?.messages.map((m) => m.id)).toContain('auto-a-2');
    expect(updatedEntry?.messages.map((m) => m.id)).toContain('ops-u-11');
  });

  it('Quick Zoom 关闭离场动画窗口内立即隐藏并 inert 弹窗内 PermissionSheet，同时保活重开输入草稿', async () => {
    vi.useFakeTimers();
    const askMsg: UnifiedMessage = {
      kind: 'ask_user',
      id: 'ask-leave-1',
      turnId: 1,
      requestId: 'req-leave-1',
      question: '允许执行测试命令？',
      allowFreeText: true,
      options: [
        { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'deny', name: '跳过', kind: 'reject_once' },
      ],
      createdAt: 100,
    };
    const msgs = [userMsg('u-leave-1', 1, '运行检查'), askMsg];
    useChatStore.setState({
      sessions: [mockMeta('s-zoom-leave', { status: 'awaiting', title: '离场单卡验证' })],
      ui: {
        's-zoom-leave': makeUi(msgs, { hydrated: true }),
      },
    });

    const visibleSheets = (): HTMLElement[] =>
      Array.from(document.body.querySelectorAll<HTMLElement>('[data-permission-sheet]')).filter(
        (el) => !el.hasAttribute('hidden') && !el.hasAttribute('inert'),
      );

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const card = container.querySelector('[data-mc-card="s-zoom-leave"]')!;
    expect(visibleSheets()).toHaveLength(1);
    expect(card.querySelector('[data-permission-sheet="mission-card"]')).not.toBeNull();

    // 打开 Quick Zoom：底层卡片让渡，仅弹窗内挂载并可见 PermissionSheet，并录入草稿文本
    const zoomBtn = card.querySelector<HTMLButtonElement>('button[aria-label="放大视图"]')!;
    await act(async () => {
      zoomBtn.click();
    });
    const windowRoot = document.body.querySelector('[data-layer-root="window"]')!;
    const zoomSurface = windowRoot.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    expect(zoomSurface).not.toBeNull();
    expect(visibleSheets()).toHaveLength(1);
    expect(zoomSurface.querySelector('[data-permission-sheet="chat"]')).not.toBeNull();
    expect(card.querySelector('[data-permission-sheet]')).toBeNull();

    const noteInput = zoomSurface.querySelector<HTMLInputElement>('[data-permission-sheet] input')!;
    expect(noteInput).not.toBeNull();
    const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setInputValue?.call(noteInput, '离场重开草稿保活');
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(noteInput.value).toBe('离场重开草稿保活');

    // 按 Escape 关闭 Quick Zoom：离场动画期间弹窗内 PermissionSheet 保持挂载但立即 hidden + inert，可见交互卡唯一且落回卡片
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(windowRoot.querySelector('[data-layer-source="mission.quickZoom"]')).not.toBeNull();
    const hidingZoomSheet = zoomSurface.querySelector<HTMLElement>('[data-permission-sheet]');
    expect(hidingZoomSheet).not.toBeNull();
    expect(hidingZoomSheet?.hasAttribute('hidden')).toBe(true);
    expect(hidingZoomSheet?.hasAttribute('inert')).toBe(true);
    expect(hidingZoomSheet?.getAttribute('aria-hidden')).toBe('true');
    expect(card.querySelector('[data-permission-sheet="mission-card"]')).not.toBeNull();
    expect(visibleSheets()).toHaveLength(1);

    // 在离场动画窗口内（100ms）再次打开 Quick Zoom：草稿保留完整
    await act(async () => {
      vi.advanceTimersByTime(100);
      zoomBtn.click();
    });
    const reopenedZoomSheet = windowRoot.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"] [data-permission-sheet]');
    expect(reopenedZoomSheet?.hasAttribute('hidden')).toBe(false);
    expect(reopenedZoomSheet?.hasAttribute('inert')).toBe(false);
    expect(reopenedZoomSheet?.querySelector<HTMLInputElement>('input')?.value).toBe('离场重开草稿保活');

    // 再次 Escape 并等待离场动画结束后彻底卸载，卡片继续保持唯一 1 张审批卡
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(resolveMotionMs(MOTION_MODAL, 200) + 100);
    });
    expect(windowRoot.querySelector('[data-layer-source="mission.quickZoom"]')).toBeNull();
    expect(visibleSheets()).toHaveLength(1);
  });

  it('点击未读实况/概览卡片放大视图时同步标为已读，并保留 interrupted 状态不跨栏', async () => {
    const markReadSpy = vi.fn().mockResolvedValue(undefined);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMarkRead = markReadSpy;

    useChatStore.setState({
      sessions: [
        mockMeta('s-live-unread', { status: 'idle', completedAt: 5000, updatedAt: 5000, unread: true }),
        mockMeta('s-overview-unread', { status: 'idle', completedAt: 4000, updatedAt: 4000, unread: true }),
        mockMeta('s-int-unread', { status: 'idle', interrupted: { at: 3000 }, unread: true, updatedAt: 3000 }),
      ],
      ui: {
        's-live-unread': makeUi([textMsg('t-live', 1, '实况未读回复')]),
        's-overview-unread': makeUi([textMsg('t-ov', 1, '概览未读回复')]),
        's-int-unread': makeUi([]),
      },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <MissionControl />
      </>,
    );

    const rightZone = container.querySelector('[data-mc-board]')!.children[1]!;
    expect(rightZone.textContent).toContain('2 未读');
    expect(container.querySelector('[data-mc-card="s-live-unread"] [data-mc-unread-dot]')).not.toBeNull();

    // 1. 实况卡点击 [放大视图] → 立即标为已读（keepInterrupted: true），卡面/右区/Zoom 均消未读
    const liveZoomBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-live-unread"] button[aria-label="放大视图"]',
    )!;
    await act(async () => {
      liveZoomBtn.click();
    });

    expect(markReadSpy).toHaveBeenCalledWith('s-live-unread', { keepInterrupted: true });
    expect(useChatStore.getState().missionZoomSessionId).toBe('s-live-unread');
    expect(useChatStore.getState().sessions.find((s) => s.id === 's-live-unread')?.unread).toBe(false);
    expect(container.querySelector('[data-mc-card="s-live-unread"] [data-mc-unread-dot]')).toBeNull();
    expect(rightZone.textContent).toContain('1 未读');

    const zoomSurface = document.body.querySelector<HTMLElement>('[data-layer-source="mission.quickZoom"]')!;
    expect(zoomSurface).not.toBeNull();
    expect(zoomSurface.querySelector('[data-mc-unread-dot]')).toBeNull();
    expect(zoomSurface.querySelector('button[aria-label="标记已读"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(useChatStore.getState().sessions.find((s) => s.id === 's-live-unread')?.unread).toBe(false);

    // 2. 被打断且带未读的卡片点击 [放大视图] → 仅清 unread，保留 interrupted 且留在被打断泳道
    markReadSpy.mockClear();
    const intZoomBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-int-unread"] button[aria-label="放大视图"]',
    )!;
    await act(async () => {
      intZoomBtn.click();
    });
    expect(markReadSpy).toHaveBeenCalledWith('s-int-unread', { keepInterrupted: true });
    const intAfter = useChatStore.getState().sessions.find((s) => s.id === 's-int-unread');
    expect(intAfter?.unread).toBe(false);
    expect(intAfter?.interrupted).toEqual({ at: 3000 });
    expect(container.querySelector('[data-mc-interrupted-grid] [data-mc-card="s-int-unread"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    // 3. 概览卡点击 [放大视图] → 同样标为已读
    markReadSpy.mockClear();
    const viewGroup = container.querySelector('[role="group"][aria-label="视图模式"]')!;
    const overviewBtn = Array.from(viewGroup.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('概览'),
    )!;
    await act(async () => {
      overviewBtn.click();
    });
    const ovZoomBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-overview-unread"] button[aria-label="放大视图"]',
    )!;
    await act(async () => {
      ovZoomBtn.click();
    });
    expect(markReadSpy).toHaveBeenCalledWith('s-overview-unread', { keepInterrupted: true });
    expect(useChatStore.getState().sessions.find((s) => s.id === 's-overview-unread')?.unread).toBe(false);
    expect(container.querySelector('[data-mc-card="s-overview-unread"] [data-mc-unread-dot]')).toBeNull();
    expect(rightZone.textContent).not.toContain('1 未读');
    expect(rightZone.textContent).not.toContain('全部标为已读');

    // 4. 实况卡内嵌 Composer 升格放大（onPromoteZoom）同样标为已读
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    const liveBtn = Array.from(viewGroup.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('实况'),
    )!;
    await act(async () => {
      liveBtn.click();
    });
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === 's-live-unread' ? { ...m, unread: true } : m,
        ),
      }));
    });
    expect(container.querySelector('[data-mc-card="s-live-unread"] [data-mc-unread-dot]')).not.toBeNull();

    const replyBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-live-unread"] button[aria-label="回复或追问"]',
    )!;
    await act(async () => {
      replyBtn.click();
    });
    const cardEditor = container.querySelector<HTMLElement>(
      '[data-mc-card="s-live-unread"] [contenteditable="true"]',
    )!;
    Object.defineProperty(cardEditor, 'scrollHeight', { value: 120, configurable: true });
    await act(async () => {
      setEditorTextAndCaret(cardEditor, '草稿内容触发放大');
    });
    const promoteBtn = container.querySelector<HTMLButtonElement>(
      '[data-mc-card="s-live-unread"] button[aria-label="放大输入框"]',
    )!;
    markReadSpy.mockClear();
    await act(async () => {
      promoteBtn.click();
    });
    expect(markReadSpy).toHaveBeenCalledWith('s-live-unread', { keepInterrupted: true });
    expect(useChatStore.getState().missionZoomSessionId).toBe('s-live-unread');
    expect(useChatStore.getState().sessions.find((s) => s.id === 's-live-unread')?.unread).toBe(false);
    expect(container.querySelector('[data-mc-card="s-live-unread"] [data-mc-unread-dot]')).toBeNull();
  });
});
