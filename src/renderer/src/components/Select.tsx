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
import { Check, ChevronDown, Search } from 'lucide-react';

import type { ModelOption } from '@shared/modelCatalog';
import {
  filterModelOptions,
  flattenModelGroups,
  formatSelectedModelLabel,
  groupModelOptions,
  shouldShowModelSearch,
  summarizeModelProviders,
} from '@shared/modelCatalog';
import { useAirspaceIntersection } from '../hooks/useAirspaceIntersection';
import { useDismissOnAncestorScroll } from '../hooks/useDismissOnAncestorScroll';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { LayerScopeProvider } from '../layers/LayerScope';
import {
  queryFocusableElements,
  useActivePopoverRegistration,
  useDialogFocusPortal,
  useWindowPortalLayer,
} from '../layers/portalLayer';
import { useSidebarOverlay, useSidebarPeekLock } from './sidebar/SidebarOverlayContext';
import { ModelList } from './ModelList';
import { Tip } from './Tip';
import { ConversationSurfaceReset } from './stream/ConversationColumnShell';

interface SelectBase {
  value: string;
  /** 选中项回调。禁用态（纯展示）可不传。 */
  onChange?: (value: string) => void;
  /** 触发钮样式（与原生 select 的 className 同义：布局与外观都挂这里）。 */
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
  id?: string;
  /** items 模式：搜索框显隐。缺省 = `shouldShowModelSearch(items.length)`。 */
  searchable?: boolean;
  /** items 模式：搜索占位符（调用方注入，桌面用 `t('ocSearchModel')`）。 */
  searchPlaceholder?: string;
  /** items 模式：空结果文案（调用方注入，桌面用 `t('ocNoMatch')`）。 */
  emptyText?: string;
  /** items 模式：分组头右侧是否展示条目计数（默认 true）。 */
  showGroupCounts?: boolean;
  /** 静谧触发态：静止态隐藏右侧下拉箭头，hover/focus/展开时浮现（不占布局跳动）。 */
  quiet?: boolean;
  /** 自定义触发区主内容（如 ModelPillLabel / 分组采纳策略占位），不传则沿用 triggerText。 */
  triggerContent?: ReactNode;
  /** 触发文本右对齐（如思考深度列）。 */
  alignRight?: boolean;
  /** 按 option value 渲染定宽居中前导图标（缺省不渲染图标槽）。 */
  optionIcon?: (value: string) => ReactNode;
}

/** 两种互斥模式：`children`（<option> 子节点，既有全部调用）或 `items`
 *  （共享 `ModelList` 渲染的模型目录）。联合类型保证二选一，避免「两种都传」时
 *  出现第二套行渲染语义。 */
export type SelectProps =
  | (SelectBase & { children: ReactNode; items?: never })
  | (SelectBase & { items: readonly ModelOption[]; children?: never });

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

export function Select(props: SelectProps): JSX.Element {
  const {
    value,
    onChange,
    className = '',
    disabled,
    'aria-label': ariaLabel,
    id,
    searchable,
    searchPlaceholder,
    emptyText,
    showGroupCounts = true,
    quiet = false,
    triggerContent,
    alignRight = false,
    optionIcon,
  } = props;
  const items = props.items;
  const children = props.children;
  const options: OptionItem[] = [];
  if (!items) collectOptions(children, options);

  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [box, setBox] = useState<CSSProperties | null>(null);
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState('');
  const listId = `sel-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;

  // items 模式：共享派生（实际多 provider 判据 / 分组 / 拍平 / 过滤 / 阈值）全部来自 `@shared/modelCatalog`；
  // 判据必须在搜索过滤前算好（防搜剩单组时组头自毁）；键盘下标须与渲染序同源。
  const itemsMode = !!items;
  const itemsMultiProvider = items ? summarizeModelProviders(items).isMultiProvider : false;
  const searchMode = itemsMode && (searchable ?? shouldShowModelSearch(items.length));
  const filtered = items ? filterModelOptions(items, query) : [];
  const flat = items
    ? (itemsMultiProvider ? flattenModelGroups(groupModelOptions(filtered)) : [...filtered])
    : [];
  const listOptions: readonly (ModelOption | OptionItem)[] = items ? flat : options;

  // 选中项不在候选里时原样显示 value，绝不静默回落到第一项：原生 select 的该行为
  // 会画出「引擎默认」而磁盘上存着具体模型，用户读成「点了没反应」。
  const current = items
    ? items.find((o) => o.value === value)
    : options.find((o) => o.value === value);
  const triggerText = items
    ? formatSelectedModelLabel(items, value, itemsMultiProvider, current ? current.label : value)
    : (current ? current.label : value);
  const enabledIndexes = listOptions.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);
  const activeItem = listOptions[active];
  const activeDescendant = items
    ? activeItem
      ? `${listId}-${active}`
      : undefined
    : `${listId}-${active}`;

  // 关闭后清空搜索词：下次打开从完整目录开始（不在离场动画期间清，避免可见跳动）。
  useEffect(() => {
    if (!menuOpen) setQuery('');
  }, [menuOpen]);

  // 过滤结果变化时把高亮重置到首个可用项（防指向陈旧下标）。
  // 只依赖 query：`enabledIndexes` 每渲染都是新数组，放进依赖会在每次 ↑/↓ 后
  // 立刻把高亮重置回第一项。
  useEffect(() => {
    if (!menuOpen || !items) return;
    setActive(enabledIndexes[0] ?? 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  // 定位：以触发钮 rect 为锚，宽度取「触发钮宽」与「弹层自然宽」的较大者并夹到视口
  // 内；下方放不下且上方更宽裕时向上翻转。首帧在 layout effect 里量完即定稿
  // （绘制前完成），不产生可见跳动。items 模式按 102 的 320px 宽下限收敛。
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
      const w = itemsMode
        ? Math.max(r.width, Math.min(320, vw - M * 2))
        : Math.max(r.width, Math.min(el?.offsetWidth ?? r.width, Math.min(480, vw - M * 2)));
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
  }, [menuOpen, itemsMode]);

  // 搜索框在打开后接管焦点（唯一 combobox 在输入框上；触发钮降为 button）。
  // 依赖 `open` 而非 `menuOpen`：关闭时 menuOpen 会在「离场动画」中间帧短暂变 false
  // 再变 true，若跟着 menuOpen 走会把焦点从触发钮抢回输入框（Esc 后焦点丢失）。
  //
  // **必须 preventScroll**：首帧弹层还没量到锚点（`box` 尚为 null，`position: fixed`
  // 无 top/left → 停在文档末尾），此时 focus 搜索框会让浏览器把文档滚到底；设置页
  // 的祖先滚动监听（契约 444）随即把刚打开的下拉关掉 —— 实测表现为「点开弹一下就
  // 收回」（Qoder 目录 27 个模型 > 搜索阈值时才出现）。焦点只负责键盘接管，不应
  // 触发任何滚动；弹层定位由上面的 layout effect 负责。
  useLayoutEffect(() => {
    if (!open || !searchMode) return;
    inputRef.current?.focus({ preventScroll: true });
  }, [open, searchMode]);

  // 键盘高亮项滚进可视区。**只滚滚动容器自身**（改 scrollTop），不用 scrollIntoView：
  // 后者会连带滚动页面/外层容器，而下面「外部滚动即关」的 window 捕获监听会立刻
  // 把刚打开的菜单关掉 —— 真实 Chromium 下表现为「点开即关」（jsdom 把
  // scrollIntoView 桩成 no-op，单测抓不到，2026-09-25 离屏探针实测）。
  useLayoutEffect(() => {
    if (!menuOpen) return;
    if (itemsMode) {
      const scroller = scrollRef.current;
      const item = scroller?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
      if (!scroller || !item) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      if (itemRect.top < scrollerRect.top) scroller.scrollTop -= scrollerRect.top - itemRect.top;
      else if (itemRect.bottom > scrollerRect.bottom) scroller.scrollTop += itemRect.bottom - scrollerRect.bottom;
      return;
    }
    const pop = popRef.current;
    const item = pop?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    if (!pop || !item) return;
    const popRect = pop.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.top < popRect.top) pop.scrollTop -= popRect.top - itemRect.top;
    else if (itemRect.bottom > popRect.bottom) pop.scrollTop += itemRect.bottom - popRect.bottom;
  }, [menuOpen, active, itemsMode]);

  // 设置页 / 弹窗容器滚动时浮层会与锚点脱节：仅触发钮祖先滚动才关。
  // 正文流式输出等无关容器滚动不得打断已打开的下拉。
  const closeMenu = useCallback((): void => setOpen(false), []);
  useDismissOnAncestorScroll(open, btnRef, popRef, closeMenu);
  // 下拉列表伸进右侧 dock 原生 WebContentsView 时自动隐藏网页，防止被原生层盖住。
  useAirspaceIntersection(popRef, menuOpen, 'popover', 'select');
  useActivePopoverRegistration(open && !leaving);
  const sidebarOverlay = useSidebarOverlay();
  useSidebarPeekLock(menuOpen && !!sidebarOverlay);
  const {
    inWindowScope,
    resolvedScope,
    effectivePriority,
    panelZ,
    backdropZIndex,
    pointerRule,
    portalTarget,
  } = useWindowPortalLayer({
    open: menuOpen,
    leaving,
    z: 'z-40',
    backdropZ: 'z-40',
    useShellDefaultZ: true,
  });
  useDialogFocusPortal(popRef, open && !leaving, portalTarget);

  const openMenu = useCallback((): void => {
    const at = listOptions.findIndex((o) => o.value === value && !o.disabled);
    setActive(at >= 0 ? at : (enabledIndexes[0] ?? 0));
    setQuery('');
    setOpen(true);
    // 程序化焦点不得触发滚动：设置页祖先滚动监听会把刚打开的下拉关掉。
    btnRef.current?.focus({ preventScroll: true });
  }, [listOptions, value, enabledIndexes]);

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
    btnRef.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>): void => {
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
        // 搜索框接管焦点时，关闭后必须把焦点还给触发钮（否则焦点落在 body，
        // 外层 useEscClose 的键盘语义与后续 Tab 序都会断）。
        if (searchMode) btnRef.current?.focus({ preventScroll: true });
        return;
      case 'Tab': {
        // 可搜索 Select 焦点位于 portal 内的搜索框：显式拦截默认 Tab 并按触发钮在对话框内的位置
        // 跳转到前后可聚焦控件，避免卸载/离场时 DialogFrame 误判末元素导致焦点逃出模态。
        const trigger = btnRef.current;
        if (searchMode && trigger) {
          const dialog = trigger.closest<HTMLElement>('[role="dialog"], [data-surface-role="dialog"]');
          if (dialog) {
            e.preventDefault();
            e.stopPropagation();
            const list = queryFocusableElements(dialog);
            const idx = list.indexOf(trigger);
            setOpen(false);
            if (e.shiftKey || idx < 0 || list.length === 0) {
              trigger.focus({ preventScroll: true });
            } else {
              const next = list[(idx + 1) % list.length]!;
              next.focus({ preventScroll: true });
            }
            return;
          }
          trigger.focus({ preventScroll: true });
        }
        setOpen(false);
        return;
      }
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
        // 搜索框里的空格是输入字符（模型名可含空格，如 `GLM 5.3`），不是提交。
        if (e.key === ' ' && searchMode) return;
        e.preventDefault();
        e.stopPropagation();
        const picked = listOptions[active];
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
        {...(searchMode
          ? {
              role: 'button' as const,
              'aria-haspopup': 'listbox' as const,
              'aria-expanded': open,
            }
          : {
              role: 'combobox' as const,
              'aria-haspopup': 'listbox' as const,
              'aria-expanded': open,
              'aria-controls': open ? listId : undefined,
              'aria-activedescendant': open ? activeDescendant : undefined,
            })}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          if (open) setOpen(false);
          else openMenu();
        }}
        onKeyDown={onKeyDown}
        className={`group/sel flex items-center gap-1 ${alignRight ? 'justify-end text-right' : 'text-left'} ${className}`}
      >
        {triggerContent !== undefined ? (
          itemsMode ? (
            <Tip content={triggerText} onlyOverflow>
              <span className={`min-w-0 ${alignRight ? '' : 'flex-1'} truncate`}>{triggerContent}</span>
            </Tip>
          ) : (
            <span className={`min-w-0 ${alignRight ? '' : 'flex-1'} truncate`}>{triggerContent}</span>
          )
        ) : itemsMode ? (
          <Tip content={triggerText} onlyOverflow>
            <span className={`min-w-0 ${alignRight ? '' : 'flex-1'} truncate`}>{triggerText}</span>
          </Tip>
        ) : (
          <span className={`min-w-0 ${alignRight ? '' : 'flex-1'} truncate`}>{triggerText}</span>
        )}
        <ChevronDown
          size={11}
          className={`shrink-0 self-center text-ink-faint transition-opacity ${
            quiet
              ? open
                ? 'opacity-80'
                : 'opacity-0 group-hover/sel:opacity-75 group-hover/row:opacity-45 group-focus-visible/sel:opacity-80'
              : ''
          }`}
        />
      </button>
      {menuOpen && portalTarget &&
        createPortal(
          <ConversationSurfaceReset>
            {(() => {
              const backdropStyle: CSSProperties | undefined =
                backdropZIndex !== undefined || pointerRule
                  ? { ...(backdropZIndex !== undefined ? { zIndex: backdropZIndex } : {}), ...pointerRule }
                  : undefined;
              const panelStyle: CSSProperties = {
                ...(box ?? {}),
                ...(panelZ !== undefined ? { zIndex: panelZ } : {}),
                ...pointerRule,
              };
              const dismissFromBackdrop = (e: React.MouseEvent<HTMLDivElement>): void => {
                if (inWindowScope) e.stopPropagation();
                setOpen(false);
                if (searchMode && popRef.current?.contains(document.activeElement)) {
                  btnRef.current?.focus({ preventScroll: true });
                }
              };
              const popupNodes = (
                <>
                  <div
                    data-layer-popover=""
                    data-airspace-safe="select-popup"
                    style={backdropStyle}
                    className={`fixed inset-0 ${leaving ? 'overlay-out' : 'overlay-in'}`}
                    onClick={dismissFromBackdrop}
                  />
                  <div
                    ref={popRef}
                    id={listId}
                    role="listbox"
                    data-layer-popover=""
                    data-airspace-safe="select-popup"
                    style={panelStyle}
                    onClick={inWindowScope ? (e) => e.stopPropagation() : undefined}
                    className={
                      items
                        ? `fixed flex w-max max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl ${
                            leaving ? 'pop-out pointer-events-none' : 'pop-in'
                          }`
                        : `fixed w-max max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain scroll-quiet rounded-xl border border-line/70 bg-bg-input py-1 shadow-xl ${
                            leaving ? 'pop-out pointer-events-none' : 'pop-in'
                          }`
                    }
                  >
                {items ? (
                  <>
                    {/* 搜索行在滚动容器之外（吸顶）：列表滚到任何位置它都留在视口内。 */}
                    {searchMode ? (
                      <div className="flex shrink-0 items-center gap-2 border-b border-line/60 px-1 pb-1.5 pt-0.5">
                        <Search size={12} className="shrink-0 text-ink-faint" />
                        <input
                          ref={inputRef}
                          type="text"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                          placeholder={searchPlaceholder}
                          role="combobox"
                          aria-expanded={open}
                          aria-controls={listId}
                          aria-activedescendant={activeItem ? `${listId}-${active}` : undefined}
                          onKeyDown={onKeyDown}
                          className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint"
                        />
                      </div>
                    ) : null}
                    <div
                      ref={scrollRef}
                      className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-quiet"
                    >
                      <ModelList
                        items={filtered}
                        showGroups={itemsMultiProvider}
                        showGroupCounts={showGroupCounts}
                        current={value}
                        onPick={commit}
                        emptyText={emptyText}
                        keyboard={{ activeValue: activeItem?.value, rowIdPrefix: listId }}
                        renderLeading={optionIcon ? (item) => optionIcon(item.value) : undefined}
                      />
                    </div>
                  </>
                ) : (
                  options.map((o, i) => (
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
                      {optionIcon && (
                        <span
                          data-select-option-icon=""
                          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center self-center text-ink-faint ${
                            o.disabled ? 'opacity-45' : ''
                          }`}
                        >
                          {optionIcon(o.value)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate">{o.label}</span>
                      {o.value === value && <Check size={13} className="shrink-0 self-center text-accent" />}
                    </div>
                  ))
                )}
              </div>
            </>
              );
              return resolvedScope ? (
                <LayerScopeProvider scope={resolvedScope} priority={effectivePriority}>
                  {popupNodes}
                </LayerScopeProvider>
              ) : (
                popupNodes
              );
            })()}
          </ConversationSurfaceReset>,
          portalTarget,
        )}
    </>
  );
}
