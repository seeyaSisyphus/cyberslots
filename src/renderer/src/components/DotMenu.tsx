/**
 * DotMenu — ⋯ 触发的小型下拉菜单（Sidebar 会话行 / ChatView 标题共用）。
 * 支持危险项二次确认：首次点击变确认态（图标换勾 + 换文案），再点才执行。
 * 可选 footer 分区：常规项之下加分隔线渲染自定义内容（如「用外部
 * 程序打开」的 OpenInList），回调收到 close 供选中后收起菜单。
 */
import { Tip } from './Tip';
import PopoverSurface from './PopoverSurface';

import { useEffect, useRef, useState } from 'react';
import { Check, MoreHorizontal } from 'lucide-react';

import { useMenuAnimation } from '../hooks/useMenuAnimation';

export interface DotMenuItem {
  icon: React.ReactNode;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  /** 在此项上方显示一条淡淡的分隔线（用于对菜单项进行逻辑分组）。 */
  divider?: boolean;
  /** 需二次确认：首次点击变确认态（图标换勾 + 换文案），再点才执行。 */
  confirmLabel?: string;
  onClick: () => void;
}
export default function DotMenu({
  items,
  hoverReveal = true,
  footer,
  align = 'right',
  onOpenChange,
}: {
  items: DotMenuItem[];
  /** true = 平时隐藏、父级 .group hover 才显（侧栏行内用）；false = 常驻可见（标题栏用）。 */
  hoverReveal?: boolean;
  /** 菜单底部附加分区（分隔线之下）；参数为关闭菜单的回调。 */
  footer?: (close: () => void) => React.ReactNode;
  /** 水平对齐：right=菜单右缘对齐按钮（默认，行尾按钮用）；left=菜单左缘对齐按钮——
      按钮靠近主区左缘时用，否则菜单向左越出 <main> 被其 overflow-clip 裁掉。 */
  align?: 'left' | 'right';
  /** 菜单开合状态通知父级（如行高亮）。 */
  onOpenChange?: (open: boolean) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  // 记录当前处于确认态的项（按 label 区分）；关菜单即重置。
  const [confirming, setConfirming] = useState<string | null>(null);
  // 触发按钮 ref：传给 PopoverSurface 统一按视口定位与登记 airspace（契约 445）。
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const close = (): void => {
    setOpen(false);
    setConfirming(null);
    onOpenChange?.(false);
  };
  return (
    <div className="relative shrink-0">
      <button
        ref={btnRef}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else {
            setOpen(true);
            onOpenChange?.(true);
          }
        }}
        className={`rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink ${
          hoverReveal ? (open ? 'opacity-100' : 'opacity-0 group-hover:opacity-100') : ''
        }`}
      >
        <MoreHorizontal size={14} />
      </button>
      {/* 宽度自适应最长项（min-w 保 44 下限，max-w 放宽至 72 避免长英文项挤压图标）：
          图标外包 shrink-0 防被 flex 压扁成小点，文案以 min-w-0 flex-1 truncate 兜底。 */}
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={btnRef}
        align={align === 'left' ? 'bottom-start' : 'bottom-end'}
        gap={4}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="dotMenu"
        className="max-h-[min(70vh,var(--popover-avail-h,70vh))] w-max min-w-44 max-w-[min(18rem,calc(100vw-16px))] overflow-y-auto overscroll-contain scroll-quiet rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        {items.map((item, idx) => {
          const inConfirm = item.confirmLabel != null && confirming === item.label;
          return (
            <div key={item.label}>
              {item.divider && idx > 0 && <div className="mx-1 my-1 border-t border-line/50" />}
              <Tip content={item.title} side="left">
                <button
                  disabled={item.disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (item.confirmLabel && !inConfirm) {
                      setConfirming(item.label);
                      return;
                    }
                    if (inConfirm) {
                      // 确认态再点执行：不关菜单，仅复位确认态 —— 用户可能
                      // 还要点菜单的其他项（如归档后再用「用外部程序打开」）。
                      setConfirming(null);
                    } else {
                      close();
                    }
                    item.onClick();
                  }}
                  onMouseLeave={() => {
                    if (inConfirm) setConfirming(null);
                  }}
                  className={`flex w-full items-center gap-2 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-left text-ui transition ${item.disabled
                    ? 'cursor-not-allowed text-ink-faint/50'
                    : inConfirm
                      ? 'bg-warn/15 text-warn'
                      : `hover:bg-bg-hover ${item.danger ? 'text-err' : 'text-ink'}`
                    }`}
                >
                  <span className="flex shrink-0 items-center justify-center">
                    {inConfirm ? <Check size={13} /> : item.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {inConfirm ? item.confirmLabel : item.label}
                  </span>
                </button>
              </Tip>
            </div>
          );
        })}
        {footer && <div className="mx-0.5 mt-1 border-t border-line/50 pt-1">{footer(close)}</div>}
      </PopoverSurface>
    </div>
  );
}
