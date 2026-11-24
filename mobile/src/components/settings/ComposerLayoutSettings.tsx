/**
 * ComposerLayoutSettings — 移动端「输入框」设置页：只编辑手机档案。
 *
 * 动作清单、可用性过滤与 placement 解析全部来自 `@shared/composerLayout`；
 * 本组件只负责选择引擎、写回按引擎的稀疏补丁，以及手机端独有的
 * 「激活模式显示快捷图标」开关。电脑端档案不在手机端出现。
 */

import { useState, type ReactNode } from 'react';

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
} from '@shared/composerLayout';
import { normalizeEngineId, type EngineId as SharedEngineId } from '@shared/domain/engine';
import { ENGINE_IDS } from '@shared/engines';
import { engineDisplayLabel } from '@shared/types';

import { useT, type MobileMsgKey } from '../../i18n';
import type { PublicSettings, PublicSettingsPatch } from '../../rpc/protocol';
import { readMobileComposerLayout } from '../../pages/session/useSessionComposerLayout';
import { MobileSelect } from '../SelectSheet';
import { Segmented } from '../Segmented';
import { SettingGroup, SettingRow, Toggle } from '../SettingRow';

const ACTION_LABEL_KEYS: Partial<Record<ComposerActionId, MobileMsgKey>> = {
  plan: 'planMode',
  permission: 'permission',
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

export function ComposerLayoutSettings({
  settings,
  commit,
  engines,
}: {
  settings: PublicSettings;
  commit: (patch: PublicSettingsPatch) => void;
  /** 设置页已收敛的引擎顺序（可能含旧宿主退役 id）。 */
  engines: readonly string[];
}): JSX.Element {
  const t = useT();
  const layout = readMobileComposerLayout(settings);
  const knownEngines: SharedEngineId[] = [];
  for (const raw of engines) {
    const id = normalizeEngineId(raw);
    if (id && !knownEngines.includes(id)) knownEngines.push(id);
  }
  if (knownEngines.length === 0) knownEngines.push(...ENGINE_IDS);
  const [engine, setEngine] = useState<SharedEngineId>(() => knownEngines[0]!);

  if (!layout) {
    return (
      <Section title={t('catComposer')}>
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

  const setPlacement = (action: ComposerActionId, placement: ComposerPlacement): void => {
    const actions: ComposerActionPlacements = {};
    actions[action] = placement;
    const engineLayout: ComposerEngineLayout = {};
    engineLayout[engine] = actions;
    writeLayout({ mobile: engineLayout });
  };

  const copyFromComputer = (): void => {
    writeLayout(buildComposerDeviceCopyPatch(layout, 'desktop', 'mobile'));
  };

  const resetEngine = (): void => {
    const enginePatch: ComposerEnginePatch = {};
    enginePatch[engine] = null;
    writeLayout({ mobile: enginePatch });
  };

  const mobileShortcuts = resolveComposerMobileActiveShortcuts(layout);

  return (
    <div>
      <Section title={t('catComposer')}>
        <p className="mb-1 px-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t('composerSettingsHint')}
        </p>
        <p className="mb-2 px-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t('composerSettingsMobileOnly')}
        </p>
        <SettingGroup>
          <SettingRow label={t('composerSettingsEngine')}>
            <MobileSelect
              title={t('composerSettingsEngine')}
              value={engine}
              options={knownEngines.map((id) => ({ value: id, label: engineDisplayLabel(id) }))}
              onChange={(next) => {
                const found = knownEngines.find((id) => id === next);
                if (found) setEngine(found);
              }}
              searchable={false}
            />
          </SettingRow>
          <SettingRow label={t('composerSettingsActions')}>
            <span className="flex flex-wrap items-center justify-end gap-2">
              <button type="button" className={GHOST_BTN_CLS} onClick={copyFromComputer}>
                {t('composerSettingsCopyFromComputer')}
              </button>
              <button type="button" className={GHOST_BTN_CLS} onClick={resetEngine}>
                {t('composerSettingsResetEngine')}
              </button>
            </span>
          </SettingRow>
        </SettingGroup>
      </Section>

      <Section title={t('composerSettingsSectionActions')}>
        <SettingGroup>
          {COMPOSER_PLATFORM_ACTIONS.mobile.map((action) => {
            const state = resolveComposerSettingsActionState('mobile', engine, action);
            if (state === 'unsupported') return null;
            const current = resolveComposerPlacement(layout, 'mobile', engine, action) ?? 'menu';
            const labelKey = ACTION_LABEL_KEYS[action];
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
                label={labelKey ? t(labelKey) : action}
                subtitle={
                  state === 'conditional' ? (
                    <span className="text-[11px] text-ink-faint">{t('composerSettingsConditional')}</span>
                  ) : undefined
                }
              >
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
