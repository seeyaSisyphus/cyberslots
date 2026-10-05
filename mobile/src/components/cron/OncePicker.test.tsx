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
});
