/**
 * @vitest-environment jsdom
 *
 * 桌面端赛马结果里程碑卡片（RaceResultDivider）渲染测试：
 * - 使用克制轻柔的提问同系底衬（bg-bg-hover/65 + rounded-2xl），与正文区分开；
 * - 展示标题、版本、审计/交付状态、修复轮次与「查看完整赛马」按钮并可触发 openRace。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MessageItem from './MessageItem';
import { useRaceStore } from '../store/raceStore';
import type { UnifiedMessage } from '@shared/types';

const roots: Root[] = [];

function raceResultMsg(overrides: Partial<NonNullable<Extract<UnifiedMessage, { kind: 'user' }>['raceResult']>> = {}): UnifiedMessage {
  return {
    kind: 'user',
    id: 'm-race-1',
    turnId: 1,
    text: '赛马结果汇报',
    createdAt: 1000,
    raceResult: {
      raceId: 'race-desktop-1',
      prompt: '重构状态管理',
      finalPlan: '# 方案正文\n详细内容',
      version: 1,
      delivered: true,
      auditPassed: true,
      repairRound: 2,
      ...overrides,
    },
  };
}

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

describe('MessageItem · 赛马完成结果卡（桌面端）', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('渲染轻柔提问同系背景卡片并展示状态徽标与修复轮次', async () => {
    const host = await render(raceResultMsg());
    const card = host.querySelector('[data-race-result-card]') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card!.className).toContain('bg-bg-hover/65');
    expect(card!.className).toContain('rounded-2xl');
    expect(card!.className).toContain('w-full');
    expect(card!.className).not.toContain('shadow-sm');

    const text = card!.textContent ?? '';
    expect(text).toContain('赛马完成 · 最终方案');
    expect(text).toContain('v1');
    expect(text).toContain('审计通过');
    expect(text).toContain('已交付');
    expect(text).toContain('修复 2 轮');
    expect(text).toContain('查看完整赛马');
    expect(text).not.toContain('详细内容');
  });

  it('点击查看完整赛马会调用 openRace', async () => {
    const prevOpenRace = useRaceStore.getState().openRace;
    const openSpy = vi.fn();
    useRaceStore.setState({ openRace: openSpy });
    try {
      const host = await render(raceResultMsg({ raceId: 'race-jump-99' }));
      const btn = host.querySelector('button');
      expect(btn).not.toBeNull();
      await act(async () => {
        btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(openSpy).toHaveBeenCalledWith('race-jump-99');
    } finally {
      act(() => {
        useRaceStore.setState({ openRace: prevOpenRace });
      });
    }
  });
});
