/**
 * @vitest-environment jsdom
 *
 * 手机端「＋ / 会话选项」弹层锚点漂移回归（用户实测：菜单弹出后会左右挪动一下才停住）。
 *
 * 根因：SessionPage.morePopupStyle() 在**每次渲染**都重新读触发钮的
 * getBoundingClientRect() 定位弹层；＋ 钮带 active:scale-90（150ms 过渡），弹层开启
 * 期间会话页会持续重渲染（流式消息 / 输入草稿等）——打开那一帧采样到「按压中间态」
 * 矩形（32px 触发钮缩到 ~28.8px，左缘右移 ~1.6px），之后的重渲染采样到回弹后的
 * 「静止态」矩形 → left 先偏 ~1.6px 再回落，肉眼看就是菜单「稍微左右移动一下」。
 *
 * 本文件锁死的契约（对两种实现都成立）：
 *   1. 弹层定位声明在打开期间零漂移 —— 不随之后任何一次重渲染（此时触发钮矩形
 *      已回弹到静止态）而改变；
 *   2. 实测定位实现（fixed + inline left/bottom）必须冻结在**打开瞬间**采样出的
 *      锚点，而不是后续重采样值；
 *   3. CSS 锚定实现（relative 锚点容器 + absolute 卡片）必须挂在触发钮的锚点容器
 *      内部，位置由容器布局决定，不依赖任何运行时实测矩形。
 *
 * 触发钮矩形由 getBoundingClientRect 打桩为「首次按压中间态 → 回弹后静止态」两段，
 * 重渲染分别由输入草稿 state 与流式消息 store 推送触发（不依赖真实计时器/网络）。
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
import { translate, useI18nStore } from '../i18n';
import { normalizePermissionMode } from '@shared/permissionModes';

const callMock = vi.spyOn(client, 'call');
const SID = 's-more-anchor';
const now = 1_700_000_000_000;

/** 触发钮静止态：真实 32px，left=40。 */
const SETTLED_RECT = { left: 40, top: 600, width: 32, height: 32 };
/** 按压中间态：scale(0.9) 约 28.8px，左缘随之右移 ~1.6px（用户看到的那次抖动位移）。 */
const PRESSED_RECT = { left: 41.6, top: 600, width: 28.8, height: 28.8 };
/** 打开瞬间锚点（由按压中间态矩形推导）：jsdom 视口 1024x768。 */
const OPEN_LEFT = '41.6px';
const OPEN_BOTTOM = '172px';

function waitDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function seedSession(
  id: string,
  over: { engine?: string; modelId?: string; runtime?: Record<string, unknown> } = {},
): void {
  const engine = over.engine ?? 'codex';
  const modelId = over.modelId ?? 'gpt-5';
  useRemoteStore.setState({
    connState: 'ready',
    sessionsLoaded: true,
    sessions: [
      { id, title: '测试会话', engine, status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
    settings: {} as never,
    streamBySession: {},
  });
  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({ id, title: '测试会话', engine, status: 'idle', cwd: 'D:/proj', modelId, createdAt: now, updatedAt: now });
    }
    if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
      return Promise.resolve({ messages: [], total: 0, items: [] });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve(
        over.runtime ?? {
          models: { current: modelId, available: [modelId] },
          modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
          thinking: { current: 'medium', available: ['low', 'medium', 'high'] },
        },
      );
    }
    return Promise.resolve({});
  });
}

function typeIntoTextarea(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 弹层卡片 = 「会话选项」标题所在容器（新旧实现里标题都直挂卡片根节点）。 */
function findMoreMenuCard(host: HTMLElement): HTMLElement | null {
  const title = Array.from(host.querySelectorAll<HTMLElement>('div')).find((el) => el.textContent === '会话选项');
  const card = title?.parentElement ?? null;
  if (!card || !(card.textContent ?? '').includes('相册图片')) return null;
  return card;
}

/** 弹层定位声明快照：覆盖 fixed+left/bottom 实测定位与 CSS 锚定两种实现。 */
interface PositionSignature {
  position: string;
  left: string;
  right: string;
  top: string;
  bottom: string;
  width: string;
  transformOrigin: string;
  anchoredToTrigger: boolean;
}

function readPositionSignature(card: HTMLElement, trigger: HTMLElement): PositionSignature {
  return {
    position: card.style.position,
    left: card.style.left,
    right: card.style.right,
    top: card.style.top,
    bottom: card.style.bottom,
    width: card.style.width,
    transformOrigin: card.style.transformOrigin,
    // CSS 锚定实现：卡片必须挂在触发钮所在的锚点容器内部（位置随容器布局，不实测按钮矩形）
    anchoredToTrigger: card.parentElement?.contains(trigger) ?? false,
  };
}

/**
 * 断言弹层定位在打开期间冻结：
 * 打开瞬间的签名必须与「按压回弹 + 一次重渲染」之后完全一致（核心防抖契约）。
 */
function expectPositionFrozen(card: HTMLElement, cardAfter: HTMLElement | null, trigger: HTMLElement, opened: PositionSignature): void {
  expect(cardAfter).toBe(card); // 弹层未重挂载
  const after = readPositionSignature(cardAfter!, trigger);
  expect(after.bottom).toBe(opened.bottom);
  expect(after.left).toBe(opened.left);
  expect(after).toEqual(opened);

  const measuredPositioning = opened.position === 'fixed' && (opened.left !== '' || opened.bottom !== '');
  if (measuredPositioning) {
    // 实测定位实现：必须冻结在打开瞬间采样到的锚点（禁止用回弹后的静止态重采样值）
    expect(opened.left).toBe(OPEN_LEFT);
    expect(opened.bottom).toBe(OPEN_BOTTOM);
  } else {
    // CSS 锚定实现：位置由触发钮锚点容器布局决定，不进任何运行时实测矩形
    expect(opened.anchoredToTrigger).toBe(true);
  }

  // 可选契约：若实现为锚定角声明了 transformOrigin，必须是左下锚定（杜绝进场动画横向位移）
  const origin = opened.transformOrigin;
  if (origin) expect(origin.startsWith('bottom')).toBe(true);
}

describe('SessionPage ＋ 菜单锚点冻结（弹出后横向抖动回归）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useI18nStore.getState().setLocale('zh');
    seedSession(SID);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  /**
   * 打桩 getBoundingClientRect：＋ 钮在打开瞬间返回「按压中间态」矩形，过渡回弹结束
   * （settle() 调用后）返回「静止态」矩形；其余元素沿用 jsdom 默认实现，避免干扰页面。
   */
  function armPressedThenSettledRect(moreBtn: HTMLButtonElement): () => void {
    const origRect = Element.prototype.getBoundingClientRect;
    let pressed = true;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element): DOMRect {
      if (this === moreBtn) {
        const r = pressed ? PRESSED_RECT : SETTLED_RECT;
        return new DOMRect(r.left, r.top, r.width, r.height);
      }
      return origRect.call(this);
    });
    return () => {
      pressed = false;
    };
  }

  async function mountSession(): Promise<HTMLButtonElement> {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await waitDelay(50);
    });
    const moreBtn = container.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    expect(moreBtn).not.toBeNull();
    return moreBtn;
  }

  it('权限名称与桌面一致，选择仍发送原始权限值', async () => {
    const manual = '手动审批';
    const auto = '全自动';
    expect(translate('permAsk', undefined, 'en')).toBe('Manual approval');
    expect(translate('permAuto', undefined, 'en')).toBe('Auto');
    const moreBtn = await mountSession();
    await act(async () => { moreBtn.click(); });
    const trigger = Array.from(container.querySelectorAll('button')).find((el) => el.textContent === manual);
    expect(trigger).toBeDefined();
    await act(async () => { trigger!.click(); });
    const buttons = Array.from(document.body.querySelectorAll('button'));
    expect(buttons.some((el) => el.textContent === manual)).toBe(true);
    expect(buttons.some((el) => el.textContent === 'YOLO')).toBe(true);
    const autoOption = buttons.find((el) => el.textContent === auto);
    expect(autoOption).toBeDefined();
    await act(async () => { autoOption!.click(); });
    expect(callMock).toHaveBeenCalledWith('session.setMode', { sessionId: SID, mode: 'auto' }, 60_000);
  });

  it('打开期间输入草稿重渲染：定位声明冻结在打开瞬间，不横向漂移', async () => {
    const moreBtn = await mountSession();
    const settleRect = armPressedThenSettledRect(moreBtn);

    // 打开弹层：这一帧 ＋ 钮仍处 active:scale-90 过渡中间态
    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(20);
    });

    const card = findMoreMenuCard(container);
    expect(card).not.toBeNull();
    const opened = readPositionSignature(card!, moreBtn);

    // 按压回弹结束（过渡完成）+ 输入草稿 state 变更引发一次重渲染
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    await act(async () => {
      settleRect();
      typeIntoTextarea(textarea, '草稿重渲染');
    });

    expectPositionFrozen(card!, findMoreMenuCard(container), moreBtn, opened);
  });

  it('打开期间流式消息重渲染：定位声明冻结在打开瞬间，不横向漂移', async () => {
    const moreBtn = await mountSession();
    const settleRect = armPressedThenSettledRect(moreBtn);

    await act(async () => {
      moreBtn.click();
    });
    await act(async () => {
      await waitDelay(20);
    });

    const card = findMoreMenuCard(container);
    expect(card).not.toBeNull();
    const opened = readPositionSignature(card!, moreBtn);

    // 按压回弹结束 + 流式增量推送（弹层开着时最常见的重渲染来源）
    await act(async () => {
      settleRect();
      useRemoteStore.setState({ streamBySession: { [SID]: { turnId: 1, text: '流式增量' } } });
    });

    expectPositionFrozen(card!, findMoreMenuCard(container), moreBtn, opened);
  });

  it('Pi：无原生能力的入口整体隐藏，权限只提供 default', async () => {
    // 旧盘/全局默认 auto 经真实归一（@shared/permissionModes，主进程投影同源）
    // → 手机端拿到的 current/available 只能是 default。
    const fallbackMode = normalizePermissionMode('pi', 'auto');
    seedSession(SID, {
      engine: 'pi',
      modelId: 'anthropic/claude-sonnet',
      runtime: {
        models: {
          current: 'anthropic/claude-sonnet',
          available: ['anthropic/claude-sonnet'],
          labels: { 'anthropic/claude-sonnet': 'Claude Sonnet' },
        },
        modes: { current: fallbackMode, available: [fallbackMode], planMode: false },
        thinking: { current: 'high', available: ['off', 'low', 'medium', 'high', 'max'] },
        capabilities: {
          goal: false,
          steer: true,
          fork: true,
          compact: true,
          swarm: false,
          goalLiveEdit: false,
          tower: false,
          steerCancel: false,
        },
      },
    });
    const moreBtn = await mountSession();
    await act(async () => {
      moreBtn.click();
    });

    const menuCard = findMoreMenuCard(container);
    expect(menuCard).not.toBeNull();
    const menuText = menuCard!.textContent ?? '';
    expect(menuText).not.toContain('计划模式');
    expect(menuText).not.toContain('目标模式');
    expect(menuText).not.toContain('塔');

    // 权限入口仍在，但可选值只有主进程投影的 default（Pi 无权限面）
    const permTrigger = Array.from(container.querySelectorAll('button')).find(
      (b) => (b.textContent ?? '').trim() === '手动审批',
    );
    expect(permTrigger).toBeTruthy();
    await act(async () => {
      permTrigger!.click();
    });
    const options = Array.from(document.body.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim());
    expect(options).toContain('手动审批');
    expect(options).not.toContain('全自动');
    expect(options).not.toContain('YOLO');

    // 算力抽屉：模型名走主进程 labels 投影；无子代理能力 → 子代理入口整块隐藏
    const modelTrigger = container.querySelector('button[aria-label^="模型:"]') as HTMLButtonElement | null;
    expect(modelTrigger).toBeTruthy();
    await act(async () => {
      modelTrigger!.click();
    });
    const drawerText = document.body.textContent ?? '';
    expect(drawerText).toContain('Claude Sonnet');
    expect(drawerText).not.toContain('子代理模型');
  });
});
