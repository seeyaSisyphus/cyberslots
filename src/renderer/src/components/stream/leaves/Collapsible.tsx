/**
 * Collapsible — 桌面唯一折叠动画容器（自 `MessageItem.tsx` 逐字搬出）。
 *
 * 高度用 grid-rows 0fr↔1fr 过渡（无需测量内容高度），避免完成态自动收起时整块内容
 * 一帧内消失导致页面跳变；配合滚动区的 ResizeObserver 贴底，收起表现为平滑合拢。
 * 时长读 --motion-pane，动效包换肤时 CSS 与 JS 卸载计时器同拍。
 *
 * 归属 `stream/leaves`（设计 R15）：主对话、子代理转录内核、长正文折叠共用同一实现。
 * 叶子允许依赖端内宿主件（store / hooks / 组件），但**不得** import `MessageItem` /
 * `SubagentTranscript` 等壳 —— 这正是本次抽出的目的（破 ESM 环）。
 */
import { useEffect, useState, type ReactNode } from 'react';

import { MOTION_PANE, resolveMotionMs } from '../../../lib/motionTokens';

export function Collapsible({ open, children }: { open: boolean; children: ReactNode }): JSX.Element | null {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const ms = resolveMotionMs(MOTION_PANE, 200);
    const id = setTimeout(() => {
      // 环境已拆除（vitest 每个测试文件的 jsdom window 会先于进程消失）时不再 setState：
      // React 的 dispatchSetState → getCurrentEventPriority 会读 `window` 抛
      // ReferenceError，被 vitest 记成 unhandled error —— 用例全绿、退出码却是 1，
      // 会让覆盖率 lane / pack:dir 的测试基建自检整条红（2026-11-11 实测）。
      // 生产环境 window 恒在，此判据是 no-op。
      if (typeof window === 'undefined') return;
      setMounted(false);
    }, ms + 40);
    return () => clearTimeout(id);
  }, [open]);
  if (!open && !mounted) return null;
  return (
    <div
      className="grid transition-[grid-template-rows] ease-out"
      style={{ gridTemplateRows: open && mounted ? '1fr' : '0fr', transitionDuration: 'var(--motion-pane)' }}
    >
      <div className="min-h-0 overflow-hidden">{mounted ? children : null}</div>
    </div>
  );
}
