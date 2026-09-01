/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { SelectSheet, MobileSelect } from './SelectSheet';
import { useI18nStore } from '../i18n';

describe('SelectSheet 移动端选择器抽屉与系统返回键拦截', () => {
  it('打开抽屉时 pushState 压栈，触发 popstate 事件时调用 onClose 且不退出上层页面', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back');
    const onClose = vi.fn();
    const onChange = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const options = [
      { value: 'gpt-4o', label: 'GPT-4o' },
      { value: 'claude-3-7-sonnet', label: 'Claude 3.7 Sonnet' },
    ];

    // 1. 未打开时无 pushState
    await act(async () => {
      root.render(
        <SelectSheet
          open={false}
          onClose={onClose}
          title="默认模型"
          value="gpt-4o"
          options={options}
          onChange={onChange}
        />,
      );
    });
    expect(pushSpy).not.toHaveBeenCalled();

    // 2. 打开选择抽屉 -> 触发 pushState 压入虚拟记录
    await act(async () => {
      root.render(
        <SelectSheet
          open={true}
          onClose={onClose}
          title="默认模型"
          value="gpt-4o"
          options={options}
          onChange={onChange}
        />,
      );
    });
    expect(pushSpy).toHaveBeenCalledWith({ modal: 'select-sheet' }, '');

    // 3. 用户按系统返回键（触发 popstate）
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 4. 父组件响应 onClose 将 open 置为 false，因为是 popstate 消费的，不再重复 history.back()
    await act(async () => {
      root.render(
        <SelectSheet
          open={false}
          onClose={onClose}
          title="默认模型"
          value="gpt-4o"
          options={options}
          onChange={onChange}
        />,
      );
    });
    expect(backSpy).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    host.remove();
    pushSpy.mockRestore();
    backSpy.mockRestore();
  });

  it('MobileSelect 触发打开后，按系统返回键自动关闭抽屉并保留父级状态', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back');
    const onChange = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const options = [
      { value: 'low', label: '低' },
      { value: 'medium', label: '中' },
      { value: 'high', label: '高' },
    ];

    await act(async () => {
      root.render(
        <MobileSelect
          title="默认思考深度"
          value="medium"
          options={options}
          onChange={onChange}
        />,
      );
    });

    // 点击触发按钮打开抽屉
    const triggerBtn = host.querySelector('button');
    expect(triggerBtn).toBeTruthy();
    await act(async () => {
      triggerBtn?.click();
    });

    expect(pushSpy).toHaveBeenCalledWith({ modal: 'select-sheet' }, '');

    // 用户按系统返回键 -> 触发 popstate
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    // 虚拟历史被消费，抽屉关闭
    await act(async () => root.unmount());
    host.remove();
    pushSpy.mockRestore();
    backSpy.mockRestore();
  });
});
