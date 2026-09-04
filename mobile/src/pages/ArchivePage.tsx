/** ArchivePage — 手机端已归档会话列表与管理。
 *  - 列表数据来自 session.listArchived（桌面只投影已归档普通会话）；
 *  - 点卡片进入归档只读查看（#session/:id?archive=1）；
 *  - 卡片上可直接「还原」回会话列表或「删除」彻底清除（二次确认）。 */

import { useEffect, useState } from 'react';
import { Archive, ArchiveRestore, RefreshCw, Trash2 } from 'lucide-react';

import type { SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { StatusBadge } from '../components/StatusBadge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Ic } from '../components/TurnParts';
import { haptics } from '../services/haptics';
import { useI18nStore, useT } from '../i18n';

function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

function timeAgo(ts: number, zh: boolean): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return zh ? '刚刚' : 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

function ArchivedCard({
  session,
  busy,
  onOpen,
  onRestore,
  onDelete,
}: {
  session: SessionSummary;
  busy: boolean;
  onOpen: () => void;
  onRestore: () => void;
  onDelete: () => void;
}): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const zh = locale === 'zh';
  return (
    <div className="rounded-[20px] p-3" style={{ background: 'var(--bg-panel)', border: '1px solid var(--line)' }}>
      <button type="button" onClick={onOpen} className="flex w-full items-center gap-2.5 text-left active:opacity-70">
        <EngineIcon engine={session.engine} size={16} className="shrink-0 self-center text-ink-faint" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium" style={{ color: 'var(--ink)' }}>
            {session.title}
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            {session.chatMode === 'work' && session.cwd ? <span className="min-w-0 truncate">{baseName(session.cwd)}</span> : <span>{t('tabSessions')}</span>}
            <span>·</span>
            <span className="shrink-0">{timeAgo(session.updatedAt, zh)}</span>
          </span>
        </span>
        <StatusBadge status={session.status} interrupted={!!session.interrupted} />
      </button>

      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onRestore}
          className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-medium transition active:scale-95 disabled:opacity-40"
          style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
        >
          <ArchiveRestore size={13} />
          {t('archivedRestore')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onDelete}
          className="flex items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-medium transition active:scale-95 disabled:opacity-40"
          style={{ background: 'var(--bg-hover)', color: 'var(--err)' }}
        >
          <Trash2 size={13} />
          {t('archivedDelete')}
        </button>
      </div>
    </div>
  );
}

export default function ArchivePage(): JSX.Element {
  const t = useT();
  const archivedLoaded = useRemoteStore((s) => s.archivedLoaded);
  const archivedSessions = useRemoteStore((s) => s.archivedSessions);
  const refreshArchivedSessions = useRemoteStore((s) => s.refreshArchivedSessions);
  const restoreArchivedSession = useRemoteStore((s) => s.restoreArchivedSession);
  const deleteArchivedSession = useRemoteStore((s) => s.deleteArchivedSession);
  const connState = useRemoteStore((s) => s.connState);
  const deviceToken = useRemoteStore((s) => s.deviceToken);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<SessionSummary | null>(null);

  useEffect(() => {
    // 进入归档页即拉最新列表：覆盖 archive/unarchive 事件在断线窗口丢失的情况。
    if (connState === 'ready') void refreshArchivedSessions();
  }, [connState, refreshArchivedSessions]);

  // 与 SessionPage 同款韧性补拉：连接晚于挂载时每 2.5s 重试，直到成功。
  useEffect(() => {
    if (archivedLoaded || !deviceToken) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      void refreshArchivedSessions();
      if (tries >= 24) window.clearInterval(timer);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [archivedLoaded, deviceToken, refreshArchivedSessions]);

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    await refreshArchivedSessions();
    setRefreshing(false);
  };

  const handleRestore = async (id: string): Promise<void> => {
    if (busyId) return;
    haptics.impact('light');
    setBusyId(id);
    await restoreArchivedSession(id);
    setBusyId(null);
  };

  const handleDelete = async (): Promise<void> => {
    const target = confirmTarget;
    if (!target || busyId) return;
    setBusyId(target.id);
    const ok = await deleteArchivedSession(target.id);
    setBusyId(null);
    if (ok) setConfirmTarget(null);
  };

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex shrink-0 items-center gap-2 px-3.5 py-2.5"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <button
          onClick={() => {
            haptics.impact('light');
            location.hash = '#home';
          }}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={t('navBack')}
        >
          <Ic name="chevL" size={18} />
        </button>
        <span className="flex min-w-0 flex-1 items-center gap-2 text-[15px] font-semibold" style={{ color: 'var(--ink)' }}>
          <Archive size={16} className="shrink-0 self-center text-ink-faint" />
          <span className="min-w-0 truncate">{t('archivedTitle')}</span>
          {archivedLoaded && archivedSessions.length > 0 && (
            <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-faint)' }}>
              {archivedSessions.length}
            </span>
          )}
        </span>
        <button
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          aria-label={t('refresh')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:opacity-50"
        >
          {refreshing ? <BrandSpinner size={13} /> : <RefreshCw size={14} />}
        </button>
      </div>

      <div className="px-4 py-2 text-[11.5px] leading-5" style={{ color: 'var(--ink-faint)' }}>
        {t('archivedHint')}
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 pb-4">
        {!archivedLoaded ? (
          <div className="flex h-full flex-col items-center justify-center gap-2" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={32} />
            <span className="text-[12px]">{connState === 'ready' ? '正在同步归档会话…' : '正在连接桌面…'}</span>
          </div>
        ) : archivedSessions.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2" style={{ color: 'var(--ink-faint)' }}>
            <Archive size={28} className="opacity-60" />
            <span className="text-[13px]">{t('archivedEmpty')}</span>
          </div>
        ) : (
          archivedSessions.map((s) => (
            <ArchivedCard
              key={s.id}
              session={s}
              busy={busyId === s.id}
              onOpen={() => {
                haptics.impact('light');
                location.hash = `#session/${s.id}?archive=1`;
              }}
              onRestore={() => void handleRestore(s.id)}
              onDelete={() => {
                haptics.impact('light');
                setConfirmTarget(s);
              }}
            />
          ))
        )}
      </div>

      <ConfirmDialog
        open={confirmTarget !== null}
        title={t('archivedDeleteConfirmTitle')}
        message={t('archivedDeleteConfirmMessage')}
        confirmLabel={t('archivedDelete')}
        danger
        busy={busyId === confirmTarget?.id}
        onConfirm={() => void handleDelete()}
        onClose={() => {
          if (busyId !== confirmTarget?.id) setConfirmTarget(null);
        }}
      />
    </div>
  );
}
