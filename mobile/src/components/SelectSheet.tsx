/**
 * SelectSheet & MobileSelect — 移动端统一风格的高质感选择器抽屉与下拉组件。
 *
 * 彻底消除移动端浏览器原生选择控件弹出的系统白底单选框（Android/iOS native picker），
 * 统一采用 CyberSlots 极简通透毛玻璃抽屉、触觉反馈、分组与即时搜索能力。
 */

import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';

import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { ModelList } from './ModelList';
import { Sheet } from './Sheet';
export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  sublabel?: string;
  group?: string;
  /** 组头展示名（provider 友好名）；缺省回落 `group`。`listStyle="model"` 下透传给
   *  `ModelList`（与对话内模型列表同源同形）。 */
  groupLabel?: string;
  disabled?: boolean;
  /** 进行中态：保持高亮与不降透明度，右侧以 BrandSpinner 替代勾选。 */
  pending?: boolean;
  /** 选项行右侧附加交互控件（如单槽刷新按钮，不与整行点击嵌套）。 */
  trailing?: ReactNode;
}

export interface SelectSheetProps<T extends string = string> {
  open: boolean;
  onClose: () => void;
  title?: string;
  /** 标题栏右侧、关闭按钮左侧的附加操作区（如刷新按钮）。 */
  headerExtra?: ReactNode;
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  closeOnSelect?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  portal?: boolean;
  dismissable?: boolean;
  /** 列表渲染风格：`model` = 模型目录专用（等宽 provider 组头 + 当前值强调色 ✓），
   *  与对话内「模型 & 思考深度」抽屉**共用** `ModelList`；缺省 = 通用选择器。 */
  listStyle?: 'default' | 'model';
}

export function SelectSheet<T extends string = string>({
  open,
  onClose,
  title,
  headerExtra,
  value,
  options,
  onChange,
  closeOnSelect = true,
  searchable,
  searchPlaceholder,
  emptyText,
  portal = true,
  dismissable,
  listStyle = 'default',
}: SelectSheetProps<T>): JSX.Element | null {
  const t = useT();
  const [query, setQuery] = useState('');

  const handleClose = useCallback((): void => {
    setQuery('');
    onClose();
  }, [onClose]);

  useBackIntercept(open, handleClose, { modal: 'select-sheet' });
  // 选项较多（>= 7）且未显式指定 searchable 时，自动启用搜索
  const enableSearch = searchable ?? options.length >= 7;

  const effectiveSearchPlaceholder = useMemo(() => {
    if (searchPlaceholder) return searchPlaceholder;
    if (title && (title.includes(t('engine')) || title.toLowerCase().includes('engine'))) {
      return t('engineSearchPlaceholder');
    }
    return t('modelSearchPlaceholder');
  }, [searchPlaceholder, title, t]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.sublabel && opt.sublabel.toLowerCase().includes(q)) ||
        opt.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  // 按 group 组织选项
  const grouped = useMemo(() => {
    const map = new Map<string, SelectOption<T>[]>();
    for (const opt of filtered) {
      const g = opt.group || '';
      const list = map.get(g) ?? [];
      list.push(opt);
      map.set(g, list);
    }
    return Array.from(map.entries()).map(([group, items]) => ({ group, items }));
  }, [filtered]);

  const handlePick = (opt: SelectOption<T>): void => {
    if (opt.disabled || opt.pending) return;
    haptics.selection();
    onChange(opt.value);
    if (closeOnSelect) handleClose();
  };

  return (
    <Sheet
      open={open}
      onClose={handleClose}
      dock
      portal={portal}
      dismissable={dismissable}
      cardClassName="bg-bg text-ink max-h-[82vh]"
    >
      {/* 标题栏 */}
      <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3">
        <h3 className="min-w-0 truncate text-[15px] font-semibold tracking-tight text-ink">{title || t('model')}</h3>
        <div className="flex shrink-0 items-center gap-1">
          {headerExtra}
          <button
            onClick={() => {
              haptics.impact('light');
              handleClose();
            }}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* 搜索框 */}
      {enableSearch && (
        <div className="px-4 pb-2 pt-1">
          <div className="relative flex items-center">
            <Search size={14} className="pointer-events-none absolute left-3 text-ink-faint" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={effectiveSearchPlaceholder}
              className="w-full rounded-xl border border-line bg-bg-input py-2 pl-9 pr-8 text-[12.5px] text-ink outline-none transition focus:border-accent"
            />
            {query && (
              <button
                onClick={() => setQuery('')}
                className="absolute right-2.5 flex h-5 w-5 items-center justify-center rounded-full text-ink-faint hover:text-ink"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* 选项列表 */}
      <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto px-3 pb-8 pt-1">
        {filtered.length === 0 ? (
          <div className="py-8 text-center text-[12.5px] text-ink-faint">
            {emptyText || t('noOptions')}
          </div>
        ) : listStyle === 'model' ? (
          <ModelList
            items={filtered.map((o) => ({ value: o.value, label: o.label, group: o.group, groupLabel: o.groupLabel, disabled: o.disabled }))}
            current={value}
            onPick={(v) => {
              const opt = filtered.find((o) => o.value === v);
              if (opt) handlePick(opt);
            }}
          />
        ) : (
          <div className="space-y-1">
            {grouped.map(({ group, items }) => (
              <div key={group || '__default__'} className="space-y-0.5">
                {group && (
                  <div className="px-3 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
                    {group}
                  </div>
                )}
                {items.map((opt) => {
                  const selected = opt.value === value;
                  const isPending = opt.pending === true;
                  const pickBtn = (
                    <button
                      key={opt.trailing ? undefined : opt.value}
                      disabled={opt.disabled || isPending}
                      aria-busy={isPending || undefined}
                      onClick={() => handlePick(opt)}
                      className={`flex ${opt.trailing ? 'min-w-0 flex-1' : 'w-full'} items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left transition ${
                        isPending
                          ? 'bg-accent-soft text-accent font-medium cursor-wait'
                          : selected
                            ? 'bg-accent-soft text-accent font-medium'
                            : 'text-ink hover:bg-bg-hover active:bg-bg-hover active:scale-[0.99]'
                      } ${opt.disabled && !isPending ? 'opacity-40 cursor-not-allowed' : ''}`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px]">{opt.label}</div>
                        {opt.sublabel && (
                          <div
                            className={`truncate text-[11px] ${isPending ? 'activity-text' : 'text-ink-faint'}`}
                            data-text={isPending ? opt.sublabel : undefined}
                          >
                            {opt.sublabel}
                          </div>
                        )}
                      </div>
                      {isPending ? (
                        <BrandSpinner size={15} color="var(--accent)" />
                      ) : selected ? (
                        <Check size={16} className="shrink-0 text-accent" strokeWidth={2.5} />
                      ) : null}
                    </button>
                  );
                  return opt.trailing ? (
                    <div key={opt.value} className="flex items-center gap-1">
                      {pickBtn}
                      {opt.trailing}
                    </div>
                  ) : (
                    pickBtn
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  );
}

export interface MobileSelectProps<T extends string = string> {
  title?: string;
  headerExtra?: ReactNode;
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  className?: string;
  variant?: 'default' | 'ghost';
  listStyle?: 'default' | 'model';
  renderTrigger?: (selected: SelectOption<T> | undefined, openSheet: () => void) => ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  closeOnSelect?: boolean;
  portal?: boolean;
  /** 文本截断呈现风格：`truncate` = 省略号（默认）；`fade` = 结尾渐变羽化（去省略号多显示文字） */
  textOverflow?: 'truncate' | 'fade';
}

export function MobileSelect<T extends string = string>({
  title,
  headerExtra,
  value,
  options,
  onChange,
  placeholder,
  disabled = false,
  searchable,
  searchPlaceholder,
  emptyText,
  className = '',
  variant = 'default',
  listStyle = 'default',
  renderTrigger,
  open: openProp,
  onOpenChange,
  closeOnSelect = true,
  portal = true,
  textOverflow = 'truncate',
}: MobileSelectProps<T>): JSX.Element {
  const [internalOpen, setInternalOpen] = useState(false);
  const controlled = openProp !== undefined;
  const effectiveOpen = controlled ? openProp : internalOpen;
  const selected = useMemo(() => options.find((o) => o.value === value), [options, value]);

  const handleOpen = (): void => {
    if (disabled) return;
    haptics.impact('light');
    if (!controlled) setInternalOpen(true);
    onOpenChange?.(true);
  };

  return (
    <>
      {renderTrigger ? (
        renderTrigger(selected, handleOpen)
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={handleOpen}
          className={`flex min-w-0 items-center justify-between gap-1.5 transition active:scale-[0.98] ${
            variant === 'ghost'
              ? 'rounded-lg px-2 py-1 text-[12px] text-ink-soft hover:bg-bg-hover'
              : 'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-[12px] text-ink shadow-sm'
          } ${disabled ? 'opacity-40 cursor-not-allowed' : ''} ${className}`}
        >
          <span
            className={`min-w-0 flex-1 text-left font-mono ${
              textOverflow === 'fade' ? 'fade-text-right' : 'truncate'
            }`}
          >
            {selected ? selected.label : placeholder || value || '—'}
          </span>
          <ChevronDown size={13} className="shrink-0 text-ink-faint" />
        </button>
      )}

      <SelectSheet
        open={effectiveOpen}
        onClose={() => {
          if (!controlled) setInternalOpen(false);
          onOpenChange?.(false);
        }}
        title={title}
        headerExtra={headerExtra}
        value={value}
        options={options}
        onChange={onChange}
        closeOnSelect={closeOnSelect}
        searchable={searchable}
        searchPlaceholder={searchPlaceholder}
        emptyText={emptyText}
        portal={portal}
        listStyle={listStyle}
      />
    </>
  );
}
