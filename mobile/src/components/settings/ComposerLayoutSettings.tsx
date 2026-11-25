/**
 * ComposerLayoutSettings — 移动端「通用 → 输入框功能区设置」：只编辑手机档案。
 *
 * 按设备统一配置顺序与位置（不再按引擎拆开），内置典型宽度预览条与软提醒，
 * 并保留手机端独有的「激活模式显示快捷图标」开关。
 */

import type { ReactNode } from 'react';
import {
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  ClipboardList,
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
} from '@shared/composerLayout';

import { useT, type MobileMsgKey } from '../../i18n';
import type { PublicSettings, PublicSettingsPatch } from '../../rpc/protocol';
import { MOBILE_COMPOSER_BAR_METRICS, readMobileComposerLayout } from '../../pages/session/useSessionComposerLayout';
import { RaceHorse } from '../RaceHorse';
import { Segmented } from '../Segmented';
import { SettingGroup, SettingRow, Toggle } from '../SettingRow';
import { TowerGlyph } from '../TowerPill';

const ACTION_LABEL_KEYS: Partial<Record<ComposerActionId, MobileMsgKey>> = {
  plan: 'planMode',
  permission: 'permission',
  swarm: 'composerSettingsActionSwarm',
  tower: 'towerRailTitle',
  race: 'settingsRace',
  xagent: 'xagentTitle',
  goal: 'goalMode',
  files: 'composerSettingsActionFiles',
  photos: 'composerSettingsActionPhotos',
  voice: 'sttTitle',
  expand: 'composerSettingsActionExpand',
};

const GHOST_BTN_CLS =
  'rounded-full border border-line bg-bg-input px-3 py-1.5 text-[12px] font-medium text-ink-soft transition active:scale-95 active:bg-bg-hover';

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="mt-5 first:mt-1">
      <div className="mb-2 px-1 text-[12px] font-semibold text-ink-soft">{title}</div>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function ActionGlyph({ action }: { action: ComposerActionId }): JSX.Element {
  switch (action) {
    case 'plan':
      return <ClipboardList size={12} className="shrink-0 text-ink-soft" />;
    case 'permission':
      return <Hand size={12} className="shrink-0 text-ink-soft" />;
    case 'swarm':
      return <Zap size={12} className="shrink-0 text-ink-soft" />;
    case 'tower':
      return <TowerGlyph size={12} />;
    case 'race':
      return <RaceHorse size={12} className="shrink-0 text-ink-soft" />;
    case 'xagent':
      return <Bot size={12} className="shrink-0 text-ink-soft" />;
    case 'goal':
      return <Target size={12} className="shrink-0 text-ink-soft" />;
    case 'files':
      return <Paperclip size={12} className="shrink-0 text-ink-soft" />;
    case 'photos':
      return <ImageIcon size={12} className="shrink-0 text-ink-soft" />;
    case 'voice':
      return <Mic size={12} className="shrink-0 text-ink-soft" />;
    case 'expand':
      return <Maximize2 size={12} className="shrink-0 text-ink-soft" />;
  }
}

function MobileLayoutPreview({ layout }: { layout: ComposerLayout }): JSX.Element {
  const t = useT();
  const bar = resolveComposerBarLayout({
    platform: 'mobile',
    cardWidth: MOBILE_PREVIEW_CARD_WIDTH,
    layout,
    showCornerToggle: false,
    hasContextRing: true,
    metrics: MOBILE_COMPOSER_BAR_METRICS,
  });
  const menuActions = resolveComposerMenuActions({
    platform: 'mobile',
    layout,
    hide: bar.hide,
  });
  const inlineLeft = bar.orderedActions.filter((a) => !bar.hide[a] && a !== 'voice');
  const inlineVoice = !bar.hide.voice;
  const inlineConfigured = bar.orderedActions.filter(
    (a) => resolveComposerPlacement(layout, 'mobile', a) === 'inline',
  );
  const collapsedInline = inlineConfigured.filter((a) => bar.hide[a]).length;

  return (
    <div data-composer-preview className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <span className="font-medium text-ink-soft">
          {t('composerSettingsPreview')} · {t('composerSettingsPreviewMobileLabel', { width: MOBILE_PREVIEW_CARD_WIDTH })}
        </span>
        <span className="rounded-full border border-line/60 bg-bg px-2 py-0.5 text-[10.5px] text-ink-soft">
          {t('composerSettingsPreviewPlus', { n: menuActions.length })}
        </span>
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 rounded-2xl border border-line/70 bg-bg px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-bg-panel text-ink-soft">
            <Plus size={12} />
          </span>
          {inlineLeft.map((action) => (
            <span
              key={action}
              data-preview-inline-action={action}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-bg-panel text-ink-soft"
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
              data-preview-inline-action="voice"
              className="flex h-6 w-6 items-center justify-center rounded-full bg-bg-panel text-ink-soft"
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

export function ComposerLayoutSettings({
  settings,
  commit,
}: {
  settings: PublicSettings;
  commit: (patch: PublicSettingsPatch) => void;
  /** @deprecated 已取消按引擎配置，保留可选参数兼容旧调用面。 */
  engines?: readonly string[];
}): JSX.Element {
  const t = useT();
  const layout = readMobileComposerLayout(settings);

  if (!layout) {
    return (
      <Section title={t('composerFeatureSettingsTitle')}>
        <SettingGroup>
          <div className="px-4 py-3 text-[12px] leading-relaxed text-ink-faint">
            {t('composerSettingsLegacyReadOnly')}
          </div>
        </SettingGroup>
      </Section>
    );
  }

  const writeLayout = (patch: ComposerLayoutPatch): void => {
    commit({ composerLayout: patch });
  };

  const orderedActions = resolveComposerOrderedActions(layout, 'mobile');

  const setPlacement = (action: ComposerActionId, placement: ComposerPlacement): void => {
    writeLayout({ mobile: { placements: { [action]: placement } } });
  };

  const moveAction = (fromIndex: number, toIndex: number): void => {
    if (fromIndex === toIndex || toIndex < 0 || toIndex >= orderedActions.length) return;
    writeLayout({ mobile: { order: moveComposerActionInOrder(orderedActions, fromIndex, toIndex) } });
  };

  const copyFromComputer = (): void => {
    writeLayout(buildComposerDeviceCopyPatch(layout, 'desktop', 'mobile'));
  };

  const resetDevice = (): void => {
    writeLayout({ mobile: null });
  };

  const mobileShortcuts = resolveComposerMobileActiveShortcuts(layout);

  return (
    <div>
      <Section title={t('composerFeatureSettingsTitle')}>
        <p className="mb-1 px-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t('composerFeatureSettingsHint')}
        </p>
        <p className="mb-2 px-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t('composerSettingsDeviceHintUnified')}
        </p>
        <SettingGroup>
          <MobileLayoutPreview layout={layout} />
          <SettingRow label={t('composerSettingsActions')}>
            <span className="flex flex-wrap items-center justify-end gap-2">
              <button type="button" className={GHOST_BTN_CLS} onClick={copyFromComputer}>
                {t('composerSettingsCopyFromComputer')}
              </button>
              <button type="button" className={GHOST_BTN_CLS} onClick={resetDevice}>
                {t('composerSettingsResetDevice')}
              </button>
            </span>
          </SettingRow>
        </SettingGroup>
      </Section>

      <Section title={t('composerSettingsSectionActions')}>
        <p className="mb-2 px-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t('composerSettingsReorderHint')}
        </p>
        <SettingGroup>
          {orderedActions.map((action, index) => {
            const current = resolveComposerPlacement(layout, 'mobile', action) ?? 'menu';
            const labelKey = ACTION_LABEL_KEYS[action];
            const label = labelKey ? t(labelKey) : action;
            const support = resolveComposerActionEngineSupport(action);
            const engineNote = formatComposerActionEngineNote(support, {
              only: (engines) => t('composerSettingsEngineOnly', { engines }),
              unsupported: (engines) => t('composerSettingsEngineUnsupported', { engines }),
              dshMode: t('composerSettingsEngineDshMode'),
            });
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
            return (
              <SettingRow
                key={action}
                label={label}
                subtitle={
                  engineNote ? (
                    <span className="text-[11px] text-ink-faint">{engineNote}</span>
                  ) : undefined
                }
              >
                <span className="flex flex-wrap items-center justify-end gap-1.5">
                  <span className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={index === 0}
                      aria-label={`${t('composerSettingsMoveUp')} ${label}`}
                      onClick={() => moveAction(index, index - 1)}
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-line/60 bg-bg text-ink-soft transition active:scale-95 disabled:opacity-35"
                    >
                      <ChevronUp size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={index === orderedActions.length - 1}
                      aria-label={`${t('composerSettingsMoveDown')} ${label}`}
                      onClick={() => moveAction(index, index + 1)}
                      className="flex h-7 w-7 items-center justify-center rounded-lg border border-line/60 bg-bg text-ink-soft transition active:scale-95 disabled:opacity-35"
                    >
                      <ChevronDown size={13} />
                    </button>
                  </span>
                  <Segmented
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
                </span>
              </SettingRow>
            );
          })}
        </SettingGroup>
      </Section>

      <Section title={t('composerSettingsBehavior')}>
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
      </Section>
    </div>
  );
}
