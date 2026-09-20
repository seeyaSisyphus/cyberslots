// @vitest-environment jsdom
/**
 * ContextSeedEditor 渲染测试：
 * - 块头（选项文案 / 已勾选计数 / 字符数）与展开收起
 * - 条目勾选、就地编辑（只改摘录，不动宿主对话）、全选/全不选回调
 * - 关闭「携带」时条目勾选框禁用
 * - 说明图标的收件人清单取自共享契约表（执行/审计恒定不收）
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceSeedItem } from '@shared/raceSeed';

import { translate } from '../../i18n';
import ContextSeedEditor, { seedRecipientLabels } from './ContextSeedEditor';

const seedItems = (): RaceSeedItem[] => [
  { id: 'u1', text: '先看 A 模块', kind: 'normal', checked: true },
  { id: 'u2', text: '继续', kind: 'ack', checked: false },
  { id: 'u3', text: '把设置页的旧版按钮删掉', kind: 'dup', checked: false },
];

const roots: Root[] = [];
let container: HTMLDivElement;
let onToggle: ReturnType<typeof vi.fn>;
let onEdit: ReturnType<typeof vi.fn>;
let onToggleAll: ReturnType<typeof vi.fn>;
let onToggleEnabled: ReturnType<typeof vi.fn>;

function render(props: Partial<React.ComponentProps<typeof ContextSeedEditor>> = {}): void {
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(
      <ContextSeedEditor
        items={seedItems()}
        enabled
        recipients={['racerA', 'racerB', 'judge']}
        lang="zh"
        onToggleEnabled={onToggleEnabled as never}
        onToggle={onToggle as never}
        onEdit={onEdit as never}
        onToggleAll={onToggleAll as never}
        {...props}
      />,
    );
  });
}

const click = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

const textareaEdit = (el: HTMLTextAreaElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

const boxes = (): HTMLInputElement[] => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];

describe('ContextSeedEditor', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    onToggle = vi.fn();
    onEdit = vi.fn();
    onToggleAll = vi.fn();
    onToggleEnabled = vi.fn();
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    document.body.innerHTML = '';
  });

  it('收起态只显示块头：选项文案 + 已勾选计数 + 字符数，条目不外露', () => {
    render();
    const text = container.textContent ?? '';
    expect(text).toContain(translate('raceWithContext'));
    expect(text).toContain('已勾选 1/3 条');
    expect(text).toMatch(/约 \d+ 字/);
    expect(text).not.toContain('先看 A 模块');
  });

  it('展开后列出条目，非正式要求带原因标签', () => {
    render();
    click(container.querySelector('button')!); // 块头右侧唯一的展开钮
    const text = container.textContent ?? '';
    expect(text).toContain('先看 A 模块');
    expect(text).toContain('确认类，默认不带');
    expect(text).toContain('与任务描述重复');
  });

  it('勾选条目回调 onToggle（块头开关不参与）', () => {
    render();
    click(container.querySelector('button')!);
    const all = boxes();
    expect(all).toHaveLength(4); // 块头 1 + 条目 3
    click(all[2]!);
    expect(onToggle).toHaveBeenCalledWith('u2');
  });

  it('点击条目文本就地编辑，改动只经 onEdit 上报', () => {
    render();
    click(container.querySelector('button')!);
    const row = [...container.querySelectorAll('button')].find((b) => b.textContent === '继续');
    expect(row).toBeTruthy();
    click(row!);
    const ta = container.querySelector('textarea');
    expect(ta).toBeTruthy();
    textareaEdit(ta!, '继续修 X 模块');
    expect(onEdit).toHaveBeenCalledWith('u2', '继续修 X 模块');
  });

  it('全选 / 全不选回调', () => {
    render();
    click(container.querySelector('button')!);
    const btn = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
    click(btn('全选'));
    expect(onToggleAll).toHaveBeenCalledWith(true);
    click(btn('全不选'));
    expect(onToggleAll).toHaveBeenCalledWith(false);
  });

  it('关闭携带 → 条目勾选框禁用、不再显示字符数', () => {
    render({ enabled: false });
    click(container.querySelector('button')!);
    expect(boxes().slice(1).every((b) => b.disabled)).toBe(true);
    expect(container.textContent ?? '').not.toMatch(/约 \d+ 字/);
  });

  it('收件人清单取自共享契约表：选手/裁判/初审收到，执行与审计不收', () => {
    const labels = seedRecipientLabels(['racerA', 'racerB', 'racerC', 'judge', 'preJudge'], translate);
    expect(labels.to).toBe('选手 A · 选手 B · 选手 C · 裁判 · 初审');
    expect(labels.not).toBe('执行者 · 审计');
  });
});
