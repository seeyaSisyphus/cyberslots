/**
 * @vitest-environment jsdom
 *
 * 手机端 SideChatOverlay 吸顶提问胶囊（QuestionPin）+ 回到底部悬浮钮（BackToBottom）回归测试：
 *  1. 贴底无按钮；上滑离底且分支提问（forkSeedCount 之后）滚出顶缘后露出 QuestionPin 与 BackToBottom，
 *     点击分别触发定位事务平滑回跳与回到底部；
 *  2. 当被钉住的分支提问位于更早未加载页（windowStart > seed）时，通过 session.getTurnOutline
 *     与 runJumpOlderPaging 只补到 forkSeedCount 下界，绝不越界加载父对话种子历史。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SideChatOverlay from './SideChatOverlay';
import { ActivityGroup } from './ActivityGroup';
import { WorkedForRow } from './TurnStats';
import { SessionIdContext } from './sessionScope';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteMessage, SidechatOpenResult } from '../rpc/protocol';
import type { ToolGroupItemOf } from '@shared/turnFold';
import { getCachedUserImages } from '../services/images';
import { getJumpTarget, getJumpTargetForSession, isJumpLockActive, isJumpLockActiveForSession } from '../services/jumpLockSignal';
import { saveScrollPos, scrollCache } from '../pages/session/sessionScrollHelpers';
import { useSessionSharedRefs } from '../pages/session/sessionSharedRefs';
import { useJumpLock } from '../pages/session/useJumpLock';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;
const BRANCH = 'br-scroll-pin-1';

const roCallbacks = new Set<ResizeObserverCallback>();
let contentH = 1400;
const clientH = 400;
let scrollTopVal = 0;
const msgGeom = new Map<string, { top: number; height: number }>();

const origScrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
const origClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
const origScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
const origGetBoundingClientRect = Element.prototype.getBoundingClientRect;
const origScrollTo = Element.prototype.scrollTo;
const origRO = globalThis.ResizeObserver;

function makeBranch(forkSeedCount: number, id = BRANCH): SidechatOpenResult {
  return {
    id,
    title: '分支滚动胶囊测试',
    engine: 'codex',
    status: 'idle',
    cwd: '/tmp/proj',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    createdAt: now,
    updatedAt: now,
    forkSeedCount,
  };
}

const roots: Root[] = [];

function isScroller(el: Element): boolean {
  return el.classList.contains('session-scroll');
}

function rectOf(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 360,
    bottom: top + height,
    width: 360,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

beforeEach(() => {
  document.body.innerHTML = '';
  useI18nStore.setState({ locale: 'zh' });
  contentH = 1400;
  scrollTopVal = 0;
  msgGeom.clear();
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return isScroller(this) ? contentH : (origScrollHeight?.get?.call(this) ?? 0);
    },
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return isScroller(this) ? clientH : (origClientHeight?.get?.call(this) ?? 0);
    },
  });
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return isScroller(this) ? scrollTopVal : (origScrollTop?.get?.call(this) ?? 0);
    },
    set(this: Element, v: number) {
      if (isScroller(this)) {
        scrollTopVal = Math.max(0, Math.min(v, Math.max(0, contentH - clientH)));
      } else {
        origScrollTop?.set?.call(this, v);
      }
    },
  });
  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    if (isScroller(this)) return rectOf(0, clientH);
    const id = this.getAttribute('data-msg-id');
    if (id && msgGeom.has(id)) {
      const g = msgGeom.get(id)!;
      return rectOf(g.top - scrollTopVal, g.height);
    }
    if (this.classList.contains('history-loader-in')) {
      return rectOf(10 - scrollTopVal, 20);
    }
    return origGetBoundingClientRect.call(this);
  };
  Element.prototype.scrollTo = vi.fn(function (this: HTMLElement, opts?: ScrollToOptions | number) {
    if (opts && typeof opts === 'object' && typeof opts.top === 'number') {
      this.scrollTop = opts.top;
    }
  }) as unknown as typeof Element.prototype.scrollTo;
  globalThis.ResizeObserver = class {
    constructor(private cb: ResizeObserverCallback) {
      roCallbacks.add(cb);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      roCallbacks.delete(this.cb);
    }
  } as unknown as typeof ResizeObserver;

  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [],
    runtimeBySession: {},
    streamBySession: {},
    thinkingBySession: {},
    dispatching: {},
    messagesInvalidated: {},
    draftDocs: {},
    draftImages: {},
    toast: null,
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  for (const [prop, desc] of [
    ['scrollHeight', origScrollHeight],
    ['clientHeight', origClientHeight],
    ['scrollTop', origScrollTop],
  ] as const) {
    Object.defineProperty(Element.prototype, prop, desc ?? { configurable: true, value: undefined });
  }
  Element.prototype.getBoundingClientRect = origGetBoundingClientRect;
  Element.prototype.scrollTo = origScrollTo;
  globalThis.ResizeObserver = origRO;
  roCallbacks.clear();
  vi.restoreAllMocks();
});

async function flush(ms = 40): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('SideChatOverlay · 移动端 QuestionPin 与 BackToBottom', () => {
  it('贴底无按钮；上滑离底且分支提问滚出顶缘后展示 QuestionPin 与 BackToBottom，点击分别回跳与回底', async () => {
    const items: RemoteMessage[] = [
      { id: 'seed-u', turnId: 1, kind: 'user', text: '父对话提问（不应渲染或钉住）', createdAt: 1 },
      { id: 'seed-a', turnId: 1, kind: 'text', text: '父对话回答', streaming: false, createdAt: 2 },
      { id: 'br-u1', turnId: 2, kind: 'user', text: '分支首轮提问', createdAt: 3 },
      { id: 'br-a1', turnId: 2, kind: 'text', text: '分支首轮回复', streaming: false, createdAt: 4 },
    ];
    msgGeom.set('br-u1', { top: 48, height: 36 });
    msgGeom.set('br-a1', { top: 96, height: 120 });

    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: items.length, items };
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(2)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(60);

    const scroller = host.querySelector<HTMLDivElement>('.session-scroll')!;
    expect(scroller).toBeTruthy();
    const msgEl = scroller.querySelector<HTMLElement>('[data-msg-id="br-u1"]')!;
    expect(msgEl).toBeTruthy();
    Object.defineProperty(msgEl, 'offsetTop', { configurable: true, value: 48 });
    Object.defineProperty(msgEl, 'offsetHeight', { configurable: true, value: 36 });

    // 初始短对话且贴底（scrollTop=0，提问仍在视口内）：均不显示
    contentH = 300;
    scrollTopVal = 0;
    await act(async () => {
      for (const cb of roCallbacks) cb([], {} as ResizeObserver);
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flush(40);
    expect(host.querySelector('button[title="回到这条提问"]')).toBeNull();
    expect(host.querySelector('button[aria-label="回到底部"]')).toBeNull();

    // 长内容贴底后滚轮上滑离底，br-u1（48+36=84 < 200+4）完全滚出顶缘
    contentH = 1400;
    await act(async () => {
      for (const cb of roCallbacks) cb([], {} as ResizeObserver);
    });
    scrollTopVal = 200;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flush(40);

    const pinBtn = host.querySelector<HTMLButtonElement>('button[title="回到这条提问"]');
    const backBtn = host.querySelector<HTMLButtonElement>('button[aria-label="回到底部"]');
    expect(pinBtn).not.toBeNull();
    expect(pinBtn!.textContent).toBe('分支首轮提问');
    expect(backBtn).not.toBeNull();

    // 点击 QuestionPin：定位事务回跳到 48 - 12 = 36
    await act(async () => {
      pinBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(40);
    expect(scrollTopVal).toBe(36);

    // 点击 BackToBottom：滚回底部并播完 150ms pop-out 离场动画后卸载
    const backBtnAfter = host.querySelector<HTMLButtonElement>('button[aria-label="回到底部"]');
    expect(backBtnAfter).not.toBeNull();
    await act(async () => {
      backBtnAfter!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(scrollTopVal).toBe(1000);
    await flush(200);
    expect(host.querySelector('button[aria-label="回到底部"]')).toBeNull();
  });

  it('长分支通过 outline 钉住未加载页提问并点击补页：止于 forkSeedCount 边界绝不加载父种子', async () => {
    const branchId = 'br-scroll-pin-long';
    const seedCount = 20;
    const allMessages: RemoteMessage[] = [];
    for (let i = 0; i < seedCount; i++) {
      allMessages.push({
        id: `seed-${i}`,
        turnId: 0,
        kind: i % 2 === 0 ? 'user' : 'text',
        text: `父历史 ${i}`,
        ...(i % 2 === 1 ? { streaming: false } : {}),
        createdAt: 100 + i,
      } as RemoteMessage);
    }
    for (let i = 0; i < 160; i++) {
      const idx = seedCount + i;
      const id = i === 0 ? 'br-target-old' : `m-${idx}`;
      allMessages.push({
        id,
        turnId: Math.floor(i / 2) + 1,
        kind: i % 2 === 0 ? 'user' : 'text',
        text: i === 0 ? '分支最早一条提问' : `消息 ${idx}`,
        ...(i % 2 === 1 ? { streaming: false } : {}),
        createdAt: 1000 + idx,
      } as RemoteMessage);
      // 尾窗节点放在 200+，让滚到 120 时已加载提问全部位于视口内，从而触发 getTurnOutline 兜底
      msgGeom.set(id, { top: 200 + i * 20, height: 36 });
    }
    const total = allMessages.length; // 180
    const tail = allMessages.slice(40); // start = 40
    const requestedOffsets: number[] = [];

    callMock.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') return { total, items: tail };
      if (method === 'session.getMessages') {
        const p = (params ?? {}) as { offset?: number; limit?: number };
        const offset = Math.max(0, p.offset ?? 0);
        const limit = Math.max(0, p.limit ?? 50);
        requestedOffsets.push(offset);
        return { total, items: allMessages.slice(offset, offset + limit) };
      }
      if (method === 'session.getTurnOutline') {
        return {
          totalMessages: total,
          items: [{ id: 'br-target-old', turnIndex: 0, msgIndex: seedCount, question: '分支最早一条提问' }],
        };
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(seedCount, branchId)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(60);

    const scroller = host.querySelector<HTMLDivElement>('.session-scroll')!;
    const loader = scroller.querySelector<HTMLElement>('.history-loader-in');
    if (loader) {
      Object.defineProperty(loader, 'offsetTop', { configurable: true, value: 10 });
      Object.defineProperty(loader, 'offsetHeight', { configurable: true, value: 20 });
    }
    // 跳过顶部加载条：滚动到 120 露出基于 getTurnOutline 的分支更早提问胶囊
    scrollTopVal = 120;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flush(80);

    const pinBtn = host.querySelector<HTMLButtonElement>('button[title="回到这条提问"]');
    expect(pinBtn).not.toBeNull();
    expect(pinBtn!.textContent).toBe('分支最早一条提问');

    await act(async () => {
      pinBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(80);

    // 补页起点不得低于 forkSeedCount (20)，且目标节点已进入 DOM
    expect(requestedOffsets.length).toBeGreaterThan(0);
    expect(Math.min(...requestedOffsets)).toBeGreaterThanOrEqual(seedCount);
    expect(host.querySelector('[data-msg-id="br-target-old"]')).not.toBeNull();
  });

  it('跨越 forkSeedCount 的缺口不丢消息、夹紧 beforeId start<seed 并恢复 WorkedFor 折叠', async () => {
    const branchId = 'br-gap-seed-fold';
    const seed = 20;
    const allMessages: RemoteMessage[] = [];
    for (let i = 0; i < seed; i++) {
      allMessages.push({
        id: `seed-${i}`,
        turnId: 0,
        kind: i % 2 === 0 ? 'user' : 'text',
        text: `父历史 ${i}`,
        ...(i % 2 === 1 ? { streaming: false } : {}),
        createdAt: 100 + i,
      } as RemoteMessage);
    }
    // 20..29：分支第 1 回合；30..42：分支任务链（1 问 + Turn2 + Turn3，需 allowTaskRunFold 恢复后折叠成 worked:task-*）
    allMessages.push({ id: 'br-q1', turnId: 1, kind: 'user', text: '分支第一问', createdAt: 1020 } as RemoteMessage);
    for (let i = 21; i <= 27; i++) {
      allMessages.push({
        id: `br-t-${i}`,
        turnId: 1,
        kind: 'tool_call',
        title: `read_${i}`,
        toolKind: 'read',
        toolName: 'read_file',
        status: 'completed',
        durationMs: 100,
        createdAt: 1000 + i,
      } as RemoteMessage);
    }
    allMessages.push({ id: 'br-a1', turnId: 1, kind: 'text', text: '第一回合结论', streaming: false, createdAt: 1028 } as RemoteMessage);
    allMessages.push({ id: 'br-e1', turnId: 1, kind: 'turn_end', durationMs: 2500, stopReason: 'end_turn', createdAt: 1029 } as RemoteMessage);
    allMessages.push({ id: 'br-q2', turnId: 2, kind: 'user', text: '分支任务链提问', createdAt: 1030 } as RemoteMessage);
    for (let i = 31; i <= 35; i++) {
      allMessages.push({
        id: `br-t2-${i}`,
        turnId: 2,
        kind: 'tool_call',
        title: `grep_${i}`,
        toolKind: 'search',
        toolName: 'grep',
        status: 'completed',
        durationMs: 80,
        createdAt: 1000 + i,
      } as RemoteMessage);
    }
    allMessages.push({ id: 'br-a2', turnId: 2, kind: 'text', text: '阶段一汇报', streaming: false, createdAt: 1036 } as RemoteMessage);
    allMessages.push({ id: 'br-e2', turnId: 2, kind: 'turn_end', durationMs: 1200, stopReason: 'end_turn', createdAt: 1037 } as RemoteMessage);
    for (let i = 38; i <= 40; i++) {
      allMessages.push({
        id: `br-t3-${i}`,
        turnId: 3,
        kind: 'tool_call',
        title: `bash_${i}`,
        toolKind: 'execute',
        toolName: 'bash',
        status: 'completed',
        durationMs: 90,
        createdAt: 1000 + i,
      } as RemoteMessage);
    }
    allMessages.push({ id: 'br-a3', turnId: 3, kind: 'text', text: '任务链最终交付', streaming: false, createdAt: 1041 } as RemoteMessage);
    allMessages.push({
      id: 'br-e3',
      turnId: 3,
      kind: 'turn_end',
      durationMs: 1300,
      stopReason: 'end_turn',
      backgroundPending: false,
      createdAt: 1042,
    } as RemoteMessage);

    let tailPhase = 0;
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        tailPhase += 1;
        // 首次返回 [5..10) 仅含少量历史；invalidate 后 refetch 返回 [30..43) 形成 gap=[10, 30) 跨越 seed=20
        if (tailPhase === 1) return { total: 10, items: allMessages.slice(5, 10) };
        return { total: allMessages.length, items: allMessages.slice(30) };
      }
      if (method === 'session.getMessages') {
        // 刻意返回越过 seed=20 的 [15..30) 与 start=15（末尾附带 anchorId=allMessages[30]）
        const p = (params ?? {}) as { beforeId?: string };
        if (p.beforeId === allMessages[30]!.id) {
          return { total: allMessages.length, start: 15, items: allMessages.slice(15, 31) };
        }
        return { total: allMessages.length, start: 20, items: allMessages.slice(20, 31) };
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(seed, branchId)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(60);

    // 触发 invalidate 形成跨越 seed=20 的 gap=[10, 30)
    await act(async () => {
      useRemoteStore.setState((s) => ({
        messagesInvalidated: { ...s.messagesInvalidated, [branchId]: 1 },
      }));
    });
    await flush(220);

    // 1. 可见分支尾段 [30..42] 完整上屏（不被旧 seedOffset 错切）；gap 未闭合前禁用外层任务链折叠
    expect(host.querySelector(`[data-msg-id="${allMessages[30]!.id}"]`)).not.toBeNull();
    expect(host.querySelector('[data-msg-id="br-e3"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-item-key^="worked:task-"]').length).toBe(0);

    // 2. 点击「加载更早消息」回填缺口（服务端返回 start=15）：夹紧到 seed=20，不渲染 seed-15..19 且恢复 WorkedFor 任务链折叠
    const loadBtn = host.querySelector<HTMLButtonElement>('.history-loader-in button');
    expect(loadBtn).not.toBeNull();
    await act(async () => {
      loadBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(80);

    for (let i = 15; i < seed; i++) {
      expect(host.querySelector(`[data-msg-id="seed-${i}"]`)).toBeNull();
    }
    expect(host.querySelector('[data-msg-id="br-q1"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-item-key^="worked:task-"]').length).toBeGreaterThan(0);
    expect(host.querySelector('.history-loader-in')).toBeNull();
  });

  it('touchstart + touchmove 手势打断在途 QuestionPin 跳转，后续回页完成不再强拽视口', async () => {
    const branchId = 'br-touch-interrupt';
    const seedCount = 20;
    const allMessages: RemoteMessage[] = [];
    for (let i = 0; i < seedCount; i++) {
      allMessages.push({
        id: `seed-${i}`,
        turnId: 0,
        kind: i % 2 === 0 ? 'user' : 'text',
        text: `父 ${i}`,
        ...(i % 2 === 1 ? { streaming: false } : {}),
        createdAt: 100 + i,
      } as RemoteMessage);
    }
    for (let i = 0; i < 160; i++) {
      const idx = seedCount + i;
      const id = i === 0 ? 'br-target-touch' : `mt-${idx}`;
      allMessages.push({
        id,
        turnId: Math.floor(i / 2) + 1,
        kind: i % 2 === 0 ? 'user' : 'text',
        text: i === 0 ? '长分支目标问题' : `正文 ${idx}`,
        ...(i % 2 === 1 ? { streaming: false } : {}),
        createdAt: 1000 + idx,
      } as RemoteMessage);
      msgGeom.set(id, { top: 200 + i * 20, height: 36 });
    }
    const tail = allMessages.slice(40);
    let resolvePage: ((v: { total: number; items: RemoteMessage[] }) => void) | null = null;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: allMessages.length, items: tail };
      if (method === 'session.getMessages') {
        return await new Promise<{ total: number; items: RemoteMessage[] }>((r) => {
          resolvePage = r;
        });
      }
      if (method === 'session.getTurnOutline') {
        return {
          totalMessages: allMessages.length,
          items: [{ id: 'br-target-touch', turnIndex: 0, msgIndex: seedCount, question: '长分支目标问题' }],
        };
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(seedCount, branchId)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(60);

    const scroller = host.querySelector<HTMLDivElement>('.session-scroll')!;
    scrollTopVal = 120;
    await act(async () => {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flush(80);

    const pinBtn = host.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(pinBtn).not.toBeNull();
    await act(async () => {
      pinBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(isJumpLockActiveForSession(branchId)).toBe(true);

    // 用户手势介入：touchstart -> touchmove -> touchend 立即取消定位事务
    const touch = (x: number, y: number): Touch => ({ clientX: x, clientY: y }) as Touch;
    await act(async () => {
      scroller.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(100, 180)] }));
      scroller.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [touch(100, 150)] }));
      scroller.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [touch(100, 150)] }));
    });
    expect(isJumpLockActiveForSession(branchId)).toBe(false);

    // 迟到的旧补页返回：不得再强拽 scrollTop，目标节点也未因续跳定位落入顶部
    scrollTopVal = 500;
    await act(async () => {
      resolvePage?.({ total: allMessages.length, items: allMessages.slice(seedCount, 41) });
    });
    await flush(60);
    expect(scrollTopVal).toBe(500);
    expect(isJumpLockActive()).toBe(false);
  });

  it('SessionPage 与 SideChatOverlay 并存时 jumpLockSignal 按 owner/sessionId 隔离，关闭/卸载互不踩踏', async () => {
    const mainSessionId = 'main-iso-1';
    const branchId = 'br-iso-1';
    scrollCache.clear();
    const items: RemoteMessage[] = [
      { id: 'br-q', turnId: 1, kind: 'user', text: '分支问题', createdAt: 10 },
      { id: 'br-a', turnId: 1, kind: 'text', text: '分支回复', streaming: false, createdAt: 11 },
    ];
    msgGeom.set('br-q', { top: 40, height: 32 });
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') return { total: items.length, items };
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    let triggerMainJump: ((id: string) => void) | null = null;
    let cancelMainJump: (() => void) | null = null;
    let deliverLateMainTarget: (() => void) | null = null;
    function MainHarness(): JSX.Element {
      const refs = useSessionSharedRefs(mainSessionId);
      const [hasLateTarget, setHasLateTarget] = React.useState(false);
      deliverLateMainTarget = () => setHasLateTarget(true);
      const [mainScrollEl] = React.useState(() => {
        const el = document.createElement('div');
        Object.defineProperty(el, 'scrollHeight', { value: 2000, configurable: true });
        Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true });
        Object.defineProperty(el, 'scrollTop', { value: 400, writable: true, configurable: true });
        return el;
      });
      refs.listRef.current = mainScrollEl;

      const { handleJumpToQuestion, cancelJump } = useJumpLock({
        sessionId: mainSessionId,
        refs,
        loadOlder: async () => undefined,
        enqueueWindowUpdate: async () => false,
        setAtBottom: () => undefined,
        enableSearchHighlight: false,
      });
      triggerMainJump = handleJumpToQuestion;
      cancelMainJump = () => cancelJump('user-intent');
      const workedItems = React.useMemo(
        () => [
          {
            type: 'msg' as const,
            msg: { id: 'main-seed-item', turnId: 1, kind: 'text', text: '主会话已有步骤', streaming: false, createdAt: 4 } as RemoteMessage,
          },
          ...(hasLateTarget
            ? [
                {
                  type: 'msg' as const,
                  msg: { id: 'main-late-tool', turnId: 1, kind: 'text', text: '主会话迟到产物', streaming: false, createdAt: 5 } as RemoteMessage,
                },
              ]
            : []),
        ],
        [hasLateTarget],
      );
      const actGroup = React.useMemo<ToolGroupItemOf<RemoteMessage>>(
        () => ({
          type: 'tools',
          id: 'main-act-grp',
          entries: [
            {
              id: 'main-act-seed',
              turnId: 1,
              kind: 'tool_call',
              title: 'read_seed',
              toolKind: 'read',
              toolName: 'read_file',
              status: 'completed',
              createdAt: 4,
            } as Extract<RemoteMessage, { kind: 'tool_call' }>,
            ...(hasLateTarget
              ? [
                  {
                    id: 'main-late-tool',
                    turnId: 1,
                    kind: 'tool_call',
                    title: 'read_late_target',
                    toolKind: 'read',
                    toolName: 'read_file',
                    status: 'completed',
                    createdAt: 5,
                  } as Extract<RemoteMessage, { kind: 'tool_call' }>,
                ]
              : []),
          ],
        }),
        [hasLateTarget],
      );
      return (
        <SessionIdContext.Provider value={mainSessionId}>
          <div id="main-worked-wrap">
            <WorkedForRow
              durationMs={1000}
              stageCount={1}
              items={workedItems}
              renderItem={(it) => (it.type === 'msg' && it.msg.kind === 'text' ? <div key={it.msg.id}>{it.msg.text}</div> : <div />)}
            />
          </div>
          <div id="main-activity-wrap">
            <ActivityGroup group={actGroup} />
          </div>
        </SessionIdContext.Provider>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    let showSideChat = true;
    const renderBoth = async (): Promise<void> => {
      await act(async () => {
        root.render(
          <>
            <MainHarness />
            {showSideChat && (
              <SideChatOverlay
                branch={makeBranch(0, branchId)}
                opening={false}
                onRetry={() => undefined}
                onClose={() => {
                  showSideChat = false;
                }}
              />
            )}
          </>,
        );
      });
    };

    await renderBoth();
    await flush(60);

    // 初始主会话折叠容器未展开（确认后续展开非假绿）
    expect(host.querySelector('#main-worked-wrap .collapsible.open')).toBeNull();
    expect(host.querySelector('#main-activity-wrap .collapsible.open')).toBeNull();

    // 1. 主会话发起定位到尚未入 DOM 的 main-late-tool：主会话持锁且保留目标快照
    await act(async () => {
      triggerMainJump?.('main-late-tool');
    });
    expect(isJumpLockActiveForSession(mainSessionId)).toBe(true);
    expect(isJumpLockActiveForSession(branchId)).toBe(false);
    const mainTargetSnap1 = getJumpTargetForSession(mainSessionId);
    expect(mainTargetSnap1?.messageId).toBe('main-late-tool');

    // saveScrollPos 只拦正处于 jump 飞行态的 mainSessionId（不覆盖起步前快照），不误伤无关 branchId
    const mainSnapBefore = scrollCache.get(mainSessionId);
    const dummyEl = document.createElement('div');
    Object.defineProperty(dummyEl, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(dummyEl, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(dummyEl, 'scrollTop', { value: 900, configurable: true });
    saveScrollPos(mainSessionId, dummyEl, false);
    expect(scrollCache.get(mainSessionId)).toEqual(mainSnapBefore);
    saveScrollPos(branchId, dummyEl, false);
    expect(scrollCache.get(branchId)).toEqual({ ratio: 900 / 1500, wasAtBottom: false });

    // 2. 分支自身在主会话仍在等目标期间发起定位（切换全局 latest 到 br-q）：
    //    主会话按 sessionId 读取仍稳定返回同一 JumpTarget 引用（Object.is 不抖动）
    const sideScroller = host.querySelector<HTMLDivElement>('.session-scroll')!;
    contentH = 1200;
    scrollTopVal = 140;
    await act(async () => {
      sideScroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -80 }));
      sideScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await flush(60);
    const sidePinBtn = host.querySelector<HTMLButtonElement>('button[title="回到这条提问"]')!;
    expect(sidePinBtn).not.toBeNull();
    await act(async () => {
      sidePinBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getJumpTargetForSession(branchId)?.messageId).toBe('br-q');
    expect(getJumpTargetForSession(mainSessionId)).toBe(mainTargetSnap1);
    expect(isJumpLockActiveForSession(branchId)).toBe(true);
    expect(isJumpLockActiveForSession(mainSessionId)).toBe(true);

    // 3. 在 SideChat 仍持锁期间，main-late-tool 迟到补入主会话 DOM：
    //    WorkedForRow 与 ActivityGroup 按 sessionId 照常自动展开且 reveal 迟到目标
    await act(async () => {
      deliverLateMainTarget?.();
    });
    expect(host.querySelector('#main-worked-wrap .collapsible.open')).not.toBeNull();
    expect(host.querySelector('#main-worked-wrap')?.textContent).toContain('主会话迟到产物');
    expect(host.querySelector('#main-activity-wrap .collapsible.open')).not.toBeNull();

    // 4. 若主会话先结束定位，SideChat 自身的 br-q 目标与锁继续保留；随后关层/卸载 SideChat 才全部归零
    await act(async () => {
      cancelMainJump?.();
    });
    expect(isJumpLockActiveForSession(mainSessionId)).toBe(false);
    expect(getJumpTargetForSession(mainSessionId)).toBeNull();
    expect(isJumpLockActiveForSession(branchId)).toBe(true);
    expect(getJumpTargetForSession(branchId)?.messageId).toBe('br-q');

    const backBtn = host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
    expect(backBtn).not.toBeNull();
    await act(async () => {
      backBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    showSideChat = false;
    await renderBoth();
    expect(isJumpLockActiveForSession(branchId)).toBe(false);
    expect(getJumpTargetForSession(branchId)).toBeNull();

    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    expect(isJumpLockActive()).toBe(false);
    expect(getJumpTarget()).toBeNull();
  });

  it('requestClose 与 unmount 立即取消 refetchLadder 定时器且不再写入全局 stream/thinking 快照', async () => {
    const branchId = 'br-ladder-cancel';
    let tailCalls = 0;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') {
        tailCalls += 1;
        return { total: 0, items: [] };
      }
      if (method === 'session.send') {
        return { accepted: true, messageId: 'm-sent-1' };
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(0, branchId)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(60);

    const seedSpy = vi.fn();
    const thinkingSpy = vi.fn();
    const origSeed = useRemoteStore.getState().seedStreamSnapshot;
    const origThinking = useRemoteStore.getState().reconcileThinkingSnapshot;
    useRemoteStore.setState({
      seedStreamSnapshot: seedSpy,
      reconcileThinkingSnapshot: thinkingSpy,
    });

    vi.useFakeTimers();
    try {
      const ta = host.querySelector<HTMLTextAreaElement>('textarea')!;
      expect(ta).toBeTruthy();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, '测试对账阶梯取消');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const callsBeforeSend = tailCalls;
      const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      await act(async () => {
        sendBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      // 发送成功后立即触发 requestClose + 卸载，推进 25s 确认 refetchLadder 未继续发 RPC 或污染 store
      const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
      await act(async () => {
        closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        root.unmount();
      });
      roots.length = 0;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });

      expect(tailCalls).toBe(callsBeforeSend);
      expect(seedSpy).not.toHaveBeenCalled();
      expect(thinkingSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      useRemoteStore.setState({
        seedStreamSnapshot: origSeed,
        reconcileThinkingSnapshot: origThinking,
      });
    }
  });

  it('延迟 refetch 回包期间 requestClose -> 卸载 -> 重开同分支：旧实例迟到回包绝不篡改全局流快照', async () => {
    const branchId = 'br-reopen-race';
    let tailCallCount = 0;
    let resolveDelayedRefetch1: ((v: { total: number; items: RemoteMessage[]; stream?: { text: string; active: boolean } }) => void) | null = null;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') {
        tailCallCount += 1;
        if (tailCallCount === 1) return { total: 0, items: [] };
        if (tailCallCount === 2) {
          return await new Promise<{ total: number; items: RemoteMessage[]; stream?: { text: string; active: boolean } }>((r) => {
            resolveDelayedRefetch1 = r;
          });
        }
        return {
          total: 1,
          items: [{ id: 'fresh-u1', turnId: 1, kind: 'user', text: '新实例消息', createdAt: 200 } as RemoteMessage],
          stream: { text: 'fresh-stream', active: true },
        };
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host1 = document.createElement('div');
    document.body.appendChild(host1);
    const root1 = createRoot(host1);
    roots.push(root1);
    await act(async () => {
      root1.render(
        <SideChatOverlay
          branch={makeBranch(0, branchId)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(60);

    // 触发旧实例 invalidate，使第 2 次 getMessagesTail 挂起在途
    await act(async () => {
      useRemoteStore.setState((s) => ({
        messagesInvalidated: { ...s.messagesInvalidated, [branchId]: 1 },
      }));
    });
    await flush(200);
    expect(tailCallCount).toBe(2);
    expect(resolveDelayedRefetch1).not.toBeNull();

    // 旧实例在回包未返前 requestClose -> 卸载；紧接着新实例以同 branchId 重开
    const closeBtn = host1.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
    await act(async () => {
      closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      root1.unmount();
    });
    host1.remove();
    roots.splice(roots.indexOf(root1), 1);

    const seedSpy = vi.fn();
    const thinkingSpy = vi.fn();
    const origSeed = useRemoteStore.getState().seedStreamSnapshot;
    const origThinking = useRemoteStore.getState().reconcileThinkingSnapshot;
    useRemoteStore.setState({
      seedStreamSnapshot: seedSpy,
      reconcileThinkingSnapshot: thinkingSpy,
    });
    try {
      const host2 = document.createElement('div');
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      roots.push(root2);
      await act(async () => {
        root2.render(
          <SideChatOverlay
            branch={makeBranch(0, branchId)}
            opening={false}
            onRetry={() => undefined}
            onClose={() => undefined}
          />,
        );
      });
      await flush(60);

      expect(seedSpy).toHaveBeenCalledTimes(1);
      expect(seedSpy).toHaveBeenLastCalledWith(branchId, { text: 'fresh-stream', active: true }, { snapFloor: true });
      const callsAfterReopen = seedSpy.mock.calls.length;
      const thinkingAfterReopen = thinkingSpy.mock.calls.length;

      // 旧实例迟到的第 2 次回包到达：绝不再调用 seedStreamSnapshot / reconcileThinkingSnapshot
      await act(async () => {
        resolveDelayedRefetch1?.({
          total: 1,
          items: [{ id: 'stale-u1', turnId: 1, kind: 'user', text: '旧实例消息', createdAt: 100 } as RemoteMessage],
          stream: { text: 'stale-stream-must-ignore', active: false },
        });
      });
      await flush(40);

      expect(seedSpy).toHaveBeenCalledTimes(callsAfterReopen);
      expect(thinkingSpy).toHaveBeenCalledTimes(thinkingAfterReopen);
      expect(host2.querySelector('[data-msg-id="fresh-u1"]')).not.toBeNull();
    } finally {
      useRemoteStore.setState({
        seedStreamSnapshot: origSeed,
        reconcileThinkingSnapshot: origThinking,
      });
    }
  });

  it('React.StrictMode 两次 setup→cleanup→setup 挂载后 closingRef 不卡死，refetch 与 loadOlder 正常提交', async () => {
    const branchId = 'br-strict-mode';
    const seedCount = 2;
    const allMessages: RemoteMessage[] = [
      { id: 'seed-0', turnId: 0, kind: 'user', text: '父提问', createdAt: 1 },
      { id: 'seed-1', turnId: 0, kind: 'text', text: '父回复', streaming: false, createdAt: 2 },
      { id: 'br-early-q', turnId: 1, kind: 'user', text: '分支最早提问', createdAt: 10 },
      { id: 'br-early-a', turnId: 1, kind: 'text', text: '分支最早回复', streaming: false, createdAt: 11 },
      { id: 'br-mid-q', turnId: 2, kind: 'user', text: '分支中段提问', createdAt: 12 },
      { id: 'br-mid-a', turnId: 2, kind: 'text', text: '分支中段回复', streaming: false, createdAt: 13 },
    ];
    let tailCount = 0;
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        tailCount += 1;
        // 首次两段严格模式重复挂载均返回 [4..6)；invalidate refetch 后追加第 3 轮消息
        if (tailCount <= 2) {
          return { total: allMessages.length, items: allMessages.slice(4) };
        }
        return {
          total: allMessages.length + 1,
          items: [
            ...allMessages.slice(4),
            { id: 'br-new-q', turnId: 3, kind: 'user', text: 'StrictMode refetch 新提问', createdAt: 14 },
          ],
        };
      }
      if (method === 'session.getMessages') {
        const p = (params ?? {}) as { beforeId?: string };
        if (p.beforeId === 'br-mid-q') {
          return { total: allMessages.length + 1, start: 2, items: allMessages.slice(2, 5) };
        }
        return { total: allMessages.length + 1, start: 2, items: allMessages.slice(2, 5) };
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <React.StrictMode>
          <SideChatOverlay
            branch={makeBranch(seedCount, branchId)}
            opening={false}
            onRetry={() => undefined}
            onClose={() => undefined}
          />
        </React.StrictMode>,
      );
    });
    await flush(60);

    expect(host.querySelector('[data-msg-id="br-mid-q"]')).not.toBeNull();

    // 1. invalidate 触发 refetch：若 closingRef 未复位会直接被 isOpAlive 吞掉导致收不到新消息
    await act(async () => {
      useRemoteStore.setState((s) => ({
        messagesInvalidated: { ...s.messagesInvalidated, [branchId]: 1 },
      }));
    });
    await flush(220);
    expect(host.querySelector('[data-msg-id="br-new-q"]')).not.toBeNull();

    // 2. loadOlder 向前翻页：必须能顺利合入 [br-early-q, br-early-a]
    const loadBtn = host.querySelector<HTMLButtonElement>('.history-loader-in button')!;
    expect(loadBtn).not.toBeNull();
    await act(async () => {
      loadBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(80);
    expect(host.querySelector('[data-msg-id="br-early-q"]')).not.toBeNull();
  });

  it('requestClose 后 220ms 离场动画窗口内（未卸载前），延迟到达的 loadTailWindow / loadRuntime / loadUserImages 均不写回', async () => {
    // 场景 A：首屏 loadTailWindow + loadRuntime 在途时 requestClose（仍停留在离场窗口，未卸载）
    const branchId1 = 'br-leave-window-a';
    let resolveTail1: ((v: { total: number; items: RemoteMessage[]; stream?: { text: string; active: boolean } }) => void) | null = null;
    let resolveRuntime1: ((v: Record<string, unknown>) => void) | null = null;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') {
        return await new Promise<{ total: number; items: RemoteMessage[]; stream?: { text: string; active: boolean } }>((r) => {
          resolveTail1 = r;
        });
      }
      if (method === 'session.getRuntime') {
        return await new Promise<Record<string, unknown>>((r) => {
          resolveRuntime1 = r;
        });
      }
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const seedSpy = vi.fn();
    const thinkingSpy = vi.fn();
    const origSeed = useRemoteStore.getState().seedStreamSnapshot;
    const origThinking = useRemoteStore.getState().reconcileThinkingSnapshot;
    useRemoteStore.setState({
      seedStreamSnapshot: seedSpy,
      reconcileThinkingSnapshot: thinkingSpy,
    });

    try {
      const host1 = document.createElement('div');
      document.body.appendChild(host1);
      const root1 = createRoot(host1);
      roots.push(root1);
      await act(async () => {
        root1.render(
          <SideChatOverlay
            branch={makeBranch(0, branchId1)}
            opening={false}
            onRetry={() => undefined}
            onClose={() => undefined}
          />,
        );
      });
      await flush(30);
      expect(resolveTail1).not.toBeNull();
      expect(resolveRuntime1).not.toBeNull();

      // 点击返回进入离场窗口（不立刻 unmount）
      const closeBtn1 = host1.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
      await act(async () => {
        closeBtn1.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      // 离场窗口内迟到返回：绝不写回全局快照与 runtimeBySession
      await act(async () => {
        resolveTail1?.({
          total: 1,
          items: [{ id: 'leave-msg-1', turnId: 1, kind: 'user', text: '离场迟到消息', createdAt: 100 }],
          stream: { text: 'leave-stale-stream', active: true },
        });
        resolveRuntime1?.({ status: 'running' });
      });
      await flush(40);
      expect(seedSpy).not.toHaveBeenCalled();
      expect(thinkingSpy).not.toHaveBeenCalled();
      expect(useRemoteStore.getState().runtimeBySession[branchId1]).toBeUndefined();

      // 场景 B：loadUserImages 在途时 requestClose（未卸载），回包到达不写 cacheUserImages / state
      const branchId2 = 'br-leave-window-b';
      let resolveImages2: ((v: Record<string, string[]>) => void) | null = null;
      callMock.mockImplementation(async (method: string) => {
        if (method === 'session.getMessagesTail') {
          return {
            total: 1,
            items: [{ id: 'br-img-u1', turnId: 1, kind: 'user', text: '带图提问', imageCount: 1, createdAt: 100 } as RemoteMessage],
          };
        }
        if (method === 'session.getUserImages') {
          return await new Promise<Record<string, string[]>>((r) => {
            resolveImages2 = r;
          });
        }
        if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
        if (method === 'session.getMeta') return { status: 'idle' };
        return {};
      });

      const host2 = document.createElement('div');
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      roots.push(root2);
      await act(async () => {
        root2.render(
          <SideChatOverlay
            branch={makeBranch(0, branchId2)}
            opening={false}
            onRetry={() => undefined}
            onClose={() => undefined}
          />,
        );
      });
      await flush(50);
      expect(resolveImages2).not.toBeNull();

      const closeBtn2 = host2.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
      await act(async () => {
        closeBtn2.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        resolveImages2?.({ 'br-img-u1': ['data:image/png;base64,LEAVING_SHOULD_IGNORE'] });
      });
      await flush(40);
      expect(getCachedUserImages(branchId2)).toBeUndefined();

      // 场景 C：session.send 延迟 reject + 离场窗口内 session.listChanged -> getMeta 均不回写或弹窗
      const branchId3 = 'br-leave-window-c';
      const toasts3: string[] = [];
      const listeners3 = new Set<(method: string, params: unknown) => void>();
      const onEventSpy = vi.spyOn(client, 'onEvent').mockImplementation((fn) => {
        listeners3.add(fn);
        return () => listeners3.delete(fn);
      });
      let rejectSend3: ((err: Error) => void) | null = null;
      let resolvePreLeaveMeta3: ((v: { status: string }) => void) | null = null;
      let getMetaCalls3 = 0;
      callMock.mockImplementation(async (method: string) => {
        if (method === 'session.getMessagesTail') return { total: 0, items: [] };
        if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
        if (method === 'session.getMeta') {
          getMetaCalls3 += 1;
          if (getMetaCalls3 === 1) {
            return await new Promise<{ status: string }>((r) => {
              resolvePreLeaveMeta3 = r;
            });
          }
          return { status: 'running' };
        }
        if (method === 'session.send') {
          return await new Promise<never>((_, rej) => {
            rejectSend3 = rej;
          });
        }
        return {};
      });

      const host3 = document.createElement('div');
      document.body.appendChild(host3);
      const root3 = createRoot(host3);
      roots.push(root3);
      await act(async () => {
        root3.render(
          <SideChatOverlay
            branch={makeBranch(0, branchId3)}
            opening={false}
            onRetry={() => undefined}
            onClose={() => undefined}
            onToast={(m) => toasts3.push(m)}
          />,
        );
      });
      await flush(50);

      const ta3 = host3.querySelector<HTMLTextAreaElement>('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta3, '要拦截的离场消息');
        ta3.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const sendBtn3 = host3.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
      await act(async () => {
        sendBtn3.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(rejectSend3).not.toBeNull();
      expect(ta3.value).toBe('');

      // 点击返回进入离场窗口，不卸载
      const closeBtn3 = host3.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
      await act(async () => {
        closeBtn3.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const metaCallsAtClose = getMetaCalls3;

      // 离场期间触发 listChanged 不应新发起 getMeta；先前的在途 getMeta 迟到回包也不改 running
      await act(async () => {
        for (const fn of listeners3) fn('session.listChanged', {});
        resolvePreLeaveMeta3?.({ status: 'running' });
      });
      await flush(20);
      expect(getMetaCalls3).toBe(metaCallsAtClose);
      expect(host3.querySelector('button[aria-label="停止"]')).toBeNull();

      // 离场窗口内迟到 send reject：不回填输入框、不弹错误 toast
      await act(async () => {
        rejectSend3?.(new Error('network fail'));
      });
      await flush(20);
      expect(ta3.value).toBe('');
      expect(toasts3).toEqual([]);
      onEventSpy.mockRestore();
    } finally {
      useRemoteStore.setState({
        seedStreamSnapshot: origSeed,
        reconcileThinkingSnapshot: origThinking,
      });
    }
  });

  it('旧分支 session.send 未决时切换到新分支并再发送：旧拒绝/finally 不恢复新输入框也不清零新 sending 态', async () => {
    const b1 = 'br-switch-send-1';
    const b2 = 'br-switch-send-2';
    const toasts: string[] = [];
    let rejectSend1: ((err: Error) => void) | null = null;
    let resolveSend2: ((v: { accepted: true; messageId: string }) => void) | null = null;
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      if (method === 'session.send') {
        const p = (params ?? {}) as { sessionId?: string };
        if (p.sessionId === b1) {
          return await new Promise<never>((_, rej) => {
            rejectSend1 = rej;
          });
        }
        return await new Promise<{ accepted: true; messageId: string }>((res) => {
          resolveSend2 = res;
        });
      }
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(0, b1)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
          onToast={(m) => toasts.push(m)}
        />,
      );
    });
    await flush(50);

    // 1. 旧分支发送并挂起
    const ta = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, '旧分支待发内容');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rejectSend1).not.toBeNull();
    expect(host.textContent).toContain('旧分支待发内容');

    // 2. 未决期切到 b2，再在 b2 发起第二笔发送（应显式复位过 sending 且清空旧分支乐观气泡与预览）
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(0, b2)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
          onToast={(m) => toasts.push(m)}
        />,
      );
    });
    await flush(50);

    expect(host.textContent).not.toContain('旧分支待发内容');
    expect(host.querySelector('[data-msg-id^="pending-"]')).toBeNull();
    const ta2 = host.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(ta2.value).toBe('');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta2, '新分支消息');
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn2 = host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendBtn2.disabled).toBe(false);
    await act(async () => {
      sendBtn2.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(resolveSend2).not.toBeNull();
    expect(host.textContent).toContain('新分支消息');
    expect(host.textContent).not.toContain('旧分支待发内容');
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.disabled).toBe(true);

    // 3. 旧分支迟到 reject + finally：不得把旧文案填回 b2 输入框，不得弹窗，不得注入旧气泡，更不得把 b2 的 sending 清成 false
    await act(async () => {
      rejectSend1?.(new Error('old branch timeout'));
    });
    await flush(30);
    expect(ta2.value).toBe('');
    expect(toasts).toEqual([]);
    expect(host.textContent).not.toContain('旧分支待发内容');
    expect(host.textContent).toContain('新分支消息');
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.disabled).toBe(true);

    // 4. 新分支最终成功回包
    await act(async () => {
      resolveSend2?.({ accepted: true, messageId: 'm-b2-ok' });
    });
    await flush(20);
  });

  it('loadOlder 在途时 requestClose 进入 220ms 离场窗口：延迟 resolve 或 reject 均不提交窗口也不复位加载态', async () => {
    // 场景 A：延迟 resolve 落在 220ms 离场窗口内
    const branchIdA = 'br-older-leave-resolve';
    let resolveOlderA: ((v: { total: number; start: number; items: RemoteMessage[] }) => void) | null = null;
    const tailItemsA: RemoteMessage[] = [
      { id: 'tail-q', turnId: 2, kind: 'user', text: '尾部提问', createdAt: 200 },
      { id: 'tail-a', turnId: 2, kind: 'text', text: '尾部回复', streaming: false, createdAt: 201 },
    ];
    const olderItemsA: RemoteMessage[] = [
      { id: 'older-q', turnId: 1, kind: 'user', text: '离场后绝不应出现的更早提问', createdAt: 100 },
      { id: 'older-a', turnId: 1, kind: 'text', text: '更早回复', streaming: false, createdAt: 101 },
    ];
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') {
        return { total: 4, items: tailItemsA };
      }
      if (method === 'session.getMessages') {
        return await new Promise<{ total: number; start: number; items: RemoteMessage[] }>((r) => {
          resolveOlderA = r;
        });
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const hostA = document.createElement('div');
    document.body.appendChild(hostA);
    const rootA = createRoot(hostA);
    roots.push(rootA);
    await act(async () => {
      rootA.render(
        <SideChatOverlay
          branch={makeBranch(0, branchIdA)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(50);

    const loaderBtnA = hostA.querySelector<HTMLButtonElement>('.history-loader-in button')!;
    expect(loaderBtnA).not.toBeNull();
    expect(loaderBtnA.disabled).toBe(false);
    await act(async () => {
      loaderBtnA.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(20);
    expect(resolveOlderA).not.toBeNull();
    expect(hostA.querySelector<HTMLButtonElement>('.history-loader-in button')?.disabled).toBe(true);
    const loadingTextBeforeLeaveA = hostA.querySelector('.history-loader-in button')?.textContent;

    // 点击返回进入 220ms 离场窗口（未卸载）
    const closeBtnA = hostA.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
    await act(async () => {
      closeBtnA.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 离场窗口内迟到 resolve：不得把更早消息写回窗口，也不得在 finally 中把 loadingOlder 写回 false
    await act(async () => {
      resolveOlderA?.({ total: 4, start: 0, items: [...olderItemsA, tailItemsA[0]!] });
    });
    await flush(40);
    expect(hostA.querySelector('[data-msg-id="older-q"]')).toBeNull();
    expect(hostA.textContent).not.toContain('离场后绝不应出现的更早提问');
    expect(hostA.querySelector<HTMLButtonElement>('.history-loader-in button')?.disabled).toBe(true);
    expect(hostA.querySelector('.history-loader-in button')?.textContent).toBe(loadingTextBeforeLeaveA);

    // 场景 B：延迟 reject 落在 220ms 离场窗口内，同样不得写回 loadingOlder 或报错状态
    const branchIdB = 'br-older-leave-reject';
    let rejectOlderB: ((err: Error) => void) | null = null;
    callMock.mockImplementation(async (method: string) => {
      if (method === 'session.getMessagesTail') {
        return { total: 4, items: tailItemsA };
      }
      if (method === 'session.getMessages') {
        return await new Promise<never>((_, rej) => {
          rejectOlderB = rej;
        });
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      return {};
    });

    const hostB = document.createElement('div');
    document.body.appendChild(hostB);
    const rootB = createRoot(hostB);
    roots.push(rootB);
    await act(async () => {
      rootB.render(
        <SideChatOverlay
          branch={makeBranch(0, branchIdB)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flush(50);

    const loaderBtnB = hostB.querySelector<HTMLButtonElement>('.history-loader-in button')!;
    await act(async () => {
      loaderBtnB.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush(20);
    expect(rejectOlderB).not.toBeNull();
    expect(hostB.querySelector<HTMLButtonElement>('.history-loader-in button')?.disabled).toBe(true);
    const loadingTextBeforeLeaveB = hostB.querySelector('.history-loader-in button')?.textContent;

    const closeBtnB = hostB.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
    await act(async () => {
      closeBtnB.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await act(async () => {
      rejectOlderB?.(new Error('network fail during leave'));
    });
    await flush(40);
    expect(hostB.querySelector<HTMLButtonElement>('.history-loader-in button')?.disabled).toBe(true);
    expect(hostB.querySelector('.history-loader-in button')?.textContent).toBe(loadingTextBeforeLeaveB);
  });

  it('切分支首帧不复用旧分支窗口发错 session.getUserImages，且 sidechat.close 在离场窗口内迟到不弹窗', async () => {
    const b1 = 'br-stale-window-1';
    const b2 = 'br-stale-window-2';
    const toasts: string[] = [];
    const getUserImageCalls: Array<{ sessionId?: string; messageIds?: string[] }> = [];
    let rejectDelete: ((err: Error) => void) | null = null;
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        const p = (params ?? {}) as { sessionId?: string };
        if (p.sessionId === b1) {
          return {
            total: 1,
            items: [{ id: 'b1-img-msg', turnId: 1, kind: 'user', text: '带图提问', imageCount: 1, createdAt: 100 } as RemoteMessage],
          };
        }
        return { total: 0, items: [] };
      }
      if (method === 'session.getUserImages') {
        const p = (params ?? {}) as { sessionId?: string; messageIds?: string[] };
        getUserImageCalls.push(p);
        return {};
      }
      if (method === 'session.getRuntime') return Promise.reject(new Error('no runtime'));
      if (method === 'session.getMeta') return { status: 'idle' };
      if (method === 'sidechat.close') {
        return await new Promise<never>((_, rej) => {
          rejectDelete = rej;
        });
      }
      return {};
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(0, b1)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
          onToast={(m) => toasts.push(m)}
        />,
      );
    });
    await flush(50);
    expect(getUserImageCalls.some((c) => c.sessionId === b1 && c.messageIds?.includes('b1-img-msg'))).toBe(true);

    // 切换到 b2：首帧不得拿 b1 的 b1-img-msg 去请求 b2 的 session.getUserImages
    await act(async () => {
      root.render(
        <SideChatOverlay
          branch={makeBranch(0, b2)}
          opening={false}
          onRetry={() => undefined}
          onClose={() => undefined}
          onToast={(m) => toasts.push(m)}
        />,
      );
    });
    await flush(50);
    expect(getUserImageCalls.some((c) => c.sessionId === b2 && c.messageIds?.includes('b1-img-msg'))).toBe(false);

    // 触发删除后立刻返回进入 220ms 离场窗口：迟到 sidechat.close reject 不得弹 toast 或复位 deleting
    const delBtn = host.querySelector<HTMLButtonElement>('button[aria-label="删除 Sidechat"]')!;
    expect(delBtn).not.toBeNull();
    await act(async () => {
      delBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const confirmBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '确定')!;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rejectDelete).not.toBeNull();
    const backBtn = host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!;
    await act(async () => {
      backBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      rejectDelete?.(new Error('delete timeout during leave'));
    });
    await flush(30);
    expect(toasts).toEqual([]);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="删除 Sidechat"]')?.disabled).toBe(true);
  });
});
