/**
 * RaceRoleConfigList — 移动端赛马角色配置公共组件。
 *
 * 统一承载三处赛马角色配置面：
 * 1. 设置 → 赛马 → 各角色默认（`RaceSettingsPanel`）
 * 2. 发起赛马 → 角色配置（`RaceFireSheet`）
 * 3. 赛马页 → 调整角色（`RaceTuneSheet`）
 *
 * 设计契约：
 * - 主行四维同构单行紧凑排布（`[图标 + 角色/职责] + [引擎] + [模型] + [思考深度右贴边]`，契约 261）；
 * - 全部引擎/模型/深度保持常规字重（`font-normal`），靠柔和色阶区分 provider 前缀与模型名；
 * - 无内嵌灰盒/白框、无行尾假箭头（契约 375），默认去同构角色行间线（D1）；
 * - 触发区采用 `.fade-text-right` 结尾渐变平滑羽化（契约 490）；
 * - 审计行开启 `inlineAuditRole` 时直接单行无框展示职责名 + 极轻 `⌄`（无冗余「审计 1/2/3」与黄字）；
 * - DSH 会话模式附翼仅执行者展示（建会话前可切标准/极简，建好后只读锁形）；非执行者不占附翼行，原因收进角色名提示（title hover + 触屏点击浮层）。
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, CircleHelp, Lock } from 'lucide-react';

import { useLocale, useT, type MobileMsgKey } from '../../i18n';
import { MOBILE_Z_CLASS } from '../../layers/zIndex';
import type {
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceRole,
} from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { EngineIcon } from '../EngineIcon';
import { EnginePickerSheet } from '../EnginePickerSheet';
import { Segmented } from '../Segmented';
import { ModelPillLabel } from '../ModelPillLabel';
import { SelectSheet } from '../SelectSheet';
import {
  buildRoleEngineSwitchPatch,
  buildRoleModelSwitchPatch,
  deriveRaceRoleFieldState,
  type DerivedRaceRoleFieldState,
  type RaceEngineDefaultsMap,
  type RaceRoleValue,
} from './raceRoleModel';

export const RACE_ROLE_LABEL_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  auditor2: 'raceRoleAuditor2',
  auditor3: 'raceRoleAuditor3',
  preJudge: 'raceRolePreJudge',
};

type RoleField = 'engine' | 'model' | 'effort' | 'preset';

export interface RaceAuditRolePickerConfig {
  /** 当前选中预设展示名。 */
  label: string;
  /** 当前选中预设 id。 */
  value: string;
  /** 当前选中预设是否待补全（缺标题或专注提示词）。 */
  incomplete?: boolean;
  /** 可选预设列表。 */
  options: readonly { value: string; label: string; description?: string; disabled?: boolean }[];
  onChange: (presetId: string) => void;
}

export interface RaceRoleItemMeta {
  /** 总控档环节归属徽标文案（当前环节 / 待执行 / 已过）。 */
  phaseLabel?: string;
  /** `data-tune-phase` 属性值。 */
  phaseAttr?: string;
  /** 是否显示未保存修改金点。 */
  dirty?: boolean;
}

export interface RaceRoleConfigListProps {
  roles: readonly RemoteRaceRole[];
  values: Partial<Record<RemoteRaceRole, RaceRoleValue>>;
  engines: readonly EngineInfo[];
  catalog: RemoteEngineSettingsCatalog;
  /** 全局 `settings.engineDefaults`（用于直接回显引擎设置中配置的默认模型与思考深度）。 */
  engineDefaults?: RaceEngineDefaultsMap;
  /** true = 设置默认面（保留联动语义，显示引擎/目录默认值）；false = 发令 / 赛中调参面（物化具体值）。 */
  allowEmptyDefault?: boolean;
  /** 是否渲染 DSH 会话模式附翼（设置页 / 发令页 / 赛中调整都传 true）。 */
  showAgentPreset?: boolean;
  /** 执行者 dsh 模式是否可改：角色会话未创建 = true；已创建 = false（只读锁形）。 */
  builderPresetEditable?: boolean;
  /** 单角色聚焦态隐藏行内角色名（避免与抽屉头角色胶囊重复）。 */
  hideRoleName?: boolean;
  /** 逐角色附加元数据（环节归属徽标 / 修改标记）。 */
  roleMeta?: Partial<Record<RemoteRaceRole, RaceRoleItemMeta>>;
  /** 可选角色显示名覆盖（如多审计显示 `审计 1` / `审计 2`）。 */
  roleLabelOverrides?: Partial<Record<RemoteRaceRole, string>>;
  /** 审计角色预设选择器（`inlineAuditRole=true` 时单行无框直显于首列；否则渲染两层无框头）。 */
  auditRolePicker?: Partial<Record<RemoteRaceRole, RaceAuditRolePickerConfig>>;
  /** 单行直显审计预设职责名（去「审计 1/2/3」、去外层灰胶囊、去黄字）。 */
  inlineAuditRole?: boolean;
  /** 去除同构角色行之间的横分隔线（D1：靠留白与图标列自然分段）。 */
  noDividers?: boolean;
  /** 嵌入态：由外层分组卡承担圆角底衬，内部不再包一层圆角卡。 */
  embedded?: boolean;
  /** 行根节点 data-* 属性名，默认 'data-race-role'。 */
  rowDataAttr?: 'data-race-role' | 'data-tune-role';
  /** 父容器打开态；父抽屉关闭时自动复位内部展开状态。 */
  active?: boolean;
  /** 保存中冻结全部角色入口并收起二级选择器，防止新修改被成功关闭静默丢弃。 */
  disabled?: boolean;
  /** 子选择器弹层开关变化通知（供父级 Sheet 控制遮罩 dismissable 互斥）。 */
  onPickerOpenChange?: (open: boolean) => void;
  /** 角色字段增量变更统一回调。 */
  onChangeRole: (role: RemoteRaceRole, patch: Partial<RaceRoleValue>) => void;
}

const FALLBACK_ROLE_VALUE: RaceRoleValue = {
  engine: '',
  modelId: '',
  effort: '',
};

export function RaceRoleConfigList({
  roles,
  values,
  engines,
  catalog,
  engineDefaults,
  allowEmptyDefault = false,
  showAgentPreset = false,
  builderPresetEditable = true,
  hideRoleName = false,
  roleMeta,
  roleLabelOverrides,
  auditRolePicker,
  inlineAuditRole = false,
  noDividers = false,
  embedded = false,
  rowDataAttr = 'data-race-role',
  active = true,
  disabled = false,
  onPickerOpenChange,
  onChangeRole,
}: RaceRoleConfigListProps): JSX.Element {
  const t = useT();
  const [locale] = useLocale();
  const [picker, setPicker] = useState<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  const [presetWhyRole, setPresetWhyRole] = useState<RemoteRaceRole | null>(null);

  useEffect(() => {
    if (!active || disabled) {
      setPicker(null);
      setPresetWhyRole(null);
    }
  }, [active, disabled]);

  useEffect(() => {
    onPickerOpenChange?.(picker !== null);
  }, [picker, onPickerOpenChange]);

  const fallbackEngine = engines[0]?.id ?? '';
  const valueOf = (role: RemoteRaceRole): RaceRoleValue =>
    values[role] ?? { ...FALLBACK_ROLE_VALUE, engine: fallbackEngine };

  const stateOf = (role: RemoteRaceRole): DerivedRaceRoleFieldState =>
    deriveRaceRoleFieldState({
      role,
      value: valueOf(role),
      engines,
      catalog,
      engineDefaults,
      locale,
      showAgentPreset,
      builderPresetEditable,
    });

  // 锁存最后一次打开的 picker 上下文，保证 Sheet 240ms 离场动画期间标题与列表不闪空。
  const lastPickerRef = useRef<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  if (picker) lastPickerRef.current = picker;
  const activePicker = picker ?? lastPickerRef.current;
  const activeRole = activePicker?.role;
  const activeState = activeRole ? stateOf(activeRole) : null;
  const activeValue = activeRole ? valueOf(activeRole) : null;
  const activeRoleLabel = activeRole
    ? (roleLabelOverrides?.[activeRole] ?? t(RACE_ROLE_LABEL_KEYS[activeRole]))
    : '';
  const activePresetPicker = activeRole ? auditRolePicker?.[activeRole] : undefined;

  const openFieldPicker = (role: RemoteRaceRole, field: RoleField): void => {
    if (disabled) return;
    haptics.impact('light');
    setPicker({ role, field });
  };

  const handleEnginePick = (nextEngine: string): void => {
    if (!activeRole || !activeValue) return;
    if (nextEngine === activeValue.engine) return;
    const patch = buildRoleEngineSwitchPatch(activeRole, nextEngine, catalog, {
      allowEmptyDefault,
      showAgentPreset,
      prevPreset: activeValue.agentPreset,
      engineDefaults,
    });
    if (activeRole === 'builder' && !builderPresetEditable) delete patch.agentPreset;
    onChangeRole(activeRole, patch);
  };

  const handleModelPick = (nextModelId: string): void => {
    if (!activeRole || !activeValue) return;
    if (nextModelId === (activeState?.effectiveModelId ?? '')) return;
    onChangeRole(
      activeRole,
      buildRoleModelSwitchPatch(activeValue.engine, nextModelId, catalog, {
        allowEmptyDefault,
        engineDefaults,
        prevEffort: activeValue.effort,
      }),
    );
  };

  const handleEffortPick = (nextEffort: string): void => {
    if (!activeRole || !activeValue) return;
    if (nextEffort === (activeState?.effectiveEffort ?? '')) return;
    const storedEffort =
      allowEmptyDefault && activeState?.defaultEffort && nextEffort === activeState.defaultEffort
        ? ''
        : nextEffort;
    onChangeRole(activeRole, { effort: storedEffort });
  };

  const containerCls = embedded
    ? noDividers
      ? 'py-0.5'
      : 'divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]'
    : noDividers
      ? 'overflow-hidden rounded-2xl bg-bg-panel/75 py-1'
      : 'divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75';
  const rowPadCls = noDividers ? 'px-3 py-1.5 min-h-[38px]' : 'px-3 py-2';
  // 单行四列对齐（A6）：同列表内只要存在内联审计职责行，全部角色统一使用 88px 首列以保证引擎/模型列垂线贯通；
  // 无内联审计行时保持 56px 窄列，引擎列限制在 68–76px，思考深度右贴边，模型列独占剩余弹性宽度。
  const hasInlinePreset = Boolean(inlineAuditRole && roles.some((role) => Boolean(auditRolePicker?.[role])));
  const roleColCls = hasInlinePreset ? 'w-[88px]' : 'w-[56px]';
  const gridColsCls = 'grid-cols-[minmax(68px,76px)_minmax(0,1fr)_auto]';

  return (
    <>
      <div className={containerCls}>
        {roles.map((role) => {
          const val = valueOf(role);
          const state = stateOf(role);
          const roleName = roleLabelOverrides?.[role] ?? t(RACE_ROLE_LABEL_KEYS[role]);
          const meta = roleMeta?.[role];
          const presetPicker = auditRolePicker?.[role];
          const showTwoRowPresetHeader = Boolean(presetPicker && !inlineAuditRole);
          const showInlinePreset = Boolean(presetPicker && inlineAuditRole);
          const modelDisplay = state.modelShortText || t('raceFireModelEmpty');
          const modelMuted = !state.modelShortText;
          const effortDisplay = state.effortText || '—';
          const isLongEffort = effortDisplay.length >= 8;
          const rowProps = { [rowDataAttr]: role };

          return (
            <div key={role} {...rowProps}>
              {/* 传统两层无框头（仅 RaceTuneSheet 等非 inlineAuditRole 场景保留） */}
              {showTwoRowPresetHeader && presetPicker && (
                <div className="flex items-center justify-between gap-2 px-3.5 pt-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {state.showRolePresetHint ? (
                      <span
                        data-dsh-preset-hint={role}
                        title={t('raceDshPresetLockedWhy')}
                        className="truncate text-[12px] font-semibold text-ink"
                      >
                        {roleName}
                      </span>
                    ) : (
                      <span className="truncate text-[12px] font-semibold text-ink">{roleName}</span>
                    )}
                    {meta?.dirty && (
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: 'var(--accent)' }}
                      />
                    )}
                    {meta?.phaseLabel && (
                      <span
                        data-tune-phase={meta.phaseAttr}
                        className="truncate text-[10px] text-ink-faint"
                      >
                        {meta.phaseLabel}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={disabled}
                    data-audit-role-trigger={role}
                    onClick={() => openFieldPicker(role, 'preset')}
                    className="inline-flex min-h-[30px] max-w-[60%] shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-ink-soft transition active:scale-[0.98] active:bg-bg-hover active:text-ink disabled:opacity-45"
                  >
                    <span className="truncate">{presetPicker.label}</span>
                    <ChevronDown size={12} className="shrink-0 opacity-65" />
                  </button>
                </div>
              )}

              <div className={`flex items-center gap-1.5 ${showTwoRowPresetHeader ? 'px-3 pb-2 pt-0.5' : rowPadCls}`}>
                <EngineIcon engine={val.engine} size={14} className="shrink-0" />
                {!hideRoleName && !showTwoRowPresetHeader && (
                  <div className={`flex ${roleColCls} shrink-0 flex-col justify-center`}>
                    {showInlinePreset && presetPicker ? (
                      <div className="relative flex min-w-0 flex-col items-start">
                        <div data-mobile-audit-picker-main="" className="flex min-w-0 max-w-full items-center gap-0.5">
                          <button
                            type="button"
                            disabled={disabled}
                            data-audit-role-trigger={role}
                            aria-label={`${roleName} · ${presetPicker.label}`}
                            onClick={() => openFieldPicker(role, 'preset')}
                            className="inline-flex min-h-[28px] min-w-0 items-center gap-0.5 rounded-md text-left text-[12px] font-semibold leading-snug text-ink transition active:bg-bg-hover disabled:opacity-45"
                          >
                            <span className="min-w-0 truncate">{presetPicker.label}</span>
                            <ChevronDown size={11} className="shrink-0 text-ink-faint" />
                          </button>
                          {state.showRolePresetHint && (
                            <button
                              type="button"
                              data-dsh-preset-hint={role}
                              aria-label={t('raceDshPresetLockedWhy')}
                              aria-expanded={presetWhyRole === role}
                              onClick={() => setPresetWhyRole((cur) => (cur === role ? null : role))}
                              className="flex h-6 w-6 shrink-0 items-center justify-center text-ink-faint"
                            >
                              <CircleHelp size={12} />
                            </button>
                          )}
                        </div>
                        {presetPicker.incomplete && (
                          <span
                            data-mobile-audit-picker-incomplete=""
                            className="mt-0.5 whitespace-nowrap text-[9.5px] font-medium text-warn"
                          >
                            {t('raceAuditRoleIncompleteBadge')}
                          </span>
                        )}
                        {presetWhyRole === role && (
                          <div
                            role="tooltip"
                            className={`absolute left-0 top-full ${MOBILE_Z_CLASS.sheet} mt-1 rounded-xl p-2.5 text-[11px] font-normal leading-snug text-ink-soft shadow-lg`}
                            style={{
                              width: 'min(260px, calc(100vw - 48px))',
                              background: 'var(--bg-panel)',
                              border: '1px solid var(--line)',
                            }}
                          >
                            {t('raceDshPresetLockedWhy')}
                          </div>
                        )}
                      </div>
                    ) : state.showRolePresetHint ? (
                      <div className="relative flex items-center gap-1">
                        <button
                          type="button"
                          data-dsh-preset-hint={role}
                          title={t('raceDshPresetLockedWhy')}
                          aria-expanded={presetWhyRole === role}
                          onClick={() => setPresetWhyRole((cur) => (cur === role ? null : role))}
                          className="min-w-0 cursor-help truncate text-left text-[12px] font-semibold leading-snug text-ink transition active:opacity-75"
                        >
                          {roleName}
                        </button>
                        {meta?.dirty && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ background: 'var(--accent)' }}
                          />
                        )}
                        {presetWhyRole === role && (
                          <div
                            role="tooltip"
                            className={`absolute left-0 top-full ${MOBILE_Z_CLASS.sheet} mt-1 rounded-xl p-2.5 text-[11px] font-normal leading-snug text-ink-soft shadow-lg`}
                            style={{
                              width: 'min(260px, calc(100vw - 48px))',
                              background: 'var(--bg-panel)',
                              border: '1px solid var(--line)',
                            }}
                          >
                            {t('raceDshPresetLockedWhy')}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-1">
                        <span className="truncate text-[12px] font-semibold leading-snug text-ink">
                          {roleName}
                        </span>
                        {meta?.dirty && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ background: 'var(--accent)' }}
                          />
                        )}
                      </div>
                    )}
                    {meta?.phaseLabel && (
                      <span
                        data-tune-phase={meta.phaseAttr}
                        className="truncate text-[10px] leading-tight text-ink-faint"
                      >
                        {meta.phaseLabel}
                      </span>
                    )}
                  </div>
                )}

                <div className={`grid min-w-0 flex-1 ${gridColsCls} items-center gap-1`}>
                  <button
                    type="button"
                    disabled={disabled}
                    data-role-field="engine"
                    aria-label={`${roleName} · ${t('engine')}`}
                    onClick={() => openFieldPicker(role, 'engine')}
                    className="min-w-0 rounded-lg px-1 py-1.5 text-left text-[11.5px] font-normal text-ink-soft transition hover:bg-bg-hover/70 active:scale-[0.98] active:bg-bg-hover disabled:opacity-45"
                  >
                    <span className="block overflow-hidden whitespace-nowrap fade-text-right">
                      {state.engineShortText}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={disabled}
                    data-role-field="model"
                    aria-label={`${roleName} · ${t('model')}`}
                    onClick={() => openFieldPicker(role, 'model')}
                    className={`min-w-0 rounded-lg px-1 py-1.5 text-left text-[11.5px] font-normal transition disabled:opacity-45 ${
                      modelMuted ? 'text-ink-faint' : 'text-ink-soft'
                    } hover:bg-bg-hover/70 active:scale-[0.98] active:bg-bg-hover`}
                  >
                    {state.selectedModelParts && !modelMuted ? (
                      <span className="block overflow-hidden whitespace-nowrap">
                        <ModelPillLabel
                          parts={state.selectedModelParts}
                          showProvider={state.isMultiProvider}
                          providerMaxWidthClass="max-w-[44px]"
                          modelClassName="font-normal text-ink-soft"
                          providerClassName="font-normal text-ink-faint/75"
                        />
                      </span>
                    ) : (
                      <span className="block overflow-hidden whitespace-nowrap fade-text-right">
                        {modelDisplay}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    data-role-field="effort"
                    disabled={disabled || state.effortDisabled}
                    aria-label={`${roleName} · ${t('thinking')}`}
                    onClick={() => !disabled && !state.effortDisabled && openFieldPicker(role, 'effort')}
                    className={`shrink-0 whitespace-nowrap rounded-lg py-1.5 pl-1 pr-0.5 text-right font-normal tabular-nums text-ink-soft transition ${
                      isLongEffort ? 'text-[10.5px] tracking-[-0.02em]' : 'text-[11.5px]'
                    } ${
                      disabled || state.effortDisabled
                        ? 'cursor-not-allowed opacity-40'
                        : 'hover:bg-bg-hover/70 active:scale-[0.98] active:bg-bg-hover'
                    }`}
                  >
                    {effortDisplay}
                  </button>
                </div>
              </div>

              {/* DSH 模式附翼（Builder 可编辑，其余角色只读锁定，契约 261）：
                  左侧 w-3.5 (14px) 避让首行图标，与角色名同宽，控件左缘对齐上方引擎列 */}
              {state.presetWing === 'editable' && (
                <div
                  data-preset-wing="editable"
                  className="flex flex-wrap items-center gap-1.5 px-3 py-2"
                  style={noDividers ? undefined : { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}
                >
                  <div className="w-3.5 shrink-0" aria-hidden="true" />
                  {!hideRoleName && (
                    <span className={`${roleColCls} shrink-0 text-[11.5px] font-normal text-ink-soft`}>
                      {t('agentPreset')}
                    </span>
                  )}
                  <Segmented
                    size="sm"
                    disabled={disabled}
                    value={state.effectivePreset}
                    options={[
                      { id: 'standard', label: t('agentPresetStandard') },
                      { id: 'minimal', label: t('agentPresetMinimal') },
                    ]}
                    onChange={(preset) => {
                      if (!disabled) onChangeRole(role, { agentPreset: preset });
                    }}
                    className="shrink-0"
                  />
                </div>
              )}

              {state.presetWing === 'readonly' && (
                <div
                  data-preset-wing="readonly"
                  className="flex flex-wrap items-center gap-1.5 px-3 py-2"
                  style={noDividers ? undefined : { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}
                >
                  <div className="w-3.5 shrink-0" aria-hidden="true" />
                  {!hideRoleName && (
                    <span className={`${roleColCls} shrink-0 text-[11.5px] font-normal text-ink-soft`}>
                      {t('agentPreset')}
                    </span>
                  )}
                  <span
                    className="flex shrink-0 select-none items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-ink-faint"
                    style={{ border: '1px solid var(--line)' }}
                  >
                    {t(state.effectivePreset === 'minimal' ? 'agentPresetMinimal' : 'agentPresetStandard')}
                    <Lock size={10} strokeWidth={2.5} />
                  </span>
                  <button
                    type="button"
                    onClick={() => setPresetWhyRole((cur) => (cur === role ? null : role))}
                    aria-expanded={presetWhyRole === role}
                    aria-label={t('raceDshPresetLockedWhy')}
                    className="flex shrink-0 items-center text-ink-faint transition active:scale-90"
                  >
                    <CircleHelp size={13} />
                  </button>
                  {presetWhyRole === role && (
                    <div className="w-full pl-5 pt-0.5 text-[10.5px] leading-snug text-ink-faint">
                      {t('raceDshPresetLockedWhy')}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 单实例二级弹层：常驻挂载以保留 Sheet 240ms 丝滑离场动画，未打开时内部返回 null 零开销 */}
      <EnginePickerSheet
        open={picker?.field === 'engine'}
        onClose={() => setPicker(null)}
        title={activeRoleLabel ? `${activeRoleLabel} · ${t('engine')}` : t('engine')}
        engines={activeState?.selectableEngines ?? []}
        value={activeValue?.engine ?? ''}
        onChange={handleEnginePick}
      />

      <SelectSheet
        open={picker?.field === 'model'}
        onClose={() => setPicker(null)}
        title={activeRoleLabel ? `${activeRoleLabel} · ${t('model')}` : t('model')}
        value={activeState?.effectiveModelId ?? ''}
        options={activeState?.models ?? []}
        emptyText={t('raceFireModelEmpty')}
        listStyle="model"
        searchPlaceholder={t('modelSearchPlaceholder')}
        onChange={handleModelPick}
      />

      <SelectSheet
        open={picker?.field === 'effort'}
        onClose={() => setPicker(null)}
        title={activeRoleLabel ? `${activeRoleLabel} · ${t('thinking')}` : t('thinking')}
        value={activeState?.effectiveEffort ?? ''}
        options={activeState?.efforts ?? []}
        searchable={false}
        emptyText={t('raceFireEffortUnsupported')}
        onChange={handleEffortPick}
      />

      <SelectSheet
        open={picker?.field === 'preset'}
        onClose={() => setPicker(null)}
        title={t('raceAuditRolePickerTitle')}
        value={activePresetPicker?.value ?? ''}
        options={(activePresetPicker?.options ?? []).map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
          ...(opt.disabled ? { disabled: opt.disabled } : {}),
        }))}
        searchable={false}
        onChange={(presetId) => {
          activePresetPicker?.onChange(presetId);
        }}
      />
    </>
  );
}
