// @vitest-environment jsdom
/**
 * Select 契约测试 —— 主题化下拉选择器（替代原生 <select>）。
 *
 * 为什么值得一测：这个组件的存在意义就是「弹层必须是自绘 DOM」。原生 <select> 的
 * 弹层由 Chromium 自绘（不在渲染树里），方角 + 系统蓝高亮，CSS 完全够不到 ——
 * 一旦有人把实现改回原生标签，本文件必须立刻变红，否则回归会静默通过。
 *
 * 覆盖的判别性行为（每条都对应一个真实失效模式）：
 *  1. 弹层是自绘 DOM（portal 到 body），文档里不存在原生 select 元素；
 *  2. 选中项**不在**候选项里时按原值显示，绝不静默回落到第一项（原生 select 的
 *     该行为会画出「引擎默认」而磁盘存着具体模型，用户读成「点了没反应」）；
 *  3. 点击选项回调新值并关闭；点遮罩关闭且不改值；
 *  4. Esc 关闭但**不冒泡**（外层弹窗的 useEscClose 不能被连带关掉）；
 *  5. 禁用项不可点选、被键盘 ↑/↓ 跳过；键盘 ↑/↓/Enter 原生可达性不退化；
 *  6. 片段与 IIFE 返回的条件选项都被收集（设置页大量使用该写法）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Select } from './Select';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return host;
}

/** 当前 UI 快照：触发钮文本 + 弹层根（未开菜单时为 null）。DOM 形状只在这里定义一次。 */
function snapshot(host: HTMLElement): { label: string; menu: HTMLElement | null } {
  const label = host.querySelector('button[role="combobox"]')?.textContent ?? '';
  const menu = document.body.querySelector<HTMLElement>('[role="listbox"]');
  return { label, menu };
}

/** 触发钮：必须存在 —— 缺了就是组件结构变了，报明确错比 null 断言好排查。 */
function combobox(host: HTMLElement): HTMLButtonElement {
  const btn = host.querySelector<HTMLButtonElement>('button[role="combobox"]');
  if (!btn) throw new Error('未找到触发钮（button[role="combobox"]）');
  return btn;
}

/** 派发一个用户事件并让 React 提交（点击 / 按键共用，统一 bubbles + cancelable）。 */
async function fire(el: Element, type: 'click' | 'keydown', key?: string): Promise<void> {
  const event =
    type === 'click'
      ? new MouseEvent('click', { bubbles: true, cancelable: true })
      : new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => {
    el.dispatchEvent(event);
  });
}

/** 走完 useMenuAnimation 的离场动画（卸载定时器 160ms，留余量）。 */
async function settleMenu(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(400);
  });
}

const OPTIONS = (
  <>
    <option value="a">选项 A</option>
    <option value="b">选项 B</option>
  </>
);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await act(async () => {
    for (const r of roots.splice(0)) r.unmount();
  });
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('Select 主题化下拉', () => {
  it('弹层是自绘 DOM 且 portal 到 body：文档里不存在原生 select 元素', async () => {
    const host = await mount(
      <Select value="a" onChange={() => {}}>
        {OPTIONS}
      </Select>,
    );
    expect(host.querySelector('select')).toBeNull();
    expect(snapshot(host).menu).toBeNull();

    await fire(combobox(host), 'click');
    const { label, menu } = snapshot(host);
    expect(label).toContain('选项 A');
    expect(menu).not.toBeNull();
    // 自绘弹层：宿主容器内没有，且在 body 直属（portal）。
    expect(host.contains(menu)).toBe(false);
    expect(menu!.parentElement).toBe(document.body);
    expect(menu!.querySelectorAll('[role="option"]')).toHaveLength(2);
  });

  it('选中值不在候选里时原样显示，绝不静默回落到第一项', async () => {
    const host = await mount(
      <Select value="m3" onChange={() => {}}>
        <option value="inherit">引擎默认</option>
      </Select>,
    );
    const { label } = snapshot(host);
    expect(label).toContain('m3');
    expect(label).not.toContain('引擎默认');
  });

  it('点击选项回调新值并关闭弹层；点遮罩关闭且不改值', async () => {
    const onChange = vi.fn();
    const host = await mount(
      <Select value="a" onChange={onChange}>
        {OPTIONS}
      </Select>,
    );

    await fire(combobox(host), 'click');
    await fire(snapshot(host).menu!.querySelector('[data-value="b"]')!, 'click');
    expect(onChange).toHaveBeenCalledWith('b');
    await settleMenu();
    expect(snapshot(host).menu).toBeNull();

    // 点遮罩关闭：遮罩是弹层那一帧的 fixed inset-0 兄弟节点。
    await fire(combobox(host), 'click');
    expect(snapshot(host).menu).not.toBeNull();
    const overlay = [...document.body.querySelectorAll('div')].find((d) =>
      d.className.includes('fixed inset-0'),
    );
    expect(overlay).toBeTruthy();
    await fire(overlay!, 'click');
    await settleMenu();
    expect(snapshot(host).menu).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('Esc 关闭弹层且不冒泡到 window（外层弹窗不被连带关掉）', async () => {
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    try {
      const host = await mount(
        <Select value="a" onChange={() => {}}>
          {OPTIONS}
        </Select>,
      );
      await fire(combobox(host), 'click');
      expect(snapshot(host).menu).not.toBeNull();
      await fire(combobox(host), 'keydown', 'Escape');
      await settleMenu();
      expect(snapshot(host).menu).toBeNull();
      expect(outer).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', outer);
    }
  });

  it('禁用项不可点选，且被键盘导航跳过', async () => {
    const onChange = vi.fn();
    const host = await mount(
      <Select value="a" onChange={onChange}>
        <option value="a">A</option>
        <option value="x" disabled>
          X 不可用
        </option>
        <option value="b">B</option>
      </Select>,
    );

    await fire(combobox(host), 'click');
    await fire(snapshot(host).menu!.querySelector('[data-value="x"]')!, 'click');
    expect(onChange).not.toHaveBeenCalled();

    // ↓ 从 a 直接跳到 b（跳过禁用的 x），Enter 提交。
    await fire(combobox(host), 'keydown', 'ArrowDown');
    await fire(combobox(host), 'keydown', 'Enter');
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('键盘 ↑/↓ 移动高亮、Enter 提交；↓ 打开菜单并落在当前选中项', async () => {
    const onChange = vi.fn();
    const host = await mount(
      <Select value="b" onChange={onChange}>
        {OPTIONS}
      </Select>,
    );

    // 未打开时按 ↓：打开菜单并把高亮落在当前值（b）上。
    await fire(combobox(host), 'keydown', 'ArrowDown');
    const menu = snapshot(host).menu;
    expect(menu).not.toBeNull();
    expect(menu!.querySelector('[data-idx="1"]')!.className).toContain('bg-bg-hover');

    // ↑ 回到 a 并提交。
    await fire(combobox(host), 'keydown', 'ArrowUp');
    await fire(combobox(host), 'keydown', 'Enter');
    expect(onChange).toHaveBeenCalledWith('a');
  });

  it('无关容器滚动不关闭（正文流式输出自动滚动不得打断下拉）', async () => {
    const host = await mount(
      <Select value="a" onChange={() => {}}>
        {OPTIONS}
      </Select>,
    );
    await fire(combobox(host), 'click');
    expect(combobox(host).getAttribute('aria-expanded')).toBe('true');

    const chatScroller = document.createElement('div');
    document.body.appendChild(chatScroller);
    await act(async () => {
      chatScroller.dispatchEvent(new Event('scroll'));
    });

    expect(combobox(host).getAttribute('aria-expanded')).toBe('true');
    expect(snapshot(host).menu).not.toBeNull();
  });

  it('触发钮所在祖先容器滚动时仍关闭（锚点会随滚动移出原位）', async () => {
    const host = await mount(
      <Select value="a" onChange={() => {}}>
        {OPTIONS}
      </Select>,
    );
    await fire(combobox(host), 'click');
    expect(combobox(host).getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      host.dispatchEvent(new Event('scroll'));
    });
    await settleMenu();
    expect(snapshot(host).menu).toBeNull();
  });

  it('片段与 IIFE 返回的条件选项都会被收集（设置页大量使用）', async () => {
    const host = await mount(
      <Select value="inherit" onChange={() => {}}>
        <option value="inherit">引擎默认</option>
        {(() => (
          <>
            <option value="k3">k3</option>
            <option value="m3">m3</option>
          </>
        ))()}
      </Select>,
    );
    await fire(combobox(host), 'click');
    const values = [...snapshot(host).menu!.querySelectorAll('[role="option"]')].map((o) =>
      o.getAttribute('data-value'),
    );
    expect(values).toEqual(['inherit', 'k3', 'm3']);
  });
});
