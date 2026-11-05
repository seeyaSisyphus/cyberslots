/**
 * @vitest-environment jsdom
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { DiffStat } from './DiffStat';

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

describe('shared-ui DiffStat DOM 契约', () => {
  it('渲染双列网格、tabular-nums 与 U+2212 真减号', async () => {
    const mounted = await mount(<DiffStat adds={46} dels={3} ch={{ addsCh: 3, delsCh: 2 }} />);

    const container = mounted.host.querySelector('span') as HTMLSpanElement;
    expect(container).toBeTruthy();
    expect(container.className).toContain('inline-grid');
    expect(container.className).toContain('shrink-0');
    expect(container.className).toContain('items-baseline');
    expect(container.className).toContain('gap-x-2');
    expect(container.className).toContain('font-mono');
    expect(container.className).toContain('text-[11px]');
    expect(container.className).toContain('leading-none');
    expect(container.className).toContain('tabular-nums');
    expect(container.style.gridTemplateColumns).toBe('3ch 2ch');

    expect(mounted.host.textContent).toContain('+46');
    expect(mounted.host.textContent).toContain('−3');
    // 严禁 ASCII 连字符冒充减号
    expect(mounted.host.textContent).not.toMatch(/(^|[^+])-[0-9]/);

    await unmount(mounted);
  });

  it('未传 ch 时按 changeStatCh 保底列宽（默认 minCh=4）', async () => {
    const mounted = await mount(<DiffStat adds={5} dels={2} />);

    const container = mounted.host.querySelector('span') as HTMLSpanElement;
    expect(container.style.gridTemplateColumns).toBe('4ch 4ch');

    await unmount(mounted);
  });

  it('hideZero=true 时 0 的一侧 invisible + aria-hidden 占位保列', async () => {
    const mounted = await mount(<DiffStat adds={15} dels={0} hideZero />);

    const cells = Array.from(mounted.host.querySelectorAll('span > span'));
    expect(cells.length).toBe(2);
    expect(cells[0]!.className).not.toContain('invisible');
    expect(cells[0]!.textContent).toBe('+15');
    expect(cells[1]!.className).toContain('invisible');
    expect(cells[1]!.getAttribute('aria-hidden')).toBe('true');
    expect(cells[1]!.textContent).toBe('−0');

    await unmount(mounted);
  });

  it('hideZero 默认 false：0 也正常显示且不挂 aria-hidden', async () => {
    const mounted = await mount(<DiffStat adds={0} dels={0} />);

    const cells = Array.from(mounted.host.querySelectorAll('span > span'));
    expect(cells[0]!.className).not.toContain('invisible');
    expect(cells[1]!.className).not.toContain('invisible');
    expect(cells[0]!.getAttribute('aria-hidden')).toBeNull();
    expect(cells[1]!.getAttribute('aria-hidden')).toBeNull();

    await unmount(mounted);
  });

  it('letterSlot=true 时前置 1ch 变更性质列：add→A 绿 / modify→M 琥珀 / delete→D 红；未上报时 invisible 占位', async () => {
    const cases = [
      { changeKind: 'add' as const, letter: 'A', tone: 'text-ok' },
      { changeKind: 'modify' as const, letter: 'M', tone: 'text-warn' },
      { changeKind: 'delete' as const, letter: 'D', tone: 'text-err' },
    ];
    for (const c of cases) {
      const mounted = await mount(
        <DiffStat adds={3} dels={1} ch={{ addsCh: 2, delsCh: 2 }} changeKind={c.changeKind} letterSlot />,
      );
      const grid = mounted.host.querySelector('span') as HTMLSpanElement;
      expect(grid.style.gridTemplateColumns).toBe('1ch 2ch 2ch');
      const cells = Array.from(grid.children) as HTMLElement[];
      expect(cells.length).toBe(3);
      expect(cells[0]!.textContent).toBe(c.letter);
      expect(cells[0]!.className).toContain(c.tone);
      expect(cells[0]!.className).not.toContain('invisible');
      expect(cells[0]!.getAttribute('aria-hidden')).toBeNull();
      await unmount(mounted);
    }

    // 引擎未上报 changeKind：槽位仍在 DOM 中（invisible + aria-hidden），三槽列位不塌陷。
    const mounted = await mount(<DiffStat adds={3} dels={1} ch={{ addsCh: 2, delsCh: 2 }} letterSlot />);
    const grid = mounted.host.querySelector('span') as HTMLSpanElement;
    expect(grid.style.gridTemplateColumns).toBe('1ch 2ch 2ch');
    const slot = grid.children[0] as HTMLElement;
    expect(slot.className).toContain('invisible');
    expect(slot.getAttribute('aria-hidden')).toBe('true');

    await unmount(mounted);
  });

  it('className 透传追加在基础类名之后', async () => {
    const mounted = await mount(<DiffStat adds={1} dels={1} className="self-center" />);

    const container = mounted.host.querySelector('span') as HTMLSpanElement;
    expect(container.className).toContain('inline-grid');
    expect(container.className).toContain('self-center');

    await unmount(mounted);
  });
});
