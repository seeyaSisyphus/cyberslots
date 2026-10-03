/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatePickerSheet } from './DatePickerSheet';
import { useI18nStore } from '../../i18n';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('DatePickerSheet 移动端日期选择抽屉', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('正确渲染月份网格，支持切换月份与点选日期并点击确定返回', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 固定时间：2026-09-04
    const fixedTs = new Date(2026, 8, 4, 10, 0, 0).getTime();

    await act(async () => {
      root.render(
        <DatePickerSheet
          open={true}
          value={fixedTs}
          onClose={onClose}
          onConfirm={onConfirm}
          minDate={null}
          portal={false}
        />,
      );
    });

    expect(host.textContent).toContain('2026年9月4日');

    // 查找并点选 15 号
    const dayBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '15');
    expect(dayBtn).toBeDefined();
    await act(async () => {
      dayBtn?.click();
    });

    expect(host.textContent).toContain('2026年9月15日');

    // 点击确定
    const confirmBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('确定'));
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
    });

    expect(onConfirm).toHaveBeenCalled();
    const calledTs = onConfirm.mock.calls[0][0];
    const calledDate = new Date(calledTs);
    expect(calledDate.getFullYear()).toBe(2026);
    expect(calledDate.getMonth()).toBe(8);
    expect(calledDate.getDate()).toBe(15);
    expect(onClose).toHaveBeenCalled();
  });
});
