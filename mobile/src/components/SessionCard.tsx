import type { SessionSummary } from '../rpc/protocol';
import { StatusBadge } from './StatusBadge';

export function SessionCard({ session, onOpen }: { session: SessionSummary; onOpen: () => void }): JSX.Element {
  return (
    <button
      onClick={onOpen}
      className="w-full rounded-xl border p-3 text-left transition active:opacity-70"
      style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
    >
      <div className="flex items-baseline gap-2">
        <StatusBadge status={session.status} interrupted={!!session.interrupted} />
        <span className="min-w-0 flex-1 truncate text-[14px] font-medium" style={{ color: 'var(--ink)' }}>
          {session.title}
        </span>
        {session.unread && <span className="h-1.5 w-1.5 shrink-0 self-center rounded-full" style={{ background: 'var(--accent)' }} />}
      </div>
      <div className="mt-1 flex items-baseline gap-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
        <span>{session.engine}</span>
        <span>·</span>
        <span>{relative(session.updatedAt)}</span>
      </div>
    </button>
  );
}

export function relative(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}
