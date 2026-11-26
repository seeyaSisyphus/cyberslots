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

import { makeTestRaceViewModel } from '@test/raceViewModelFixture';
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
    const race = makeTestRaceViewModel(
      {
        id: 'race-judge-1',
        prompt: '裁判决策测试',
        stage: 'judging',
        preJudgeMode: 'suggest',
        roles: {
          racerA: { engine: 'codex' },
          racerB: { engine: 'kimi' },
          preJudge: { engine: 'codex', modelId: 'deepseek-flash' },
        },
        sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
        artifacts: { planA: '1', planB: '1' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      {
        includeBodies: false,
        sessionStatuses: { preJudge: 'running' },
        activities: { preJudge: '正在评审方案' },
      },
    );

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
    const race = makeTestRaceViewModel(
      {
        id: 'race-judge-2',
        prompt: '定稿窗口测试',
        stage: 'judging',
        preJudgeMode: 'suggest',
        roles: {
          racerA: { engine: 'codex' },
          racerB: { engine: 'kimi' },
          preJudge: { engine: 'codex', modelId: 'deepseek-flash' },
        },
        sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
        artifacts: { planA: '1', planB: '1' },
        finalPlan: 'plan',
        finalPlanVersion: 1,
        adopt: { strategy: 'adoptA' },
        preJudgeRecommendation: { strategy: 'adoptA', summary: 'A 更稳', detail: 'detail' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      { includeBodies: false },
    );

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
    const race = makeTestRaceViewModel(
      {
        id: 'race-judge-3',
        prompt: '出方案窗口测试',
        stage: 'judging',
        preJudgeMode: 'suggest',
        roles: {
          racerA: { engine: 'codex' },
          racerB: { engine: 'kimi' },
          preJudge: { engine: 'codex', modelId: 'deepseek-flash' },
        },
        sessions: { racerA: 'sa', racerB: 'sb', preJudge: 'sp' },
        artifacts: { planA: '1', planB: '1' },
        adopt: { strategy: 'adoptA' },
        preJudgeRecommendation: { strategy: 'adoptA', summary: 'A 更稳', detail: 'detail' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      { includeBodies: false },
    );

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
    const baseRace = makeTestRaceViewModel(
      {
        id: 'race-judge-4',
        prompt: '主按钮切换测试',
        stage: 'judging',
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
        sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
        artifacts: { planA: '1', planB: '1' },
        finalPlan: 'plan',
        finalPlanVersion: 1,
        adopt: { strategy: 'preferA' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      { includeBodies: false },
    );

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

  it('重跑规划走原地 3s 武装确认（不弹 ConfirmDialog）；预设选手被剔除时顶部显示 1 行中性提示', async () => {
    vi.useFakeTimers();
    const restartRacePlanning = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ restartRacePlanning });

    const adoptRace = makeTestRaceViewModel(
      {
        id: 'race-judge-5',
        prompt: '重跑规划与回退横幅测试',
        stage: 'judging',
        preJudgeMode: 'designate',
        designateStrategy: 'adoptA',
        eliminated: ['racerA'],
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, racerC: { engine: 'opencode' }, judge: { engine: 'codex' } },
        sessions: { racerA: 'sa', racerB: 'sb', racerC: 'sc' },
        artifacts: { planB: '1', planC: '1' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      { includeBodies: false },
    );

    await act(async () => {
      root.render(<RaceDecisionCard race={adoptRace} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    expect(container.textContent).toContain('赛前指定的选手已被剔除，请手动选择采纳策略');
    const banner = container.querySelector('.bg-bg-input');
    expect(banner?.textContent).toContain('赛前指定的选手已被剔除');

    const findRestartBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('重跑规划') || b.textContent?.includes('确认重跑规划'),
      )!;

    await act(async () => {
      findRestartBtn().click();
    });
    expect(restartRacePlanning).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(findRestartBtn().textContent).toContain('确认重跑规划？');

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(findRestartBtn().textContent).toContain('重跑规划');

    await act(async () => {
      findRestartBtn().click();
    });
    await act(async () => {
      findRestartBtn().click();
    });
    expect(restartRacePlanning).toHaveBeenCalledWith('race-judge-5');
    vi.useRealTimers();
  });

  it('裁判出方案窗口在 suggest 模式下提供单行「重选策略」入口并触发 revokeRaceAdopt（不播流式等待卡）', async () => {
    const revokeRaceAdopt = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ revokeRaceAdopt });
    const workingRace = makeTestRaceViewModel(
      {
        id: 'race-judge-working',
        prompt: 'Working revoke test',
        stage: 'judging',
        preJudgeMode: 'suggest',
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
        sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
        artifacts: { planA: '1', planB: '1' },
        adopt: { strategy: 'preferB' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      { includeBodies: false },
    );

    await act(async () => {
      root.render(<RaceDecisionCard race={workingRace} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    expect(container.textContent).not.toContain('裁判出方案中');
    const revokeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重选策略'),
    );
    expect(revokeBtn).not.toBeUndefined();
    await act(async () => {
      revokeBtn!.click();
    });
    expect(revokeRaceAdopt).toHaveBeenCalledWith('race-judge-working');
  });

  it('R9 P1-1 / R8 P1-2：修订中（awaitingFinalize=false）仍拉取 finalPlan；修订产出不可审计落 race.error 保留旧版时立即解除转圈恢复交互', async () => {
    const reviseRace = vi.fn().mockResolvedValue(true);
    const loadRaceArtifact = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({
      reviseRace,
      loadRaceArtifact,
      raceArtifacts: { 'race-judge-r9:finalPlan': '# v1 最终方案' },
    });
    const baseRace = makeTestRaceViewModel(
      {
        id: 'race-judge-r9',
        prompt: '手机端修订失败恢复测试',
        stage: 'judging',
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
        sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
        artifacts: { planA: '1', planB: '1' },
        finalPlan: '# v1 最终方案',
        finalPlanVersion: 1,
        annotations: ['补充异常边界'],
        revisionPending: true,
        adopt: { strategy: 'adoptA' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      {},
      { includeBodies: false, sessionStatuses: { judge: 'idle' } },
    );
    expect(baseRace.awaitingFinalize).toBe(false);

    await act(async () => {
      root.render(<RaceDecisionCard race={baseRace} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });
    expect(loadRaceArtifact).toHaveBeenCalledWith('race-judge-r9', 'finalPlan');

    // 提交批注进入本地 pendingRevise 转圈态
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      fireTextareaInput(textarea, '再细化回滚步骤');
    });
    const reviseBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('提交批注'),
    )!;
    await act(async () => {
      reviseBtn.click();
    });
    expect(reviseRace).toHaveBeenCalledWith('race-judge-r9', '再细化回滚步骤');
    expect(container.textContent).toContain('裁判修订中');
    expect(container.querySelector('textarea')).toBeNull();

    // 裁判输出不可审计 → 后端仅落 race.error，版本号不变、interrupted=false、judge.status=idle
    const erroredKeepOld = makeTestRaceViewModel(
      {
        id: 'race-judge-r9',
        prompt: '手机端修订失败恢复测试',
        stage: 'judging',
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
        sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
        artifacts: { planA: '1', planB: '1' },
        finalPlan: '# v1 最终方案',
        finalPlanVersion: 1,
        annotations: ['补充异常边界', '再细化回滚步骤'],
        revisionPending: true,
        adopt: { strategy: 'adoptA' },
        interrupted: false,
        error: '裁判修订后的最终方案不可审计，已保留上一版，请重跑裁判或再次批注。',
        createdAt: 1000,
        updatedAt: 2100,
      },
      {},
      { includeBodies: false, sessionStatuses: { judge: 'idle' } },
    );
    await act(async () => {
      root.render(<RaceDecisionCard race={erroredKeepOld} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    expect(container.textContent).not.toContain('裁判修订中');
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.textContent).toContain('定稿并执行');
    expect(container.textContent).toContain('重新出方案');
  });

  it('R10 P1-1：真实 RPC 投影推进（finished → 瞬态 stopped → running → 新版/报错/无错停）下，首次与失败后二次修订绝不被瞬态 stopped 秒清', async () => {
    const loadRaceArtifact = vi.fn().mockResolvedValue(true);
    const makeVm = (
      overrides: Parameters<typeof makeTestRaceViewModel>[0],
      judgeStatus: 'idle' | 'running' | 'error' = 'idle',
    ) =>
      makeTestRaceViewModel(
        {
          id: 'race-judge-r10',
          prompt: '真实投影序列修订测试',
          stage: 'judging',
          roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
          sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
          artifacts: { planA: '1', planB: '1' },
          finalPlan: '# v1 最终方案',
          finalPlanVersion: 1,
          adopt: { strategy: 'adoptA' },
          createdAt: 1000,
          updatedAt: 2000,
          ...overrides,
        },
        {},
        { includeBodies: false, sessionStatuses: { judge: judgeStatus } },
      );

    let currentVm = makeVm({ annotations: [], revisionPending: false }, 'idle');
    expect(currentVm.roleViews.judge?.memberStatus).toBe('finished');

    const reviseRace = vi.fn().mockImplementation(async (_id: string, annotation: string) => {
      // 模拟老桌面/极端空窗：RPC 回传时 revisionPending=true、error 清空，但 judge 短暂仍为 stopped
      currentVm = makeVm(
        { annotations: [annotation], revisionPending: true, error: undefined, interrupted: false },
        'idle',
      );
      expect(currentVm.roleViews.judge?.memberStatus).toBe('stopped');
      root.render(<RaceDecisionCard race={currentVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
      return true;
    });
    useRemoteStore.setState({
      reviseRace,
      loadRaceArtifact,
      raceArtifacts: { 'race-judge-r10:finalPlan': '# v1 最终方案' },
    });

    await act(async () => {
      root.render(<RaceDecisionCard race={currentVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });

    // 1) 首次正常修订：finished → 瞬态 stopped，必须停留在「裁判修订中」而非秒清
    await act(async () => {
      fireTextareaInput(container.querySelector('textarea')!, '第一条批注');
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('提交批注'))!
        .click();
    });
    expect(container.textContent).toContain('裁判修订中');
    expect(container.querySelector('textarea')).toBeNull();

    // 2) 裁判真正跑起来 → 随后因不可审计落 race.error 保留旧版 → 必须解除转圈
    await act(async () => {
      currentVm = makeVm({ annotations: ['第一条批注'], revisionPending: true }, 'running');
      root.render(<RaceDecisionCard race={currentVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });
    expect(container.textContent).toContain('裁判修订中');

    await act(async () => {
      currentVm = makeVm(
        {
          annotations: ['第一条批注'],
          revisionPending: true,
          error: '裁判修订后的最终方案不可审计，已保留上一版',
          interrupted: false,
        },
        'idle',
      );
      root.render(<RaceDecisionCard race={currentVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });
    expect(container.textContent).not.toContain('裁判修订中');
    expect(container.querySelector('textarea')).not.toBeNull();

    // 3) 失败后用户直接提交第 2 次批注（error 变 undefined 且 judge 仍瞬态 stopped）→ 必须进入并保持「裁判修订中」
    await act(async () => {
      fireTextareaInput(container.querySelector('textarea')!, '第二条批注');
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button'))
        .find((b) => b.textContent?.includes('提交批注'))!
        .click();
    });
    expect(container.textContent).toContain('裁判修订中');

    // 4) 观测到 running 后若外部无错停下（running → stopped 且无 error/interrupted）→ 同样可靠解除转圈
    await act(async () => {
      currentVm = makeVm({ annotations: ['第一条批注', '第二条批注'], revisionPending: true }, 'running');
      root.render(<RaceDecisionCard race={currentVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });
    expect(container.textContent).toContain('裁判修订中');

    await act(async () => {
      currentVm = makeVm({ annotations: ['第一条批注', '第二条批注'], revisionPending: true }, 'idle');
      root.render(<RaceDecisionCard race={currentVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
    });
    expect(container.textContent).not.toContain('裁判修订中');
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it('R11 P1-2：judge 已处 error、WS 先到同文案 race.error 或 RPC 在途期间 WS 已推进 finalPlanVersion+1 时，绝不永久锁死在转圈态', async () => {
    const loadRaceArtifact = vi.fn().mockResolvedValue(true);
    const makeVm = (
      overrides: Parameters<typeof makeTestRaceViewModel>[0],
      judgeStatus: 'idle' | 'running' | 'error' = 'idle',
    ) =>
      makeTestRaceViewModel(
        {
          id: 'race-judge-r11',
          prompt: 'R11 P1-2 防死锁测试',
          stage: 'judging',
          roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' } },
          sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
          artifacts: { planA: '1', planB: '1' },
          finalPlan: '# v1',
          finalPlanVersion: 1,
          adopt: { strategy: 'adoptA' },
          createdAt: 1000,
          updatedAt: 2000,
          ...overrides,
        },
        {},
        { includeBodies: false, sessionStatuses: { judge: judgeStatus } },
      );

    // 路径 A1：提交前裁判已是 status='error' 且 RPC 返回后状态未变 → 不锁死转圈
    {
      const errJudgeVm = makeVm({ annotations: [] }, 'error');
      const reviseRace = vi.fn().mockResolvedValue(true);
      useRemoteStore.setState({
        reviseRace,
        loadRaceArtifact,
        raceViewModels: { 'race-judge-r11': errJudgeVm },
        raceArtifacts: { 'race-judge-r11:finalPlan': '# v1' },
      });
      await act(async () => {
        root.render(<RaceDecisionCard race={errJudgeVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
      });
      await act(async () => {
        fireTextareaInput(container.querySelector('textarea')!, '重试批注 A1');
      });
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent?.includes('提交批注'))!
          .click();
      });
      expect(container.textContent).not.toContain('裁判修订中');
      expect(container.querySelector('textarea')).not.toBeNull();
    }

    // 路径 A2：WS 先于 RPC 回执送达同文案 race.error（store 保持该 error）→ 不锁死转圈
    {
      const sameErr = '裁判修订后的最终方案不可审计，已保留上一版';
      const errVm = makeVm({ annotations: ['旧批注'], revisionPending: true, error: sameErr }, 'idle');
      const reviseRace = vi.fn().mockResolvedValue(true);
      useRemoteStore.setState({
        reviseRace,
        loadRaceArtifact,
        raceViewModels: { 'race-judge-r11': errVm },
        raceArtifacts: { 'race-judge-r11:finalPlan': '# v1' },
      });
      await act(async () => {
        root.render(<RaceDecisionCard race={errVm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
      });
      await act(async () => {
        fireTextareaInput(container.querySelector('textarea')!, '二次批注 A2');
      });
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent?.includes('提交批注'))!
          .click();
      });
      expect(container.textContent).not.toContain('裁判修订中');
      expect(container.querySelector('textarea')).not.toBeNull();
    }

    // 路径 B：await reviseRace 期间 WS 先送达 finalPlanVersion=2（finished），随后 RPC 返回 true → 清草稿且绝不进入转圈
    {
      const v1Vm = makeVm({ annotations: [], revisionPending: false }, 'idle');
      const v2Vm = makeVm({ finalPlan: '# v2', finalPlanVersion: 2, annotations: ['批注 B'], revisionPending: false }, 'idle');
      let resolveRpc!: (ok: boolean) => void;
      const reviseRace = vi.fn().mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveRpc = resolve;
          }),
      );
      useRemoteStore.setState({
        reviseRace,
        loadRaceArtifact,
        raceViewModels: { 'race-judge-r11': v1Vm },
        raceArtifacts: { 'race-judge-r11:finalPlan': '# v1' },
      });
      await act(async () => {
        root.render(<RaceDecisionCard race={v1Vm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
      });
      await act(async () => {
        fireTextareaInput(container.querySelector('textarea')!, '批注 B');
      });
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent?.includes('提交批注'))!
          .click();
      });

      // WS 在 RPC 返回前先送达 v2
      await act(async () => {
        useRemoteStore.setState({
          raceViewModels: { 'race-judge-r11': v2Vm },
          raceArtifacts: { 'race-judge-r11:finalPlan': '# v2' },
        });
        root.render(<RaceDecisionCard race={v2Vm} onViewArtifact={vi.fn()} onTune={vi.fn()} />);
      });

      // 迟到 RPC 返回 true → 不得把已到达的 v2 锁进转圈态
      await act(async () => {
        resolveRpc(true);
      });
      expect(container.textContent).not.toContain('裁判修订中');
      expect(container.querySelector('textarea')).not.toBeNull();
      expect(container.textContent).toContain('v2');
    }
  });
});
