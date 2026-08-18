/**
 * ArchivedView —— 「已归档会话」viewer modal。归档会话从侧栏隐藏但数据
 * 全保留（消息 + 引擎会话），在这里可打开查看、还原到侧栏、或彻底删除
 * （两步确认，与侧栏同一套交互 idiom）。列表按 workspace / project / chats
 * 分组（谓词与侧栏 groupSessions 同源），支持标题过滤、一键清空全部、
 * 按组清空、以及按天数批量清理（默认 30 天前，手动触发，无自动删除）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, CalendarX2, Check, Folder, Layers, MessageCircle, Search, Trash2, X } from 'lucide-react';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { ENGINE_LABELS } from './EngineIcon';
import { BrandSpinner } from './brand';
import { CollapsibleGroup } from './CollapsibleGroup';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition, MODAL_DURATION } from '../hooks/useOverlayTransition';
import { Tip } from './Tip';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];

export default function ArchivedView(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.archivedOpen);
  const sessions = useChatStore((s) => s.sessions);
  const [clearingAll, setClearingAll] = useState(false);
  // Stable fallback —— 与侧栏同理：内联 `?? []` 每次快照都是新数组，
  // 会把 useSyncExternalStore 送进无限重渲染。
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const archived = useMemo(
    () => sessions.filter((s) => s.archived).sort((a, b) => b.updatedAt - a.updatedAt),
    [sessions],
  );
  // 标题过滤（客户端子串匹配，与分组同源）：内容搜索走侧栏全局搜索
  // （Ctrl+F），主进程 search() 本就不排除归档会话，这里不重复造轮子。
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () => (q ? archived.filter((s) => s.title.toLowerCase().includes(q)) : archived),
    [archived, q],
  );
  const groups = useMemo(() => groupArchived(filtered, workspaces), [filtered, workspaces]);
  // 按天清理：手动触发（无自动删除——归档的承诺是「数据全保留」）。
  // days 默认 30；cutoff 以 updatedAt（最近活跃）为准。
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [days, setDays] = useState(30);
  const [cleaning, setCleaning] = useState(false);
  const [cleaned, setCleaned] = useState<number | null>(null);
  const matchCount = useMemo(
    () => archived.filter((s) => s.updatedAt < Date.now() - days * 86_400_000).length,
    [archived, days],
  );
  // 每次重新打开弹窗时复位搜索/清理面板，避免残留过滤让人以为列表缺数据。
  useEffect(() => {
    if (open) {
      setQuery('');
      setCleanupOpen(false);
      setCleaned(null);
    }
  }, [open]);
  useEscClose(open, () => useChatStore.setState({ archivedOpen: false }));
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);

  if (!mounted) return null;
  const close = (): void => useChatStore.setState({ archivedOpen: false });

  /** 一键清空全部已归档 —— 取全量快照重过滤，逐条走 store 删除（与逐行删同路径）。 */
  const clearAll = async (): Promise<void> => {
    setClearingAll(true);
    try {
      const list = useChatStore.getState().sessions.filter((s) => s.archived);
      for (const s of list) await useChatStore.getState().deleteSession(s.id);
    } finally {
      setClearingAll(false);
    }
  };

  /** 清理 N 天前的归档会话 —— 与 clearAll 同路径（快照重过滤 + 逐条 store 删除）。 */
  const runCleanup = async (): Promise<void> => {
    setCleaning(true);
    try {
      const cutoff = Date.now() - days * 86_400_000;
      const list = useChatStore.getState().sessions.filter((s) => s.archived && s.updatedAt < cutoff);
      for (const s of list) await useChatStore.getState().deleteSession(s.id);
      setCleaned(list.length);
    } finally {
      setCleaning(false);
    }
  };

  return createPortal(
    <div className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`} onClick={close}>
      {/* 固定 80vh 高（不用 max-h）——搜索/过滤时结果数变化不再引起弹窗高度跳动；
          列表区 flex-1 吸收剩余空间自行滚动。 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex h-[80vh] w-[600px] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="flex items-center justify-between px-5 pb-1 pt-4">
          <span className="flex items-center gap-2 text-sm font-semibold">
            <Archive size={15} /> {t('archivedTitle')}
            {archived.length > 0 && <span className="text-[11px] font-normal text-ink-faint">{archived.length}</span>}
          </span>
          <span className="flex items-center gap-1">
            {archived.length > 0 && (
              <>
                <ConfirmTrashButton
                  label={t('archivedClearAll')}
                  title={t('archivedClearAll')}
                  confirmTitle={t('confirmDelete')}
                  busy={clearingAll}
                  onConfirm={() => void clearAll()}
                />
                <Tip content={t('archivedCleanup')}>
                  <button
                    onClick={() => {
                      setCleanupOpen(!cleanupOpen);
                      setCleaned(null);
                    }}
                    className={`rounded-md p-1 transition hover:bg-bg-hover ${cleanupOpen ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
                  >
                    <CalendarX2 size={15} />
                  </button>
                </Tip>
              </>
            )}
            <button onClick={close} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
              <X size={16} />
            </button>
          </span>
        </div>
        <div className="px-5 pb-2 text-[11.5px] leading-5 text-ink-faint">{t('archivedHint')}</div>

        {archived.length > 0 && (
          <div className="px-5 pb-2">
            <div className="flex items-center gap-2 rounded-lg bg-bg-input px-2.5 py-1.5">
              <Search size={13} className="shrink-0 self-center text-ink-faint" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // 有关键词时 Esc 先清空过滤（阻止冒泡，以免直接关掉整个弹窗）。
                  if (e.key === 'Escape' && query) {
                    e.stopPropagation();
                    setQuery('');
                  }
                }}
                placeholder={t('searchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-faint"
              />
              {query && (
                <button
                  onClick={() => setQuery('')}
                  className="shrink-0 self-center rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        )}

        {archived.length > 0 && (
          <CollapsibleGroup expanded={cleanupOpen}>
            {/* 行内混排对齐（规范配方）：行内容高定死 24px —— 输入框 h-[24px]、
                删除按钮内在高 ≈24px（py-1 + 11px 文字）；文本 spans 一律
                leading-[24px] 让文本盒填满行（最高项不是文字时必须显式行高，
                否则 baseline 文本组顶格打包、self-center 控件居中，二者错位）。
                非文本项（输入框 / 按钮wrapper）挂 self-center。 */}
            <div className="flex items-baseline gap-1.5 px-5 pb-2 text-[11.5px] text-ink-soft">
              <span className="shrink-0 leading-[24px]">{t('archivedCleanupPrefix')}</span>
              <input
                type="number"
                min={1}
                value={days}
                onChange={(e) => {
                  setDays(Math.max(1, Math.floor(Number(e.target.value)) || 30));
                  setCleaned(null);
                }}
                className="h-[24px] w-14 shrink-0 self-center rounded-md border border-line bg-bg-input px-1.5 text-center text-[11.5px] tabular-nums leading-none text-ink outline-none"
              />
              <span className="shrink-0 leading-[24px]">{t('archivedCleanupSuffix')}</span>
              <span className="min-w-0 flex-1 truncate text-right leading-[24px] text-ink-faint">
                {cleaned !== null ? t('archivedCleanupDone', { n: cleaned }) : t('archivedCleanupMatch', { n: matchCount })}
              </span>
              {cleaned === null && matchCount > 0 && (
                <span className="flex shrink-0 self-center">
                  <ConfirmTrashButton
                    label={t('archivedCleanupRun')}
                    title={t('archivedCleanupRun')}
                    confirmTitle={t('confirmDelete')}
                    busy={cleaning}
                    onConfirm={() => void runCleanup()}
                  />
                </span>
              )}
            </div>
          </CollapsibleGroup>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {archived.length === 0 ? (
            <div className="flex h-full items-center justify-center text-ui text-ink-faint">{t('archivedEmpty')}</div>
          ) : filtered.length === 0 ? (
            <div className="flex h-full items-center justify-center text-ui text-ink-faint">{t('searchNoResults')}</div>
          ) : (
            <>
              {groups.workspaces.map(({ workspace, sessions: list }) => (
                <GroupBlock
                  key={workspace.id}
                  icon={<Layers size={12} />}
                  label={workspace.name}
                  hint={t('workspaces')}
                  sessions={list}
                  collect={() =>
                    useChatStore.getState().sessions.filter((s) => s.archived && s.workspaceId === workspace.id)
                  }
                  onOpen={close}
                />
              ))}
              {groups.projects.map(({ cwd, name, sessions: list }) => (
                <GroupBlock
                  key={cwd}
                  icon={<Folder size={12} />}
                  label={name}
                  hint={cwd}
                  sessions={list}
                  collect={() => {
                    // 谓词与 groupArchived 的项目分组规则一致：无 workspaceId
                    // 或其 workspaceId 不在现有工作区集内（孤儿）才算本项目成员。
                    const wsIds = new Set((useChatStore.getState().settings?.workspaces ?? []).map((w) => w.id));
                    return useChatStore
                      .getState()
                      .sessions.filter(
                        (s) =>
                          s.archived && s.chatMode === 'work' && s.cwd === cwd && (!s.workspaceId || !wsIds.has(s.workspaceId)),
                      );
                  }}
                  onOpen={close}
                />
              ))}
              {groups.chats.length > 0 && (
                <GroupBlock
                  icon={<MessageCircle size={12} />}
                  label={t('chats')}
                  sessions={groups.chats}
                  collect={() => {
                    const wsIds = new Set((useChatStore.getState().settings?.workspaces ?? []).map((w) => w.id));
                    return useChatStore
                      .getState()
                      .sessions.filter((s) => s.archived && s.chatMode !== 'work' && !(s.workspaceId && wsIds.has(s.workspaceId)));
                  }}
                  onOpen={close}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ------------------------------------------------------------- grouping

interface ArchivedGroups {
  workspaces: Array<{ workspace: WorkspaceInfo; sessions: SessionMeta[] }>;
  projects: Array<{ cwd: string; name: string; sessions: SessionMeta[] }>;
  chats: SessionMeta[];
}

/** 分组谓词与侧栏 groupSessions 同源：有效 workspaceId → workspace 组（按
 *  设置里的工作区顺序）；其余 chatMode=work → 按 cwd 归 project 组（按组内
 *  最新活跃排序，入参已按 updatedAt 降序，组内首条即最新）；剩下的纯聊天进
 *  chats 组。空组不渲染。 */
function groupArchived(archived: SessionMeta[], workspaces: WorkspaceInfo[]): ArchivedGroups {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const chats: SessionMeta[] = [];
  const byWs = new Map<string, SessionMeta[]>();
  const byCwd = new Map<string, SessionMeta[]>();

  for (const s of archived) {
    if (s.workspaceId && wsIds.has(s.workspaceId)) {
      byWs.set(s.workspaceId, [...(byWs.get(s.workspaceId) ?? []), s]);
    } else if (s.chatMode === 'work') {
      byCwd.set(s.cwd, [...(byCwd.get(s.cwd) ?? []), s]);
    } else {
      chats.push(s);
    }
  }

  return {
    workspaces: workspaces
      .map((workspace) => ({ workspace, sessions: byWs.get(workspace.id) ?? [] }))
      .filter((g) => g.sessions.length > 0),
    projects: [...byCwd.entries()]
      .map(([cwd, list]) => ({ cwd, name: cwd.split(/[\/]/).pop() ?? cwd, sessions: list }))
      .sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0)),
    chats,
  };
}

// ------------------------------------------------------------- blocks

/** 单个分组块：组头（图标 + 名称 + 计数 + hover 显示的「清空本组」）+ 会话行。 */
function GroupBlock({
  icon,
  label,
  hint,
  sessions: list,
  collect,
  onOpen,
}: {
  icon: React.ReactNode;
  label: string;
  /** 悬浮提示（project 组传完整 cwd）。 */
  hint?: string;
  sessions: SessionMeta[];
  /** 清空时取全量快照重算本组成员（与侧栏批量操作同 idiom，防列表中途变化）。 */
  collect: () => SessionMeta[];
  onOpen: () => void;
}): JSX.Element {
  const t = useT();
  const [clearing, setClearing] = useState(false);

  const clearGroup = async (): Promise<void> => {
    setClearing(true);
    try {
      for (const s of collect()) await useChatStore.getState().deleteSession(s.id);
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="pb-1">
      <div className="group flex items-center gap-1.5 px-2.5 pb-1 pt-3">
        <Tip content={hint} side="bottom"><span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] font-semibold text-ink-faint">
          {icon}
          <span className="min-w-0 truncate">{label}</span>
          <span className="shrink-0 font-normal tabular-nums text-ink-faint/70">{list.length}</span>
        </span></Tip>
        <ConfirmTrashButton
          title={t('archivedClearGroup')}
          confirmTitle={t('confirmDelete')}
          hoverReveal
          busy={clearing}
          onConfirm={() => void clearGroup()}
        />
      </div>
      {list.map((meta) => (
        <ArchivedRow key={meta.id} meta={meta} onOpen={onOpen} />
      ))}
    </div>
  );
}

function ArchivedRow({ meta, onOpen }: { meta: SessionMeta; onOpen: () => void }): JSX.Element {
  const t = useT();
  const selectSession = useChatStore((s) => s.selectSession);
  const archiveSession = useChatStore((s) => s.archiveSession);
  const deleteSession = useChatStore((s) => s.deleteSession);
  const [deleting, setDeleting] = useState(false);

  const openSession = (): void => {
    // 查看不强制还原 —— 仍是归档态，只是临时打开阅读。
    selectSession(meta.id);
    onOpen();
  };

  return (
    <Tip content={t('archivedOpenSession')} side="bottom">
      <div
        onClick={openSession}
        className="group flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 transition hover:bg-bg-hover"
      >
      {/* 引擎标签定宽居中 —— 不同长度引擎名（Codex ~ Antigravity）行间对齐。
          文字用 ink-soft 不用 ink-faint：10px 小字在 bg-panel 底上 faint 对比
          仅 ~3.5:1，整行行首一片灰（实测用户反馈「文字特别淡」）。 */}
      <span className="w-[74px] shrink-0 truncate rounded-md bg-bg-panel px-1.5 py-0.5 text-center text-[10px] text-ink-soft">
        {ENGINE_LABELS[meta.engine]}
      </span>
      <span className="min-w-0 flex-1 truncate text-ui text-ink">{meta.title}</span>
      <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">{timeAgo(meta.updatedAt)}</span>
      <Tip content={t('unarchive')}>
        <button
          onClick={(e) => {
            e.stopPropagation();
            void archiveSession(meta.id, false);
          }}
          className="rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-accent group-hover:opacity-100"
        >
          <ArchiveRestore size={14} />
        </button>
      </Tip>
      <ConfirmTrashButton
        title={t('remove')}
        confirmTitle={t('confirmDelete')}
        hoverReveal
        busy={deleting}
        onConfirm={() => {
          setDeleting(true);
          void deleteSession(meta.id).finally(() => setDeleting(false));
        }}
      />
      </div>
    </Tip>
  );
}

/** 两步确认的危险按钮：首次点击进入确认态（图标换勾 + err 染色），3 秒内
 *  二次点击才执行；鼠标移出或超时复位。行删除 / 组清空 / 全部清空共用。 */
function ConfirmTrashButton({
  title,
  confirmTitle,
  label,
  hoverReveal = false,
  busy = false,
  onConfirm,
}: {
  title: string;
  confirmTitle: string;
  /** 常驻文字标签（标题栏「清空全部」用）；缺省为纯图标钮。 */
  label?: string;
  /** true = 平时隐藏，父级 .group hover 才显（会话行 / 组头内用）。 */
  hoverReveal?: boolean;
  /** true = 删除进行中：BrandSpinner + 「删除中」，按钮禁用防重复触发。 */
  busy?: boolean;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const onClick = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (busy) return;
    if (!confirming) {
      setConfirming(true);
      timer.current = setTimeout(() => setConfirming(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    setConfirming(false);
    onConfirm();
  };

  const tipContent = busy ? t('deleting') : confirming ? confirmTitle : title;
  return (
    <Tip content={tipContent}>
      <button
        onClick={onClick}
        onMouseLeave={() => {
          clearTimeout(timer.current);
          setConfirming(false);
        }}
        disabled={busy}
        className={`flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 transition ${
          busy
            ? 'cursor-default opacity-100'
            : confirming
              ? 'bg-err/15 text-err opacity-100'
              : `text-ink-faint hover:bg-bg-active hover:text-err ${hoverReveal ? 'opacity-0 group-hover:opacity-100' : ''}`
        }`}
      >
        {busy ? <BrandSpinner size={13} /> : confirming ? <Check size={14} /> : <Trash2 size={14} />}
        {label && <span className="text-[11px]">{busy ? t('deleting') : confirming ? confirmTitle : label}</span>}
      </button>
    </Tip>
  );
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  // 非响应式读语言：本视图随 settings 变更重渲染，相对时间随之刷新。
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  if (diff < 60_000) return lang === 'zh' ? '刚刚' : 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}
