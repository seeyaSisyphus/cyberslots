/**
 * SettingsComposer — 桌面「输入框」设置页：按设备 × 引擎配置 Composer 动作位置。
 *
 * 只负责选择设备/引擎与写回稀疏补丁；动作顺序、placement 解析与可用性过滤全部来自
 * `@shared/composerLayout`。真实会话的动态能力（adapter 实况 / dsh 具体 preset）仍由
 * Composer 最终裁决，本页只决定「是否值得展示该设置行」。
 */

import { useState } from 'react';

import type { EngineId } from '@shared/types';
import {
  COMPOSER_PLATFORM_ACTIONS,
  buildComposerDeviceCopyPatch,
  composerPlacementOptions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerPlacement,
  resolveComposerSettingsActionState,
  type ComposerActionId,
  type ComposerActionPlacements,
  type ComposerEngineLayout,
  type ComposerEnginePatch,
  type ComposerLayoutPatch,
  type ComposerPlacement,
  type ComposerPlatform,
} from '@shared/composerLayout';
import { useT, type MsgKey } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { ENGINE_LABELS, useEngineOrder } from './EngineIcon';
import { Select } from './Select';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { Section, Segmented, SETTINGS_BTN_GHOST_CLS, type PaneProps } from './SettingsPrimitives';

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

export function SettingsComposer({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const engineOrder = useEngineOrder();
  const activeEngine = useChatStore((s) => s.sessions.find((m) => m.id === s.activeSessionId)?.engine);
  const [platform, setPlatform] = useState<ComposerPlatform>('desktop');
  const [engine, setEngine] = useState<EngineId>(() =>
    activeEngine && engineOrder.includes(activeEngine) ? activeEngine : (engineOrder[0] ?? 'codex'),
  );

  const writeLayout = (layout: ComposerLayoutPatch): void => {
    commit({ composerLayout: layout });
  };

  const setPlacement = (action: ComposerActionId, placement: ComposerPlacement): void => {
    const actions: ComposerActionPlacements = {};
    actions[action] = placement;
    const engines: ComposerEngineLayout = {};
    engines[engine] = actions;
    const layout: ComposerLayoutPatch = {};
    layout[platform] = engines;
    writeLayout(layout);
  };

  const copyFromOtherDevice = (): void => {
    const source: ComposerPlatform = platform === 'desktop' ? 'mobile' : 'desktop';
    writeLayout(buildComposerDeviceCopyPatch(settings.composerLayout, source, platform));
  };

  const resetEngine = (): void => {
    const engines: ComposerEnginePatch = {};
    engines[engine] = null;
    const layout: ComposerLayoutPatch = {};
    layout[platform] = engines;
    writeLayout(layout);
  };

  const mobileShortcuts = resolveComposerMobileActiveShortcuts(settings.composerLayout);
  const sourceDeviceLabel = t(
    platform === 'desktop' ? 'composerSettingsMobile' : 'composerSettingsDesktop',
  );

  return (
    <div className="space-y-7">
      <Section title={t('composerSettingsSectionTarget')} hint={t('settingsComposerHint')}>
        <SettingGroup>
          <SettingRow label={t('composerSettingsDevice')} hint={t('composerSettingsDeviceHint')}>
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
          <SettingRow label={t('composerSettingsEngine')} hint={t('composerSettingsEngineHint')}>
            <Select
              value={engine}
              onChange={(next) => {
                const found = engineOrder.find((id) => id === next);
                if (found) setEngine(found);
              }}
              className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none"
              aria-label={t('composerSettingsEngine')}
            >
              {engineOrder.map((id) => (
                <option key={id} value={id}>
                  {ENGINE_LABELS[id]}
                </option>
              ))}
            </Select>
          </SettingRow>
          <SettingRow label={t('composerSettingsActions')}>
            <button className={SETTINGS_BTN_GHOST_CLS} onClick={copyFromOtherDevice}>
              {t('composerSettingsCopyFrom', { device: sourceDeviceLabel })}
            </button>
            <button className={SETTINGS_BTN_GHOST_CLS} onClick={resetEngine}>
              {t('composerSettingsResetEngine')}
            </button>
          </SettingRow>
        </SettingGroup>
      </Section>

      <Section title={t('composerSettingsSectionActions')}>
        <SettingGroup>
          {COMPOSER_PLATFORM_ACTIONS[platform].map((action) => {
            const state = resolveComposerSettingsActionState(platform, engine, action);
            if (state === 'unsupported') return null;

            const current = resolveComposerPlacement(settings.composerLayout, platform, engine, action) ?? 'menu';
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
                label={t(ACTION_LABEL_KEYS[action])}
                status={
                  state === 'conditional' ? (
                    <span className="text-[11px] text-ink-faint">{t('composerSettingsConditional')}</span>
                  ) : undefined
                }
              >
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
              </SettingRow>
            );
          })}
        </SettingGroup>
      </Section>

      {platform === 'mobile' && (
        <Section title={t('composerSettingsSectionMobile')}>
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
      )}
    </div>
  );
}
