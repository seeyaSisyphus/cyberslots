/**
 * @vitest-environment jsdom
 *
 * SubagentLivenessChip（手机端）：存活微标的计时口径。
 *  · 读数 = 投影下发的 `idleMs` + 本端自收帧起的本地流逝（不裸减桌面时钟，契约 44）；
 *  · 新帧（`idleMs`/`phase` 变化）重置起算点；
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

  it('★ 读数 = 投影 idleMs + 本地流逝；与本机绝对时钟无关', () => {
    const { host } = mount({ idleMs: 12_000, phase: 'model' });
    expect(host.textContent).toBe('等待模型 · 12s');
    act(() => void vi.advanceTimersByTime(5_000));
    expect(host.textContent).toBe('等待模型 · 17s');
  });

  it('★ 新帧重置起算点（idleMs 变小 = 子代理又写入了）', () => {
    const { host, rerender } = mount({ idleMs: 60_000, phase: 'model' });
    act(() => void vi.advanceTimersByTime(30_000));
    expect(host.textContent).toBe('等待模型 · 1m 30s');
    rerender({ idleMs: 2_000, phase: 'tool', tool: 'bash' });
    expect(host.textContent).toBe('执行工具 · 2s');
  });

  it('★ 过阈值改写为「已静默」；只陈述事实（无新增徽标 / 无死亡措辞）', () => {
    const { host } = mount({ idleMs: SUBAGENT_QUIET_AFTER_MS - 2_000, phase: 'model' });
    expect(host.textContent).toContain('等待模型');
    act(() => void vi.advanceTimersByTime(3_000));
    expect(host.textContent).toContain('已静默');
    expect(host.textContent).not.toContain('等待模型');
    expect(host.textContent).not.toMatch(/死|失败|卡死/);
  });

  it('卸载后定时器被清理', () => {
    const { host } = mount({ idleMs: 0, phase: 'starting' });
    expect(host.textContent).toBe('启动中 · 0s');
    expect(vi.getTimerCount()).toBe(1);
    for (const root of roots.splice(0)) act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
  });
});
