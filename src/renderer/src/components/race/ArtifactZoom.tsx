/**
 * ArtifactZoom — 赛马产物放大查看弹层：全屏 markdown 阅读。
 * 标题标明产物归属（选手 A 方案 / 选手 A 反驳 / 裁判方案…），
 * 支持下载 md；Esc / 点遮罩 / ✕ 关闭。
 */

import { useEffect, useState } from 'react';
import { Download, MessageSquarePlus, X } from 'lucide-react';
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
  text: string;
}

export default function ArtifactZoom({
  title,
  engine,
  subtitle,
  text,
  tabs,
  initialTabId,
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
  onQuote?: () => void;
  onQuoteTab?: (tab: ArtifactZoomTab) => void;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [activeTabId, setActiveTabId] = useState<string>(() => initialTabId ?? tabs?.[0]?.id ?? '');
  useEffect(() => {
    if (initialTabId) setActiveTabId(initialTabId);
  }, [initialTabId]);
  const activeTab = tabs?.length ? (tabs.find((tb) => tb.id === activeTabId) ?? tabs[0]) : undefined;
  const shownText = activeTab ? activeTab.text : text;
  const shownTitle = activeTab ? `${title} · ${activeTab.label}` : title;
  const canQuote = Boolean((activeTab && onQuoteTab) || onQuote);

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      airspaceKind="overlay"
      source="race.artifactZoom"
      onEscape={onClose}
      className="flex items-center justify-center modal-backdrop p-8"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-4xl flex-col rounded-2xl border border-line bg-bg shadow-2xl"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-line px-5 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-sm font-semibold text-ink">{title}</span>
            {subtitle && (
              <Tip content={subtitle} side="bottom" align="start" onlyOverflow>
                <div className="flex w-fit max-w-full items-center gap-1.5 font-mono text-[11px] leading-4 text-ink-faint">
                  {engine && <EngineIcon engine={engine} size={12} className="shrink-0" />}
                  <span className="truncate">{subtitle}</span>
                </div>
              </Tip>
            )}
          </div>
          {canQuote && (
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
          <IconButton
            label={t('raceDownloadMd')}
            onClick={() => downloadMarkdown(shownTitle, shownText)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <Download size={14} />
          </IconButton>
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
          <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line/60 px-5 py-2">
            {tabs.map((tab) => {
              const active = activeTab?.id === tab.id;
              const dotCls =
                tab.tone === 'pass'
                  ? 'bg-accent'
                  : tab.tone === 'fail'
                    ? 'bg-err'
                    : tab.tone === 'fault'
                      ? 'bg-warn'
                      : '';
              return (
                <button
                  key={tab.id}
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
              );
            })}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          <MdRender text={shownText} className="md-body text-[13px]" a={MdLink} />
        </div>
      </div>
    </OverlaySurface>
  );
}
