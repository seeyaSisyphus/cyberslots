// @vitest-environment jsdom
/**
 * SideChatPanel 横向边距与主对话同构对齐契约：
 *
 * 1. 输入框卡片左右外边距在同等面板宽（400 / 800 / 1000px）下与主对话 Composer 严格一致：
 *    ≤816px 两侧恒定 24px（px-6），>816px 按 max-w-3xl（768px）居中封顶；
 *    底边距（pb-5）与主对话 Composer 同构；
 * 2. 消息流内容列（CHAT_SCROLLER_GUTTER + CHAT_CONTENT_COLUMN）、PermissionSheet 与输入框
 *    上部直线视觉切点（cardLeft+16 ~ cardRight-16）在有/无纵向滚动条下均 0px 对齐；
 * 3. textarea 左右内边距（COMPOSER_INPUT_PX）与卡片内腔 16px 切点对齐。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { tokenPx } from '../test-utils/spacing';
import Composer from './Composer';
import SideChatPanel from './SideChatPanel';
import { COMPOSER_VISUAL_TANGENT_PX } from './chatColumnLayout';

const MAIN_ID = 's-main-layout';
const SIDE_ID = 's-side-layout';
const SCROLLBAR_W = 4;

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
  pb: number;
  borderX: number;
  maxW?: number;
  mxAuto: boolean;
  stableGutter: boolean;
  radius: number;
} {
  let pl = 0;
  let pr = 0;
  let pb = 0;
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
    } else if (t.startsWith('pb-')) {
      pb = tokenPx(t.slice(3));
    } else if (t === 'mx-auto') {
      mxAuto = true;
    } else if (t === 'border') {
      borderX = 1;
    } else if (t === 'max-w-3xl') {
      maxW = 768;
    } else if (t === '[scrollbar-gutter:stable]') {
      stableGutter = true;
    } else if (t === 'rounded-modal') {
      radius = 24;
    }
  }
  return { pl, pr, pb, borderX, maxW, mxAuto, stableGutter, radius };
}

function resolveElementBoxes(
  ancestor: HTMLElement,
  target: HTMLElement,
  colWidth: number,
  hasOverflow: boolean,
  scrollerEl?: HTMLElement,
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
    const { pl, pr, borderX, maxW, mxAuto, stableGutter, radius } = parseBoxTokens(tokens);

    if (tokens.includes('absolute')) {
      const rightInset = el.style.right ? parseFloat(el.style.right) : 0;
      avail = { left: avail.left, right: avail.right - rightInset };
    }

    const availW = avail.right - avail.left;
    const boxW = maxW !== undefined ? Math.min(availW, maxW) : availW;
    const centered = mxAuto || parentRowCenter;
    const left = centered ? avail.left + (availW - boxW) / 2 : avail.left;
    const borderBox: HBox = { left, right: left + boxW };
    const isScroller = el === scrollerEl;
    const sbw = isScroller && (hasOverflow || stableGutter) ? SCROLLBAR_W : 0;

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

describe('SideChatPanel 横向边距与主对话同轴对齐契约', () => {
  beforeEach(() => {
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
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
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
    const effectiveSbw = hasOverflow || scroller.className.split(/\s+/).includes('[scrollbar-gutter:stable]') ? SCROLLBAR_W : 0;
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
});
