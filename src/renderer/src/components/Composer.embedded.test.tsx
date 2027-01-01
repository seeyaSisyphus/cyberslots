// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import LayerRoot from '../layers/LayerRoot';
import { LayerScopeProvider } from '../layers/LayerScope';
import { reset as resetLayerStore } from '../layers/layerStore';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import { resetQueueDispatchForTest } from '../store/chatStoreRuntime';
import { useRaceStore } from '../store/raceStore';
import { useToastStore } from '../store/toastStore';
import { resetPlanWorktreeIsolateCacheForTest } from '../hooks/usePlanWorktreeIsolate';
import Composer, { TowerToggle, type ComposerHandoverState } from './Composer';
import DialogFrame from './DialogFrame';
import { resolveComposerHostPolicy } from './composer/composerHostPolicy';
import { SwarmBoardModalHost } from './SwarmRail';
import { MOTION_MODAL, resolveMotionMs } from '../lib/motionTokens';
import PopoverSurface from './PopoverSurface';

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

const SID = 's-embedded-1';
const OTHER_SID = 's-embedded-2';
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
    modelId: 'm1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    capabilities: { goal: true, goalLiveEdit: true, swarm: true, steer: true, compact: true, fork: true },
    ...overrides,
  };
}

function makeUi(over: Partial<SessionUiState> = {}): SessionUiState {
  return {
    hydrated: true,
    messages: [],
    models: { current: 'm1', available: ['m1', 'm2'] },
    modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
    commands: [],
    usage: { used: 1000, size: 2000 },
    ...over,
  };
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

describe('Composer 嵌入式宿主策略、无活跃会话隔离、window scope 浮层堆叠与 Swarm 宿主机抑重', () => {
  let sessionPromptSpy: ReturnType<typeof vi.fn>;
  let sessionSetGoalSpy: ReturnType<typeof vi.fn>;
  let sessionGoalControlSpy: ReturnType<typeof vi.fn>;
  let sessionCancelSpy: ReturnType<typeof vi.fn>;
  let sessionCompactSpy: ReturnType<typeof vi.fn>;
  let sessionSetPlanModeSpy: ReturnType<typeof vi.fn>;
  let sessionSetModelSpy: ReturnType<typeof vi.fn>;
  let sessionSetEffortSpy: ReturnType<typeof vi.fn>;
  let sessionSwarmBoardSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetLayerStore();
    resetQueueDispatchForTest();
    resetPlanWorktreeIsolateCacheForTest();
    useToastStore.setState({ active: null });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();

    sessionPromptSpy = vi.fn().mockResolvedValue(undefined);
    sessionSetGoalSpy = vi.fn().mockResolvedValue(undefined);
    sessionGoalControlSpy = vi.fn().mockResolvedValue(undefined);
    sessionCancelSpy = vi.fn().mockResolvedValue({});
    sessionCompactSpy = vi.fn().mockResolvedValue(undefined);
    sessionSetPlanModeSpy = vi.fn().mockResolvedValue(true);
    sessionSetModelSpy = vi.fn().mockResolvedValue(undefined);
    sessionSetEffortSpy = vi.fn().mockResolvedValue(undefined);
    sessionSwarmBoardSpy = vi.fn().mockResolvedValue({ posts: [], total: 0 });

    window.cyberslots = new Proxy(
      {
        sessionPrompt: sessionPromptSpy,
        sessionGoalSet: sessionSetGoalSpy,
        sessionGoalControl: sessionGoalControlSpy,
        sessionCancel: sessionCancelSpy,
        sessionCompact: sessionCompactSpy,
        sessionSetPlanMode: sessionSetPlanModeSpy,
        sessionSetModel: sessionSetModelSpy,
        sessionSetEffort: sessionSetEffortSpy,
        sessionSwarmBoard: sessionSwarmBoardSpy,
        sessionChangesList: vi.fn().mockResolvedValue([]),
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        worktreeMergePrecheck: vi
          .fn()
          .mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
        cronList: vi.fn().mockResolvedValue([]),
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
        browserUse: { enabled: false },
        computerUse: false,
        defaultPermissionMode: 'default',
        composerLayout: {},
      } as never,
      activeSessionId: null,
      homeView: 'dashboard',
      missionZoomSessionId: null,
      sessions: [mockMeta(SID), mockMeta(OTHER_SID, { engine: 'kimi', modelId: 'k1' })],
      ui: {
        [SID]: makeUi(),
        [OTHER_SID]: makeUi({ models: { current: 'k1', available: ['k1', 'k2'] } }),
      },
      codexCatalog: [
        { slug: 'm1', displayName: 'M1', efforts: ['low', 'high'], defaultEffort: 'low' },
        { slug: 'm2', displayName: 'M2', efforts: ['low', 'high'], defaultEffort: 'low' },
      ],
      codexDefaultModel: 'm1',
      codexDefaultEffort: 'low',
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: null,
      piModels: [],
      sending: {},
      dispatching: {},
      dispatchAcked: {},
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
      planDismissed: {},
      dismissedChanges: {},
      dismissedContextOverflow: {},
      dismissedSwarm: {},
      dismissedTower: {},
      computer: { ownerSessionId: null } as never,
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
    document.body.innerHTML = '';
  });

  it('activeSessionId === null 时全链路显式寻址 sessionId：send / goal / setGoalTo / controlGoal / cancelSession / compactSession / Ctrl+Tab / Ctrl+M / Ctrl+E', async () => {
    const { container } = await mount(<Composer sessionId={SID} hostMode="mission-zoom" />);
    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;

    // 1. 普通 send
    await act(async () => {
      setEditorTextAndCaret(editor, '普通发送测试');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click();
      await Promise.resolve();
    });
    expect(sessionPromptSpy).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, text: '普通发送测试' }),
    );
    // 发送回执后的 dispatchAcked 交接闩会保持停止钮直到回合起跑/收尾；本用例只测显式寻址，
    // 显式模拟回合已收尾（清掉交接闩）以便继续测 Goal 模式按钮。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      useChatStore.setState({ dispatchAcked: {} });
    });

    // 2. Goal 模式发送 → setGoalTo(SID, ...)
    const goalToggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.querySelector('svg.lucide-target'),
    )!;
    await act(async () => {
      goalToggle.click();
    });
    await act(async () => {
      setEditorTextAndCaret(editor, '实现嵌入输入');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="创建目标"]')!.click();
      await Promise.resolve();
    });
    expect(sessionSetGoalSpy).toHaveBeenCalledWith(SID, '实现嵌入输入', undefined, expect.any(String));

    // 3. GoalBar controlGoal('pause', SID)
    await act(async () => {
      useChatStore.setState({
        goals: {
          [SID]: { objective: '实现嵌入输入', status: 'active', tokensUsed: 10, timeUsedSeconds: 1 },
        },
      });
    });
    const pauseGoalBtn = container.querySelector<HTMLButtonElement>('button[aria-label="暂停"]')!;
    expect(pauseGoalBtn).not.toBeNull();
    await act(async () => {
      pauseGoalBtn.click();
      await Promise.resolve();
    });
    expect(sessionGoalControlSpy).toHaveBeenCalledWith(SID, 'pause');

    // 4. ContextRing compactSession(SID)
    const ctxBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.querySelector('svg[viewBox="0 0 17 17"]'),
    )!;
    expect(ctxBtn).toBeDefined();
    await act(async () => {
      ctxBtn.click();
    });
    const compactBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('开始压缩'),
    )!;
    expect(compactBtn).toBeDefined();
    await act(async () => {
      compactBtn.click();
      await Promise.resolve();
    });
    expect(sessionCompactSpy).toHaveBeenCalledWith(SID);

    // 关闭 ContextRing 浮层后（ContextRing 刻意保持开启显示状态，打开期间应阻断全局热键）再测 Ctrl+Tab
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    // 5. Ctrl+Tab → setPlanMode(!isPlan, SID)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true }));
    });
    expect(sessionSetPlanModeSpy).toHaveBeenCalledWith(SID, true);

    // 6. Ctrl+M → changeSessionModel(SID, 'm2')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true }));
    });
    expect(sessionSetModelSpy).toHaveBeenCalledWith(SID, 'm2');

    // 7. Ctrl+E → changeSessionEffort(SID, 'high')
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true }));
    });
    expect(sessionSetEffortSpy).toHaveBeenCalledWith(SID, 'high');

    // 8. running 状态且输入为空 → 点击停止调用 cancelSession(SID)
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === SID ? { ...m, status: 'running' } : m)),
      }));
    });
    const stopBtn = container.querySelector<HTMLButtonElement>('button[aria-label="停止"]')!;
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    expect(sessionCancelSpy).toHaveBeenCalledWith(SID);

    // 9. missionZoomSessionId 开启期间，mission-card 必须抑制 Ctrl+Tab / Ctrl+M / Ctrl+E
    sessionSetPlanModeSpy.mockClear();
    sessionSetModelSpy.mockClear();
    sessionSetEffortSpy.mockClear();
    await act(async () => {
      useChatStore.setState({ missionZoomSessionId: SID });
    });
    const { container: cardHost } = await mount(<Composer sessionId={OTHER_SID} hostMode="mission-card" />);
    expect(cardHost.querySelector('[data-composer-embedded="mission-card"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true }));
    });
    // 只有 mission-zoom（SID）响应快捷键，mission-card（OTHER_SID）被静默拦截
    expect(sessionSetPlanModeSpy).not.toHaveBeenCalledWith(OTHER_SID, expect.anything());
    expect(sessionSetModelSpy).not.toHaveBeenCalledWith(OTHER_SID, expect.anything());
  });

  it('三种宿主策略 (chat / mission-card / mission-zoom) 行为与 TopRails 裁剪契约', async () => {
    expect(resolveComposerHostPolicy('chat')).toMatchObject({
      mode: 'chat',
      expandBehavior: 'float',
      topRailsFilter: 'all',
      portalMenus: false,
      compactAutocomplete: false,
      autoFocusOnMount: true,
      allowRaceAction: true,
      allowExpandAction: true,
      allowSwarmModalHost: true,
      showOnboardingTip: true,
      showCollapseAction: false,
    });
    expect(resolveComposerHostPolicy('mission-card')).toMatchObject({
      mode: 'mission-card',
      expandBehavior: 'promote-zoom',
      topRailsFilter: 'card-compact',
      portalMenus: true,
      compactAutocomplete: true,
      autoFocusOnMount: true,
      allowRaceAction: false,
      allowExpandAction: true,
      allowSwarmModalHost: false,
      showOnboardingTip: false,
      showCollapseAction: true,
    });
    expect(resolveComposerHostPolicy('mission-zoom')).toMatchObject({
      mode: 'mission-zoom',
      expandBehavior: 'none',
      topRailsFilter: 'all',
      portalMenus: true,
      compactAutocomplete: false,
      autoFocusOnMount: false,
      allowRaceAction: true,
      allowExpandAction: false,
      allowSwarmModalHost: false,
      showOnboardingTip: false,
      showCollapseAction: false,
    });

    const planText: UnifiedMessage = {
      kind: 'plan',
      id: 'p-list',
      turnId: 1,
      entries: [{ content: '完成拆分', status: 'in_progress' }],
      createdAt: 101,
    };

    useChatStore.setState({
      sessions: [mockMeta(SID, { status: 'running' })],
      ui: {
        [SID]: makeUi({
          messages: [planText],
          usage: { used: 3000, size: 2000 }, // 触发 ContextOverflowRail
        }),
      },
      goals: {
        [SID]: { objective: '保持目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 },
      },
      queues: {
        [SID]: [{ id: 'q1', text: '排队消息' }],
      },
    });

    // A) chat 宿主：使用 ComposerExpandShell（非 embedded），渲染 OnboardingTip、Race 按钮与完整 TopRails
    const { container: chatContainer, root: chatRoot } = await mount(<Composer sessionId={SID} hostMode="chat" />);
    expect(chatContainer.querySelector('[data-composer-embedded]')).toBeNull();
    expect(chatContainer.querySelector('[data-testid="composer-onboarding-tip"]')).not.toBeNull();
    expect(chatContainer.textContent).toContain('完成拆分'); // PlanWidget
    expect(chatContainer.textContent).toContain('保持目标'); // GoalBar
    expect(chatContainer.textContent).toContain('排队消息'); // QueuePanel
    expect(chatContainer.querySelector<HTMLElement>('[data-queue-scroll]')!.style.maxHeight).toBe('min(184px, 32vh)');
    expect(chatContainer.querySelector('svg.lucide-triangle-alert')).not.toBeNull(); // ContextOverflowRail
    await act(async () => chatRoot.unmount());
    roots.pop();

    // B) mission-card 宿主：card-compact 只留 Queue + Goal，隐藏 Onboarding/Plan/Overflow，右上收起且支持 promote-zoom
    const onCollapseSpy = vi.fn();
    const onPromoteZoomSpy = vi.fn<(h: ComposerHandoverState) => void>();
    const { container: cardContainer, root: cardRoot } = await mount(
      <Composer
        sessionId={SID}
        hostMode="mission-card"
        onCollapse={onCollapseSpy}
        onPromoteZoom={onPromoteZoomSpy}
      />,
    );
    const cardShell = cardContainer.querySelector<HTMLElement>('[data-composer-embedded="mission-card"]')!;
    expect(cardShell).not.toBeNull();
    expect(cardShell.className).not.toContain('border-t');
    expect(cardShell.className.split(/\s+/)).toContain('bg-bg');
    expect(cardShell.className).not.toContain('bg-bg-panel');
    // 外框 LiveSessionCard 为 rounded-card(16px)，内嵌壳留 6px 对称左右/底距配 rounded-[10px](10px) 严格同心；
    // TopRails 无缩进一体并入输入盒内部顶部（data-top-rails="embedded"、rounded-t-[9px]、无外边框），
    // 行条左图标 / ChipInput px-[11px] / 底栏 pl-1 与消息流 px-[18px] 共线于 18px，收起钮移入底栏避免撞接缝
    expect(cardShell.className).toContain('px-1.5');
    expect(cardShell.className).toContain('pb-1.5');
    expect(cardShell.className).toContain('min-h-0');
    expect(cardShell.className).toContain('shrink');
    expect(cardContainer.querySelector<HTMLElement>('[data-composer-frame]')!.className).toContain('min-h-0');
    expect(cardContainer.querySelector<HTMLElement>('[data-composer-frame]')!.className).toContain('flex-1');
    const cardComposer = cardContainer.querySelector<HTMLElement>('[data-composer-card]')!;
    expect(cardComposer.className).toContain('min-h-0');
    expect(cardComposer.className).toContain('shrink');
    expect(cardComposer.className).toContain('rounded-[10px]');
    expect(cardComposer.previousElementSibling).toBeNull();
    const cardRails = cardComposer.firstElementChild as HTMLElement;
    expect(cardRails.getAttribute('data-top-rails')).toBe('embedded');
    expect(cardRails.className).toContain('rounded-t-[9px]');
    expect(cardRails.className).not.toContain('border ');
    expect(cardRails.className).not.toContain('mx-3');
    expect(cardRails.className).not.toContain('[&>*:last-child]:border-b-0');
    expect(cardContainer.querySelector<HTMLElement>('[data-composer-input]')!.className).toContain('px-[11px]');
    const cardBar = cardComposer.lastElementChild as HTMLElement;
    expect(cardBar.className).toContain('pl-1');
    expect(cardBar.className).toContain('pr-1.5');
    expect(cardBar.className).toContain('pb-1.5');
    expect(cardBar.querySelector('button[aria-label="收起输入框"]')).not.toBeNull();
    const cardBarBtns = cardBar.querySelectorAll<HTMLButtonElement>('button');
    expect(cardBarBtns[cardBarBtns.length - 1]!.className.split(/\s+/)).toEqual(expect.arrayContaining(['h-7', 'w-7']));
    expect(cardContainer.querySelector('[data-testid="composer-onboarding-tip"]')).toBeNull();
    expect(cardContainer.textContent).toContain('保持目标');
    expect(cardContainer.textContent).toContain('排队消息');
    expect(cardContainer.querySelector<HTMLElement>('[data-queue-scroll]')!.style.maxHeight).toBe('min(128px, 24vh)');
    expect(cardContainer.textContent).not.toContain('完成拆分');
    expect(cardContainer.querySelector('svg.lucide-triangle-alert')).toBeNull();

    const collapseBtn = cardContainer.querySelector<HTMLButtonElement>('button[aria-label="收起输入框"]')!;
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn.click();
    });
    expect(onCollapseSpy).toHaveBeenCalledTimes(1);

    // 模拟输入溢出（scrollHeight > 88）→ 显示角落放大按钮并点击触发 onPromoteZoom
    const cardEditor = cardContainer.querySelector<HTMLElement>('[contenteditable="true"]')!;
    Object.defineProperty(cardEditor, 'scrollHeight', { value: 120, configurable: true });
    await act(async () => {
      setEditorTextAndCaret(cardEditor, '长文本触发升格', 3);
    });
    const promoteBtn = cardContainer.querySelector<HTMLButtonElement>('button[aria-label="放大输入框"]')!;
    expect(promoteBtn).not.toBeNull();
    await act(async () => {
      promoteBtn.click();
    });
    expect(onPromoteZoomSpy).toHaveBeenCalledWith(
      expect.objectContaining({ text: '长文本触发升格', caretOffset: 3 }),
    );
    await act(async () => cardRoot.unmount());
    roots.pop();

    // C) mission-zoom 宿主：恢复全量 TopRails，无收起/放大按钮，无 OnboardingTip，且默认不抢焦点
    const { container: zoomContainer } = await mount(<Composer sessionId={SID} hostMode="mission-zoom" />);
    const zoomShell = zoomContainer.querySelector<HTMLElement>('[data-composer-embedded="mission-zoom"]')!;
    expect(zoomShell).not.toBeNull();
    expect(zoomShell.className).not.toContain('border-t');
    // 外框 MissionControlQuickZoom 为 rounded-modal(24px)，内嵌输入盒回归 chat 同款 rounded-modal(24px) + rounded-t-xl(12px) TopRails + h-8 w-8 同心圆钮
    expect(zoomShell.className).toContain('px-3');
    expect(zoomShell.className).toContain('pb-3');
    const zoomComposer = zoomContainer.querySelector<HTMLElement>('[data-composer-card]')!;
    expect(zoomComposer.className).toContain('rounded-modal');
    const zoomRails = zoomComposer.previousElementSibling as HTMLElement;
    expect(zoomRails.getAttribute('data-top-rails')).toBe('stacked');
    expect(zoomRails.className).toContain('rounded-t-xl');
    expect(zoomRails.className).toContain('[&>*:last-child]:border-b-0');
    const zoomBar = zoomComposer.lastElementChild as HTMLElement;
    expect(zoomBar.className).toContain('pr-2');
    expect(zoomBar.className).toContain('pb-2');
    const zoomBarBtns = zoomBar.querySelectorAll<HTMLButtonElement>('button');
    expect(zoomBarBtns[zoomBarBtns.length - 1]!.className.split(/\s+/)).toEqual(expect.arrayContaining(['h-8', 'w-8']));
    expect(zoomContainer.querySelector('[data-testid="composer-onboarding-tip"]')).toBeNull();
    expect(zoomContainer.querySelector('button[aria-label="收起输入框"]')).toBeNull();
    expect(zoomContainer.querySelector('button[aria-label="放大输入框"]')).toBeNull();
    expect(zoomContainer.textContent).toContain('完成拆分');
    expect(zoomContainer.querySelector<HTMLElement>('[data-queue-scroll]')!.style.maxHeight).toBe('min(184px, 32vh)');
    expect(zoomContainer.querySelector('svg.lucide-triangle-alert')).not.toBeNull();
  });

  it('LayerScopeProvider scope="window" 内 Dropdown / ContextRing PopoverSurface 自动抬升 zIndex >= 65/70 且阻断冒泡，Lightbox 正确叠加', async () => {
    const parentClickSpy = vi.fn();
    useChatStore.setState({
      draftAttachments: {
        [SID]: [{ name: 'preview.png', path: '/tmp/preview.png', isImage: true, preview: 'data:image/png;base64,AA==' }],
      },
    });

    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <div onClick={parentClickSpy}>
          <LayerScopeProvider scope="window">
            <Composer sessionId={SID} hostMode="mission-zoom" />
          </LayerScopeProvider>
        </div>
      </>,
    );

    // 1. Dropdown（+ 菜单，portalMenus=true）在 window scope 下遮罩 zIndex >= 65、面板 zIndex >= 70
    const plusBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.querySelector('svg.lucide-plus'),
    )!;
    await act(async () => {
      plusBtn.click();
    });
    const dropdownBackdrop = Array.from(document.body.querySelectorAll<HTMLElement>('.fixed.inset-0')).find(
      (el) => Number(el.style.zIndex) >= 65,
    )!;
    expect(dropdownBackdrop).toBeDefined();
    expect(Number(dropdownBackdrop.style.zIndex)).toBeGreaterThanOrEqual(65);
    const dropdownPanel = dropdownBackdrop.nextElementSibling as HTMLElement;
    expect(Number(dropdownPanel.style.zIndex)).toBeGreaterThanOrEqual(70);

    // 点击面板与遮罩不得冒泡到外层弹窗
    parentClickSpy.mockClear();
    await act(async () => {
      dropdownPanel.click();
    });
    expect(parentClickSpy).not.toHaveBeenCalled();
    await act(async () => {
      dropdownBackdrop.click();
    });
    expect(parentClickSpy).not.toHaveBeenCalled();

    // 2. ContextRing PopoverSurface 在 window scope 下遮罩 zIndex >= 65、面板 zIndex >= 70
    const ctxBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.querySelector('svg[viewBox="0 0 17 17"]'),
    )!;
    await act(async () => {
      ctxBtn.click();
    });
    const popoverPanel = document.body.querySelector<HTMLElement>('[data-airspace-popover]')!;
    expect(popoverPanel).not.toBeNull();
    expect(Number(popoverPanel.style.zIndex)).toBeGreaterThanOrEqual(70);
    const popoverBackdrop = popoverPanel.previousElementSibling as HTMLElement;
    expect(Number(popoverBackdrop.style.zIndex)).toBeGreaterThanOrEqual(65);

    parentClickSpy.mockClear();
    await act(async () => {
      popoverPanel.click();
    });
    expect(parentClickSpy).not.toHaveBeenCalled();
    await act(async () => {
      popoverBackdrop.click();
    });
    expect(parentClickSpy).not.toHaveBeenCalled();

    // 3. Lightbox 在 window scope 下通过 ColumnOverlay 父 W 提升到 window root（priority=50 > DialogFrame z-40）
    const thumbBtn = container.querySelector<HTMLButtonElement>('button[title="preview.png"]')!;
    expect(thumbBtn).not.toBeNull();
    await act(async () => {
      thumbBtn.click();
    });
    const windowRoot = document.body.querySelector('[data-layer-root="window"]')!;
    const lightboxLayer = windowRoot.querySelector<HTMLElement>('[data-layer-scope="window"][data-layer-priority="50"]')!;
    expect(lightboxLayer).not.toBeNull();
    expect(Number(lightboxLayer.style.zIndex)).toBeGreaterThanOrEqual(5_000_000);
  });

  it('allowSwarmModalHost={false} 抑制嵌入式 Composer 重复挂载 SwarmBoardModalHost', async () => {
    useChatStore.setState({
      ui: {
        [SID]: makeUi({
          swarmSnapshot: {
            status: 'ok',
            title: 'Swarm Test',
            swarmDone: false,
            postCount: 1,
            recentPosts: [],
            members: [{ name: 'worker', role: 'worker', state: 'working', conversationId: 'conv-1' }],
          } as never,
        }),
      },
    });

    // 外部（模拟 MissionControl 顶层）只挂载 1 个 SwarmBoardModalHost，Composer 设 allowSwarmModalHost={false}
    const { container } = await mount(
      <>
        <LayerRoot scope="window" />
        <SwarmBoardModalHost />
        <Composer sessionId={SID} hostMode="mission-zoom" allowSwarmModalHost={false} />
      </>,
    );

    // 展开 SwarmRail 并点击「打开消息板」
    const swarmTitle = Array.from(container.querySelectorAll('span')).find((s) =>
      s.textContent?.includes('Swarm Test'),
    )!;
    expect(swarmTitle).toBeDefined();
    await act(async () => {
      swarmTitle.closest('button, div[role="button"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true })) ??
        swarmTitle.click();
    });
    const openBoardBtn = container.querySelector<HTMLButtonElement>('[data-swarm-open-board="1"]')!;
    expect(openBoardBtn).not.toBeNull();
    await act(async () => {
      openBoardBtn.click();
    });

    // 全文档仅存在 1 个 Swarm 消息板弹窗（证明 Composer 未二次挂载 SwarmBoardModalHost）
    expect(document.body.querySelectorAll('[role="dialog"]').length).toBe(1);

    // R3: 关闭 Swarm 消息板期间 SwarmBoardModalHost 保留 DialogFrame 走完离场动画后再卸载
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelectorAll('[role="dialog"]').length).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(resolveMotionMs(MOTION_MODAL, 200) + 60);
    });
    expect(document.body.querySelectorAll('[role="dialog"]').length).toBe(0);
    vi.useRealTimers();
  });

  it('K1: window scope 下带 anchor 且 overlay={false} 的 Tower Dropdown 进入 windowRoot 且低于后开的 z-40 DialogFrame 与 Lightbox', async () => {
    (window.cyberslots as unknown as Record<string, unknown>).sessionTowerBranches = vi
      .fn()
      .mockResolvedValue({ kind: 'ok', current: 'main', branches: ['main', 'feat'] });
    useChatStore.setState({
      sessions: [
        mockMeta(SID, {
          engine: 'kimi',
          capabilities: { goal: true, steer: true, fork: true, compact: true, tower: true },
        }),
      ],
      ui: { [SID]: makeUi() },
      draftAttachments: {
        [SID]: [{ name: 'preview.png', path: '/tmp/preview.png', isImage: true, preview: 'data:image/png;base64,AA==' }],
      },
      dismissedTower: {},
    });

    const { container, root } = await mount(
      <>
        <LayerRoot scope="window" />
        <LayerScopeProvider scope="window">
          <TowerToggle sessionId={SID} />
          <Composer sessionId={SID} hostMode="mission-zoom" />
        </LayerScopeProvider>
      </>,
    );

    const towerBtn = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      towerBtn.click();
      await Promise.resolve();
    });

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const dropdownPanel = Array.from(windowRoot.querySelectorAll<HTMLElement>('div')).find(
      (el) => Number(el.style.zIndex) >= 4_000_000,
    )!;
    expect(dropdownPanel).toBeDefined();
    expect(dropdownPanel.parentElement).toBe(windowRoot);

    // 后开的 z-40 DialogFrame（如 SwarmBoardDialog）必须按 seq 叠在旧 Dropdown 之上
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerScopeProvider scope="window">
            <TowerToggle sessionId={SID} />
            <Composer sessionId={SID} hostMode="mission-zoom" />
          </LayerScopeProvider>
          <DialogFrame open onClose={() => {}} source="test.z40.swarm" ariaLabel="swarm-board">
            <div>swarm board</div>
          </DialogFrame>
        </>,
      );
    });
    const newerZ40Dialog = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.z40.swarm"]')!;
    expect(newerZ40Dialog).not.toBeNull();
    expect(Number(newerZ40Dialog.style.zIndex)).toBeGreaterThan(Number(dropdownPanel.style.zIndex));

    const thumbBtn = container.querySelector<HTMLButtonElement>('button[title="preview.png"]')!;
    await act(async () => {
      thumbBtn.click();
    });

    const lightboxLayer = windowRoot.querySelector<HTMLElement>('[data-layer-scope="window"][data-layer-priority="50"]')!;
    expect(lightboxLayer).not.toBeNull();
    expect(Number(lightboxLayer.style.zIndex)).toBeGreaterThan(Number(dropdownPanel.style.zIndex));
  });

  it('K2: Quick Zoom 内展开 PopoverSurface / Dropdown 时抑制 Ctrl+M / Ctrl+E / Ctrl+Tab 热键', async () => {
    useChatStore.setState({
      missionZoomSessionId: SID,
      activeSessionId: null,
      sessions: [mockMeta(SID, { engine: 'codex', modelId: 'm1' })],
      ui: { [SID]: makeUi({ models: { current: 'm1', available: ['m1', 'm2'] } }) },
      codexCatalog: [
        { slug: 'm1', displayName: 'M1', efforts: ['low', 'high'], defaultEffort: 'low' },
        { slug: 'm2', displayName: 'M2', efforts: ['low', 'high'], defaultEffort: 'low' },
      ],
    });

    const anchorEl = document.createElement('button');
    document.body.appendChild(anchorEl);
    const anchorRef = { current: anchorEl };

    const { root } = await mount(
      <>
        <LayerRoot scope="window" />
        <LayerScopeProvider scope="window">
          <Composer sessionId={SID} hostMode="mission-zoom" />
          <PopoverSurface open anchorRef={anchorRef} source="test.k2.popover">
            <div>open-menu</div>
          </PopoverSurface>
        </LayerScopeProvider>
      </>,
    );

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(sessionSetModelSpy).not.toHaveBeenCalled();
    expect(sessionSetEffortSpy).not.toHaveBeenCalled();
    expect(sessionSetPlanModeSpy).not.toHaveBeenCalled();

    // 菜单关闭（或离场态 leaving）后恢复快捷键
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerScopeProvider scope="window">
            <Composer sessionId={SID} hostMode="mission-zoom" />
            <PopoverSurface open leaving anchorRef={anchorRef} source="test.k2.popover">
              <div>leaving-menu</div>
            </PopoverSurface>
          </LayerScopeProvider>
        </>,
      );
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(sessionSetModelSpy).toHaveBeenCalledWith(SID, 'm2');
    anchorEl.remove();
  });

  it('K3: running 状态或相同目标文案下 setGoalTo 失败时如实向 onSent 报告 failed', async () => {
    const sentOutcomes: string[] = [];
    sessionSetGoalSpy.mockRejectedValue(new Error('rpc goal fail'));
    useChatStore.setState({
      sessions: [mockMeta(SID, { status: 'running' })],
      ui: { [SID]: makeUi() },
      goals: {
        [SID]: { objective: '相同目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } as never,
      },
    });

    const { container, root } = await mount(
      <Composer
        sessionId={SID}
        hostMode="mission-zoom"
        initialGoalMode
        onSent={(outcome) => sentOutcomes.push(outcome)}
      />,
    );
    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
    await act(async () => {
      setEditorTextAndCaret(editor, '相同目标');
    });
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentOutcomes).toEqual(['failed']);

    // 空闲态且已有同文案 Goal 时，setGoalTo 失败回滚后同样向 onSent 报告 'failed'
    sentOutcomes.length = 0;
    useChatStore.setState({
      sessions: [mockMeta(SID, { status: 'idle' })],
      goals: {
        [SID]: { objective: '相同目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } as never,
      },
    });
    await act(async () => {
      root.render(
        <Composer
          key="k3-idle"
          sessionId={SID}
          hostMode="mission-zoom"
          initialGoalMode
          onSent={(outcome) => sentOutcomes.push(outcome)}
        />,
      );
    });
    const editorIdle = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
    await act(async () => {
      setEditorTextAndCaret(editorIdle, '相同目标');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="创建目标"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentOutcomes).toEqual(['failed']);
  });

  it('mission-zoom 放开赛马入口并显式传递宿主 sessionId、收起 Quick Zoom；mission-card 仍隐藏赛马按钮与 RaceModeHint', async () => {
    const planDocMsg: UnifiedMessage = {
      kind: 'text',
      id: 'plan-doc-1',
      turnId: 1,
      text: '# 待实施计划',
      streaming: false,
      planDoc: true,
      createdAt: 100,
    };
    useRaceStore.setState({
      races: {},
      activeRaceId: null,
      raceViews: {},
      setupOpen: false,
      setupCloneSource: null,
      setupPrefill: null,
      setupHostSessionId: null,
    });
    useChatStore.setState({
      activeSessionId: null,
      homeView: 'dashboard',
      missionZoomSessionId: SID,
      sessions: [mockMeta(SID, { status: 'idle' })],
      ui: {
        [SID]: makeUi({ messages: [planDocMsg] }),
      },
    });

    // mission-card：保持干净，底栏赛马按钮隐匿（inert/hidden）且不挂载 RaceModeHint
    const { container: cardContainer, root: cardRoot } = await mount(
      <Composer sessionId={SID} hostMode="mission-card" />,
    );
    const cardRaceItem = cardContainer
      .querySelector('[data-testid="race-setup-trigger"]')
      ?.closest('[data-composer-bar-item]');
    expect(cardRaceItem?.getAttribute('data-composer-bar-item')).toBe('hidden');
    expect(cardRaceItem?.getAttribute('aria-hidden')).toBe('true');
    expect(cardContainer.querySelector('[data-testid="race-mode-hint"]')).toBeNull();
    await act(async () => cardRoot.unmount());
    roots.pop();

    // mission-zoom：露出赛马按钮与 RaceModeHint；点击赛马按钮写入 setupHostSessionId 并关闭 Quick Zoom
    const { container: zoomContainer, root: zoomRoot } = await mount(
      <Composer sessionId={SID} hostMode="mission-zoom" />,
    );
    const raceBtn = zoomContainer.querySelector<HTMLButtonElement>('[data-testid="race-setup-trigger"]');
    expect(raceBtn).not.toBeNull();
    expect(raceBtn?.closest('[data-composer-bar-item]')?.getAttribute('data-composer-bar-item')).toBe('visible');
    expect(zoomContainer.querySelector('[data-testid="race-mode-hint"]')).not.toBeNull();
    await act(async () => {
      raceBtn!.click();
    });
    expect(useRaceStore.getState().setupOpen).toBe(true);
    expect(useRaceStore.getState().setupHostSessionId).toBe(SID);
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    // 重置后点击 RaceModeHint 快捷入口：同样写入 setupHostSessionId 并关闭 Quick Zoom
    useRaceStore.getState().closeSetup();
    useChatStore.setState({ missionZoomSessionId: SID });
    const hintBtn = zoomContainer.querySelector<HTMLButtonElement>('[data-testid="race-mode-hint"] button');
    expect(hintBtn).not.toBeNull();
    await act(async () => {
      hintBtn!.click();
    });
    expect(useRaceStore.getState().setupOpen).toBe(true);
    expect(useRaceStore.getState().setupHostSessionId).toBe(SID);
    expect(useRaceStore.getState().setupPrefill?.mode).toBe('plan_only');
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();

    // openRace 显式传宿主 sessionId：关闭 Quick Zoom 并在 activeSessionId 为空时记录 raceViews
    useRaceStore.getState().closeSetup();
    useChatStore.setState({ missionZoomSessionId: SID, activeSessionId: null });
    await act(async () => {
      useRaceStore.getState().openRace('race-from-zoom', SID);
    });
    expect(useChatStore.getState().missionZoomSessionId).toBeNull();
    expect(useRaceStore.getState().activeRaceId).toBe('race-from-zoom');
    expect(useRaceStore.getState().raceViews[SID]).toBe('race-from-zoom');

    await act(async () => zoomRoot.unmount());
    roots.pop();
  });
});
