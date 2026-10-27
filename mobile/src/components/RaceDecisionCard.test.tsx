// @vitest-environment jsdom
/**
 * RaceDecisionCard 测试（2026-10-27 用户裁决后的口径）：
 * - AI 初审评审中：决策卡**不再**渲染顶部等待卡（执行过程由 preJudge 角色卡承载），
 *   也不得再自行 2s 轮询 preJudge 消息（同一会话两处播 = 重复）；
 * - 定稿评审窗口：初审意见横幅常驻，详情按钮透传 preJudgeDetail；
 * - 出方案等待窗口：同样只保留初审横幅，不再叠「裁判出方案中…」等待卡。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';
import RaceDecisionCard from './RaceDecisionCard';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

function fireTextareaInput(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}
describe('RaceDecisionCard · 初审执行过程去重与关口横幅', () => {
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

  it('AI 初审评审中：决策卡不渲染顶部等待卡，也不再轮询 preJudge 消息', async () => {
    const loadRaceMessages = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ raceMessages: {}, loadRaceMessages });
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

    // 顶部等待卡与它的流式预览都退场（执行过程唯一真源 = preJudge 角色卡）。
    expect(container.textContent).not.toContain('AI 初审评审中');
    expect(container.textContent).not.toContain('正在评审方案');
    expect(container.querySelector('svg[aria-label="loading"]')).toBeNull();
    // 决策卡不再自行拉取 preJudge 消息（避免与角色卡/抽屉重复轮询同一会话）。
    expect(loadRaceMessages).not.toHaveBeenCalled();
  });

  // 2026-09-30 用户报障「回看看不到初审意见」：定稿评审窗口（采纳已发生）
  // 此前整块没有初审意见入口，auto 自动采纳后用户再也看不到它。
  it('定稿评审窗口：初审意见横幅外提至方案卡上方，整条点击透传 preJudgeDetail', async () => {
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
    const bannerBtn = container.querySelector<HTMLButtonElement>('button[aria-label="初审详情"]');
    expect(bannerBtn).not.toBeNull();
    // 初审推荐条已外提至方案卡兄弟节点，不再嵌在方案卡内部、也不再叠一层独立「详情」小框
    const planTitle = Array.from(container.querySelectorAll('span')).find((s) => s.textContent === '最终方案');
    const planCard = planTitle?.closest('div.rounded-2xl');
    expect(planCard).not.toBeNull();
    expect(planCard?.contains(bannerBtn!)).toBe(false);
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === '详情')).toBe(false);

    await act(async () => {
      bannerBtn?.click();
    });
    expect(onViewArtifact).toHaveBeenCalledWith('preJudgeDetail', '初审详情');
  });

  // 出方案等待窗口（已采纳、最终方案未出）同样必须有初审入口 —— 桌面 Working
  // 窗口同口径；执行过程由「裁判」角色卡承载，不再叠顶部等待卡。
  it('出方案等待窗口：初审意见横幅常驻，且不渲染「裁判出方案中」等待卡', async () => {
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
    expect(container.textContent).not.toContain('裁判出方案中');
  });

  it('定稿评审窗口：批注框常驻，主按钮随输入在「定稿并执行」与「提交批注」间单槽切换', async () => {
    const reviseRace = vi.fn().mockResolvedValue(true);
    const finalizeRace = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({
      reviseRace,
      finalizeRace,
      loadRaceArtifact: vi.fn().mockResolvedValue(true),
      raceArtifacts: { 'race-judge-4:finalPlan': '# 一、最终方案\n正文内容' },
    });
    const baseRace: RemoteRaceGroup = {
      id: 'race-judge-4',
      prompt: '主按钮切换测试',
      stage: 'judging',
      repairRound: 0,
      roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
      roleViews: {},
      artifacts: { planA: true, planB: true },
      finalPlanVersion: 1,
      hasFinalPlan: true,
      awaitingDecision: false,
      awaitingFinalize: true,
      preJudgeReviewing: false,
      adoptStrategy: 'preferA',
      maxRepairRounds: 3,
      interrupted: false,
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceDecisionCard race={baseRace} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    // 1. 默认常驻批注框；空输入与纯空白输入下仅展示「定稿并执行」，不存在并排「提交批注」按钮
    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(container.textContent).toContain('定稿并执行');
    expect(container.textContent).not.toContain('提交批注');

    await act(async () => {
      fireTextareaInput(textarea!, '   ');
    });
    expect(container.textContent).toContain('定稿并执行');
    expect(container.textContent).not.toContain('提交批注');

    const finalizeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('定稿并执行'),
    );
    await act(async () => {
      finalizeBtn?.click();
    });
    expect(finalizeRace).toHaveBeenCalledWith('race-judge-4');
    expect(reviseRace).not.toHaveBeenCalled();

    // 2. 输入有效批注后主按钮就地切换为「提交批注」，清空后立即恢复「定稿并执行」
    await act(async () => {
      fireTextareaInput(textarea!, '把侧栏宽度改成可拖拽');
    });
    expect(container.textContent).toContain('提交批注');
    expect(container.textContent).not.toContain('定稿并执行');

    await act(async () => {
      fireTextareaInput(textarea!, '');
    });
    expect(container.textContent).toContain('定稿并执行');
    expect(container.textContent).not.toContain('提交批注');

    // 3. 提交批注触发 reviseRace 并进入修订等待态，新版本到达后恢复常驻批注框与「定稿并执行」
    await act(async () => {
      fireTextareaInput(textarea!, '  补充暗色对比度校验  ');
    });
    const reviseBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('提交批注'),
    );
    await act(async () => {
      reviseBtn?.click();
    });
    expect(reviseRace).toHaveBeenCalledWith('race-judge-4', '补充暗色对比度校验');
    expect(container.textContent).toContain('裁判修订中');

    await act(async () => {
      root.render(
        <RaceDecisionCard
          race={{ ...baseRace, finalPlanVersion: 2 }}
          onViewArtifact={vi.fn()}
          onTune={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.textContent).toContain('定稿并执行');
  });
});
