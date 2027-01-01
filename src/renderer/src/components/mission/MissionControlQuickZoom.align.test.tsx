// @vitest-environment jsdom
/**
 * 总控台详情弹窗（MissionControlQuickZoom）横向几何同轴对齐与普通对话能力复用契约：
 *
 * 弹窗内嵌输入盒回归 chat 同款 `rounded-modal`（24px）配 `rounded-t-xl`（12px）TopRails 与 32px 同心圆钮，
 * 在 `rounded-modal` 外框内留 `px-3`（12px）对称外距（保住 TurnRail 28px 悬停槽位），
 * 上部直线切点统一落在 `[cardLeft + 16, cardRight - 16]`（即距弹窗内壁 `12 + 16 = 28px`）：
 *  ① 对话正文区（`SessionStreamBody` `contentRef`）左右边界 === `TopRails` 左右边界 === `[cardLeft + 16, cardRight - 16]`；
 *  ② `QuestionPin`（吸顶提问胶囊）右边界 === 对话正文区右边界 === `TopRails` 右边界；
 *  ③ `PermissionSheet` 内层列左右边界 === 对话正文区左右边界 === `TopRails` 左右边界；
 *  ④ `ChipInput` 与底栏首图标左缘精确落在卡片内腔 16px 切点（与外基准恰隔 1px 细边框）；
 *  ⑤ 无论宽窗（860px）还是窄窗（680px），也无论短对话（未溢出）还是长对话（4px 滚动条），偏差均为 0px；
 *  ⑥ 复用普通对话区的 `TurnRail`（>=2 轮且静息命中区 `w-5` 不压正文）与 `ChatStreamEmptyState`（BrandHero / 加载 / 报错重试）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import LayerRoot from '../../layers/LayerRoot';
import { reset as resetLayerStore } from '../../layers/layerStore';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import { useLiveTailStore } from '../../store/chatStoreLiveTail';
import { MC_SCROLLBAR_W, resolveElementBoxes, type HBox } from '../../test-utils/columnGeometry';
import { COMPOSER_VISUAL_TANGENT_PX } from '../chatColumnLayout';
import MissionControlQuickZoom from './MissionControlQuickZoom';

const SID = 's-quickzoom-align';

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

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'omp',
    title: '详情弹窗对齐测试',
    cwd: '/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...overrides,
  };
}

function makeUi(overrides: Partial<SessionUiState> = {}): SessionUiState {
  return {
    hydrated: true,
    messages: [],
    models: { current: 'default', available: [] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
    ...overrides,
  };
}

const roots: Root[] = [];

describe('MissionControlQuickZoom 横向对齐与普通对话正文区能力复用契约', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    resetLayerStore();
    window.cyberslots = new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        turnUsageCosts: vi.fn(async () => []),
        sessionMessagesGet: vi.fn(async () => []),
        sessionShadowRefusal: vi.fn(async () => null),
        worktreeMergePrecheck: vi.fn(async () => ({ entries: [], dirty: false, mergeable: false, nothingToMerge: true })),
        cronList: vi.fn(async () => []),
        onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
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
    useLiveTailStore.setState({ entries: {} });
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it.each([
    { label: '标准弹窗宽（858px 内宽，出 4px 滚动条）', colWidth: 858, hasOverflow: true },
    { label: '标准弹窗宽（858px 内宽，短对话未溢出）', colWidth: 858, hasOverflow: false },
    { label: '窄视口弹窗（680px 内宽，出 4px 滚动条）', colWidth: 680, hasOverflow: true },
  ])('$label：对话正文区、QuestionPin、PermissionSheet、TopRails 与输入框切点 0px 对齐', async ({ colWidth, hasOverflow }) => {
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: '第一轮提问', createdAt: 1 },
      { kind: 'text', id: 'a-1', turnId: 1, text: '第一轮回答', streaming: false, createdAt: 2 },
      { kind: 'turn_end', id: 'te-1', turnId: 1, stopReason: 'end_turn', createdAt: 3 },
      { kind: 'user', id: 'u-2', turnId: 2, text: '第二轮提问', createdAt: 4 },
      {
        kind: 'ask_user',
        id: 'ask-1',
        turnId: 2,
        createdAt: 5,
        requestId: 'req-zoom-align-1',
        question: '确认对齐？',
        options: [{ optionId: 'ok', name: '确认', kind: 'allow_once' }],
      },
    ];

    useChatStore.setState({
      sessions: [makeMeta()],
      activeSessionId: null,
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
        workspaces: [],
        composerLayout: {},
      } as never,
      ui: { [SID]: makeUi({ messages }) } as never,
      drafts: {},
      draftAttachments: {},
      draftSegments: {},
      selections: {},
      queues: { [SID]: [{ id: 'q-1', text: '排队消息' }] },
      goals: {},
      snoozedDecisions: {},
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <MissionControlQuickZoom
            sessionId={SID}
            composerActive={true}
            onClose={vi.fn()}
            onNavigateToSession={vi.fn()}
          />
        </>,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const scroller = dialog.querySelector<HTMLElement>('.scroll-quiet')!;
    expect(scroller).not.toBeNull();
    expect(scroller.getAttribute('tabindex')).toBe('0');
    const scrollWrap = scroller.parentElement!;

    // 模拟首条提问已滚出顶缘 + 真实滚动条占宽（.mc-scroll + stable gutter 恒占 12px 宽命中槽）
    const msgNode = scroller.querySelector<HTMLElement>('[data-msg-id="u-1"]')!;
    Object.defineProperty(msgNode, 'offsetTop', { value: 24, configurable: true });
    Object.defineProperty(msgNode, 'offsetHeight', { value: 36, configurable: true });
    const hasStableGutter = scroller.className.split(/\s+/).includes('[scrollbar-gutter:stable]');
    expect(hasStableGutter).toBe(true);
    expect(scroller.classList.contains('mc-scroll')).toBe(true);
    const effectiveSbw = hasOverflow || hasStableGutter ? MC_SCROLLBAR_W : 0;
    Object.defineProperty(scroller, 'offsetWidth', { value: colWidth, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: colWidth - effectiveSbw, configurable: true });
    scroller.scrollTop = 120;

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(100);
    });

    // ① 输入框卡片与 16px 切点基准（outerStraight = TopRails/正文/PermissionSheet/QuestionPin；innerStraight = ChipInput/底栏首图标）
    const composerCard = dialog.querySelector<HTMLElement>('[data-composer-card]')!;
    const cardGeom = resolveElementBoxes(dialog, composerCard, colWidth, hasOverflow, scroller);
    expect(cardGeom.radius).toBe(24);
    const outerStraight: HBox = {
      left: cardGeom.borderBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: cardGeom.borderBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };
    const innerStraight: HBox = {
      left: cardGeom.contentBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: cardGeom.contentBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };
    expect(innerStraight.left - outerStraight.left).toBe(1);

    // ② TopRails 外框左右边界 === outerStraight，顶圆角回归 chat 同款 rounded-t-xl(12px)
    const topRails = composerCard.previousElementSibling as HTMLElement;
    expect(topRails).not.toBeNull();
    expect(topRails.className.split(/\s+/)).toContain('rounded-t-xl');
    const railsGeom = resolveElementBoxes(dialog, topRails, colWidth, hasOverflow, scroller);
    expect(railsGeom.borderBox).toEqual(outerStraight);

    // ③ 对话正文区（contentRef 内边界）左右边界 === TopRails 左右边界 === outerStraight
    const contentRoot = scroller.firstElementChild as HTMLElement;
    const msgGeom = resolveElementBoxes(dialog, contentRoot, colWidth, hasOverflow, scroller);
    expect(msgGeom.contentBox).toEqual(outerStraight);
    expect(contentRoot.className).toContain('gap-4');
    expect(contentRoot.className).toContain('py-6');

    // ④ 输入框 ChipInput（placeholder / 输入正文）左右边界 === innerStraight
    const chipInput = dialog.querySelector<HTMLElement>('[data-composer-input]')!;
    const inputGeom = resolveElementBoxes(dialog, chipInput, colWidth, hasOverflow, scroller);
    expect(inputGeom.contentBox).toEqual(innerStraight);

    // ⑤ 底栏首位引擎图标左缘 === innerStraight.left
    const bottomBar = composerCard.lastElementChild as HTMLElement;
    const barGeom = resolveElementBoxes(dialog, bottomBar, colWidth, hasOverflow, scroller);
    const engineBtn = bottomBar.querySelector('button')!;
    expect(engineBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(['w-7', 'h-7']));
    const engineIcon = engineBtn.querySelector('svg')!;
    expect(engineIcon.getAttribute('width')).toBe('14');
    const engineIconLeft = barGeom.contentBox.left + (28 - 14) / 2;
    expect(engineIconLeft).toBe(innerStraight.left);
    expect(bottomBar.className.split(/\s+/)).toEqual(expect.arrayContaining(['pr-2', 'pb-2']));
    const actionBtns = bottomBar.querySelectorAll<HTMLButtonElement>('button');
    expect(actionBtns[actionBtns.length - 1]!.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['h-8', 'w-8']),
    );

    // ⑥ 吸顶提问胶囊（QuestionPin）右边界 === 对话正文区右边界 === TopRails 右边界
    const pinBtn = scrollWrap.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pinBtn).not.toBeNull();
    const pinInner = pinBtn.parentElement!;
    const pinGeom = resolveElementBoxes(dialog, pinInner, colWidth, hasOverflow, scroller);
    expect(pinGeom.contentBox.right).toBe(outerStraight.right);

    // ⑦ PermissionSheet 内层内容列左右边界 === 对话正文区左右边界 === TopRails 左右边界
    const permOuter = dialog.querySelector<HTMLElement>('[data-permission-sheet="chat"]')!;
    expect(permOuter).not.toBeNull();
    const permInner = permOuter.firstElementChild as HTMLElement;
    const permGeom = resolveElementBoxes(dialog, permInner, colWidth, hasOverflow, scroller);
    expect(permGeom.contentBox).toEqual(outerStraight);

    // ⑧ >= 2 轮时挂载 TurnRail，静息命中宽 w-5（4 + 20 = 24px <= 28px），悬停展开至 w-6（4 + 24 = 28px <= 28px）始终不入侵正文
    const turnTicks = scrollWrap.querySelectorAll<HTMLButtonElement>('button[title="跳转到这一轮问答"]');
    expect(turnTicks).toHaveLength(2);
    const tickRestBox = resolveElementBoxes(dialog, turnTicks[0]!, colWidth, hasOverflow, scroller);
    expect(tickRestBox.borderBox.right).toBeLessThanOrEqual(msgGeom.contentBox.left);
    expect(turnTicks[0]!.className).toContain('w-5');
    await act(async () => {
      turnTicks[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(turnTicks[0]!.className).toContain('w-6');
    expect(turnTicks[0]!.className).not.toContain('w-9');
    const tickHoverBox = resolveElementBoxes(dialog, turnTicks[0]!, colWidth, hasOverflow, scroller);
    expect(tickHoverBox.borderBox.right).toBeLessThanOrEqual(msgGeom.contentBox.left);
  });

  it('Quick Zoom Tab 焦点循环覆盖滚动区并支持 Esc 归还聚焦给触发钮', async () => {
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u-tab-1', turnId: 1, text: '第一轮问题', createdAt: 1000 },
      { kind: 'text', id: 't-tab-1', turnId: 1, text: '第一轮回答', streaming: false, createdAt: 1001 },
    ];
    useChatStore.setState({
      sessions: [makeMeta({ status: 'idle' })],
      ui: { [SID]: makeUi({ hydrated: true, messages: msgs }) } as never,
      queues: {},
      goals: {},
      snoozedDecisions: {},
    });

    const layerHost = document.createElement('div');
    document.body.appendChild(layerHost);
    const layerRoot = createRoot(layerHost);
    roots.push(layerRoot);
    await act(async () => {
      layerRoot.render(<LayerRoot scope="window" />);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const trigger = document.createElement('button');
    trigger.textContent = '触发按钮';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <MissionControlQuickZoom
          sessionId={SID}
          composerActive={false}
          onClose={onClose}
          onNavigateToSession={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const zoomScroller = dialog.querySelector<HTMLElement>('[data-stream-surface="mission-zoom"]')!;
    expect(zoomScroller.getAttribute('tabindex')).toBe('0');
    expect(zoomScroller.getAttribute('role')).toBe('region');
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab 焦点环在尾首可聚焦元素间循环，且关闭（open=false）后焦点归还触发钮
    const focusables = dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    expect(Array.from(focusables)).toContain(zoomScroller);
    const firstFocusable = focusables[0]!;
    const lastFocusable = focusables[focusables.length - 1]!;
    lastFocusable.focus();
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(firstFocusable);

    await act(async () => {
      root.render(
        <MissionControlQuickZoom
          sessionId={null}
          composerActive={false}
          onClose={onClose}
          onNavigateToSession={vi.fn()}
        />,
      );
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('复用普通对话空态/加载/报错重试占位（BrandHero + loading / retry / chatFirstMessage）', async () => {
    const hydrateSpy = vi.fn(async () => undefined);
    useChatStore.setState({
      sessions: [makeMeta({ status: 'idle' })],
      activeSessionId: null,
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
        workspaces: [],
        composerLayout: {},
      } as never,
      ui: { [SID]: makeUi({ hydrated: false, messages: [] }) } as never,
      hydrateSession: hydrateSpy,
      queues: {},
      goals: {},
      snoozedDecisions: {},
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <MissionControlQuickZoom
            sessionId={SID}
            composerActive={false}
            onClose={vi.fn()}
            onNavigateToSession={vi.fn()}
          />
        </>,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('加载中…');
    expect(dialog.textContent).not.toContain('暂无消息流');
    expect(dialog.querySelector('svg')).not.toBeNull();

    // ui.hydrateError 未设但 liveTail.error 存在时同样立即透出错误与重试（P2-3）
    await act(async () => {
      useLiveTailStore.setState({
        entries: {
          [SID]: {
            messages: [],
            maxTurns: 2,
            omittedTurns: null,
            hasEarlier: false,
            updatedAt: 0,
            bytes: 0,
            loading: false,
            error: '尾段读取失败',
          },
        },
      });
    });
    expect(dialog.textContent).toContain('尾段读取失败');

    // ui.hydrateError 存在时同样展示失败信息与重试按钮，点击触发 force hydrate
    await act(async () => {
      useLiveTailStore.setState({ entries: {} });
      useChatStore.setState({
        ui: { [SID]: makeUi({ hydrated: false, hydrateError: '读取失败', messages: [] }) } as never,
      });
    });
    expect(dialog.textContent).toContain('读取失败');
    const retryBtn = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent?.includes('重试'))!;
    expect(retryBtn).toBeDefined();
    hydrateSpy.mockClear();
    await act(async () => {
      retryBtn.click();
    });
    expect(hydrateSpy).toHaveBeenCalledWith(SID, { force: true });

    // 水合完成且空消息时显示普通对话同款欢迎引导
    await act(async () => {
      useChatStore.setState({
        ui: { [SID]: makeUi({ hydrated: true, hydrateError: undefined, messages: [] }) } as never,
      });
    });
    expect(dialog.textContent).toContain('发送第一条消息开始对话');
  });

  it('放大窗尺寸与 Subagent 大窗对齐（全视口高度去 840px 封顶，宽度 896px 配同心 rounded-modal）', async () => {
    useChatStore.setState({
      sessions: [makeMeta({ status: 'idle' })],
      ui: { [SID]: makeUi({ hydrated: true, messages: [] }) } as never,
      queues: {},
      goals: {},
      snoozedDecisions: {},
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <MissionControlQuickZoom
            sessionId={SID}
            composerActive={false}
            onClose={vi.fn()}
            onNavigateToSession={vi.fn()}
          />
        </>,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const tokens = dialog.className.split(/\s+/);
    expect(tokens).toContain('h-[calc(100vh-64px)]');
    expect(tokens).toContain('w-[896px]');
    expect(tokens).toContain('max-w-[calc(100vw-32px)]');
    expect(tokens).toContain('rounded-modal');
    expect(tokens).not.toContain('h-[84vh]');
    expect(tokens).not.toContain('max-h-[840px]');
  });
});
