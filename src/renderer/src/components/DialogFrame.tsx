/**
 * DialogFrame — 模态弹窗统一契约（MusePi DialogFrame 语义）。
 *
 * 契约：
 * 1. 常挂载 + `open` 驱动：关闭时保留 DOM 播放 modal-scale-out /
 *    overlay-fade-out 离场动画，动画结束才卸载，不会硬切。
 * 2. 键盘所有权：Escape 走全局 layer Esc 栈（window bubble，单 dispatcher），
 *    只有栈顶弹窗响应；打开时焦点移入对话框，关闭时归还到打开前的元素；
 *    Tab 在对话框内循环；提供 onEnter 时，非输入区/非按钮焦点下
 *    Enter 触发确认（按钮本身仍走原生 click）。
 * 3. 编辑类弹窗不传 closeOnBackdrop（项目规则：有输入内容的弹窗禁止
 *    click-outside 关闭）；纯确认框按需显式打开。
 *
 * 渲染经 OverlaySurface：ChatView 内为 column，App 根/ScheduledView 内为 window；
 * 自动避让 dock 的 WebContentsView airspace。
 */

import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { MOTION_MODAL } from '../lib/motionTokens';
import { useLayerTransition } from '../layers/useLayerTransition';
import OverlaySurface from './OverlaySurface';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { useLayerParentScope } from '../layers/LayerScope';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 会话列「内容型」弹窗统一宽度（契约 289）。
 *
 * 会话列正文排版宽度是 `ChatView` 的 `max-w-3xl`（768px，含 `px-6` 后正文 720px）。
 * 会话内局部弹窗采用零蒙层纯透明遮罩，弹窗若窄于正文列，底层正文会从左右两侧漏出、
 * 干扰弹窗内阅读。故承载 Markdown / 代码 / 文件清单 / 多行表单等内容型弹窗一律
 * 固定 780px（比 768px 多 6px 安全边），仅「一两句短确认」类微弹窗可保持紧凑宽度。
 * 窄窗口下用 `max-w-full` 收敛到会话列宽，不溢出。
 */
export const COLUMN_DIALOG_WIDTH = 'w-[780px] max-w-full';

function isEditableTarget(el: EventTarget | null): boolean {
  return (
    el instanceof HTMLElement &&
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
  );
}

export default function DialogFrame({
  open,
  onClose,
  z = 'z-40',
  className = '',
  backdropClassName = 'modal-backdrop',
  closeOnBackdrop = false,
  source = 'dialog.frame',
  onEnter,
  ariaLabel,
  ariaLabelledBy,
  children,
}: {
  open: boolean;
  onClose: () => void;
  z?: string;
  className?: string;
  backdropClassName?: string;
  /** 点击遮罩关闭。编辑/输入类弹窗保持 false（项目红线）。 */
  closeOnBackdrop?: boolean;
  source?: string;
  onEnter?: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  children: ReactNode;
}): JSX.Element | null {
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  const parentScope = useLayerParentScope();
  // 没有父层（App 根：GlobalSearch/Trust/Worktree 等）走 window，避免被 C root
  // 压住、也避免 Ctrl+F 生成一个不可见搜索框；ChatView 内仍是 column。
  const mode = parentScope === 'column' ? 'column' : 'window';
  const columnMode = mode === 'column';
  const dialogRef = useRef<HTMLDivElement>(null);
  // 离场期间宿主被摘除的处理（2026-09-25 实测定位，ColumnOverlay portal 重挂）：
  // 浮层挂在会话列宿主里（absolute），导航切视图（新建会话/切会话）会让 ChatView
  // 卸载 → 宿主置 null。若此刻改挂 fixed 全屏，React 会销毁重建整棵子树，离场动画
  // 从 0% 重播 —— 观感正是「刚关掉的搜索框自己又弹出来」。宿主是「本次弹窗存活
  // 期间才消失的」就直接不渲染，让它随原视图一起消失；弹窗本就开在无宿主场景
  // （总控台/看板）时行为不变，仍正常播离场动画。
  const host = useOverlayHostStore((s) => s.el);
  // hostSeenRef 只描述「本次开启周期」：开启瞬间重新起算，之后宿主出现（会话页懒挂载）
  // 即记录。刻意不在关闭后重置 —— 离场那一帧正是靠它区分「宿主被摘除」与「本就无宿主」。
  const hostSeenRef = useRef(false);
  const openRef = useRef(open);
  useEffect(() => {
    if (!columnMode) {
      hostSeenRef.current = false;
      openRef.current = open;
      return;
    }
    if (open && !openRef.current) hostSeenRef.current = !!host;
    else if (open && host) hostSeenRef.current = true;
    openRef.current = open;
  }, [open, host, columnMode]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onEnterRef = useRef(onEnter);
  onEnterRef.current = onEnter;

  // 焦点所有权：打开时把焦点移入对话框，卸载/关闭时归还给打开前的元素。
  //
  // 归还前必须确认目标仍在文档里（2026-09-25 排查）：导航类关闭（Ctrl+N 新建会话、
  // 命中搜索结果切会话）会在同一提交里把打开弹窗时的那个元素整棵子树卸掉 —— 对已
  // 脱离文档的元素 focus() 是静默 no-op，焦点会掉到 body，键盘用户失去落点。
  // 注意：若归还目标本身是「开关本弹窗」的按钮（如侧栏 SESSIONS 行的搜索按钮），
  // 归还后按 Enter/Space 会重新打开弹窗 —— 那是该按钮的正当语义（键盘用户需要
  // 它），刻意不在此处 blur。
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    const activeEl = document.activeElement;
    // 子组件（如 Quick Zoom 内接续聚焦的 Composer）若已在挂载期把焦点与光标落入弹窗内，
    // 父级 DialogFrame 不得再抢走焦点覆盖原光标落点。
    const alreadyFocusedInside =
      !!dialog && activeEl instanceof HTMLElement && dialog.contains(activeEl);
    const previous =
      !alreadyFocusedInside && activeEl instanceof HTMLElement ? activeEl : null;
    if (!alreadyFocusedInside) {
      const target = dialog?.querySelector<HTMLElement>(
        '[data-autofocus], [autofocus], button, input, select, textarea',
      );
      (target ?? dialog)?.focus({ preventScroll: true });
    }
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  if (!mounted) return null;
  const leaving = stage === 'leaving';
  // 宿主在本次开启周期内存在过、却在离场期间被摘除：不再重挂到 fixed（会重播动画），直接收摊。
  // 只有 column 模式依赖会话列宿主；window 模式由持久 root 承载，不受 ChatView 卸载影响。
  // 本次开启周期内宿主存在过、现在没了：直接收摊，绝不在 open 期 teleport 成 inline fixed。
  if (columnMode && hostSeenRef.current && !host) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Tab') {
      const dialog = dialogRef.current;
      if (!dialog) return;
      // 不按 offsetParent 过滤可见性：弹窗挂在 fixed/portal 容器里时
      // offsetParent 恒为 null，会把所有可聚焦元素误滤掉。
      const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key === 'Enter' && onEnterRef.current) {
      const target = e.target;
      if (!isEditableTarget(target) && !(target instanceof HTMLButtonElement)) {
        e.preventDefault();
        onEnterRef.current();
      }
    }
  };

  return (
    <OverlaySurface
      mode={mode}
      z={z}
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      source={source}
      onEscape={() => onCloseRef.current()}
      className={`flex items-center justify-center ${columnMode && backdropClassName === 'modal-backdrop' ? 'bg-transparent' : backdropClassName} ${
        leaving ? 'overlay-fade-out' : 'overlay-fade-in'
      }`}
      onClick={closeOnBackdrop ? onCloseRef.current : undefined}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
        className={`max-w-full ${leaving ? 'modal-scale-out' : 'modal-scale-in'} ${className}`}
      >
        {children}
      </div>
    </OverlaySurface>
  );
}
