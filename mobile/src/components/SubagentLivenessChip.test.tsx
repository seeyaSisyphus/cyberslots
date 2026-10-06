/**
 * @vitest-environment jsdom
 *
 * SubagentLivenessChip（手机端）：存活微标的计时口径。
 *  · 读数 = 投影下发的 `idleMs` + 本端自收帧起的本地流逝（不裸减桌面时钟，契约 44）；
 *  · 新帧（`idleMs` 变化）重置起算点；
 *  · 超过静默阈值改写「已静默」，且仍只陈述事实。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { SubagentLivenessChip } from './SubagentLivenessChip';
import { useI18nStore } from '../i18n';
import { SUBAGENT_QUIET_AFTER_MS, type RemoteSubagentActivity } from '@shared/subagentLiveness';

const roots: Root[] = [];

function mount(activity: RemoteSubagentActivity): { host: HTMLElement; rerender: (a: RemoteSubagentActivity) => void } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(<SubagentLivenessChip activity={activity} />));
  return { host, rerender: (a) => act(() => root.render(<SubagentLivenessChip activity={a} />)) };
}

describe('SubagentLivenessChip（手机端）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.getState().setLocale('zh');
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('★ 活跃期不显示任何字（距最后写入 N 秒只是当前步骤耗时，不是信号）', () => {
    const { host } = mount({ idleMs: 12_000 });
    expect(host.textContent).toBe('');
    act(() => void vi.advanceTimersByTime(5_000));
    expect(host.textContent).toBe('');
  });

  it('★ 读数 = 投影 idleMs + 本地流逝：过阈值才出现「已静默 N」，与本机绝对时钟无关', () => {
    const { host } = mount({ idleMs: SUBAGENT_QUIET_AFTER_MS - 2_000 });
    expect(host.textContent).toBe('');
    act(() => void vi.advanceTimersByTime(3_000));
    expect(host.textContent).toBe('已静默 5m 1s');
    expect(host.textContent).not.toMatch(/死|失败|卡死/);
  });

  it('★ 新帧重置起算点（idleMs 变小 = 子代理又写入了）→ 静默文字消失', () => {
    const { host, rerender } = mount({ idleMs: SUBAGENT_QUIET_AFTER_MS + 1_000 });
    expect(host.textContent).toContain('已静默');
    rerender({ idleMs: 2_000 });
    expect(host.textContent).toBe('');
  });

  it('卸载后定时器被清理', () => {
    mount({ idleMs: 0 });
    expect(vi.getTimerCount()).toBe(1);
    for (const root of roots.splice(0)) act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});
