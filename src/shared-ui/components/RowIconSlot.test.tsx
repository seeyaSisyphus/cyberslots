// @vitest-environment jsdom
/**
 * shared-ui RowIconSlot DOM 契约（跨端唯一实现的搬移保真锚点）：
 * - 插槽是 14px 定宽定高（h-3.5 w-3.5）+ flex 居中，自撑行高（self-center）；
 * - children 原样渲染，className 追加在基础类名之后（默认空串）；
 * - style 原样透传（移动端 ThinkingBlock 以 inline style 注入主题色）。
 *
 * 任一类名/结构被改写，本文件即红 —— 防止共享件被「顺手重写」后两端错轴。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { RowIconSlot } from './RowIconSlot';

interface Mounted {
  host: HTMLDivElement;
  root: Root;
}

/** 挂载一个受控容器；调用方断言后必须 unmount + remove（测试基建自检要求）。 */
async function mount(node: ReactNode): Promise<Mounted> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return { host, root };
}

async function unmount({ host, root }: Mounted): Promise<void> {
  await act(async () => root.unmount());
  host.remove();
}

/** 旧桌面/移动实现逐字一致的插槽基础类名（顺序即契约）。 */
const BASE_CLASSES = [
  'flex',
  'h-3.5',
  'w-3.5',
  'shrink-0',
  'items-center',
  'justify-center',
  'self-center',
];

describe('shared-ui RowIconSlot DOM 契约', () => {
  it('渲染 span 插槽：基础类名逐字保留、children 原样呈现', async () => {
    const mounted = await mount(
      <RowIconSlot>
        <svg data-testid="slot-icon" width={13} height={13} />
      </RowIconSlot>,
    );

    const slot = mounted.host.firstElementChild as HTMLSpanElement;
    expect(slot.tagName).toBe('SPAN');
    expect(Array.from(slot.classList)).toEqual(BASE_CLASSES);
    expect(slot.querySelector('svg[data-testid="slot-icon"]')).toBeTruthy();
    expect(slot.style.color).toBe('');
    expect(slot.getAttribute('style')).toBeNull();

    await unmount(mounted);
  });

  it('className 追加在基础类名之后（移动端 ThinkingBlock 的 translate/主题色用法）', async () => {
    const mounted = await mount(
      <RowIconSlot className="translate-y-[1.5px] text-ink-faint">
        <span>i</span>
      </RowIconSlot>,
    );

    const slot = mounted.host.firstElementChild as HTMLSpanElement;
    expect(Array.from(slot.classList)).toEqual([...BASE_CLASSES, 'translate-y-[1.5px]', 'text-ink-faint']);
    expect(slot.textContent).toBe('i');

    await unmount(mounted);
  });

  it('style 原样透传（不合并、不改写），且不影响基础类名', async () => {
    const mounted = await mount(
      <RowIconSlot style={{ color: 'var(--accent)' }} className="text-ink-faint">
        <span>i</span>
      </RowIconSlot>,
    );

    const slot = mounted.host.firstElementChild as HTMLSpanElement;
    expect(slot.style.color).toBe('var(--accent)');
    expect(Array.from(slot.classList)).toEqual([...BASE_CLASSES, 'text-ink-faint']);

    await unmount(mounted);
  });

  it('children 为多个节点时全部渲染在插槽内', async () => {
    const mounted = await mount(
      <RowIconSlot>
        <span data-testid="first" />
        <span data-testid="second" />
      </RowIconSlot>,
    );

    const slot = mounted.host.firstElementChild as HTMLSpanElement;
    expect(slot.children.length).toBe(2);
    expect(slot.querySelector('[data-testid="first"]')).toBeTruthy();
    expect(slot.querySelector('[data-testid="second"]')).toBeTruthy();

    await unmount(mounted);
  });
});
