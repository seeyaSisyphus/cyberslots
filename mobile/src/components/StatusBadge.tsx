import type { SessionStatus } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';

/** StatusBadge — 异常状态指示徽章（SSOT 映射同桌面规格 §5.4）：
 *  awaiting = 黄问号呼吸；interrupted = 琥珀点；error = 红点；
 *  running/starting = 由左侧引擎图标外圈星芒公转轨道表达，标题行不放冗余 spinner；
 *  idle/closed = 不显示（仅异常态占视觉位）。 */
export function StatusBadge({ status, interrupted }: { status: SessionStatus; interrupted?: boolean }): JSX.Element | null {
  if (status === 'awaiting')
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" className="breathe shrink-0 self-center" fill="none" stroke="var(--warn)" strokeWidth="2.4" strokeLinecap="round">
        <circle cx="12" cy="12" r="9" />
        <path d="M9.6 9a2.5 2.5 0 0 1 4.9.8c0 1.7-2.5 2.2-2.5 3.4" />
        <circle cx="12" cy="17" r="0.4" fill="var(--warn)" />
      </svg>
    );
  if (status === 'error') return <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-[var(--err)]" />;
  if (interrupted) return <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-[var(--warn)]" />;
  return null;
}
