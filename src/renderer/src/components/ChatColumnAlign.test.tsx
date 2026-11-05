// @vitest-environment jsdom
/**
 * 主对话列横向几何同轴对齐契约测试（契约 111 / 契约 80 / 契约 514）：
 *
 * 内容列与输入框文本基准 = 输入框外框上部水平直线的左右视觉切点 `[cardLeft + 16, cardRight - 16]`。
 * TopRails 在此基础上每侧单独多内收 2px（契约 514 的回归锚点）；正文、审批／提问列和输入框排版不随 rail 联动。
 *
 * 无论宽列（≥816px）、过渡列（768~816px）还是展开右侧面板后的窄列（<768px），
 * 也无论短对话（未溢出）还是长对话（出现 4px 纵向滚动条）：
 *  ① 对话区内容列（`contentRef` 内边界）左右端点 === 输入框上部直线左右端点；
 *  ② 输入框 `ChipInput`（placeholder / 输入正文）左右边界 === 输入框上部直线左右端点；
 *  ③ 输入框底栏首位引擎图标左缘 === 输入框上部直线左端点；
 *  ④ 吸顶提问胶囊（`QuestionPin`）右边界 === 对话区内容右端点 === 输入框上部直线右端点；
 *  ⑤ 输入框上方叠层行条（`TopRails` 外框）左右边界 === 输入框上部直线左右端点；
 *  ⑥ 模型提问/权限审批浮层（`PermissionSheet` 内容列）左右边界 === 输入框上部直线左右端点。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { tokenPx } from '../test-utils/spacing';
import ChatView from './ChatView';
import { COMPOSER_TOP_RAILS_EXTRA_INSET_PX, COMPOSER_VISUAL_TANGENT_PX } from './chatColumnLayout';

const SID = 's-column-align';
const SCROLLBAR_W = 4; // index.css `*::-webkit-scrollbar { width: 4px }`

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

interface HBox {
  left: number;
  right: number;
}

function parseBoxTokens(tokens: string[]): {
  pl: number;
  pr: number;
  mx: number;
  borderX: number;
  maxW?: number;
  mxAuto: boolean;
  stableGutter: boolean;
  radius: number;
} {
  let pl = 0;
  let pr = 0;
  let mx = 0;
  let borderX = 0;
  let maxW: number | undefined;
  let mxAuto = false;
  let stableGutter = false;
  let radius = 0;

  for (const t of tokens) {
    if (t.startsWith('px-')) {
      const v = tokenPx(t.slice(3));
      pl = v;
      pr = v;
    } else if (t.startsWith('pl-')) {
      pl = tokenPx(t.slice(3));
    } else if (t.startsWith('pr-')) {
      pr = tokenPx(t.slice(3));
    } else if (t === 'mx-auto') {
      mxAuto = true;
    } else if (t.startsWith('mx-')) {
      mx = tokenPx(t.slice(3));
    } else if (t === 'border') {
      borderX = 1;
    } else if (t === 'max-w-3xl') {
      maxW = 768;
    } else if (t === '[scrollbar-gutter:stable]') {
      stableGutter = true;
    } else if (t === 'rounded-modal') {
      radius = 24;
    } else if (t === 'rounded-2xl') {
      radius = 16;
    }
  }
  return { pl, pr, mx, borderX, maxW, mxAuto, stableGutter, radius };
}

/**
 * 沿真实挂载的 DOM 祖先链（从列根 `ancestor` 到 `target`）逐层解算 border-box 与 content-box 横向区间。
 * 模拟 CSS border-box 盒模型、`mx-auto`、`max-w-*` 与纵向滚动条槽位（溢出或 `scrollbar-gutter: stable` 均占 4px）。
 */
function resolveElementBoxes(
  ancestor: HTMLElement,
  target: HTMLElement,
  colWidth: number,
  hasOverflow: boolean,
): { borderBox: HBox; contentBox: HBox; radius: number } {
  const chain: HTMLElement[] = [];
  let cur: HTMLElement | null = target;
  while (cur && cur !== ancestor) {
    chain.unshift(cur);
    cur = cur.parentElement;
  }
  if (cur !== ancestor) throw new Error('target is not inside ancestor');

  let avail: HBox = { left: 0, right: colWidth };
  let lastBorder: HBox = avail;
  let lastRadius = 0;
  let parentRowCenter = false;
  for (const el of chain) {
    const tokens = el.className.split(/\s+/).filter(Boolean);
    const { pl, pr, mx, borderX, maxW, mxAuto, stableGutter, radius } = parseBoxTokens(tokens);

    // absolute 浮层（如 QuestionPin 外壳 `left-0` + `style.right`）
    if (tokens.includes('absolute')) {
      const rightInset = el.style.right ? parseFloat(el.style.right) : 0;
      avail = { left: avail.left, right: avail.right - rightInset };
    }

    const marginBox: HBox = { left: avail.left + mx, right: avail.right - mx };
    const availW = marginBox.right - marginBox.left;
    const boxW = maxW !== undefined ? Math.min(availW, maxW) : availW;
    const centered = mxAuto || parentRowCenter;
    const left = centered ? marginBox.left + (availW - boxW) / 2 : marginBox.left;
    const borderBox: HBox = { left, right: left + boxW };

    const isChatScroller = el.hasAttribute('data-chat-scroll');
    const sbw = isChatScroller && (hasOverflow || stableGutter) ? SCROLLBAR_W : 0;

    avail = {
      left: borderBox.left + borderX + pl,
      right: borderBox.right - borderX - sbw - pr,
    };
    lastBorder = borderBox;
    lastRadius = radius;
    parentRowCenter = tokens.includes('flex') && !tokens.includes('flex-col') && tokens.includes('justify-center');
  }

  return { borderBox: lastBorder, contentBox: avail, radius: lastRadius };
}

const roots: Root[] = [];

describe('ChatView × Composer × QuestionPin 16px 内容基准与 rail 独立 18px 内缩契约（契约 111 / 契约 80）', () => {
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
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it.each([
    { label: '宽屏长对话（出 4px 滚动条）', colWidth: 1100, hasOverflow: true },
    { label: '宽屏短对话（未溢出）', colWidth: 1100, hasOverflow: false },
    { label: '过渡宽度列（790px，处于 768~816px 之间）', colWidth: 790, hasOverflow: true },
    { label: '展开右侧面板窄列（680px）', colWidth: 680, hasOverflow: true },
  ])('$label：对话内容左右边界、placeholder 左右边界、首图标左缘与吸顶胶囊右缘均 0px 对齐输入框上部直线端点', async ({ colWidth, hasOverflow }) => {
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

    // 模拟首条提问已滚出顶缘 + 真实滚动条占宽（溢出或 stable gutter 在 Chromium 下均为 4px）
    const msgNode = scroller.querySelector<HTMLElement>('[data-msg-id="u-1"]')!;
    Object.defineProperty(msgNode, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(msgNode, 'offsetHeight', { value: 36, configurable: true });
    const hasStableGutter = scroller.className.split(/\s+/).includes('[scrollbar-gutter:stable]');
    const effectiveSbw = hasOverflow || hasStableGutter ? SCROLLBAR_W : 0;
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

    // ⑥ 只有 TopRails 每侧额外内缩 2px；其余内容列保持原基准（契约 514）
    const topRails = composerCard.previousElementSibling as HTMLElement;
    expect(topRails).not.toBeNull();
    const railsGeom = resolveElementBoxes(columnHost, topRails, colWidth, hasOverflow);
    expect(COMPOSER_TOP_RAILS_EXTRA_INSET_PX).toBe(2);
    expect(railsGeom.borderBox).toEqual({
      left: outerStraight.left + COMPOSER_TOP_RAILS_EXTRA_INSET_PX,
      right: outerStraight.right - COMPOSER_TOP_RAILS_EXTRA_INSET_PX,
    });

    // ⑦ PermissionSheet 内层内容列左右边界 === 上部直线左右端点（契约 80 / 契约 111）
    const permOuter = scrollWrap.nextElementSibling as HTMLElement;
    const permInner = permOuter.firstElementChild as HTMLElement;
    expect(permInner).not.toBeNull();
    const permGeom = resolveElementBoxes(columnHost, permInner, colWidth, hasOverflow);
    expect(permGeom.contentBox).toEqual(outerStraight);
  });
});
