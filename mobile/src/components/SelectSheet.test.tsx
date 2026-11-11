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
    // useBackIntercept 现在把当前 URL 作为第三参数传给 pushState（同址，无可见跳变），
    // 这里只钉虚拟历史的状态标识，不钉参数个数。
    expect(pushSpy.mock.calls[0]?.[0]).toEqual({ modal: 'select-sheet' });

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

    // useBackIntercept 现在把当前 URL 作为第三参数传给 pushState（同址，无可见跳变），
    // 这里只钉虚拟历史的状态标识，不钉参数个数。
    expect(pushSpy.mock.calls[0]?.[0]).toEqual({ modal: 'select-sheet' });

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

  it('SelectSheet 搜索输入框在未指定 searchPlaceholder 时按 title 智能区分引擎与模型', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const engineOptions = [
      { value: 'claude', label: 'Claude Code' },
      { value: 'omp', label: 'Oh My Pi' },
      { value: 'dsh', label: 'DeepSeek Harness' },
      { value: 'kimi', label: 'Kimi Code' },
      { value: 'codex', label: 'Codex' },
      { value: 'opencode', label: 'opencode' },
      { value: 'pi', label: 'Pi' },
    ];

    await act(async () => {
      root.render(
        <SelectSheet
          open={true}
          portal={false}
          onClose={vi.fn()}
          title="裁判 · 引擎"
          value="kimi"
          options={engineOptions}
          onChange={vi.fn()}
        />,
      );
    });

    const input = host.querySelector('input');
    expect(input).toBeTruthy();
    expect(input?.placeholder).toBe('搜索引擎…');

    // 切换为模型标题
    await act(async () => {
      root.render(
        <SelectSheet
          open={true}
          portal={false}
          onClose={vi.fn()}
          title="裁判 · 模型"
          value="kimi"
          options={engineOptions}
          onChange={vi.fn()}
        />,
      );
    });
    expect(host.querySelector('input')?.placeholder).toBe('搜索模型…');

    await act(async () => root.unmount());
    host.remove();
  });

  it('MobileSelect 支持 textOverflow="fade" 渲染 fade-text-right，默认保持 truncate', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const options = [{ value: 'v', label: 'DeepSeek Harness' }];

    // 1. 默认 textOverflow 为 truncate
    await act(async () => {
      root.render(
        <MobileSelect
          title="引擎"
          value="v"
          options={options}
          onChange={vi.fn()}
        />,
      );
    });
    const defaultSpan = host.querySelector('button span');
    expect(defaultSpan?.className).toContain('truncate');
    expect(defaultSpan?.className).not.toContain('fade-text-right');

    // 2. textOverflow="fade" 时渲染 fade-text-right
    await act(async () => {
      root.render(
        <MobileSelect
          title="引擎"
          value="v"
          options={options}
          onChange={vi.fn()}
          textOverflow="fade"
        />,
      );
    });
    const fadeSpan = host.querySelector('button span');
    expect(fadeSpan?.className).toContain('fade-text-right');
    expect(fadeSpan?.className).not.toContain('truncate');

    await act(async () => root.unmount());
    host.remove();
  });
});
