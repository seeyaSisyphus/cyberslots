// @vitest-environment jsdom
/**
 * mobile RailRow 行条壳契约（「一次改动只需改一处」的守卫）：
 * - 34px 行高 / px-3 py-1.5 / text-[11.5px] 只由本文件提供（调用点不得再手抄）；
 * - 按压反馈只有 `active:opacity-70`，**不含任何 `active:bg-*` / `hover:bg-*`**
 *   （触屏 tap 的 :hover 会粘滞成灰底，用户 2026-10 裁决「没必要出背景色」）；
 * - 单向顶线只由 RailShell 按 separator 画，且是 40% 淡线的唯一来源；
 * - 图标槽 20px、微箭头收起向右 / 展开 rotate-90（契约 49 手风琴公理）。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { RAIL_PRESS, RAIL_TOP_LINE, RailChevron, RailIconSlot, RailOrbitIcon, RailRow, RailRowButton, RailShell } from './RailRow';

const roots: Root[] = [];

/** 挂载一个受控容器；卸载与清场统一在 afterEach（否则 vitest 记 unhandled error）。 */
async function mount(node: ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  return host;
}

/** 类名按词元判定：`hover:text-accent` 不算 `text-accent`。 */
function tokens(el: Element | null): string[] {
  return (el?.className ?? '').split(/\s+/).filter(Boolean);
}

describe('mobile RailRow 行条壳', () => {
  afterEach(async () => {
    for (const root of roots.splice(0)) await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  it('整宽可点行：34px / px-3 py-1.5 / text-[11.5px]，按压只变淡不出底色', async () => {
    const host = await mount(<RailRowButton onClick={() => undefined}>行</RailRowButton>);
    const btn = host.querySelector('button') as HTMLButtonElement;

    expect(tokens(btn)).toEqual(
      expect.arrayContaining(['flex', 'min-h-[34px]', 'w-full', 'px-3', 'py-1.5', 'text-[11.5px]']),
    );
    expect(btn.className).toContain(RAIL_PRESS);
    expect(tokens(btn).filter((c) => c.startsWith('active:bg-') || c.startsWith('hover:bg-'))).toEqual([]);
  });

  it('行内可点区（bare）：不重复内边距，只占弹性宽度', async () => {
    const host = await mount(
      <RailRow>
        <RailRowButton variant="bare" onClick={() => undefined}>
          行
        </RailRowButton>
      </RailRow>,
    );
    const row = host.firstElementChild as HTMLElement;
    const btn = host.querySelector('button') as HTMLButtonElement;

    expect(tokens(row)).toEqual(
      expect.arrayContaining(['flex', 'min-h-[34px]', 'items-center', 'px-3', 'py-1.5']),
    );
    expect(tokens(btn)).not.toContain('px-3');
    expect(tokens(btn)).toEqual(expect.arrayContaining(['flex', 'min-w-0', 'flex-1']));
    expect(btn.className).toContain(RAIL_PRESS);
  });

  it('RailShell 只在 separator 时画单向顶线，且线色是 40% 淡线唯一来源', async () => {
    const host = await mount(
      <>
        <RailShell>
          <span>无线上方</span>
        </RailShell>
        <RailShell separator>
          <span>有线上方</span>
        </RailShell>
      </>,
    );
    const [noLine, withLine] = [...host.children] as HTMLElement[];

    expect(noLine!.style.borderTop).toBe('');
    expect(withLine!.style.borderTop.replace(/\s+/g, ' ')).toBe(RAIL_TOP_LINE.replace(/\s+/g, ' '));
    // 外框恒定存在（只有 style 变）：上方行条出现/消失不会让本行重挂。
    expect(noLine!.tagName).toBe('DIV');
    expect(withLine!.tagName).toBe('DIV');
  });

  it('进行态：类别图标本体保留，星芒环绕只叠在外侧（不得用 spinner 顶掉图标）', async () => {
    const idle = await mount(
      <RailOrbitIcon>
        <svg data-testid="category-glyph">
          <path d="M0 0h1" />
        </svg>
      </RailOrbitIcon>,
    );
    expect(idle.querySelector('[data-testid="category-glyph"]')).not.toBeNull();
    expect(idle.querySelector('.brand-sparkle')).toBeNull();

    const running = await mount(
      <RailOrbitIcon running>
        <svg data-testid="category-glyph">
          <path d="M0 0h1" />
        </svg>
      </RailOrbitIcon>,
    );
    // 类别图标仍在（不被 loading 覆盖），且图标路径不带星芒类名
    expect(running.querySelector('[data-testid="category-glyph"]')).not.toBeNull();
    expect(running.querySelector('svg path:not(.brand-sparkle)')).not.toBeNull();
    // 外侧星轨与三颗公转星芒在场
    expect(running.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(running.querySelectorAll('.brand-sparkle').length).toBe(3);
    // 星轨盒 28px（20px 插槽 + 两侧 -inset-1），与插槽同心
    const ring = running.querySelector('.engine-orbit-ring')?.closest('svg') as SVGElement;
    expect(ring.getAttribute('width')).toBe('28');
  });

  it('图标槽 20px 定宽，微箭头收起向右 / 展开 rotate-90（契约 49）', async () => {
    const host = await mount(
      <RailRow>
        <RailIconSlot className="text-accent">
          <svg data-testid="rail-icon" />
        </RailIconSlot>
        <RailChevron expanded={false} />
      </RailRow>,
    );
    const slot = host.querySelector('span.h-5.w-5') as HTMLElement;
    expect(tokens(slot)).toEqual(
      expect.arrayContaining(['flex', 'h-5', 'w-5', 'shrink-0', 'items-center', 'justify-center']),
    );
    expect(tokens(slot)).toContain('text-accent');
    const collapsed = host.querySelector('span.h-5.w-5:last-child svg') as SVGElement;
    expect(collapsed.classList.contains('rotate-90')).toBe(false);

    const expandedHost = await mount(
      <RailRow>
        <span>待办</span>
        <RailChevron expanded />
      </RailRow>,
    );
    const expanded = expandedHost.querySelector('span.h-5.w-5:last-child svg') as SVGElement;
    expect(expanded.classList.contains('rotate-90')).toBe(true);
  });
});
