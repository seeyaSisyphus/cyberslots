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
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RAIL_PRESS,
  RAIL_TOP_LINE,
  RailChevron,
  RailHeaderRow,
  RailIconSlot,
  RailOrbitIcon,
  RailRow,
  RailRowButton,
  RailShell,
} from './RailRow';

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
    expect(tokens(btn).filter((c) => c.startsWith('active:bg-') || c.startsWith('hover:bg-'))).toEqual([]);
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

  it('进行态：类别图标本体保留，且纯净不叠公转星芒（契约 49 纯净化）', async () => {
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
    // 类别图标仍在（不被 loading 覆盖），且无公转星芒
    expect(running.querySelector('[data-testid="category-glyph"]')).not.toBeNull();
    expect(running.querySelector('.engine-orbit-ring')).toBeNull();
    expect(running.querySelectorAll('.brand-sparkle').length).toBe(0);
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

  it('RailHeaderRow 整行可点：固定 20px 首槽、具名内容顺序与 ml-auto 尾箭头', async () => {
    const onClick = vi.fn();
    const host = await mount(
      <RailHeaderRow
        icon={<svg data-testid="header-icon" />}
        title="待办"
        badge={<span>2</span>}
        summary={<span>摘要</span>}
        trailing={<span>合并</span>}
        expanded
        onClick={onClick}
      />,
    );
    const btn = host.querySelector('button') as HTMLButtonElement;
    const icon = btn.firstElementChild as HTMLElement;

    expect(tokens(btn)).toEqual(
      expect.arrayContaining(['flex', 'min-h-[34px]', 'w-full', 'px-3', 'py-1.5', 'text-[11.5px]']),
    );
    expect(btn.className).toContain(RAIL_PRESS);
    expect(tokens(btn).filter((c) => c.startsWith('active:bg-') || c.startsWith('hover:bg-'))).toEqual([]);
    expect(tokens(icon)).toEqual(expect.arrayContaining(['h-5', 'w-5', 'shrink-0', 'items-center', 'justify-center']));
    expect(icon.querySelector('[data-testid="header-icon"]')).not.toBeNull();
    expect(btn.textContent).toBe('待办2摘要合并');
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    const chevron = btn.querySelector('.ml-auto span.h-5.w-5 svg') as SVGElement;
    expect(chevron).not.toBeNull();
    expect(chevron.classList.contains('rotate-90')).toBe(true);

    await act(async () => btn.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('RailRowButton disabled 与 RailIconSlot attrs 原样透传', async () => {
    const onClick = vi.fn();
    const host = await mount(
      <RailRowButton disabled onClick={onClick}>
        <RailIconSlot attrs={{ 'data-test-slot': 'yes' }}>
          <svg />
        </RailIconSlot>
        <span>禁用行</span>
      </RailRowButton>,
    );
    const btn = host.querySelector('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(host.querySelector('[data-test-slot="yes"]')).not.toBeNull();
    await act(async () => btn.click());
    expect(onClick).not.toHaveBeenCalled();
  });

  it('RailHeaderRow 混合主行：主行按钮、兄弟动作与同源尾箭头互不嵌套', async () => {
    const onClick = vi.fn();
    const onAction = vi.fn();
    const host = await mount(
      <RailHeaderRow
        icon={<svg data-testid="mixed-icon" />}
        title="后台任务"
        trailing={<span>1:02</span>}
        actions={<button type="button" data-action onClick={onAction}>回传</button>}
        expanded
        onClick={onClick}
      />,
    );
    const main = host.querySelector('button') as HTMLButtonElement;
    const action = host.querySelector('[data-action]') as HTMLButtonElement;
    const chevronButton = host.querySelector('button[aria-hidden="true"]') as HTMLButtonElement;

    expect(main.contains(action)).toBe(false);
    expect(main.querySelector('button')).toBeNull();
    expect(tokens(main)).not.toContain('px-3');
    expect(tokens(main)).toEqual(expect.arrayContaining(['min-w-0', 'flex-1']));
    expect(main.className).toContain(RAIL_PRESS);
    expect(tokens(main).filter((c) => c.startsWith('active:bg-') || c.startsWith('hover:bg-'))).toEqual([]);
    expect(chevronButton.querySelector('svg')?.classList.contains('rotate-90')).toBe(true);

    await act(async () => action.click());
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
    await act(async () => chevronButton.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('RailHeaderRow false 插槽视为缺席，不把整行按钮退化成混合结构', async () => {
    const onClick = vi.fn();
    const host = await mount(
      <RailHeaderRow icon={<svg />} title="变更" trailing={false} actions={false} onClick={onClick} />,
    );
    const btn = host.querySelector('button') as HTMLButtonElement;

    expect(host.firstElementChild).toBe(btn);
    expect(host.querySelectorAll('button').length).toBe(1);
    expect(tokens(btn)).toContain('w-full');
    expect(btn.querySelector('.ml-auto span.h-5.w-5 svg')).not.toBeNull();
    await act(async () => btn.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('RailHeaderRow 非整行按钮：main 可放独立详情按钮，actions 保持兄弟控件', async () => {
    const onDetail = vi.fn();
    const onDelete = vi.fn();
    const host = await mount(
      <RailHeaderRow
        icon={<span className="h-[7px] w-[7px] rounded-full" />}
        title="目标执行中"
        main={<button type="button" data-detail onClick={onDetail}>修复全部测试</button>}
        trailing={<span>0:12</span>}
        actions={<button type="button" data-delete onClick={onDelete}>删除</button>}
        chevron="none"
      />,
    );
    const row = host.firstElementChild as HTMLElement;
    const detail = host.querySelector('[data-detail]') as HTMLButtonElement;

    expect(row.tagName).toBe('DIV');
    expect(tokens(row)).toEqual(expect.arrayContaining(['flex', 'min-h-[34px]', 'items-center', 'px-3', 'py-1.5']));
    expect(tokens(row).filter((c) => c.startsWith('active:bg-') || c.startsWith('hover:bg-'))).toEqual([]);
    expect(row.querySelector('.lucide-chevron-right')).toBeNull();
    expect(detail.parentElement?.closest('button')).toBeNull();

    await act(async () => detail.click());
    expect(onDetail).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('RailHeaderRow 无整行动作时右箭头静默展示，不生成死按钮', async () => {
    const host = await mount(<RailHeaderRow icon={<svg />} title="等待回传" trailing={<span>2 项</span>} />);
    const chevron = host.querySelector('span.h-5.w-5:last-child svg') as SVGElement;

    expect(host.querySelector('button')).toBeNull();
    expect(chevron).not.toBeNull();
    expect(chevron.classList.contains('rotate-90')).toBe(false);
  });

  it('RailHeaderRow 有兄弟动作但无 trailing 时，静态箭头仍由 ml-auto 推到右缘', async () => {
    const host = await mount(
      <RailHeaderRow icon={<svg />} title="后台任务" actions={<button type="button">回传</button>} />,
    );
    const chevron = host.querySelector('svg.lucide-chevron-right') as SVGElement;
    expect(chevron.parentElement?.classList.contains('ml-auto')).toBe(true);
    expect(host.querySelectorAll('button').length).toBe(1);
  });

  it('RailHeaderRow spacer 仅保留 20px 尾槽并右缘对齐，不渲染箭头或按钮', async () => {
    const host = await mount(<RailHeaderRow icon={<svg />} title="仅计数" chevron="spacer" />);
    const slots = host.querySelectorAll('span.h-5.w-5');

    expect(host.querySelector('button')).toBeNull();
    expect(host.querySelector('svg.lucide-chevron-right')).toBeNull();
    expect(slots.length).toBe(2);
    expect(slots[slots.length - 1]?.getAttribute('aria-hidden')).toBe('true');
    expect(tokens(slots[slots.length - 1] ?? null)).toContain('ml-auto');
  });
});
