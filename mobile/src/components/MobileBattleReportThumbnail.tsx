/**
 * MobileBattleReportThumbnail — 手机端完赛栏内嵌迷你战报海报实时预览钩子。
 *
 * 与桌面 `BattleReportThumbnail` 同源：
 *  - 仅在 `canExportRaceBattleReport(race)` 为真且处于完赛态时挂载；
 *  - 订阅移动端 UI 偏好中心（`cs.ui.raceBattleReport.v1`），实时反映用户保存的版式、主题、语言、币种与隐私开关；
 *  - 复用缓存的 `raceArtifacts` 正文（不主动发起额外 RPC 请求），点击直接拉起全局战报抽屉；
 *  - 采用无边框柔和阴影缩略卡（守移动端契约 2 去嵌套框）。
 */

import { useMemo, useSyncExternalStore } from 'react';
import { ArrowUpRight } from 'lucide-react';

import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import {
  buildRaceBattleReportModel,
  canExportRaceBattleReport,
} from '@shared/raceBattleReport';
import { renderRaceBattleReportSvg } from '@shared/raceBattleReportSvg';
import type { RaceViewBodies, RaceViewModel } from '@shared/raceViewModel';
import type { RaceBattleReportPrefs } from '@shared/uiPreferences';
import { useI18nStore, useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';
import {
  getMobileRaceBattleReportPrefsVersion,
  readMobileRaceBattleReportPrefs,
  subscribeMobileRaceBattleReportPrefs,
} from '../store/uiPreferenceStore';

let cachedPrefVer = -1;
let cachedPrefs: RaceBattleReportPrefs | null = null;
function getBattleReportPrefsSnapshot(): RaceBattleReportPrefs {
  const ver = getMobileRaceBattleReportPrefsVersion();
  if (cachedPrefs === null || ver !== cachedPrefVer) {
    cachedPrefVer = ver;
    cachedPrefs = readMobileRaceBattleReportPrefs();
  }
  return cachedPrefs;
}

export default function MobileBattleReportThumbnail({
  race,
  onOpen,
  compact = false,
}: {
  race: RaceViewModel<string>;
  onOpen: () => void;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const currencySetting = useRemoteStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useRemoteStore((s) => {
    const r = s.settings?.cnyRate;
    return typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : 7.2;
  });

  const finalPlanBody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'finalPlan')]);
  const rebuttalABody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'rebuttalA')]);
  const rebuttalBBody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'rebuttalB')]);
  const rebuttalCBody = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'rebuttalC')]);

  const savedPrefs = useSyncExternalStore(
    subscribeMobileRaceBattleReportPrefs,
    getBattleReportPrefsSnapshot,
    getBattleReportPrefsSnapshot,
  );
  const exportable = canExportRaceBattleReport(race);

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

  const thumb = useMemo(() => {
    if (!exportable) return null;
    try {
      const model = buildRaceBattleReportModel(race, {
        lang: savedPrefs.lang ?? (locale === 'en' ? 'en' : 'zh'),
        currency: savedPrefs.currency ?? (currencySetting === 'cny' ? 'cny' : 'usd'),
        cnyRate,
        bodies,
        privacy: {
          redactPaths: savedPrefs.redactPaths,
          hideAuditDetails: savedPrefs.hideAuditDetails,
          hideCost: savedPrefs.hideCost,
        },
      });
      const rendered = renderRaceBattleReportSvg(model, {
        style: savedPrefs.style,
        theme: savedPrefs.theme,
        idPrefix: `mthumb-${race.id}`,
      });
      return {
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rendered.svg)}`,
        alt: model.title,
      };
    } catch {
      return null;
    }
  }, [exportable, race, locale, currencySetting, cnyRate, bodies, savedPrefs]);

  if (!exportable || !thumb) return null;

  return (
    <button
      type="button"
      data-testid="mobile-battle-report-thumbnail"
      onClick={() => {
        haptics.impact('light');
        onOpen();
      }}
      aria-label={t('raceBattleReportThumbTip')}
      className="group inline-flex shrink-0 items-center gap-2 rounded-xl px-1 py-0.5 text-left transition active:scale-95 active:bg-bg-hover/70"
    >
      <span
        className={`relative shrink-0 overflow-hidden rounded-[6px] bg-bg-canvas shadow-md ${
          compact ? 'h-[46px] w-[32px]' : 'h-[56px] w-[38px]'
        }`}
      >
        <img
          src={thumb.src}
          alt={thumb.alt}
          draggable={false}
          className="h-full w-full select-none object-cover object-top"
        />
      </span>
      <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-[11.5px] font-medium text-accent">
        <span>{t('raceBattleReportBtnShort')}</span>
        <ArrowUpRight size={11} className="shrink-0" />
      </span>
    </button>
  );
}
