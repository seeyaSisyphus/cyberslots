/**
 * DotMenu — ⋯ 触发的小型下拉菜单（Sidebar 会话行 / ChatView 标题共用）。
 * 支持危险项二次确认：首次点击变确认态（图标换勾 + 换文案），再点才执行。
 * 可选 footer 分区：常规项之下加分隔线渲染自定义内容（如「用外部
 * 程序打开」的 OpenInList），回调收到 close 供选中后收起菜单。
 */
import { Tip } from './Tip';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  // 触发按钮 ref：菜单 fixed 定位取按钮视口坐标。菜单本体 portal 到 body
  // （见下方 createPortal）——侧栏滚动容器带 mask-image 边缘渐隐，fixed 后代
  // 虽以视口为包含块，绘制与命中仍被祖先 mask 裁剪（实测：背景层在 nav 盒外
  // 不接收点击 → 点中间区不收菜单；底部菜单被渐隐切掉尾部项）。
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
  // 下拉锚点:菜单 fixed 定位 portal 到 body(下方 createPortal),绕过侧栏滚动
  // 容器 mask-image 裁剪。高度上限 = min(70vh, 视口减上下边距);方向选能完整放
  // 下 capH 的一侧(侧栏工作区 footer 的 OpenInList 折 N 工具×N 文件夹可达 500+
  // px,旧 160 阈值远不够);都放不下取空间更大的一侧,maxHeight 夹到该侧可用空
  // 间,超出部分走 overflow-y-auto 内部滚动。水平方向同样夹紧到视口内,避免
  // 长菜单越过左缘。
  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const margin = 8;
    const gap = 4;
    const capH = Math.min(vh * 0.7, vh - margin * 2);
    const below = vh - r.bottom - margin;
    const above = r.top - margin;
    let up: boolean;
    if (below >= capH) up = false;
    else if (above >= capH) up = true;
    else up = above > below;
    // 水平:取按钮对应边,再夹到视口内(留 margin,左对齐时菜单向右长 max-w-64
    const MENU_MAX_W = footer ? 288 : 256; // 包含外部工具 footer 时适度放宽宽度
    const horiz = align === 'left'
      ? { left: Math.max(margin, Math.min(r.left, vw - margin - MENU_MAX_W)) }
      : { right: Math.max(margin, Math.min(vw - r.right, vw - margin - MENU_MAX_W)) };
    if (up) {
      return {
        position: 'fixed',
        bottom: vh - r.top + gap,
        maxHeight: Math.min(capH, above),
        ...horiz,
      };
    }
    return {
      position: 'fixed',
      top: r.bottom + gap,
      maxHeight: Math.min(capH, below),
      ...horiz,
    };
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
      {menuOpen &&
        createPortal(
          <>
            <div className={`fixed inset-0 z-10 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={close} />
            {/* 宽度自适应最长项（min-w 保 44 下限，max-w 兜底防超长项）：
                项文字 nowrap，避免「添加文件夹转为工作区…」这类长项换行。 */}
            <div style={dropStyle()} className={`z-20 max-h-[70vh] w-max min-w-44 ${
              footer ? 'max-w-72' : 'max-w-64'
            } overflow-y-auto rounded-[18px] border border-line/70 bg-bg-input p-1.5 shadow-xl ${
              leaving ? 'pop-out pointer-events-none' : 'pop-in'
            }`}>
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
                        {inConfirm ? <Check size={13} /> : item.icon} {inConfirm ? item.confirmLabel : item.label}
                      </button>
                    </Tip>
                  </div>
                );
              })}
              {footer && <div className="mx-0.5 mt-1 border-t border-line/50 pt-1">{footer(close)}</div>}
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
