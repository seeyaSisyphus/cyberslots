/** HomePage — 四个 tab：会话 / 审批 / 通知 / 定时（规格 §5.4）。
 *  头部：连接态行 + 大标题（随 tab 切换播 title-swap）+ 会话搜索（collapsible 展开）；
 *  新建对话入口 = 右下角金色 ✦ FAB（fab-in/out 进离场）；create 弹层走 Sheet 贴底抽屉动画。 */

import { useEffect, useRef, useState } from 'react';

import type { EngineInfo, RemoteProjectEntry, RemoteWorkspaceEntry } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client } from '../store/remoteStore';
import { useRemoteStore, type HomeTab } from '../store/remoteStore';
import { SessionCard } from '../components/SessionCard';
import { ApprovalCard } from '../components/ApprovalCard';
import { CronCard, NotificationCard } from '../components/NotificationCard';
import { StatusBadge } from '../components/StatusBadge';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { FolderBrowser } from '../components/FolderBrowser';
import { Sheet } from '../components/Sheet';
import { starPath } from '../components/BrandHero';
import { Ic } from '../components/TurnParts';
import { useEnterLeave } from '../hooks/useEnterLeave';

const TABS: Array<{ id: HomeTab; label: string }> = [
  { id: 'sessions', label: '会话' },
  { id: 'approvals', label: '审批' },
  { id: 'notifications', label: '通知' },
  { id: 'crons', label: '定时' },
];

/** 状态条左上角连接小圆点：已连=绿实心，重连中=琥珀空心呼吸，
 *  连接中=灰空心，未连接（掉线且未在重试）=红空心；文字统一 ink-faint。 */
function connDotView(connState: string): { glyph: string; color: string; label: string; breathing?: boolean } {
  if (connState === 'ready') return { glyph: '●', color: 'var(--ok)', label: '已连接' };
  if (connState === 'reconnecting') return { glyph: '◌', color: 'var(--warn)', label: '重连中…', breathing: true };
  if (connState === 'disconnected') return { glyph: '○', color: 'var(--err)', label: '未连接' };
  return { glyph: '◌', color: 'var(--ink-faint)', label: '连接中…' };
}

export default function HomePage(): JSX.Element {
  const [tab, setTab] = useState<HomeTab>('sessions');
  const sessions = useRemoteStore((s) => s.sessions);
  const approvals = useRemoteStore((s) => s.approvals);
  const notifications = useRemoteStore((s) => s.notifications);
  const crons = useRemoteStore((s) => s.crons);
  const connState = useRemoteStore((s) => s.connState);
  const connView = connDotView(connState);
  const refreshAll = useRemoteStore((s) => s.refreshAll);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  // 新建对话（同桌面 NewSessionView）：选引擎 → Chat / Project / Workspace，
  // 已有项目/工作区直接选，或经 fs.browse 浏览桌面任意文件夹选定。
  const [showCreate, setShowCreate] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [projects, setProjects] = useState<RemoteProjectEntry[]>([]);
  const [workspaces, setWorkspaces] = useState<RemoteWorkspaceEntry[]>([]);
  const [engineId, setEngineId] = useState<string>('');
  const [creating, setCreating] = useState(false);
  const [showBrowser, setShowBrowser] = useState(false);
  /** 4030 未信任目录：记录 engine/cwd 与原参数，确认后 trust.confirm 再重试。 */
  const [trustAsk, setTrustAsk] = useState<{ engine: string; cwd: string; opts: { cwd?: string; workspaceId?: string } } | null>(null);
  const showToast = useRemoteStore((s) => s.showToast);
  // 会话搜索（仅 sessions tab）：collapsible 展开输入，按标题过滤
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  // FAB 进/离场状态机：切到 sessions tab 弹性冒出，离开缩回淡出后再卸载
  const fab = useEnterLeave(tab === 'sessions', 200);

  const switchTab = (id: HomeTab): void => {
    setTab(id);
    setSearchOpen(false);
    setQuery('');
  };

  const toggleSearch = (): void => {
    const opening = !searchOpen;
    setSearchOpen(opening);
    if (!opening) setQuery('');
    // 等展开动画走出高度再聚焦，避免键盘把还在 0fr 的输入框顶飞
    if (opening) setTimeout(() => searchRef.current?.focus(), 180);
  };

  const openCreate = (): void => {
    void client
      .call<EngineInfo[]>('engine.listAvailable', {})
      .then((list) => {
        setEngines(list);
        // 默认选中排序首位可用引擎（同桌面 engineOrder 首个 available）。
        setEngineId((cur) => (cur && list.some((e) => e.id === cur && e.available) ? cur : (list.find((e) => e.available)?.id ?? '')));
      })
      .catch(() => undefined);
    void client
      .call<RemoteProjectEntry[]>('project.list', {})
      .then(setProjects)
      .catch(() => undefined);
    void client
      .call<RemoteWorkspaceEntry[]>('workspace.list', {})
      .then(setWorkspaces)
      .catch(() => undefined);
    setTrustAsk(null);
    setShowCreate(true);
  };

  const createSession = async (opts: { cwd?: string; workspaceId?: string }): Promise<void> => {
    if (!engineId || creating) return;
    setCreating(true);
    try {
      const r = await client.call<{ sessionId: string }>('session.create', { engineId, ...opts }, 60_000);
      void refreshSessions(); // 立即拉列表，缩小新会话「缺失宽限期」窗口
      setShowCreate(false);
      setTrustAsk(null);
      location.hash = `#session/${r.sessionId}`;
    } catch (err) {
      if (err instanceof RpcError) {
        // 未信任目录：桌面在 error.data 里带回 engine/cwd → 就地确认后重试。
        const data = err.data;
        if (err.code === 4030 && data && typeof data === 'object' && 'cwd' in data && typeof data.cwd === 'string') {
          const engine = 'engine' in data && typeof data.engine === 'string' ? data.engine : engineId;
          setTrustAsk({ engine, cwd: data.cwd, opts });
        } else if (err.code === 4030) showToast('目录未受信任：请先在桌面端打开一次该项目');
        else if (err.code === -32602) showToast('参数无效（工作区可能已被删除）');
        else showToast('新建失败（引擎可能未安装）');
      } else {
        showToast('新建失败（连接可能已断开）');
      }
    } finally {
      setCreating(false);
    }
  };

  /** trustAsk 确认：写信任记录（trust.confirm）→ 原参数重试创建。 */
  const confirmTrustCreate = async (): Promise<void> => {
    if (!trustAsk) return;
    setCreating(true);
    try {
      await client.call('trust.confirm', { engine: trustAsk.engine, cwd: trustAsk.cwd }, 30_000);
      const { opts } = trustAsk;
      setTrustAsk(null);
      await createSession(opts);
    } catch {
      showToast('信任确认失败，请重试');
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
  const q = query.trim().toLowerCase();
  const filtered = q ? visible.filter((s) => s.title.toLowerCase().includes(q)) : visible;

  const markAllRead = async (): Promise<void> => {
    await client.call('notification.markAllRead');
    await refreshAll();
  };

  return (
    <div className="flex h-full flex-col">
      {/* 状态条：连接态 + 会话计数（新建入口移至右下 FAB） */}
      <div className="flex items-center justify-between px-4 pt-3 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
        <span className="flex items-center gap-1">
          <span className={connView.breathing ? 'breathe' : undefined} style={{ color: connView.color }}>
            {connView.glyph}
          </span>
          {connView.label}
        </span>
        <span>{visible.length} 会话</span>
      </div>

      {/* 大标题行：当前分区名（key 换 tab 重挂播 title-swap）+ 会话搜索圆钮（行内 items-center 垂直中线对齐） */}
      <div className="flex items-center justify-between px-4 pb-0.5 pt-1.5">
        <h1 key={tab} className="title-swap text-[22px] font-semibold leading-[30px]" style={{ color: 'var(--ink)' }}>
          {TABS.find((tb) => tb.id === tab)?.label}
        </h1>
        {tab === 'sessions' && (
          <button
            onClick={toggleSearch}
            aria-label="搜索会话"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
            style={{
              background: searchOpen ? 'var(--accent-soft)' : 'var(--bg-active)',
              color: searchOpen ? 'var(--accent)' : 'var(--ink-soft)',
              transition: 'background-color 150ms ease, color 150ms ease',
            }}
          >
            <Ic name="search" size={16} />
          </button>
        )}
      </div>

      {/* 搜索行：collapsible 0fr↔1fr 高度展开（SessionCard 行高合拢同款动画） */}
      <div className={`collapsible ${searchOpen ? 'open' : ''}`}>
        <div>
          <div className="px-4 pb-2 pt-1">
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索会话标题…"
              className="w-full rounded-xl px-3 py-2 text-[13px] outline-none"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
            />
          </div>
        </div>
      </div>

      {/* Tab 条 */}
      <div className="flex gap-1 px-4 py-2" style={{ borderBottom: '1px solid var(--line)' }}>
        {TABS.map((tb) => (
          <button
            key={tb.id}
            onClick={() => switchTab(tb.id)}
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

      {/* 内容区：key=tab 重挂播 view-enter（轻微上浮淡入），滚动位置随分区重置 */}
      <div key={tab} className="view-enter min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
        {tab === 'sessions' &&
          (filtered.length === 0 ? (
            <Empty text={q ? '无匹配会话' : '暂无会话'} />
          ) : (
            filtered.map((s) => <SessionCard key={s.id} session={s} onOpen={() => (location.hash = `#session/${s.id}`)} />)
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

      {/* 新建对话 FAB：金色 ✦ 星芒（品牌图形），仅 sessions tab；离场播 fab-out 后卸载 */}
      {fab.mounted && (
        <button
          onClick={openCreate}
          aria-label="新建对话"
          className={`fixed bottom-14 right-4 z-30 flex h-14 w-14 items-center justify-center rounded-full text-white transition-transform duration-150 active:scale-90 ${fab.leaving ? 'fab-out' : 'fab-in'}`}
          style={{
            background: 'var(--accent)',
            boxShadow: '0 6px 20px color-mix(in srgb, var(--accent) 32%, transparent)',
            pointerEvents: fab.leaving ? 'none' : undefined,
          }}
        >
          <svg width={24} height={24} viewBox="0 0 24 24" aria-hidden>
            <g transform="translate(12 12)">
              <path d={starPath(8.5)} fill="currentColor" />
            </g>
          </svg>
        </button>
      )}

      {/* 新建对话（同桌面 NewSessionView：引擎 → Chat/Project/Workspace + 已有列表）——
          Sheet dock 贴底抽屉：遮罩淡入 + 整程滑入，关闭反向播放完才卸载 */}
      <Sheet open={showCreate} onClose={() => setShowCreate(false)} dock>
        <div className="px-4 pb-2 pt-3 text-[13px] font-medium">新建对话</div>
        {/* 引擎选择（跟随桌面 engineOrder；未安装置灰） */}
        <div className="grid grid-cols-4 gap-1.5 px-4 pb-3">
          {engines.map((e) => (
            <button
              key={e.id}
              disabled={!e.available}
              onClick={() => setEngineId(e.id)}
              className="flex flex-col items-center gap-1 rounded-xl px-1 py-2"
              style={
                engineId === e.id
                  ? { background: 'var(--accent)', color: '#fff' }
                  : { border: '1px solid var(--line)', opacity: e.available ? 1 : 0.35, color: 'var(--ink)' }
              }
            >
              <EngineIcon engine={e.id} size={14} />
              <span className="text-[11px]">{e.label}</span>
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-5">
          {/* Chat 卡（cwd='' 纯聊天，同桌面） */}
          <button
            disabled={!engineId || creating}
            onClick={() => void createSession({})}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left"
            style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', opacity: !engineId || creating ? 0.5 : 1 }}
          >
            <span className="text-[18px]">💬</span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-medium">Chat</span>
              <span className="block text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                不绑定项目目录；模型/权限跟随桌面默认配置
              </span>
            </span>
            <span className="shrink-0 rounded-lg px-3 py-1 text-[12px] font-medium text-white" style={{ background: 'var(--accent)' }}>
              创建
            </span>
          </button>

          {/* 已有 Project（work 会话 cwd 去重，同桌面九宫格） */}
          <div>
            <div className="mb-1.5 flex items-baseline justify-between">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
                Projects
              </span>
              <span className="text-[10px]" style={{ color: 'var(--ink-faint)' }}>点按即用所选引擎新建</span>
            </div>
            {projects.length === 0 ? (
              <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
                暂无项目 — 可点下方入口浏览电脑文件夹，或等桌面端打开过的项目出现在这里
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5">
                {projects.map((p) => (
                  <button
                    key={p.cwd}
                    disabled={!engineId || creating}
                    onClick={() => void createSession({ cwd: p.cwd })}
                    title={p.cwd}
                    className="truncate rounded-lg px-2 py-2 text-left text-[12px] font-medium"
                    style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
                  >
                    📁 {p.name}
                  </button>
                ))}
              </div>
            )}
            <button
              onClick={() => setShowBrowser(true)}
              className="mt-1.5 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-[12px]"
              style={{ border: '1px dashed var(--line)', color: 'var(--ink)' }}
            >
              <span className="self-center">📂</span>
              <span className="flex-1">浏览电脑上的文件夹…</span>
              <span className="text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                任选目录作为项目
              </span>
            </button>
          </div>

          {/* 已有 Workspace（多目录工作区，路径不外发只显示目录数） */}
          <div>
            <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--ink-faint)' }}>
              Workspaces
            </div>
            {workspaces.length === 0 ? (
              <div className="rounded-xl px-3 py-2 text-[11.5px]" style={{ border: '1px dashed var(--line)', color: 'var(--ink-faint)' }}>
                暂无工作区 — 在桌面端「Workspace」卡创建后可从这里进入
              </div>
            ) : (
              <div className="space-y-1.5">
                {workspaces.map((w) => (
                  <button
                    key={w.id}
                    disabled={!engineId || creating}
                    onClick={() => void createSession({ workspaceId: w.id })}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left"
                    style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}
                  >
                    <span className="text-[13px]">🗂</span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{w.name}</span>
                    <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                      {w.folderCount} 目录
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {trustAsk && (
            <div className="view-enter rounded-xl px-3 py-2.5" style={{ border: '1px solid var(--warn, #d97706)', background: 'var(--bg-input)' }}>
              <div className="text-[12px] font-medium">目录尚未受信任</div>
              <div className="mb-2 mt-0.5 break-all font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {trustAsk.cwd}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => setTrustAsk(null)}
                  disabled={creating}
                  className="flex-1 rounded-lg py-1.5 text-[12px]"
                  style={{ border: '1px solid var(--line)' }}
                >
                  取消
                </button>
                <button
                  onClick={() => void confirmTrustCreate()}
                  disabled={creating}
                  className="flex-1 rounded-lg py-1.5 text-[12px] font-medium text-white"
                  style={{ background: 'var(--accent)', opacity: creating ? 0.5 : 1 }}
                >
                  信任并创建
                </button>
              </div>
            </div>
          )}
          {creating && (
            <div className="flex items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
              <BrandSpinner size={13} /> 正在创建…
            </div>
          )}
        </div>
      </Sheet>
      {/* 远程目录浏览器：选定目录 → 走既有 session.create（cwd）；open 驱动进离场动画 */}
      <FolderBrowser
        open={showBrowser}
        onClose={() => setShowBrowser(false)}
        onPick={(cwd) => {
          setShowBrowser(false);
          void createSession({ cwd });
        }}
      />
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
