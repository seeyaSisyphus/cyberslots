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

type Item = { value: string; label: string; group?: string; groupLabel?: string; disabled?: boolean };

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

/** items 模式且搜索框接管焦点时，触发钮降为 `role="button"`（全树恒一个 combobox）。 */
function itemsTrigger(host: HTMLElement): HTMLButtonElement {
  const btn = host.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
  if (!btn) throw new Error('未找到 items 模式触发钮');
  return btn;
}

/** 搜索框（items 模式且 searchable 时唯一 `input[role="combobox"]`）。 */
function searchInput(): HTMLInputElement {
  const input = document.body.querySelector<HTMLInputElement>('input[role="combobox"]');
  if (!input) throw new Error('未找到搜索框（input[role="combobox"]）');
  return input;
}

/** 受控 input 的输入事件（React onChange 监听 input）。 */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const ITEMS = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({
    value: `m${i}`,
    label: `Model ${i}`,
    group: i < 3 ? 'alpha' : i < 6 ? 'beta' : 'gamma',
    groupLabel: i < 3 ? 'Alpha' : i < 6 ? 'Beta' : 'Gamma',
  }));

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

describe('Select items 模式（共享 ModelList 模型目录）', () => {
  it('分组渲染：组头按首次出现序 + 组内计数；当前值恰 1 个淡金勾选', async () => {
    const host = await mount(
      <Select value="m4" items={ITEMS(6)} onChange={() => {}} searchPlaceholder="搜索模型" emptyText="无匹配" />,
    );
    await fire(itemsTrigger(host), 'click');
    const menu = snapshot(host).menu!;
    const groups = [...menu.querySelectorAll('[data-model-group]')].map((g) => g.getAttribute('data-model-group'));
    expect(groups).toEqual(['alpha', 'beta']);
    expect([...menu.querySelectorAll('[data-group-count]')].map((e) => e.getAttribute('data-group-count'))).toEqual(['3', '3']);
    expect(menu.textContent).toContain('Alpha');
    expect(menu.textContent).toContain('Beta');
    const selected = [...menu.querySelectorAll('[role="option"][aria-selected="true"]')];
    expect(selected).toHaveLength(1);
    expect(selected[0]!.getAttribute('data-value')).toBe('m4');
    expect(selected[0]!.className).toContain('bg-accent-soft');
    expect(menu.querySelectorAll('svg.lucide-check')).toHaveLength(1);
  });

  it('搜索阈值：8 条不出搜索框，9 条出搜索框；搜索行在滚动容器之外且不随过滤消失', async () => {
    const eight = await mount(
      <Select value="m0" items={ITEMS(8)} onChange={() => {}} searchPlaceholder="搜索模型" emptyText="无匹配" />,
    );
    await fire(itemsTrigger(eight), 'click');
    expect(document.body.querySelector('input[role="combobox"]')).toBeNull();
    await fire(itemsTrigger(eight), 'click');
    await settleMenu();

    const host = await mount(
      <Select value="m0" items={ITEMS(9)} onChange={() => {}} searchPlaceholder="搜索模型" emptyText="无匹配" />,
    );
    await fire(itemsTrigger(host), 'click');
    const input = searchInput();
    const list = document.body.querySelector<HTMLElement>('[data-model-list]')!;
    const scroller = list.parentElement!;
    // 搜索行必须与滚动区分居两个容器：滚动列表时搜索框不会滚出视口。
    expect(scroller.contains(input)).toBe(false);
    expect(scroller.className).toContain('overflow-y-auto');

    await typeInto(input, 'beta');
    const values = [...document.body.querySelectorAll('[data-model-option]')].map((o) =>
      o.getAttribute('data-value'),
    );
    expect(values).toEqual(['m3', 'm4', 'm5']);
    // 查询把结果压到 3 条，搜索框仍必须在（不能自毁式消失）。
    expect(document.body.querySelector('input[role="combobox"]')).not.toBeNull();

    await typeInto(input, 'zzz');
    expect(document.body.querySelector('[data-model-list]')!.textContent).toContain('无匹配');
  });

  it('键盘 ↓↓Enter 提交值 == aria-activedescendant 指向的高亮行（分组扁平序）', async () => {
    const onChange = vi.fn();
    const host = await mount(
      <Select value="m1" items={ITEMS(9)} onChange={onChange} searchPlaceholder="搜索模型" />,
    );
    await fire(itemsTrigger(host), 'click');
    const input = searchInput();
    expect(document.activeElement).toBe(input);

    await fire(input, 'keydown', 'ArrowDown'); // m1 → m2
    await fire(input, 'keydown', 'ArrowDown'); // m2 → m3（跨到 beta 组首项）
    const activeId = input.getAttribute('aria-activedescendant');
    expect(activeId).toBeTruthy();
    const activeRow = document.body.querySelector<HTMLElement>(`#${activeId}`);
    expect(activeRow?.getAttribute('data-value')).toBe('m3');
    expect(activeRow?.className).toContain('bg-bg-hover');

    await fire(input, 'keydown', 'Enter');
    expect(onChange).toHaveBeenCalledWith('m3');
  });

  it('搜索框内 Esc 只关下拉、不冒泡到 window，并把焦点还给触发钮', async () => {
    const outer = vi.fn();
    window.addEventListener('keydown', outer);
    try {
      const host = await mount(
        <Select value="m0" items={ITEMS(9)} onChange={() => {}} searchPlaceholder="搜索模型" />,
      );
      await fire(itemsTrigger(host), 'click');
      const input = searchInput();
      await fire(input, 'keydown', 'Escape');
      await settleMenu();
      expect(snapshot(host).menu).toBeNull();
      expect(outer).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(itemsTrigger(host));
    } finally {
      window.removeEventListener('keydown', outer);
    }
  });

  it('★ 打开时的程序化焦点必须 preventScroll（否则未定位弹层把文档滚到底 → 祖先滚动关闭）', async () => {
    // 复现路径：首帧弹层还没量到锚点（box=null，position:fixed 无 top/left），
    // 搜索框 focus 会滚动文档 → 设置页祖先滚动监听把刚打开的下拉关掉。
    // 删掉任一 focus 的 preventScroll → 本断言红。
    const inputFocus = vi.spyOn(HTMLInputElement.prototype, 'focus');
    const buttonFocus = vi.spyOn(HTMLButtonElement.prototype, 'focus');
    try {
      const host = await mount(
        <Select value="m0" items={ITEMS(9)} onChange={() => {}} searchPlaceholder="搜索模型" />,
      );
      await fire(itemsTrigger(host), 'click');
      expect(inputFocus).toHaveBeenCalledWith({ preventScroll: true });
      expect(buttonFocus).toHaveBeenCalledWith({ preventScroll: true });
      // 菜单必须仍然打开（没有被自己触发的滚动关掉）。
      expect(snapshot(host).menu).not.toBeNull();
    } finally {
      inputFocus.mockRestore();
      buttonFocus.mockRestore();
    }
  });

  it('★ 多 provider 触发钮自动补 `<provider>/` 且搜索压到 1 组仍保留组头；单 provider 保持裸短名', async () => {
    const multiItems: Item[] = [
      { value: 'wb/a', label: 'Claude', group: 'wb', groupLabel: 'WB Studio' },
      { value: 'zen/b', label: 'Zen', group: 'zen', groupLabel: 'Zen' },
      ...Array.from({ length: 7 }, (_, i) => ({
        value: `wb/m${i}`,
        label: `Model ${i}`,
        group: 'wb',
        groupLabel: 'WB Studio',
      })),
    ];
    const multiHost = await mount(
      <Select value="wb/a" items={multiItems} onChange={() => {}} searchPlaceholder="搜索模型" />,
    );
    expect(itemsTrigger(multiHost).textContent).toBe('WB Studio/Claude');

    await fire(itemsTrigger(multiHost), 'click');
    const input = searchInput();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'Claude');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.body.querySelectorAll('[data-model-group-header]')).toHaveLength(1);
    expect(document.body.querySelector('[data-model-group-header]')?.textContent).toContain('WB Studio');

    const singleItems: Item[] = [
      { value: 'wb/a', label: 'Claude', group: 'wb', groupLabel: 'WB Studio' },
      { value: 'wb/b', label: 'GPT', group: 'wb', groupLabel: 'WB Studio' },
    ];
    const singleHost = await mount(
      <Select value="wb/a" items={singleItems} onChange={() => {}} />,
    );
    expect(snapshot(singleHost).label).toBe('Claude');
  });

  it('options 模式传 optionIcon 时每项渲染定宽图标槽（空值占位不塌缩）', async () => {
    const host = await mount(
      <Select
        value=""
        onChange={() => {}}
        optionIcon={(v) => (v ? <span data-fake-icon={v} /> : null)}
      >
        <option value="">未绑定</option>
        <option value="codex">Codex</option>
        <option value="claude" disabled>Claude Code</option>
      </Select>,
    );
    await fire(combobox(host), 'click');
    const menu = snapshot(host).menu!;
    const slots = menu.querySelectorAll('[data-select-option-icon]');
    expect(slots).toHaveLength(3);
    expect(slots[0]?.querySelector('[data-fake-icon]')).toBeNull();
    expect(slots[1]?.querySelector('[data-fake-icon="codex"]')).not.toBeNull();
    expect(slots[2]?.querySelector('[data-fake-icon="claude"]')).not.toBeNull();
    expect(slots[2]?.className).toContain('opacity-45');
  });
});
