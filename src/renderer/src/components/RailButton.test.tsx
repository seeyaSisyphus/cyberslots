// @vitest-environment jsdom
/**
 * RailButton 状态指示器契约测试：
 * 1. 动态任务态（orbit=true）：挂载 PlanetOrbit 星芒公转动效（.engine-orbit-ring + .brand-sparkle）；
 * 2. 后台已载页态（glow=true）：只把图标点亮成 accent（.text-accent），绝不给背景色
 *    —— 背景色是「面板已展开且当前 tab 就是它」（active）的专属信号；
 * 3. 高敏录制态（badge='record'）：挂载红色呼吸脉冲圆点（.bg-err），且不压制图标高亮；
 * 4. 动态任务与后台已载页并存：orbit 与 glow 互不压制（加载中 / 出错中同样常亮）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RailButton } from './ChatView';

const roots: Root[] = [];

/** 取 button 的 class 词元：判定「图标高亮」必须按整词（hover:text-accent 不算 text-accent）。 */
function tokens(el: Element | null): string[] {
  return (el?.className ?? '').split(/\s+/).filter(Boolean);
}

async function mountButton(props: Partial<Parameters<typeof RailButton>[0]> = {}): Promise<HTMLDivElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <RailButton
        title={props.title ?? '测试按钮'}
        ariaLabel={props.ariaLabel}
        active={props.active}
        disabled={props.disabled}
        badge={props.badge}
        orbit={props.orbit}
        glow={props.glow}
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

  it('默认状态：只渲染子图标，无公转、无红点、无高亮', async () => {
    const host = await mountButton();
    expect(host.querySelector('[data-testid="icon"]')).not.toBeNull();
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.querySelector('.brand-sparkle')).toBeNull();
    expect(host.querySelector('.bg-err')).toBeNull();
    const btn = host.querySelector('button');
    expect(tokens(btn)).not.toContain('text-accent');
    expect(btn?.className).not.toContain('bg-accent-soft');
  });

  it('动态任务态（orbit=true）：挂载星芒公转绕转动效', async () => {
    const host = await mountButton({ orbit: true });
    // 包含公转组与三颗错峰脉冲星芒
    expect(host.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(host.querySelectorAll('.brand-sparkle').length).toBe(3);
    // 不展示录制红点
    expect(host.querySelector('.bg-err')).toBeNull();
  });

  it('后台已载页态（glow=true）：仅图标高亮（accent 色、无背景色）', async () => {
    const host = await mountButton({ glow: true });
    const btn = host.querySelector('button');
    expect(tokens(btn)).toContain('text-accent');
    // 背景色只在面板展开且当前 tab 命中的 active 态出现
    expect(btn?.className).not.toContain('bg-accent-soft');
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.querySelector('.bg-err')).toBeNull();
  });

  it('高敏录制态（badge="record"）：挂载红色呼吸脉冲点，不压制图标高亮', async () => {
    const host = await mountButton({ badge: 'record', glow: true });
    const redDot = host.querySelector('.bg-err');
    expect(redDot).not.toBeNull();
    expect(redDot?.className).toContain('animate-pulse');
    expect(tokens(host.querySelector('button'))).toContain('text-accent');
    expect(host.querySelector('button')?.className).not.toContain('bg-accent-soft');
  });

  it('动态任务与后台已载页同时为 true：公转动效与图标高亮并存（不管页面进行状态）', async () => {
    const host = await mountButton({ orbit: true, glow: true });
    expect(host.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(tokens(host.querySelector('button'))).toContain('text-accent');
    expect(host.querySelector('button')?.className).not.toContain('bg-accent-soft');
  });

  it('激活态（active=true）：按钮带有品牌高亮样式（背景色 + accent 图标）', async () => {
    const host = await mountButton({ active: true });
    const btn = host.querySelector('button');
    expect(btn?.className).toContain('bg-accent-soft');
    expect(tokens(btn)).toContain('text-accent');
  });

  it('面板展开且命中（active）时压过 glow：仍保持背景色高亮', async () => {
    const host = await mountButton({ active: true, glow: true });
    const btn = host.querySelector('button');
    expect(btn?.className).toContain('bg-accent-soft');
    expect(tokens(btn)).toContain('text-accent');
  });

  it('sidechat 微点（accent / warn / err）正确渲染对应语义色与脉冲', async () => {
    const accentHost = await mountButton({ badge: 'accent', glow: true });
    expect(accentHost.querySelector('.bg-accent')).not.toBeNull();

    const warnHost = await mountButton({ badge: 'warn', glow: true });
    const warnDot = warnHost.querySelector('.bg-warn');
    expect(warnDot).not.toBeNull();
    expect(warnDot?.className).toContain('animate-pulse');

    const errHost = await mountButton({ badge: 'err', glow: true });
    expect(errHost.querySelector('.bg-err')).not.toBeNull();
  });

  it('暴露可访问名称（aria-label 取自 string title 或 ariaLabel）且装饰徽标点 aria-hidden', async () => {
    const strHost = await mountButton({ title: '分支对话（1 条未读）', badge: 'accent' });
    const btn1 = strHost.querySelector('button');
    expect(btn1?.getAttribute('aria-label')).toBe('分支对话（1 条未读）');
    expect(strHost.querySelector('.bg-accent')?.getAttribute('aria-hidden')).toBe('true');

    const jsxHost = await mountButton({ title: <span>JSX Tooltip</span>, ariaLabel: '内置浏览器' });
    const btn2 = jsxHost.querySelector('button');
    expect(btn2?.getAttribute('aria-label')).toBe('内置浏览器');
  });
});
