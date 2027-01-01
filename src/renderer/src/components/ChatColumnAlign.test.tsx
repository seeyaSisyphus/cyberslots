// @vitest-environment jsdom
/**
 * 主对话列横向几何同轴对齐契约测试（契约 111 / 契约 80 / 契约 514）：
 *
 * 内容列与输入框文本基准 = 输入框外框上部水平直线的左右视觉切点 `[cardLeft + 16, cardRight - 16]`。
 * TopRails 严格遵循该基准（契约 514 回归锚点：废除 18px 独立内收，与正文内容列 16px 切点 736px 绝对 0 偏差对齐）。
 *
 * 无论宽列（≥816px）、过渡列（768~816px）还是展开右侧面板后的窄列（<768px），
 * 也无论短对话（未溢出）还是长对话（出现 12px 命中槽）：
 *  ① 对话区内容列（`contentRef` 内边界）左右端点 === 输入框上部直线左右端点；
 *  ② 输入框 `ChipInput`（placeholder / 输入正文）左右边界 === 输入框上部直线左右端点；
 *  ③ 输入框底栏首位引擎图标左缘 === 输入框上部直线左端点；
 *  ④ 吸顶提问胶囊（`QuestionPin`）右边界 === 对话区内容右端点 === 输入框上部直线右端点；
 *  ⑤ 输入框上方叠层行条（`TopRails` 外框）左右边界 === 输入框上部直线左右端点；
 *  ⑥ 模型提问/权限审批浮层（`PermissionSheet` 内容列）左右边界 === 输入框上部直线左右端点。
 */

import { createRef, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { SCROLLBAR_W, MC_SCROLLBAR_W, resolveElementBoxes, type HBox } from '../test-utils/columnGeometry';
import ChatView from './ChatView';
import { CHAT_CARD_FRAME, COMPOSER_TOP_RAILS_EXTRA_INSET_PX, COMPOSER_VISUAL_TANGENT_PX } from './chatColumnLayout';
import { ComposerExpandShell } from './ComposerExpandShell';
import { applyChatContentWidthCss } from '../lib/chatWidthCss';

const SID = 's-column-align';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const roots: Root[] = [];

describe('ChatView × Composer × QuestionPin 16px 内容基准与 TopRails 绝对同轴对齐契约（契约 111 / 契约 80 / 契约 514）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    window.cyberslots = new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        turnUsageCosts: vi.fn(async () => []),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)) },
    ) as unknown as typeof window.cyberslots;
  });

  afterEach(async () => {
    applyChatContentWidthCss(undefined);
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it.each([
    { label: '宽屏长对话（默认 768px，12px 命中槽）', colWidth: 1100, chatWidth: 768, hasOverflow: true },
    { label: '宽屏短对话（默认 768px，未溢出）', colWidth: 1100, chatWidth: 768, hasOverflow: false },
    { label: '宽屏加宽档（896px，12px 命中槽）', colWidth: 1280, chatWidth: 896, hasOverflow: true },
    { label: '宽屏最宽档（1152px，12px 命中槽）', colWidth: 1400, chatWidth: 1152, hasOverflow: true },
    { label: '加宽档窗口收窄触底 24px（1152px 设定 / 1000px 主区）', colWidth: 1000, chatWidth: 1152, hasOverflow: true },
    { label: '过渡宽度列（790px，处于 768~816px 之间）', colWidth: 790, chatWidth: 768, hasOverflow: true },
    { label: '展开右侧面板窄列（680px）', colWidth: 680, chatWidth: 768, hasOverflow: true },
  ])('$label：对话内容左右边界、placeholder 左右边界、首图标左缘与吸顶胶囊右缘均 0px 对齐输入框上部直线端点', async ({ colWidth, chatWidth, hasOverflow }) => {
    applyChatContentWidthCss(chatWidth);
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: '测试提问气泡', createdAt: 1 },
      { kind: 'text', id: 'a-1', turnId: 1, text: '测试回答正文', streaming: false, createdAt: 2 },
      {
        kind: 'ask_user',
        id: 'ask-1',
        turnId: 1,
        createdAt: 3,
        requestId: 'req-align-1',
        question: '确认对齐？',
        options: [{ optionId: 'ok', name: '确认', kind: 'allow_once' }],
      },
    ];
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'omp',
          title: '对齐回归测试',
          cwd: '/ws',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          status: 'running',
          createdAt: 0,
          updatedAt: 0,
          pinned: false,
        } as SessionMeta,
      ],
      activeSessionId: SID,
      settings: {
        language: 'zh',
        browserUse: { enabled: false },
        computerUse: false,
        sendKey: 'enter',
        workspaces: [],
      } as never,
      ui: {
        [SID]: {
          messages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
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
      root.render(<ChatView sessionId={SID} />);
    });

    const scroller = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    expect(scroller).not.toBeNull();
    const scrollWrap = scroller.parentElement!;
    const columnHost = scrollWrap.parentElement!;

    // 模拟首条提问已滚出顶缘 + 真实滚动条占宽（槽宽由 class token 派生：mc-scroll=12px 命中槽，否则 4px）
    const msgNode = scroller.querySelector<HTMLElement>('[data-msg-id="u-1"]')!;
    Object.defineProperty(msgNode, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgNode, 'offsetHeight', { value: 36, configurable: true });
    const hasStableGutter = scroller.className.split(/\s+/).includes('[scrollbar-gutter:stable]');
    const effectiveSbw =
      hasOverflow || hasStableGutter
        ? scroller.classList.contains('mc-scroll')
          ? MC_SCROLLBAR_W
          : SCROLLBAR_W
        : 0;
    Object.defineProperty(scroller, 'offsetWidth', { value: colWidth, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: colWidth - effectiveSbw, configurable: true });
    scroller.scrollTop = 120;

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(100);
    });

    // ① 内容列与 Composer 输入文字的基准保持 16px，不随 rail 的独立修正联动
    const chipInput = columnHost.querySelector<HTMLElement>('[data-composer-input]')!;
    const composerCard = chipInput.parentElement!;
    const cardGeom = resolveElementBoxes(columnHost, composerCard, colWidth, hasOverflow);
    expect(cardGeom.radius).toBe(24);
    expect(COMPOSER_VISUAL_TANGENT_PX).toBe(16);
    // 外基准（外框列）：TopRails 外框、PermissionSheet、ChatView 内容列在此对齐
    const outerStraight: HBox = {
      left: cardGeom.borderBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: cardGeom.borderBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };
    // 内基准（卡片内腔）：ChipInput、底栏首图标在此对齐（与外基准恰隔 1px 细边框）
    const innerStraight: HBox = {
      left: cardGeom.contentBox.left + COMPOSER_VISUAL_TANGENT_PX,
      right: cardGeom.contentBox.right - COMPOSER_VISUAL_TANGENT_PX,
    };
    expect(innerStraight.left - outerStraight.left).toBe(1);
    // ② 对话区内容列（contentRef 内边界）=== 上部直线左右端点
    const contentRoot = scroller.firstElementChild as HTMLElement;
    const msgGeom = resolveElementBoxes(columnHost, contentRoot, colWidth, hasOverflow);
    expect(msgGeom.contentBox).toEqual(outerStraight);

    // ③ 输入框 ChipInput（placeholder / 输入正文）左右边界 === 卡片内腔切点（px-4 = 16px）
    const inputGeom = resolveElementBoxes(columnHost, chipInput, colWidth, hasOverflow);
    expect(inputGeom.contentBox).toEqual(innerStraight);

    // ④ 底栏首位引擎图标（28px 圆钮居中 14px SVG → 左内缩 7px）左缘 === 上部直线左端点
    const bottomBar = composerCard.lastElementChild as HTMLElement;
    const barGeom = resolveElementBoxes(columnHost, bottomBar, colWidth, hasOverflow);
    const engineBtn = bottomBar.querySelector('button')!;
    expect(engineBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(['w-7', 'h-7']));
    const engineIcon = engineBtn.querySelector('svg')!;
    expect(engineIcon.getAttribute('width')).toBe('14');
    const engineIconLeft = barGeom.contentBox.left + (28 - 14) / 2;
    expect(engineIconLeft).toBe(innerStraight.left);

    // ⑤ 吸顶提问胶囊（QuestionPin）内层列右缘 === 对话内容右缘 === 上部直线右端点
    const pinBtn = scrollWrap.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pinBtn).not.toBeNull();
    const pinInner = pinBtn.parentElement!;
    const pinGeom = resolveElementBoxes(columnHost, pinInner, colWidth, hasOverflow);
    expect(pinGeom.contentBox.right).toBe(outerStraight.right);

    // ⑥ TopRails 严格遵循 16px 切点，与正文内容列绝对 0px 偏差同轴对齐（契约 514）
    const topRails = composerCard.previousElementSibling as HTMLElement;
    expect(topRails).not.toBeNull();
    const railsGeom = resolveElementBoxes(columnHost, topRails, colWidth, hasOverflow);
    expect(COMPOSER_TOP_RAILS_EXTRA_INSET_PX).toBe(0);
    expect(railsGeom.borderBox).toEqual(outerStraight);

    // ⑦ PermissionSheet 内层内容列左右边界 === 上部直线左右端点（契约 80 / 契约 111）
    const permOuter = scrollWrap.nextElementSibling as HTMLElement;
    const permInner = permOuter.firstElementChild as HTMLElement;
    expect(permInner).not.toBeNull();
    const permGeom = resolveElementBoxes(columnHost, permInner, colWidth, hasOverflow);
    expect(permGeom.contentBox).toEqual(outerStraight);
  });

  it('ChatView >= 2 轮时保持 TurnRail 静息命中宽 w-9（不因 Quick Zoom 紧凑档位缩窄主对话热区）', async () => {
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: '第一问', createdAt: 1 },
      { kind: 'text', id: 'a-1', turnId: 1, text: '第一答', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'u-2', turnId: 2, text: '第二问', createdAt: 3 },
      { kind: 'text', id: 'a-2', turnId: 2, text: '第二答', streaming: false, createdAt: 4 },
    ];
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'omp',
          title: '刻度热区回归',
          cwd: '/ws',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 0,
          updatedAt: 0,
          pinned: false,
        } as SessionMeta,
      ],
      activeSessionId: SID,
      settings: { language: 'zh', sendKey: 'enter', workspaces: [] } as never,
      ui: {
        [SID]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      } as never,
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      drafts: {},
      draftAttachments: {},
      draftSegments: {},
      selections: {},
      queues: {},
      goals: {},
      snoozedDecisions: {},
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    const ticks = host.querySelectorAll<HTMLButtonElement>('[data-turn-rail] button[title="跳转到这一轮问答"]');
    expect(ticks).toHaveLength(2);
    expect(ticks[0]!.className).toContain('w-9');
    expect(ticks[0]!.className).not.toContain('w-5');
  });

  it('ComposerExpandShell 展开浮层复用 CHAT_CARD_FRAME，与收起态及加宽档同轴', async () => {
    applyChatContentWidthCss(1152);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    const slotRef = createRef<HTMLDivElement>();
    const cardRef = createRef<HTMLDivElement>();

    await act(async () => {
      root.render(
        <ComposerExpandShell
          expanded
          collapsedHeight={84}
          slotRef={slotRef}
          cardRef={cardRef}
          topRails={null}
          onDrop={() => {}}
          onDragOver={() => {}}
        >
          <div>body</div>
        </ComposerExpandShell>,
      );
    });

    const card = host.querySelector<HTMLElement>('[data-composer-card]')!;
    expect(card).not.toBeNull();
    for (const cls of CHAT_CARD_FRAME.split(/\s+/)) {
      expect(card.className).toContain(cls);
    }
    const geom = resolveElementBoxes(host, card, 1400, false);
    expect(geom.borderBox).toEqual({ left: 124, right: 1276 });
  });
});
