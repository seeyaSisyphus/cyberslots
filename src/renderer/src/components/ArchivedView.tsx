/**
 * ArchivedView —— 「已归档会话」viewer modal。归档会话从侧栏隐藏但数据
 * 全保留（消息 + 引擎会话），在这里可打开查看、还原到侧栏、或彻底删除
 * （两步确认，与侧栏同一套交互 idiom）。列表按 workspace / project / chats
 * 分组（谓词与侧栏 groupSessions 同源），支持标题过滤、一键清空全部、
 * 按组清空、以及按天数批量清理（默认 30 天前，手动触发，无自动删除）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, CalendarX2, Check, Eye, Folder, Layers, MessageCircle, Search, Trash2, X } from 'lucide-react';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { ENGINE_LABELS } from './EngineIcon';
import { BrandSpinner } from './brand';
import { CollapsibleGroup } from './CollapsibleGroup';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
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
  // 按天清理：手动触发（无自动删除——归档的承诺是「数据全保留」）。
  // days 默认 30；cutoff 以 updatedAt（最近活跃）为准。
  const [cleanupOpen, setCleanupOpen] = useState(false);
  // 预览模式：列表只看「将被删除的会话」，搜索在此子集内继续 AND 过滤；
  // 但实际删除范围始终是 matchCount 全集，搜索词不会缩小删除范围。
  const [preview, setPreview] = useState(false);
  // 二次确认弹窗（方案 A：物理删除，不可撤销，无 undo）。
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmCount, setConfirmCount] = useState(0);
  const [days, setDays] = useState(30);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<{ deleted: number; failed: number } | null>(null);
  // Soft keep-alive：组件本身常驻在 App 树里，关闭弹窗只是 return null，
  // 所有 useState 都还在。这里额外保存列表滚动位置，重开时恢复。
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTop = useRef(0);

  const cutoff = Date.now() - days * 86_400_000;
  const cleanupMatches = useMemo(
    () => archived.filter((s) => s.updatedAt < cutoff),
    [archived, cutoff],
  );
  const matchCount = cleanupMatches.length;
  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    const base = preview ? cleanupMatches : archived;
    return q ? base.filter((s) => s.title.toLowerCase().includes(q)) : base;
  }, [archived, cleanupMatches, preview, q]);
  const groups = useMemo(() => groupArchived(filtered, workspaces), [filtered, workspaces]);
  // 关闭时不重置浏览状态：搜索词、按天清理面板、天数、预览模式都保留，
  // 重开归档弹窗应回到离开前的样子。只清理「确认弹窗」这类瞬态，避免
  // 重开时突然弹出一个旧确认框。
  useEffect(() => {
    if (open) {
      // 列表 DOM 已重新挂载，恢复上次滚动位置（soft keep-alive）。
      const el = listRef.current;
      if (el) el.scrollTop = savedScrollTop.current;
    } else {
      if (listRef.current) savedScrollTop.current = listRef.current.scrollTop;
      setConfirmOpen(false);
    }
  }, [open]);

  // 编辑/输入类弹窗策略：归档弹窗禁止 click-outside 关闭，只允许
  // 关闭按钮或 Esc。删除进行中连 Esc/关闭按钮也一并拦截。
  const closeModal = (): void => {
    if (cleaning) return;
    useChatStore.setState({ archivedOpen: false });
  };
  const close = (): void => {
    if (cleaning) return;
    if (confirmOpen) {
      setConfirmOpen(false);
      return;
    }
    closeModal();
  };
  useEscClose(open, close);
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  const confirmTransition = useOverlayTransition(confirmOpen, MOTION_MODAL);

  if (!mounted) return null;

  const openConfirm = (): void => {
    if (cleaning || matchCount === 0) return;
    setCleanupResult(null);
    setConfirmCount(matchCount);
    setConfirmOpen(true);
  };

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

  /** 清理 N 天前的归档会话 —— 物理删除，逐条执行；失败项汇总后可重试剩余。
   *  loading（删除中）保持到整个删除流程结束（全部成功/全部失败/部分失败），
   *  中途不允许关闭弹窗或 Esc 中断。 */
  const runCleanup = async (): Promise<void> => {
    if (cleaning) return;
    setCleaning(true);
    setCleanupResult(null);
    // 重试时确认弹窗标题同步到剩余数量；首次执行 matchCount 与 confirmCount 一致。
    setConfirmCount(matchCount);
    let deleted = 0;
    try {
      const deadline = Date.now() - days * 86_400_000;
      const list = useChatStore.getState().sessions.filter((s) => s.archived && s.updatedAt < deadline);
      for (const s of list) {
        try {
          await useChatStore.getState().deleteSession(s.id);
          deleted += 1;
        } catch {
          // deleteSession 内部已落 rlog；这里继续删除剩余项，最后统一汇总失败。
        }
      }
      const failed = list.length - deleted;
      setCleanupResult({ deleted, failed });
      if (failed === 0) {
        setPreview(false);
        setConfirmOpen(false);
      } else {
        // 保留弹窗展示失败明细；标题数量同步为剩余可重试项。
        setConfirmCount(failed);
      }
    } finally {
      setCleaning(false);
    }
  };

  return (
    <>
      {createPortal(
        <div className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
          {/* 固定 80vh 高（不用 max-h）——搜索/过滤时结果数变化不再引起弹窗高度跳动；
              列表区 flex-1 吸收剩余空间自行滚动。
              编辑/输入类弹窗：遮罩不挂 click-outside，只有关闭按钮 / Esc 可关。 */}
          <div
            className={`flex h-[80vh] w-[600px] flex-col overflow-hidden rounded-[24px] border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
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
                          setCleanupResult(null);
                          if (cleanupOpen) setPreview(false);
                        }}
                        className={`rounded-md p-1 transition hover:bg-bg-hover ${cleanupOpen ? 'text-accent' : 'text-ink-faint hover:text-ink'}`}
                      >
                        <CalendarX2 size={15} />
                      </button>
                    </Tip>
                  </>
                )}
                <button
                  onClick={closeModal}
                  disabled={cleaning}
                  className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:opacity-40"
                >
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
                    placeholder={preview ? t('archivedCleanupSearch') : t('searchPlaceholder')}
                    className="min-w-0 flex-1 bg-transparent text-ui text-ink outline-none placeholder:text-ink-soft"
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
                <div className="flex items-baseline gap-1.5 px-5 pb-1 text-[11.5px] text-ink-soft">
                  <span className="shrink-0 leading-[24px]">{t('archivedCleanupPrefix')}</span>
                  <input
                    type="number"
                    min={1}
                    value={days}
                    onChange={(e) => {
                      setDays(Math.max(1, Math.floor(Number(e.target.value)) || 30));
                      setCleanupResult(null);
                    }}
                    className="h-[24px] w-14 shrink-0 self-center rounded-md border border-line bg-bg-input px-1.5 text-center text-[11.5px] tabular-nums leading-none text-ink outline-none"
                  />
                  <span className="shrink-0 leading-[24px]">{t('archivedCleanupSuffix')}</span>
                  <span className="min-w-0 flex-1 truncate text-right leading-[24px] text-ink-faint">
                    {cleanupResult !== null
                      ? t('archivedCleanupDone', { n: cleanupResult.deleted })
                      : t('archivedCleanupMatch', { n: matchCount })}
                  </span>
                  {cleanupResult === null && matchCount > 0 && (
                    <button
                      onClick={openConfirm}
                      disabled={cleaning}
                      className="flex h-[24px] shrink-0 items-center gap-1 self-center rounded-md px-1.5 py-1 text-[11px] text-ink-faint transition hover:bg-bg-active hover:text-err disabled:opacity-50"
                    >
                      <Trash2 size={14} />
                      <span>{t('archivedCleanupRun')}</span>
                    </button>
                  )}
                </div>
                {cleanupResult?.failed ? (
                  <div className="flex items-center gap-2 px-5 pb-2">
                    <span className="min-w-0 flex-1 truncate text-[11px] leading-4 text-err">
                      {t('archivedCleanupFailedPartial', { deleted: cleanupResult.deleted, failed: cleanupResult.failed })}
                    </span>
                    <button
                      onClick={openConfirm}
                      disabled={cleaning || matchCount === 0}
                      className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-err transition hover:bg-bg-active disabled:opacity-50"
                    >
                      {t('archivedCleanupRetry', { n: matchCount })}
                    </button>
                  </div>
                ) : cleanupResult === null && matchCount > 0 && !preview && !cleaning ? (
                  <div className="px-5 pb-2">
                    <button
                      onClick={() => setPreview(true)}
                      className="flex h-[24px] items-center gap-1.5 rounded-md px-1.5 text-[11.5px] text-accent transition hover:bg-bg-hover"
                    >
                      <Eye size={13} />
                      {t('archivedCleanupPreview', { n: matchCount })}
                    </button>
                  </div>
                ) : null}
              </CollapsibleGroup>
            )}

            {archived.length > 0 && preview && (
              <div className="mx-5 mb-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <CalendarX2 size={13} className="shrink-0 text-warn" />
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-warn">
                    {matchCount > 0
                      ? t('archivedCleanupPreviewTitle', { n: matchCount })
                      : t('archivedCleanupPreviewEmpty', { n: days })}
                  </span>
                  <button
                    onClick={() => setPreview(false)}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-warn transition hover:bg-bg-hover hover:text-ink"
                  >
                    {t('archivedCleanupPreviewExit')}
                  </button>
                </div>
                {matchCount > 0 && (
                  <>
                    <div className="mt-1 text-[11px] leading-4 text-ink-soft">
                      {t('archivedCleanupCutoff', { cutoff: formatCutoff(cutoff) })}
                    </div>
                    {q && filtered.length !== matchCount && (
                      <div className="mt-0.5 text-[11px] leading-4 text-ink-soft">
                        {t('archivedCleanupPreviewFiltered', { shown: filtered.length, total: matchCount })}
                      </div>
                    )}
                    <div className="mt-1 text-[11px] leading-4 text-ink-faint">
                      {t('archivedCleanupScope', { n: matchCount })}
                    </div>
                  </>
                )}
              </div>
            )}

            <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
              {archived.length === 0 ? (
                <div className="flex h-full items-center justify-center text-ui text-ink-faint">{t('archivedEmpty')}</div>
              ) : preview && cleanupMatches.length === 0 ? (
                <div className="flex h-full items-center justify-center text-ui text-ink-faint">
                  {t('archivedCleanupPreviewEmpty', { n: days })}
                </div>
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
                      onOpen={closeModal}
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
                      onOpen={closeModal}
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
                      onOpen={closeModal}
                    />
                  )}
                </>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
      {confirmTransition.mounted &&
        createPortal(
          <div className={`fixed inset-0 z-50 flex items-center justify-center bg-black/40 ${confirmTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
            <div
              className={`w-[420px] overflow-hidden rounded-[24px] border border-line bg-bg shadow-2xl ${confirmTransition.stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
            >
              <div className="flex items-start gap-3 px-5 pt-4">
                <span className="mt-0.5 shrink-0 rounded-lg bg-err/15 p-1.5 text-err">
                  <Trash2 size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold text-ink">
                    {t('archivedCleanupConfirmTitle', { n: confirmCount })}
                  </div>
                  <div className="mt-1 text-[11.5px] leading-5 text-ink-soft">{t('archivedCleanupConfirmBody')}</div>
                  {cleanupResult?.failed ? (
                    <div className="mt-2 text-[11px] leading-4 text-err">
                      {t('archivedCleanupFailedPartial', { deleted: cleanupResult.deleted, failed: cleanupResult.failed })}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 px-5 pb-4 pt-4">
                {cleaning ? (
                  <span className="flex items-center gap-1.5 text-[11px] text-ink-soft">
                    <BrandSpinner size={13} />
                    <span>{t('deleting')}</span>
                  </span>
                ) : cleanupResult?.failed ? (
                  <>
                    <button
                      onClick={() => setConfirmOpen(false)}
                      className="rounded-full px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('archivedCleanupCancel')}
                    </button>
                    <button
                      onClick={() => void runCleanup()}
                      className="rounded-full bg-err px-3.5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                    >
                      {t('archivedCleanupRetry', { n: matchCount })}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      onClick={() => setConfirmOpen(false)}
                      className="rounded-full px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('archivedCleanupCancel')}
                    </button>
                    <button
                      onClick={() => void runCleanup()}
                      className="rounded-full bg-err px-3.5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                    >
                      {t('archivedCleanupConfirmRun')}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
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

function formatCutoff(ts: number): string {
  const lang = useChatStore.getState().settings?.language ?? 'zh';
  return new Date(ts).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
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
