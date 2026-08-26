/**
 * Sheet — 底部弹层共享壳（进/离场动画统一出口）。
 *
 * - float（默认）：悬浮卡片式（px-6 pb-10 留边、rounded-2xl）——会话选项/操作菜单等小弹层；
 * - dock：贴底抽屉式（通栏、rounded-t-2xl、max-h-[82vh]）——新建对话/目录浏览器等大弹层。
 *
 * 进场：遮罩淡入 + 卡片上浮（dock 为整程滑入，house 曲线）；离场反向播放完后才卸载
 * （useEnterLeave，useLayoutEffect 防硬切闪帧）。离场期遮罩 pointer-events-none。
 * 键盘避让：卡片按 useKeyboardInset 抬 marginBottom——Android resizes-content 下 inset 恒 0
 * 零补偿；iOS 等无该声明的内核由 visualViewport 兜底，输入框与按钮完整落在键盘上方。
 */
import type { ReactNode } from 'react';

import { useEnterLeave } from '../hooks/useEnterLeave';
import { useKeyboardInset } from '../hooks/useKeyboardInset';

interface SheetProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  /** 点击遮罩关闭；编辑类（含输入框）传 false。 */
  dismissable?: boolean;
  /** 贴底通栏抽屉（新建对话/目录浏览）；默认悬浮卡片。 */
  dock?: boolean;
  /** 追加到卡片根元素的类（dock 变体传内部布局类）。 */
  cardClassName?: string;
}

export function Sheet({ open, onClose, children, dismissable = true, dock = false, cardClassName = '' }: SheetProps): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(open, 240);
  const kbInset = useKeyboardInset();
  if (!mounted) return null;
  const overlayCls = dock
    ? 'fixed inset-0 z-40 flex items-end justify-center bg-black/40'
    : 'fixed inset-0 z-40 flex items-end justify-center bg-black/40 px-6 pb-10';
  const cardCls = dock
    ? `flex max-h-[82vh] w-full max-w-md flex-col rounded-t-2xl ${cardClassName}`
    : `w-full max-w-md rounded-2xl p-4 ${cardClassName}`;
  return (
    <div
      className={`${overlayCls} ${leaving ? 'sheet-overlay-out' : 'sheet-overlay-in'}`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      onClick={dismissable ? onClose : undefined}
    >
      <div
        className={`${cardCls} ${leaving ? (dock ? 'sheet-dock-out' : 'sheet-card-out') : dock ? 'sheet-dock-in' : 'sheet-card-in'}`}
        style={{
          background: 'var(--bg)',
          marginBottom: kbInset || undefined,
          maxHeight: dock && kbInset ? `calc(82vh - ${kbInset}px)` : undefined,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
