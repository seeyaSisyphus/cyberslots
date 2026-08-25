/** HomePage — 四个 tab：会话 / 审批 / 通知 / 定时（规格 §5.4）。 */

import { useEffect, useState } from 'react';

import type { EngineInfo } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { useRemoteStore, type HomeTab } from '../store/remoteStore';
import { SessionCard } from '../components/SessionCard';
import { ApprovalCard } from '../components/ApprovalCard';
import { CronCard, NotificationCard } from '../components/NotificationCard';
import { StatusBadge } from '../components/StatusBadge';

const TABS: Array<{ id: HomeTab; label: string }> = [
  { id: 'sessions', label: '会话' },
  { id: 'approvals', label: '审批' },
  { id: 'notifications', label: '通知' },
  { id: 'crons', label: '定时' },
];

export default function HomePage(): JSX.Element {
  const [tab, setTab] = useState<HomeTab>('sessions');
  const sessions = useRemoteStore((s) => s.sessions);
  const approvals = useRemoteStore((s) => s.approvals);
  const notifications = useRemoteStore((s) => s.notifications);
  const crons = useRemoteStore((s) => s.crons);
  const connState = useRemoteStore((s) => s.connState);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  // 新建对话：选引擎 → session.create（纯聊天 scratch 会话，跟随桌面默认配置）
  const [showCreate, setShowCreate] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [creating, setCreating] = useState(false);

  const openCreate = (): void => {
    void client.call<EngineInfo[]>('engine.listAvailable', {}).then(setEngines).catch(() => undefined);
    setShowCreate(true);
  };

  const createSession = async (engineId: string): Promise<void> => {
    setCreating(true);
    try {
      const r = await client.call<{ sessionId: string }>('session.create', { engineId }, 60_000);
      setShowCreate(false);
      location.hash = `#session/${r.sessionId}`;
    } catch {
      alert('新建失败（引擎可能未安装）');
    } finally {
      setCreating(false);
    }
  };

  // 聚焦 / 切 tab 时重拉（定时任务编辑等不做实时推送，聚焦刷新兜底）。
  useEffect(() => {
    void refreshAll();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        if (tab === 'crons' || tab === 'sessions') void refreshAll();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshAll]);

  useEffect(() => {
    if (tab === 'sessions') void refreshSessions();
  }, [tab, refreshSessions]);

  const visible = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);

  const markAllRead = async (): Promise<void> => {
    await client.call('notification.markAllRead');
    await refreshAll();
  };

  return (
    <div className="flex h-full flex-col">
      {/* 状态条 */}
      <div className="flex items-center justify-between px-4 pt-3 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
        <span>
          {connState === 'ready' ? '● 已连接' : connState === 'reconnecting' ? '◌ 重连中…' : '◌ 连接中…'}
        </span>
        {tab === 'sessions' && (
          <button
            onClick={openCreate}
            className="rounded-lg px-2 py-1 text-[12px] font-medium text-white"
            style={{ background: 'var(--accent)' }}
          >
            ＋ 新对话
          </button>
        )}
        {tab !== 'sessions' && <span>{visible.length} 会话</span>}
      </div>

      {/* Tab 条 */}
      <div className="flex gap-1 px-3 py-2" style={{ borderBottom: '1px solid var(--line)' }}>
        {TABS.map((tb) => (
          <button
            key={tb.id}
            onClick={() => setTab(tb.id)}
            className="flex-1 rounded-lg py-1.5 text-[12.5px] font-medium transition"
            style={{
              background: tab === tb.id ? 'var(--bg-active)' : 'transparent',
              color: tab === tb.id ? 'var(--ink)' : 'var(--ink-faint)',
            }}
          >
            {tb.label}
            {tb.id === 'approvals' && approvals.length > 0 && (
              <span className="ml-1 rounded-full px-1.5 py-0.5 text-[10px] text-white" style={{ background: 'var(--err)' }}>
                {approvals.length}
              </span>
            )}
            {tb.id === 'notifications' && notifications.some((n) => !n.read) && (
              <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full align-middle" style={{ background: 'var(--accent)' }} />
            )}
          </button>
        ))}
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto px-3 py-3">
        {tab === 'sessions' &&
          (visible.length === 0 ? (
            <Empty text="暂无会话" />
          ) : (
            visible.map((s) => <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />)
          ))}

        {tab === 'approvals' &&
          (approvals.length === 0 ? (
            <Empty text="没有等待处理的审批" />
          ) : (
            [...approvals]
              .sort((a, b) => a.createdAt - b.createdAt)
              .map((card) => (
                <ApprovalCard key={`${card.sessionId}/${card.requestId}`} card={card} onDone={() => undefined} />
              ))
          ))}

        {tab === 'notifications' && (
          <>
            {notifications.some((n) => n.read) && (
              <div className="flex justify-end">
                <button onClick={() => void markAllRead()} className="rounded-lg px-2 py-1 text-[11px]" style={{ border: '1px solid var(--line)' }}>
                  全部已读
                </button>
              </div>
            )}
            {notifications.length === 0 ? <Empty text="暂无通知" /> : notifications.map((n) => <NotificationCard key={n.id} item={n} />)}
          </>
        )}

        {tab === 'crons' && (crons.length === 0 ? <Empty text="暂无定时任务" /> : crons.map((t) => <CronCard key={t.id} task={t} />))}
      </div>

      {/* 新建对话引擎选择 */}
      {showCreate && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 px-6 pb-10" onClick={() => setShowCreate(false)}>
          <div className="w-full max-w-md rounded-2xl p-4" style={{ background: 'var(--bg)' }} onClick={(e) => e.stopPropagation()}>
            <div className="text-[13px] font-medium">新建对话（纯聊天）</div>
            <p className="mt-1 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              不绑定项目目录；模型/权限跟随桌面默认配置。选引擎：
            </p>
            <div className="mt-3 grid grid-cols-2 gap-2">
              {engines.map((e) => (
                <button
                  key={e.id}
                  disabled={!e.available || creating}
                  onClick={() => void createSession(e.id)}
                  className="rounded-xl px-3 py-2 text-left text-[13px]"
                  style={{ border: '1px solid var(--line)', opacity: e.available ? 1 : 0.4 }}
                >
                  {e.label}
                  {!e.available && <div className="text-[10px]" style={{ color: 'var(--ink-faint)' }}>未安装</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Empty({ text }: { text: string }): JSX.Element {
  return (
    <div className="flex flex-col items-center gap-2 pt-16 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
      <StatusBadge status="idle" />
      {text}
    </div>
  );
}
