/**
 * RaceBattleReportModal — 赛马结果战报预览与导出模态窗（桌面端）。
 *
 * 架构分层：
 *  - 双 Tab 分工：`分享图片`（Apple 极简风 F1 领奖台图）与 `详细报告`（全量 GFM Markdown）；
 *  - 纯数据/解析/脱敏：`@shared/raceBattleReport*`
 *  - 纯状态机：`@shared-ui/hooks/useRaceBattleReportController`（弹窗关闭时门控零开销，未来手机端同源复用）
 *  - 纯矢量渲染：`@shared/raceBattleReportSvg`（预览与 2× PNG 导出 100% 同源，所见即所得）
 *  - 异步安全：同步 `busyRef` 防连点 + `exportTokenRef` 代际守卫，关窗/切赛马/切形态后过期任务静默丢弃；
 *  - 弹窗遵守 DialogFrame / DialogHeader / DialogFooter（契约 491）与 UI 公理 D1–D3 / A4–A7。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  QrCode,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';

import {
  CYBERSLOTS_REPO_URL,
  type BattleReportCurrency,
  type BattleReportLang,
  type BattleReportStyleId,
  type BattleReportThemeId,
} from '@shared/raceBattleReport';
import { renderRaceBattleReportSvg } from '@shared/raceBattleReportSvg';
import {
  BATTLE_REPORT_THEMES,
  BATTLE_REPORT_THEME_IDS,
  type BattleQrMatrix,
} from '@shared/raceBattleReportTheme';
import type { SvgTextMeasureFn } from '@shared/svgTextLayout';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { RaceBattleReportPrefs } from '@shared/uiPreferences';
import {
  useRaceBattleReportController,
  type BattleReportExportFormat,
} from '@shared-ui/hooks/useRaceBattleReportController';
import { useT, type MsgKey } from '../../i18n';
import { useI18nLang } from '../../i18nLang';
import { useCopyFeedback } from '../../hooks/useCopyFeedback';
import { copyImageBlob } from '../../lib/clipboard';
import {
  buildExportFilename,
  createCanvasTextMeasurer,
  downloadBlob,
  svgToPngBlob,
} from '../../lib/svgExport';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { readUiPreference, writeUiPreference } from '../../store/uiPreferenceStore';
import { BrandSpinner } from '../brand';
import DialogFrame, { DialogFooter, DialogHeader } from '../DialogFrame';
import { SlideTabs } from '../SlideTabs';
import { Tip } from '../Tip';

const THEME_LABEL_KEYS: Record<BattleReportThemeId, MsgKey> = {
  'editorial-light': 'raceBattleThemeEditorial',
  'pure-studio': 'raceBattleThemeStudio',
  'onyx-gold': 'raceBattleThemeOnyx',
};

function createRepoQrMatrix(): BattleQrMatrix | undefined {
  try {
    const qr = QRCode.create(CYBERSLOTS_REPO_URL, { errorCorrectionLevel: 'M' });
    return { size: qr.modules.size, data: qr.modules.data };
  } catch {
    return undefined;
  }
}

function TogglePill({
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
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 text-left transition hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[10.5px] leading-snug text-ink-faint">{hint}</div>}
      </div>
      <span
        aria-hidden="true"
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-bg-active'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-150 ${
            checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
          }`}
        />
      </span>
    </button>
  );
}

export default function RaceBattleReportModal({
  open,
  onClose,
  race,
}: {
  open: boolean;
  onClose: () => void;
  race: RaceViewModel<string>;
}): JSX.Element {
  const t = useT();
  const appLang = useI18nLang();
  const currencySetting = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => {
    const r = s.settings?.cnyRate;
    return typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : 7.2;
  });

  const initialPrefs = useMemo(() => readUiPreference('raceBattleReportPrefs'), []);
  const handlePrefsChange = useCallback((next: RaceBattleReportPrefs) => {
    writeUiPreference('raceBattleReportPrefs', next);
  }, []);

  const ctrl = useRaceBattleReportController({
    race,
    defaultLang: appLang === 'en' ? 'en' : 'zh',
    defaultCurrency: currencySetting === 'cny' ? 'cny' : 'usd',
    cnyRate,
    enabled: open,
    initialPrefs,
    onPrefsChange: handlePrefsChange,
  });

  const { isCopied, copy: copyMarkdownText, markCopied } = useCopyFeedback(1800);
  const [busyAction, setBusyAction] = useState<'copy' | 'save' | null>(null);
  const busyRef = useRef(false);
  const saveDialogOpenRef = useRef(false);
  const exportTokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportTokenRef.current += 1;
      busyRef.current = false;
      saveDialogOpenRef.current = false;
    };
  }, []);

  // 惰性初始化离屏 Canvas 字体测宽器（未打开过弹窗零分配）
  const measurerRef = useRef<SvgTextMeasureFn | undefined | null>(null);
  const textMeasurer = useMemo(() => {
    if (!open) return undefined;
    if (measurerRef.current === null) {
      measurerRef.current = createCanvasTextMeasurer();
    }
    return measurerRef.current ?? undefined;
  }, [open]);

  const qrMatrix = useMemo(
    () => (open && ctrl.showQr ? createRepoQrMatrix() : undefined),
    [open, ctrl.showQr],
  );

  const isMarkdown = ctrl.format === 'markdown';
  const copyFeedbackKey = isMarkdown ? 'markdown' : 'image';

  const renderedSvg = useMemo(() => {
    if (!open || isMarkdown || !ctrl.model) return null;
    return renderRaceBattleReportSvg(ctrl.model, {
      style: ctrl.style,
      theme: ctrl.theme,
      measure: textMeasurer,
      qrMatrix,
    });
  }, [open, isMarkdown, ctrl.model, ctrl.style, ctrl.theme, textMeasurer, qrMatrix]);

  // 关闭弹窗、切换赛马、切换导出格式或 SVG 内容本身变化时递增代际号（按字符串内容而非对象引用，防止后台流式刷新误杀在途导出；系统另存弹窗已打开时不解锁按钮）
  const renderedSvgMarkup = renderedSvg?.svg ?? null;
  useEffect(() => {
    exportTokenRef.current += 1;
    if (!saveDialogOpenRef.current) {
      busyRef.current = false;
      setBusyAction(null);
    }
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

  const handleCopyPrimary = useCallback(async () => {
    if (busyRef.current) return;
    const token = ++exportTokenRef.current;
    if (isMarkdown) {
      busyRef.current = true;
      setBusyAction('copy');
      try {
        const ok = await copyMarkdownText(ctrl.markdown, 'markdown');
        if (!mountedRef.current || exportTokenRef.current !== token) return;
        showToast({
          message: ok ? t('raceBattleCopiedMarkdown') : t('raceBattleCopyFailed'),
          kind: ok ? 'success' : 'warn',
        });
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
      if (ok) {
        markCopied('image');
        showToast({ message: t('raceBattleCopiedImage'), kind: 'success' });
      } else {
        showToast({ message: t('raceBattleCopyImageUnsupported'), kind: 'warn' });
      }
    } catch {
      if (mountedRef.current && exportTokenRef.current === token) {
        showToast({ message: t('raceBattleExportFailed'), kind: 'error' });
      }
    } finally {
      if (exportTokenRef.current === token) {
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [isMarkdown, copyMarkdownText, ctrl.markdown, renderedSvg, markCopied, t]);

  const handleSaveFile = useCallback(async () => {
    if (busyRef.current || !ctrl.model) return;
    const saveApi = window.cyberslots?.raceBattleReportSave;
    const ext = isMarkdown ? 'md' : 'png';
    const filename = buildExportFilename(ctrl.model.title, ext);
    if (isMarkdown) {
      if (!saveApi) {
        downloadBlob(new Blob([ctrl.markdown], { type: 'text/markdown;charset=utf-8' }), filename);
        return;
      }
      busyRef.current = true;
      saveDialogOpenRef.current = true;
      setBusyAction('save');
      try {
        const res = await saveApi({
          filename,
          ext: 'md',
          data: new TextEncoder().encode(ctrl.markdown),
        });
        if (!mountedRef.current || res.canceled) return;
        showToast({
          message: res.error ? t('raceBattleExportFailed') : t('raceBattleSavedMarkdown'),
          kind: res.error ? 'error' : 'success',
        });
      } catch {
        if (mountedRef.current) {
          showToast({ message: t('raceBattleExportFailed'), kind: 'error' });
        }
      } finally {
        saveDialogOpenRef.current = false;
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
      return;
    }
    if (!renderedSvg) return;
    const token = ++exportTokenRef.current;
    busyRef.current = true;
    setBusyAction('save');
    try {
      const pngBlob = await svgToPngBlob(renderedSvg.svg, renderedSvg.width, renderedSvg.height, 2);
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      if (!saveApi) {
        downloadBlob(pngBlob, filename);
        return;
      }
      const data = new Uint8Array(await pngBlob.arrayBuffer());
      if (!mountedRef.current || exportTokenRef.current !== token) return;
      saveDialogOpenRef.current = true;
      const res = await saveApi({ filename, ext: 'png', data });
      if (!mountedRef.current || res.canceled) return;
      showToast({
        message: res.error ? t('raceBattleExportFailed') : t('raceBattleSavedImage'),
        kind: res.error ? 'error' : 'success',
      });
    } catch {
      if (mountedRef.current && (saveDialogOpenRef.current || exportTokenRef.current === token)) {
        showToast({ message: t('raceBattleExportFailed'), kind: 'error' });
      }
    } finally {
      if (saveDialogOpenRef.current || exportTokenRef.current === token) {
        saveDialogOpenRef.current = false;
        busyRef.current = false;
        if (mountedRef.current) setBusyAction(null);
      }
    }
  }, [isMarkdown, ctrl.markdown, ctrl.model, renderedSvg, t]);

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
  const hasFinalPlanBody = Boolean(race.bodies?.finalPlan?.trim());

  return (
    <DialogFrame
      open={open}
      onClose={onClose}
      mode="window"
      tier="dialog"
      closeOnBackdrop={false}
      source="race.battleReport"
      ariaLabel={t('raceBattleReportTitle')}
      className="flex h-[min(94vh,1180px)] w-[min(1100px,94vw)] flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-2xl"
    >
      <DialogHeader scrollDivider className="justify-between gap-3 px-5 py-3.5">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <span className="shrink-0 whitespace-nowrap text-[14px] font-semibold text-ink">
            {t('raceBattleReportTitle')}
          </span>
          <span className="min-w-0 truncate text-[11.5px] text-ink-faint">
            {t('raceBattleReportSubtitle')}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <SlideTabs
            small
            value={ctrl.format}
            options={formatOptions}
            onChange={(id) => ctrl.setFormat(id as BattleReportExportFormat)}
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧：实时 1:1 预览舞台 */}
        <div
          data-testid="battle-report-preview"
          className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-bg-canvas/85 p-5 scroll-quiet"
        >
          {isMarkdown ? (
            <div className="mx-auto w-full max-w-[760px] rounded-card bg-bg p-5 shadow-sm">
              <pre
                data-testid="battle-report-markdown-pre"
                className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink-soft"
              >
                {ctrl.markdown}
              </pre>
            </div>
          ) : svgPreviewSrc && renderedSvg && visibleModel ? (
            <div
              className="mx-auto my-auto flex w-full flex-col items-center"
              style={{ maxWidth: renderedSvg.width }}
            >
              <img
                src={svgPreviewSrc}
                alt={visibleModel.title}
                data-testid="battle-report-svg-preview"
                width={renderedSvg.width}
                height={renderedSvg.height}
                className="h-auto w-full select-none rounded-[20px] shadow-sm"
                draggable={false}
              />
            </div>
          ) : renderedSvg && !svgPreviewSrc ? (
            <div className="mx-auto flex flex-1 items-center justify-center text-[12.5px] text-ink-faint">
              {t('raceBattleExportFailed')}
            </div>
          ) : null}
        </div>

        {/* 右侧：克制精简参数栏（紧凑间距适配 1024×728 桌面窗） */}
        <aside className="flex w-[288px] shrink-0 flex-col gap-3 overflow-y-auto border-l border-line/60 bg-bg px-4 py-3 scroll-quiet xl:w-[316px]">
          {/* 1. 海报版式与配色（仅分享图片模式） */}
          {!isMarkdown && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 whitespace-nowrap text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                  {t('raceBattleStyleLabel')}
                </span>
                <SlideTabs
                  small
                  value={ctrl.style}
                  options={styleOptions}
                  onChange={(id) => ctrl.setStyle(id as BattleReportStyleId)}
                />
              </div>
              <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                {t('raceBattleThemeLabel')}
              </div>
              <div className="grid grid-cols-3 gap-2">
                {BATTLE_REPORT_THEME_IDS.map((themeId) => {
                  const palette = BATTLE_REPORT_THEMES[themeId];
                  const active = ctrl.theme === themeId;
                  return (
                    <button
                      key={themeId}
                      type="button"
                      data-testid={`battle-theme-${themeId}`}
                      aria-pressed={active}
                      onClick={() => ctrl.setTheme(themeId)}
                      className={`flex flex-col items-center gap-1.5 rounded-xl px-2 py-2 transition ${
                        active
                          ? 'bg-accent-soft text-accent ring-1 ring-accent/50'
                          : 'bg-bg-panel/70 text-ink-soft hover:bg-bg-hover hover:text-ink'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-7 w-full items-center justify-center overflow-hidden rounded-md"
                        style={{
                          background: palette.outerBg,
                          border: `1px solid ${palette.cardBorder}`,
                        }}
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

          {/* 2. 语言与币种 */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 whitespace-nowrap text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                {t('raceBattleLangLabel')}
              </span>
              <SlideTabs
                small
                value={ctrl.reportLang}
                options={langOptions}
                onChange={(id) => ctrl.setReportLang(id as BattleReportLang)}
              />
            </div>
            {!ctrl.privacy.hideCost && (
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 whitespace-nowrap text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                  {t('raceBattleCurrencyLabel')}
                </span>
                <SlideTabs
                  small
                  value={ctrl.currency}
                  options={currencyOptions}
                  onChange={(id) => ctrl.setCurrency(id as BattleReportCurrency)}
                />
              </div>
            )}
          </section>

          {/* 3. 公开发布标题 */}
          <section className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
                {t('raceBattleTitleLabel')}
              </span>
              {ctrl.isTitleCustomized && (
                <Tip content={t('raceBattleResetTitle')}>
                  <button
                    type="button"
                    data-testid="battle-report-reset-title"
                    onClick={ctrl.resetTitle}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    <RotateCcw size={10} />
                    <span>{t('raceBattleResetTitle')}</span>
                  </button>
                </Tip>
              )}
            </div>
            <input
              type="text"
              data-testid="battle-report-title-input"
              value={ctrl.titleInput}
              onChange={(e) => ctrl.setTitleInput(e.target.value)}
              maxLength={80}
              placeholder={t('raceBattleTitlePlaceholder')}
              className="w-full rounded-xl bg-bg-panel px-3 py-2 text-[12.5px] text-ink outline-none ring-1 ring-transparent transition placeholder:text-ink-faint focus:bg-bg-input focus:ring-accent/45"
            />
          </section>

          {/* 4. 可选一句话备注（默认关，零冗余噪音） */}
          <section className="space-y-1.5">
            <div className="rounded-xl bg-bg-panel/60 p-1">
              <TogglePill
                checked={ctrl.showNote}
                label={t('raceBattleNoteToggle')}
                hint={t('raceBattleNoteHint')}
                onChange={ctrl.setShowNote}
                testId="battle-toggle-show-note"
              />
            </div>
            {ctrl.showNote && (
              <textarea
                data-testid="battle-report-note-input"
                value={ctrl.noteInput}
                onChange={(e) => ctrl.setNoteInput(e.target.value)}
                rows={2}
                maxLength={140}
                placeholder={t('raceBattleNotePlaceholder')}
                className="w-full resize-none rounded-xl bg-bg-panel px-3 py-2 text-[12px] leading-relaxed text-ink outline-none ring-1 ring-transparent transition placeholder:text-ink-faint focus:bg-bg-input focus:ring-accent/45"
              />
            )}
          </section>

          {/* 5. 隐私脱敏与附加项 */}
          <section className="space-y-1.5">
            <div className="flex items-center gap-1.5 px-0.5 text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
              <ShieldCheck size={12} />
              <span>{t('raceBattlePrivacyLabel')}</span>
            </div>
            <div className="rounded-xl bg-bg-panel/60 p-1">
              <TogglePill
                checked={ctrl.privacy.redactPaths}
                label={t('raceBattlePrivacyPaths')}
                hint={t('raceBattlePrivacyPathsHint')}
                onChange={(v) => ctrl.setPrivacyFlag('redactPaths', v)}
                testId="battle-toggle-redact-paths"
              />
              {isMarkdown && visibleModel?.audit.ran && (
                <TogglePill
                  checked={ctrl.privacy.hideAuditDetails}
                  label={t('raceBattlePrivacyAudit')}
                  hint={t('raceBattlePrivacyAuditHint')}
                  onChange={(v) => ctrl.setPrivacyFlag('hideAuditDetails', v)}
                  testId="battle-toggle-hide-audit"
                />
              )}
              <TogglePill
                checked={ctrl.privacy.hideCost}
                label={t('raceBattlePrivacyCost')}
                onChange={(v) => ctrl.setPrivacyFlag('hideCost', v)}
                testId="battle-toggle-hide-cost"
              />
              {isMarkdown && hasFinalPlanBody && (
                <TogglePill
                  checked={ctrl.includeFinalPlan}
                  label={t('raceBattleIncludeFinalPlan')}
                  hint={t('raceBattleIncludeFinalPlanHint')}
                  onChange={ctrl.setIncludeFinalPlan}
                  testId="battle-toggle-include-plan"
                />
              )}
              {!isMarkdown && (
                <TogglePill
                  checked={ctrl.showQr}
                  label={t('raceBattleShowQr')}
                  hint={t('raceBattleShowQrHint')}
                  onChange={ctrl.setShowQr}
                  testId="battle-toggle-show-qr"
                />
              )}
            </div>
          </section>
        </aside>
      </div>

      <DialogFooter scrollDivider className="justify-between gap-3 px-5 py-3">
        <div className="flex items-center gap-2 font-mono text-[11px] text-ink-faint tabular-nums">
          {isMarkdown ? (
            <span>Markdown · {(markdownBytes / 1024).toFixed(1)} KB</span>
          ) : renderedSvg ? (
            <>
              <span>
                {renderedSvg.width * 2} × {renderedSvg.height * 2} px · 2× PNG
              </span>
              {qrMatrix && (
                <span className="inline-flex items-center gap-1 text-accent">
                  <QrCode size={11} />
                  <span>QR</span>
                </span>
              )}
            </>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="battle-report-save-btn"
            disabled={busyAction !== null}
            onClick={() => void handleSaveFile()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-bg-panel px-3.5 py-2 text-[12.5px] font-medium text-ink transition hover:bg-bg-hover disabled:opacity-45"
          >
            {busyAction === 'save' ? <BrandSpinner size={12} /> : <Download size={13} />}
            <span>{isMarkdown ? t('raceBattleSaveMarkdown') : t('raceBattleSaveImage')}</span>
          </button>
          <button
            type="button"
            data-testid="battle-report-copy-btn"
            disabled={busyAction !== null}
            onClick={() => void handleCopyPrimary()}
            className="inline-grid items-center justify-items-center rounded-xl bg-accent px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-45"
          >
            {/* 隐形占位层：锁定按钮宽度为「默认态 / 已复制态」最大值，点击后宽度零抖动 */}
            <span aria-hidden="true" className="invisible col-start-1 row-start-1 inline-flex items-center gap-1.5 whitespace-nowrap">
              <Copy size={13} className="shrink-0" />
              <span>{isMarkdown ? t('raceBattleCopyMarkdown') : t('raceBattleCopyImage')}</span>
            </span>
            <span aria-hidden="true" className="invisible col-start-1 row-start-1 inline-flex items-center gap-1.5 whitespace-nowrap">
              <Check size={13} className="shrink-0" />
              <span>{t('copied')}</span>
            </span>
            <span className="col-start-1 row-start-1 inline-flex items-center gap-1.5 whitespace-nowrap">
              {busyAction === 'copy' ? (
                <span className="inline-flex h-[13px] w-[13px] shrink-0 items-center justify-center">
                  <BrandSpinner size={12} color="#fff" />
                </span>
              ) : isCopied(copyFeedbackKey) ? (
                <Check size={13} className="shrink-0" />
              ) : (
                <Copy size={13} className="shrink-0" />
              )}
              <span>
                {isCopied(copyFeedbackKey)
                  ? t('copied')
                  : isMarkdown
                    ? t('raceBattleCopyMarkdown')
                    : t('raceBattleCopyImage')}
              </span>
            </span>
          </button>
        </div>
      </DialogFooter>
    </DialogFrame>
  );
}

/** 全局赛马战报弹窗宿主（挂在 App 顶层，允许主对话里程碑卡与赛马页同源直开且无需离开当前对话）。 */
export function RaceBattleReportModalHost(): JSX.Element | null {
  const raceId = useRaceStore((s) => s.battleReportRaceId);
  const race = useRaceStore((s) => (raceId ? s.races[raceId] : undefined));
  const closeBattleReport = useRaceStore((s) => s.closeBattleReport);
  if (!raceId || !race) return null;
  return <RaceBattleReportModal open onClose={closeBattleReport} race={race} />;
}
