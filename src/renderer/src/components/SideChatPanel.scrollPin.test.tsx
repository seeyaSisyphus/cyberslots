// @vitest-environment jsdom
/**
 * SideChatPanel 吸顶提问胶囊（QuestionPin）+ 回到底部悬浮钮（BackToBottom）回归测试：
 *  1. 初始贴底 / 未滚出提问时不显示两颗悬浮钮；
 *  2. 滚出分支内提问气泡后，顶部浮出右对齐 QuestionPin（忽略 forkSeedCount 之前的父历史）；
 *  3. 上滑离底后底部中央浮出 BackToBottom，点击 BackToBottom 平滑回底并隐藏按钮；
 *  4. 点击 QuestionPin 先调 stick.interrupt() 打断贴底跟随，再平滑回跳到该提问；流式增量到达不被拽回底部。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import SideChatPanel from './SideChatPanel';

const MAIN_ID = 's-main-side-pin';
const SIDE_ID = 's-side-pin';

const roCallbacks = new Set<ResizeObserverCallback>();
class FakeResizeObserver {
  constructor(private cb: ResizeObserverCallback) {
    roCallbacks.add(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    roCallbacks.delete(this.cb);
  }
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function makeMeta(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;
const origScrollTo = Element.prototype.scrollTo;

beforeEach(() => {
  document.body.innerHTML = '';
  Element.prototype.scrollTo = vi.fn(function (this: HTMLElement, opts?: ScrollToOptions | number) {
    if (opts && typeof opts === 'object' && typeof opts.top === 'number') {
      this.scrollTop = opts.top;
    }
  }) as unknown as typeof Element.prototype.scrollTo;
  window.cyberslots = new Proxy(
    {
      sessionChangesList: vi.fn(async () => []),
      turnUsageCosts: vi.fn(async () => ({})),
    },
    { get: (target, key) => (key in target ? Reflect.get(target, key) : vi.fn(async () => undefined)) },
  ) as unknown as typeof window.cyberslots;

  const messages: UnifiedMessage[] = [
    { kind: 'user', id: 'seed-u-1', turnId: 1, text: '父对话历史提问（不应钉住）', createdAt: 1 },
    { kind: 'text', id: 'seed-a-1', turnId: 1, text: '父对话历史回复', streaming: false, createdAt: 2 },
    { kind: 'user', id: 'br-u-1', turnId: 2, text: '分支第一问', createdAt: 3 },
    { kind: 'text', id: 'br-a-1', turnId: 2, text: '分支第一答', streaming: true, createdAt: 4 },
  ];

  useChatStore.setState({
    activeSessionId: MAIN_ID,
    sessions: [
      makeMeta(MAIN_ID, { status: 'idle' }),
      makeMeta(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 2 }),
    ],
    settings: { language: 'zh', sendKey: 'enter', workspaces: [] } as never,
    ui: {
      [SIDE_ID]: {
        messages,
        models: { current: 'default', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
      },
    } as never,
    pendingMessages: {},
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

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  document.body.innerHTML = '';
  roCallbacks.clear();
  Element.prototype.scrollTo = origScrollTo;
  vi.restoreAllMocks();
});

async function flushFrame(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
}

describe('SideChatPanel · QuestionPin 与 BackToBottom 交互闭环', () => {
  it('滚出分支提问展示 QuestionPin 与 BackToBottom，点击回跳不被流式拽回，点回底部恢复贴底', async () => {
    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={440} />);
    });

    const scroller = container.querySelector<HTMLDivElement>('.overflow-y-auto')!;
    expect(scroller).toBeTruthy();

    let contentH = 300;
    const clientH = 400;
    let curTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => contentH });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientH });
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 440 });
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 436 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => curTop,
      set: (v: number) => {
        curTop = Math.max(0, Math.min(v, Math.max(0, contentH - clientH)));
      },
    });

    const brNode = scroller.querySelector<HTMLElement>('[data-msg-id="br-u-1"]')!;
    expect(brNode).toBeTruthy();
    Object.defineProperty(brNode, 'offsetTop', { configurable: true, value: 60 });
    Object.defineProperty(brNode, 'offsetHeight', { configurable: true, value: 36 });
    await act(async () => {
      for (const cb of roCallbacks) cb([], {} as ResizeObserver);
    });
    await flushFrame();

    // 初始短对话且贴底：无 QuestionPin / BackToBottom，且未钉住 forkSeedCount 前的父历史
    expect(container.querySelector('button[title="回到这条提问"]')).toBeNull();
    expect(container.querySelector('button[aria-label="回到底部"]')).toBeNull();

    // 1. 内容增长并贴底（curTop=1000），提问滚出上缘 → 仅出 QuestionPin，不出 BackToBottom
    contentH = 1400;
    await act(async () => {
      for (const cb of roCallbacks) cb([], {} as ResizeObserver);
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();
    expect(container.querySelector('button[title="回到这条提问"]')?.textContent).toBe('分支第一问');
    expect(container.querySelector('button[aria-label="回到底部"]')).toBeNull();

    // 2. 滚轮上滑离底，且 br-u-1 仍在顶缘外（60 + 36 = 96 < 200 + 8）→ 两者同时显示
    curTop = 200;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();

    const pinBtn = container.querySelector<HTMLButtonElement>('button[title="回到这条提问"]');
    const backBtn = container.querySelector<HTMLButtonElement>('button[aria-label="回到底部"]');
    expect(pinBtn).not.toBeNull();
    expect(pinBtn!.textContent).toBe('分支第一问');
    expect(backBtn).not.toBeNull();

    // 3. 点击吸顶提问胶囊 → 平滑回跳到 br-u-1（60 - 14 = 46），流式追高也不应拽回底部
    await act(async () => {
      pinBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(curTop).toBe(46);

    contentH = 1700;
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          [SIDE_ID]: {
            ...s.ui[SIDE_ID]!,
            messages: [
              ...s.ui[SIDE_ID]!.messages.slice(0, -1),
              { kind: 'text', id: 'br-a-1', turnId: 2, text: '分支第一答（流式追加很多内容）', streaming: true, createdAt: 4 },
            ],
          },
        },
      }));
      for (const cb of roCallbacks) cb([], {} as ResizeObserver);
    });
    await flushFrame();
    expect(curTop).toBe(46);

    // 3. 点击回到底部 → 滚到底并隐藏按钮
    const backBtnAfterJump = container.querySelector<HTMLButtonElement>('button[aria-label="回到底部"]');
    expect(backBtnAfterJump).not.toBeNull();
    await act(async () => {
      backBtnAfterJump!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushFrame();
    expect(curTop).toBe(1300);
    expect(container.querySelector('button[aria-label="回到底部"]')).toBeNull();
  });

  it('多提问滚动推进：下一条分支提问逼近顶部产生负 translateY 上推，越过顶缘后无缝接棒', async () => {
    const multiMsgs: UnifiedMessage[] = [
      { kind: 'user', id: 'seed-u-1', turnId: 1, text: '父对话种子问题', createdAt: 1 },
      { kind: 'text', id: 'seed-a-1', turnId: 1, text: '父对话种子回复', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'br-u-1', turnId: 2, text: '分支第一问', createdAt: 3 },
      { kind: 'text', id: 'br-a-1', turnId: 2, text: '分支第一答', streaming: false, createdAt: 4 },
      { kind: 'user', id: 'br-u-2', turnId: 3, text: '分支第二问', createdAt: 5 },
      { kind: 'text', id: 'br-a-2', turnId: 3, text: '分支第二答', streaming: false, createdAt: 6 },
    ];
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [SIDE_ID]: {
          ...s.ui[SIDE_ID]!,
          messages: multiMsgs,
        },
      },
    }));

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={440} />);
    });

    const scroller = container.querySelector<HTMLDivElement>('.overflow-y-auto')!;
    const contentH = 1400;
    const clientH = 400;
    let curTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => contentH });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientH });
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 440 });
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 436 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => curTop,
      set: (v: number) => {
        curTop = Math.max(0, Math.min(v, contentH - clientH));
      },
    });

    const u1 = scroller.querySelector<HTMLElement>('[data-msg-id="br-u-1"]')!;
    const u2 = scroller.querySelector<HTMLElement>('[data-msg-id="br-u-2"]')!;
    Object.defineProperty(u1, 'offsetTop', { configurable: true, value: 20 });
    Object.defineProperty(u1, 'offsetHeight', { configurable: true, value: 36 });
    Object.defineProperty(u2, 'offsetTop', { configurable: true, value: 200 });
    Object.defineProperty(u2, 'offsetHeight', { configurable: true, value: 36 });

    // 1. 滚过第一问但第二问尚远：钉住分支第一问，无上推位移
    curTop = 100;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -80 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();
    const pin1 = container.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pin1.textContent).toBe('分支第一问');
    expect(pin1.parentElement?.style.transform ?? '').toBe('');

    // 2. 第二问逼近顶部（200 - 192 = 8 < 14px）：维持第一问文案并施加负 translateY 上推
    curTop = 192;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();
    const pinPush = container.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pinPush.textContent).toBe('分支第一问');
    expect(pinPush.parentElement?.style.transform).toMatch(/translateY\(-\d+px\)/);

    // 3. 越过第二问底缘（200 + 36 = 236 < 245 + 8）：无缝接棒到分支第二问并归零位移
    curTop = 245;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();
    const pin2 = container.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pin2.textContent).toBe('分支第二问');
    expect(pin2.parentElement?.style.transform ?? '').toBe('');
  });

  it('forkSeedCount > 0 且分支落盘列表为空、仅含 pendingMessages 时仍钉住乐观分支提问且跳过父种子', async () => {
    const seedOnlyMsgs: UnifiedMessage[] = [
      { kind: 'user', id: 'seed-u-1', turnId: 1, text: '父对话历史提问（不应钉住）', createdAt: 1 },
      { kind: 'text', id: 'seed-a-1', turnId: 1, text: '父对话历史回复', streaming: false, createdAt: 2 },
    ];
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [SIDE_ID]: {
          ...s.ui[SIDE_ID]!,
          messages: seedOnlyMsgs,
        },
      },
      pendingMessages: {
        ...s.pendingMessages,
        [SIDE_ID]: [{ kind: 'user', id: 'pend-u-1', turnId: 9, text: '仅来自乐观待发区的分支提问', createdAt: 10 }],
      },
    }));

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={440} />);
    });

    const scroller = container.querySelector<HTMLDivElement>('.overflow-y-auto')!;
    const contentH = 1200;
    const clientH = 400;
    let curTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => contentH });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientH });
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 440 });
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 436 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => curTop,
      set: (v: number) => {
        curTop = Math.max(0, Math.min(v, contentH - clientH));
      },
    });

    const pendNode = scroller.querySelector<HTMLElement>('[data-msg-id="pend-u-1"]')!;
    expect(pendNode).toBeTruthy();
    Object.defineProperty(pendNode, 'offsetTop', { configurable: true, value: 30 });
    Object.defineProperty(pendNode, 'offsetHeight', { configurable: true, value: 36 });

    curTop = 180;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -80 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();

    const pinBtn = container.querySelector<HTMLButtonElement>('button[title="回到这条提问"]');
    expect(pinBtn?.textContent).toBe('仅来自乐观待发区的分支提问');

    await act(async () => {
      pinBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(curTop).toBe(16);
  });

  it('前一问文字、后一问纯文档（remote-attachments）：滚出纯文档后改钉文档摘要且回跳到纯文档气泡', async () => {
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'br-u-text', turnId: 1, text: '上一轮文字提问', createdAt: 1 },
      { kind: 'text', id: 'br-a-text', turnId: 1, text: '上一轮回复', streaming: false, createdAt: 2 },
      {
        kind: 'user',
        id: 'br-u-doc',
        turnId: 2,
        text: '',
        attachments: ['/data/ws/remote-attachments/u1-architecture.pdf'],
        createdAt: 3,
      },
      { kind: 'text', id: 'br-a-doc', turnId: 2, text: '纯文档回复', streaming: false, createdAt: 4 },
    ];
    useChatStore.setState((s) => ({
      sessions: [
        makeMeta(MAIN_ID, { status: 'idle' }),
        makeMeta(SIDE_ID, { sidechat: true, parentId: MAIN_ID, forkSeedCount: 0 }),
      ],
      ui: {
        ...s.ui,
        [SIDE_ID]: {
          ...s.ui[SIDE_ID]!,
          messages: msgs,
        },
      },
    }));

    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={440} />);
    });

    const scroller = container.querySelector<HTMLDivElement>('.overflow-y-auto')!;
    const contentH = 1200;
    const clientH = 400;
    let curTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => contentH });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientH });
    Object.defineProperty(scroller, 'offsetWidth', { configurable: true, value: 440 });
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 436 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => curTop,
      set: (v: number) => {
        curTop = Math.max(0, Math.min(v, contentH - clientH));
      },
    });

    const textNode = scroller.querySelector<HTMLElement>('[data-msg-id="br-u-text"]')!;
    const docNode = scroller.querySelector<HTMLElement>('[data-msg-id="br-u-doc"]')!;
    Object.defineProperty(textNode, 'offsetTop', { configurable: true, value: 20 });
    Object.defineProperty(textNode, 'offsetHeight', { configurable: true, value: 30 });
    Object.defineProperty(docNode, 'offsetTop', { configurable: true, value: 120 });
    Object.defineProperty(docNode, 'offsetHeight', { configurable: true, value: 30 });

    curTop = 240;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -80 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flushFrame();

    const pinBtn = container.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pinBtn).not.toBeNull();
    expect(pinBtn.textContent).toContain('architecture.pdf');
    expect(pinBtn.textContent).not.toBe('上一轮文字提问');

    await act(async () => {
      pinBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(curTop).toBe(106); // 120 - 14
  });
});
