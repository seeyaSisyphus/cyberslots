/**
 * SettingsAppearance — 「外观」设置子页：
 * 1. 全局外观设置分组（主题 / 界面缩放，其中「主题」置于首项）；
 * 2. 对话区宽度卡片（实时等比例微缩预览 + 16px 步进滑块 + 4 刻度预设 + 当前窗口留白上限提示）；
 * 3. 面板与代码布局设置分组（右侧面板默认宽度 / 文件树收起宽度 / 代码折叠行数阈值）；
 * 4. 「输入框功能区设置」（双端所见即所得布局，含显示 Provider / host，原「通用」页移入）；
 * 5. 「详细过程（CLI 风格）」卡（消息流默认开合档位，原「通用」页移入；用户拍板排在页末）。
 */
import { useEffect, useRef, useState } from 'react';

import type { AppSettings } from '@shared/types';
import {
  CHAT_CONTENT_OUTER_GUTTER_PX,
  CHAT_CONTENT_TANGENT_PX,
  CHAT_CONTENT_WIDTH_DEFAULT,
  CHAT_CONTENT_WIDTH_MAX,
  CHAT_CONTENT_WIDTH_MIN,
  CHAT_CONTENT_WIDTH_PRESETS,
  CHAT_CONTENT_WIDTH_STEP,
  clampChatContentWidth,
  estimateChatCharsPerLine,
  resolveEffectiveChatWidth,
  sanitizeChatContentWidth,
} from '@shared/chatWidth';
import { PANEL_WIDTH_DEFAULT, PANEL_WIDTH_MAX, PANEL_WIDTH_MIN } from '@shared/panelWidth';
import { applyChatContentWidthCss } from '../lib/chatWidthCss';
import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useT, type MsgKey } from '../i18n';
import { SettingGroup, SettingInfoTip, SettingRow } from './SettingRow';
import { SettingsComposer } from './SettingsComposer';
import { VerboseTranscriptCard } from './SettingsVerboseTranscript';
import { type PaneProps, Section, Segmented } from './SettingsPrimitives';

const PRESET_LABEL_KEYS: Record<(typeof CHAT_CONTENT_WIDTH_PRESETS)[number], MsgKey> = {
  768: 'chatContentWidthPresetDefault',
  896: 'chatContentWidthPresetMedium',
  1024: 'chatContentWidthPresetWide',
  1152: 'chatContentWidthPresetMax',
};

/** 与 `ChatView.tsx` 右侧常驻快捷图标 rail（`w-12`）同宽，计算实际主对话列宽度时需扣除。 */
const CHAT_RIGHT_RAIL_WIDTH_PX = 48;
/** 与 `index.css` `.cs-range::-webkit-slider-thumb` 宽度一致，使填充条/上限刻度/主刻度对齐滑钮圆心。 */
const SLIDER_THUMB_PX = 16;

function widthPct(value: number): number {
  const span = CHAT_CONTENT_WIDTH_MAX - CHAT_CONTENT_WIDTH_MIN;
  return Math.max(0, Math.min(100, ((value - CHAT_CONTENT_WIDTH_MIN) / span) * 100));
}

function thumbPos(pct: number): string {
  const half = SLIDER_THUMB_PX / 2;
  return `calc(${half}px + (100% - ${SLIDER_THUMB_PX}px) * ${pct / 100})`;
}

function useViewportWidth(zoom: number): number {
  const [vw, setVw] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440,
  );
  useEffect(() => {
    const read = (): void => {
      if (window.innerWidth > 0) setVw(window.innerWidth);
    };
    // Chromium setZoomFactor 不触发 resize 事件：缩放变更后主动重读 CSS 视口宽。
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, [zoom]);
  return vw;
}

function ChatWidthCard({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  const zoom = settings.zoomFactor ?? 1;
  const viewportWidth = useViewportWidth(zoom);

  const savedWidth = clampChatContentWidth(settings.chatContentWidth);
  const [draftWidth, setDraftWidth] = useState(savedWidth);
  const dirtyWidthRef = useRef<number | null>(null);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const savedWidthRef = useRef(savedWidth);
  savedWidthRef.current = savedWidth;

  useEffect(() => {
    if (dirtyWidthRef.current === null) {
      setDraftWidth(savedWidth);
    }
  }, [savedWidth]);

  useEffect(
    () => () => {
      const pending = dirtyWidthRef.current;
      dirtyWidthRef.current = null;
      if (pending !== null && pending !== savedWidthRef.current) {
        commitRef.current({ chatContentWidth: sanitizeChatContentWidth(pending) });
      }
    },
    [],
  );

  const flushCommit = (value?: number): void => {
    const next = value !== undefined ? clampChatContentWidth(value) : dirtyWidthRef.current;
    dirtyWidthRef.current = null;
    if (next !== null && next !== savedWidthRef.current) {
      commitRef.current({ chatContentWidth: sanitizeChatContentWidth(next) });
    }
  };

  const handleDrag = (raw: number): void => {
    const next = clampChatContentWidth(raw);
    dirtyWidthRef.current = next;
    setDraftWidth(next);
    applyChatContentWidthCss(next);
  };

  const handleJump = (target: number): void => {
    const next = clampChatContentWidth(target);
    dirtyWidthRef.current = null;
    setDraftWidth(next);
    applyChatContentWidthCss(next);
    if (next !== savedWidthRef.current) {
      commit({ chatContentWidth: sanitizeChatContentWidth(next) });
    }
  };

  const effectiveSidebarW = sidebarCollapsed ? 0 : sidebarWidth;
  const mainAreaW = Math.max(0, viewportWidth - effectiveSidebarW - CHAT_RIGHT_RAIL_WIDTH_PX);
  const effectiveW = resolveEffectiveChatWidth(mainAreaW, draftWidth);
  const windowMaxW = Math.max(0, Math.round(mainAreaW - CHAT_CONTENT_OUTER_GUTTER_PX * 2));
  const clampedByWindow = draftWidth > effectiveW && windowMaxW > 0;
  // 仅在窗口上限落在滑块中间开区间内时显示琥珀上限刻度（避免 768 未钳制时在起点闪出假警告线）。
  const capPct =
    windowMaxW > CHAT_CONTENT_WIDTH_MIN && windowMaxW < CHAT_CONTENT_WIDTH_MAX
      ? widthPct(windowMaxW)
      : null;

  const sidebarRatio = viewportWidth > 0 ? (effectiveSidebarW / viewportWidth) * 100 : 0;
  const frameRatioInMain = mainAreaW > 0 ? Math.min(100, (effectiveW / mainAreaW) * 100) : 100;
  const tangentRatioInFrame = effectiveW > 0 ? Math.min(20, (CHAT_CONTENT_TANGENT_PX / effectiveW) * 100) : 0;
  const charsPerLine = estimateChatCharsPerLine(effectiveW);
  const fillPct = widthPct(draftWidth);
  const statusText = clampedByWindow
    ? t(sidebarCollapsed ? 'chatContentWidthClamped' : 'chatContentWidthClampedSidebar', {
        target: draftWidth,
        effective: effectiveW,
      })
    : t('chatContentWidthCharsHint', { chars: charsPerLine });

  return (
    <div
      data-settings-row
      data-settings-hint={t('chatContentWidthHint')}
      data-chat-width-card=""
      className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3.5"
    >
      {/* 标题行 + 等宽读数 + 重置按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-center gap-1 text-ui font-medium text-ink">
          <span>{t('chatContentWidth')}</span>
          <SettingInfoTip content={t('chatContentWidthHint')} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            data-chat-width-value=""
            className="min-w-[64px] whitespace-nowrap text-right font-mono text-ui font-medium tabular-nums text-ink"
          >
            {draftWidth} px
          </span>
          <button
            type="button"
            disabled={draftWidth === CHAT_CONTENT_WIDTH_DEFAULT}
            onClick={() => handleJump(CHAT_CONTENT_WIDTH_DEFAULT)}
            className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-ink-soft"
          >
            {t('chatContentWidthReset')}
          </button>
        </div>
      </div>

      {/* 实时等比例微缩布局示意图（镜像当前窗口与侧栏占比；D1/D2 无多余内框） */}
      <div
        aria-hidden="true"
        data-chat-width-preview=""
        className="mt-3 flex h-[132px] w-full overflow-hidden rounded-lg bg-bg-canvas"
      >
        {!sidebarCollapsed && (
          <div
            className="flex h-full shrink-0 flex-col gap-1.5 bg-bg-panel/60 px-2 py-2.5"
            style={{ width: `${Math.min(28, sidebarRatio)}%` }}
          >
            <div className="h-1.5 w-3/5 rounded-full bg-ink/12" />
            <div className="mt-1 h-2 w-full rounded bg-bg-active/80" />
            <div className="h-1.5 w-4/5 rounded-full bg-ink/10" />
            <div className="h-1.5 w-2/3 rounded-full bg-ink/10" />
          </div>
        )}
        <div className="relative flex min-w-0 flex-1 flex-col items-center justify-end bg-bg pb-2.5 pt-6">
          {/* 当前窗口生效外框 */}
          <div
            data-chat-width-preview-frame=""
            className="relative flex h-full flex-col justify-between transition-[width] duration-75"
            style={{ width: `${frameRatioInMain}%` }}
          >
            {/* 16px 圆角收束切点对齐虚线（正文 / TopRail / 输入框共线） */}
            <div
              className="pointer-events-none absolute inset-y-0 border-l border-dashed border-accent/35"
              style={{ left: `${tangentRatioInFrame}%` }}
            />
            <div
              className="pointer-events-none absolute inset-y-0 border-r border-dashed border-accent/35"
              style={{ right: `${tangentRatioInFrame}%` }}
            />

            {/* 模拟消息流（严格内缩至 16px 切点） */}
            <div
              className="flex flex-col gap-2 pt-0.5"
              style={{ paddingLeft: `${tangentRatioInFrame}%`, paddingRight: `${tangentRatioInFrame}%` }}
            >
              <div className="ml-auto h-3.5 w-[44%] rounded-full bg-bg-active/80" />
              <div className="flex flex-col gap-1">
                <div className="h-1.5 w-[92%] rounded-full bg-ink/15" />
                <div className="h-1.5 w-[74%] rounded-full bg-ink/12" />
                <div className="h-1.5 w-[84%] rounded-full bg-ink/10" />
              </div>
            </div>

            {/* 模拟 TopRail + 大圆角 Composer */}
            <div className="flex flex-col">
              <div
                className="flex h-3 items-center gap-1 rounded-t-md bg-bg-panel/90 px-1.5"
                style={{ marginLeft: `${tangentRatioInFrame}%`, marginRight: `${tangentRatioInFrame}%` }}
              >
                <div className="h-1 w-1 rounded-full bg-accent/60" />
                <div className="h-1 w-10 rounded-full bg-ink/15" />
              </div>
              <div className="flex h-7 w-full items-center justify-between rounded-[10px] bg-bg-input shadow-sm ring-1 ring-inset ring-line">
                <div
                  className="h-1.5 w-14 rounded-full bg-ink/14"
                  style={{ marginLeft: `${tangentRatioInFrame}%` }}
                />
                <div className="mr-1.5 h-3.5 w-3.5 rounded-full bg-accent/70" />
              </div>
            </div>
          </div>

          {clampedByWindow && (
            <span className="pointer-events-none absolute right-2 top-1.5 rounded-full bg-bg-panel/90 px-1.5 py-0.5 font-mono text-[10px] leading-none text-ink-faint tabular-nums">
              {t('chatContentWidthPreviewCap', { px: windowMaxW })}
            </span>
          )}
        </div>
      </div>

      {/* 16px 步进滑块 + 与滑钮圆心严格对齐的轨道填充与上限刻度 */}
      <div className="mt-4">
        <div className="relative flex h-5 items-center">
          <div className="pointer-events-none absolute inset-x-0 h-1 overflow-hidden rounded-full bg-line">
            <div
              className="h-full rounded-full bg-accent"
              style={{ width: thumbPos(fillPct) }}
            />
          </div>
          {capPct !== null && (
            <div
              aria-hidden="true"
              data-chat-width-cap-marker=""
              className="pointer-events-none absolute top-1/2 h-3 w-px -translate-y-1/2 bg-warn/80"
              style={{ left: thumbPos(capPct) }}
            />
          )}
          <input
            type="range"
            aria-label={t('chatContentWidth')}
            aria-valuetext={statusText}
            data-chat-width-slider=""
            min={CHAT_CONTENT_WIDTH_MIN}
            max={CHAT_CONTENT_WIDTH_MAX}
            step={CHAT_CONTENT_WIDTH_STEP}
            value={draftWidth}
            onChange={(e) => handleDrag(Number(e.target.value))}
            onPointerUp={() => flushCommit()}
            onPointerCancel={() => flushCommit()}
            onKeyUp={() => flushCommit()}
            onBlur={() => flushCommit()}
            onDoubleClick={() => handleJump(CHAT_CONTENT_WIDTH_DEFAULT)}
            className="cs-range relative z-10 w-full"
          />
        </div>

        {/* 4 个预设主刻度（点击直达；居中刻度对齐滑钮圆心，激活态用高对比 ink + 金点保证 WCAG AA） */}
        <div className="relative mt-1.5 h-6">
          {CHAT_CONTENT_WIDTH_PRESETS.map((preset, idx) => {
            const active = draftWidth === preset;
            const posClass =
              idx === 0
                ? 'left-0 translate-x-0 items-start'
                : idx === CHAT_CONTENT_WIDTH_PRESETS.length - 1
                  ? 'right-0 translate-x-0 items-end'
                  : '-translate-x-1/2 items-center';
            const style =
              idx === 0 || idx === CHAT_CONTENT_WIDTH_PRESETS.length - 1
                ? undefined
                : { left: thumbPos(widthPct(preset)) };
            return (
              <button
                key={preset}
                type="button"
                aria-pressed={active}
                data-chat-width-preset={preset}
                onClick={() => handleJump(preset)}
                style={style}
                className={`absolute top-0 flex flex-col gap-0.5 whitespace-nowrap rounded px-1 py-0.5 text-[11px] leading-none transition tabular-nums ${posClass} ${
                  active ? 'font-semibold text-ink' : 'text-ink-faint hover:text-ink'
                }`}
              >
                <span>
                  {t(PRESET_LABEL_KEYS[preset])} {preset}
                </span>
                {active && <span aria-hidden="true" className="h-1 w-1 rounded-full bg-accent" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* 动态读数 / 当前窗口钳制提示 */}
      <p
        data-chat-width-status=""
        className={`mt-2 text-[11.5px] leading-5 ${clampedByWindow ? 'text-warn' : 'text-ink-faint'}`}
      >
        {statusText}
      </p>
    </div>
  );
}

export function AppearancePane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const zoom = settings.zoomFactor ?? 1;

  // 代码折叠行数阈值：超过该行数的代码块自动折叠；0 = 不折叠。非法/空输入回退默认 20。
  const collapseLines = settings.codeCollapseThreshold ?? 20;
  const [collapseDraft, setCollapseDraft] = useState(String(collapseLines));
  useEffect(() => setCollapseDraft(String(collapseLines)), [collapseLines]);
  const saveCollapse = (): void => {
    const raw = collapseDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(0, Math.min(200, n)) : 20;
    setCollapseDraft(String(next));
    if (next !== collapseLines) commit({ codeCollapseThreshold: next });
  };

  // 右侧面板全局默认宽度：为未单独拖拽调宽的对话提供初始宽度（双击把手恢复此默认）。
  const panelW = settings.panelDefaultWidth ?? PANEL_WIDTH_DEFAULT;
  const [panelWDraft, setPanelWDraft] = useState(String(panelW));
  useEffect(() => setPanelWDraft(String(panelW)), [panelW]);
  const savePanelW = (): void => {
    const raw = panelWDraft.trim();
    const n = Math.round(Number(raw));
    const next =
      raw !== '' && Number.isFinite(n)
        ? Math.max(PANEL_WIDTH_MIN, Math.min(PANEL_WIDTH_MAX, n))
        : PANEL_WIDTH_DEFAULT;
    setPanelWDraft(String(next));
    if (next !== panelW) commit({ panelDefaultWidth: next });
  };

  // 文件树收起宽度：打开文件预览时文件树压缩到的宽度；非法/空输入回退默认 240。
  const treeW = settings.treeMiniWidth ?? 240;
  const [treeWDraft, setTreeWDraft] = useState(String(treeW));
  useEffect(() => setTreeWDraft(String(treeW)), [treeW]);
  const saveTreeW = (): void => {
    const raw = treeWDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(180, Math.min(320, n)) : 240;
    setTreeWDraft(String(next));
    if (next !== treeW) commit({ treeMiniWidth: next });
  };

  return (
    <div className="space-y-4">
      <SettingGroup>
        <SettingRow label={t('theme')}>
          <Segmented
            value={settings.themeMode}
            options={[
              { id: 'light', label: t('modeLight') },
              { id: 'white', label: t('modeWhite') },
              { id: 'dark', label: t('modeDark') },
              { id: 'system', label: t('modeSystem') },
            ]}
            onChange={(themeMode) => commit({ themeMode: themeMode as AppSettings['themeMode'] })}
          />
        </SettingRow>
        <SettingRow label={t('settingsZoom')} hint={t('settingsZoomHint', { pct: Math.round(zoom * 100) })}>
          <button
            onClick={() => {
              const next = Math.max(0.75, Math.min(1.5, Math.round((zoom - 0.1) * 100) / 100));
              void window.cyberslots.appZoomSet(next).then(() => useChatStore.getState().refreshSettings());
            }}
            className="rounded-lg border border-line bg-bg-input px-2.5 py-1 text-ui transition hover:bg-bg-hover"
          >
            -
          </button>
          <span className="min-w-14 text-center font-mono text-ui tabular-nums">{Math.round(zoom * 100)}%</span>
          <button
            onClick={() => {
              const next = Math.max(0.75, Math.min(1.5, Math.round((zoom + 0.1) * 100) / 100));
              void window.cyberslots.appZoomSet(next).then(() => useChatStore.getState().refreshSettings());
            }}
            className="rounded-lg border border-line bg-bg-input px-2.5 py-1 text-ui transition hover:bg-bg-hover"
          >
            +
          </button>
          <button
            onClick={() => {
              void window.cyberslots.appZoomSet(1).then(() => useChatStore.getState().refreshSettings());
            }}
            className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('settingsZoomReset')}
          </button>
        </SettingRow>
      </SettingGroup>

      <ChatWidthCard settings={settings} commit={commit} />

      <SettingGroup>
        <SettingRow label={t('settingsPanelWidth')} hint={t('settingsPanelWidthHint')}>
          <input
            value={panelWDraft}
            inputMode="numeric"
            onChange={(e) => setPanelWDraft(e.target.value)}
            onBlur={savePanelW}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
          />
          <button
            onClick={() => commit({ panelDefaultWidth: PANEL_WIDTH_DEFAULT })}
            className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('settingsWidthReset')}
          </button>
        </SettingRow>
        <SettingRow label={t('settingsTreeMiniWidth')} hint={t('settingsTreeMiniWidthHint')}>
          <input
            value={treeWDraft}
            inputMode="numeric"
            onChange={(e) => setTreeWDraft(e.target.value)}
            onBlur={saveTreeW}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
          />
          <button
            onClick={() => commit({ treeMiniWidth: 240 })}
            className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            {t('settingsWidthReset')}
          </button>
        </SettingRow>
        <SettingRow label={t('codeCollapseThreshold')} hint={t('codeCollapseThresholdHint')}>
          <input
            value={collapseDraft}
            inputMode="numeric"
            onChange={(e) => setCollapseDraft(e.target.value)}
            onBlur={saveCollapse}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
          />
        </SettingRow>
      </SettingGroup>

      <Section title={t('composerFeatureSettingsTitle')} hint={t('composerFeatureSettingsHint')}>
        <SettingsComposer settings={settings} commit={commit} />
      </Section>

      <VerboseTranscriptCard settings={settings} commit={commit} />
    </div>
  );
}
