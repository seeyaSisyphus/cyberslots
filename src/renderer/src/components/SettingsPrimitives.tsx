/**
 * SettingsPrimitives — 设置页及工具设置分栏共享原语（PaneProps / Section / Segmented / Toggle）。
 */
import { useLayoutEffect, useRef, useState } from 'react';
import type { AppSettings } from '@shared/types';
import { SettingInfoTip, Toggle } from './SettingRow';

// ---------------------------------------------------------------- general

export interface PaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

// -------------------------------------------------------------- primitives
export function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <section data-settings-section>
      <div data-settings-section-title className="group/row mb-2 flex items-center gap-1 text-[12px] font-semibold text-ink-soft">
        <span>{title}</span>
        {hint != null && <SettingInfoTip content={hint} />}
      </div>
      {children}
    </section>
  );
}

export function Segmented({
  value,
  options,
  onChange,
  small,
}: {
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (id: string) => void;
  small?: boolean;
}): JSX.Element {
  // 选中项滑动高亮胶囊 — 与新建会话选引擎同款：测量选中按钮位置，
  // 用绝对定位的胶囊平移过渡代替逐按钮背景瞬移。
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = btnRefs.current[value];
    if (!el) return;
    setPill((prev) => {
      const next = { left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height
        ? prev
        : next;
    });
  }, [value, options]);

  return (
    <div className={`relative inline-flex items-center gap-0.5 rounded-lg border border-line bg-bg-panel ${small ? 'p-0.5' : 'p-1'}`}>
      {pill && (
        <div
          className="pointer-events-none absolute rounded-md bg-bg shadow-sm transition-all duration-300 ease-out"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height }}
        />
      )}
      {options.map((o) => (
        <button
          key={o.id}
          ref={(el) => { btnRefs.current[o.id] = el; }}
          onClick={() => onChange(o.id)}
          className={`relative rounded-md transition ${small ? 'px-2 py-0.5 text-[10.5px]' : 'px-3.5 py-1.5 text-ui'} ${value === o.id ? 'font-medium text-ink' : 'text-ink-soft hover:text-ink'
            }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export { Toggle };
