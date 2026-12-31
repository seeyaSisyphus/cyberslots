// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import { makeTestRaceViewModel } from '@test/raceViewModelFixture';
import { useI18nStore } from '../i18n';
import * as clipboard from '../services/clipboard';
import * as svgExport from '../services/svgExport';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import { useRemoteStore } from '../store/remoteStore';
import {
  readMobileRaceBattleReportPrefs,
  resetMobileUiPreferencesForTest,
  writeMobileRaceBattleReportPrefs,
} from '../store/uiPreferenceStore';
import MobileBattleReportThumbnail from './MobileBattleReportThumbnail';
import { RaceBattleReportSheet, RaceBattleReportSheetHost } from './RaceBattleReportSheet';
import RaceStatsCard from './RaceStatsCard';

function makeDoneVm(id = 'mobile-br-1') {
  return makeTestRaceViewModel(
    {
      id,
      mode: 'full',
      prompt: '重构状态同步 /home/user/repo/sync.ts',
      cwd: '/home/user/repo',
      stage: 'done',
      outcome: 'delivered',
      delivered: true,
      finalPlan: '## 二、设计溯源\n| 设计点 | 来源 | 说明 |\n| --- | --- | --- |\n| 核心同步 | 选手 A | 主干 |\n',
      finalPlanVersion: 1,
      adopt: { strategy: 'preferA' },
      audit: { passed: true, issues: [] },
      artifacts: { planA: 'plan A', planB: 'plan B', rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少锁。' },
      roles: {
        racerA: { engine: 'claude', modelId: 'anthropic/claude-opus-4-6', effort: 'high' },
        racerB: { engine: 'codex', modelId: 'gpt-5.4', effort: 'high' },
        judge: { engine: 'claude', modelId: 'opus' },
        builder: { engine: 'codex', modelId: 'gpt-5.4' },
        auditor: { engine: 'claude', modelId: 'sonnet' },
      },
      sessions: {},
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      stats: {
        planning: { durationMs: 42_000, inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.12 },
        building: { durationMs: 58_000, inputTokens: 20_000, outputTokens: 3_000, costUsd: 0.18 },
      },
      createdAt: 1_735_344_000_000,
      updatedAt: 1_735_344_200_000,
    },
    {},
    { includeBodies: false },
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  localStorage.clear();
  resetMobileUiPreferencesForTest();
  useRaceBattleReportStore.setState({ raceId: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useRaceBattleReportStore.setState({ raceId: null });
  resetMobileUiPreferencesForTest();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('mobile RaceBattleReportSheet & entry points', () => {
  it('lazily fetches missing artifact bodies, persists preferences in shared uiPreferenceStore, preserves showQr, and exports PNG/MD', async () => {
    const fakePng = new Blob(['png'], { type: 'image/png' });
    const svgToPngSpy = vi.spyOn(svgExport, 'svgToPngBlob').mockResolvedValue(fakePng);
    vi.spyOn(svgExport, 'canShareBlobFile').mockReturnValue(true);
    const shareSpy = vi.spyOn(svgExport, 'shareBlobFile').mockResolvedValue('shared');
    const copyImgSpy = vi.spyOn(clipboard, 'copyImageBlob').mockResolvedValue(true);
    const copyTextSpy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const dlSpy = vi.spyOn(svgExport, 'downloadBlob').mockImplementation(() => undefined);
    const loadRaceArtifact = vi.fn(async (raceId: string, kind: string) => {
      const text =
        kind === 'finalPlan'
          ? '## 二、设计溯源\n| 设计点 | 来源 | 说明 |\n| --- | --- | --- |\n| 核心同步 | 选手 A | 主干 |\n'
          : '## ⚔ 反驳\n- 选手 B 缺少锁。';
      useRemoteStore.setState((s) => ({
        raceArtifacts: {
          ...s.raceArtifacts,
          [raceArtifactCacheKey(raceId, kind as 'finalPlan' | 'rebuttalA')]: text,
        },
      }));
      return true;
    });
    const showToast = vi.fn();

    // 预置桌面端已开启 showQr=true：手机端无二维码开关，绝不能将其误覆盖为 false
    writeMobileRaceBattleReportPrefs({
      ...readMobileRaceBattleReportPrefs(),
      showQr: true,
    });

    const race = makeDoneVm();
    useRemoteStore.setState({
      raceArtifacts: {},
      loadRaceArtifact,
      showToast,
    } as never);

    await act(async () => {
      root.render(<RaceBattleReportSheet open onClose={() => undefined} race={race} />);
    });

    expect(loadRaceArtifact).toHaveBeenCalledWith(race.id, 'finalPlan');
    expect(loadRaceArtifact).toHaveBeenCalledWith(race.id, 'rebuttalA');

    const img = document.querySelector<HTMLImageElement>('[data-testid="mobile-battle-report-svg-preview"]');
    expect(img).not.toBeNull();
    const decodedSvg = decodeURIComponent(img!.src);
    expect(decodedSvg).not.toContain('/home/user/repo');
    expect(decodedSvg).not.toContain('anthropic/');

    // 原生分享 PNG 与复制图片
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-report-share-btn"]')?.click();
      await Promise.resolve();
    });
    expect(svgToPngSpy).toHaveBeenCalledTimes(1);
    expect(shareSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-report-copy-btn"]')?.click();
      await Promise.resolve();
    });
    expect(copyImgSpy).toHaveBeenCalledWith(fakePng);

    // 切换版式、配色、隐私与报告 Tab → 写入偏好中心且保留桌面 showQr
    const editorialBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('典藏奖杯'),
    )!;
    act(() => editorialBtn.click());
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-theme-editorial-light"]')?.click();
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-toggle-hide-cost"]')?.click();
    });
    const mdTab = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('详细报告'),
    )!;
    act(() => mdTab.click());

    expect(readMobileRaceBattleReportPrefs()).toEqual({
      format: 'markdown',
      style: 'editorial',
      theme: 'editorial-light',
      lang: null,
      currency: null,
      redactPaths: true,
      hideAuditDetails: false,
      hideCost: true,
      showQr: true,
    });

    const mdPre = document.querySelector('[data-testid="mobile-battle-report-markdown-pre"]');
    expect(mdPre?.textContent).toContain('最终方案设计来源');

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-report-copy-btn"]')?.click();
      await Promise.resolve();
    });
    expect(copyTextSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(dlSpy).toHaveBeenCalledTimes(1);
  });

  it('exposes report button in RaceStatsCard when exportable and syncs MobileBattleReportThumbnail + Host', async () => {
    const race = makeDoneVm('mobile-br-2');
    const prevVms = useRemoteStore.getState().raceViewModels;
    const loadRace = vi.fn(async () => undefined);
    useRemoteStore.setState({
      raceViewModels: { ...prevVms, [race.id]: race },
      loadRace,
    } as never);

    try {
      // 1) RaceStatsCard：不可导出态或已由完赛卡承载缩略预览（hideBattleReport）时不显示；未完赛但已出审计时显示并拉起全局宿主
      const auditPaused = { ...race, stage: 'auditing' as const, delivered: false, hasFinalPlan: true };
      await act(async () => {
        root.render(<RaceStatsCard race={auditPaused} />);
      });
      const statsBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-race-stats-battle-report-btn"]');
      expect(statsBtn).not.toBeNull();
      act(() => statsBtn!.click());
      expect(useRaceBattleReportStore.getState().raceId).toBe(race.id);

      await act(async () => {
        root.render(<RaceStatsCard race={race} hideBattleReport />);
      });
      expect(container.querySelector('[data-testid="mobile-race-stats-battle-report-btn"]')).toBeNull();

      const planningOnly = { ...race, stage: 'planning' as const, hasFinalPlan: false, audit: undefined };
      await act(async () => {
        root.render(<RaceStatsCard race={planningOnly} />);
      });
      expect(container.querySelector('[data-testid="mobile-race-stats-battle-report-btn"]')).toBeNull();

      // 2) MobileBattleReportThumbnail 实时跟随偏好中心更新
      const onOpen = vi.fn();
      await act(async () => {
        root.render(<MobileBattleReportThumbnail race={race} onOpen={onOpen} />);
      });
      const thumbImg = container.querySelector<HTMLImageElement>('[data-testid="mobile-battle-report-thumbnail"] img');
      expect(thumbImg).not.toBeNull();
      expect(decodeURIComponent(thumbImg!.src)).not.toContain('viewBox="0 0 160 152"');

      act(() => {
        writeMobileRaceBattleReportPrefs({
          ...readMobileRaceBattleReportPrefs(),
          style: 'editorial',
        });
      });
      expect(decodeURIComponent(thumbImg!.src)).toContain('viewBox="0 0 160 152"');
      act(() => container.querySelector<HTMLButtonElement>('[data-testid="mobile-battle-report-thumbnail"]')?.click());
      expect(onOpen).toHaveBeenCalledTimes(1);

      // 3) RaceBattleReportSheetHost 响应全局 store 打开/关闭（未缓存 raceId 时触发一次 loadRace）
      useRaceBattleReportStore.setState({ raceId: null });
      await act(async () => {
        root.render(<RaceBattleReportSheetHost />);
      });
      expect(document.querySelector('[data-testid="mobile-battle-report-svg-preview"]')).toBeNull();

      await act(async () => {
        useRaceBattleReportStore.getState().open(race.id);
      });
      expect(document.querySelector('[data-testid="mobile-battle-report-svg-preview"]')).not.toBeNull();
      expect(loadRace).not.toHaveBeenCalled();

      await act(async () => {
        useRaceBattleReportStore.getState().open('missing-race-id');
      });
      expect(loadRace).toHaveBeenCalledWith('missing-race-id');

      await act(async () => {
        useRaceBattleReportStore.getState().close();
      });
      expect(document.querySelector('[data-testid="mobile-battle-report-svg-preview"]')).toBeNull();
    } finally {
      useRemoteStore.setState({ raceViewModels: prevVms });
    }
  });
});
