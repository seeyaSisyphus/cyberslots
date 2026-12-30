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

  it('点击查看完整赛马会调用 openRace，点击战报会调用 openBattleReport', async () => {
    const prevOpenRace = useRaceStore.getState().openRace;
    const prevOpenReport = useRaceStore.getState().openBattleReport;
    const openSpy = vi.fn();
    const reportSpy = vi.fn();
    useRaceStore.setState({ openRace: openSpy, openBattleReport: reportSpy });
    try {
      const host = await render(raceResultMsg({ raceId: 'race-jump-99' }));
      const reportBtn = host.querySelector('[data-testid="race-result-battle-report-btn"]') as HTMLButtonElement | null;
      expect(reportBtn).not.toBeNull();
      await act(async () => {
        reportBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(reportSpy).toHaveBeenCalledWith('race-jump-99');

      const btns = Array.from(host.querySelectorAll('button'));
      const fullBtn = btns.find((b) => b.textContent?.includes('查看完整赛马'));
      expect(fullBtn).toBeDefined();
      await act(async () => {
        fullBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(openSpy).toHaveBeenCalledWith('race-jump-99');
    } finally {
      act(() => {
        useRaceStore.setState({ openRace: prevOpenRace, openBattleReport: prevOpenReport });
      });
    }
  });

  it('赛马图标、标题、版本、状态徽标、交接标签与查看按钮共用 h-5 整数行盒且无 emoji/py-0.5 漂移', async () => {
    const host = await render({
      kind: 'race_result',
      id: 'm-race-align-1',
      turnId: 2,
      text: '仅出方案',
      createdAt: 2000,
      handoff: {
        handoffId: 'handoff:race-align-1',
        status: 'pending',
        revision: 1,
        lastConsumedRevision: 0,
      },
      raceResult: {
        raceId: 'race-align-1',
        prompt: '排查问题',
        finalPlan: '# 方案',
        version: 1,
        delivered: true,
        auditPassed: false,
        auditStatus: 'not_run',
        deliveryKind: 'plan',
        repairRound: 0,
      },
    });
    const card = host.querySelector('[data-race-result-card]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.textContent).not.toContain('🏇');
    expect(card.querySelector('svg')).not.toBeNull();
    const children = [...card.children] as HTMLElement[];
    expect(children).toHaveLength(7);
    for (const el of children) {
      expect(el.classList.contains('h-5')).toBe(true);
      expect(el.classList.contains('items-center')).toBe(true);
      expect(el.classList.contains('py-0.5')).toBe(false);
    }
    // 版本徽标去边框轻底衬（UI 公理 D2），状态徽标与交接标签统一 10.5px。
    expect(children[2]?.classList.contains('border')).toBe(false);
    expect(children[3]?.classList.contains('text-[10.5px]')).toBe(true);
    expect(children[4]?.classList.contains('text-[10.5px]')).toBe(true);
  });
});
