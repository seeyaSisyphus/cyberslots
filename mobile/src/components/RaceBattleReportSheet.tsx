/**
 * RaceBattleReportSheet — 手机端赛马结果战报全屏抽屉（与桌面 RaceBattleReportModal 同源）。
 *
 * 架构与规范：
 *  - 共享状态机：`@shared-ui/hooks/useRaceBattleReportController`（零重复业务逻辑）；
 *  - 共享偏好中心：读写 `cs.ui.raceBattleReport.v1`（`mobile/src/store/uiPreferenceStore`），
 *    不挂载二维码开关（mobile 未引入 `qrcode` 依赖，且绝不覆写桌面已保存的 `showQr`）；
 *  - 按需补齐正文：经现有 `loadRaceArtifact` 并发拉取缺失的 `finalPlan` 与 `rebuttalA/B/C`，
 *    不阻塞首帧海报渲染；
 *  - 移动端原生体验：`Sheet fullHeight portal dismissable={false}` + `useBackIntercept` +
 *    毛玻璃头尾去硬线（契约 1/14/42/54）+ 一体化内嵌分组开关（契约 53）+ Web Share API 系统分享。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  RotateCcw,
  Share2,
  ShieldCheck,
  X,
} from 'lucide-react';

import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import type {
  BattleReportCurrency,
  BattleReportLang,
  BattleReportStyleId,
  BattleReportThemeId,
} from '@shared/raceBattleReport';
import { renderRaceBattleReportSvg } from '@shared/raceBattleReportSvg';
import {
  BATTLE_REPORT_THEMES,
  BATTLE_REPORT_THEME_IDS,
} from '@shared/raceBattleReportTheme';
import type { SvgTextMeasureFn } from '@shared/svgTextLayout';
import type { RaceViewBodies, RaceViewModel } from '@shared/raceViewModel';
import type { RaceBattleReportPrefs } from '@shared/uiPreferences';
import {
  useRaceBattleReportController,
  type BattleReportExportFormat,
} from '@shared-ui/hooks/useRaceBattleReportController';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useI18nStore, useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';
import { copyImageBlob, copyText } from '../services/clipboard';
import { haptics } from '../services/haptics';
import {
  buildExportFilename,
  canShareBlobFile,
  createCanvasTextMeasurer,
  downloadBlob,
  shareBlobFile,
  svgToPngBlob,
} from '../services/svgExport';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import { useRemoteStore } from '../store/remoteStore';
import {
  readMobileRaceBattleReportPrefs,
  writeMobileRaceBattleReportPrefs,
} from '../store/uiPreferenceStore';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import { Segmented } from './Segmented';
import { Sheet } from './Sheet';

const THEME_LABEL_KEYS: Record<BattleReportThemeId, MobileMsgKey> = {
  'editorial-light': 'raceBattleThemeEditorial',
  'pure-studio': 'raceBattleThemeStudio',
  'onyx-gold': 'raceBattleThemeOnyx',
};

function ToggleRow({
  checked,
  label,
  hint,
  onChange,
  testId,
}: {
  checked: boolean;
  label: string;
  hint?: string;
  onChange: (next: boolean) => void;
  testId?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-testid={testId}
      onClick={() => {
        haptics.impact('light');
        onChange(!checked);
      }}
      className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition active:bg-bg-hover/70"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[11px] leading-snug text-ink-faint">{hint}</div>}
      </div>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-bg-active'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-150 ${
            checked ? 'translate-x-[19px]' : 'translate-x-[3px]'
          }`}
        />
      </span>
    </button>
  );
}

const FROSTED_CHROME_STYLE = {
  background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
  backdropFilter: 'blur(20px)',
  WebkitBackdropFilter: 'blur(20px)',
};

const DIVIDER_COLOR = 'divide-[color-mix(in_srgb,var(--line)_40%,transparent)]';

export function RaceBattleReportSheet({
  open,
  onClose,
  race,
}: {
  open: boolean;
  onClose: () => void;
  race: RaceViewModel<string>;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const currencySetting = useRemoteStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useRemoteStore((s) => {
    const r = s.settings?.cnyRate;
    return typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : 7.2;
  });
  const loadRaceArtifact = useRemoteStore((s) => s.loadRaceArtifact);
  const showToast = useRemoteStore((s) => s.showToast);

  useBackIntercept(open, onClose, { modal: 'race-battle-report' });

  // 按需补齐反驳与最终方案正文（仅拉取投影标注存在且尚未缓存的项，不阻塞首帧预览）
  const finalPlanBody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'finalPlan')]);
  const rebuttalABody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'rebuttalA')]);
  const rebuttalBBody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'rebuttalB')]);
  const rebuttalCBody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'rebuttalC')]);

  const missingArtifactKinds = useMemo<RemoteRaceArtifactKind[]>(() => {
    const cache = useRemoteStore.getState().raceArtifacts;
    const needed: RemoteRaceArtifactKind[] = [];
    if (race.hasFinalPlan) needed.push('finalPlan');
    if (race.artifacts?.rebuttalA) needed.push('rebuttalA');
    if (race.artifacts?.rebuttalB) needed.push('rebuttalB');
    if (race.artifacts?.rebuttalC && race.roles?.racerC) needed.push('rebuttalC');
    return needed.filter((kind) => !cache[raceArtifactCacheKey(race.id, kind)]);
  }, [race.id, race.hasFinalPlan, race.artifacts, race.roles?.racerC]);

  const [loadingBodies, setLoadingBodies] = useState(false);
  useEffect(() => {
    if (!open || missingArtifactKinds.length === 0) {
      setLoadingBodies(false);
      return;
    }
    let cancelled = false;
    setLoadingBodies(true);
    void Promise.allSettled(missingArtifactKinds.map((kind) => loadRaceArtifact(race.id, kind))).finally(() => {
      if (!cancelled) setLoadingBodies(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, race.id, missingArtifactKinds, loadRaceArtifact]);

  const bodies = useMemo<RaceViewBodies | undefined>(() => {
    const artifacts: Record<string, string> = {};
    if (rebuttalABody) artifacts.rebuttalA = rebuttalABody;
    if (rebuttalBBody) artifacts.rebuttalB = rebuttalBBody;
    if (rebuttalCBody) artifacts.rebuttalC = rebuttalCBody;
    if (!finalPlanBody && Object.keys(artifacts).length === 0) return undefined;
    return {
      ...(finalPlanBody ? { finalPlan: finalPlanBody } : {}),
      ...(Object.keys(artifacts).length > 0 ? { artifacts } : {}),
    };
  }, [finalPlanBody, rebuttalABody, rebuttalBBody, rebuttalCBody]);

  const initialPrefs = useMemo(() => readMobileRaceBattleReportPrefs(), []);
  const handlePrefsChange = useCallback((next: RaceBattleReportPrefs) => {
    writeMobileRaceBattleReportPrefs(next);
  }, []);

  const ctrl = useRaceBattleReportController({
    race,
    defaultLang: locale === 'en' ? 'en' : 'zh',
    defaultCurrency: currencySetting === 'cny' ? 'cny' : 'usd',
    cnyRate,
    enabled: open,
    bodies,
    initialPrefs,
    onPrefsChange: handlePrefsChange,
  });

  const [busyAction, setBusyAction] = useState<'share' | 'copy' | 'save' | null>(null);
  const [copiedKey, setCopiedKey] = useState<'image' | 'markdown' | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const exportTokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportTokenRef.current += 1;
      busyRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const markCopied = useCallback((key: 'image' | 'markdown') => {
    setCopiedKey(key);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      if (mountedRef.current) setCopiedKey(null);
    }, 1800);
  }, []);

  const measurerRef = useRef<SvgTextMeasureFn | undefined | null>(null);
  const textMeasurer = useMemo(() => {
    if (!open) return undefined;
    if (measurerRef.current === null) {
      measurerRef.current = createCanvasTextMeasurer();
    }
    return measurerRef.current ?? undefined;
  }, [open]);

  const isMarkdown = ctrl.format === 'markdown';
  const canShareImage = useMemo(
    () => open && !isMarkdown && canShareBlobFile('image/png', 'cyberslots-race.png'),
    [open, isMarkdown],
  );

  const renderedSvg = useMemo(() => {
    if (!open || isMarkdown || !ctrl.model) return null;
    return renderRaceBattleReportSvg(ctrl.model, {
      style: ctrl.style,
      theme: ctrl.theme,
      measure: textMeasurer,
      idPrefix: `msheet-${race.id}`,
    });
  }, [open, isMarkdown, ctrl.model, ctrl.style, ctrl.theme, textMeasurer, race.id]);

  const renderedSvgMarkup = renderedSvg?.svg ?? null;
  useEffect(() => {
    exportTokenRef.current += 1;
    busyRef.current = false;
    setBusyAction(null);
  }, [open, race.id, ctrl.format, renderedSvgMarkup]);

  const svgPreviewSrc = useMemo(() => {
    if (!renderedSvg) return null;
    try {
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderedSvg.svg)}`;
    } catch {
      return null;
    }
  }, [renderedSvg]);

  const markdownBytes = useMemo(() => {
    if (!isMarkdown || !ctrl.markdown) return 0;
    return new Blob([ctrl.markdown]).size;
  }, [isMarkdown, ctrl.markdown]);

  const handleCopy = useCallback(async () => {
    if (busyRef.current) return;
    const token = ++exportTokenRef.current;
    if (isMarkdown) {
      busyRef.current = true;
      setBusyAction('copy');
      try {
        const ok = await copyText(ctrl.markdown);
        if (!mountedRef.current || exportTokenRef.current !== token) return;
        haptics.notification(ok ? 'success' : 'error');
        if (ok) markCopied('markdown');
        showToast(ok ? t('raceBattleCopiedMarkdown') : t('raceBattleCopyFailed'));
      } finally {
        if (exportTokenRef.current === token) {
          busyRef.current = false;
          if (mountedRef.current) setBusyAction(null);
        }
      }
      return;
    }
    if (!renderedSvg) return;
    busyRef.current = true;
    setBusyAction('copy');
    try {
      const pngBlob = await svgToPngBlob(renderedSvg.svg, renderedSvg.width, renderedSvg.height, 2);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      const ok = await copyImageBlob(pngBlob);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      haptics.notification(ok ? 'success' : 'error');
      if (ok) {
        markCopied('image');
        showToast(t('raceBattleCopiedImage'));
      } else {
        showToast(t('raceBattleCopyImageUnsupported'));
      }
    } catch {
      if (mountedRef.current && exportTokenRef.current === token) {
        haptics.notification('error');
        showToast(t('raceBattleExportFailed'));
      }
    } finally {
      if (exportTokenRef.current === token) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [isMarkdown, ctrl.markdown, renderedSvg, markCopied, showToast, t]);

  const handleSave = useCallback(async () => {
    if (busyRef.current || !ctrl.model) return;
    if (isMarkdown) {
      const blob = new Blob([ctrl.markdown], { type: 'text/markdown;charset=utf-8' });
      downloadBlob(blob, buildExportFilename(ctrl.model.title, 'md'));
      haptics.notification('success');
      showToast(t('raceBattleSavedMarkdown'));
      return;
    }
    if (!renderedSvg) return;
    const token = ++exportTokenRef.current;
    busyRef.current = true;
    setBusyAction('save');
    try {
      const pngBlob = await svgToPngBlob(renderedSvg.svg, renderedSvg.width, renderedSvg.height, 2);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      downloadBlob(pngBlob, buildExportFilename(ctrl.model.title, 'png'));
      haptics.notification('success');
      showToast(t('raceBattleSavedImage'));
    } catch {
      if (mountedRef.current && exportTokenRef.current === token) {
        haptics.notification('error');
        showToast(t('raceBattleExportFailed'));
      }
    } finally {
      if (exportTokenRef.current === token) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [isMarkdown, ctrl.markdown, ctrl.model, renderedSvg, showToast, t]);

  const handleShare = useCallback(async () => {
    if (busyRef.current || !ctrl.model || !renderedSvg) return;
    const token = ++exportTokenRef.current;
    busyRef.current = true;
    setBusyAction('share');
    try {
      const pngBlob = await svgToPngBlob(renderedSvg.svg, renderedSvg.width, renderedSvg.height, 2);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      const filename = buildExportFilename(ctrl.model.title, 'png');
      const result = await shareBlobFile(pngBlob, filename, ctrl.model.title);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      if (result === 'shared') {
        haptics.notification('success');
      } else if (result === 'unsupported') {
        downloadBlob(pngBlob, filename);
        showToast(t('raceBattleSavedImage'));
      } else if (result === 'failed') {
        haptics.notification('error');
        showToast(t('raceBattleExportFailed'));
      }
    } catch {
      if (mountedRef.current && exportTokenRef.current === token) {
        haptics.notification('error');
        showToast(t('raceBattleExportFailed'));
      }
    } finally {
      if (exportTokenRef.current === token) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [ctrl.model, renderedSvg, showToast, t]);

  const formatOptions = useMemo(
    () => [
      { id: 'image', label: t('raceBattleFormatImage'), icon: <ImageIcon size={12} /> },
      { id: 'markdown', label: t('raceBattleFormatMarkdown'), icon: <FileText size={12} /> },
    ],
    [t],
  );

  const styleOptions = useMemo(
    () => [
      { id: 'broadcast', label: t('raceBattleStyleBroadcast') },
      { id: 'editorial', label: t('raceBattleStyleEditorial') },
    ],
    [t],
  );

  const langOptions = useMemo(
    () => [
      { id: 'zh', label: t('raceBattleLangZh') },
      { id: 'en', label: t('raceBattleLangEn') },
    ],
    [t],
  );

  const currencyOptions = useMemo(
    () => [
      { id: 'cny', label: '¥ CNY' },
      { id: 'usd', label: '$ USD' },
    ],
    [],
  );

  const visibleModel = ctrl.model;
  const hasFinalPlanBody = Boolean(finalPlanBody?.trim());

  return (
    <Sheet open={open} onClose={onClose} fullHeight portal dismissable={false} cardClassName="bg-bg">
      {/* 吸顶毛玻璃 Header（去硬线，契约 1/14/54） */}
      <div
        className="sticky top-0 z-10 shrink-0 px-4 pb-2.5 pt-3"
        style={FROSTED_CHROME_STYLE}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold text-ink">{t('raceBattleReportTitle')}</div>
            <div className="mt-0.5 truncate text-[11px] text-ink-faint">{t('raceBattleReportSubtitle')}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          >
            <X size={18} />
          </button>
        </div>
        <div className="mt-2.5">
          <Segmented
            fullWidth
            size="md"
            value={ctrl.format}
            options={formatOptions}
            onChange={(id) => ctrl.setFormat(id as BattleReportExportFormat)}
          />
        </div>
      </div>

      {/* 可滚动正文：预览 + 参数组 */}
      <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-5 pt-2">
        {loadingBodies && (
          <div className="mb-2.5 flex items-center justify-center gap-1.5 rounded-xl bg-bg-panel/60 px-3 py-1.5 text-[11.5px] text-ink-faint">
            <BrandSpinner size={12} />
            <span>{t('raceBattleLoadingBodies')}</span>
          </div>
        )}

        {/* 实时预览区 */}
        <div className="mb-4" data-testid="mobile-battle-report-preview">
          {isMarkdown ? (
            <div className="rounded-2xl bg-bg-panel/75 p-3.5">
              <pre
                data-testid="mobile-battle-report-markdown-pre"
                className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-ink-soft"
              >
                {ctrl.markdown}
              </pre>
            </div>
          ) : svgPreviewSrc && renderedSvg && visibleModel ? (
            <div className="mx-auto flex w-full flex-col items-center">
              <img
                src={svgPreviewSrc}
                alt={visibleModel.title}
                data-testid="mobile-battle-report-svg-preview"
                width={renderedSvg.width}
                height={renderedSvg.height}
                className="h-auto w-full select-none rounded-[18px] shadow-md"
                draggable={false}
              />
            </div>
          ) : renderedSvg && !svgPreviewSrc ? (
            <div className="py-10 text-center text-[12.5px] text-ink-faint">
              {t('raceBattleExportFailed')}
            </div>
          ) : null}
        </div>

        {/* 外观与配色（仅分享图片模式） */}
        {!isMarkdown && (
          <section className="mb-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <span className="shrink-0 text-[11.5px] font-medium text-ink-faint">{t('raceBattleStyleLabel')}</span>
              <Segmented
                value={ctrl.style}
                options={styleOptions}
                onChange={(id) => ctrl.setStyle(id as BattleReportStyleId)}
              />
            </div>
            <div className="px-0.5 text-[11.5px] font-medium text-ink-faint">{t('raceBattleThemeLabel')}</div>
            <div className="grid grid-cols-3 gap-2">
              {BATTLE_REPORT_THEME_IDS.map((themeId) => {
                const palette = BATTLE_REPORT_THEMES[themeId];
                const active = ctrl.theme === themeId;
                return (
                  <button
                    key={themeId}
                    type="button"
                    data-testid={`mobile-battle-theme-${themeId}`}
                    aria-pressed={active}
                    onClick={() => {
                      haptics.impact('light');
                      ctrl.setTheme(themeId);
                    }}
                    className={`flex flex-col items-center gap-1.5 rounded-2xl px-2 py-2.5 transition active:scale-95 ${
                      active
                        ? 'bg-accent-soft text-accent ring-1 ring-accent/50'
                        : 'bg-bg-panel/75 text-ink-soft'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="flex h-7 w-full items-center justify-center overflow-hidden rounded-lg"
                      style={{ background: palette.outerBg }}
                    >
                      <span
                        className="flex h-4 w-9 items-end justify-center gap-0.5 rounded-[3px] p-0.5 shadow-sm"
                        style={{ background: palette.cardBg }}
                      >
                        <span className="h-1.5 w-1.5 rounded-[1px]" style={{ background: palette.podiumPeerBorder }} />
                        <span className="h-2.5 w-2 rounded-[1px]" style={{ background: palette.accent }} />
                        <span className="h-1.5 w-1.5 rounded-[1px]" style={{ background: palette.podiumPeerBorder }} />
                      </span>
                    </span>
                    <span className="w-full truncate text-center text-[11px] font-medium">
                      {t(THEME_LABEL_KEYS[themeId])}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 语言与币种 */}
        <section className="mb-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="shrink-0 text-[11.5px] font-medium text-ink-faint">{t('raceBattleLangLabel')}</span>
            <Segmented
              value={ctrl.reportLang}
              options={langOptions}
              onChange={(id) => ctrl.setReportLang(id as BattleReportLang)}
            />
          </div>
          {!ctrl.privacy.hideCost && (
            <div className="flex items-center justify-between gap-2 px-0.5">
              <span className="shrink-0 text-[11.5px] font-medium text-ink-faint">{t('raceBattleCurrencyLabel')}</span>
              <Segmented
                value={ctrl.currency}
                options={currencyOptions}
                onChange={(id) => ctrl.setCurrency(id as BattleReportCurrency)}
              />
            </div>
          )}
        </section>

        {/* 战报标题 */}
        <section className="mb-4 space-y-1.5">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-[11.5px] font-medium text-ink-faint">{t('raceBattleTitleLabel')}</span>
            {ctrl.isTitleCustomized && (
              <button
                type="button"
                data-testid="mobile-battle-report-reset-title"
                onClick={ctrl.resetTitle}
                className="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px] text-ink-faint active:bg-bg-hover active:text-ink"
              >
                <RotateCcw size={10} />
                <span>{t('raceBattleResetTitle')}</span>
              </button>
            )}
          </div>
          <input
            type="text"
            data-testid="mobile-battle-report-title-input"
            value={ctrl.titleInput}
            onChange={(e) => ctrl.setTitleInput(e.target.value)}
            maxLength={80}
            placeholder={t('raceBattleTitlePlaceholder')}
            className="w-full rounded-2xl bg-bg-panel/80 px-3.5 py-2.5 text-[13.5px] text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent/50"
          />
        </section>

        {/* 一句话备注 + 隐私选项（一体化内嵌分组卡片，契约 53） */}
        <section className="space-y-1.5">
          <div className="flex items-center gap-1.5 px-0.5 text-[11.5px] font-medium text-ink-faint">
            <ShieldCheck size={12} />
            <span>{t('raceBattlePrivacyLabel')}</span>
          </div>
          <div className={`overflow-hidden rounded-2xl bg-bg-panel/75 divide-y ${DIVIDER_COLOR}`}>
            <ToggleRow
              checked={ctrl.showNote}
              label={t('raceBattleNoteToggle')}
              hint={t('raceBattleNoteHint')}
              onChange={ctrl.setShowNote}
              testId="mobile-battle-toggle-show-note"
            />
            {ctrl.showNote && (
              <div className="px-3.5 py-2.5">
                <textarea
                  data-testid="mobile-battle-report-note-input"
                  value={ctrl.noteInput}
                  onChange={(e) => ctrl.setNoteInput(e.target.value)}
                  rows={2}
                  maxLength={140}
                  placeholder={t('raceBattleNotePlaceholder')}
                  className="w-full resize-none rounded-xl bg-bg/80 px-3 py-2 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent/50"
                />
              </div>
            )}
            <ToggleRow
              checked={ctrl.privacy.redactPaths}
              label={t('raceBattlePrivacyPaths')}
              hint={t('raceBattlePrivacyPathsHint')}
              onChange={(v) => ctrl.setPrivacyFlag('redactPaths', v)}
              testId="mobile-battle-toggle-redact-paths"
            />
            {isMarkdown && visibleModel?.audit.ran && (
              <ToggleRow
                checked={ctrl.privacy.hideAuditDetails}
                label={t('raceBattlePrivacyAudit')}
                hint={t('raceBattlePrivacyAuditHint')}
                onChange={(v) => ctrl.setPrivacyFlag('hideAuditDetails', v)}
                testId="mobile-battle-toggle-hide-audit"
              />
            )}
            <ToggleRow
              checked={ctrl.privacy.hideCost}
              label={t('raceBattlePrivacyCost')}
              onChange={(v) => ctrl.setPrivacyFlag('hideCost', v)}
              testId="mobile-battle-toggle-hide-cost"
            />
            {isMarkdown && hasFinalPlanBody && (
              <ToggleRow
                checked={ctrl.includeFinalPlan}
                label={t('raceBattleIncludeFinalPlan')}
                hint={t('raceBattleIncludeFinalPlanHint')}
                onChange={ctrl.setIncludeFinalPlan}
                testId="mobile-battle-toggle-include-plan"
              />
            )}
          </div>
        </section>
      </div>

      {/* 吸底毛玻璃操作栏（去硬线，契约 1/14） */}
      <div className="shrink-0 px-4 pb-3 pt-2" style={FROSTED_CHROME_STYLE}>
        <div className="mb-1.5 flex items-center justify-between font-mono text-[10.5px] text-ink-faint tabular-nums">
          {isMarkdown ? (
            <span>Markdown · {(markdownBytes / 1024).toFixed(1)} KB</span>
          ) : renderedSvg ? (
            <span>{renderedSvg.width * 2} × {renderedSvg.height * 2} px · 2× PNG</span>
          ) : (
            <span />
          )}
        </div>
        <div className="flex items-center gap-2">
          {isMarkdown ? (
            <>
              <button
                type="button"
                data-testid="mobile-battle-report-save-btn"
                disabled={busyAction !== null}
                onClick={() => void handleSave()}
                className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-bg-panel px-3.5 text-[13px] font-medium text-ink transition active:scale-[0.98] disabled:opacity-45"
              >
                <Download size={14} />
                <span>{t('raceBattleSaveMarkdown')}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-battle-report-copy-btn"
                disabled={busyAction !== null}
                onClick={() => void handleCopy()}
                className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-45"
              >
                {busyAction === 'copy' ? (
                  <BrandSpinner size={13} color="#fff" />
                ) : copiedKey === 'markdown' ? (
                  <Check size={14} />
                ) : (
                  <Copy size={14} />
                )}
                <span>{copiedKey === 'markdown' ? t('copied') : t('raceBattleCopyMarkdown')}</span>
              </button>
            </>
          ) : canShareImage ? (
            <>
              <button
                type="button"
                data-testid="mobile-battle-report-copy-btn"
                aria-label={t('raceBattleCopyImage')}
                disabled={busyAction !== null}
                onClick={() => void handleCopy()}
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-bg-panel text-ink transition active:scale-95 disabled:opacity-45"
              >
                {busyAction === 'copy' ? (
                  <BrandSpinner size={13} />
                ) : copiedKey === 'image' ? (
                  <Check size={15} />
                ) : (
                  <Copy size={15} />
                )}
              </button>
              <button
                type="button"
                data-testid="mobile-battle-report-save-btn"
                disabled={busyAction !== null}
                onClick={() => void handleSave()}
                className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-bg-panel px-3.5 text-[13px] font-medium text-ink transition active:scale-[0.98] disabled:opacity-45"
              >
                {busyAction === 'save' ? <BrandSpinner size={13} /> : <Download size={14} />}
                <span>{t('raceBattleSaveImage')}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-battle-report-share-btn"
                disabled={busyAction !== null}
                onClick={() => void handleShare()}
                className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-45"
              >
                {busyAction === 'share' ? <BrandSpinner size={13} color="#fff" /> : <Share2 size={14} />}
                <span>{t('raceBattleShareImage')}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="mobile-battle-report-copy-btn"
                disabled={busyAction !== null}
                onClick={() => void handleCopy()}
                className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-bg-panel px-3.5 text-[13px] font-medium text-ink transition active:scale-[0.98] disabled:opacity-45"
              >
                {busyAction === 'copy' ? (
                  <BrandSpinner size={13} />
                ) : copiedKey === 'image' ? (
                  <Check size={14} />
                ) : (
                  <Copy size={14} />
                )}
                <span>{copiedKey === 'image' ? t('copied') : t('raceBattleCopyImage')}</span>
              </button>
              <button
                type="button"
                data-testid="mobile-battle-report-save-btn"
                disabled={busyAction !== null}
                onClick={() => void handleSave()}
                className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-4 text-[13px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-45"
              >
                {busyAction === 'save' ? <BrandSpinner size={13} color="#fff" /> : <Download size={14} />}
                <span>{t('raceBattleSaveImage')}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </Sheet>
  );
}

/** 全局手机端赛马战报抽屉宿主（挂载于 App 根，支持从对话/赛马页任意位置直开）。 */
export function RaceBattleReportSheetHost(): JSX.Element | null {
  const t = useT();
  const raceId = useRaceBattleReportStore((s) => s.raceId);
  const close = useRaceBattleReportStore((s) => s.close);
  const race = useRemoteStore((s) => (raceId ? s.raceViewModels[raceId] : undefined));
  const loadRace = useRemoteStore((s) => s.loadRace);
  const [loadFailed, setLoadFailed] = useState(false);

  useBackIntercept(Boolean(raceId && !race), close, { modal: 'race-battle-report-loading' });

  useEffect(() => {
    if (!raceId || race) {
      setLoadFailed(false);
      return;
    }
    let cancelled = false;
    setLoadFailed(false);
    void loadRace(raceId).finally(() => {
      if (!cancelled && !useRemoteStore.getState().raceViewModels[raceId]) {
        setLoadFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [raceId, race, loadRace]);

  if (!raceId) return null;
  if (race) return <RaceBattleReportSheet open onClose={close} race={race} />;

  return (
    <Sheet open onClose={close} fullHeight portal dismissable={false} cardClassName="bg-bg">
      <div className="flex items-center justify-between px-4 pb-2.5 pt-3" style={FROSTED_CHROME_STYLE}>
        <span className="text-[15px] font-semibold text-ink">{t('raceBattleReportTitle')}</span>
        <button
          type="button"
          onClick={close}
          aria-label={t('close')}
          className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink"
        >
          <X size={18} />
        </button>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        {loadFailed ? (
          <p className="text-[13px] text-ink-faint">{t('raceBattleLoadFailed')}</p>
        ) : (
          <BrandHero size={48} />
        )}
      </div>
    </Sheet>
  );
}
