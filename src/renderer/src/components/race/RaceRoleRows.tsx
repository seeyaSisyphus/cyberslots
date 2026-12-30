/**
 * RaceRoleRows — 桌面端赛马角色配置的**唯一行实现**（契约 261/350/352）。
 *
 * 为什么抽成组件（2026-11-05 用户报障「调整角色为何不复用新建赛马的角色选择器」）：
 * 桌面此前有三份各自手写的同构行 —— 发令 `RaceSetup`、调整角色 `RoleTuneDialog`、
 * 设置默认 `SettingsRace`（外加 RaceSetup 里 AI 初审的那一条共四份）。三份的列宽
 * 漂成 72 / 88 / 110px、角色名前有无引擎图标也不一致，契约 261 的「主行四维同构」
 * 只能靠文字纪律兜。移动端早已用 `RaceRoleConfigList` 收口；本组件是桌面端的对应物。
 *
 * 只负责「行」：数据（草稿 / 脏值 / 保存）与容器（弹窗外壳 / 分组卡）仍归调用方。
 * 三面统一通过 `resolveTarget` 直接回显「引擎设置默认 → 目录默认 → 显式覆盖」，不再渲染哨兵项：
 * - `builderPresetEditable`：执行者会话未创建时可切 standard/minimal；已创建则转
 *   只读锁形；非 Builder 不展示模式附翼，固定 standard 的原因收进角色名 Tip。
 * - `variant`：`card` = 调整角色弹窗的独立卡，`plain` = 发令/设置表格行。
 */

import { Lock } from 'lucide-react';
import type { ReactNode } from 'react';

import type { EngineId, PartialEngineMap } from '@shared/types';
import type { ModelOption } from '@shared/modelCatalog';
import { resolveModelDisplayParts, withCurrent } from '@shared/modelCatalog';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import type { EngineResolvedTargetFields, EngineTargetSelectionLike } from '@shared/engineTargetDefaults';
import { effortLabel } from '@shared/format';
import type { RaceRole, TuneRolePhase } from '@shared/race';
import { ModelPillLabel } from '@shared-ui/components/ModelPillLabel';
import { raceRoleKey, useT, type MsgKey } from '../../i18n';
import { ENGINE_LABELS, EngineIcon } from '../EngineIcon';
import { Select } from '../Select';
import { Tip } from '../Tip';

/**
 * 列宽唯一真源：表头与数据行引用同一串。
 * 首列 116px 容得下「审计 1」+ 引擎微标 + 行内阶段徽标及第二行角色选择器；末列 96px 与思考档文案等宽。
 */
export const RACE_ROLE_GRID = 'grid-cols-[116px_1fr_1.4fr_96px]';
/** 静谧排版行（发令 / 设置共用）：单行等高、零外框、引擎列留足常见全称宽度、思考深度靠右紧凑贴边。 */
export const RACE_ROLE_SPEC_GRID = 'grid-cols-[122px_130px_minmax(0,1fr)_72px]';
/** 静谧排版行（总控调参带环节归属徽标）：首列加宽，避免「逻辑与方案 ⌄ 待执行」互相挤压。 */
const RACE_ROLE_SPEC_PHASE_GRID = 'grid-cols-[148px_124px_minmax(0,1fr)_68px]';
/** DSH 模式附翼栅格：左列留空，控件左缘与上方「引擎」列同轴（契约 261）。 */
const PRESET_GRID = 'grid-cols-[116px_1fr]';
const SPEC_PRESET_GRID = 'grid-cols-[122px_1fr]';
const SPEC_PHASE_PRESET_GRID = 'grid-cols-[148px_1fr]';

export interface RaceRoleRowValue {
  engine: EngineId;
  modelId: string;
  effort?: string;
  /** dsh agent preset（仅 builder 可编辑；发令后不可改）。 */
  agentPreset?: string;
}

export interface RaceRoleRowMeta {
  /** 整场总控档的环节归属徽标（当前环节 / 待执行 / 已过，契约 350）。 */
  phase?: TuneRolePhase;
}

const PHASE_KEY: Record<TuneRolePhase, MsgKey> = {
  current: 'raceTunePhaseCurrent',
  upcoming: 'raceTunePhaseUpcoming',
  past: 'raceTunePhasePast',
};

/** 四列表头（列宽与行同源）。 */
export function RaceRoleColumns(): JSX.Element {
  const t = useT();
  return (
    <div
      className={`mb-1.5 grid ${RACE_ROLE_GRID} gap-2 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint`}
    >
      <span>{t('raceColRole')}</span>
      <span>{t('engine')}</span>
      <span>{t('model')}</span>
      <span>{t('effort')}</span>
    </div>
  );
}

export interface RaceRoleRowsProps {
  roles: readonly RaceRole[];
  values: Partial<Record<RaceRole, RaceRoleRowValue>>;
  /** 模型目录（`useEngineCatalogs().modelOptions`）。 */
  modelOptions: (engine: EngineId) => readonly ModelOption[];
  /** 未过滤 hidden 的统一有效候选集（保留被隐藏当前模型的展示名与 provider 分组）。 */
  effectiveModelOptions?: (engine: EngineId, opts?: { current?: string }) => readonly ModelOption[];
  /** 目标引擎默认/覆盖解析器（来自 `useEngineTargetResolver` / `createDesktopTargetResolver`）。 */
  resolveTarget: (engine: EngineId, target?: EngineTargetSelectionLike) => EngineResolvedTargetFields;
  engineOrder: readonly EngineId[];
  /** 引擎可用性（未安装置灰）。 */
  availability?: PartialEngineMap<boolean> | null;
  /**
   * Builder 的 DSH 模式是否还可改。agent preset 是**创建角色会话时的参数**
   * （主进程 `createRaceRole` 逐字段透传），会话一旦建好再改也不会生效；
   * 故执行者开跑后转为只读锁形（如实展示当前模式），而不是留一个点了没反应的下拉。
   */
  builderPresetEditable?: boolean;
  meta?: Partial<Record<RaceRole, RaceRoleRowMeta>>;
  /** 可选自定义角色展示名（如多路审计时显示「审计 1 / 审计 2 / 审计 3」）。 */
  roleLabels?: Partial<Record<RaceRole, string>>;
  /** 首列第二行附加插槽（如调整角色弹窗的审计角色预设无边框幽灵选择器）。 */
  roleExtra?: Partial<Record<RaceRole, ReactNode>>;
  /** 首列内联替换插槽（`spec` 模式下审计行直接展示职责预设选择器，保持全部角色等高单行）。 */
  roleInline?: Partial<Record<RaceRole, ReactNode>>;
  /** 行根 data-* 属性名；调整角色弹窗用 `data-tune-role`（回归锚点）。 */
  rowDataAttr?: 'data-race-role' | 'data-tune-role';
  /** `spec` = 静谧纯排版（发令 / 设置），`card` = 调整角色独立卡，`plain` = 传统表格行。 */
  variant?: 'plain' | 'card' | 'spec';
  /** 保存中冻结全部角色选择控件，防止提交期间的新修改被成功关闭静默丢弃。 */
  disabled?: boolean;
  /** 角色字段变更：调用方自行补默认值 / 脏值比较 / 落库。 */
  onChange: (role: RaceRole, patch: Partial<RaceRoleRowValue>) => void;
}

export function RaceRoleRows({
  roles,
  values,
  modelOptions,
  effectiveModelOptions,
  resolveTarget,
  engineOrder,
  availability,
  builderPresetEditable = true,
  meta,
  roleLabels,
  roleExtra,
  roleInline,
  rowDataAttr = 'data-race-role',
  variant = 'plain',
  disabled = false,
  onChange,
}: RaceRoleRowsProps): JSX.Element {
  const t = useT();

  return (
    <>
      {roles.map((role) => {
        const d = values[role];
        if (!d) return null;
        const resolved = resolveTarget(d.engine, d);
        const effectiveModelId = resolved.effectiveModelId;
        const effOpts = resolved.efforts;
        const effectiveEffort = resolved.effectiveEffort ?? '';
        // 直接以引擎设置默认 / 目录默认回显具体模型，不显示「跟随引擎默认」或「引擎默认」哨兵；
        // 优先走 effectiveModelOptions，保留被隐藏当前模型的展示名与 provider 分组（3A）。
        const modelItems = effectiveModelOptions
          ? [...effectiveModelOptions(d.engine, { current: effectiveModelId })]
          : withCurrent(
              [...modelOptions(d.engine)],
              effectiveModelId,
              (value) => ({ value, label: value }),
            );
        // DSH 模式附翼只留给 Builder；其余角色由主进程硬编码 standard，说明收进角色名 Tip。
        const presetSupported = engineSupportsAgentPreset(d.engine);
        const showPreset = presetSupported && role === 'builder' && builderPresetEditable;
        const showPresetReadonly = presetSupported && role === 'builder' && !builderPresetEditable;
        const showRolePresetHint = presetSupported && role !== 'builder';
        const presetLabel = d.agentPreset === 'minimal' ? t('agentPresetMinimal') : t('agentPresetStandard');
        const phase = meta?.[role]?.phase;
        const isCard = variant === 'card';
        const isSpec = variant === 'spec';
        const presetSelectCls = isSpec
          ? 'min-w-0 rounded-md px-1.5 py-0.5 text-[11.5px] font-normal text-ink-soft outline-none transition-colors hover:bg-bg-hover/80 hover:text-ink focus-visible:ring-1 focus-visible:ring-accent/40'
          : 'min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent';
        const gridCls = isSpec
          ? (meta && Object.keys(meta).length > 0 ? RACE_ROLE_SPEC_PHASE_GRID : RACE_ROLE_SPEC_GRID)
          : RACE_ROLE_GRID;
        const presetGridCls = isSpec
          ? (meta && Object.keys(meta).length > 0 ? SPEC_PHASE_PRESET_GRID : SPEC_PRESET_GRID)
          : PRESET_GRID;
        const inlineNode = roleInline?.[role];
        const currentModelOpt: ModelOption | undefined = modelItems.find((m) => m.value === effectiveModelId);
        // 静谧表内统一按「模型项携带 provider 分组即展示柔和前缀」收口，避免跨引擎同表时部分行有前缀、部分行缺失。
        const modelParts = isSpec && effectiveModelId
          ? resolveModelDisplayParts(
              currentModelOpt?.label ?? effectiveModelId,
              currentModelOpt?.group,
              currentModelOpt?.groupLabel,
              true,
            )
          : null;
        const engineUnavailable = Boolean(availability && availability[d.engine] === false);

        const engineSelectCls = isSpec
          ? 'min-w-0 rounded-md px-1.5 py-1 text-[11.5px] font-normal text-ink-soft outline-none transition-colors hover:bg-bg-hover/85 hover:text-ink focus-visible:ring-1 focus-visible:ring-accent/40'
          : 'min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent';
        const modelSelectCls = isSpec
          ? 'min-w-0 rounded-md px-1.5 py-1 font-mono text-[11.5px] font-normal text-ink outline-none transition-colors hover:bg-bg-hover/85 focus-visible:ring-1 focus-visible:ring-accent/40 disabled:opacity-50'
          : 'min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60';
        const effortSelectCls = isSpec
          ? 'min-w-0 rounded-md px-1.5 py-1 text-[11.5px] font-normal tabular-nums text-ink-faint outline-none transition-colors hover:bg-bg-hover/85 hover:text-ink focus-visible:ring-1 focus-visible:ring-accent/40 disabled:opacity-45'
          : 'min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60';

        return (
          <div
            key={role}
            {...{ [rowDataAttr]: role }}
            className={
              isCard
                ? 'space-y-1.5 rounded-xl border border-line/60 bg-bg-panel/70 px-3 py-2.5'
                : isSpec
                  ? 'group/row rounded-lg px-1 py-0.5 transition-colors hover:bg-bg-hover/35'
                  : undefined
            }
          >
            <div className={`${isCard || isSpec ? '' : 'mb-1.5 '}grid ${gridCls} items-center ${isSpec ? 'gap-1.5' : 'gap-2'}`}>
              <div className={`flex min-w-0 items-center gap-1.5 ${isSpec ? 'text-[12px]' : 'text-[12.5px]'} font-medium text-ink`}>
                <EngineIcon engine={d.engine} size={13} className="shrink-0" />
                {inlineNode ? (
                  showRolePresetHint ? (
                    <Tip content={t('raceDshPresetLockedWhy')}>
                      <div data-dsh-preset-hint={role} className="min-w-0 flex-1 cursor-help">
                        {inlineNode}
                      </div>
                    </Tip>
                  ) : (
                    <div className="min-w-0 flex-1">{inlineNode}</div>
                  )
                ) : showRolePresetHint ? (
                  <Tip content={t('raceDshPresetLockedWhy')}>
                    <span data-dsh-preset-hint={role} className="min-w-0 cursor-help truncate">
                      {roleLabels?.[role] ?? t(raceRoleKey(role))}
                    </span>
                  </Tip>
                ) : (
                  <span className="min-w-0 truncate">{roleLabels?.[role] ?? t(raceRoleKey(role))}</span>
                )}
                {phase && (
                  <span data-tune-phase={phase} className="ml-auto shrink-0 text-[10px] font-normal leading-none text-ink-faint">
                    {t(PHASE_KEY[phase])}
                  </span>
                )}
              </div>
              <Select
                value={d.engine}
                quiet={isSpec}
                disabled={disabled}
                onChange={(v) => {
                  if (!disabled) onChange(role, { engine: v as EngineId });
                }}
                triggerContent={
                  isSpec ? (
                    <span className={engineUnavailable ? 'truncate text-ink-faint' : 'truncate'}>
                      {ENGINE_LABELS[d.engine]}
                    </span>
                  ) : undefined
                }
                className={engineSelectCls}
              >
                {engineOrder.map((eng) => (
                  <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                    {ENGINE_LABELS[eng]}
                    {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                  </option>
                ))}
              </Select>
              <Select
                value={effectiveModelId}
                quiet={isSpec}
                onChange={(v) => {
                  if (!disabled) onChange(role, { modelId: v });
                }}
                items={modelItems.length > 0 ? modelItems : [{ value: '', label: '—', disabled: true }]}
                disabled={disabled || modelItems.length === 0}
                searchPlaceholder={t('ocSearchModel')}
                emptyText={t('ocNoMatch')}
                triggerContent={
                  modelParts ? (
                    <ModelPillLabel
                      parts={modelParts}
                      showProvider={Boolean(modelParts.provider)}
                      providerMaxWidthClass="max-w-[78px]"
                      modelClassName="font-normal text-ink"
                      providerClassName="font-normal text-ink-faint/70"
                    />
                  ) : undefined
                }
                className={modelSelectCls}
              />
              {effOpts.length === 0 && !effectiveEffort ? (
                <Select
                  disabled
                  quiet={isSpec}
                  alignRight={isSpec}
                  value=""
                  className={isSpec ? effortSelectCls : 'rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-faint opacity-60 outline-none'}
                >
                  <option value="">—</option>
                </Select>
              ) : (
                <Select
                  value={effectiveEffort}
                  quiet={isSpec}
                  alignRight={isSpec}
                  onChange={(v) => {
                    if (!disabled) onChange(role, { effort: v });
                  }}
                  disabled={disabled || effOpts.length === 0}
                  className={effortSelectCls}
                >
                  {effectiveEffort && !effOpts.includes(effectiveEffort) && (
                    <option value={effectiveEffort}>{effortLabel(effectiveEffort)}</option>
                  )}
                  {effOpts.map((ef) => (
                    <option key={ef} value={ef}>
                      {effortLabel(ef)}
                    </option>
                  ))}
                </Select>
              )}
            </div>
            {!inlineNode && roleExtra?.[role] && (
              <div data-role-extra={role} className={`${isCard || isSpec ? '' : 'mb-2 '}grid ${presetGridCls} items-center gap-2`}>
                <span />
                <div className="min-w-0 w-fit">{roleExtra[role]}</div>
              </div>
            )}
            {showPreset && (
              <div data-preset-wing="editable" className={`${isCard ? '' : isSpec ? 'pb-1 ' : 'mb-1.5 '}grid ${presetGridCls} items-center ${isSpec ? 'gap-1.5' : 'gap-2'}`}>
                <span />
                <label className="flex items-center gap-2 pl-1.5">
                  <span className="shrink-0 text-[11px] text-ink-faint">{t('agentPreset')}</span>
                  <Select
                    value={d.agentPreset ?? 'standard'}
                    quiet={isSpec}
                    disabled={disabled}
                    onChange={(v) => {
                      if (!disabled) onChange(role, { agentPreset: v });
                    }}
                    className={presetSelectCls}
                  >
                    <option value="standard">{t('agentPresetStandard')}</option>
                    <option value="minimal">{t('agentPresetMinimal')}</option>
                  </Select>
                </label>
              </div>
            )}
            {showPresetReadonly && (
              <div data-preset-wing="readonly" className={`${isCard ? '' : isSpec ? 'pb-1 ' : 'mb-1.5 '}grid ${presetGridCls} items-center ${isSpec ? 'gap-1.5' : 'gap-2'}`}>
                <span />
                <Tip content={t('raceDshPresetLockedWhy')}>
                  <span className="flex w-fit cursor-help items-center gap-2 pl-1.5 text-[11px] text-ink-faint">
                    <span className="shrink-0">{t('agentPreset')}</span>
                    <span className="flex items-center gap-1 rounded-md bg-bg-panel px-2 py-0.5">
                      {presetLabel}
                      <Lock size={10} />
                    </span>
                  </span>
                </Tip>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
