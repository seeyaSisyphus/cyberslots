// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import * as clipboard from '../../lib/clipboard';
import * as svgExport from '../../lib/svgExport';
import * as toastStore from '../../store/toastStore';
import { useRaceStore } from '../../store/raceStore';
import {
  readUiPreference,
  resetUiPreferenceStoreForTest,
  writeUiPreference,
} from '../../store/uiPreferenceStore';
import BattleReportThumbnail from './BattleReportThumbnail';
import RaceBattleReportModal, { RaceBattleReportModalHost } from './RaceBattleReportModal';
import RaceStatsCard from './RaceStatsCard';

function makeDoneRace(): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 3, revision: 2 },
    id: 'modal-race-1',
    mode: 'full',
    prompt: '重构多模型状态同步 /home/user/repo/src/sync.ts',
    stage: 'done',
    circuitRank: 5,
    fillRank: 6,
    stageClock: { running: false, elapsedMs: 0, clockId: 'modal-race-1:done' },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    preJudgeMode: 'suggest',
    adoptStrategy: 'preferA',
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true, rebuttalB: true },
    finalPlanVersion: 1,
    hasFinalPlan: true,
    audit: { passed: true, issues: [], hasBody: true },
    repairRound: 1,
    maxRepairRounds: 5,
    repairHistory: [
      {
        round: 1,
        trigger: { passed: false, issues: ['缺少并发锁保护', '错误未回收临时文件'] },
        decision: 'accept_all',
        outcome: { passed: true, issues: [] },
        startedAt: 1000,
        endedAt: 2000,
      },
    ],
    roles: {
      racerA: { engine: 'claude', modelId: 'anthropic/claude-opus-4-6', effort: 'high' },
      racerB: { engine: 'codex', modelId: 'gpt-5.4', effort: 'high' },
      judge: { engine: 'claude', modelId: 'opus' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {},
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: 'done:modal-race-1',
    stats: {
      planning: { durationMs: 65_000, inputTokens: 32_000, outputTokens: 4_500, costUsd: 0.25 },
      building: { durationMs: 90_000, inputTokens: 54_000, outputTokens: 6_000, costUsd: 0.31 },
    },
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少失败回退逻辑。',
        rebuttalB: '## ⚔ 反驳\n- 选手 A 未覆盖断连重发场景。',
      },
      finalPlan:
        '## 二、设计溯源\n| 设计点 | 来源 | 说明 |\n| --- | --- | --- |\n| 状态同步 | 选手 A | 主体 |\n| 错误兜底 | 选手 B | 补充 |\n',
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_300_000,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  resetUiPreferenceStoreForTest();
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  resetUiPreferenceStoreForTest();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('RaceBattleReportModal & entry points', () => {
  it('renders 2-tab Apple-modern UI (image + Markdown), supports optional note & include-plan, and exports PNG/MD', async () => {
    const fakePng = new Blob(['png'], { type: 'image/png' });
    const svgToPngSpy = vi.spyOn(svgExport, 'svgToPngBlob').mockResolvedValue(fakePng);
    const copyImgSpy = vi.spyOn(clipboard, 'copyImageBlob').mockResolvedValue(true);
    const copyTextSpy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const dlSpy = vi.spyOn(svgExport, 'downloadBlob').mockImplementation(() => undefined);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const race = makeDoneRace();
    act(() => {
      root!.render(<RaceBattleReportModal open={false} onClose={() => undefined} race={race} />);
    });
    expect(document.querySelector('[data-testid="battle-report-svg-preview"]')).toBeNull();

    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
    });

    // 默认选中深空钛黑（暗黑竞速转播）+ 竞速转播版式 + 分享图片（无备注框、无长图 Tab）
    expect(document.querySelector('[data-testid="battle-theme-onyx-gold"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-testid="battle-report-note-input"]')).toBeNull();

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.className).toContain('h-[min(94vh,1180px)]');

    const img = document.querySelector<HTMLImageElement>('[data-testid="battle-report-svg-preview"]');
    expect(img).not.toBeNull();
    expect(img?.parentElement?.style.maxWidth).toBe(`${img?.width}px`);
    const decodedSvg = decodeURIComponent(img!.src);
    expect(decodedSvg).not.toContain('/home/user/repo');
    expect(decodedSvg).not.toContain('anthropic/');
    expect(decodedSvg).toContain('方案胜出');
    expect(decodedSvg).not.toContain('P1 · 胜出');
    expect(decodedSvg).not.toMatch(/>(快|省) \d+%</);

    // 切换至典藏奖杯版式，验证两套海报共存且可即时切换
    const editorialBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('典藏奖杯'),
    );
    expect(editorialBtn).toBeDefined();
    act(() => editorialBtn!.click());
    const editorialSvg = decodeURIComponent(
      document.querySelector<HTMLImageElement>('[data-testid="battle-report-svg-preview"]')!.src,
    );
    expect(editorialSvg).toContain('viewBox="0 0 160 152"');
    expect(editorialSvg).toContain('方案胜出');

    const broadcastBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('竞速转播'),
    );
    expect(broadcastBtn).toBeDefined();
    act(() => broadcastBtn!.click());

    // 开启一句话备注
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-toggle-show-note"]')?.click();
    });
    expect(document.querySelector('[data-testid="battle-report-note-input"]')).not.toBeNull();

    // 复制图片 + 保存 PNG
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-copy-btn"]')?.click();
      await Promise.resolve();
    });
    expect(svgToPngSpy).toHaveBeenCalledTimes(1);
    expect(copyImgSpy).toHaveBeenCalledWith(fakePng);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(dlSpy).toHaveBeenCalledTimes(1);

    // 切换至详细报告 (Markdown)，验证全量设计来源 + 可附带最终方案正文
    const mdTab = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('详细报告'));
    expect(mdTab).toBeDefined();
    act(() => mdTab!.click());
    const mdPre = document.querySelector('[data-testid="battle-report-markdown-pre"]');
    expect(mdPre?.textContent).toContain('最终方案设计来源');
    expect(mdPre?.textContent).toContain('Generated by [CyberSlots]');
    expect(mdPre?.textContent).not.toContain('最终方案正文（已脱敏）');

    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-toggle-include-plan"]')?.click();
    });
    expect(mdPre?.textContent).toContain('最终方案正文（已脱敏）');

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-copy-btn"]')?.click();
      await Promise.resolve();
    });
    expect(copyTextSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(dlSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps in-flight PNG export alive on unrelated race ref updates, cancels on close/theme change, handles unsupported clipboard, and guards double-click', async () => {
    let resolveRefUpdate!: (b: Blob) => void;
    let resolveClosePending!: (b: Blob) => void;
    let resolveThemePending!: (b: Blob) => void;
    const refPending = new Promise<Blob>((r) => {
      resolveRefUpdate = r;
    });
    const closePending = new Promise<Blob>((r) => {
      resolveClosePending = r;
    });
    const themePending = new Promise<Blob>((r) => {
      resolveThemePending = r;
    });
    const svgToPngSpy = vi
      .spyOn(svgExport, 'svgToPngBlob')
      .mockReturnValueOnce(refPending)
      .mockReturnValueOnce(closePending)
      .mockReturnValueOnce(themePending)
      .mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(clipboard, 'copyImageBlob').mockResolvedValueOnce(false);
    const dlSpy = vi.spyOn(svgExport, 'downloadBlob').mockImplementation(() => undefined);
    const toastSpy = vi.spyOn(toastStore, 'showToast').mockImplementation(() => '');

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const race = makeDoneRace();

    // 1) 无关 race 对象引用刷新（SVG 内容未变）不得误杀在途导出；同时验证同步连点守卫
    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
    });
    act(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="battle-report-copy-btn"]')!;
      btn.click();
      btn.click();
    });
    expect(svgToPngSpy).toHaveBeenCalledTimes(1);
    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={{ ...race }} />);
    });
    await act(async () => {
      resolveRefUpdate(new Blob(['ok'], { type: 'image/png' }));
      await Promise.resolve();
    });
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'warn' }));
    toastSpy.mockClear();

    // 2) 关闭弹窗必须作废在途导出
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
    });
    act(() => {
      root!.render(<RaceBattleReportModal open={false} onClose={() => undefined} race={race} />);
    });
    await act(async () => {
      resolveClosePending(new Blob(['late'], { type: 'image/png' }));
      await Promise.resolve();
    });
    expect(dlSpy).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();

    // 3) 重新打开：导出期间切换主题必须作废在途旧主题 PNG
    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
    });
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
    });
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-theme-editorial-light"]')?.click();
    });
    await act(async () => {
      resolveThemePending(new Blob(['old-theme'], { type: 'image/png' }));
      await Promise.resolve();
    });
    expect(dlSpy).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();

    // 4) 栅格化失败必须弹 error Toast 且恢复按钮可点
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }));
    expect(document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.disabled).toBe(false);
  });

  it('exposes the battle report trigger inside RaceStatsCard only when exportable and invokes callback', () => {
    const onOpen = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <RaceStatsCard
          race={{ ...makeDoneRace(), stage: 'planning', hasFinalPlan: false, audit: undefined }}
          onOpenBattleReport={onOpen}
        />,
      );
    });
    expect(document.querySelector('[data-testid="race-stats-battle-report-btn"]')).toBeNull();

    act(() => {
      root!.render(<RaceStatsCard race={makeDoneRace()} onOpenBattleReport={onOpen} />);
    });
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="race-stats-battle-report-btn"]');
    expect(btn).not.toBeNull();
    act(() => btn!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('renders BattleReportThumbnail live preview and mounts global RaceBattleReportModalHost via raceStore', () => {
    const onOpen = vi.fn();
    const race = makeDoneRace();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<BattleReportThumbnail race={race} onOpen={onOpen} />);
    });
    const thumbBtn = document.querySelector<HTMLButtonElement>('[data-testid="battle-report-thumbnail"]');
    expect(thumbBtn).not.toBeNull();
    const thumbImg = thumbBtn!.querySelector('img');
    expect(thumbImg?.src).toContain('data:image/svg+xml');
    act(() => thumbBtn!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);

    // 验证全局宿主无需切回 RaceView 即可响应 battleReportRaceId 开关
    const prevRaces = useRaceStore.getState().races;
    const prevId = useRaceStore.getState().battleReportRaceId;
    try {
      act(() => {
        useRaceStore.setState({ races: { ...prevRaces, [race.id]: race }, battleReportRaceId: null });
        root!.render(<RaceBattleReportModalHost />);
      });
      expect(document.querySelector('[data-testid="battle-report-svg-preview"]')).toBeNull();

      act(() => {
        useRaceStore.setState({ battleReportRaceId: race.id });
      });
      expect(document.querySelector('[data-testid="battle-report-svg-preview"]')).not.toBeNull();

      act(() => {
        useRaceStore.getState().closeBattleReport();
      });
      expect(document.querySelector('[data-testid="battle-report-svg-preview"]')).toBeNull();
    } finally {
      act(() => {
        useRaceStore.setState({ races: prevRaces, battleReportRaceId: prevId });
      });
    }
  });

  it('persists battle report preferences via uiPreferenceStore across races and syncs BattleReportThumbnail', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const race1 = makeDoneRace();
    const race2 = { ...makeDoneRace(), id: 'modal-race-2', prompt: '下一场赛马任务' };

    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race1} />);
    });

    // 修改版式、配色、隐藏费用、二维码、Tab 与单场标题/备注
    const editorialBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('典藏奖杯'),
    )!;
    act(() => editorialBtn.click());
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-theme-editorial-light"]')?.click();
      document.querySelector<HTMLButtonElement>('[data-testid="battle-toggle-hide-cost"]')?.click();
      document.querySelector<HTMLButtonElement>('[data-testid="battle-toggle-show-qr"]')?.click();
      document.querySelector<HTMLButtonElement>('[data-testid="battle-toggle-show-note"]')?.click();
    });
    const enBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('English'),
    );
    expect(enBtn).toBeDefined();
    act(() => enBtn!.click());
    const cnyOrMd = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('详细报告'),
    )!;
    act(() => cnyOrMd.click());

    expect(readUiPreference('raceBattleReportPrefs')).toEqual({
      format: 'markdown',
      style: 'editorial',
      theme: 'editorial-light',
      lang: 'en',
      currency: null,
      redactPaths: true,
      hideAuditDetails: false,
      hideCost: true,
      showQr: true,
    });

    // 卸载并打开另一场赛马战报：全局偏好自动沿用，单场备注归零
    act(() => root!.unmount());
    root = createRoot(container);
    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race2} />);
    });
    expect(document.querySelector('[data-testid="battle-report-markdown-pre"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="battle-report-note-input"]')).toBeNull();

    const imgTab = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('分享图片'),
    )!;
    act(() => imgTab.click());
    expect(document.querySelector('[data-testid="battle-theme-editorial-light"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-testid="battle-toggle-hide-cost"]')?.getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('[data-testid="battle-toggle-show-qr"]')?.getAttribute('aria-checked')).toBe('true');
    const reopenedSvg = decodeURIComponent(
      document.querySelector<HTMLImageElement>('[data-testid="battle-report-svg-preview"]')!.src,
    );
    expect(reopenedSvg).toContain('viewBox="0 0 160 152"');

    // 验证迷你海报预览同步反映偏好中心更新
    act(() => {
      root!.render(<BattleReportThumbnail race={race2} onOpen={() => undefined} />);
    });
    const thumbSvgBefore = decodeURIComponent(
      document.querySelector<HTMLImageElement>('[data-testid="battle-report-thumbnail"] img')!.src,
    );
    expect(thumbSvgBefore).toContain('viewBox="0 0 160 152"');

    act(() => {
      writeUiPreference('raceBattleReportPrefs', {
        ...readUiPreference('raceBattleReportPrefs'),
        style: 'broadcast',
      });
    });
    const thumbSvgAfter = decodeURIComponent(
      document.querySelector<HTMLImageElement>('[data-testid="battle-report-thumbnail"] img')!.src,
    );
    expect(thumbSvgAfter).not.toContain('viewBox="0 0 160 152"');
  });

  it('waits for native save dialog before showing saved toast, stays silent on cancel, and locks copy button width', async () => {
    const fakePng = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    vi.spyOn(svgExport, 'svgToPngBlob').mockResolvedValue(fakePng);
    const dlSpy = vi.spyOn(svgExport, 'downloadBlob').mockImplementation(() => undefined);
    const toastSpy = vi.spyOn(toastStore, 'showToast').mockImplementation(() => '');

    type SaveRes = { canceled: boolean; path?: string; error?: string };
    let resolvePending!: (r: SaveRes) => void;
    const saveMock = vi
      .fn()
      .mockReturnValueOnce(new Promise<SaveRes>((r) => { resolvePending = r; }))
      .mockResolvedValueOnce({ canceled: false, path: '/tmp/report.png' })
      .mockResolvedValueOnce({ canceled: false, error: 'ENOSPC' })
      .mockResolvedValueOnce({ canceled: false, path: '/tmp/report.md' });

    const prevCs = window.cyberslots;
    Object.defineProperty(window, 'cyberslots', {
      value: { ...(prevCs ?? {}), raceBattleReportSave: saveMock },
      configurable: true,
      writable: true,
    });

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      const race = makeDoneRace();
      act(() => {
        root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
      });

      // 复制按钮使用 inline-grid 隐形占位层锁宽，避免「复制图片 / 已复制」宽度跳动
      const copyBtn = document.querySelector<HTMLButtonElement>('[data-testid="battle-report-copy-btn"]')!;
      expect(copyBtn.className).toContain('inline-grid');
      const hiddenSizers = copyBtn.querySelectorAll('[aria-hidden="true"].invisible');
      expect(hiddenSizers.length).toBe(2);
      expect(Array.from(hiddenSizers).map((el) => el.textContent)).toEqual(['复制图片', '已复制']);

      // 1) 弹出另存对话框时（Promise 未 resolve）绝不能提前弹「已保存」，且按钮保持禁用
      const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')!;
      await act(async () => {
        saveBtn.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(saveMock).toHaveBeenCalledTimes(1);
      expect(saveMock.mock.calls[0]?.[0]).toMatchObject({ ext: 'png' });
      expect(dlSpy).not.toHaveBeenCalled();
      expect(toastSpy).not.toHaveBeenCalled();
      expect(saveBtn.disabled).toBe(true);

      // 用户点击取消 → 不弹任何提示并恢复按钮
      await act(async () => {
        resolvePending({ canceled: true });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(toastSpy).not.toHaveBeenCalled();
      expect(saveBtn.disabled).toBe(false);

      // 2) 保存成功（含期间背景 SVG 更新）→ 仅在落盘完成后弹 success toast
      await act(async () => {
        saveBtn.click();
        root!.render(<RaceBattleReportModal open onClose={() => undefined} race={{ ...race, prompt: '标题变更' }} />);
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success', message: '已保存高清战报图（PNG）' }));
      toastSpy.mockClear();

      // 3) 写入失败 → 弹 error toast
      await act(async () => {
        saveBtn.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }));
      toastSpy.mockClear();

      // 4) Markdown 导出同样走原生另存对话框
      const mdTab = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('详细报告'))!;
      act(() => mdTab.click());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(saveMock).toHaveBeenCalledTimes(4);
      expect(saveMock.mock.calls[3]?.[0]).toMatchObject({ ext: 'md' });
      expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success', message: '已保存 Markdown 战报' }));
    } finally {
      Object.defineProperty(window, 'cyberslots', {
        value: prevCs,
        configurable: true,
        writable: true,
      });
    }
  });
});
