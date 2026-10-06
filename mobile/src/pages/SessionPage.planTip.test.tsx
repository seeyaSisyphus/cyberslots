/**
 * @vitest-environment jsdom
 *
 * 手机端 Plan/Goal 提示浮层（测量式锚定，契约 101 / 175）回归 —— 真机事故：
 * 「键盘弹出后点击 plan 按钮，键盘就收起来了，关闭 plan 的弹框留在屏幕中央」。
 *
 * 两个独立缺陷，各锁一条契约：
 *
 *  A. **点按夺焦**：触发钮是 `<button>`，真机按下先把输入框失焦 → 软键盘当场收起
 *     （正在写的计划被拦腰打断）。修复 = `onPointerDown` preventDefault。
 *     jsdom 不复现原生焦点行为，只能静态锁「defaultPrevented」。
 *
 *  B. **浮层不跟手**：定位在**渲染期**实测一次触发钮几何。软键盘收起时键盘避让垫高由
 *     `KeyboardInsetSpacer` 自己的 state 驱动 —— 会话页**一次都不重渲染** —— 于是
 *     `bottom` 冻在「键盘弹起时」算出的值，而输入区已随垫高下沉：浮层留在屏幕中央。
 *     修复 = 打开期间逐帧重测（写 DOM，不触发重渲染）。本用例在**零 React 重渲染**
 *     的前提下移动锚点，锁死浮层必须跟着走。
 */
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const SID = 's-plan-tip-anchor';
const now = 1_700_000_000_000;
/** 布局视口高度（iOS 键盘悬浮遮挡时 body 与 innerHeight 都不缩，只有垫高在动）。 */
const VIEWPORT_H = 844;
/** 键盘弹起态：垫高把输入区抬到键盘上方，Plan 钮落在 y=500。 */
const ANCHOR_TOP_KEYBOARD_UP = 500;
/** 键盘收起态：垫高归零，输入区下沉，同一个 Plan 钮落到 y=800。 */
const ANCHOR_TOP_KEYBOARD_DOWN = 800;

function waitDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function seedSession(id: string): void {
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [
      { id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
    settings: {} as never,
    streamBySession: {},
    messagesInvalidated: {},
    approvals: [],
    queues: {},
    digests: {},
    runtimeBySession: {
      [id]: {
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: true },
      } as never,
    },
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return Promise.resolve({ messages: [], total: 0, items: [] });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default'], planMode: true },
      });
    }
    return Promise.resolve({});
  });
}

/** Plan Tip 浮层卡片 = 「当前处于计划模式」标题向上最近的 `position: fixed` 定位容器。
 *  按定位声明找（而不是数层级）：卡片层级若调整，用例不会静默测到错误的节点。 */
function findPlanTipCard(host: HTMLElement): HTMLElement | null {
  const title = Array.from(host.querySelectorAll<HTMLElement>('div')).find(
    (el) => el.textContent === '当前处于计划模式',
  );
  let node: HTMLElement | null = title ?? null;
  while (node && node.style.position !== 'fixed') node = node.parentElement;
  return node;
}

describe('SessionPage Plan Tip 浮层（点按防失焦 + 逐帧跟手）', () => {
  let container: HTMLDivElement;
  let root: Root;
  let anchorTop = ANCHOR_TOP_KEYBOARD_UP;
  /** 手动驱动的帧队列：rAF 被替换后由 flushFrame() 逐帧放行，与真实计时器解耦。 */
  let frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useI18nStore.getState().setLocale('zh');
    anchorTop = ANCHOR_TOP_KEYBOARD_UP;
    frames = [];
    seedSession(SID);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (): void => undefined);
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: VIEWPORT_H });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** 放行一帧：回调内部会重新登记下一帧，故每调一次只推进一拍。 */
  function flushFrame(): void {
    const pending = frames;
    frames = [];
    for (const cb of pending) cb(0);
  }

  async function mountSession(): Promise<HTMLElement> {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await waitDelay(50);
    });
    const btn = container.querySelector('button[aria-label="计划模式"]') as HTMLElement | null;
    expect(btn).not.toBeNull();
    // 锚点几何打桩：只接管 Plan 钮，其余元素沿用 jsdom 默认实现。
    // 布局盒尺寸必须与矩形一致，否则 anchorPoint 的「折掉按压回弹」折算会引入偏差。
    const origRect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element): DOMRect {
      if (this === btn) return new DOMRect(40, anchorTop, 32, 32);
      return origRect.call(this);
    });
    Object.defineProperty(btn, 'offsetWidth', { configurable: true, value: 32 });
    Object.defineProperty(btn, 'offsetHeight', { configurable: true, value: 32 });
    return btn!;
  }

  it('按下 Plan 触发钮 preventDefault：不夺输入框焦点（真机软键盘不收起）', async () => {
    const btn = await mountSession();
    const down = new PointerEvent('pointerdown', { bubbles: true, cancelable: true });
    btn.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it('浮层打开期间键盘收起（零 React 重渲染）：逐帧重测并跟到锚点上方，不停在屏幕中央', async () => {
    const btn = await mountSession();
    await act(async () => {
      btn.click();
    });
    const card = findPlanTipCard(container);
    expect(card).not.toBeNull();

    // 键盘弹起态：浮层贴 Plan 钮上方（bottom = 视口高 − 锚点 top + 6）。
    expect(card!.style.bottom).toBe(`${VIEWPORT_H - ANCHOR_TOP_KEYBOARD_UP + 6}px`);

    // 键盘收起：垫高归零、输入区下沉 —— 这一步**不经过 React**（KeyboardInsetSpacer 只
    // 重渲染它自己），会话页不会有任何 state 变化，浮层只能靠帧循环自己发现几何变了。
    anchorTop = ANCHOR_TOP_KEYBOARD_DOWN;
    await act(async () => {
      flushFrame();
    });

    expect(findPlanTipCard(container)).toBe(card); // 未重挂载：位移来自命令式写入
    expect(card!.style.bottom).toBe(`${VIEWPORT_H - ANCHOR_TOP_KEYBOARD_DOWN + 6}px`);
    // 断言方向性：浮层必须随输入区**一起下沉**（bottom 变小 = 更贴屏幕底部），
    // 而不是停在键盘弹起时的位置（那正是真机看到的「留在屏幕中央」）。
    expect(Number.parseFloat(card!.style.bottom)).toBeLessThan(VIEWPORT_H - ANCHOR_TOP_KEYBOARD_UP + 6);
  });

  it('浮层几何缺失（锚点未布局 → NaN 矩形）时保持原位，且绝不写出无效声明（契约 101 防跑顶）', async () => {
    const btn = await mountSession();
    await act(async () => {
      btn.click();
    });
    const card = findPlanTipCard(container);
    const settledBottom = card!.style.bottom;
    const settledLeft = card!.style.left;
    expect(settledBottom).not.toBe('');

    // 锚点不可测量（切会话瞬间按钮尚未布局 / display:none）：getBoundingClientRect 给 NaN 矩形。
    // 断言口径必须是「写出的值」而不是「写后的样式」—— CSSOM 会**静默丢弃**无效声明：
    // 实测 `setProperty('bottom','NaNpx')` 后读到的是上一次的 '350px'（浮层原地不动，
    // 正是真机看到的「留在屏幕中央」），而 `left` 会被清空回落到 CSS 默认值（跑顶）。
    // 两者都不抛错，只有盯住 setProperty 的入参才抓得住。
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element): DOMRect {
      if (this === btn) return new DOMRect(Number.NaN, Number.NaN, 32, 32);
      return new DOMRect(0, 0, 0, 0);
    });
    const writes: Array<[string, string]> = [];
    const setProperty = CSSStyleDeclaration.prototype.setProperty;
    vi.spyOn(CSSStyleDeclaration.prototype, 'setProperty').mockImplementation(function (
      this: CSSStyleDeclaration,
      property: string,
      value: string | null,
      priority?: string,
    ): void {
      writes.push([property, String(value)]);
      setProperty.call(this, property, value, priority);
    });

    await act(async () => {
      flushFrame();
    });

    expect(writes.filter(([, value]) => /NaN|undefined|null/iu.test(value))).toEqual([]);
    // 位置保持：既不丢 bottom（原地不动）也不丢 left（掉回左上角）。
    expect(card!.style.bottom).toBe(settledBottom);
    expect(card!.style.left).toBe(settledLeft);
  });
});
