// @vitest-environment jsdom
/**
 * 设置页 soft keep-alive 回归（2026-09-25）。
 *
 * 锁四件事：
 *   1) 关闭再打开设置页，**保留**上次停留的分类（不再强制回「通用」）；
 *   2) 重开时把该分类的滚动位置回贴回去（按分类分桶）；
 *   3) 搜索词同样保留，且重开那一拍**不得**让搜索 effect 抢滚动（否则与回贴打架）；
 *   4) 对话内「去引擎设置修改」深链仍然直达引擎页、清搜索、从头看（不被 keep-alive 破坏）。
 *
 * jsdom 的 scrollHeight/clientHeight 恒 0，但 scrollTop 是真实可读写属性
 * （test/setup-dom.ts 只补 ResizeObserver/scrollIntoView 这类 no-op），
 * 故「写入 → 重挂 → 读回」能构成真实的往返断言。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import SettingsView from './SettingsView';

let container: HTMLDivElement;
let root: Root;

/** 最小可用 settings（渲染整页所需的字段，其余按 never 放宽）。 */
function baseSettings(): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineAvailability: null,
    pricing: { currency: 'usd', usdCnyRate: 7.2, sources: [] },
    engineDefaults: {},
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMin: 1 },
    collapseLines: 20,
    rightPanelWidth: 420,
    treeWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
  } as never;
}

/** 打开/关闭设置（走 store，与真实入口同路径）。 */
function setOpen(open: boolean): void {
  act(() => {
    useChatStore.setState({ shellView: open ? { kind: 'settings' } : null });
  });
}

/** 设置页内容区滚动容器：FadeScroll 内部那个 overflow-auto 的 div。 */
function scroller(): HTMLDivElement {
  const el = container.querySelector('.overflow-auto');
  if (!el) throw new Error('未找到设置页滚动容器');
  return el as HTMLDivElement;
}

/** 导航按钮：按可见文案取（分类名走 i18n）。 */
function navButton(label: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('aside button')).find((b) =>
    (b.textContent ?? '').includes(label),
  );
  if (!btn) throw new Error(`未找到导航按钮：${label}`);
  return btn as HTMLButtonElement;
}

/** 模拟用户滚动（jsdom 不派发原生 scroll，需手动置位 + 派事件）。 */
function userScroll(top: number): void {
  act(() => {
    const el = scroller();
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
  });
}

/** 往受控 input 里输入文本：React 用自己的 value setter 跟踪值，直接赋 .value
 *  再派 input 事件不会触发 onChange（会被判定为「值没变」），须走原生 setter。 */
function typeInto(input: HTMLInputElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  // 通用页挂载时会自行拉取一批本机状态（appLoginItemGet / 存储用量 / 数据目录…），
  // 逐个列举既脆又长 —— 用宽松代理：未知 IPC 一律返回 resolved promise，
  // 让「渲染整页」这条路不被无关的桥调用打断（本用例只关心滚动/分类）。
  window.cyberslots = new Proxy(
    {
      appLoginItemGet: () => Promise.resolve({ enabled: false }),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        // 只兜底函数式调用；Symbol/原型访问交回默认行为。
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return undefined;
      },
    },
  );

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: baseSettings(),
    shellView: null,
    engineAvailability: null,
    compatAudit: null,
    // 打开设置会探测引擎可用性 → 该 action 直连 window.cyberslots（jsdom 无此桥），打桩。
    refreshEngineConfigs: (() => Promise.resolve()) as never,
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('设置页 soft keep-alive：关闭再打开保留位置', () => {
  it('重开保留上次停留的分类（不再强制回「通用」）', () => {
    act(() => root.render(<SettingsView />));
    setOpen(true);

    // 切到「快捷键」页（内容稳定、无异步快照，适合做位置断言）。
    act(() => navButton('快捷键').click());
    expect(container.textContent).toContain('快捷键');

    // 关闭 → 重开。
    setOpen(false);
    setOpen(true);

    // 仍在「快捷键」，而不是被拽回「通用」。
    expect(container.querySelector('h1')?.textContent).toBe('快捷键');
  });

  it('重开回贴该分类的滚动位置（按分类分桶，互不串位）', () => {
    act(() => root.render(<SettingsView />));
    setOpen(true);

    act(() => navButton('快捷键').click());
    userScroll(240);
    // 另一个分类也各记一份，验证分桶。
    act(() => navButton('关于').click());
    userScroll(80);

    setOpen(false);
    setOpen(true);
    // 重开后停在「关于」页 → 回贴 80，不是「快捷键」的 240。
    expect(container.querySelector('h1')?.textContent).toBe('关于');
    expect(scroller().scrollTop).toBe(80);

    // 切回「快捷键」→ 回贴它自己的 240。
    act(() => navButton('快捷键').click());
    expect(scroller().scrollTop).toBe(240);
  });

  it('用户主动滚动会覆盖记忆位置（下次重开落在新位置）', () => {
    act(() => root.render(<SettingsView />));
    setOpen(true);

    act(() => navButton('关于').click());
    userScroll(120);
    userScroll(300);

    setOpen(false);
    setOpen(true);
    expect(scroller().scrollTop).toBe(300);
  });

  it('搜索词保留，且重开那一拍不被搜索 effect 抢滚动', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    await act(async () => {
      root.render(<SettingsView />);
    });
    setOpen(true);

    // 搜索词必须能在**内容区**真命中，否则 hits 为空、搜索 effect 提前返回，
    // 这条否定断言就恒真（假绿）。先读出通用页上真实存在的设置项文案再拿它搜。
    const paneText = container.querySelector('.mx-auto')?.textContent ?? '';
    const term = paneText.includes('开机自启') ? '开机自启' : '语言';
    const search = container.querySelector('input') as HTMLInputElement;
    typeInto(search, term);

    // 前提校验：确实命中了内容区（否则下面断言无意义）。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(container.querySelectorAll('.settings-search-hit').length).toBeGreaterThan(0);

    setOpen(false);
    scrollIntoView.mockClear();
    setOpen(true);

    // 搜索 effect 的滚动包在 requestAnimationFrame 里（jsdom 下是 ~16ms 宏任务），
    // 必须真等它跑完再断言 —— 否则 rAF 回调根本没执行，否定断言恒真。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    // 搜索词仍在（输入框回显），且重开仍命中同一批元素（高亮已恢复）。
    const reopened = container.querySelector('input') as HTMLInputElement;
    expect(reopened.value).toBe(term);
    expect(container.querySelectorAll('.settings-search-hit').length).toBeGreaterThan(0);
    // 重开那一拍不得因「DOM 节点身份全变」而误判新命中并 scrollIntoView。
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('深链「去引擎设置修改」仍直达引擎页并清搜索（不被 keep-alive 破坏）', () => {
    act(() => root.render(<SettingsView />));
    setOpen(true);
    act(() => navButton('快捷键').click());
    setOpen(false);

    // 模拟 Composer 的深链入口。
    act(() => {
      useChatStore.getState().openSettings({ engine: 'codex' });
    });

    expect(container.querySelector('h1')?.textContent).toBe('Codex');
    // 一次性语义：消费后即清，重开不再被拽走。
    const sv = useChatStore.getState().shellView;
    expect(sv?.kind === 'settings' ? sv.focusEngine : null).toBeNull();
  });

  it('深链 category 直达目标分组页（新手引导跳转引擎/工具子页用）并在消费后清空', () => {
    act(() => root.render(<SettingsView />));
    setOpen(true);
    act(() => navButton('快捷键').click());
    setOpen(false);

    act(() => {
      useChatStore.getState().openSettings({ category: 'tools' });
    });

    expect(container.querySelector('h1')?.textContent).toBe('工具');
    const sv = useChatStore.getState().shellView;
    expect(sv?.kind === 'settings' ? sv.focusCategory : null).toBeNull();
  });

  it('左侧分类导航宽度与侧栏宽度（sidebarWidth）同源对齐', () => {
    useSidebarLayoutStore.setState({ sidebarWidth: 256 });
    act(() => root.render(<SettingsView />));
    setOpen(true);

    const aside = container.querySelector('aside');
    expect(aside).toBeTruthy();
    expect(aside!.style.width).toBe('256px');

    act(() => {
      useSidebarLayoutStore.setState({ sidebarWidth: 320 });
    });
    expect(aside!.style.width).toBe('320px');
  });
});
