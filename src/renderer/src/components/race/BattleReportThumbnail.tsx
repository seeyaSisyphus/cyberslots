/**
 * BattleReportThumbnail — 完赛状态栏内嵌的迷你战报海报实时预览钩子（零打断、零套娃边框）。
 *
 * 设计要点：
 *  - 仅在调用方确认可导出且处于完赛静态态时挂载，`useMemo` 生成一次纯矢量 SVG 预览（零运行时流式重绘开销）；
 *  - 复用 `@shared/raceBattleReport` + `@shared/raceBattleReportSvg`（默认旗舰 `broadcast` + `onyx-gold`），所见即所得；
 *  - 采用柔和阴影微缩卡（无额外实线边框，守 UI 公理 D2），点击直接唤起完整战报弹窗。
 */

import { useMemo } from 'react';
import { ArrowUpRight } from 'lucide-react';

import {
  buildRaceBattleReportModel,
  canExportRaceBattleReport,
} from '@shared/raceBattleReport';
import { renderRaceBattleReportSvg } from '@shared/raceBattleReportSvg';
import type { RaceViewModel } from '@shared/raceViewModel';
import { useT } from '../../i18n';
import { useI18nLang } from '../../i18nLang';
import { useChatStore } from '../../store/chatStore';
import { Tip } from '../Tip';

export default function BattleReportThumbnail({
  race,
  onOpen,
  compact = false,
}: {
  race: RaceViewModel<string>;
  onOpen: () => void;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const appLang = useI18nLang();
  const currencySetting = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => {
    const r = s.settings?.cnyRate;
    return typeof r === 'number' && Number.isFinite(r) && r > 0 ? r : 7.2;
  });

  const exportable = canExportRaceBattleReport(race);

  const thumb = useMemo(() => {
    if (!exportable) return null;
    try {
      const model = buildRaceBattleReportModel(race, {
        lang: appLang === 'en' ? 'en' : 'zh',
        currency: currencySetting === 'cny' ? 'cny' : 'usd',
        cnyRate,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      });
      const rendered = renderRaceBattleReportSvg(model, {
        style: 'broadcast',
        theme: 'onyx-gold',
        idPrefix: `thumb-${race.id}`,
      });
      return {
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rendered.svg)}`,
        alt: model.title,
      };
    } catch {
      return null;
    }
  }, [exportable, race, appLang, currencySetting, cnyRate]);

  if (!exportable || !thumb) return null;

  return (
    <Tip content={t('raceBattleReportThumbTip')} side="top">
      <button
        type="button"
        data-testid="battle-report-thumbnail"
        onClick={onOpen}
        aria-label={t('raceBattleReportThumbTip')}
        className="group inline-flex shrink-0 items-center gap-2.5 rounded-xl px-1.5 py-1 text-left transition hover:bg-bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
      >
        <span
          className={`relative shrink-0 overflow-hidden rounded-[6px] bg-bg-canvas shadow-md transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:shadow-lg ${
            compact ? 'h-[48px] w-[34px]' : 'h-[62px] w-[42px]'
          }`}
        >
          <img
            src={thumb.src}
            alt={thumb.alt}
            draggable={false}
            className="h-full w-full select-none object-cover object-top"
          />
        </span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap text-[12px] font-medium text-accent transition group-hover:opacity-85">
          <span>{t('raceBattleReportBtnShort')}</span>
          <ArrowUpRight size={12} className="shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
        </span>
      </button>
    </Tip>
  );
}
