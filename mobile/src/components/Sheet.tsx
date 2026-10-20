/**
 * Sheet — 底部弹层共享壳（进/离场动画统一出口）。
 *
 * - float（默认）：悬浮卡片式（px-6 pb-10 留边、rounded-2xl）——会话选项/操作菜单等小弹层；
 * - dock：贴底抽屉式（通栏、rounded-t-2xl、max-h-[82vh]）——新建对话/目录浏览等大弹层。
 *
 * 进场：遮罩淡入 + 卡片上浮（dock 为整程滑入，house 曲线）；离场反向播放完后才卸载
 * （useEnterLeave，useLayoutEffect 防硬切闪帧）。离场期遮罩 pointer-events-none。
 * 键盘避让：卡片按 useKeyboardInset 抬 marginBottom——Android resizes-content 下 inset 恒 0
 * 零补偿；iOS 等无该声明的内核由 visualViewport 兜底，输入框与按钮完整落在键盘上方。
 */
import { useRef, useState, type ReactNode, type TouchEvent } from 'react';
import { createPortal } from 'react-dom';

import { useEnterLeave } from '../hooks/useEnterLeave';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { haptics } from '../services/haptics';
interface SheetProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  /** 点击遮罩关闭；编辑类（含输入框）传 false。 */
  dismissable?: boolean;
  /** 是否允许下拉手势拖拽关闭；移动端默认一律禁用（false），防止列表滚动/滑块拖动误关闭。统一靠遮罩点击、关闭按钮或系统返回关闭。 */
  dragToDismiss?: boolean;
  /** 贴底通栏抽屉（新建对话/目录浏览）；默认悬浮卡片。 */
  dock?: boolean;
  /** 追加到卡片根元素的类（dock 变体传内部布局类）。 */
  cardClassName?: string;
  /** 顶格通栏抽屉（高度占满视口、吸顶 Header、顶沿与状态栏无缝对接）；默认 false（82vh 贴底抽屉）。 */
  fullHeight?: boolean;
  /** 二级高抽屉（在已有抽屉之上弹出，契约 91 规范：h-[88vh] max-h-[88vh]，z-50 顶层遮罩 bg-black/50 backdrop-blur-sm，物理压制并彻底遮蔽一级抽屉 Header）；默认 false。 */
  high?: boolean;
  /** 是否挂载到 document.body（防父级 transform/overflow 裁剪）；默认 false。 */
  portal?: boolean;
}
export function Sheet({
  open,
  onClose,
  children,
  dismissable = true,
  dragToDismiss = false,
  dock = false,
  cardClassName = '',
  fullHeight = false,
  high = false,
  portal = false,
}: SheetProps): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(open, 240);
  const kbInset = useKeyboardInset();
  const [dragY, setDragY] = useState(0);
  const startYRef = useRef(0);
  const currentYRef = useRef(0);
  const draggingRef = useRef(false);
  const armedRef = useRef(false);

  if (!mounted) return null;

  const isDock = dock || high || fullHeight;

  const onTouchStart = (e: TouchEvent<HTMLDivElement>): void => {
    if (!isDock || !dismissable || !dragToDismiss || fullHeight) return;
    const t = e.touches[0];
    if (!t) return;
    startYRef.current = t.clientY;
    currentYRef.current = t.clientY;
    draggingRef.current = true;
    armedRef.current = false;
  };

  const onTouchMove = (e: TouchEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    const t = e.touches[0];
    if (!t) return;
    currentYRef.current = t.clientY;
    const dy = Math.max(0, currentYRef.current - startYRef.current);
    // 橡皮筋阻尼
    const dampened = dy > 0 ? Math.min(dy * 0.7, 240) : 0;
    setDragY(dampened);

    if (dampened > 75 && !armedRef.current) {
      armedRef.current = true;
      haptics.impact('light');
    } else if (dampened <= 75 && armedRef.current) {
      armedRef.current = false;
    }
  };

  const onTouchEnd = (): void => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const dy = currentYRef.current - startYRef.current;
    if (dy > 80 && dismissable) {
      haptics.impact('medium');
      onClose();
    }
    setDragY(0);
    armedRef.current = false;
  };

  const overlayCls = high
    ? 'fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-sm'
    : isDock
      ? 'fixed inset-0 z-40 flex items-end justify-center bg-black/45 backdrop-blur-sm'
      : 'fixed inset-0 z-40 flex items-end justify-center bg-black/45 backdrop-blur-sm px-6 pb-10';
  const hasCustomRounded = cardClassName.includes('rounded-');
  const roundedCls = hasCustomRounded ? '' : 'rounded-t-sheet';
  // edge-to-edge（Android 15+ / iOS 刘海）：贴底抽屉给手势条留高、顶格通栏抽屉给状态栏留高
  const cardCls = isDock
    ? fullHeight
      ? `flex h-[100dvh] max-h-[100dvh] w-full max-w-md flex-col shadow-2xl safe-top-inset safe-bottom-spacer ${cardClassName}`
      : high
        ? `flex h-[88vh] max-h-[88vh] w-full max-w-md flex-col overflow-hidden ${roundedCls} shadow-2xl border-t border-white/10 safe-bottom-spacer ${cardClassName}`
        : `flex max-h-[82vh] w-full max-w-md flex-col overflow-hidden ${roundedCls} shadow-2xl border-t border-white/10 safe-bottom-spacer ${cardClassName}`
    : `w-full max-w-md ${hasCustomRounded ? '' : 'rounded-sheet'} p-4 shadow-2xl border border-white/10 ${cardClassName}`;
  const content = (
    <div
      className={`${overlayCls} ${leaving ? 'sheet-overlay-out' : 'sheet-overlay-in'}`}
      style={
        leaving
          ? { pointerEvents: 'none', paddingBottom: isDock ? undefined : 'calc(40px + env(safe-area-inset-bottom, 0px))' }
          : { paddingBottom: isDock ? undefined : 'calc(40px + env(safe-area-inset-bottom, 0px))' }
      }
      onClick={dismissable ? onClose : undefined}
    >
      <div
        className={`${cardCls} ${leaving ? (isDock ? 'sheet-dock-out' : 'sheet-card-out') : isDock ? 'sheet-dock-in' : 'sheet-card-in'}`}
        style={{
          background: 'var(--bg)',
          // 键盘避让：贴底抽屉整体抬到键盘上方（resizes-visual / meta 未生效的内核）。
          // fullHeight 通栏抽屉（放大输入框等，100dvh）不能只加 marginBottom —— 那会把卡片顶到
          // 屏幕外；必须同时用 maxHeight 扣掉键盘高度，两者配合后卡片恰好铺满可视区。
          // meta interactive-widget=resizes-content 生效时 kbInset 恒 0，此处完全不介入。
          marginBottom: kbInset || undefined,
          height: high ? (kbInset ? `calc(88vh - ${kbInset}px)` : '88vh') : undefined,
          maxHeight: kbInset
            ? fullHeight
              ? `calc(100dvh - ${kbInset}px)`
              : high
                ? `calc(88vh - ${kbInset}px)`
                : isDock
                  ? `calc(82vh - ${kbInset}px)`
                  : undefined
            : high
              ? '88vh'
              : undefined,
          transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
          transition: draggingRef.current ? 'none' : 'transform 260ms cubic-bezier(0.32, 0.72, 0, 1)',
          pointerEvents: 'auto',
        }}
        onClick={(e) => e.stopPropagation()}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        {children}
      </div>
    </div>
  );

  return portal ? createPortal(content, document.body) : content;
}
