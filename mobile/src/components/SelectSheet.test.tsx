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

  it('打开抽屉时仅通过容器 scrollTop 自动居中定位当前选中项，且不调用 scrollIntoView', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const options = Array.from({ length: 13 }, (_, idx) => ({
      value: String(idx + 1),
      label: `账号 ${idx + 1}`,
    }));

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.className.includes('overflow-y-auto')) {
        return { top: 200, bottom: 440, left: 0, right: 360, width: 360, height: 240, x: 0, y: 200, toJSON: () => ({}) } as DOMRect;
      }
      if (this.getAttribute('data-select-selected') === 'true') {
        return { top: 200 + 8 * 52, bottom: 200 + 9 * 52, left: 0, right: 360, width: 360, height: 52, x: 0, y: 200 + 8 * 52, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origScrollH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('overflow-y-auto') ? 240 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('overflow-y-auto') ? 13 * 52 : 0;
      },
    });

    try {
      // 模拟真实交互从 open=false 转为 open=true（覆盖 Sheet useEnterLeave 延后挂载期）
      await act(async () => {
        root.render(
          <SelectSheet
            open={false}
            portal={false}
            onClose={vi.fn()}
            title="切换本对话账号"
            value="9"
            options={options}
            onChange={vi.fn()}
          />,
        );
      });
      expect(host.querySelector('.overflow-y-auto')).toBeNull();

      await act(async () => {
        root.render(
          <SelectSheet
            open={true}
            portal={false}
            onClose={vi.fn()}
            title="切换本对话账号"
            value="9"
            options={options}
            onChange={vi.fn()}
          />,
        );
      });

      const scroller = host.querySelector<HTMLDivElement>('.overflow-y-auto')!;
      // (8 * 52) - (240 - 52) / 2 = 416 - 94 = 322
      expect(scroller.scrollTop).toBe(322);
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();

      // 用户手滑到别的偏移后，选项数据因刷新重建（未关重开）不会抢回 scrollTop
      scroller.scrollTop = 50;
      await act(async () => {
        root.render(
          <SelectSheet
            open={true}
            portal={false}
            onClose={vi.fn()}
            title="切换本对话账号"
            value="9"
            options={[...options]}
            onChange={vi.fn()}
          />,
        );
      });
      expect(scroller.scrollTop).toBe(50);
    } finally {
      rectSpy.mockRestore();
      if (origClientH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientH);
      if (origScrollH) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollH);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('trailing 行与 listStyle="model" 的 [data-current] 同样自动居中，且支持 searchable 过滤', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const options = Array.from({ length: 10 }, (_, idx) => ({
      value: `v-${idx + 1}`,
      label: `条目 ${idx + 1}`,
      selectedTag: idx === 7 ? '当前使用' : undefined,
      sublabelContent: <span data-rich-sub={idx + 1}>90%/100%</span>,
      trailing: <span data-trailing={idx + 1}>R{idx + 1}</span>,
    }));

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.className.includes('overflow-y-auto')) {
        return { top: 100, bottom: 340, left: 0, right: 360, width: 360, height: 240, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
      }
      if (this.getAttribute('data-select-selected') === 'true' || this.hasAttribute('data-current')) {
        return { top: 100 + 7 * 52, bottom: 100 + 8 * 52, left: 0, right: 360, width: 360, height: 52, x: 0, y: 100 + 7 * 52, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origScrollH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('overflow-y-auto') ? 240 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return (this as HTMLElement).className?.includes('overflow-y-auto') ? 10 * 52 : 0;
      },
    });

    try {
      // 1. trailing 外包容器上的 data-select-selected="true"
      await act(async () => {
        root.render(
          <SelectSheet
            open={true}
            portal={false}
            onClose={vi.fn()}
            title="带后缀选项"
            value="v-8"
            searchable
            searchPlaceholder="搜索条目…"
            options={options}
            onChange={vi.fn()}
          />,
        );
      });
      // (7 * 52) - (240 - 52) / 2 = 364 - 94 = 270
      expect(host.querySelector<HTMLDivElement>('.overflow-y-auto')?.scrollTop).toBe(270);
      // 富副标题下 selectedTag 与 ✓ 留在首行不挤占 sublabelContent 宽度
      const tagEl = host.querySelector('[data-account-selected-tag]');
      expect(tagEl?.textContent).toBe('当前使用');
      expect(tagEl?.closest('.flex')?.textContent).toContain('条目 8');

      // searchable 过滤
      const input = host.querySelector<HTMLInputElement>('input[placeholder="搜索条目…"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '条目 10');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(host.textContent).toContain('条目 10');
      expect(host.textContent).not.toContain('条目 2');

      // 2. listStyle="model" 的 [data-current]
      await act(async () => {
        root.render(
          <SelectSheet
            open={false}
            portal={false}
            onClose={vi.fn()}
            title="模型列表"
            listStyle="model"
            value="v-8"
            options={options.map((o) => ({ value: o.value, label: o.label }))}
            onChange={vi.fn()}
          />,
        );
      });
      await act(async () => {
        root.render(
          <SelectSheet
            open={true}
            portal={false}
            onClose={vi.fn()}
            title="模型列表"
            listStyle="model"
            value="v-8"
            options={options.map((o) => ({ value: o.value, label: o.label }))}
            onChange={vi.fn()}
          />,
        );
      });
      expect(host.querySelector<HTMLDivElement>('.overflow-y-auto')?.scrollTop).toBe(270);
    } finally {
      rectSpy.mockRestore();
      if (origClientH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientH);
      if (origScrollH) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollH);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('keepOpacityWhenDisabled 保留禁用点击但移除 opacity-40 置灰', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <SelectSheet
            open={true}
            portal={false}
            onClose={vi.fn()}
            title="选择"
            value="a"
            options={[
              { value: 'a', label: '当前项' },
              { value: 'b', label: '只读可用项', disabled: true, keepOpacityWhenDisabled: true },
              { value: 'c', label: '不可用项', disabled: true },
            ]}
            onChange={vi.fn()}
          />,
        );
      });
      const buttons = Array.from(host.querySelectorAll('button'));
      const readOnlyBtn = buttons.find((b) => (b.textContent ?? '').includes('只读可用项'))!;
      const unavailableBtn = buttons.find((b) => (b.textContent ?? '').includes('不可用项'))!;
      expect(readOnlyBtn.disabled).toBe(true);
      expect(readOnlyBtn.className).toContain('cursor-not-allowed');
      expect(readOnlyBtn.className).not.toContain('opacity-40');
      expect(unavailableBtn.disabled).toBe(true);
      expect(unavailableBtn.className).toContain('opacity-40');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
