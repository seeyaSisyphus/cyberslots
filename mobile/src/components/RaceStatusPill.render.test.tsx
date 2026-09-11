// @vitest-environment jsdom
/**
 * MobileRaceStatusPill 移动端 Rail 行条测试：
 * - 赛马图标圆片挂载行星公转 loading 动效（circle[r="14"] + .engine-orbit-ring）；
 * - 去除小黄点；
 * - 任务标题优先展示，右侧呈现当前环节名（无“赛马 · ”前缀）；
 * - 展开角色列表中已完成角色显示“已冲线 🏁”。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';
import MobileRaceStatusPill from './RaceStatusPill';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };
globalTarget.ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

function makeRace(overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id: 'race-pill-1',
    prompt: '通读代码并设计架构',
    stage: 'planning',
    repairRound: 0,
    roles: {
      racerA: { engine: 'codex' },
      racerB: { engine: 'kimi' },
      judge: { engine: 'codex' },
    },
    sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
    roleViews: {
      racerA: { active: false, finished: true, status: 'idle' },
      racerB: { active: false, finished: true, status: 'idle' },
      judge: { active: true, finished: false, status: 'running' },
    },
    artifacts: { planA: true, planB: true },
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    interrupted: false,
    parentSessionId: 'sess-host',
    stageAt: Date.now() - 60_000,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('MobileRaceStatusPill · Rail 行条行星 Loading 与排版重构测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('Rail 行条：赛马图标挂载行星loading效果、无独立小黄点、标题优先展示、环节名在右侧且无“赛马 · ”前缀', async () => {
    const race = makeRace({ stage: 'planning', prompt: '通读代码并设计架构' });
    useRemoteStore.setState({
      races: [race],
    });

    await act(async () => {
      root.render(<MobileRaceStatusPill sessionId="sess-host" />);
    });

    const text = container.textContent ?? '';

    // 1. 标题优先展示
    expect(text).toContain('通读代码并设计架构');

    // 2. 右侧展示环节名“双规划”，不带“赛马 · ”废话前缀
    expect(text).toContain('双规划');
    expect(text).not.toContain('赛马 · ');

    // 3. 赛马图标带有引力星轨圆环（r="14"）与 .engine-orbit-ring 公转群
    const orbit = container.querySelector('circle[r="14"]');
    expect(orbit).not.toBeNull();
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).not.toBeNull();

    // 4. 主行内无独立 7x7 状态小圆点
    const dots = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.style.width === '7px' && el.style.height === '7px',
    );
    expect(dots.length).toBe(0);

    // 5. 展开角色列表后，已完成的角色展示“已冲线 🏁”
    const toggleBtn = container.querySelector('button');
    await act(async () => {
      toggleBtn?.click();
    });
    expect(container.textContent).toContain('已冲线 🏁');
  });
});
