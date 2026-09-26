/**
 * Select — 主题化下拉选择器（桌面端替代原生 <select>）。
 *
 * 为什么不能用原生 <select>：下拉弹层由 Chromium 自身绘制，不在渲染树里 ——
 * 圆角 / 底色 / 高亮 / 选中态一律不可控。`appearance: none` 只管收起态的控件本体，
 * `::part()` 够不到弹层，Chromium 135+ 的 `appearance: base-select` 才能定制（本仓库
 * Electron 33 = Chromium 130，用不了）。实测（Windows 10）：弹层是系统方角窗口 + 系统蓝
 * 高亮条，暗色主题下照样白底，与本应用的黑金主题完全割裂。手机端早已用 SelectSheet
 * 全面替代（AGENTS.md 契约 127），本组件是桌面端同款收口。
 *
 * 用法刻意与原生 <select> 对齐（value / onChange / disabled / <option> 子节点），
 * 迁移只改标签名与 onChange 形参：
 *   <Select value={v} onChange={(nv) => patch({ v: nv })} className="…">
 *     <option value="a">A</option>
 *   </Select>
 *
 * 行为对齐原生：点击开合、键盘 ↑/↓/Home/End/Enter/Space 选择、Esc 关闭、Tab 关闭、
 * 点外部关闭、禁用项跳过、弹层宽度不小于触发钮、下方空间不足向上翻转。
 *
 * Esc 走触发钮的 onKeyDown + stopPropagation（不注册 window 监听）：原生弹层的 Esc
 * 由浏览器在弹层内消化、不冒泡到页面；若这里注册 window 监听，外层弹窗（设置页 /
 * 定时任务 / 赛马配置的 useEscClose）会被连带关掉。
 */

import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

import { useMenuAnimation } from '../hooks/useMenuAnimation';

export interface SelectProps {
  value: string;
  /** 选中项回调。禁用态（纯展示）可不传。 */
  onChange?: (value: string) => void;
  /** <option> 子节点（与原生一致；条件项 / 片段 / 禁用项都支持）。 */
  children: ReactNode;
  /** 触发钮样式（与原生 select 的 className 同义：布局与外观都挂这里）。 */
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
  id?: string;
}

interface OptionItem {
  value: string;
  label: string;
  disabled?: boolean;
}

/** 取节点纯文本（label 可能是 t() 字符串、数字或多段拼接）。 */
function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return isValidElement(node) ? textOf(node.props.children) : '';
}

/** <option> 元素的口径（React 18 把 ReactElement.props 声明为 any）。 */
interface OptionElementProps {
  children?: ReactNode;
  value?: unknown;
  disabled?: boolean;
}

function collectOptions(node: ReactNode, out: OptionItem[]): void {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    // 断言理由：紧邻的 isValidElement + type 判定即 option 元素，形状由此确定。
    const props = child.props as OptionElementProps;
    // 片段（含 IIFE 返回的 <>…</>）要下钻；Children.toArray 不展平片段。
    if (child.type === Fragment) {
      collectOptions(props.children, out);
      continue;
    }
    if (child.type !== 'option') continue;
    const label = textOf(props.children).replace(/\s+/g, ' ').trim();
    out.push({
      value: props.value == null ? label : String(props.value),
      label,
      disabled: props.disabled === true,
    });
  }
}

export function Select({
  value,
  onChange,
  children,
  className = '',
  disabled,
  'aria-label': ariaLabel,
  id,
}: SelectProps): JSX.Element {
  const options: OptionItem[] = [];
  collectOptions(children, options);

  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<CSSProperties | null>(null);
  const [active, setActive] = useState(0);
  const listId = `sel-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;

  // 选中项不在候选里时原样显示 value，绝不静默回落到第一项：原生 select 的该行为
  // 会画出「引擎默认」而磁盘上存着具体模型，用户读成「点了没反应」。
  const current = options.find((o) => o.value === value);
  const enabledIndexes = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);

  // 定位：以触发钮 rect 为锚，宽度取「触发钮宽」与「弹层自然宽」的较大者并夹到视口
  // 内；下方放不下且上方更宽裕时向上翻转。首帧在 layout effect 里量完即定稿
  // （绘制前完成），不产生可见跳动。
  useLayoutEffect(() => {
    if (!menuOpen) {
      setBox(null);
      return;
    }
    const place = (): void => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const M = 8;
      const GAP = 4;
      const el = popRef.current;
      const w = Math.max(r.width, Math.min(el?.offsetWidth ?? r.width, Math.min(480, vw - M * 2)));
      const below = vh - r.bottom - GAP - M;
      const above = r.top - GAP - M;
      const up = (el?.offsetHeight ?? 0) > below && above > below;
      const left = Math.max(M, Math.min(r.left, vw - M - w));
      const maxHeight = Math.min(340, Math.max(120, up ? above : below));
      setBox(
        up
          ? { position: 'fixed', left, width: w, maxHeight, bottom: vh - r.top + GAP }
          : { position: 'fixed', left, width: w, maxHeight, top: r.bottom + GAP },
      );
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [menuOpen]);

  // 键盘高亮项滚进可视区。**只滚弹层自身**（改 scrollTop），不用 scrollIntoView：
  // 后者会连带滚动页面/外层容器，而下面「外部滚动即关」的 window 捕获监听会立刻
  // 把刚打开的菜单关掉 —— 真实 Chromium 下表现为「点开即关」（jsdom 把
  // scrollIntoView 桩成 no-op，单测抓不到，2026-09-25 离屏探针实测）。
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const pop = popRef.current;
    const item = pop?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    if (!pop || !item) return;
    const popRect = pop.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.top < popRect.top) pop.scrollTop -= popRect.top - itemRect.top;
    else if (itemRect.bottom > popRect.bottom) pop.scrollTop += itemRect.bottom - popRect.bottom;
  }, [menuOpen, active]);

  // 设置页 / 弹窗容器滚动时浮层会与锚点脱节：外部滚动即关（浮层内部滚动不关）。
  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event): void => {
      if (popRef.current && e.target instanceof Node && popRef.current.contains(e.target)) return;
      setOpen(false);
    };
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [open]);

  const openMenu = useCallback((): void => {
    const at = options.findIndex((o) => o.value === value && !o.disabled);
    setActive(at >= 0 ? at : (enabledIndexes[0] ?? 0));
    setOpen(true);
    btnRef.current?.focus();
  }, [options, value, enabledIndexes]);

  const step = (dir: 1 | -1): void => {
    if (enabledIndexes.length === 0) return;
    const at = enabledIndexes.indexOf(active);
    const next =
      at < 0
        ? enabledIndexes[dir === 1 ? 0 : enabledIndexes.length - 1]
        : enabledIndexes[(at + dir + enabledIndexes.length) % enabledIndexes.length];
    // noUncheckedIndexedAccess 下索引取值是 `number | undefined`；上面已保证
    // enabledIndexes 非空，故 `?? active` 兜底不可达，与 openMenu / Home / End
    // 的 `?? 0` 写法同构。
    setActive(next ?? active);
  };

  const commit = (v: string): void => {
    onChange?.(v);
    setOpen(false);
    btnRef.current?.focus();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        openMenu();
      }
      return;
    }
    switch (e.key) {
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        return;
      case 'Tab':
        setOpen(false);
        return;
      case 'ArrowDown':
        e.preventDefault();
        e.stopPropagation();
        step(1);
        return;
      case 'ArrowUp':
        e.preventDefault();
        e.stopPropagation();
        step(-1);
        return;
      case 'Home':
        e.preventDefault();
        setActive(enabledIndexes[0] ?? 0);
        return;
      case 'End':
        e.preventDefault();
        setActive(enabledIndexes[enabledIndexes.length - 1] ?? 0);
        return;
      case 'Enter':
      case ' ': {
        e.preventDefault();
        e.stopPropagation();
        const picked = options[active];
        if (picked && !picked.disabled) commit(picked.value);
        return;
      }
      default:
        return;
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          if (open) setOpen(false);
          else openMenu();
        }}
        onKeyDown={onKeyDown}
        className={`flex items-center gap-1.5 text-left ${className}`}
      >
        <span className="min-w-0 flex-1 truncate">{current ? current.label : value}</span>
        <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
      </button>
      {menuOpen &&
        createPortal(
          <>
            <div
              className={`fixed inset-0 z-[60] ${leaving ? 'overlay-out' : 'overlay-in'}`}
              onClick={() => setOpen(false)}
            />
            <div
              ref={popRef}
              id={listId}
              role="listbox"
              style={box ?? undefined}
              className={`z-[70] w-max max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain scroll-quiet rounded-xl border border-line/70 bg-bg-input py-1 shadow-xl ${
                leaving ? 'pop-out pointer-events-none' : 'pop-in'
              }`}
            >
              {options.map((o, i) => (
                <div
                  key={o.value}
                  id={`${listId}-${i}`}
                  data-idx={i}
                  data-value={o.value}
                  role="option"
                  aria-selected={o.value === value}
                  aria-disabled={o.disabled || undefined}
                  onMouseEnter={() => {
                    if (!o.disabled) setActive(i);
                  }}
                  onClick={() => {
                    if (!o.disabled) commit(o.value);
                  }}
                  className={`flex items-center gap-2 px-3 py-1.5 text-ui transition ${
                    o.disabled
                      ? 'cursor-not-allowed text-ink-faint/50'
                      : `cursor-pointer ${i === active ? 'bg-bg-hover' : ''}`
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">{o.label}</span>
                  {o.value === value && <Check size={13} className="shrink-0 self-center text-accent" />}
                </div>
              ))}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}
