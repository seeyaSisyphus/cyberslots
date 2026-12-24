/**
 * SettingsComposer — 桌面「外观 → 输入框功能区设置」：所见即所得（WYSIWYG）配置。
 *
 * 视觉结构直接对齐真实输入区：
 * - 上方为常驻展开的「+ 菜单」预览面板（可拖拽条目）；
 * - 下方为紧贴锚定的模拟输入框与底栏工具条；
 * - 电脑端支持区内上下/左右排序及跨区拖放（+ 菜单 ↔ 输入框底栏）；
 * - 手机端按 Option B 收敛：常规动作全部留在 + 菜单内排序，仅「放大输入框」可切「自动 / 仅加号」。
 */

import { useState, type DragEvent, type JSX } from 'react';
import {
  ArrowUp,
  Bookmark,
  Bot,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  GripVertical,
  Hand,
  Image as ImageIcon,
  Link2,
  Maximize2,
  Mic,
  Paperclip,
  Pin,
  Plus,
  Target,
  Zap,
} from 'lucide-react';

import {
  DESKTOP_PREVIEW_CARD_WIDTH,
  MOBILE_ACTIVE_SHORTCUT_ACTIONS,
  MOBILE_PREVIEW_CARD_WIDTH,
  buildComposerModelProviderModePatch,
  buildComposerWysiwygDropPatch,
  buildComposerZoneTogglePatch,
  composerPreviewCardWidth,
  formatComposerActionEngineNote,
  resolveComposerActionEngineSupport,
  resolveComposerBarLayout,
  resolveComposerMobileActiveShortcuts,
  resolveComposerModelProviderMode,
  resolveComposerPlacement,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  resolveComposerWysiwygDropIndex,
  resolveComposerWysiwygZones,
  type ComposerActionId,
  type ComposerLayout,
  type ComposerLayoutPatch,
  type ComposerModelProviderMode,
  type ComposerPlatform,
  type ComposerWysiwygZone,
} from '@shared/composerLayout';
import { PREVIEW_SHORTCUT_RIGHT_FADE_MASK } from '@shared/fadeMasks';
import { isDesktopVoiceEnabled } from '@shared/stt';
import { useT, type MsgKey } from '../i18n';
import { ModelPillLabel } from './ModelPillLabel';
import { RaceHorse } from './RaceHorse';
import { Select } from './Select';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { Segmented, SETTINGS_BTN_GHOST_CLS, type PaneProps } from './SettingsPrimitives';
import { Tip } from './Tip';
import TowerGlyph from './TowerGlyph';

const ACTION_LABEL_KEYS: Record<ComposerActionId, MsgKey> = {
  plan: 'modePlan',
  prompts: 'composerSettingsActionPrompts',
  permission: 'permission',
  swarm: 'composerSettingsActionSwarm',
  tower: 'composerSettingsActionTower',
  race: 'settingsRace',
  xagent: 'xagentTitle',
  sessionLink: 'composerSettingsActionSessionLink',
  goal: 'goal',
  files: 'composerSettingsActionFiles',
  photos: 'composerSettingsActionPhotos',
  expand: 'composerSettingsActionExpand',
};

function ActionGlyph({
  action,
  size = 13,
  className = 'shrink-0 text-ink-soft',
}: {
  action: ComposerActionId;
  size?: number;
  className?: string;
}): JSX.Element {
  switch (action) {
    case 'plan':
      return <ClipboardList size={size} className={className} />;
    case 'prompts':
      return <Bookmark size={size} className={className} />;
    case 'permission':
      return <Hand size={size} className={className} />;
    case 'swarm':
      return <Zap size={size} className={className} />;
    case 'tower':
      return (
        <span className={`inline-flex shrink-0 items-center ${className}`}>
          <TowerGlyph size={size} />
        </span>
      );
    case 'race':
      return <RaceHorse size={size} className={className} />;
    case 'xagent':
      return <Bot size={size} className={className} />;
    case 'sessionLink':
      return <Link2 size={size} className={className} />;
    case 'goal':
      return <Target size={size} className={className} />;
    case 'files':
      return <Paperclip size={size} className={className} />;
    case 'photos':
      return <ImageIcon size={size} className={className} />;
    case 'expand':
      return <Maximize2 size={size} className={className} />;
  }
}

interface DropTargetState {
  zone: ComposerWysiwygZone;
  index: number;
  hoverAction?: ComposerActionId;
  edge?: 'before' | 'after';
}

function resolvePointerEdge(
  e: DragEvent<HTMLElement>,
  axis: 'vertical' | 'horizontal',
): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect();
  if (axis === 'vertical') {
    if (rect.height <= 0 || !Number.isFinite(e.clientY) || e.clientY <= 0) return 'before';
    return e.clientY >= rect.top + rect.height / 2 ? 'after' : 'before';
  }
  if (rect.width <= 0 || !Number.isFinite(e.clientX) || e.clientX <= 0) return 'before';
  return e.clientX >= rect.left + rect.width / 2 ? 'after' : 'before';
}

export function SettingsComposer({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const [platform, setPlatform] = useState<ComposerPlatform>('desktop');
  const [dragging, setDragging] = useState<ComposerActionId | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTargetState | null>(null);

  const layout: ComposerLayout | undefined = settings.composerLayout;
  const writeLayout = (patch: ComposerLayoutPatch): void => {
    commit({ composerLayout: patch });
  };

  const zones = resolveComposerWysiwygZones(layout, platform);
  const cardWidth = composerPreviewCardWidth(platform);
  const voiceEnabled = !!settings.stt?.enabled;
  const desktopVoiceEnabled = isDesktopVoiceEnabled(settings.stt);
  const previewVoiceEnabled = platform === 'mobile' ? voiceEnabled : desktopVoiceEnabled;
  const showModelProvider = resolveComposerShowModelProvider(layout, platform);
  const modelProviderMode = resolveComposerModelProviderMode(layout, platform);
  const showProviderHost = resolveComposerShowProviderHost(layout, platform);
  const sampleProvider = modelProviderMode === 'always' ? 'Anthropic' : 'Claude';
  const sampleProviderParts = {
    provider: sampleProvider,
    model: 'Sonnet',
    combined: `${sampleProvider}/Sonnet`,
    alreadyPrefixed: false,
  };
  const bar = resolveComposerBarLayout({
    platform,
    cardWidth,
    layout,
    hasVoice: previewVoiceEnabled,
    showCornerToggle: false,
    modelProviderLabel: showModelProvider ? sampleProviderParts.provider : '',
    modelLabel: sampleProviderParts.model,
    effortLabel: platform === 'desktop' ? 'Max' : '',
    hasContextRing: true,
  });

  const inlineOverflowCount =
    platform === 'desktop' ? zones.inline.filter((id) => bar.hide[id]).length : 0;
  const mobileShortcuts = resolveComposerMobileActiveShortcuts(layout);

  const applyDrop = (action: ComposerActionId, targetZone: ComposerWysiwygZone, targetIndex?: number): void => {
    const patch = buildComposerWysiwygDropPatch({
      layout,
      platform,
      action,
      targetZone,
      targetIndex,
    });
    if (patch) writeLayout(patch);
  };

  const toggleZonePlacement = (action: ComposerActionId, targetZone: ComposerWysiwygZone): void => {
    if (platform !== 'desktop') return;
    const patch = buildComposerZoneTogglePatch(layout, platform, action, targetZone);
    if (patch) writeLayout(patch);
  };

  const handleDragStart = (e: DragEvent, action: ComposerActionId): void => {
    setDragging(action);
    e.dataTransfer?.setData('text/plain', action);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  };

  const handleDropOnTarget = (
    e: DragEvent,
    targetZone: ComposerWysiwygZone,
    targetIndex?: number,
  ): void => {
    e.preventDefault();
    e.stopPropagation();
    if (platform === 'mobile' && targetZone !== 'menu') {
      setDragging(null);
      setDropTarget(null);
      return;
    }
    const rawId = e.dataTransfer?.getData('text/plain') || dragging;
    if (rawId && (zones.menu.includes(rawId as ComposerActionId) || zones.inline.includes(rawId as ComposerActionId))) {
      applyDrop(rawId as ComposerActionId, targetZone, targetIndex);
    }
    setDragging(null);
    setDropTarget(null);
  };

  const handleDragOverItem = (
    e: DragEvent<HTMLElement>,
    targetZone: ComposerWysiwygZone,
    hoverAction: ComposerActionId,
    fallbackIndex: number,
  ): void => {
    if (!dragging || dragging === hoverAction) return;
    e.preventDefault();
    e.stopPropagation();
    const edge = resolvePointerEdge(e, targetZone === 'menu' ? 'vertical' : 'horizontal');
    const resolved = resolveComposerWysiwygDropIndex({
      zoneItems: zones[targetZone],
      dragging,
      hoverAction,
      edge,
    });
    setDropTarget({
      zone: targetZone,
      index: resolved ?? fallbackIndex,
      hoverAction,
      edge,
    });
  };

  const handleDropOnItem = (
    e: DragEvent<HTMLElement>,
    targetZone: ComposerWysiwygZone,
    hoverAction: ComposerActionId,
    fallbackIndex: number,
  ): void => {
    const rawId = (e.dataTransfer?.getData('text/plain') || dragging) as ComposerActionId | null;
    if (rawId && rawId === hoverAction) {
      e.preventDefault();
      e.stopPropagation();
      resetDrag();
      return;
    }
    const edge = resolvePointerEdge(e, targetZone === 'menu' ? 'vertical' : 'horizontal');
    const resolved = rawId
      ? resolveComposerWysiwygDropIndex({
          zoneItems: zones[targetZone],
          dragging: rawId,
          hoverAction,
          edge,
        })
      : null;
    handleDropOnTarget(e, targetZone, resolved ?? fallbackIndex);
  };

  const resetDrag = (): void => {
    setDragging(null);
    setDropTarget(null);
  };

  const engineNoteOf = (action: ComposerActionId): string | undefined =>
    formatComposerActionEngineNote(resolveComposerActionEngineSupport(action), {
      only: (engines) => t('composerSettingsEngineOnly', { engines }),
      unsupported: (engines) => t('composerSettingsEngineUnsupported', { engines }),
      dshMode: t('composerSettingsEngineDshMode'),
    });

  return (
    <div className="space-y-4">
      <SettingGroup>
        <SettingRow label={t('composerSettingsDevice')} hint={t('composerSettingsDeviceHintUnified')}>
          <Segmented
            value={platform}
            options={[
              { id: 'desktop', label: t('composerSettingsDesktop') },
              { id: 'mobile', label: t('composerSettingsMobile') },
            ]}
            onChange={(next) => {
              if (next === 'desktop' || next === 'mobile') {
                resetDrag();
                setPlatform(next);
              }
            }}
          />
          <button
            type="button"
            className={SETTINGS_BTN_GHOST_CLS}
            onClick={() => writeLayout({ [platform]: null })}
          >
            {t('composerSettingsResetDevice')}
          </button>
        </SettingRow>

        <div className="space-y-3 px-4 py-3.5" data-composer-preview={platform}>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-faint">
            <span>
              {t('composerSettingsPreview')} ·{' '}
              {platform === 'desktop'
                ? t('composerSettingsPreviewDesktopLabel', { width: DESKTOP_PREVIEW_CARD_WIDTH })
                : t('composerSettingsPreviewMobileLabel', { width: MOBILE_PREVIEW_CARD_WIDTH })}
            </span>
            <span className="flex items-center gap-2">
              {platform === 'mobile' && (
                <span>
                  {voiceEnabled ? t('composerSettingsVoiceStatusOn') : t('composerSettingsVoiceStatusOff')}
                </span>
              )}
              <span>{t('composerSettingsPreviewPlus', { n: zones.menu.length + (platform === 'desktop' && desktopVoiceEnabled && bar.hideVoice ? 1 : 0) })}</span>
            </span>
          </div>

          <p className="text-[11.5px] leading-relaxed text-ink-soft">
            {platform === 'mobile' ? t('composerSettingsMobileOptionBNote') : t('composerSettingsReorderHint')}
          </p>

          {/* 所见即所得主舞台：上方展开的「+ 菜单」+ 下方锚定的模拟输入框 */}
          <div
            style={{ maxWidth: cardWidth }}
            className={`flex w-full flex-col gap-2.5 ${platform === 'mobile' ? 'mx-auto' : ''}`}
          >
            {/* 1) 常驻展开的 + 菜单面板（Zone: menu） */}
            <div
              data-composer-zone="menu"
              onDragOver={(e) => {
                if (!dragging) return;
                e.preventDefault();
                setDropTarget({ zone: 'menu', index: zones.menu.length });
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDropTarget((cur) => (cur?.zone === 'menu' ? null : cur));
                }
              }}
              onDrop={(e) => handleDropOnTarget(e, 'menu', zones.menu.length)}
              className={`w-full max-w-[332px] rounded-xl border bg-bg p-1.5 shadow-sm transition-colors ${
                dropTarget?.zone === 'menu' && dropTarget.hoverAction === undefined && dropTarget.index === zones.menu.length
                  ? 'border-accent/60 bg-accent-soft/15'
                  : 'border-line'
              }`}
            >
              <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-ink-faint">
                <span>{t('composerSettingsPlusMenuZone')}</span>
                <span>{zones.menu.length + (platform === 'desktop' && desktopVoiceEnabled && bar.hideVoice ? 1 : 0)}</span>
              </div>

              {zones.menu.length === 0 && !(platform === 'desktop' && desktopVoiceEnabled && bar.hideVoice) ? (
                <div className="my-1 rounded-lg border border-dashed border-line px-3 py-2.5 text-center text-[11px] text-ink-faint">
                  {t('composerSettingsPlusMenuEmpty')}
                </div>
              ) : (
                <div className="divide-y divide-line/40">
                  {zones.menu.map((action, index) => {
                    const label = t(ACTION_LABEL_KEYS[action]);
                    const engineNote = engineNoteOf(action);
                    const expandPlacement = resolveComposerPlacement(layout, platform, 'expand') ?? 'auto';
                    const isHoverTarget =
                      dropTarget?.zone === 'menu' && dropTarget.hoverAction === action && dragging !== action;
                    const edgeCls = isHoverTarget
                      ? dropTarget.edge === 'after'
                        ? 'bg-accent-soft/35 border-b-2 border-b-accent'
                        : 'bg-accent-soft/35 border-t-2 border-t-accent'
                      : 'hover:bg-bg-hover/65';

                    return (
                      <div
                        key={action}
                        data-settings-row
                        data-composer-action-row={action}
                        data-composer-zone-item={action}
                        draggable
                        onDragStart={(e) => handleDragStart(e, action)}
                        onDragOver={(e) => handleDragOverItem(e, 'menu', action, index)}
                        onDrop={(e) => handleDropOnItem(e, 'menu', action, index)}
                        onDragEnd={resetDrag}
                        className={`flex items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors ${edgeCls} ${
                          dragging === action ? 'opacity-50' : ''
                        }`}
                      >
                        <span
                          aria-label={`${t('composerSettingsDragReorder')} ${label}`}
                          className="flex h-5 w-4 shrink-0 cursor-grab items-center justify-center text-ink-faint active:cursor-grabbing"
                        >
                          <GripVertical size={12} />
                        </span>
                        <ActionGlyph action={action} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12px] font-medium text-ink">{label}</div>
                          {engineNote && (
                            <div className="truncate text-[10.5px] leading-tight text-ink-faint">{engineNote}</div>
                          )}
                        </div>

                        {action === 'expand' && (
                          <Tip content={t('composerSettingsExpandModeTip')}>
                            <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
                              <Segmented
                                small
                                value={expandPlacement === 'menu' ? 'menu' : 'auto'}
                                options={[
                                  { id: 'auto', label: t('composerSettingsExpandAuto') },
                                  { id: 'menu', label: t('composerSettingsExpandMenuOnly') },
                                ]}
                                onChange={(next) => {
                                  if (next === 'auto' || next === 'menu') {
                                    writeLayout({ [platform]: { placements: { expand: next } } });
                                  }
                                }}
                              />
                            </div>
                          </Tip>
                        )}

                        <div className="flex shrink-0 items-center gap-0.5">
                          <Tip content={t('composerSettingsMoveUp')}>
                            <button
                              type="button"
                              aria-label={`${t('composerSettingsMoveUp')} ${label}`}
                              disabled={index === 0}
                              onClick={(e) => {
                                e.stopPropagation();
                                applyDrop(action, 'menu', index - 1);
                              }}
                              className="flex h-5 w-5 items-center justify-center rounded border border-line/60 bg-bg-panel text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <ChevronUp size={11} />
                            </button>
                          </Tip>
                          <Tip content={t('composerSettingsMoveDown')}>
                            <button
                              type="button"
                              aria-label={`${t('composerSettingsMoveDown')} ${label}`}
                              disabled={index === zones.menu.length - 1}
                              onClick={(e) => {
                                e.stopPropagation();
                                applyDrop(action, 'menu', index + 1);
                              }}
                              className="flex h-5 w-5 items-center justify-center rounded border border-line/60 bg-bg-panel text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <ChevronDown size={11} />
                            </button>
                          </Tip>
                          {platform === 'desktop' && (
                            <Tip content={t('composerSettingsMoveToBar')}>
                              <button
                                type="button"
                                aria-label={`${t('composerSettingsMoveToBar')} ${label}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleZonePlacement(action, 'inline');
                                }}
                                className="flex h-5 w-5 items-center justify-center rounded border border-line/60 bg-bg-panel text-ink-soft transition hover:border-accent/50 hover:bg-accent-soft/40 hover:text-accent"
                              >
                                <Pin size={10.5} />
                              </button>
                            </Tip>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {platform === 'desktop' && desktopVoiceEnabled && bar.hideVoice && (
                    <div
                      data-composer-preview-voice-menu="on"
                      className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-ink-soft"
                    >
                      <span className="w-4 shrink-0" aria-hidden="true" />
                      <Mic size={13} className="shrink-0 text-ink-faint" />
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{t('sttTitle')}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 2) 模拟输入框卡片（下方底栏包含 + 与内联拖放区 / 手机只读态） */}
            <div className="rounded-xl border border-line bg-bg px-3 py-2.5 shadow-xs">
              <div className="pb-2 text-[12px] text-ink-faint/80">
                {t('composerSettingsPlaceholderSample')}
              </div>

              <div className="flex items-center gap-1.5 border-t border-line/50 pt-2">
                <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-bg-panel px-2 text-[11px] font-medium text-ink-soft">
                  Codex
                </span>
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint">
                  <Plus size={14} />
                </span>

                {platform === 'desktop' ? (
                  <div
                    data-composer-zone="inline"
                    onDragOver={(e) => {
                      if (!dragging) return;
                      e.preventDefault();
                      setDropTarget({ zone: 'inline', index: zones.inline.length });
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setDropTarget((cur) => (cur?.zone === 'inline' ? null : cur));
                      }
                    }}
                    onDrop={(e) => handleDropOnTarget(e, 'inline', zones.inline.length)}
                    className={`flex min-h-[28px] min-w-0 flex-1 flex-wrap items-center gap-0.5 rounded-full px-0.5 py-0.5 transition-colors ${
                      dropTarget?.zone === 'inline'
                        ? 'bg-accent-soft/25 ring-1 ring-dashed ring-accent/60'
                        : ''
                    }`}
                  >
                    {zones.inline.length === 0 ? (
                      <span className="px-1.5 text-[11px] text-ink-faint">
                        {t('composerSettingsInlineBarEmpty')}
                      </span>
                    ) : (
                      zones.inline.map((action, index) => {
                        const label = t(ACTION_LABEL_KEYS[action]);
                        const note = engineNoteOf(action);
                        const willCollapse = bar.hide[action];
                        const isHoverTarget =
                          dropTarget?.zone === 'inline' && dropTarget.hoverAction === action && dragging !== action;
                        const tipParts = [
                          label,
                          note,
                          willCollapse ? t('composerSettingsWillCollapseHint') : undefined,
                          t('composerSettingsMoveToMenu'),
                        ].filter(Boolean);
                        const edgeShadow = isHoverTarget
                          ? dropTarget.edge === 'after'
                            ? 'shadow-[inset_-2px_0_0_var(--accent)]'
                            : 'shadow-[inset_2px_0_0_var(--accent)]'
                          : '';

                        return (
                          <Tip
                            key={action}
                            content={tipParts.join(' · ')}
                          >
                            <button
                              type="button"
                              data-composer-action-row={action}
                              data-composer-zone-item={action}
                              aria-label={`${t('composerSettingsMoveToMenu')} ${label}`}
                              draggable
                              onDragStart={(e) => handleDragStart(e, action)}
                              onDragOver={(e) => handleDragOverItem(e, 'inline', action, index)}
                              onDrop={(e) => handleDropOnItem(e, 'inline', action, index)}
                              onDragEnd={resetDrag}
                              onClick={() => toggleZonePlacement(action, 'menu')}
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowLeft' && index > 0) {
                                  e.preventDefault();
                                  applyDrop(action, 'inline', index - 1);
                                } else if (e.key === 'ArrowRight' && index < zones.inline.length - 1) {
                                  e.preventDefault();
                                  applyDrop(action, 'inline', index + 1);
                                }
                              }}
                              className={`flex h-7 cursor-grab items-center justify-center rounded-full px-2.5 transition active:scale-[0.98] active:cursor-grabbing ${edgeShadow} ${
                                isHoverTarget
                                  ? 'bg-accent-soft text-accent'
                                  : willCollapse
                                    ? 'bg-warn/12 text-warn hover:bg-warn/20'
                                    : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
                              } ${dragging === action ? 'opacity-50' : ''}`}
                            >
                              <ActionGlyph action={action} size={13} className="shrink-0" />
                            </button>
                          </Tip>
                        );
                      })
                    )}
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-1 items-center gap-1 px-1">
                    {mobileShortcuts && (
                      /* 窄宽退避：快捷图标胶囊是本行唯一可缩项（其余皆 shrink-0），放不下的图标在右缘羽化 ——
                         模型胶囊与发送钮死守宽度，发送钮恒在卡内（契约 659）。 */
                      <span
                        data-composer-preview-shortcuts="on"
                        className="flex min-w-0 shrink-[100000] items-center overflow-hidden rounded-full bg-accent-soft/55 py-0.5 text-[10px] font-medium text-accent"
                      >
                        <span
                          className="flex min-w-0 items-center gap-1 px-3"
                          style={{
                            maskImage: PREVIEW_SHORTCUT_RIGHT_FADE_MASK,
                            WebkitMaskImage: PREVIEW_SHORTCUT_RIGHT_FADE_MASK,
                          }}
                        >
                          {MOBILE_ACTIVE_SHORTCUT_ACTIONS.map((action) => (
                            <ActionGlyph key={action} action={action} size={10} className="shrink-0 text-accent" />
                          ))}
                        </span>
                      </span>
                    )}
                  </div>
                )}

                <div className="ml-auto flex shrink-0 items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] font-medium text-ink-soft">
                    <ModelPillLabel
                      parts={sampleProviderParts}
                      showProvider={showModelProvider && !bar.hideModelProvider}
                    />
                    {platform === 'desktop' && !bar.hideEffort && (
                      <>
                        <span className="text-line">|</span>
                        <span>Max</span>
                      </>
                    )}
                  </span>
                  {!bar.hideContextRing && <span className="h-3.5 w-3.5 rounded-full border-2 border-ink-faint/40" />}
                  {previewVoiceEnabled && !bar.hideVoice && (
                    <span
                      data-composer-preview-voice="on"
                      className="inline-flex h-5 w-5 items-center justify-center rounded-full text-ink-soft"
                    >
                      <Mic size={11.5} />
                    </span>
                  )}
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-white">
                    <ArrowUp size={12} />
                  </span>
                </div>
              </div>
              {showProviderHost && (
                <div
                  data-composer-preview-host="1"
                  className="mt-1 flex justify-end pr-8 font-mono text-[10px] text-ink-faint/80"
                >
                  relay.example.com
                </div>
              )}
            </div>
          </div>

          {platform === 'desktop' && (
            <p className="text-[11px] leading-relaxed text-ink-faint">
              {inlineOverflowCount > 0
                ? t('composerSettingsPreviewTight', {
                    total: zones.inline.length,
                    collapsed: inlineOverflowCount,
                  })
                : t('composerSettingsPreviewFits')}
            </p>
          )}
        </div>

        <SettingRow
          label={t('composerSettingsShowModelProvider')}
          hint={t('composerSettingsShowModelProviderHint')}
          status={
            showModelProvider && bar.hideModelProvider ? (
              <span className="text-[11px] text-ink-faint">
                {t('composerSettingsPreviewProviderHidden')}
              </span>
            ) : undefined
          }
        >
          <Select
            value={modelProviderMode}
            onChange={(next) =>
              writeLayout(buildComposerModelProviderModePatch(platform, next as ComposerModelProviderMode))
            }
            aria-label={t('composerSettingsShowModelProvider')}
            className="h-7 min-w-[168px] rounded-lg border border-line/70 bg-bg-input px-2.5 text-[12px] text-ink"
          >
            <option value="multi">{t('composerSettingsShowModelProviderModeMulti')}</option>
            <option value="always">{t('composerSettingsShowModelProviderModeAlways')}</option>
            <option value="never">{t('composerSettingsShowModelProviderModeNever')}</option>
          </Select>
        </SettingRow>

        <SettingRow
          label={t('composerSettingsShowProviderHost')}
          hint={t('composerSettingsShowProviderHostHint')}
        >
          <Toggle
            checked={showProviderHost}
            onChange={(next) => writeLayout({ [platform]: { showProviderHost: next } })}
            ariaLabel={t('composerSettingsShowProviderHost')}
          />
        </SettingRow>

        {platform === 'mobile' && (
          <SettingRow
            label={t('composerSettingsMobileShortcuts')}
            hint={t('composerSettingsMobileShortcutsHint')}
          >
            <Toggle
              checked={mobileShortcuts}
              onChange={(next) => writeLayout({ mobileActiveShortcuts: next })}
              ariaLabel={t('composerSettingsMobileShortcuts')}
            />
          </SettingRow>
        )}
      </SettingGroup>
    </div>
  );
}
