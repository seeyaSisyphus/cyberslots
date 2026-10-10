// @vitest-environment jsdom
/**
 * TowerSwitch — 塔模式开关（手机端 ＋ 菜单里的常驻开关）。
 *
 * ## 为什么必须有这个组件
 *
 * 塔行条（`TowerPill` / 桌面 `TowerRail`）的可见性由 `@shared/towerRail` 判定：
 * **塔已开启才渲染**（塔关着时没有看板可展示）。所以「开塔」在行条里**永远点不到**
 * —— 开关必须另有一处常驻可达面。桌面把它放在 Composer 工具条（`TowerToggle`），
 * 手机端放在 ＋ 菜单（本组件），两端同一分工。
 *
 * ## 钉住什么
 *
 * ① **能力门禁**：无原生塔面的引擎整行不渲染（走 `capabilities.tower` 投影，
 *    不猜引擎 —— 契约 311）；
 * ② **未确认不得发写请求**：开塔会让引擎在当前分支上建立塔基准（`git checkout -b`
 *    切走主检出，可能把未提交改动带进新分支），触屏误触代价高；
 * ③ **取消不得回调**：确认框不是摆设。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useI18nStore } from '../i18n';
import { TowerSwitch } from './SessionToolbar';

const roots: Root[] = [];

async function render(
  capable: boolean,
  active: boolean,
  onSetTower?: (active: boolean) => void,
): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<TowerSwitch capable={capable} active={active} onSetTower={onSetTower} />);
  });
  return host;
}

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined;
}

/** 取 portal 到 body 的确认弹层（ConfirmDialog 的遮罩是 body 的直接子节点）。 */
function dialogWith(text: string): HTMLElement {
  const el = [...document.body.children].find((c) => c.textContent?.includes(text));
  if (!el) throw new Error(`未找到含「${text}」的弹层：确认框未渲染或文案漂移`);
  return el as HTMLElement;
}

describe('TowerSwitch · 塔模式开关', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('★ 引擎无原生塔面 → 整行不渲染（能力走投影，不猜引擎）', async () => {
    const host = await render(false, false, vi.fn());
    expect(host.textContent).toBe('');
    expect(host.querySelector('button')).toBeNull();
  });

  it('★ 宿主未注入回调 → 不渲染一颗点了没反应的按钮', async () => {
    const host = await render(true, false, undefined);
    expect(host.querySelector('button')).toBeNull();
  });

  it('★ 关闭态显示「已关闭」；点按只弹确认，**确认前不发写请求**', async () => {
    const onSetTower = vi.fn();
    const host = await render(true, false, onSetTower);
    expect(host.textContent).toContain('塔');
    expect(buttonByText(host, '已关闭')).toBeTruthy();

    await act(async () => {
      buttonByText(host, '已关闭')!.click();
    });
    expect(dialogWith('开启塔模式？')).toBeTruthy();
    // ★ 关键：开塔有副作用（git checkout -b），确认之前绝不能发写请求
    expect(onSetTower).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText(dialogWith('开启塔模式？'), '开塔')!.click();
    });
    expect(onSetTower).toHaveBeenCalledWith(true);
  });

  it('★ 取消不发写请求（确认框不是摆设）', async () => {
    const onSetTower = vi.fn();
    const host = await render(true, false, onSetTower);

    await act(async () => {
      buttonByText(host, '已关闭')!.click();
    });
    await act(async () => {
      buttonByText(dialogWith('开启塔模式？'), '取消')!.click();
    });
    expect(onSetTower).not.toHaveBeenCalled();
  });

  it('★ 开启态显示「已开启」，确认后回调 false（关塔）', async () => {
    const onSetTower = vi.fn();
    const host = await render(true, true, onSetTower);
    expect(buttonByText(host, '已开启')).toBeTruthy();

    await act(async () => {
      buttonByText(host, '已开启')!.click();
    });
    expect(onSetTower).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText(dialogWith('退出塔模式？'), '关塔')!.click();
    });
    expect(onSetTower).toHaveBeenCalledWith(false);
  });
});
