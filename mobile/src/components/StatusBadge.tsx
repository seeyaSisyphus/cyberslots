import type { SessionStatus } from '../rpc/protocol';
import { BrandSpinner } from './BrandSpinner';

/** StatusBadge — SSOT 映射同桌面（规格 §5.4）：
 *  running/starting = BrandSpinner；awaiting = 黄问号呼吸；interrupted = 琥珀点；
 *  error = 红点；idle/closed = 绿点（closed 在桌面语义里是懒挂起标记，非终态，
 *  首次发送自动复活 —— 与桌面一致按普通空闲态展示）。 */
export function StatusBadge({ status, interrupted }: { status: SessionStatus; interrupted?: boolean }): JSX.Element {
  if (status === 'running' || status === 'starting') return <BrandSpinner size={12} />;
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
  return <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full bg-[var(--ok)]" />;
}
