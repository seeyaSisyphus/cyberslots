// @vitest-environment jsdom
/**
 * RaceDecisionCard 测试：
 * - AI 初审评审中（preJudgeReviewing）等待卡渲染；
 * - 其内嵌的 BrandSpinner loading 图标 fill 为主题色 var(--accent)。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';
import RaceDecisionCard from './RaceDecisionCard';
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

describe('RaceDecisionCard · AI初审评审中 Loading 颜色测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      raceMessages: {},
      loadRaceMessages: vi.fn().mockResolvedValue(undefined),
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

  it('AI 初审评审中：WaitingCard 的 loading 图标 fill 必须为主题色 var(--accent)', async () => {
    const race: RemoteRaceGroup = {
      id: 'race-judge-1',
      prompt: '裁判决策测试',
      stage: 'judging',
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
        preJudge: { engine: 'codex', modelId: 'deepseek-flash' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
      roleViews: {
        preJudge: { active: true, finished: false, status: 'running', activity: '正在评审方案' },
      },
      artifacts: { planA: true, planB: true },
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: true,
      maxRepairRounds: 3,
      interrupted: false,
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceDecisionCard race={race} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    expect(container.textContent).toContain('AI 初审评审中…');

    // 查找 BrandSpinner svg，断言其 fill 为主题色 var(--accent)
    const spinnerSvg = container.querySelector('svg[aria-label="loading"]');
    expect(spinnerSvg).not.toBeNull();
    expect(spinnerSvg?.getAttribute('fill')).toBe('var(--accent)');
  });
});
