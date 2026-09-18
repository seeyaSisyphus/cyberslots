// @vitest-environment jsdom
/**
 * RailButton 状态指示器与觉醒信号契约测试：
 * 1. 动态任务态（orbit=true）：挂载 PlanetOrbit 星芒公转动效（.engine-orbit-ring + .brand-sparkle）；
 * 2. 静态存活态（alive=true 且无动态任务）：挂载 Mac Dock 底部居中中性微点（.bg-ink-faint）；
 * 3. 高敏录制态（badge='record'）：挂载红色呼吸脉冲圆点（.bg-err），优先级高于存活态；
 * 4. 动态任务中互斥让位：orbit=true 时不重复显示静态底点。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RailButton } from './ChatView';

const roots: Root[] = [];

async function mountButton(props: Partial<Parameters<typeof RailButton>[0]> = {}): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <RailButton
        title={props.title ?? '测试按钮'}
        active={props.active}
        disabled={props.disabled}
        badge={props.badge}
        orbit={props.orbit}
        alive={props.alive}
        onClick={props.onClick ?? vi.fn()}
      >
        <span data-testid="icon">ICON</span>
      </RailButton>,
    );
  });
  return host;
}

describe('RailButton 右侧快捷栏按钮状态指示', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('默认状态：只渲染子图标，无公转、无底点、无红点', async () => {
    const host = await mountButton();
    expect(host.querySelector('[data-testid="icon"]')).not.toBeNull();
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.querySelector('.brand-sparkle')).toBeNull();
    expect(host.querySelector('.bg-ink-faint')).toBeNull();
    expect(host.querySelector('.bg-err')).toBeNull();
  });

  it('动态任务态（orbit=true）：挂载星芒公转绕转动效', async () => {
    const host = await mountButton({ orbit: true });
    // 包含公转组与三颗错峰脉冲星芒
    expect(host.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(host.querySelectorAll('.brand-sparkle').length).toBe(3);
    // 不展示底点与红点
    expect(host.querySelector('.bg-ink-faint')).toBeNull();
    expect(host.querySelector('.bg-err')).toBeNull();
  });

  it('静态存活态（alive=true）：挂载底部中性微点（Mac Dock 心智）', async () => {
    const host = await mountButton({ alive: true });
    const dot = host.querySelector('.bg-ink-faint');
    expect(dot).not.toBeNull();
    expect(dot?.className).toContain('bottom-1');
    expect(dot?.className).toContain('rounded-full');
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.querySelector('.bg-err')).toBeNull();
  });

  it('高敏录制态（badge="record"）：挂载红色呼吸脉冲点，压制静态底点', async () => {
    const host = await mountButton({ badge: 'record', alive: true });
    const redDot = host.querySelector('.bg-err');
    expect(redDot).not.toBeNull();
    expect(redDot?.className).toContain('animate-pulse');
    // 录制红点激活时，静态底点互斥让位
    expect(host.querySelector('.bg-ink-faint')).toBeNull();
  });

  it('动态任务与静态存活同时为 true 时：公转动效优先，互斥压制底点', async () => {
    const host = await mountButton({ orbit: true, alive: true });
    expect(host.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(host.querySelector('.bg-ink-faint')).toBeNull();
  });

  it('激活态（active=true）：按钮带有品牌高亮样式', async () => {
    const host = await mountButton({ active: true });
    const btn = host.querySelector('button');
    expect(btn?.className).toContain('bg-accent-soft');
    expect(btn?.className).toContain('text-accent');
  });
});
