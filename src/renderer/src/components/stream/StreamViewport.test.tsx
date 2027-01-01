// @vitest-environment jsdom
/**
 * StreamViewport & ConversationColumnShell & LayerSurface Portal 归零运行时契约测试。
 *
 * 1. Capability Matrix：4 类统一对话宿主（main / sidechat / mission-zoom / mission-card）
 *    的所有能力开关与滚动属性均严格服从 SURFACE_PROFILES 单一真源；
 * 2. Portal Context 归零：在 <ConversationColumnShell surface="mission-zoom"> 内经 <LayerSurface>
 *    打开的 Portal 浮层内部读取 useOptionalConversationSurface() 必须归零为 null；
 * 3. 无静默默认（Fail-fast）：脱壳调用 useConversationSurface()、无壳无参挂载 StreamViewport、
 *    或 StreamViewport surface 与外层 ConversationColumnShell 冲突时必须显式抛错。
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import LayerRoot from '../../layers/LayerRoot';
import { LayerScopeProvider } from '../../layers/LayerScope';
import LayerSurface from '../../layers/LayerSurface';
import { reset as resetLayerStore } from '../../layers/layerStore';
import { useChatStore } from '../../store/chatStore';
import ColumnOverlay from '../ColumnOverlay';
import PermissionSheet from '../PermissionSheet';
import PopoverSurface from '../PopoverSurface';
import QuestionPin from '../QuestionPin';
import { Select } from '../Select';
import { Tip } from '../Tip';
import TurnRail from '../TurnRail';
import UndoConfirmDialog from '../UndoConfirmDialog';
import {
  ConversationColumnShell,
  useConversationSurface,
  useConversationSurfaceState,
  useOptionalConversationSurface,
} from './ConversationColumnShell';
import { type UnifiedConversationSurface } from './conversationSurface';
import { StreamViewport } from './StreamViewport';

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

function makeMessages(): UnifiedMessage[] {
  return [
    { kind: 'user', id: 'u-1', turnId: 1, text: '第一轮提问', createdAt: 1 },
    { kind: 'text', id: 'a-1', turnId: 1, text: '第一轮回答', streaming: false, createdAt: 2 },
    { kind: 'turn_end', id: 'te-1', turnId: 1, stopReason: 'end_turn', createdAt: 3 },
    { kind: 'user', id: 'u-2', turnId: 2, text: '第二轮提问', createdAt: 4 },
    {
      kind: 'ask_user',
      id: 'ask-1',
      turnId: 2,
      createdAt: 5,
      requestId: 'req-sv-1',
      question: '请确认视口契约？',
      options: [{ optionId: 'ok', name: '确认', kind: 'allow_once' }],
    },
  ];
}

describe('StreamViewport · ConversationColumnShell · Portal 归零契约', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    resetLayerStore();
    window.cyberslots = new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        turnUsageCosts: vi.fn(async () => []),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)) },
    ) as unknown as typeof window.cyberslots;
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    resetLayerStore();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it.each<{
    surface: UnifiedConversationSurface;
    dataChatScroll: boolean;
    scrollerTabIndex: boolean;
    scrollerFocusRing: boolean;
    scrollerQuiet: boolean;
    scrollerHoverExpand: boolean;
    overscrollContain: boolean;
    turnRailEnabled: boolean;
    turnRailCompactHit: boolean;
    questionPinEnabled: boolean;
    backToBottomEnabled: boolean;
    permissionHostMode: 'chat' | 'mission-card';
  }>([
    {
      surface: 'main',
      dataChatScroll: true,
      scrollerTabIndex: true,
      scrollerFocusRing: false,
      scrollerQuiet: false,
      scrollerHoverExpand: true,
      overscrollContain: false,
      turnRailEnabled: true,
      turnRailCompactHit: false,
      questionPinEnabled: true,
      backToBottomEnabled: true,
      permissionHostMode: 'chat',
    },
    {
      surface: 'sidechat',
      dataChatScroll: false,
      scrollerTabIndex: false,
      scrollerFocusRing: false,
      scrollerQuiet: false,
      scrollerHoverExpand: false,
      overscrollContain: false,
      turnRailEnabled: true,
      turnRailCompactHit: false,
      questionPinEnabled: true,
      backToBottomEnabled: true,
      permissionHostMode: 'chat',
    },
    {
      surface: 'mission-zoom',
      dataChatScroll: false,
      scrollerTabIndex: true,
      scrollerFocusRing: true,
      scrollerQuiet: true,
      scrollerHoverExpand: true,
      overscrollContain: true,
      turnRailEnabled: true,
      turnRailCompactHit: true,
      questionPinEnabled: true,
      backToBottomEnabled: true,
      permissionHostMode: 'chat',
    },
    {
      surface: 'mission-card',
      dataChatScroll: false,
      scrollerTabIndex: false,
      scrollerFocusRing: false,
      scrollerQuiet: true,
      scrollerHoverExpand: true,
      overscrollContain: false,
      turnRailEnabled: false,
      turnRailCompactHit: false,
      questionPinEnabled: false,
      backToBottomEnabled: true,
      permissionHostMode: 'mission-card',
    },
  ])(
    '$surface：能力开关、TurnRail 命中宽、data-chat-scroll、焦点语义与 PermissionSheet 符合独立产品契约',
    async (expected) => {
      const { surface } = expected;
      const sid = `s-sv-${surface}`;
      const messages = makeMessages();
      useChatStore.setState({
        sessions: [
          {
            id: sid,
            engine: 'omp',
            title: sid,
            cwd: '/ws',
            chatMode: 'work',
            modelId: 'default',
            permissionMode: 'default',
            planMode: false,
            status: 'awaiting',
            createdAt: 0,
            updatedAt: 0,
            pinned: false,
          },
        ],
        activeSessionId: sid,
        settings: { language: 'zh', sendKey: 'enter', workspaces: [] } as never,
        ui: {
          [sid]: {
            hydrated: true,
            messages,
            models: { current: 'default', available: [] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
          },
        } as never,
        snoozedDecisions: {},
      });

      const scrollRef = createRef<HTMLDivElement>();
      const contentRef = createRef<HTMLDivElement>();
      const stick = {
        scrollRef,
        contentRef,
        atBottom: false,
        onScroll: vi.fn(),
        scrollToBottom: vi.fn(),
        interrupt: vi.fn(),
      };

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);

      await act(async () => {
        root.render(
          <ConversationColumnShell surface={surface}>
            <StreamViewport sessionId={sid} messages={messages} stick={stick} />
          </ConversationColumnShell>,
        );
      });

      // 滚出首条提问以触发 QuestionPin 判定
      const scroller = host.querySelector<HTMLElement>(`[data-stream-surface="${surface}"]`)!;
      expect(scroller).not.toBeNull();
      const u1 = scroller.querySelector<HTMLElement>('[data-msg-id="u-1"]')!;
      Object.defineProperty(u1, 'offsetTop', { value: 10, configurable: true });
      Object.defineProperty(u1, 'offsetHeight', { value: 36, configurable: true });
      scroller.scrollTop = 120;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(100);
      });

      expect(scroller.hasAttribute('data-chat-scroll')).toBe(expected.dataChatScroll);
      expect(scroller.getAttribute('tabindex') === '0').toBe(expected.scrollerTabIndex);
      expect(scroller.className.includes('focus-visible:ring-')).toBe(expected.scrollerFocusRing);
      expect(scroller.getAttribute('role')).toBe(expected.scrollerTabIndex ? 'region' : null);
      expect(Boolean(scroller.getAttribute('aria-label'))).toBe(expected.scrollerTabIndex);
      expect(scroller.classList.contains('scroll-quiet')).toBe(expected.scrollerQuiet);
      expect(scroller.classList.contains('mc-scroll')).toBe(expected.scrollerHoverExpand);
      expect(scroller.classList.contains('overscroll-contain')).toBe(expected.overscrollContain);

      // 滚动条槽位类名矩阵：main 走 12px 宽命中槽（pr-3 + stable gutter + mc-scroll），sidechat 保持 4px 窄槽
      const scrollerTokens = scroller.className.split(/\s+/);
      if (surface === 'main') {
        expect(scrollerTokens).toEqual(expect.arrayContaining(['mc-scroll', 'pr-3', '[scrollbar-gutter:stable]']));
        expect(scrollerTokens).not.toContain('pr-5');
      } else if (surface === 'sidechat') {
        expect(scrollerTokens).not.toContain('mc-scroll');
        expect(scrollerTokens).toContain('pr-5');
      } else if (surface === 'mission-zoom') {
        expect(scrollerTokens).toEqual(expect.arrayContaining(['mc-scroll', 'pl-3', 'pr-0', '[scrollbar-gutter:stable]']));
      } else {
        expect(scrollerTokens).toEqual(expect.arrayContaining(['mc-scroll', 'pl-[18px]', 'pr-[6px]', '[scrollbar-gutter:stable]']));
      }

      const turnRailEl = host.querySelector<HTMLElement>('[data-turn-rail]');
      expect(Boolean(turnRailEl)).toBe(expected.turnRailEnabled);
      if (expected.turnRailEnabled) {
        const tick = turnRailEl!.querySelector<HTMLButtonElement>('button[title="跳转到这一轮问答"]')!;
        expect(tick).not.toBeNull();
        expect(tick.className).toContain(expected.turnRailCompactHit ? 'w-5' : 'w-9');
      }

      expect(Boolean(host.querySelector('[data-question-pin]'))).toBe(expected.questionPinEnabled);
      expect(Boolean(host.querySelector('[data-back-to-bottom]'))).toBe(expected.backToBottomEnabled);
      expect(host.querySelector('[data-permission-sheet]')?.getAttribute('data-permission-sheet')).toBe(
        expected.permissionHostMode,
      );
    },
  );

  it('空态占位、atBottom 切换、BackToBottom 点击、jump 打断跟随、wrapList 与 suppressPermissionSheet 生效', async () => {
    const sid = 's-sv-interactions';
    const messages = makeMessages();
    useChatStore.setState({
      sessions: [
        {
          id: sid,
          engine: 'omp',
          title: sid,
          cwd: '/ws',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          status: 'awaiting',
          createdAt: 0,
          updatedAt: 0,
          pinned: false,
        },
      ],
      activeSessionId: sid,
      settings: { language: 'zh', sendKey: 'enter', workspaces: [] } as never,
      ui: {
        [sid]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      snoozedDecisions: {},
    });

    const scrollRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    const onScrollSpy = vi.fn();
    const scrollToBottomSpy = vi.fn();
    const interruptSpy = vi.fn();
    const stick = {
      scrollRef,
      contentRef,
      atBottom: true,
      onScroll: onScrollSpy,
      scrollToBottom: scrollToBottomSpy,
      interrupt: interruptSpy,
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 1. 空消息：渲染 emptyContent，不挂载 BackToBottom / TurnRail / QuestionPin
    await act(async () => {
      root.render(
        <ConversationColumnShell surface="main">
          <StreamViewport
            sessionId={sid}
            messages={[]}
            stick={stick}
            emptyContent={<div data-empty-marker="">暂无内容</div>}
          />
        </ConversationColumnShell>,
      );
    });
    expect(host.querySelector('[data-empty-marker]')).not.toBeNull();
    expect(host.querySelector('[data-back-to-bottom]')).toBeNull();
    expect(host.querySelector('[data-turn-rail]')).toBeNull();
    expect(host.querySelector('[data-question-pin]')).toBeNull();

    // 2. 有消息但 atBottom=true：BackToBottom 隐藏；onScroll 触发回调；wrapList 正常包裹 MessageList
    await act(async () => {
      root.render(
        <ConversationColumnShell surface="main">
          <StreamViewport
            sessionId={sid}
            messages={messages}
            stick={stick}
            wrapList={(list) => <div data-wrapped-list="">{list}</div>}
          />
        </ConversationColumnShell>,
      );
    });
    expect(host.querySelector('[data-wrapped-list] [data-msg-id="u-1"]')).not.toBeNull();
    expect(host.querySelector('[data-back-to-bottom]')).toBeNull();

    const scroller = host.querySelector<HTMLElement>('[data-stream-surface="main"]')!;
    scroller.scrollTo = vi.fn() as unknown as typeof scroller.scrollTo;
    const u1 = scroller.querySelector<HTMLElement>('[data-msg-id="u-1"]')!;
    const u2 = scroller.querySelector<HTMLElement>('[data-msg-id="u-2"]')!;
    Object.defineProperty(u1, 'offsetTop', { value: 24, configurable: true });
    Object.defineProperty(u1, 'offsetHeight', { value: 36, configurable: true });
    Object.defineProperty(u2, 'offsetTop', { value: 400, configurable: true });
    Object.defineProperty(u2, 'offsetHeight', { value: 36, configurable: true });
    scroller.scrollTop = 120;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(100);
    });
    expect(onScrollSpy).toHaveBeenCalled();

    // 3. atBottom=false：BackToBottom 显露并接线 scrollToBottom；QuestionPin 与 TurnRail 跳转均走 fallback stick.interrupt
    await act(async () => {
      root.render(
        <ConversationColumnShell surface="main">
          <StreamViewport
            sessionId={sid}
            messages={messages}
            stick={{ ...stick, atBottom: false }}
            wrapList={(list) => <div data-wrapped-list="">{list}</div>}
          />
        </ConversationColumnShell>,
      );
    });
    const backBtn = host.querySelector<HTMLButtonElement>('[data-back-to-bottom]')!;
    expect(backBtn).not.toBeNull();
    await act(async () => {
      backBtn.click();
    });
    expect(scrollToBottomSpy).toHaveBeenCalledTimes(1);

    const pinBtn = host.querySelector<HTMLButtonElement>('[data-question-pin] button')!;
    expect(pinBtn).not.toBeNull();
    await act(async () => {
      pinBtn.click();
    });
    expect(interruptSpy).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 10, behavior: 'smooth' });

    const tickBtn = host.querySelector<HTMLButtonElement>('[data-turn-rail] button')!;
    await act(async () => {
      tickBtn.click();
    });
    expect(interruptSpy).toHaveBeenCalledTimes(2);

    // 4. mission-card：未抑制时带 min-h-[72px] 与 PermissionSheet；suppressPermissionSheet=true 时两者同步撤销
    await act(async () => {
      root.render(
        <ConversationColumnShell surface="mission-card">
          <StreamViewport sessionId={sid} messages={messages} stick={stick} />
        </ConversationColumnShell>,
      );
    });
    const cardScrollerWrap = host.querySelector<HTMLElement>('[data-stream-surface="mission-card"]')!.parentElement!;
    expect(cardScrollerWrap.className).toContain('min-h-[72px]');
    expect(host.querySelector('[data-permission-sheet="mission-card"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <ConversationColumnShell surface="mission-card">
          <StreamViewport sessionId={sid} messages={messages} stick={stick} suppressPermissionSheet />
        </ConversationColumnShell>,
      );
    });
    const suppressedWrap = host.querySelector<HTMLElement>('[data-stream-surface="mission-card"]')!.parentElement!;
    expect(suppressedWrap.className).not.toContain('min-h-[72px]');
    expect(host.querySelector('[data-permission-sheet]')).toBeNull();

    // 5. hidePermissionSheet=true：保持挂载但立即 hidden + inert + aria-hidden，且从空态新到达请求时同样立即补齐 inert
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          [sid]: { ...s.ui[sid]!, messages: [] },
        },
      }));
      root.render(
        <ConversationColumnShell surface="mission-zoom">
          <StreamViewport sessionId={sid} messages={[]} stick={stick} hidePermissionSheet />
        </ConversationColumnShell>,
      );
    });
    expect(host.querySelector('[data-permission-sheet]')).toBeNull();

    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          [sid]: { ...s.ui[sid]!, messages },
        },
      }));
      root.render(
        <ConversationColumnShell surface="mission-zoom">
          <StreamViewport sessionId={sid} messages={messages} stick={stick} hidePermissionSheet />
        </ConversationColumnShell>,
      );
    });
    const hiddenSheet = host.querySelector<HTMLElement>('[data-permission-sheet="chat"]')!;
    expect(hiddenSheet).not.toBeNull();
    expect(hiddenSheet.hasAttribute('hidden')).toBe(true);
    expect(hiddenSheet.hasAttribute('inert')).toBe(true);
    expect(hiddenSheet.getAttribute('aria-hidden')).toBe('true');
  });

  it('LayerSurface / PopoverSurface / Tip / Select / UndoConfirmDialog / SideChat 跨 Portal 归零，内联降级不误归零且禁止跨界缺失 prop 回退', async () => {
    function SurfaceProbe({ label }: { label: string }): JSX.Element {
      const s = useOptionalConversationSurface();
      const state = useConversationSurfaceState();
      return (
        <span data-probe={label} data-portal-reset={String(state.isPortalReset)}>
          {s === null ? 'null' : s}
        </span>
      );
    }

    const anchorRef = createRef<HTMLButtonElement>();
    const itemsAnchorRef = createRef<HTMLDivElement>();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <ConversationColumnShell surface="mission-zoom">
            <SurfaceProbe label="inside-shell" />
            <button ref={anchorRef} type="button">
              锚点
            </button>
            <LayerSurface mounted={true} active={true} mode="window" source="test.portalReset">
              <SurfaceProbe label="layer-portal" />
            </LayerSurface>
            {/* 无 LayerRoot("column") 且无 fallbackScope="window" → 走 inline return content 降级，不得误归零 */}
            <LayerSurface mounted={true} active={true} mode="column" source="test.inlineFallback">
              <SurfaceProbe label="layer-inline" />
            </LayerSurface>
            <PopoverSurface open={true} anchorRef={anchorRef} onDismiss={vi.fn()} source="test.popoverReset">
              <SurfaceProbe label="popover-portal" />
            </PopoverSurface>
            <Tip content={<SurfaceProbe label="tip-portal" />} delay={0}>
              <button data-tip-trigger="" type="button">
                悬停
              </button>
            </Tip>
            <div ref={itemsAnchorRef}>
              <Select aria-label="test-select-options" value="a" onChange={vi.fn()}>
                <option value="a">选项A</option>
              </Select>
              <Select
                aria-label="test-select-items"
                value="m1"
                onChange={vi.fn()}
                searchable
                searchPlaceholder="搜索模型"
                items={[
                  { value: 'm1', label: 'Model One' },
                  { value: 'm2', label: 'Model Two' },
                ]}
              />
            </div>
            <UndoConfirmDialog
              preview={{ files: [], unattributed: 0 }}
              onConfirm={() => new Promise<void>(() => {})}
              onClose={vi.fn()}
            />
          </ConversationColumnShell>
          {/* SideChatPanel 作用域隔离：parent scope 为 window 时内部 ColumnOverlay 不落入主列，而是提升至 window root 并归零 */}
          <LayerScopeProvider scope="column">
            <div data-fake-main-column="">
              <LayerRoot scope="column" />
            </div>
            <LayerScopeProvider scope="window">
              <ConversationColumnShell surface="sidechat">
                <ColumnOverlay source="test.sidechatColumnOverlay">
                  <SurfaceProbe label="sidechat-promoted-overlay" />
                </ColumnOverlay>
              </ConversationColumnShell>
            </LayerScopeProvider>
          </LayerScopeProvider>
        </>,
      );
    });

    expect(host.querySelector('[data-probe="inside-shell"]')?.textContent).toBe('mission-zoom');
    expect(host.querySelector('[data-probe="inside-shell"]')?.getAttribute('data-portal-reset')).toBe('false');
    expect(host.querySelector('[data-probe="layer-inline"]')?.textContent).toBe('mission-zoom');
    expect(host.querySelector('[data-probe="layer-inline"]')?.getAttribute('data-portal-reset')).toBe('false');

    for (const label of ['layer-portal', 'popover-portal', 'sidechat-promoted-overlay']) {
      const probe = document.body.querySelector(`[data-probe="${label}"]`);
      expect(probe, label).not.toBeNull();
      expect(probe?.textContent, label).toBe('null');
      expect(probe?.getAttribute('data-portal-reset'), label).toBe('true');
    }
    const windowRoot = document.body.querySelector('[data-layer-root="window"]')!;
    const mainColRoot = host.querySelector('[data-layer-root="column"]')!;
    expect(windowRoot.querySelector('[data-probe="sidechat-promoted-overlay"]')).not.toBeNull();
    expect(mainColRoot.querySelector('[data-probe="sidechat-promoted-overlay"]')).toBeNull();

    // 触发 Tip、Select (options 与 items 两种 Portal 模式) 及 UndoConfirmDialog 进度 Portal 验证其完整挂载进 document.body
    const tipTrigger = host.querySelector<HTMLElement>('[data-tip-trigger]')!;
    await act(async () => {
      tipTrigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, clientX: 10, clientY: 10 }));
      vi.advanceTimersByTime(10);
    });
    const tipProbe = document.body.querySelector('[data-probe="tip-portal"]');
    expect(tipProbe?.textContent).toBe('null');
    expect(tipProbe?.getAttribute('data-portal-reset')).toBe('true');

    const selectOptionsTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="test-select-options"]')!;
    await act(async () => {
      selectOptionsTrigger.click();
    });
    expect(document.body.querySelector('[role="listbox"] [data-value="a"]')).not.toBeNull();

    const selectItemsTrigger = host.querySelector<HTMLButtonElement>('button[aria-label="test-select-items"]')!;
    await act(async () => {
      selectItemsTrigger.click();
    });
    expect(document.body.querySelector('[role="combobox"][placeholder="搜索模型"]')).not.toBeNull();

    const undoConfirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('回退'),
    )!;
    expect(undoConfirmBtn).not.toBeNull();
    await act(async () => {
      undoConfirmBtn.click();
    });
    expect(document.body.querySelector('[data-airspace-safe="undo-progress-top-center"]')).not.toBeNull();

    // 跨 PopoverSurface Portal 边界直接挂消费组件（含 hostMode="chat" 缺 columnLayout 的 PermissionSheet）必须 fail-fast 抛错
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onWinError = (ev: Event): void => ev.preventDefault();
    window.addEventListener('error', onWinError);
    try {
      const badHost = document.createElement('div');
      document.body.appendChild(badHost);
      const badRoot = createRoot(badHost);
      const badAnchor = createRef<HTMLDivElement>();
      const scrollRef = createRef<HTMLDivElement>();
      for (const node of [
        <QuestionPin key="qp" sessionId="s-p" scrollRef={scrollRef} />,
        <PermissionSheet key="ps-empty" sessionId="s-p" />,
        <PermissionSheet key="ps-missing-layout" sessionId="s-p" hostMode="chat" />,
        <TurnRail key="tr" sessionId="s-p" scrollRef={scrollRef} />,
      ]) {
        expect(() => {
          act(() => {
            badRoot.render(
              <ConversationColumnShell surface="mission-zoom">
                <div ref={badAnchor} />
                <PopoverSurface open={true} anchorRef={badAnchor} source="test.badConsumer">
                  {node}
                </PopoverSurface>
              </ConversationColumnShell>,
            );
          });
        }).toThrow('across a portal boundary');
      }
      act(() => badRoot.unmount());
      badHost.remove();
    } finally {
      window.removeEventListener('error', onWinError);
      errSpy.mockRestore();
    }
  });

  it('Fail-fast 无静默默认值：脱壳调用、无壳无参挂载、或上下文冲突均显式抛错', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onWinError = (ev: Event): void => ev.preventDefault();
    window.addEventListener('error', onWinError);
    try {
      function NakedConsumer(): JSX.Element {
        return <span>{useConversationSurface()}</span>;
      }
      const h1 = document.createElement('div');
      const r1 = createRoot(h1);
      expect(() => {
        act(() => {
          r1.render(<NakedConsumer />);
        });
      }).toThrow('useConversationSurface must be used inside <ConversationColumnShell>');
      act(() => r1.unmount());

      const stick = {
        scrollRef: createRef<HTMLDivElement>(),
        contentRef: createRef<HTMLDivElement>(),
        atBottom: true,
        onScroll: vi.fn(),
        scrollToBottom: vi.fn(),
        interrupt: vi.fn(),
      };
      const h2 = document.createElement('div');
      const r2 = createRoot(h2);
      expect(() => {
        act(() => {
          r2.render(<StreamViewport sessionId="s-naked" messages={[]} stick={stick} />);
        });
      }).toThrow('StreamViewport requires a surface prop or an enclosing <ConversationColumnShell>');
      act(() => r2.unmount());

      const h3 = document.createElement('div');
      const r3 = createRoot(h3);
      expect(() => {
        act(() => {
          r3.render(
            <ConversationColumnShell surface="mission-zoom">
              <StreamViewport surface="main" sessionId="s-conflict" messages={[]} stick={stick} />
            </ConversationColumnShell>,
          );
        });
      }).toThrow('does not match enclosing ConversationColumnShell');
      act(() => r3.unmount());
    } finally {
      window.removeEventListener('error', onWinError);
      errSpy.mockRestore();
    }
  });
});
