/**
 * useRaceBattleReportController — 赛马结果战报跨端纯状态控制器（零 DOM / store / i18n 依赖，R7-P 纯净）。
 *
 * 供桌面 `RaceBattleReportModal` 与未来移动端战报抽屉复用同一套交互状态机：
 *  - 双 Tab 明确分工：`'image'`（3 秒可读 F1 领奖台分享图）与 `'markdown'`（全量复盘详报）；
 *  - 支持 `enabled` 门控（弹窗关闭时不跑正则解析与 Markdown 组装，避免流式热路径浪费 CPU）；
 *  - `reportLang` / `currency` 在用户未手动覆写前自动跟随设置异步水合/更新；
 *  - 切换 `race.id` 时自动重置单场自定义标题与备注，保留用户的外观与隐私偏好。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  buildRaceBattleReportModel,
  type BattleReportCurrency,
  type BattleReportLang,
  type BattleReportPrivacy,
  type BattleReportStyleId,
  type BattleReportThemeId,
  type RaceBattleReportModel,
} from '@shared/raceBattleReport';
import { buildRaceBattleReportMarkdown } from '@shared/raceBattleReportMarkdown';
import type { RaceViewBodies, RaceViewModel } from '@shared/raceViewModel';
import {
  RACE_BATTLE_REPORT_PREFS_DEFAULT,
  type RaceBattleReportPrefs,
} from '@shared/uiPreferences';

export type BattleReportExportFormat = 'image' | 'markdown';

export interface UseRaceBattleReportControllerOptions {
  race: RaceViewModel<string>;
  defaultLang: BattleReportLang;
  defaultCurrency: BattleReportCurrency;
  cnyRate: number;
  /** 仅在弹窗打开时计算模型与 Markdown（缺省 true）；关闭时跳过解析避免热路径开销。 */
  enabled?: boolean;
  /** 可选正文覆盖（移动端按需拉取产物后透传；桌面端默认直读 `race.bodies`）。 */
  bodies?: RaceViewBodies;
  /** 可选初始版式（默认 `'broadcast'` 竞速转播风，另支持 `'editorial'` 典藏奖杯风）。 */
  initialStyle?: BattleReportStyleId;
  /** 可选初始主题（默认 `'onyx-gold'`，匹配暗黑竞速转播卡）。 */
  initialTheme?: BattleReportThemeId;
  /** 可选持久化初始偏好（由端内偏好中心 uiPreferenceStore 读取后注入）。 */
  initialPrefs?: Partial<RaceBattleReportPrefs>;
  /** 仅在用户显式修改外观/语言/币种/隐私/二维码偏好时回调（挂载、水合、切赛马绝不触发）。 */
  onPrefsChange?: (prefs: RaceBattleReportPrefs) => void;
}

export interface RaceBattleReportController {
  format: BattleReportExportFormat;
  setFormat: (format: BattleReportExportFormat) => void;
  style: BattleReportStyleId;
  setStyle: (style: BattleReportStyleId) => void;
  theme: BattleReportThemeId;
  setTheme: (theme: BattleReportThemeId) => void;
  reportLang: BattleReportLang;
  setReportLang: (lang: BattleReportLang) => void;
  currency: BattleReportCurrency;
  setCurrency: (currency: BattleReportCurrency) => void;
  privacy: BattleReportPrivacy;
  setPrivacyFlag: <K extends keyof BattleReportPrivacy>(key: K, value: BattleReportPrivacy[K]) => void;
  showQr: boolean;
  setShowQr: (show: boolean) => void;
  showNote: boolean;
  setShowNote: (show: boolean) => void;
  noteInput: string;
  setNoteInput: (value: string) => void;
  includeFinalPlan: boolean;
  setIncludeFinalPlan: (include: boolean) => void;
  titleInput: string;
  setTitleInput: (value: string) => void;
  resetTitle: () => void;
  isTitleCustomized: boolean;
  model: RaceBattleReportModel | null;
  markdown: string;
}

interface PerRaceDraft {
  raceId: string;
  customTitle: string | null;
  showNote: boolean;
  noteInput: string;
  includeFinalPlan: boolean;
}

function emptyDraft(raceId: string): PerRaceDraft {
  return {
    raceId,
    customTitle: null,
    showNote: false,
    noteInput: '',
    includeFinalPlan: false,
  };
}

export function useRaceBattleReportController({
  race,
  defaultLang,
  defaultCurrency,
  cnyRate,
  enabled = true,
  bodies,
  initialStyle = RACE_BATTLE_REPORT_PREFS_DEFAULT.style,
  initialTheme = RACE_BATTLE_REPORT_PREFS_DEFAULT.theme,
  initialPrefs,
  onPrefsChange,
}: UseRaceBattleReportControllerOptions): RaceBattleReportController {
  const [prefs, setPrefs] = useState<RaceBattleReportPrefs>(() => ({
    format: initialPrefs?.format ?? RACE_BATTLE_REPORT_PREFS_DEFAULT.format,
    style: initialPrefs?.style ?? initialStyle,
    theme: initialPrefs?.theme ?? initialTheme,
    lang: initialPrefs?.lang ?? null,
    currency: initialPrefs?.currency ?? null,
    redactPaths: initialPrefs?.redactPaths ?? RACE_BATTLE_REPORT_PREFS_DEFAULT.redactPaths,
    hideAuditDetails:
      initialPrefs?.hideAuditDetails ?? RACE_BATTLE_REPORT_PREFS_DEFAULT.hideAuditDetails,
    hideCost: initialPrefs?.hideCost ?? RACE_BATTLE_REPORT_PREFS_DEFAULT.hideCost,
    showQr: initialPrefs?.showQr ?? RACE_BATTLE_REPORT_PREFS_DEFAULT.showQr,
  }));
  const prefsRef = useRef<RaceBattleReportPrefs>(prefs);
  const onPrefsChangeRef = useRef(onPrefsChange);
  useEffect(() => {
    onPrefsChangeRef.current = onPrefsChange;
  }, [onPrefsChange]);

  const commitPrefs = useCallback((patch: Partial<RaceBattleReportPrefs>) => {
    const prev = prefsRef.current;
    const next: RaceBattleReportPrefs = { ...prev, ...patch };
    if (
      next.format === prev.format &&
      next.style === prev.style &&
      next.theme === prev.theme &&
      next.lang === prev.lang &&
      next.currency === prev.currency &&
      next.redactPaths === prev.redactPaths &&
      next.hideAuditDetails === prev.hideAuditDetails &&
      next.hideCost === prev.hideCost &&
      next.showQr === prev.showQr
    ) {
      return;
    }
    prefsRef.current = next;
    setPrefs(next);
    onPrefsChangeRef.current?.(next);
  }, []);

  const [rawDraft, setRawDraft] = useState<PerRaceDraft>(() => emptyDraft(race.id));

  // 同步派生当场草稿：切换 race.id 时零延迟归零，无 useEffect 瞬态残留帧
  const draft = rawDraft.raceId === race.id ? rawDraft : emptyDraft(race.id);
  const { customTitle, showNote, noteInput, includeFinalPlan } = draft;

  const updateDraft = useCallback(
    (patch: Partial<Omit<PerRaceDraft, 'raceId'>>) => {
      setRawDraft((prev) => {
        const base = prev.raceId === race.id ? prev : emptyDraft(race.id);
        return { ...base, ...patch };
      });
    },
    [race.id],
  );

  const reportLang = prefs.lang ?? defaultLang;
  const currency = prefs.currency ?? defaultCurrency;

  const setFormat = useCallback(
    (format: BattleReportExportFormat) => commitPrefs({ format }),
    [commitPrefs],
  );
  const setStyle = useCallback(
    (style: BattleReportStyleId) => commitPrefs({ style }),
    [commitPrefs],
  );
  const setTheme = useCallback(
    (theme: BattleReportThemeId) => commitPrefs({ theme }),
    [commitPrefs],
  );
  const setReportLang = useCallback(
    (lang: BattleReportLang) => commitPrefs({ lang }),
    [commitPrefs],
  );
  const setCurrency = useCallback(
    (next: BattleReportCurrency) => commitPrefs({ currency: next }),
    [commitPrefs],
  );
  const setShowQr = useCallback(
    (showQr: boolean) => commitPrefs({ showQr }),
    [commitPrefs],
  );

  const setShowNote = useCallback((show: boolean) => updateDraft({ showNote: show }), [updateDraft]);
  const setNoteInput = useCallback((value: string) => updateDraft({ noteInput: value }), [updateDraft]);
  const setIncludeFinalPlan = useCallback(
    (include: boolean) => updateDraft({ includeFinalPlan: include }),
    [updateDraft],
  );

  const setPrivacyFlag = useCallback(
    <K extends keyof BattleReportPrivacy>(key: K, value: BattleReportPrivacy[K]) => {
      commitPrefs({ [key]: value } as Partial<RaceBattleReportPrefs>);
    },
    [commitPrefs],
  );

  const privacy = useMemo<BattleReportPrivacy>(
    () => ({
      redactPaths: prefs.redactPaths,
      hideAuditDetails: prefs.hideAuditDetails,
      hideCost: prefs.hideCost,
    }),
    [prefs.redactPaths, prefs.hideAuditDetails, prefs.hideCost],
  );

  const model = useMemo(() => {
    if (!enabled) return null;
    return buildRaceBattleReportModel(race, {
      lang: reportLang,
      currency,
      cnyRate,
      privacy,
      includeFinalPlan,
      bodies,
      overrides: {
        title: customTitle ?? undefined,
        note: showNote ? noteInput : undefined,
      },
    });
  }, [
    enabled,
    race,
    reportLang,
    currency,
    cnyRate,
    privacy,
    includeFinalPlan,
    bodies,
    customTitle,
    showNote,
    noteInput,
  ]);

  const markdown = useMemo(() => {
    if (!enabled || !model) return '';
    return buildRaceBattleReportMarkdown(model);
  }, [enabled, model]);

  const setTitleInput = useCallback((value: string) => updateDraft({ customTitle: value }), [updateDraft]);
  const resetTitle = useCallback(() => updateDraft({ customTitle: null }), [updateDraft]);

  const defaultTitle = model?.defaultTitle ?? '';
  const titleInput = customTitle !== null ? customTitle : defaultTitle;
  const isTitleCustomized = customTitle !== null && customTitle.trim() !== defaultTitle;

  return {
    format: prefs.format,
    setFormat,
    style: prefs.style,
    setStyle,
    theme: prefs.theme,
    setTheme,
    reportLang,
    setReportLang,
    currency,
    setCurrency,
    privacy,
    setPrivacyFlag,
    showQr: prefs.showQr,
    setShowQr,
    showNote,
    setShowNote,
    noteInput,
    setNoteInput,
    includeFinalPlan,
    setIncludeFinalPlan,
    titleInput,
    setTitleInput,
    resetTitle,
    isTitleCustomized,
    model,
    markdown,
  };
}
