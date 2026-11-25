/**
 * SettingsComposer — 桌面「通用 → 输入框功能区设置」：按设备（desktop / mobile）
 * 统一配置输入框功能栏的排列顺序与显示位置，不再按引擎拆开配置。
 */

import { useState, type JSX } from 'react';
import {
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  GripVertical,
  Hand,
  Image as ImageIcon,
  Maximize2,
  Mic,
  Paperclip,
  Plus,
  Target,
  Zap,
} from 'lucide-react';

import {
  DESKTOP_PREVIEW_CARD_WIDTH,
  MOBILE_PREVIEW_CARD_WIDTH,
  buildComposerDeviceCopyPatch,
  composerPlacementOptions,
  formatComposerActionEngineNote,
  moveComposerActionInOrder,
  resolveComposerActionEngineSupport,
  resolveComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerOrderedActions,
  resolveComposerPlacement,
  type ComposerActionId,
  type ComposerLayout,
  type ComposerLayoutPatch,
  type ComposerPlacement,
  type ComposerPlatform,
} from '@shared/composerLayout';
import { useT, type MsgKey } from '../i18n';
import { RaceHorse } from './RaceHorse';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { Segmented, SETTINGS_BTN_GHOST_CLS, type PaneProps } from './SettingsPrimitives';
import TowerGlyph from './TowerGlyph';

const ACTION_LABEL_KEYS: Record<ComposerActionId, MsgKey> = {
  plan: 'modePlan',
  permission: 'permission',
  swarm: 'composerSettingsActionSwarm',
  tower: 'composerSettingsActionTower',
  race: 'settingsRace',
  xagent: 'xagentTitle',
  goal: 'goal',
  files: 'composerSettingsActionFiles',
  photos: 'composerSettingsActionPhotos',
  voice: 'settingsToolVoice',
  expand: 'composerSettingsActionExpand',
};

function ActionGlyph({ action }: { action: ComposerActionId }): JSX.Element {
  switch (action) {
    case 'plan':
      return <ClipboardList size={13} className="shrink-0 text-ink-soft" />;
    case 'permission':
      return <Hand size={13} className="shrink-0 text-ink-soft" />;
    case 'swarm':
      return <Zap size={13} className="shrink-0 text-ink-soft" />;
    case 'tower':
      return <TowerGlyph size={13} />;
    case 'race':
      return <RaceHorse size={13} className="shrink-0 text-ink-soft" />;
    case 'xagent':
      return <Bot size={13} className="shrink-0 text-ink-soft" />;
    case 'goal':
      return <Target size={13} className="shrink-0 text-ink-soft" />;
    case 'files':
      return <Paperclip size={13} className="shrink-0 text-ink-soft" />;
    case 'photos':
      return <ImageIcon size={13} className="shrink-0 text-ink-soft" />;
    case 'voice':
      return <Mic size={13} className="shrink-0 text-ink-soft" />;
    case 'expand':
      return <Maximize2 size={13} className="shrink-0 text-ink-soft" />;
  }
}

function ComposerLayoutPreview({
  platform,
  layout,
}: {
  platform: ComposerPlatform;
  layout: ComposerLayout | undefined;
}): JSX.Element {
  const t = useT();
  const cardWidth = platform === 'desktop' ? DESKTOP_PREVIEW_CARD_WIDTH : MOBILE_PREVIEW_CARD_WIDTH;
  const bar = resolveComposerBarLayout({
    platform,
    cardWidth,
    layout,
    showCornerToggle: false,
    hasContextRing: true,
  });
  const menuActions = resolveComposerMenuActions({
    platform,
    layout,
    hide: bar.hide,
  });
  const inlineLeft = bar.orderedActions.filter(
    (action) => !bar.hide[action] && !(platform === 'mobile' && action === 'voice'),
  );
  const inlineVoice = platform === 'mobile' && !bar.hide.voice;
  const inlineConfigured = bar.orderedActions.filter(
    (action) => resolveComposerPlacement(layout, platform, action) === 'inline',
  );
  const collapsedInline = inlineConfigured.filter((action) => bar.hide[action]).length;

  return (
    <div data-composer-preview className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <span className="font-medium text-ink-soft">
          {t('composerSettingsPreview')} ·{' '}
          {platform === 'desktop'
            ? t('composerSettingsPreviewDesktopLabel', { width: DESKTOP_PREVIEW_CARD_WIDTH })
            : t('composerSettingsPreviewMobileLabel', { width: MOBILE_PREVIEW_CARD_WIDTH })}
        </span>
        <span className="rounded-full border border-line/70 bg-bg px-2 py-0.5 text-[10.5px] text-ink-soft">
          {t('composerSettingsPreviewPlus', { n: menuActions.length })}
        </span>
      </div>

      <div
        className={`mt-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-bg px-2.5 py-1.5 ${
          platform === 'mobile' ? 'max-w-[347px]' : ''
        }`}
      >
        <div className="flex min-w-0 items-center gap-1">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-bg-panel text-ink-soft">
            <Plus size={12} />
          </span>
          {inlineLeft.map((action) => (
            <span
              key={action}
              title={t(ACTION_LABEL_KEYS[action])}
              data-preview-inline-action={action}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-bg-panel/80 text-ink-soft"
            >
              <ActionGlyph action={action} />
            </span>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span className="rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] text-ink-faint">
            Model
          </span>
          <span className="h-3.5 w-3.5 rounded-full border border-ink-faint/40" />
          {inlineVoice && (
            <span
              title={t('settingsToolVoice')}
              data-preview-inline-action="voice"
              className="flex h-6 w-6 items-center justify-center rounded-full bg-bg-panel/80 text-ink-soft"
            >
              <Mic size={12} />
            </span>
          )}
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-white">
            <ArrowUp size={12} />
          </span>
        </div>
      </div>

      <p className={`mt-1.5 text-[11px] leading-relaxed ${collapsedInline > 0 ? 'text-warn' : 'text-ink-faint'}`}>
        {collapsedInline > 0
          ? t('composerSettingsPreviewTight', {
              total: inlineConfigured.length,
              collapsed: collapsedInline,
            })
          : t('composerSettingsPreviewFits')}
      </p>
    </div>
  );
}

export function SettingsComposer({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const [platform, setPlatform] = useState<ComposerPlatform>('desktop');
  const [armedAction, setArmedAction] = useState<ComposerActionId | null>(null);
  const [draggingAction, setDraggingAction] = useState<ComposerActionId | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const writeLayout = (layout: ComposerLayoutPatch): void => {
    commit({ composerLayout: layout });
  };

  const orderedActions = resolveComposerOrderedActions(settings.composerLayout, platform);

  const setPlacement = (action: ComposerActionId, placement: ComposerPlacement): void => {
    writeLayout({ [platform]: { placements: { [action]: placement } } });
  };

  const commitOrder = (nextOrder: ComposerActionId[]): void => {
    writeLayout({ [platform]: { order: nextOrder } });
  };

  const moveAction = (fromIndex: number, toIndex: number): void => {
    if (fromIndex === toIndex || toIndex < 0 || toIndex >= orderedActions.length) return;
    commitOrder(moveComposerActionInOrder(orderedActions, fromIndex, toIndex));
  };

  const copyFromOtherDevice = (): void => {
    const source: ComposerPlatform = platform === 'desktop' ? 'mobile' : 'desktop';
    writeLayout(buildComposerDeviceCopyPatch(settings.composerLayout, source, platform));
  };

  const resetDevice = (): void => {
    writeLayout({ [platform]: null });
  };

  const mobileShortcuts = resolveComposerMobileActiveShortcuts(settings.composerLayout);
  const sourceDeviceLabel = t(
    platform === 'desktop' ? 'composerSettingsMobile' : 'composerSettingsDesktop',
  );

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
              if (next === 'desktop' || next === 'mobile') setPlatform(next);
            }}
          />
        </SettingRow>

        <ComposerLayoutPreview platform={platform} layout={settings.composerLayout} />

        <SettingRow label={t('composerSettingsActions')}>
          <button type="button" className={SETTINGS_BTN_GHOST_CLS} onClick={copyFromOtherDevice}>
            {t('composerSettingsCopyFrom', { device: sourceDeviceLabel })}
          </button>
          <button type="button" className={SETTINGS_BTN_GHOST_CLS} onClick={resetDevice}>
            {t('composerSettingsResetDevice')}
          </button>
        </SettingRow>
      </SettingGroup>

      <SettingGroup>
        <div className="px-4 py-2 text-[11.5px] text-ink-faint">
          {t('composerSettingsReorderHint')}
        </div>
        {orderedActions.map((action, index) => {
          const label = t(ACTION_LABEL_KEYS[action]);
          const current = resolveComposerPlacement(settings.composerLayout, platform, action) ?? 'menu';
          const options = composerPlacementOptions(action).map((placement) => ({
            id: placement,
            label: t(
              placement === 'auto'
                ? 'composerSettingsPositionAuto'
                : placement === 'inline'
                  ? 'composerSettingsPositionInline'
                  : 'composerSettingsPositionMenu',
            ),
          }));
          const support = resolveComposerActionEngineSupport(action);
          const engineNote = formatComposerActionEngineNote(support, {
            only: (engines) => t('composerSettingsEngineOnly', { engines }),
            unsupported: (engines) => t('composerSettingsEngineUnsupported', { engines }),
            dshMode: t('composerSettingsEngineDshMode'),
          });
          const isDropTarget = dragOverIndex === index && draggingAction !== action;

          return (
            <div
              key={action}
              data-settings-row
              data-composer-action-row={action}
              draggable={armedAction === action}
              onDragStart={(e) => {
                setDraggingAction(action);
                e.dataTransfer?.setData('text/plain', action);
              }}
              onDragOver={(e) => {
                if (!draggingAction) return;
                e.preventDefault();
                if (dragOverIndex !== index) setDragOverIndex(index);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const droppedId = (e.dataTransfer?.getData('text/plain') || draggingAction) as ComposerActionId;
                const fromIndex = orderedActions.indexOf(droppedId);
                if (fromIndex >= 0 && fromIndex !== index) {
                  moveAction(fromIndex, index);
                }
                setDraggingAction(null);
                setDragOverIndex(null);
                setArmedAction(null);
              }}
              onDragEnd={() => {
                setDraggingAction(null);
                setDragOverIndex(null);
                setArmedAction(null);
              }}
              className={`group/row flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 transition-colors ${
                isDropTarget ? 'bg-accent-soft/45' : ''
              } ${draggingAction === action ? 'opacity-60' : ''}`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <button
                  type="button"
                  aria-label={`${t('composerSettingsDragReorder')} ${label}`}
                  onPointerDown={() => setArmedAction(action)}
                  onMouseDown={() => setArmedAction(action)}
                  onMouseUp={() => setArmedAction(null)}
                  className="flex h-6 w-5 shrink-0 cursor-grab items-center justify-center rounded text-ink-faint transition hover:bg-bg-hover hover:text-ink active:cursor-grabbing"
                >
                  <GripVertical size={13} />
                </button>
                <ActionGlyph action={action} />
                <div className="min-w-0">
                  <div className="text-ui font-medium text-ink">{label}</div>
                  {engineNote && (
                    <div className="mt-0.5 text-[11px] leading-snug text-ink-faint">{engineNote}</div>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={`${t('composerSettingsMoveUp')} ${label}`}
                    disabled={index === 0}
                    onClick={() => moveAction(index, index - 1)}
                    className="flex h-6 w-6 items-center justify-center rounded-md border border-line/70 bg-bg text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronUp size={12} />
                  </button>
                  <button
                    type="button"
                    aria-label={`${t('composerSettingsMoveDown')} ${label}`}
                    disabled={index === orderedActions.length - 1}
                    onClick={() => moveAction(index, index + 1)}
                    className="flex h-6 w-6 items-center justify-center rounded-md border border-line/70 bg-bg text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronDown size={12} />
                  </button>
                </div>

                <Segmented
                  small
                  value={current}
                  options={options}
                  onChange={(next) => {
                    if (action === 'expand') {
                      if (next === 'auto' || next === 'inline' || next === 'menu') {
                        setPlacement(action, next);
                      }
                      return;
                    }
                    if (next === 'inline' || next === 'menu') setPlacement(action, next);
                  }}
                />
              </div>
            </div>
          );
        })}
      </SettingGroup>

      {platform === 'mobile' && (
        <SettingGroup>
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
        </SettingGroup>
      )}
    </div>
  );
}
