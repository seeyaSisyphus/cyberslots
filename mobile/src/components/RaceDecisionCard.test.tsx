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



const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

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

  // 2026-09-30 用户报障「回看看不到初审意见」：定稿评审窗口（采纳已发生）
  // 此前整块没有初审意见入口，auto 自动采纳后用户再也看不到它。
  it('定稿评审窗口：初审意见横幅常驻，详情按钮透传 preJudgeDetail', async () => {
    const onViewArtifact = vi.fn();
    useRemoteStore.setState({ loadRaceArtifact: vi.fn().mockResolvedValue(false) });
    const race: RemoteRaceGroup = {
      id: 'race-judge-2',
      prompt: '定稿窗口测试',
      stage: 'judging',
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
        preJudge: { engine: 'codex', modelId: 'deepseek-flash' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
      roleViews: {},
      artifacts: { planA: true, planB: true },
      finalPlanVersion: 1,
      hasFinalPlan: true,
      awaitingDecision: false,
      awaitingFinalize: true,
      preJudgeReviewing: false,
      adoptStrategy: 'adoptA',
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A 更稳' },
      maxRepairRounds: 3,
      interrupted: false,
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceDecisionCard race={race} onViewArtifact={onViewArtifact} onTune={vi.fn()} />);
    });

    expect(container.textContent).toContain('AI 初审推荐');
    expect(container.textContent).toContain('A 更稳');
    const detail = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '详情');
    expect(detail).toBeTruthy();
    await act(async () => {
      detail?.click();
    });
    expect(onViewArtifact).toHaveBeenCalledWith('preJudgeDetail', '初审详情');
  });

  // 出方案等待窗口（已采纳、最终方案未出）同样必须有初审入口 —— 桌面 Working
  // 窗口同口径；否则 suggest 采纳后到定稿前又是一段看不到初审的盲区。
  it('出方案等待窗口：初审意见横幅同样常驻', async () => {
    const race: RemoteRaceGroup = {
      id: 'race-judge-3',
      prompt: '出方案窗口测试',
      stage: 'judging',
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
        preJudge: { engine: 'codex', modelId: 'deepseek-flash' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
      roleViews: {},
      artifacts: { planA: true, planB: true },
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      adoptStrategy: 'adoptA',
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A 更稳' },
      maxRepairRounds: 3,
      interrupted: false,
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceDecisionCard race={race} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    expect(container.textContent).toContain('A 更稳');
    expect(container.textContent).toContain('裁判出方案中…');
  });
});
