// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import type { RaceBattleReportPrefs } from '@shared/uiPreferences';
import {
  useRaceBattleReportController,
  type RaceBattleReportController,
} from './useRaceBattleReportController';

function stubRace(id: string, prompt: string): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 1, revision: 1 },
    id,
    mode: 'plan_only',
    prompt,
    stage: 'done',
    circuitRank: 3,
    fillRank: 4,
    stageClock: { running: false, elapsedMs: 0, clockId: `${id}:done` },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true },
    finalPlanVersion: 1,
    hasFinalPlan: true,
    repairRound: 0,
    maxRepairRounds: 3,
    roles: {
      racerA: { engine: 'claude', modelId: 'opus' },
      racerB: { engine: 'codex', modelId: 'gpt-5.4' },
      judge: { engine: 'claude', modelId: 'opus' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {},
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: `done:${id}`,
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少异常回滚逻辑。',
      },
      finalPlan: '# Final Plan\n- Step 1',
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_100_000,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('useRaceBattleReportController', () => {
  it('skips computation when disabled, hydrates late defaults, toggles optional note & final plan, and resets per-race overrides', () => {
    let latest!: RaceBattleReportController;
    function Harness({
      race,
      enabled = true,
      defaultLang = 'zh',
      defaultCurrency = 'usd',
    }: {
      race: RaceViewModel;
      enabled?: boolean;
      defaultLang?: 'zh' | 'en';
      defaultCurrency?: 'usd' | 'cny';
    }): null {
      latest = useRaceBattleReportController({
        race,
        defaultLang,
        defaultCurrency,
        cnyRate: 7.2,
        enabled,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const race1 = stubRace('r1', '设计架构方案一');
    act(() => root!.render(<Harness race={race1} enabled={false} defaultCurrency="usd" />));
    expect(latest.model).toBeNull();
    expect(latest.markdown).toBe('');

    act(() =>
      root!.render(<Harness race={race1} enabled={true} defaultLang="en" defaultCurrency="cny" />),
    );
    expect(latest.format).toBe('image');
    expect(latest.style).toBe('broadcast');
    expect(latest.theme).toBe('onyx-gold');
    expect(latest.reportLang).toBe('en');
    expect(latest.currency).toBe('cny');
    expect(latest.showNote).toBe(false);
    expect(latest.includeFinalPlan).toBe(false);

    act(() => {
      latest.setStyle('editorial');
      latest.setTheme('pure-studio');
      latest.setFormat('markdown');
      latest.setCurrency('usd');
      latest.setShowQr(true);
      latest.setTitleInput('Custom Public Title');
      latest.setShowNote(true);
      latest.setNoteInput('Clean concurrency guard.');
      latest.setIncludeFinalPlan(true);
      latest.setPrivacyFlag('hideCost', true);
    });

    expect(latest.isTitleCustomized).toBe(true);
    expect(latest.model?.note).toBe('Clean concurrency guard.');
    expect(latest.showQr).toBe(true);
    expect(latest.markdown).toContain('# Custom Public Title');
    expect(latest.markdown).toContain('Clean concurrency guard.');
    expect(latest.markdown).toContain('Final Plan (Redacted)');

    act(() => {
      latest.resetTitle();
    });
    expect(latest.isTitleCustomized).toBe(false);

    // 切换 race.id：单场标题、备注与附带正文选项同步归零，全局偏好保留
    act(() => {
      latest.setTitleInput('Temporary');
    });
    const race2 = stubRace('r2', '另一场赛马任务');
    act(() => root!.render(<Harness race={race2} enabled={true} defaultLang="zh" defaultCurrency="cny" />));

    expect(latest.style).toBe('editorial');
    expect(latest.theme).toBe('pure-studio');
    expect(latest.currency).toBe('usd'); // 用户显式覆盖后不被晚到达默认冲掉
    expect(latest.privacy.hideCost).toBe(true);
    expect(latest.isTitleCustomized).toBe(false);
    expect(latest.showNote).toBe(false);
    expect(latest.noteInput).toBe('');
    expect(latest.includeFinalPlan).toBe(false);
    expect(latest.model?.title).toBe('另一场赛马任务');
    expect(latest.model?.note).toBeUndefined();
  });

  it('hydrates initialPrefs, emits onPrefsChange only on user edits without clobbering synchronous updates', () => {
    const onPrefsChange = vi.fn<(prefs: RaceBattleReportPrefs) => void>();
    let latest!: RaceBattleReportController;
    function Harness({ race, defaultLang = 'zh' }: { race: RaceViewModel; defaultLang?: 'zh' | 'en' }): null {
      latest = useRaceBattleReportController({
        race,
        defaultLang,
        defaultCurrency: 'usd',
        cnyRate: 7.2,
        enabled: true,
        initialPrefs: {
          format: 'markdown',
          style: 'editorial',
          theme: 'editorial-light',
          lang: null,
          currency: 'cny',
          redactPaths: false,
          hideAuditDetails: true,
          hideCost: false,
          showQr: true,
        },
        onPrefsChange,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => root!.render(<Harness race={stubRace('r1', '任务一')} defaultLang="zh" />));
    expect(latest.format).toBe('markdown');
    expect(latest.style).toBe('editorial');
    expect(latest.theme).toBe('editorial-light');
    expect(latest.reportLang).toBe('zh');
    expect(latest.currency).toBe('cny');
    expect(latest.privacy).toEqual({ redactPaths: false, hideAuditDetails: true, hideCost: false });
    expect(latest.showQr).toBe(true);
    // 挂载与默认语言变化绝不回写偏好中心
    act(() => root!.render(<Harness race={stubRace('r1', '任务一')} defaultLang="en" />));
    expect(latest.reportLang).toBe('en');
    act(() => root!.render(<Harness race={stubRace('r2', '任务二')} defaultLang="en" />));
    expect(onPrefsChange).not.toHaveBeenCalled();

    // 同一 tick 连续两次修改必须保留两项更新（无 stale closure 覆盖）
    act(() => {
      latest.setTheme('pure-studio');
      latest.setPrivacyFlag('hideCost', true);
    });
    expect(onPrefsChange).toHaveBeenCalledTimes(2);
    expect(onPrefsChange).toHaveBeenLastCalledWith({
      format: 'markdown',
      style: 'editorial',
      theme: 'pure-studio',
      lang: null,
      currency: 'cny',
      redactPaths: false,
      hideAuditDetails: true,
      hideCost: true,
      showQr: true,
    });

    // 单场备注/标题/附带正文不触发全局偏好写入
    onPrefsChange.mockClear();
    act(() => {
      latest.setTitleInput('Once only');
      latest.setShowNote(true);
      latest.setNoteInput('One-off note');
      latest.setIncludeFinalPlan(true);
    });
    expect(onPrefsChange).not.toHaveBeenCalled();
  });
});
