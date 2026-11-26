/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useArmedConfirm, type UseArmedConfirmOptions, type UseArmedConfirmResult } from './useArmedConfirm';

function Harness({
  options,
  onReady,
}: {
  options: UseArmedConfirmOptions;
  onReady: (api: UseArmedConfirmResult) => void;
}) {
  const api = useArmedConfirm(options);
  useEffect(() => {
    onReady(api);
  });
  return null;
}

describe('useArmedConfirm', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
  });

  it('首击进入 3s armed 态，再击执行确认并清空定时器；超时未点自动复归', async () => {
    const onConfirm = vi.fn();
    let api!: UseArmedConfirmResult;

    await act(async () => {
      root.render(<Harness options={{ onConfirm }} onReady={(a) => (api = a)} />);
    });

    expect(api.armed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // 1. 首击只武装，不触发确认
    let confirmed = true;
    await act(async () => {
      confirmed = api.trigger();
    });
    expect(confirmed).toBe(false);
    expect(api.armed).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    // 2. 2999ms 时仍处于武装态；满 3000ms 自动复归
    await act(async () => {
      vi.advanceTimersByTime(2999);
    });
    expect(api.armed).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(api.armed).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // 3. 再次首击重新武装，武装期内二击触发回调并立即复归
    await act(async () => {
      expect(api.trigger()).toBe(false);
    });
    expect(api.armed).toBe(true);

    await act(async () => {
      confirmed = api.trigger();
    });
    expect(confirmed).toBe(true);
    expect(api.armed).toBe(false);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('支持直接 arm()/reset()、自定义 timeoutMs 及 timeoutMs<=0（禁用自动超时）', async () => {
    const onConfirm = vi.fn();
    let api!: UseArmedConfirmResult;

    await act(async () => {
      root.render(<Harness options={{ timeoutMs: 1200, onConfirm }} onReady={(a) => (api = a)} />);
    });

    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      api.reset();
    });
    expect(api.armed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      api.arm();
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    expect(api.armed).toBe(false);

    await act(async () => {
      root.render(<Harness options={{ timeoutMs: 0, onConfirm }} onReady={(a) => (api = a)} />);
    });
    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('confirmMode=direct 下首击即时执行，不启动武装定时器', async () => {
    const onConfirm = vi.fn();
    let api!: UseArmedConfirmResult;

    await act(async () => {
      root.render(<Harness options={{ confirmMode: 'direct', onConfirm }} onReady={(a) => (api = a)} />);
    });

    await act(async () => {
      expect(api.trigger()).toBe(true);
    });
    expect(api.armed).toBe(false);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(false);
  });

  it('resetKey / disabled / busy 变化时自动撤除武装态并拒绝交互；卸载无定时器泄漏', async () => {
    const onConfirm = vi.fn();
    let api!: UseArmedConfirmResult;

    await act(async () => {
      root.render(<Harness options={{ resetKey: 'r1:racerA', onConfirm }} onReady={(a) => (api = a)} />);
    });

    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // resetKey 切换自动重置并清定时器
    await act(async () => {
      root.render(<Harness options={{ resetKey: 'r1:racerB', onConfirm }} onReady={(a) => (api = a)} />);
    });
    expect(api.armed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // disabled=true 撤除武装并阻止激活
    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(true);
    await act(async () => {
      root.render(<Harness options={{ resetKey: 'r1:racerB', disabled: true, onConfirm }} onReady={(a) => (api = a)} />);
    });
    expect(api.armed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      expect(api.trigger()).toBe(false);
      api.arm();
    });
    expect(api.armed).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();

    // busy=true 同理撤除武装并阻止触发
    await act(async () => {
      root.render(<Harness options={{ resetKey: 'r1:racerB', busy: false, onConfirm }} onReady={(a) => (api = a)} />);
    });
    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(true);
    await act(async () => {
      root.render(<Harness options={{ resetKey: 'r1:racerB', busy: true, onConfirm }} onReady={(a) => (api = a)} />);
    });
    expect(api.armed).toBe(false);
    await act(async () => {
      expect(api.trigger()).toBe(false);
    });
    expect(onConfirm).not.toHaveBeenCalled();

    // 重新武装后卸载：确保清掉在途定时器
    await act(async () => {
      root.render(<Harness options={{ resetKey: 'r1:racerB', onConfirm }} onReady={(a) => (api = a)} />);
    });
    await act(async () => {
      api.arm();
    });
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
    // 重新初始化一个已卸载根以便 afterEach 安全卸载
    root = createRoot(host);
  });

  it('onConfirm 抛出异常时状态仍先归零且不遗留定时器', async () => {
    const failing = vi.fn(() => {
      throw new Error('confirm failed');
    });
    let api!: UseArmedConfirmResult;

    await act(async () => {
      root.render(<Harness options={{ onConfirm: failing }} onReady={(a) => (api = a)} />);
    });

    await act(async () => {
      api.arm();
    });
    expect(api.armed).toBe(true);

    await act(async () => {
      expect(() => api.trigger()).toThrow('confirm failed');
    });
    expect(api.armed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
