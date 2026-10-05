/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TimePickerSheet } from './TimePickerSheet';
import { useI18nStore } from '../../i18n';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('TimePickerSheet 移动端时间选择抽屉', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('正确渲染初始时间，支持选择时分并点击确认返回格式化时间', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <TimePickerSheet
          open={true}
          initial="14:20"
          onClose={onClose}
          onConfirm={onConfirm}
          portal={false}
        />,
      );
    });

    // 验证大字符展示初始时间
    expect(host.textContent).toContain('14');
    expect(host.textContent).toContain('20');

    // 查找并点击快捷按钮 "09:00"
    const quickBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '09:00');
    expect(quickBtn).toBeDefined();
    await act(async () => {
      quickBtn?.click();
    });

    // 此时显示应更新为 09 : 00
    expect(host.textContent).toContain('09');
    expect(host.textContent).toContain('00');

    // 点击确定按钮
    const confirmBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('确定'));
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
    });

    expect(onConfirm).toHaveBeenCalledWith('09:00');
    expect(onClose).toHaveBeenCalled();
  });
});
