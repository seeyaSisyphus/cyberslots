import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { showToast, useToastStore } from './toastStore';

describe('toastStore', () => {
  beforeEach(() => {
    useToastStore.setState({ active: null });
  });

  afterEach(() => {
    useToastStore.setState({ active: null });
  });

  it('showToast 字符串参数设置默认 info 级别和 3000ms 持续时间', () => {
    showToast('测试提示文本');
    const active = useToastStore.getState().active;
    expect(active).not.toBeNull();
    expect(active?.message).toBe('测试提示文本');
    expect(active?.kind).toBe('info');
    expect(active?.duration).toBe(3000);
  });

  it('showToast 支持自定义 kind 和 duration', () => {
    showToast({ message: '在工作区内找不到文件', kind: 'warn', duration: 4000 });
    const active = useToastStore.getState().active;
    expect(active?.message).toBe('在工作区内找不到文件');
    expect(active?.kind).toBe('warn');
    expect(active?.duration).toBe(4000);
  });

  it('dismiss 清空当前提示', () => {
    showToast('暂存提示');
    expect(useToastStore.getState().active).not.toBeNull();
    useToastStore.getState().dismiss();
    expect(useToastStore.getState().active).toBeNull();
  });

  it('连续多次调用以最新一条为准并递增 id', () => {
    showToast('第一条');
    const id1 = useToastStore.getState().active?.id;
    showToast('第二条');
    const active = useToastStore.getState().active;
    expect(active?.message).toBe('第二条');
    expect(active?.id).toBeGreaterThan(id1!);
  });
});
