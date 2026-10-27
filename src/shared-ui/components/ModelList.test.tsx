/**
 * @vitest-environment jsdom
 *
 * ModelList — 模型选择列表唯一渲染实现（桌面 / 移动共用）的「能红」单测。
 *
 * 钉住契约 102（单选：淡金底 + 右侧勾 + 组头计数 + 分割线）与契约 149（多选：
 * 左侧 checkbox 为选中态 SSOT、行恒中性），以及键盘宿主（`Select` items 模式）的
 * ARIA / `data-idx` 语义 —— 这三条任一改坏，桌面对话内列表、设置页下拉、手机抽屉
 * 会同时分叉。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ModelList } from './ModelList';

describe('ModelList', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    void act(() => root.unmount());
    host.remove();
  });

  const render = (ui: JSX.Element): void => {
    void act(() => root.render(ui));
  };

  const items = [
    { value: '', label: '跟随引擎默认' },
    { value: 'wb/a', label: 'A', group: 'wb', groupLabel: 'WB Studio' },
    { value: 'wb/b', label: 'B', group: 'wb', groupLabel: 'WB Studio' },
    { value: 'trae/c', label: 'C', group: 'trae', groupLabel: 'Trae' },
  ];

  it('★ 组头渲染友好名 + 计数；空 group 不渲染组头；非首组有分割线', () => {
    render(<ModelList items={items} current="wb/a" onPick={() => undefined} />);
    const groups = Array.from(host.querySelectorAll('[data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-model-group'))).toEqual(['', 'wb', 'trae']);
    expect(groups.map((g) => g.getAttribute('data-group-count'))).toEqual(['1', '2', '1']);
    const headers = groups.map(
      (g) => g.querySelector('[data-model-group-header]')?.textContent ?? null,
    );
    expect(headers).toEqual([null, 'WB Studio2', 'Trae1']);
    expect(groups[1]?.className).toContain('border-t');
    expect(groups[0]?.className).not.toContain('border-t');
  });

  it('★ 单选当前值：淡金底 + 恰 1 个 Check；其余行无勾；点击回传 value', () => {
    const onPick = vi.fn();
    render(<ModelList items={items} current="wb/a" onPick={onPick} />);
    const current = host.querySelector('[data-value="wb/a"]')!;
    expect(current.getAttribute('data-current')).toBe('');
    expect(current.className).toContain('bg-accent-soft');
    expect(current.className).toContain('text-accent');
    expect(current.querySelectorAll('svg')).toHaveLength(1);
    expect(host.querySelector('[data-value="wb/b"]')?.getAttribute('data-current')).toBeNull();
    expect(host.querySelectorAll('svg.lucide-check')).toHaveLength(1);
    void act(() => (host.querySelector('[data-value="wb/b"]') as HTMLButtonElement).click());
    expect(onPick).toHaveBeenCalledWith('wb/b');
  });

  it('★ 多选（契约 149）：左侧 checkbox 为 SSOT、行无淡金底、点击回传 onToggle', () => {
    const onToggle = vi.fn();
    render(<ModelList mode="multi" items={items} checked={['wb/a']} onToggle={onToggle} />);
    const row = host.querySelector('[data-value="wb/a"]')!;
    expect(row.getAttribute('data-checked')).toBe('');
    expect(row.className).not.toContain('bg-accent-soft');
    const box = row.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.checked).toBe(true);
    void act(() => box.click());
    expect(onToggle).toHaveBeenCalledWith('wb/a');
    // 未勾选行
    const other = host.querySelector('[data-value="wb/b"]') as HTMLElement;
    expect((other.querySelector('input') as HTMLInputElement).checked).toBe(false);
  });

  it('disabled 行不派发 onPick / onToggle', () => {
    const onPick = vi.fn();
    render(
      <ModelList
        items={[{ value: 'x', label: 'X', disabled: true }]}
        onPick={onPick}
      />,
    );
    const row = host.querySelector('[data-value="x"]') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.className).toContain('opacity-40');
    void act(() => row.click());
    expect(onPick).not.toHaveBeenCalled();
  });

  it('行尾 meta：ctx 文本 + 图片图标位于勾选左侧', () => {
    render(
      <ModelList
        items={[{ value: 'x', label: 'X', meta: { ctx: '400K', image: true } }]}
        current="x"
        onPick={() => undefined}
      />,
    );
    const row = host.querySelector('[data-value="x"]')!;
    expect(row.textContent).toContain('400K');
    expect(row.querySelectorAll('svg')).toHaveLength(2); // ImageIcon + Check
  });

  it('★ 键盘宿主：data-idx 按分组后扁平序连续；id 同源；role=option / group / presentation', () => {
    render(
      <ModelList
        items={items}
        current="wb/b"
        onPick={() => undefined}
        keyboard={{ activeValue: 'wb/b', rowIdPrefix: 'sel-x' }}
      />,
    );
    const rows = Array.from(host.querySelectorAll('[role="option"]'));
    expect(rows.map((r) => r.getAttribute('data-idx'))).toEqual(['0', '1', '2', '3']);
    expect(rows.map((r) => r.id)).toEqual(['sel-x-0', 'sel-x-1', 'sel-x-2', 'sel-x-3']);
    expect(host.querySelector('[data-model-list]')?.getAttribute('role')).toBe('presentation');
    expect(host.querySelector('[data-model-group="wb"]')?.getAttribute('role')).toBe('group');
    expect(host.querySelector('[data-model-group="wb"]')?.getAttribute('aria-label')).toBe('WB Studio');
    // 键盘高亮行 = bg-bg-hover；当前值行底衬优先
    expect(host.querySelector('[data-value="wb/b"]')?.className).toContain('bg-accent-soft');
    expect(host.querySelector('[data-value="wb/b"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('无键盘宿主时不输出 option 语义（移动抽屉 / 非 listbox 容器）', () => {
    render(<ModelList items={items} current="wb/a" onPick={() => undefined} />);
    expect(host.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(host.querySelector('[data-model-list]')?.getAttribute('role')).toBeNull();
  });

  it('空列表：有 emptyText 才渲染空态', () => {
    render(<ModelList items={[]} emptyText="无匹配模型" onPick={() => undefined} />);
    expect(host.textContent).toContain('无匹配模型');
    void act(() => root.render(<ModelList items={[]} onPick={() => undefined} />));
    expect(host.textContent).toBe('');
  });

  it('hover 回调：进入回传 value、离开回传 null（桌面能力详情卡）', () => {
    const onHover = vi.fn();
    render(<ModelList items={items} onPick={() => undefined} onHover={onHover} />);
    const row = host.querySelector('[data-value="wb/a"]') as HTMLElement;
    void act(() => row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect(onHover).toHaveBeenCalledWith('wb/a');
    void act(() => row.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    expect(onHover).toHaveBeenCalledWith(null);
  });
});
