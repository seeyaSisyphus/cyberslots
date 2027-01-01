// @vitest-environment jsdom
/**
 * SideChatPanel 横向边距与主对话同构对齐契约：
 *
 * 1. 输入框卡片左右外边距在同等面板宽（400 / 800 / 1000px）下与主对话 Composer 严格一致：
 *    ≤816px 两侧恒定 24px（px-6），>816px 按 max-w-3xl（768px）居中封顶；
 *    底边距（pb-5）与主对话 Composer 同构；
 * 2. 消息流内容列（CHAT_SCROLLER_GUTTER + CHAT_CONTENT_COLUMN）、PermissionSheet 与输入框
 *    上部直线视觉切点（cardLeft+16 ~ cardRight-16）在有/无纵向滚动条下均 0px 对齐；
 * 3. textarea 左右内边距（COMPOSER_INPUT_PX）与卡片内腔 16px 切点对齐；
 * 4. 负向守卫：sidechat 滚动容器不含 mc-scroll 且仍为窄槽 pr-5（不随 main 的 12px 命中槽误开）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetAllRightPanelMemoryForTest } from '../store/rightPanelMemoryStore';
import { selectIsDashboardActive } from '../store/shellRoute';
import { resetPromoteSidechatStateForTest } from '../store/chatStoreSessionActions';
import {
  buildStorePatchForRemovedSessions,
  disposeRemovedSessionsEffects,
} from '../store/sessionMemoryLifecycle';
import { SCROLLBAR_W, MC_SCROLLBAR_W, parseBoxTokens, resolveElementBoxes, type HBox } from '../test-utils/columnGeometry';
import Composer from './Composer';
import SideChatPanel from './SideChatPanel';
import { COMPOSER_VISUAL_TANGENT_PX } from './chatColumnLayout';

const MAIN_ID = 's-main-layout';
const SIDE_ID = 's-side-layout';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function makeSession(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'awaiting',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...extra,
  };
}

const roots: Root[] = [];
let prevCyberslots: typeof window.cyberslots | undefined;

describe('SideChatPanel 横向边距与主对话同轴对齐契约', () => {
  beforeEach(() => {
    prevCyberslots = window.cyberslots;
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    document.body.innerHTML = '';
    window.cyberslots = new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        turnUsageCosts: vi.fn(async () => []),
        worktreeMergePrecheck: vi.fn(async () => ({ entries: [], dirty: false, mergeable: false, nothingToMerge: true })),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)) },
    ) as unknown as typeof window.cyberslots;

    const sideMessages: UnifiedMessage[] = [
      { kind: 'user', id: 'su-1', turnId: 1, text: '分支提问', createdAt: 1 },
      { kind: 'text', id: 'sa-1', turnId: 1, text: '分支回复', streaming: false, createdAt: 2 },
      {
        kind: 'ask_user',
        id: 'sask-1',
        turnId: 1,
        createdAt: 3,
        requestId: 'req-side-align-1',
        question: '确认分支权限对齐？',
        options: [{ optionId: 'ok', name: '确认', kind: 'allow_once' }],
      },
    ];

    useChatStore.setState({
      activeSessionId: MAIN_ID,
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0 }),
      ],
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
        workspaces: [],
      } as never,
      ui: {
        [MAIN_ID]: {
          messages: [],
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
        [SIDE_ID]: {
          messages: sideMessages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      drafts: {},
      draftAttachments: {},
      draftSegments: {},
      composerDrafts: {},
      selections: {},
      queues: {},
      goals: {},
      snoozedDecisions: {},
      sending: {},
      dispatching: {},
      undoing: {},
      cancelling: {},
    });
  });

  afterEach(async () => {
    resetPromoteSidechatStateForTest();
    resetAllRightPanelMemoryForTest();
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    useChatStore.setState({
      activeSessionId: null,
      homeView: 'new-session',
      shellView: null,
      sessions: [],
      settings: null,
      ui: {},
      promotingSidechats: {},
      sidechats: {},
      rightPanels: {},
    });
    if (prevCyberslots === undefined) delete (window as { cyberslots?: unknown }).cyberslots;
    else window.cyberslots = prevCyberslots;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    { label: '窄面板（400px，无滚动条）', width: 400, hasOverflow: false },
    { label: '默认面板（800px，有滚动条）', width: 800, hasOverflow: true },
    { label: '超宽面板（1000px，触发 max-w-3xl 封顶）', width: 1000, hasOverflow: true },
  ])('$label：SideChat 输入框左右外边距与主对话 Composer 完全一致，且消息流/PermissionSheet/输入框切点 0px 对齐', async ({ width, hasOverflow }) => {
    const mainHost = document.createElement('div');
    const sideHost = document.createElement('div');
    document.body.append(mainHost, sideHost);
    const mainRoot = createRoot(mainHost);
    const sideRoot = createRoot(sideHost);
    roots.push(mainRoot, sideRoot);

    await act(async () => {
      mainRoot.render(<Composer sessionId={MAIN_ID} />);
      sideRoot.render(<SideChatPanel sessionId={SIDE_ID} width={width} />);
    });

    const mainCard = mainHost.querySelector<HTMLElement>('[data-composer-card]')!;
    const mainOuter = mainHost.firstElementChild as HTMLElement;
    const mainBox = resolveElementBoxes(mainHost, mainCard, width, hasOverflow);

    const aside = sideHost.querySelector<HTMLElement>('aside')!;
    const textarea = aside.querySelector<HTMLTextAreaElement>('textarea')!;
    const sideCard = textarea.parentElement!;
    const sideFrame = sideCard.parentElement!;
    const sideOuter = sideFrame.parentElement!;
    const sideBox = resolveElementBoxes(aside, sideCard, width, hasOverflow);

    // 1. 输入框卡片左右外边距与主对话 Composer 在同宽下完全一致（≤816px 为 24px，>816px 同按 max-w-3xl 居中）
    expect(sideBox.borderBox).toEqual(mainBox.borderBox);
    expect(sideBox.radius).toBe(24);
    expect(parseBoxTokens(sideOuter.className.split(/\s+/)).pb).toBe(
      parseBoxTokens(mainOuter.className.split(/\s+/)).pb,
    );

    // 2. 消息流内容列与输入卡片 16px 上部直线切点 0px 对齐（不随滚动条有无漂移）
    const outerStraight: HBox = {
      left: sideBox.borderBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: sideBox.borderBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };
    const innerStraight: HBox = {
      left: sideBox.contentBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: sideBox.contentBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };

    const scroller = aside.querySelector<HTMLElement>('.overflow-y-auto')!;
    // 负向守卫：sidechat 仍走 4px 窄槽（不得误开 main 的 mc-scroll 12px 命中槽）
    expect(scroller.classList.contains('mc-scroll')).toBe(false);
    expect(scroller.className.split(/\s+/)).toContain('pr-5');
    const contentRoot = scroller.firstElementChild as HTMLElement;
    const msgBox = resolveElementBoxes(aside, contentRoot, width, hasOverflow, scroller);
    expect(msgBox.contentBox).toEqual(outerStraight);

    // 3. textarea 文本内边界与卡片内腔 16px 切点对齐
    const textareaBox = resolveElementBoxes(aside, textarea, width, hasOverflow);
    expect(textareaBox.contentBox).toEqual(innerStraight);

    // 4. PermissionSheet 内层内容列与输入框切点 / 消息流左右端点对齐
    const scrollWrap = scroller.parentElement!;
    const permOuter = scrollWrap.nextElementSibling as HTMLElement;
    const permInner = permOuter.firstElementChild as HTMLElement;
    const permBox = resolveElementBoxes(aside, permInner, width, hasOverflow);
    expect(permBox.contentBox).toEqual(outerStraight);

    // 5. QuestionPin 外壳与内容列右缘在 SideChatPanel 中同样 0px 对齐（与 ChatView 同构）
    const userNode = scroller.querySelector<HTMLElement>('[data-msg-id="su-1"]')!;
    Object.defineProperty(userNode, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(userNode, 'offsetHeight', { value: 32, configurable: true });
    const effectiveSbw =
      hasOverflow || scroller.className.split(/\s+/).includes('[scrollbar-gutter:stable]')
        ? scroller.classList.contains('mc-scroll')
          ? MC_SCROLLBAR_W
          : SCROLLBAR_W
        : 0;
    Object.defineProperty(scroller, 'offsetWidth', { value: width, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: width - effectiveSbw, configurable: true });
    scroller.scrollTop = 100;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      await new Promise((r) => setTimeout(r, 40));
    });
    const pinBtn = scrollWrap.querySelector<HTMLButtonElement>('button[title="回到这条提问"]');
    expect(pinBtn).not.toBeNull();
    const pinInner = pinBtn!.parentElement!;
    const pinGeom = resolveElementBoxes(aside, pinInner, width, hasOverflow, scroller);
    expect(pinGeom.contentBox.right).toBe(outerStraight.right);
  });

  it('SideChat 只读策略：隐藏 PermissionPicker，按钮顺序为 只读 → 转正 → 图片 → 提示词，并守住禁用与在途态', async () => {
    let resolvePromote!: (v: SessionMeta | null) => void;
    const promoteSpy = vi.fn(
      () => new Promise<SessionMeta | null>((resolve) => { resolvePromote = resolve; }),
    );
    const prevPromote = useChatStore.getState().promoteSidechat;
    useChatStore.setState({
      promoteSidechat: promoteSpy,
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0, status: 'idle' }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: [],
          hydrated: false,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    try {
      await act(async () => {
        root.render(<SideChatPanel sessionId={SIDE_ID} width={800} />);
      });
      const aside = host.querySelector<HTMLElement>('aside')!;
      expect(aside.textContent).toContain('只读分支');
      expect(aside.querySelector('button[aria-label="手动审批"]')).toBeNull();
      expect(aside.querySelector('button[aria-label="自动审批"]')).toBeNull();

      const promoteBtn = aside.querySelector<HTMLButtonElement>('button[aria-label="转正"]')!;
      expect(promoteBtn).toBeTruthy();
      expect(promoteBtn.disabled).toBe(true); // 未水合禁用
      expect(promoteBtn.parentElement?.tagName).toBe('SPAN'); // 包裹 span 让禁用态 Tip 可悬停
      expect(promoteBtn.className).not.toMatch(/\bborder(?:-[^\s]+)?\b/);

      const bar = promoteBtn.parentElement!.parentElement!;
      const barChildren = Array.from(bar.children);
      const badgeEl = barChildren.find((el) => el.textContent?.includes('只读分支'))!;
      const promoteSlot = promoteBtn.parentElement!;
      const imageBtn = barChildren.find((el) => el.tagName === 'BUTTON' && el.querySelector('svg.lucide-image')) as HTMLButtonElement;
      const promptBtn = barChildren.find((el) => el.getAttribute('data-testid') === 'prompt-picker-trigger') as HTMLButtonElement;
      expect(badgeEl).toBeTruthy();
      expect(imageBtn).toBeTruthy();
      expect(promptBtn).toBeTruthy();
      expect(barChildren.indexOf(badgeEl)).toBeLessThan(barChildren.indexOf(promoteSlot));
      expect(barChildren.indexOf(promoteSlot)).toBeLessThan(barChildren.indexOf(imageBtn));
      expect(barChildren.indexOf(imageBtn)).toBeLessThan(barChildren.indexOf(promptBtn));

      // 仅含 system 公告也算空 sidechat：禁用
      await act(async () => {
        useChatStore.setState({
          ui: {
            ...useChatStore.getState().ui,
            [SIDE_ID]: {
              messages: [{ kind: 'system', id: 'sys-1', turnId: -1, text: '公告', createdAt: 1 }],
              hydrated: true,
              models: { current: 'default', available: [] },
              modes: { current: 'default', available: ['default'], planMode: false },
              commands: [],
            },
          } as never,
        });
      });
      expect(promoteBtn.disabled).toBe(true);

      // 运行中禁用
      await act(async () => {
        useChatStore.setState({
          sessions: [
            makeSession(MAIN_ID, { status: 'idle' }),
            makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0, status: 'running' }),
          ],
          ui: {
            ...useChatStore.getState().ui,
            [SIDE_ID]: {
              messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }],
              hydrated: true,
              models: { current: 'default', available: [] },
              modes: { current: 'default', available: ['default'], planMode: false },
              commands: [],
            },
          } as never,
        });
      });
      expect(promoteBtn.disabled).toBe(true);

      // 有实质消息且空闲时可点击转正，且在途期禁用输入/图片/提示词
      await act(async () => {
        useChatStore.setState({
          sessions: [
            makeSession(MAIN_ID, { status: 'idle' }),
            makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0, status: 'idle' }),
          ],
        });
      });
      expect(promoteBtn.disabled).toBe(false);
      await act(async () => {
        promoteBtn.click();
      });
      expect(promoteSpy).toHaveBeenCalledWith(SIDE_ID);
      // 模拟 store 持有在途态 + 切 tab 卸载重挂：UI 门禁（含 ModelPicker 原生 disabled）不得丢失
      await act(async () => {
        useChatStore.setState({ promotingSidechats: { [SIDE_ID]: true } });
        root.render(<SideChatPanel key="remounted" sessionId={SIDE_ID} width={800} />);
      });
      const remountedAside = host.querySelector<HTMLElement>('aside')!;
      expect(remountedAside.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(true);
      expect(remountedAside.querySelector<HTMLButtonElement>('button[data-testid="prompt-picker-trigger"]')!.disabled).toBe(true);
      const remountedImage = Array.from(remountedAside.querySelectorAll('button')).find((el) => el.querySelector('svg.lucide-image')) as HTMLButtonElement;
      expect(remountedImage.disabled).toBe(true);
      const remountedModelBtn = Array.from(remountedAside.querySelectorAll('button')).find((el) => el.textContent?.includes('Default（默认）')) as HTMLButtonElement | undefined;
      expect(remountedModelBtn).toBeTruthy();
      expect(remountedModelBtn!.disabled).toBe(true);
      await act(async () => {
        useChatStore.setState({ promotingSidechats: {} });
        resolvePromote(null);
      });
      expect(remountedAside.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(false);
    } finally {
      useChatStore.setState({ promoteSidechat: prevPromote, promotingSidechats: {} });
    }
  });

  it('ModelPickerLoadingTrigger disabled 时渲染原生 disabled、拦截点击与 menu', async () => {
    const { ModelPickerLoadingTrigger } = await import('./composer/ModelPickerViews');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    const onClick = vi.fn();
    await act(async () => {
      root.render(
        <ModelPickerLoadingTrigger
          btnRef={{ current: null }}
          onClick={onClick}
          menu={<div data-testid="loading-menu">menu</div>}
          disabled
        />,
      );
    });
    const btn = host.querySelector<HTMLButtonElement>('button[data-model-loading-trigger]')!;
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.className).toContain('disabled:pointer-events-none');
    expect(host.querySelector('[data-testid="loading-menu"]')).toBeNull();
    await act(async () => { btn.click(); });
    expect(onClick).not.toHaveBeenCalled();
  });

  it('chatStore.promoteSidechat：收起覆盖层与新对话右侧面板、保留 sidechat 与未读、守住指纹轮换与在途态', async () => {
    resetPromoteSidechatStateForTest();
    const promoted = makeSession('promoted-1', { parentId: MAIN_ID, title: '⑂ 测试会话', status: 'closed' });
    let releaseFirst!: () => void;
    const sessionPromoteSidechat = vi.fn()
      .mockImplementationOnce(() => new Promise<SessionMeta>((_, reject) => {
        releaseFirst = () => reject(new Error('ETIMEDOUT'));
      }))
      .mockRejectedValueOnce(new Error('AbortError'))
      .mockRejectedValueOnce(new Error('AbortError'))
      .mockResolvedValueOnce(promoted);
    const closeNavigationOverlays = vi.fn();
    const selectSession = vi.fn();
    const requestSidebarReveal = vi.fn();
    const prevBridge = window.cyberslots;
    const prevCloseOverlays = useChatStore.getState().closeNavigationOverlays;
    const prevSelect = useChatStore.getState().selectSession;
    const prevReveal = useChatStore.getState().requestSidebarReveal;
    window.cyberslots = { ...prevBridge, sessionPromoteSidechat } as never;
    useChatStore.setState({
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0, unread: true }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }],
          hydrated: true,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      sidechats: { [MAIN_ID]: [SIDE_ID] },
      rightPanels: { [MAIN_ID]: { open: true, activeTab: `side:${SIDE_ID}` } },
      closeNavigationOverlays,
      selectSession,
      requestSidebarReveal,
    });
    try {
      const p1 = useChatStore.getState().promoteSidechat(SIDE_ID);
      expect(useChatStore.getState().promotingSidechats[SIDE_ID]).toBe(true);
      releaseFirst();
      expect(await p1).toBeNull();
      expect(useChatStore.getState().promotingSidechats[SIDE_ID]).toBeUndefined();
      expect(selectSession).not.toHaveBeenCalled();
      expect(requestSidebarReveal).not.toHaveBeenCalled();

      // 内容未变：失败重试必须复用同一 opId
      expect(await useChatStore.getState().promoteSidechat(SIDE_ID)).toBeNull();
      // 内容变更（新增实质消息）：轮换新 opId，防止命中旧 opResults 跳回缺消息的旧会话
      useChatStore.setState({
        ui: {
          ...useChatStore.getState().ui,
          [SIDE_ID]: {
            ...useChatStore.getState().ui[SIDE_ID]!,
            messages: [
              { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 },
              { kind: 'user', id: 'u2', turnId: 2, text: 'follow up', createdAt: 2 },
            ],
          },
        } as never,
      });
      expect(await useChatStore.getState().promoteSidechat(SIDE_ID)).toBeNull();
      const fourth = await useChatStore.getState().promoteSidechat(SIDE_ID);
      expect(fourth?.id).toBe('promoted-1');
      expect(useChatStore.getState().promotingSidechats[SIDE_ID]).toBeUndefined();
      expect(sessionPromoteSidechat).toHaveBeenCalledTimes(4);
      const opId0 = sessionPromoteSidechat.mock.calls[0]![1];
      const opId1 = sessionPromoteSidechat.mock.calls[1]![1];
      const opId2 = sessionPromoteSidechat.mock.calls[2]![1];
      const opId3 = sessionPromoteSidechat.mock.calls[3]![1];
      expect(opId0).toBeTruthy();
      expect(opId1).toBe(opId0);
      expect(opId2).not.toBe(opId0);
      expect(opId3).toBe(opId2);
      expect(closeNavigationOverlays).toHaveBeenCalledTimes(1);
      expect(useChatStore.getState().rightPanels['promoted-1']?.open).toBe(false);
      expect(useChatStore.getState().sidechats[MAIN_ID]).toEqual([SIDE_ID]);
      expect(useChatStore.getState().sessions.find((s) => s.id === SIDE_ID)?.unread).toBe(true);
      expect(selectSession).toHaveBeenCalledWith('promoted-1');
      expect(requestSidebarReveal).toHaveBeenCalledWith('promoted-1');
    } finally {
      window.cyberslots = prevBridge;
      useChatStore.setState({
        closeNavigationOverlays: prevCloseOverlays,
        selectSession: prevSelect,
        requestSidebarReveal: prevReveal,
      });
    }
  });

  it('Round-6：远端对账移除会话同步清理 promotingSidechats 与 opId；在途切到总控台完成后不劫持导航', async () => {
    const prevBridge = window.cyberslots;
    const prevCloseOverlays = useChatStore.getState().closeNavigationOverlays;
    const prevSelect = useChatStore.getState().selectSession;
    const prevReveal = useChatStore.getState().requestSidebarReveal;
    const closeNavigationOverlays = vi.fn();
    const selectSession = vi.fn();
    const requestSidebarReveal = vi.fn();
    let resolveInflight!: (m: SessionMeta) => void;
    const sessionPromoteSidechat = vi.fn()
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockImplementationOnce(() => new Promise<SessionMeta>((resolve) => { resolveInflight = resolve; }));
    window.cyberslots = { ...prevBridge, sessionPromoteSidechat } as never;
    const promoted = makeSession('promoted-r6', { parentId: MAIN_ID, sidechat: undefined, status: 'closed' });
    useChatStore.setState({
      homeView: 'dashboard',
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0 }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: [{ kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 }],
          hydrated: true,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      promotingSidechats: { [SIDE_ID]: true },
      closeNavigationOverlays,
      selectSession,
      requestSidebarReveal,
    });
    try {
      // 1) 失败写入 opId 后，走远端全量对账移除路径，必须清除 promotingSidechats 且后续重试轮换新 opId
      expect(await useChatStore.getState().promoteSidechat(SIDE_ID)).toBeNull();
      const firstOpId = sessionPromoteSidechat.mock.calls[0]![1];
      useChatStore.setState({ promotingSidechats: { [SIDE_ID]: true } });
      const snap = useChatStore.getState();
      const patch = buildStorePatchForRemovedSessions(snap, [SIDE_ID], [makeSession(MAIN_ID)]);
      expect('promotingSidechats' in patch).toBe(true);
      expect(patch.promotingSidechats).toEqual({});
      disposeRemovedSessionsEffects([SIDE_ID], snap, [MAIN_ID]);

      // 2) 重新发起在途请求（应生成全新 opId），期间用户真正进入总控台（activeSessionId=null, homeView='dashboard'）-> 完成时不劫持导航，但会话正常入库
      const p2 = useChatStore.getState().promoteSidechat(SIDE_ID);
      const secondOpId = sessionPromoteSidechat.mock.calls[1]![1];
      expect(secondOpId).not.toBe(firstOpId);
      useChatStore.setState({ activeSessionId: null, homeView: 'dashboard' });
      expect(selectIsDashboardActive(useChatStore.getState())).toBe(true);
      resolveInflight(promoted);
      const created = await p2;
      expect(created?.id).toBe('promoted-r6');
      expect(useChatStore.getState().sessions.some((s) => s.id === 'promoted-r6')).toBe(true);
      expect(closeNavigationOverlays).not.toHaveBeenCalled();
      expect(selectSession).not.toHaveBeenCalled();
      expect(requestSidebarReveal).not.toHaveBeenCalled();
      expect(selectIsDashboardActive(useChatStore.getState())).toBe(true);
    } finally {
      window.cyberslots = prevBridge;
      useChatStore.setState({
        activeSessionId: MAIN_ID,
        homeView: 'dashboard',
        closeNavigationOverlays: prevCloseOverlays,
        selectSession: prevSelect,
        requestSidebarReveal: prevReveal,
      });
    }
  });

  it('SideChat 分支内 >= 2 轮自动挂载 TurnRail（w-9），严格跳过 forkSeedCount 前主会话历史', async () => {
    const mixedMessages: UnifiedMessage[] = [
      { kind: 'user', id: 'parent-u-1', turnId: 1, text: '主历史1', createdAt: 1 },
      { kind: 'text', id: 'parent-a-1', turnId: 1, text: '主答1', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'parent-u-2', turnId: 2, text: '主历史2', createdAt: 3 },
      { kind: 'text', id: 'parent-a-2', turnId: 2, text: '主答2', streaming: false, createdAt: 4 },
      { kind: 'user', id: 'branch-u-1', turnId: 3, text: '分支1', createdAt: 5 },
      { kind: 'text', id: 'branch-a-1', turnId: 3, text: '分支答1', streaming: false, createdAt: 6 },
      { kind: 'user', id: 'branch-u-2', turnId: 4, text: '分支2', createdAt: 7 },
      { kind: 'text', id: 'branch-a-2', turnId: 4, text: '分支答2', streaming: false, createdAt: 8 },
    ];
    useChatStore.setState({
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 4 }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: mixedMessages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={800} />);
    });

    const ticks = host.querySelectorAll<HTMLButtonElement>('[data-turn-rail] button[title="跳转到这一轮问答"]');
    expect(ticks).toHaveLength(2);
    expect(ticks[0]!.className).toContain('w-9');
    expect(ticks[0]!.className).not.toContain('w-5');
  });

  it.each([360, 400])('SideChat %dpx 窄面板：TurnRail w-9 静息命中区右缘不越入正文左内缩，且 ForkSeam 下点击刻度精确跳转', async (narrowWidth) => {
    const mixedMessages: UnifiedMessage[] = [
      { kind: 'user', id: 'parent-u-1', turnId: 1, text: '主历史1', createdAt: 1 },
      { kind: 'text', id: 'parent-a-1', turnId: 1, text: '主答1', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'branch-u-1', turnId: 2, text: '分支1', createdAt: 3 },
      { kind: 'text', id: 'branch-a-1', turnId: 2, text: '分支答1', streaming: false, createdAt: 4 },
      { kind: 'user', id: 'branch-u-2', turnId: 3, text: '分支2', createdAt: 5 },
      { kind: 'text', id: 'branch-a-2', turnId: 3, text: '分支答2', streaming: false, createdAt: 6 },
    ];
    useChatStore.setState({
      sessions: [
        makeSession(MAIN_ID, { status: 'idle' }),
        makeSession(SIDE_ID, {
          sidechat: true,
          parentId: MAIN_ID,
          forkSeedCount: 2,
          forkAnchorText: '主历史1',
          forkAnchorId: 'parent-u-1',
        }),
      ],
      ui: {
        ...useChatStore.getState().ui,
        [SIDE_ID]: {
          messages: mixedMessages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={narrowWidth} />);
    });

    const aside = host.querySelector<HTMLElement>('aside')!;
    const scroller = aside.querySelector<HTMLElement>('.overflow-y-auto')!;
    const contentRoot = scroller.firstElementChild as HTMLElement;
    const msgBox = resolveElementBoxes(aside, contentRoot, narrowWidth, false, scroller);

    const ticks = aside.querySelectorAll<HTMLButtonElement>('[data-turn-rail] button[title="跳转到这一轮问答"]');
    expect(ticks).toHaveLength(2);
    const tickBox = resolveElementBoxes(aside, ticks[0]!, narrowWidth, false, scroller);
    expect(tickBox.borderBox.right).toBeLessThanOrEqual(msgBox.contentBox.left);

    // 验证 ForkSeam 在内容列内且点击第二轮刻度按 offsetTop - 14 精准滚动
    const b2 = scroller.querySelector<HTMLElement>('[data-msg-id="branch-u-2"]')!;
    Object.defineProperty(b2, 'offsetTop', { value: 340, configurable: true });
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;
    await act(async () => {
      ticks[1]!.click();
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 326, behavior: 'smooth' });
  });
});
