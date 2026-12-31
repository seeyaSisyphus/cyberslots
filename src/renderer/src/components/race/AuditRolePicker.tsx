/**
 * AuditRolePicker — 桌面端审计角色预设的 11px 无边框幽灵选择器（用于 RaceRoleRows 第二行）。
 *
 * 复用 `Select` 原语：自动获得 portal、焦点环、Esc 不误关外层弹窗、禁用项跳过等契约。
 * 禁重场景（设置页）可将已选于其他槽位的预设设为 disabled。
 */

import {
  auditRolePresetDisplayName,
  buildAuditRolePresetOptions,
  isAuditRolePresetComplete,
  type ResolvedAuditRolePreset,
} from '@shared/raceAuditRoles';
import { useT } from '../../i18n';
import { Select } from '../Select';

export interface AuditRolePickerProps {
  value: string;
  presets: readonly ResolvedAuditRolePreset[];
  disabledPresetIds?: readonly string[];
  disabled?: boolean;
  /** 单行角色列直显态（无冗余「审计 1/2/3」标签，中性主墨色 + 静止态淡出箭头）。 */
  inlineRole?: boolean;
  /** 当同时选了同名预设时附加区分序号（如 `综合审计 #1`）。 */
  displayName?: string;
  /** 重复预设时的 1 基序号（与 `displayName` 择一传即可，内部自动拼接 ` #n`）。 */
  ordinal?: number;
  onChange: (presetId: string) => void;
  ariaLabel?: string;
}

export default function AuditRolePicker({
  value,
  presets,
  disabledPresetIds,
  disabled = false,
  inlineRole = false,
  displayName,
  ordinal,
  onChange,
  ariaLabel,
}: AuditRolePickerProps): JSX.Element {
  const t = useT();
  const currentPreset = presets.find((p) => p.id === value);
  const currentBaseName = auditRolePresetDisplayName(currentPreset, t('raceAuditRoleUnnamed'), value);
  const currentIncomplete = currentPreset ? !isAuditRolePresetComplete(currentPreset) : false;
  const shownText = displayName ?? (ordinal ? `${currentBaseName} #${ordinal}` : currentBaseName);
  const options = buildAuditRolePresetOptions(presets, {
    currentId: value,
    unnamedLabel: t('raceAuditRoleUnnamed'),
    incompleteBadge: t('raceAuditRoleIncompleteBadge'),
    disabledIds: disabledPresetIds,
  });

  return (
    <Select
      value={value}
      disabled={disabled}
      quiet={inlineRole}
      aria-label={ariaLabel ?? t('raceAuditRolePickerTitle')}
      triggerContent={
        inlineRole ? (
          <span className="inline-flex min-w-0 max-w-full items-center gap-1">
            <span className="min-w-0 truncate">{shownText}</span>
            {currentIncomplete && (
              <span
                data-audit-preset-picker-incomplete=""
                className="shrink-0 whitespace-nowrap rounded-full bg-warn/10 px-1.5 text-[9.5px] font-medium text-warn"
              >
                {t('raceAuditRoleIncompleteBadge')}
              </span>
            )}
          </span>
        ) : undefined
      }
      onChange={onChange}
      className={
        inlineRole
          ? 'min-w-0 max-w-full rounded-md px-1 py-0.5 text-[12px] font-medium leading-tight text-ink outline-none transition-colors hover:bg-bg-hover focus-visible:ring-1 focus-visible:ring-accent/40 disabled:opacity-50'
          : 'max-w-full rounded px-0.5 py-0.5 text-[11px] leading-tight text-ink-faint outline-none transition hover:bg-bg-hover/70 hover:text-ink focus:text-ink disabled:opacity-50'
      }
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value} disabled={opt.disabled}>
          {opt.label}
        </option>
      ))}
    </Select>
  );
}
