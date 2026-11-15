/**
 * SettingRow (mobile) — 手机端一体化分组卡片与点击左侧标题就地手风琴揭示原语。
 *
 * 交互规范（触屏无 hover 方案 A）：
 * - 静止态零常驻小字、零逐行 ⓘ 图标；
 * - 无 hint 的行：左侧为纯文本标签；
 * - 有 hint 的行：左侧标签为独立按钮热区（带极淡点状底线微暗示），与右侧控件物理隔离防误触；
 *   点按左侧标签触发轻触觉并在本行内平滑滑出说明，同页单行互斥（展开新行自动收起旧行）。
 */

import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';

import { haptics } from '../services/haptics';

interface SettingAccordionContextValue {
  activeId: string | null;
  toggle: (id: string) => void;
}

const SettingAccordionContext = createContext<SettingAccordionContextValue | null>(null);

export function SettingAccordionScope({
  resetKey,
  children,
}: {
  resetKey?: string;
  children: ReactNode;
}): JSX.Element {
  const [activeId, setActiveId] = useState<string | null>(null);
  useEffect(() => {
    setActiveId(null);
  }, [resetKey]);
  const toggle = (id: string): void => {
    setActiveId((prev) => (prev === id ? null : id));
  };
  return (
    <SettingAccordionContext.Provider value={{ activeId, toggle }}>
      {children}
    </SettingAccordionContext.Provider>
  );
}

export function SettingGroup({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <div
      className={`divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75 ${className}`}
    >
      {children}
    </div>
  );
}

export interface SettingRowProps {
  label: string;
  /** L1 说明：默认折叠，点左侧标签就地手风琴滑出 */
  hint?: ReactNode;
  /** L2 常驻副标（如子代理角色 slug / DSH 当前预设动态释义）：不折叠 */
  subtitle?: ReactNode;
  children: ReactNode;
}

export function SettingRow({ label, hint, subtitle, children }: SettingRowProps): JSX.Element {
  const rowId = useId();
  const panelId = `${rowId}-hint`;
  const ctx = useContext(SettingAccordionContext);
  const [localOpen, setLocalOpen] = useState(false);

  const hasHint =
    hint !== undefined &&
    hint !== null &&
    hint !== false &&
    !(typeof hint === 'string' && hint.trim() === '');

  const expanded = hasHint && (ctx ? ctx.activeId === rowId : localOpen);

  const handleToggle = (): void => {
    haptics.selection();
    if (ctx) ctx.toggle(rowId);
    else setLocalOpen((prev) => !prev);
  };

  if (!hasHint) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium leading-snug text-ink">{label}</div>
          {subtitle != null && (
            <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{subtitle}</div>
          )}
        </div>
        <div className="shrink-0">{children}</div>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 px-4 py-3 transition">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={handleToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleToggle();
          }
        }}
        className="min-w-0 flex-1 cursor-pointer text-left focus:outline-none active:opacity-75"
      >
        <div className="text-[13px] font-medium leading-snug text-ink underline decoration-dotted decoration-ink-faint/45 underline-offset-4">
          {label}
        </div>
        {subtitle != null && (
          <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{subtitle}</div>
        )}
      </div>
      <div className="shrink-0">{children}</div>
      <div
        id={panelId}
        data-setting-hint-panel
        aria-hidden={!expanded}
        className="grid basis-full transition-[grid-template-rows] duration-200 ease-out"
        style={{ gridTemplateRows: expanded ? '1fr' : '0fr' }}
      >
        <div className="min-h-0 overflow-hidden">
          <div
            onClick={handleToggle}
            className="pt-1.5 text-[11.5px] leading-relaxed text-ink-faint"
          >
            {hint}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      aria-pressed={checked}
      onClick={() => {
        haptics.impact('light');
        onChange(!checked);
      }}
      className="h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-40"
      style={{ background: checked ? 'var(--accent)' : 'var(--bg-active)' }}
    >
      <span
        className="block h-4 w-4 rounded-full bg-white shadow-sm transition"
        style={{ transform: checked ? 'translateX(18px)' : 'translateX(2px)' }}
      />
    </button>
  );
}
