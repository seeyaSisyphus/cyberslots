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
 * - `builderPresetEditable`：执行者会话未创建时可切 standard/minimal；已创建（preset
 *   已随会话固化）或非 Builder 角色则转只读锁形（`RaceRoleConfig.agentPreset`：
 *   发令后不可改）。
 * - `variant`：`card` = 调整角色弹窗的独立卡，`plain` = 发令/设置表格行。
 */

import { Lock } from 'lucide-react';

import type { EngineId, PartialEngineMap } from '@shared/types';
import type { ModelOption } from '@shared/modelCatalog';
import { withCurrent } from '@shared/modelCatalog';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import type { EngineResolvedTargetFields, EngineTargetSelectionLike } from '@shared/engineTargetDefaults';
import { effortLabel } from '@shared/format';
import type { RaceRole, TuneRolePhase } from '@shared/race';
import { raceRoleKey, useT, type MsgKey } from '../../i18n';
import { ENGINE_LABELS, EngineIcon } from '../EngineIcon';
import { Select } from '../Select';
import { Tip } from '../Tip';

/**
 * 列宽唯一真源：表头与数据行引用同一串。
 * 首列 88px 容得下「执行者」+ 引擎微标；末列 96px 与思考档文案等宽。
 */
export const RACE_ROLE_GRID = 'grid-cols-[88px_1fr_1.4fr_96px]';
/** DSH 模式附翼栅格：左列留空，控件左缘与上方「引擎」列同轴（契约 261）。 */
const PRESET_GRID = 'grid-cols-[88px_1fr]';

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
  /** 行根 data-* 属性名；调整角色弹窗用 `data-tune-role`（回归锚点）。 */
  rowDataAttr?: 'data-race-role' | 'data-tune-role';
  variant?: 'plain' | 'card';
  /** 角色字段变更：调用方自行补默认值 / 脏值比较 / 落库。 */
  onChange: (role: RaceRole, patch: Partial<RaceRoleRowValue>) => void;
}

export function RaceRoleRows({
  roles,
  values,
  modelOptions,
  resolveTarget,
  engineOrder,
  availability,
  builderPresetEditable = true,
  meta,
  rowDataAttr = 'data-race-role',
  variant = 'plain',
  onChange,
}: RaceRoleRowsProps): JSX.Element {
  const t = useT();

  return (
    <>
      {roles.map((role) => {
        const d = values[role];
        if (!d) return null;
        const mOpts = modelOptions(d.engine);
        const resolved = resolveTarget(d.engine, d);
        const effectiveModelId = resolved.effectiveModelId;
        const effOpts = resolved.efforts;
        const effectiveEffort = resolved.effectiveEffort ?? '';
        // 直接以引擎设置默认 / 目录默认回显具体模型，不显示「跟随引擎默认」或「引擎默认」哨兵。
        const modelItems = withCurrent(
          [...mOpts],
          effectiveModelId,
          (value) => ({ value, label: value }),
        );
        // DSH 模式附翼：仅 dsh 引擎出现；Builder 在会话创建前可切，创建后转只读锁形；
        // 其余角色由主进程硬编码 standard，恒为只读。
        const presetSupported = engineSupportsAgentPreset(d.engine);
        const showPreset = presetSupported && role === 'builder' && builderPresetEditable;
        const showPresetReadonly = presetSupported && (role !== 'builder' || !builderPresetEditable);
        const presetLabel = d.agentPreset === 'minimal' ? t('agentPresetMinimal') : t('agentPresetStandard');
        const phase = meta?.[role]?.phase;
        const presetSelectCls =
          'min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent';

        return (
          <div
            key={role}
            {...{ [rowDataAttr]: role }}
            className={variant === 'card' ? 'rounded-xl border border-line/60 bg-bg-panel/70 px-3 py-2.5' : undefined}
          >
            <div className={`mb-1.5 grid ${RACE_ROLE_GRID} items-center gap-2`}>
              <div className="flex min-w-0 flex-col">
                <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-ink">
                  <EngineIcon engine={d.engine} size={13} className="shrink-0" />
                  <span className="truncate">{t(raceRoleKey(role))}</span>
                </span>
                {phase && (
                  <span data-tune-phase={phase} className="mt-0.5 truncate text-[10px] leading-none text-ink-faint">
                    {t(PHASE_KEY[phase])}
                  </span>
                )}
              </div>
              <Select
                value={d.engine}
                onChange={(v) => onChange(role, { engine: v as EngineId })}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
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
                onChange={(v) => onChange(role, { modelId: v })}
                items={modelItems.length > 0 ? modelItems : [{ value: '', label: '—', disabled: true }]}
                disabled={modelItems.length === 0}
                searchPlaceholder={t('ocSearchModel')}
                emptyText={t('ocNoMatch')}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
              />
              {effOpts.length === 0 && !effectiveEffort ? (
                <Select
                  disabled
                  value=""
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-faint opacity-60 outline-none"
                >
                  <option value="">—</option>
                </Select>
              ) : (
                <Select
                  value={effectiveEffort}
                  onChange={(v) => onChange(role, { effort: v })}
                  disabled={effOpts.length === 0}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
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
            {showPreset && (
              <div data-preset-wing="editable" className={`mb-1.5 grid ${PRESET_GRID} items-center gap-2`}>
                <span />
                <label className="flex items-center gap-2">
                  <span className="shrink-0 text-[11px] text-ink-faint">{t('agentPreset')}</span>
                  <Select
                    value={d.agentPreset ?? 'standard'}
                    onChange={(v) => onChange(role, { agentPreset: v })}
                    className={presetSelectCls}
                  >
                    <option value="standard">{t('agentPresetStandard')}</option>
                    <option value="minimal">{t('agentPresetMinimal')}</option>
                  </Select>
                </label>
              </div>
            )}
            {showPresetReadonly && (
              <div data-preset-wing="readonly" className={`mb-1.5 grid ${PRESET_GRID} items-center gap-2`}>
                <span />
                <Tip content={t('raceDshPresetLockedWhy')}>
                  <span className="flex w-fit cursor-help items-center gap-2 text-[11px] text-ink-faint">
                    <span className="shrink-0">{t('agentPreset')}</span>
                    <span className="flex items-center gap-1 rounded-md border border-line bg-bg-panel px-2 py-0.5">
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
