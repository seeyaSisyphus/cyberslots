// @vitest-environment jsdom
/**
 * shared-ui RailStack 契约（「顺序 / 可见性 / 分隔线」三份枚举收成一个数组的守卫）：
 * - 不可见槽位既不渲染、也不参与分隔线推导（否则会画出「上方没人却有顶线」的孤儿线）；
 * - 分隔线由**可见序号**推导：第一个可见行条 false，之后全部 true；
 * - 顺序 = 数组顺序（契约 80 的相对顺序从此是数据，而不是注释与调用顺序）；
 * - 空 / 全隐藏 → 返回 null（容器空壳守卫与渲染同源）。
 *
 * 任一条被改写（例如又按「上方是谁」拼 OR 链），本文件即红。
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { anyRailSlotActive, RailStack, visibleRailSlots, type RailSlot } from './RailStack';

interface Mounted {
  host: HTMLDivElement;
  root: Root;
}

/** 挂载一个受控容器；断言后必须 unmount + remove（测试基建自检要求）。 */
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

/** 造一个把「是否被要求画顶线」写进 DOM 的槽位（断言用，不依赖任何端内组件）。 */
function slot(id: string, active: boolean): RailSlot {
  return {
    id,
    active,
    render: (separator) => (
      <div data-rail={id} data-separator={separator ? '1' : '0'}>
        {id}
      </div>
    ),
  };
}

describe('shared-ui RailStack 行条栈', () => {
  it('全部可见：按数组顺序渲染，仅第一根不画顶线', async () => {
    const mounted = await mount(<RailStack slots={[slot('a', true), slot('b', true), slot('c', true)]} />);

    const rows = [...mounted.host.querySelectorAll('[data-rail]')] as HTMLElement[];
    expect(rows.map((r) => r.dataset.rail)).toEqual(['a', 'b', 'c']);
    expect(rows.map((r) => r.dataset.separator)).toEqual(['0', '1', '1']);

    await unmount(mounted);
  });

  it('中间行条隐藏：后面的行条仍画顶线（线只与「上方是否真有行条」同源）', async () => {
    const mounted = await mount(<RailStack slots={[slot('a', true), slot('b', false), slot('c', true)]} />);

    const rows = [...mounted.host.querySelectorAll('[data-rail]')] as HTMLElement[];
    expect(rows.map((r) => r.dataset.rail)).toEqual(['a', 'c']);
    expect(rows.map((r) => r.dataset.separator)).toEqual(['0', '1']);

    await unmount(mounted);
  });

  it('首行条隐藏：第二根顶上无人 → 不画「孤儿顶线」', async () => {
    const mounted = await mount(<RailStack slots={[slot('a', false), slot('b', true), slot('c', true)]} />);

    const rows = [...mounted.host.querySelectorAll('[data-rail]')] as HTMLElement[];
    expect(rows.map((r) => r.dataset.rail)).toEqual(['b', 'c']);
    expect(rows.map((r) => r.dataset.separator)).toEqual(['0', '1']);

    await unmount(mounted);
  });

  it('空栈 / 全部隐藏 → 不渲染任何节点（容器空壳守卫不再另算一遍）', async () => {
    const empty = await mount(<RailStack slots={[]} />);
    expect(empty.host.innerHTML).toBe('');
    await unmount(empty);

    const allHidden = await mount(<RailStack slots={[slot('a', false), slot('b', false)]} />);
    expect(allHidden.host.innerHTML).toBe('');
    await unmount(allHidden);
  });

  it('可见性判据与容器守卫同源：visibleRailSlots / anyRailSlotActive 与渲染一致', () => {
    const slots = [slot('a', false), slot('b', true), slot('c', false), slot('d', true)];
    expect(visibleRailSlots(slots).map((s) => s.id)).toEqual(['b', 'd']);
    expect(anyRailSlotActive(slots)).toBe(true);
    expect(anyRailSlotActive([slot('a', false)])).toBe(false);
  });
});
