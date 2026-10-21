/**
 * @vitest-environment jsdom
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { PRANCE_PATH } from '@shared/raceGlyphs';

import { RaceHorse } from './RaceHorse';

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

describe('shared-ui RaceHorse 契约', () => {
  it('默认 size=18 / strokeWidth=1.5，且对辅助技术隐藏', async () => {
    const mounted = await mount(<RaceHorse />);

    const svg = mounted.host.querySelector('svg') as SVGSVGElement;
    expect(svg).toBeTruthy();
    expect(svg.getAttribute('width')).toBe('18');
    expect(svg.getAttribute('height')).toBe('18');
    expect(svg.getAttribute('stroke-width')).toBe('1.5');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('fill')).toBe('none');
    expect(svg.getAttribute('stroke')).toBe('currentColor');
    expect(svg.getAttribute('stroke-linejoin')).toBe('round');
    expect(svg.getAttribute('stroke-linecap')).toBe('round');

    await unmount(mounted);
  });

  it('path d 来自 @shared/raceGlyphs 的 PRANCE_PATH（双端唯一真源）', async () => {
    const mounted = await mount(<RaceHorse />);

    const path = mounted.host.querySelector('path') as SVGPathElement;
    expect(path).toBeTruthy();
    expect(path.getAttribute('d')).toBe(PRANCE_PATH);

    await unmount(mounted);
  });

  it('className 透传到根 svg', async () => {
    const mounted = await mount(<RaceHorse className="shrink-0 text-accent" />);

    const svg = mounted.host.querySelector('svg') as SVGSVGElement;
    expect(svg.getAttribute('class')).toBe('shrink-0 text-accent');

    await unmount(mounted);
  });

  it('自定义 size / strokeWidth 覆盖默认值', async () => {
    const mounted = await mount(<RaceHorse size={24} strokeWidth={2} />);

    const svg = mounted.host.querySelector('svg') as SVGSVGElement;
    expect(svg.getAttribute('width')).toBe('24');
    expect(svg.getAttribute('height')).toBe('24');
    expect(svg.getAttribute('stroke-width')).toBe('2');

    await unmount(mounted);
  });
});
