import { useEffect, useState } from 'react';
import { Columns2, Download, MessageSquarePlus, X } from 'lucide-react';
import type { RaceViewRoleConfig } from '@shared/raceViewModel';
import type { EngineId } from '@shared/types';
import { downloadMarkdown } from '../../planDoc';
import { useT } from '../../i18n';
import { EngineIcon, engineLabel } from '../EngineIcon';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { IconButton } from '../IconButton';
import OverlaySurface from '../OverlaySurface';
import { Tip } from '../Tip';

/** 角色元信息副标题 = 「引擎 · 模型 · 思考档」（与 RaceLane / 裁判卡头部同构）。 */
export function formatRaceRoleSubtitle(
  cfg: Pick<RaceViewRoleConfig, 'engine' | 'modelId' | 'effort'> | undefined,
  modelLabel: (engine: EngineId | undefined, modelId: string | undefined, projectedLabel?: string) => string,
  defaultModelLabel: string,
  projectedLabel?: string,
): string | undefined {
  if (!cfg) return undefined;
  const model = modelLabel(cfg.engine, cfg.modelId, projectedLabel) || defaultModelLabel;
  return `${engineLabel(cfg.engine)} · ${model}${cfg.effort ? ` · ${cfg.effort}` : ''}`;
}

export interface ArtifactZoomTab {
  id: string;
  label: string;
  tone?: 'pass' | 'fail' | 'fault';
  engine?: EngineId;
  subtitle?: string;
  /** 并排对比分组键（如 'plan' / 'rebuttal'）；未指定时整个 tabs 列表归为一组。 */
  compareGroup?: string;
  text: string;
}

export default function ArtifactZoom({
  title,
  engine,
  subtitle,
  text,
  tabs,
  initialTabId,
  allowSideBySide = false,
  initialSideBySide = false,
  onQuote,
  onQuoteTab,
  onClose,
}: {
  title: string;
  /** 产出该产物的引擎图标（可选；与 subtitle 搭配在标题下方显示引擎/模型/思考档）。 */
  engine?: EngineId;
  /** 产出者元信息副标题（如「Codex · gpt-5 · high」）。 */
  subtitle?: string;
  text: string;
  tabs?: readonly ArtifactZoomTab[];
  initialTabId?: string;
  /** 是否在当前分组存在 >=2 项时允许切换宽幅并排对比视图（全高独立滚动列，单列最小 340px）。 */
  allowSideBySide?: boolean;
  /** 打开时是否直接进入并排对比视图（当当前分组 >=2 项时生效）。 */
  initialSideBySide?: boolean;
  onQuote?: () => void;
  onQuoteTab?: (tab: ArtifactZoomTab) => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [activeTabId, setActiveTabId] = useState<string>(() => initialTabId ?? tabs?.[0]?.id ?? '');
  const [sideBySide, setSideBySide] = useState<boolean>(initialSideBySide);
  useEffect(() => {
    if (initialTabId) setActiveTabId(initialTabId);
  }, [initialTabId]);
  useEffect(() => {
    setSideBySide(Boolean(initialSideBySide));
  }, [initialSideBySide]);
  const activeTab = tabs?.length ? (tabs.find((tb) => tb.id === activeTabId) ?? tabs[0]) : undefined;
  const activeGroup = activeTab?.compareGroup;
  const compareGroupTabs = tabs?.length
    ? activeGroup
      ? tabs.filter((tb) => tb.compareGroup === activeGroup)
      : [...tabs]
    : [];
  const canSideBySide = allowSideBySide && compareGroupTabs.length > 1;
  const isComparing = sideBySide && canSideBySide;
  const shownText = activeTab ? activeTab.text : text;
  const shownTitle = activeTab ? `${title} · ${activeTab.label}` : title;
  const headerEngine = activeTab?.engine ?? engine;
  const headerSubtitle = activeTab?.subtitle ?? subtitle;
  const canQuote = Boolean((activeTab && onQuoteTab) || onQuote);

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      airspaceKind="overlay"
      source="race.artifactZoom"
      onEscape={onClose}
      className={`flex items-center justify-center modal-backdrop ${isComparing ? 'p-6' : 'p-8'}`}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        data-artifact-zoom-layout={isComparing ? 'side-by-side' : 'single'}
        className={`flex h-full w-full flex-col rounded-2xl border border-line bg-bg shadow-2xl ${
          isComparing ? 'max-w-[1680px]' : 'max-w-4xl'
        }`}
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-line px-5 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-semibold text-ink">
              {isComparing ? title : shownTitle}
            </span>
            {!isComparing && headerSubtitle && (
              <Tip content={headerSubtitle} side="bottom" align="start" onlyOverflow>
                <div className="flex w-fit max-w-full items-center gap-1.5 font-mono text-[11px] leading-4 text-ink-faint">
                  {headerEngine && <EngineIcon engine={headerEngine} size={12} className="shrink-0" />}
                  <span className="truncate">{headerSubtitle}</span>
                </div>
              </Tip>
            )}
          </div>
          {!isComparing && canQuote && (
            <IconButton
              bare
              label={t('raceQuoteToChat')}
              onClick={() => {
                if (activeTab && onQuoteTab) onQuoteTab(activeTab);
                else onQuote?.();
                onClose();
              }}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-accent active:scale-95"
            >
              <MessageSquarePlus size={14} />
            </IconButton>
          )}
          {!isComparing && (
            <IconButton
              label={t('raceDownloadMd')}
              onClick={() => downloadMarkdown(shownTitle, shownText)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
            >
              <Download size={14} />
            </IconButton>
          )}
          <IconButton
            bare
            label={t('raceZoomClose')}
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </IconButton>
        </div>
        {tabs && tabs.length > 1 && (
          <div className="flex shrink-0 items-center gap-2 border-b border-line/60 px-5 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
              {tabs.map((tab, idx) => {
                const prev = idx > 0 ? tabs[idx - 1] : undefined;
                const groupBreak = Boolean(prev && prev.compareGroup && tab.compareGroup && prev.compareGroup !== tab.compareGroup);
                const active = isComparing
                  ? tab.compareGroup === activeGroup
                  : activeTab?.id === tab.id;
                const dotCls =
                  tab.tone === 'pass'
                    ? 'bg-accent'
                    : tab.tone === 'fail'
                      ? 'bg-err'
                      : tab.tone === 'fault'
                        ? 'bg-warn'
                        : '';
                return (
                  <div key={tab.id} className="flex shrink-0 items-center gap-1">
                    {groupBreak && <span className="mx-1 h-3.5 w-px shrink-0 bg-line" aria-hidden />}
                    <button
                      type="button"
                      data-artifact-tab={tab.id}
                      onClick={() => setActiveTabId(tab.id)}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-[12px] transition ${
                        active
                          ? 'bg-accent-soft font-semibold text-accent'
                          : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
                      }`}
                    >
                      {dotCls && <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />}
                      <span>{tab.label}</span>
                    </button>
                  </div>
                );
              })}
            </div>
            {canSideBySide && (
              <button
                type="button"
                data-testid="artifact-zoom-compare-toggle"
                aria-pressed={isComparing}
                onClick={() => setSideBySide((v) => !v)}
                className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium transition ${
                  isComparing
                    ? 'bg-accent-soft text-accent'
                    : 'bg-bg-panel text-ink-soft hover:bg-bg-hover hover:text-ink'
                }`}
              >
                <Columns2 size={13} className="shrink-0" />
                <span>{t(isComparing ? 'raceArtifactSingleView' : 'raceArtifactSideBySide')}</span>
              </button>
            )}
          </div>
        )}
        {isComparing ? (
          <div
            data-testid="artifact-zoom-columns"
            className="flex min-h-0 flex-1 gap-4 overflow-x-auto px-5 py-4"
          >
            {compareGroupTabs.map((col) => {
              const colTitle = `${title} · ${col.label}`;
              return (
                <section
                  key={col.id}
                  data-artifact-column={col.id}
                  className="flex min-h-0 min-w-[340px] flex-1 flex-col overflow-hidden rounded-xl border border-line bg-bg-panel"
                >
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 px-3.5 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] font-semibold text-ink">{col.label}</div>
                      {col.subtitle && (
                        <Tip content={col.subtitle} side="bottom" align="start" onlyOverflow>
                          <div className="flex w-fit max-w-full items-center gap-1 font-mono text-[10.5px] leading-4 text-ink-faint">
                            {col.engine && <EngineIcon engine={col.engine} size={11} className="shrink-0" />}
                            <span className="truncate">{col.subtitle}</span>
                          </div>
                        </Tip>
                      )}
                    </div>
                    <IconButton
                      bare
                      label={t('raceDownloadMd')}
                      onClick={() => downloadMarkdown(colTitle, col.text)}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <Download size={12} />
                    </IconButton>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                    <MdRender text={col.text} className="md-body text-[13px]" a={MdLink} />
                  </div>
                </section>
              );
            })}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
            <MdRender text={shownText} className="md-body text-[13px]" a={MdLink} />
          </div>
        )}
      </div>
    </OverlaySurface>
  );
}
