/**
 * SessionWorkspaceDialog — 会话工作区管理弹窗。
 *
 * 由 ChatView 标题栏「⋯」菜单进入：
 * - add：搜索/多选已有项目，或浏览文件夹添加（浏览项显式展示在列表顶部）
 * - manage：当前目录列表，切换 active、移除项目、继续添加
 *
 * 所有操作只影响当前会话；同集合已有工作区自动复用绑定。
 */

import { useLayoutEffect, useMemo, useState } from 'react';
import { useEscClose } from '../../hooks/useEscClose';
import ColumnOverlay from '../ColumnOverlay';
import { COLUMN_DIALOG_WIDTH } from '../DialogFrame';
import { Check, ChevronLeft, Folder, FolderPlus, Layers, Search, X } from 'lucide-react';
import { FolderBrowserModal } from '../FolderBrowserModal';
import { baseName } from '@shared/format';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useT } from '../../i18n';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { sessionProjectKey, sessionWorkspaceRoots } from '../../workspaceContext';
import { BrandHero, BrandSpinner } from '../brand';
import { Tip } from '../Tip';

const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 隔离会话的检出路径换回源仓库路径展示（userData\worktrees\…\cs-MMDD-xxxx 检出
 *  目录名对用户无意义）；直通目录（非 git，未隔离）不在 entries 内，原样返回。 */
const sourceOf = (meta: SessionMeta, root: string): string =>
  meta.worktree?.entries.find((e) => normPath(e.path) === normPath(root))?.sourceRepo ?? root;

type View = 'add' | 'manage';

interface Props {
  sessionId: string;
  meta: SessionMeta;
  workspace: WorkspaceInfo | undefined;
  open: boolean;
  initialView?: View;
  onClose: () => void;
}

export default function SessionWorkspaceDialog({
  sessionId,
  meta,
  workspace,
  open,
  initialView = 'add',
  onClose,
}: Props): JSX.Element | null {
  const t = useT();
  const sessions = useChatStore((s) => s.sessions);
  useEscClose(open, onClose);
  const settings = useChatStore((s) => s.settings);
  const dispatching = useChatStore((s) => !!(s.sending[sessionId] || s.dispatching[sessionId]));
  const sessionWorkspaceUpdate = useChatStore((s) => s.sessionWorkspaceUpdate);

  const roots = sessionWorkspaceRoots(meta, workspace);
  const busyReason: 'starting' | 'running' | 'awaiting' | null =
    meta.status === 'starting'
      ? 'starting'
      : meta.status === 'running'
        ? 'running'
        : meta.status === 'awaiting'
          ? 'awaiting'
          : dispatching
            ? 'starting'
            : null;
  const busy = busyReason !== null;
  const busyTitle =
    busyReason === 'starting'
      ? t('slotBusyStarting')
      : busyReason === 'awaiting'
        ? t('slotBusyAwaiting')
        : busyReason === 'running'
          ? t('slotBusy')
          : undefined;

  const [view, setView] = useState<View>(initialView);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState<{ members: string[] } | null>(null);
  const [ambiguityFrom, setAmbiguityFrom] = useState<View>('add');
  const [ambiguous, setAmbiguous] = useState<WorkspaceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const [browserModalOpen, setBrowserModalOpen] = useState(false);
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);

  useLayoutEffect(() => {
    if (!open) return;
    setView(initialView);
    setQuery('');
    setSelected([]);
    setPending(null);
    setAmbiguous(null);
    setAmbiguityFrom(initialView);
    setError(null);
  }, [open, initialView]);

  const candidates = useMemo(() => {
    const existing = new Set(roots.map(normPath));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const m of sessions) {
      // 候选按项目分组键推导：worktree 会话贡献源仓库根而非检出目录。
      const key = m.chatMode === 'work' ? sessionProjectKey(m) : '';
      if (key && !m.archived && !m.raceId && !m.sidechat && !existing.has(normPath(key)) && !seen.has(normPath(key))) {
        seen.add(normPath(key));
        out.push(key);
      }
    }
    for (const w of settings?.workspaces ?? []) {
      for (const f of w.folders) {
        if (!existing.has(normPath(f)) && !seen.has(normPath(f))) {
          seen.add(normPath(f));
          out.push(f);
        }
      }
    }
    return out.sort((a, b) => baseName(a).localeCompare(baseName(b)));
  }, [roots, sessions, settings?.workspaces]);

  const filteredCandidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((p) => baseName(p).toLowerCase().includes(q) || p.toLowerCase().includes(q));
  }, [candidates, query]);

  /** 浏览添加但不在候选列表里的项目 — 永远显示在 add 列表顶部。 */
  const browsedSelected = useMemo(
    () => selected.filter((p) => !candidates.some((c) => normPath(c) === normPath(p))),
    [candidates, selected],
  );

  if (!mounted) return null;

  const applyMembers = async (
    members: string[] | undefined,
    workspaceId: string | undefined,
    activeCwd?: string,
  ): Promise<void> => {
    setActing(true);
    setError(null);
    try {
      const res = await sessionWorkspaceUpdate(sessionId, members, { workspaceId, activeCwd });
      if (res?.deferred) {
        onClose();
        return;
      }
      if (res?.ambiguous) {
        setAmbiguityFrom(view);
        setAmbiguous(res.ambiguous);
        return;
      }
      setPending(null);
      setAmbiguous(null);
      if (members) {
        setSelected([]);
        setQuery('');
        setView('manage');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setActing(false);
    }
  };

  const addBrowsedFolders = (dirs: string[]): void => {
    const valid = dirs.filter((dir) => !roots.some((r) => normPath(r) === normPath(dir)));
    if (!valid.length) return;
    setSelected((prev) => {
      const next = [...prev];
      for (const d of valid) {
        if (!next.some((p) => normPath(p) === normPath(d))) next.push(d);
      }
      return next;
    });
  };

  const browse = async (): Promise<void> => {
    const mode = settings?.folderPickerMode ?? 'builtin';
    if (mode === 'native') {
      const dir = await window.cyberslots.dialogPickFolder();
      if (dir) addBrowsedFolders([dir]);
    } else {
      setBrowserModalOpen(true);
    }
  };

  const toggleSelected = (path: string): void => {
    setSelected((prev) => (prev.some((p) => normPath(p) === normPath(path)) ? prev.filter((p) => normPath(p) !== normPath(path)) : [...prev, path]));
  };

  const removeRoot = (root: string): void => {
    if (busy || roots.length <= 1) return;
    const members = roots.filter((r) => normPath(r) !== normPath(root));
    setPending({ members });
    void applyMembers(members, undefined);
  };

  const switchActive = (root: string): void => {
    if (busy || normPath(root) === normPath(meta.cwd)) return;
    void applyMembers(undefined, undefined, root);
  };

  const pickAmbiguous = (ws: WorkspaceInfo): void => {
    if (!pending) return;
    void applyMembers(pending.members, ws.id);
  };

  const submitAdd = (): void => {
    if (!selected.length || acting) return;
    const members = [...roots, ...selected.filter((p) => !roots.some((r) => normPath(r) === normPath(p)))];
    setPending({ members });
    void applyMembers(members, undefined);
  };

  const backdropCls = stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in';
  const modalCls = stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in';

  // 操作/编辑类弹窗：点击空白处不关闭（防误触丢失已选文件夹与搜索草稿）；仅 Esc / 关闭按钮可关
  return (
    <>
      <ColumnOverlay z="z-40" className={`flex items-center justify-center bg-transparent ${backdropCls}`}>
      <div
        className={`flex ${COLUMN_DIALOG_WIDTH} flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${modalCls}`}
        style={{ height: 'min(78vh, 720px)' }}
      >
        {/* header */}
        <div className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          {view === 'manage' && roots.length > 1 ? <Layers size={15} className="shrink-0 text-accent" /> : <FolderPlus size={15} className="shrink-0 text-accent" />}
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">
            {ambiguous ? t('slotAmbiguousTitle') : view === 'manage' ? t('slotManageTitle') : t('slotAddTitle')}
          </span>
          <button onClick={onClose} aria-label={t('close')} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95">
            <X size={16} />
          </button>
        </div>

        {error && <div className="mx-4 mt-2 rounded-lg bg-err/10 px-3 py-1.5 text-[11.5px] text-err">{error}</div>}

        {/* 内容区包一层 relative：会话忙时整面盖老虎机等待幕（替代原先左下角的小字提示） */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        {ambiguous ? (
          <>
            <div className="px-5 pt-3 text-[11.5px] text-ink-faint">{t('slotAmbiguousHint')}</div>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
              {ambiguous.map((ws) => (
                <button
                  key={ws.id}
                  disabled={acting}
                  onClick={() => pickAmbiguous(ws)}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-bg-hover disabled:opacity-50"
                >
                  <Layers size={14} className="shrink-0 text-ink-soft" />
                  <span className="min-w-0 flex-1 truncate text-ui text-ink">{ws.name}</span>
                  <span className="shrink-0 text-[10.5px] text-ink-faint">×{ws.folders.length}</span>
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between border-t border-line px-4 py-2.5">
              <button
                onClick={() => {
                  setAmbiguous(null);
                  setPending(null);
                }}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
              >
                <ChevronLeft size={13} />
                {t('back')}
              </button>
              <span className="text-[10.5px] text-ink-faint">{t('slotAmbiguousKeep')}</span>
            </div>
          </>
        ) : view === 'add' ? (
          <>
            <div className="flex items-center gap-1.5 px-5 pb-1 pt-3">
              <div className="relative flex flex-1 items-center">
                <Search size={12} className="pointer-events-none absolute left-2 text-ink-faint" />
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('slotSearchProjects')}
                  className="h-8 w-full rounded-lg border border-line bg-bg-input px-6 text-[12.5px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
                />
                {query && (
                  <button onClick={() => setQuery('')} className="absolute right-1.5 rounded p-0.5 text-ink-faint hover:text-ink">
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
              {browsedSelected.length === 0 && filteredCandidates.length === 0 ? (
                <button onClick={() => void browse()} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-3 text-left text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink">
                  <FolderPlus size={14} />
                  {t('slotNoProjects')}
                </button>
              ) : (
                <>
                  {/* 列表之外、从「浏览文件夹」加进来的项目：显式展示，防只靠按钮数字猜。 */}
                  {browsedSelected.map((path) => (
                    <div
                      key={path}
                      className="mb-0.5 flex items-center gap-2.5 rounded-lg bg-accent/10 px-2.5 py-1.5 text-left"
                    >
                      <button onClick={() => toggleSelected(path)} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                        <span className="flex size-4 shrink-0 items-center justify-center rounded border border-accent bg-accent text-bg">
                          <Check size={11} />
                        </span>
                        <FolderPlus size={14} className="shrink-0 text-accent" />
                        <span className="min-w-0 flex-1 truncate text-ui text-ink">{baseName(path)}</span>
                        <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-[9.5px] text-accent">{t('slotBrowsedAdded')}</span>
                      </button>
                      <Tip content={path} side="top">
                        <span className="max-w-32 shrink-0 truncate font-mono text-[10px] text-ink-faint">{path}</span>
                      </Tip>
                      <button onClick={() => toggleSelected(path)} className="shrink-0 rounded p-0.5 text-ink-faint hover:bg-bg-hover hover:text-ink">
                        <X size={12} />
                      </button>
                    </div>
                  ))}

                  {filteredCandidates.map((path) => {
                    const checked = selected.some((p) => normPath(p) === normPath(path));
                    return (
                      <button
                        key={path}
                        onClick={() => toggleSelected(path)}
                        className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition ${checked ? 'bg-accent/10' : 'hover:bg-bg-hover'}`}
                      >
                        <span className={`flex size-4 shrink-0 items-center justify-center rounded border ${checked ? 'border-accent bg-accent text-bg' : 'border-line text-transparent'}`}>
                          <Check size={11} />
                        </span>
                        <Folder size={14} className="shrink-0 text-ink-soft" />
                        <span className="min-w-0 flex-1 truncate text-ui text-ink">{baseName(path)}</span>
                        <span className="max-w-[42%] shrink-0 truncate font-mono text-[10px] text-ink-faint">{path}</span>
                      </button>
                    );
                  })}
                </>
              )}
            </div>

            <div className="flex items-center gap-2 border-t border-line px-4 py-2.5">
              <button
                onClick={() => void browse()}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <FolderPlus size={13} />
                {t('slotBrowse')}
              </button>
              <div className="flex-1" />
              {roots.length > 1 && (
                <button onClick={() => setView('manage')} className="rounded-lg px-2.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
                  {t('slotBackToManage')}
                </button>
              )}
              <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
                {t('cancel')}
              </button>
              <button
                disabled={selected.length === 0 || acting}
                onClick={submitAdd}
                className="flex items-center gap-1.5 rounded-lg bg-ink px-3.5 py-1.5 text-ui font-medium text-bg transition hover:opacity-85 disabled:opacity-40"
              >
                {acting && <BrandSpinner size={11} color="var(--bg)" />}
                {t('slotAddSelected', { n: selected.length })}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="px-5 pb-1 pt-3 text-[11px] text-ink-faint">
              <span>{t('slotManageHint')}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
              {roots.map((root) => {
                const active = normPath(root) === normPath(meta.cwd);
                const removable = roots.length > 1;
                const src = sourceOf(meta, root);
                return (
                  <div
                    key={root}
                    className={`group flex items-center gap-1 rounded-lg px-1.5 py-1 transition ${active ? 'bg-accent/10' : 'hover:bg-bg-hover'}`}
                  >
                    <Tip content={`${src}${active ? ` · ${t('slotActive')}` : ''}`} side="top">
                      <button
                        disabled={busy}
                        onClick={() => switchActive(root)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-1 py-1 text-left disabled:opacity-50"
                      >
                        <span className={`flex size-4 shrink-0 items-center justify-center rounded-full border ${active ? 'border-accent' : 'border-line'}`}>
                          {active && <span className="size-2 rounded-full bg-accent" />}
                        </span>
                        <Folder size={14} className={`shrink-0 ${active ? 'text-accent' : 'text-ink-soft'}`} />
                        <span className="min-w-0 flex-1 truncate text-ui text-ink">{baseName(src)}</span>
                        <span className="max-w-40 shrink-0 truncate font-mono text-[10px] text-ink-faint">{src}</span>
                        {active ? (
                          <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[9.5px] font-medium text-accent">{t('slotActive')}</span>
                        ) : (
                          <span className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] text-ink-faint opacity-0 transition group-hover:opacity-100">
                            {t('slotSetActive')}
                          </span>
                        )}
                      </button>
                    </Tip>
                    {removable && (
                      <Tip content={t('slotRemove')} side="top">
                        <button
                          disabled={busy}
                          onClick={() => removeRoot(root)}
                          className="flex size-6 shrink-0 items-center justify-center rounded text-ink-faint opacity-0 transition hover:bg-err/10 hover:text-err group-hover:opacity-100 disabled:opacity-0"
                        >
                          <X size={13} />
                        </button>
                      </Tip>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center gap-2 border-t border-line px-4 py-2.5">
              <button
                disabled={busy}
                onClick={() => setView('add')}
                className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
              >
                <FolderPlus size={13} />
                {t('slotAddFromManage')}
              </button>
              <div className="flex-1" />
              <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
                {t('close')}
              </button>
            </div>
          </>
        )}

          {/* 会话忙（启动中/执行中/等待操作）：弹窗中央老虎机拉霸仪式 + 说明文字 */}
          {busy && (
            <div className="overlay-fade-in absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-bg/85">
              <BrandHero size={56} />
              <span className="px-8 text-center text-ui text-ink-soft">{busyTitle}</span>
            </div>
          )}
        </div>
      </div>
    </ColumnOverlay>
    <FolderBrowserModal
      open={browserModalOpen}
      onClose={() => setBrowserModalOpen(false)}
      onPick={addBrowsedFolders}
      title={t('slotBrowse')}
    />
  </>
  );
}
