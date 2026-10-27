/**
 * ModelList — 模型选择列表的**唯一渲染实现**（桌面 / 移动共用，纯表现件）。
 *
 * 由来（2026-10-27 用户实测）：对话内「模型 & 思考深度」抽屉的列表按 provider 分组、
 * 显示短名 + 勾选，而赛马选手 / 引擎设置里的模型列表是平铺长名（`qoder / Cantus 400K`）、
 * 没有组头 —— 同一份目录在两处渲染成两种形态。本组件把列表本身收成一份：分组头、
 * 短名、当前值标记、行尾元数据、空态、键盘 ARIA 全部只在这里实现。
 *
 * 两种选择语义（契约 102 / 149，闭集，新增第三语义必须先改契约）：
 *  · `single`：模型**当前值**（契约 102）—— 淡金底衬 + 右侧 Accent 勾号；
 *  · `multi`：白名单多选（契约 149）—— 左侧 checkbox 是选中态 SSOT，行恒中性底。
 *
 * 纯表现件（契约 455）：禁 `useT` / store / `document` / `window` / portal / `fixed
 * inset-0`。文案由调用方注入（`emptyText`），弹层容器与触发器留在端内。
 */

import { Check, ImageIcon } from 'lucide-react';

import {
  flattenModelGroups,
  groupModelOptions,
  type ModelOption,
} from '@shared/modelCatalog';

export interface ModelListProps {
  items: readonly ModelOption[];
  /** 单选当前值（契约 102：淡金底 + 右侧 Check）。 */
  current?: string;
  onPick?: (value: string) => void;
  /** 选择语义闭集：`single` = 契约 102；`multi` = 契约 149（左侧 checkbox、行中性）。 */
  mode?: 'single' | 'multi';
  /** multi：已勾选集合。 */
  checked?: readonly string[];
  onToggle?: (value: string) => void;
  /** 空列表文案（包装器注入；共享层禁 i18n）。 */
  emptyText?: string;
  /** 行 hover 回调（桌面能力详情卡）。触屏端不传。 */
  onHover?: (value: string | null) => void;
  /** 键盘宿主：存在即进入 listbox 语义（输出 role="option" / data-idx / role="group" / id）。 */
  keyboard?: { activeValue?: string; rowIdPrefix: string };
  /** 容器附加类（可承载 `pl-6` 缩进；组头与分割线随之缩进）。 */
  className?: string;
}

export function ModelList({
  items,
  current,
  onPick,
  mode = 'single',
  checked,
  onToggle,
  emptyText,
  onHover,
  keyboard,
  className = '',
}: ModelListProps): JSX.Element {
  const groups = groupModelOptions(items);
  const flat = flattenModelGroups(groups);
  // `data-idx` 与桌面 `Select` 的键盘序同源（都来自 flattenModelGroups）：分组会重排，
  // 用原数组下标会让「高亮行」与「提交行」错位。
  const indexOf = new Map(flat.map((o, i) => [o.value, i]));
  const multi = mode === 'multi';

  if (items.length === 0) {
    return (
      <div data-model-list="" className={className}>
        {emptyText ? <div className="px-3 py-6 text-center text-[12.5px] text-ink-faint">{emptyText}</div> : null}
      </div>
    );
  }

  return (
    <div
      data-model-list=""
      className={className}
      {...(keyboard ? { role: 'presentation' as const } : {})}
    >
      {groups.map((g, groupIdx) => (
        <div
          key={g.group || '__ungrouped__'}
          data-model-group={g.group}
          data-provider={g.group}
          data-group-count={g.items.length}
          className={groupIdx > 0 ? 'mt-1.5 border-t border-line/30 pt-2' : 'pt-0.5'}
          {...(keyboard && g.group ? { role: 'group' as const, 'aria-label': g.groupLabel } : {})}
        >
          {g.group ? (
            <div
              data-model-group-header={g.group}
              className="flex items-center justify-between px-2.5 pb-1 pt-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-faint"
            >
              <span className="truncate">{g.groupLabel || g.group}</span>
              <span className="shrink-0 text-[9.5px] font-normal tabular-nums text-ink-faint/70">
                {g.items.length}
              </span>
            </div>
          ) : null}
          <div className="space-y-0.5">
            {g.items.map((item) => {
              const flatIndex = indexOf.get(item.value) ?? 0;
              const isCurrent = !multi && item.value === current;
              const isChecked = multi && (checked?.includes(item.value) ?? false);
              const isActive = keyboard?.activeValue === item.value;
              const rowClass = `flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] leading-5 transition ${
                item.disabled ? 'cursor-not-allowed opacity-40' : ''
              } ${
                isCurrent
                  ? 'bg-accent-soft font-medium text-accent'
                  : `${isActive ? 'bg-bg-hover' : ''} text-ink ${item.disabled ? '' : 'hover:bg-bg-hover'}`
              }`;
              const common = {
                'data-model-option': item.value,
                'data-value': item.value,
                'data-idx': flatIndex,
                'data-current': isCurrent ? '' : undefined,
                'data-checked': isChecked ? '' : undefined,
                ...(keyboard
                  ? {
                      role: 'option' as const,
                      'aria-selected': isCurrent,
                      tabIndex: -1,
                      id: `${keyboard.rowIdPrefix}-${flatIndex}`,
                    }
                  : {}),
              };
              const onEnter = onHover ? () => onHover(item.value) : undefined;
              const onLeave = onHover ? () => onHover(null) : undefined;

              const trailing = (
                <span className="flex shrink-0 items-center gap-1.5">
                  {item.meta?.ctx ? (
                    <span className="font-mono text-[10px] text-ink-faint">{item.meta.ctx}</span>
                  ) : null}
                  {item.meta?.image ? <ImageIcon size={10} className="text-ink-faint" /> : null}
                  {isCurrent ? <Check size={13} strokeWidth={2.5} className="shrink-0 text-accent" /> : null}
                </span>
              );

              // multi 用 `<label>` + 真实 checkbox（契约 149：左侧控件是选中态 SSOT）；
              // single 用 `<button>`（整行可点 = 选择动作）。两种宿主都不嵌套交互元素。
              return multi ? (
                <label
                  key={item.value}
                  {...common}
                  onMouseEnter={onEnter}
                  onMouseLeave={onLeave}
                  className={`${rowClass} ${item.disabled ? '' : 'cursor-pointer'}`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={isChecked}
                      disabled={item.disabled}
                      onChange={() => {
                        if (!item.disabled) onToggle?.(item.value);
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  </span>
                  {trailing}
                </label>
              ) : (
                <button
                  key={item.value}
                  type="button"
                  disabled={item.disabled}
                  {...common}
                  onMouseEnter={onEnter}
                  onMouseLeave={onLeave}
                  onClick={() => {
                    if (!item.disabled) onPick?.(item.value);
                  }}
                  className={rowClass}
                >
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {trailing}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
