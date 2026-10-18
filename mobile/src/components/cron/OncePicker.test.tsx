/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OncePicker } from './OncePicker';
import { useI18nStore } from '../../i18n';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('OncePicker 移动端一次性定时任务选择器', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('不包含任何原生 datetime-local 控件，支持快捷选择与变更回调', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const onChange = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    const futureTs = Date.now() + 3_600_000 * 2;

    await act(async () => {
      root.render(
        <OncePicker
          value={futureTs}
          onChange={onChange}
        />,
      );
    });

    // 核心断言：绝对不包含原生 datetime-local / time 输入框
    expect(host.querySelector('input[type="datetime-local"]')).toBeNull();
    expect(host.querySelector('input[type="time"]')).toBeNull();

    // 检查快捷 chips 存在
    const chip1h = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('1小时后'));
    expect(chip1h).toBeDefined();

    await act(async () => {
      chip1h?.click();
    });

    expect(onChange).toHaveBeenCalled();
  });

  it('日期和时间卡片不显示“修改”，且日期卡片不显示年份优先月日', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const fixedTs = new Date(2026, 9, 18, 2, 30, 0).getTime(); // 2026-10-18 02:30

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <OncePicker
          value={fixedTs}
          onChange={() => {}}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const dateBtn = buttons.find((b) => b.textContent?.includes('10月18日'));
    const timeBtn = buttons.find((b) => b.textContent?.includes('02:30'));

    expect(dateBtn).toBeDefined();
    expect(timeBtn).toBeDefined();

    // 核心断言 1：日期卡片与时间卡片绝对不包含“修改”字样
    expect(dateBtn?.textContent).not.toContain('修改');
    expect(timeBtn?.textContent).not.toContain('修改');

    // 核心断言 2：日期卡片不显示年份，放不下了优先月日
    expect(dateBtn?.textContent).not.toContain('2026');
    expect(dateBtn?.textContent).not.toContain('2026年');
    expect(dateBtn?.textContent).toContain('10月18日');

    // 英文环境下同样不含年份和 Edit
    useI18nStore.setState({ locale: 'en' });
    await act(async () => {
      root.render(
        <OncePicker
          value={fixedTs}
          onChange={() => {}}
        />,
      );
    });

    const dateBtnEn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('10-18'));
    const timeBtnEn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('02:30'));

    expect(dateBtnEn).toBeDefined();
    expect(timeBtnEn).toBeDefined();
    expect(dateBtnEn?.textContent).not.toContain('Edit');
    expect(timeBtnEn?.textContent).not.toContain('Edit');
    expect(dateBtnEn?.textContent).not.toContain('2026');
  });
});
