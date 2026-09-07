/**
 * NewSessionView — landing pane: pick engine (kimi / codex / opencode / omp),
 * then Chat (no workspace) or Work (bound to a project folder).
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Folder, FolderGit2, FolderOpen, MessageCircle, Layers, TriangleAlert } from 'lucide-react';

import type { EngineId, WorkspaceInfo } from '@shared/types';
import type { WorktreeInspectResult } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { engineHintTooltip, enginePseudoWsKey, useT } from '../i18n';
import { pathKey, sessionProjectKey } from '../workspaceContext';
import { rlog } from '../log/logger';
import WorkspaceDialog from './WorkspaceDialog';
import { FolderBrowserModal } from './FolderBrowserModal';
import WorktreeToggle from './WorktreeToggle';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { BrandHero, BrandSpinner } from './brand';
import { Tip } from './Tip';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
// 方案B：Projects/Workspaces 独立限高，超出后用内部滚动，避免把顶部引擎选择器顶出视口。
const PROJECTS_MAX_HEIGHT = 148;
const WORKSPACES_MAX_HEIGHT = 252;

/** Derive unique project directories from sessions (same logic as sidebar groupSessions). */
function useProjects(): Array<{ cwd: string; name: string }> {
  const sessions = useChatStore((s) => s.sessions);
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  return useMemo(() => {
    const wsIds = new Set(workspaces.map((w) => w.id));
    // 分组键与侧栏 groupSessions 同源：worktree 会话归源仓库主工作区根
    // （pathKey 归一化表示差），不另立「worktree 检出目录」小块；
    // 点该小块创建的是源仓库里的普通会话。
    const byKey = new Map<string, { cwd: string; latest: number }>();
    for (const s of sessions) {
      if (s.raceId || s.sidechat) continue;
      if (s.chatMode !== 'work') continue;
      if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
      const raw = sessionProjectKey(s);
      const k = pathKey(raw);
      const slot = byKey.get(k) ?? { cwd: raw, latest: 0 };
      slot.latest = Math.max(slot.latest, s.updatedAt);
      byKey.set(k, slot);
    }
    return [...byKey.values()]
      .sort((a, b) => b.latest - a.latest)
      .map((v) => {
        const clean = v.cwd.replace(/[\\/]+$/, '');
        return { cwd: v.cwd, name: clean.split(/[\\/]/).pop() || clean };
      });
  }, [sessions, workspaces]);
}

export default function NewSessionView(): JSX.Element {
  const t = useT();
  const createSession = useChatStore((s) => s.createSession);
  const addWorkspace = useChatStore((s) => s.addWorkspace);
  const settings = useChatStore((s) => s.settings);
  const creating = useChatStore((s) => s.creating);
  const creatingEngine = useChatStore((s) => s.creatingEngine);
  const creatingWorktree = useChatStore((s) => s.creatingWorktree);
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const availability = useChatStore((s) => s.engineAvailability);
  // 列表顺序跟随设置 engineOrder；默认选中排序首位引擎。
  const engineOrder = useEngineOrder();
  const [engine, setEngine] = useState<EngineId>(engineOrder[0] ?? 'codex');
  const [error, setError] = useState<string | null>(null);
  const [wsDialogOpen, setWsDialogOpen] = useState(false);
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);
  // 纯聊天卡不涉及目录，仍然一键直建。
  const [target, setTarget] = useState<{ cwd: string; workspaceId?: string; label: string } | null>(null);
  const [worktreeOn, setWorktreeOn] = useState(false);
  const [wtInspect, setWtInspect] = useState<WorktreeInspectResult | null>(null);
  const wtNonce = useRef(0);
  // 滑动高亮胶囊：测量选中按钮在容器内的位置，用 transform/宽度过渡实现平移而非瞬移。
  const tabRefs = useRef<Partial<Record<EngineId, HTMLButtonElement | null>>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = tabRefs.current[engine];
    if (!el) return;
    setPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [engine, availability, engineOrder]);

  // 探测结果到达后，若当前选中引擎未安装 → 自动切到首个可用引擎，
  // 避免默认选中一个置灰项导致建会话必败。
  useEffect(() => {
    if (!availability || availability[engine]) return;
    const first = engineOrder.find((id) => availability[id]);
    if (first) setEngine(first);
  }, [availability, engine, engineOrder]);

  /** 选定创建目标：重置 worktree 开关并按目标做 git 可用性预查（nonce 防陈旧回包）。 */
  const selectTarget = (next: { cwd: string; workspaceId?: string; label: string } | null): void => {
    const nonce = ++wtNonce.current;
    setTarget(next);
    setWorktreeOn(false);
    setWtInspect(null);
    setError(null);
    if (!next) return;
    window.cyberslots
      .worktreeInspect({ cwd: next.cwd || undefined, workspaceId: next.workspaceId })
      .then((r) => {
        if (wtNonce.current === nonce) setWtInspect(r);
      })
      .catch((err) => {
        rlog.error('chat', 'worktreeInspect ipc failed', { cwd: next.cwd, workspaceId: next.workspaceId }, err);
        if (wtNonce.current === nonce) setWtInspect({ available: false, nonGitFolders: [] });
      });
  };

  /** 再点一次已选中的目标 = 取消选定。 */
  const toggleTarget = (next: { cwd: string; workspaceId?: string; label: string }): void => {
    if (target && target.cwd === next.cwd && target.workspaceId === next.workspaceId) selectTarget(null);
    else selectTarget(next);
  };

  const start = async (cwd: string, workspaceId?: string, worktree?: boolean): Promise<void> => {
    setError(null);
    try {
      await createSession({
        engine,
        cwd,
        workspaceId,
        ...(worktree ? { worktree: { mode: 'new' as const } } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickedFolders = async (picked: string[]): Promise<void> => {
    if (!picked.length) return;
    if (picked.length === 1) {
      const folder = picked[0]!;
      selectTarget({ cwd: folder, label: folder.split(/[\\/]/).filter(Boolean).pop() ?? folder });
    } else {
      const wsName = picked.map((f) => f.split(/[\\/]/).filter(Boolean).pop() ?? f).join(' + ');
      const ws = await addWorkspace(wsName, picked);
      selectTarget({ cwd: picked[0]!, workspaceId: ws.id, label: ws.name });
    }
  };

  const pickFolder = async (): Promise<void> => {
    const mode = settings?.folderPickerMode ?? 'builtin';
    if (mode === 'native') {
      const folder = await window.cyberslots.dialogPickFolder();
      if (folder) selectTarget({ cwd: folder, label: folder.split(/[\\/]/).filter(Boolean).pop() ?? folder });
    } else {
      setFolderBrowserOpen(true);
    }
  };

  const projects = useProjects();
  // 全引擎未装（04-48）：跳过了首启引导的用户在落地页仍有常驻出口 ——
  // 探测未返回（null）不算，避免探测慢时误报。
  const allMissing = !!availability && !engineOrder.some((id) => availability[id]);

  return (
    <div className="view-enter flex h-full flex-col items-center justify-center gap-4 px-8">
      {/* 全引擎未装兜底横幅（04-48）：唤起欢迎层的 EngineReadyPanel 看安装指引。 */}
      {allMissing && (
        <div className="flex w-full max-w-[520px] items-center gap-2.5 rounded-xl border border-warn/40 bg-warn/10 px-4 py-2.5">
          <TriangleAlert size={15} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1 text-ui text-ink-soft">{t('onboardingAllMissingBanner')}</span>
          <button
            onClick={() => useChatStore.setState({ onboardingOpen: true })}
            className="shrink-0 rounded-lg border border-warn/50 px-3 py-1 text-[11.5px] font-medium text-warn transition hover:bg-warn/10"
          >
            {t('onboardingAllMissingAction')}
          </button>
        </div>
      )}
      <div className="flex flex-col items-center gap-1">
        <BrandHero size={56} />
        <h1 className="text-lg font-semibold">{t('newSessionTitle')}</h1>
      </div>

      <div className="relative flex items-center gap-1 rounded-full border border-line/70 bg-bg-panel p-1">
        {/* 滑动高亮胶囊：跟随选中项平移，替代逐按钮背景的瞬移切换 */}
        {pill && (
          <div
            className="pointer-events-none absolute rounded-full bg-bg shadow-sm transition-all duration-300 ease-out"
            style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height }}
          />
        )}
        {engineOrder.map((id) => {
          // 未安装置灰展示（可见不可选）；尚未探测（null）时不置灰。
          const unavailable = availability ? !availability[id] : false;
          const tipText = unavailable ? `${engineHintTooltip(t, id)}${t('engineNotDetectedSuffix')}` : engineHintTooltip(t, id);
          return (
            <Tip key={id} content={tipText}>
              <button
                ref={(el) => { tabRefs.current[id] = el; }}
                aria-disabled={unavailable}
                onClick={() => {
                  if (!unavailable) setEngine(id);
                }}
                className={`relative flex items-center gap-1.5 rounded-full px-4 py-1.5 text-ui transition ${unavailable
                  ? 'cursor-not-allowed text-ink-faint opacity-40'
                  : engine === id
                    ? 'font-medium text-ink'
                    : 'text-ink-soft hover:text-ink'
                  }`}
              >
                <EngineIcon engine={id} size={14} />
                {/* 隐形加粗占位：预留 font-medium 宽度，选中变粗时不再挤动相邻按钮 */}
                <span className="grid">
                  <span aria-hidden className="invisible whitespace-nowrap font-medium [grid-area:1/1]">{ENGINE_LABELS[id]}</span>
                  <span className="whitespace-nowrap [grid-area:1/1]">{ENGINE_LABELS[id]}</span>
                </span>
              </button>
            </Tip>
          );
        })}
      </div>

      <div className="flex gap-3">
        <button
          disabled={creating}
          onClick={() => void start('')}
          className="flex w-40 flex-col items-center gap-2 rounded-2xl border border-line/70 bg-bg-input px-4 py-5 shadow-sm transition hover:bg-bg-hover hover:shadow-md disabled:opacity-50"
        >
          <MessageCircle size={20} className="text-accent" />
          <div className="text-sm font-medium">Chat</div>
          <div className="text-center text-[11px] leading-4 text-ink-soft">{t('chatCardHint')}</div>
        </button>
        <button
          disabled={creating}
          onClick={() => void pickFolder()}
          className="flex w-40 flex-col items-center gap-2 rounded-2xl border border-line/70 bg-bg-input px-4 py-5 shadow-sm transition hover:bg-bg-hover hover:shadow-md disabled:opacity-50"
        >
          <FolderOpen size={20} className="text-accent" />
          <div className="text-sm font-medium">Project</div>
          <div className="text-center text-[11px] leading-4 text-ink-soft">{t('workCardHint')}</div>
        </button>
        <button
          disabled={creating}
          onClick={() => void setWsDialogOpen(true)}
          className="flex w-40 flex-col items-center gap-2 rounded-2xl border border-line/70 bg-bg-input px-4 py-5 shadow-sm transition hover:bg-bg-hover hover:shadow-md disabled:opacity-50"
        >
          <Layers size={20} className="text-accent" />
          <div className="text-sm font-medium">Workspace</div>
          <div className="text-center text-[11px] leading-4 text-ink-soft">{t('workspaceCardHint')}</div>
        </button>
      </div>

      {/* ---- PROJECTS 九宫格紧凑小块 + WORKSPACES 合并展示 ---- */}
      {(projects.length > 0 || workspaces.length > 0) && (
        <div className="flex w-full max-w-[520px] flex-col gap-3">
          {projects.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">{t('projects')}</div>
              <div
                className="scroll-quiet grid grid-cols-4 gap-1.5 overflow-y-auto overscroll-contain pr-1"
                style={{ maxHeight: PROJECTS_MAX_HEIGHT }}
              >
                {projects.map((p) => {
                  const selected = !!target && !target.workspaceId && target.cwd === p.cwd;
                  return (
                    <Tip key={p.cwd} content={p.cwd}>
                      <button
                        disabled={creating}
                        onClick={() => toggleTarget({ cwd: p.cwd, label: p.name })}
                        className={`truncate rounded-lg border px-3 py-1.5 text-[12px] font-medium transition hover:border-accent/40 hover:bg-bg-hover disabled:opacity-50 ${
                          selected ? 'border-accent/60 bg-bg-active' : 'border-line bg-bg-input'
                        }`}
                      >
                        {p.name}
                      </button>
                    </Tip>
                  );
                })}
              </div>
            </div>
          )}
          {workspaces.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">Workspaces</div>
              <div
                className="scroll-quiet flex flex-col gap-1.5 overflow-y-auto overscroll-contain pr-1"
                style={{ maxHeight: WORKSPACES_MAX_HEIGHT }}
              >
                {workspaces.map((w) => {
                  const selected = target?.workspaceId === w.id;
                  return (
                    <button
                      key={w.id}
                      disabled={creating}
                      onClick={() => toggleTarget({ cwd: '', workspaceId: w.id, label: w.name })}
                      className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left shadow-sm transition hover:bg-bg-hover disabled:opacity-50 ${
                        selected ? 'border-accent/60 bg-bg-active' : 'border-line bg-bg-input'
                      }`}
                    >
                      <FolderGit2 size={14} className="shrink-0 text-accent" />
                      <Tip content={w.name} onlyOverflow>
                        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{w.name}</span>
                      </Tip>
                      {w.folders.length > 1 && <PseudoWorkspaceBadge engine={engine} />}
                      <Tip
                        content={
                          <div className="flex flex-col gap-1 py-0.5 text-[11.5px]">
                            {w.folders.map((f) => {
                              const name = f.split(/[\\/]/).filter(Boolean).pop() ?? f;
                              return (
                                <div key={f} className="flex min-w-0 items-center gap-1.5">
                                  <Folder size={11} className="shrink-0 text-accent" />
                                  <span className="shrink-0 font-medium text-ink">{name}</span>
                                  <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-ink-faint">{f}</span>
                                </div>
                              );
                            })}
                          </div>
                        }
                      >
                        <span className="shrink-0 text-[11px] text-ink-faint">{w.folders.length} {t('folders')}</span>
                      </Tip>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 目标创建条：选定项目/工作区后出现 —— worktree 隔离开关 + 开始。
          再点一次已选中的目标卡/条目 = 取消选定，创建条收起。 */}
      {target && (
        <div className="flex w-full max-w-[520px] flex-col gap-1.5 rounded-xl border border-line bg-bg-panel px-4 py-2.5">
          <div className="flex items-center gap-3">
            <Tip content={t('worktreeCreateIn', { name: target.label })} onlyOverflow>
              <span className="min-w-0 flex-1 truncate text-ui text-ink">{t('worktreeCreateIn', { name: target.label })}</span>
            </Tip>
            <WorktreeToggle
              checked={worktreeOn}
              onChange={setWorktreeOn}
              available={wtInspect?.available ?? false}
              checking={wtInspect === null}
              nonGitFolders={wtInspect?.nonGitFolders}
              totalFolders={target.workspaceId ? (workspaces.find((w) => w.id === target.workspaceId)?.folders.length ?? 1) : 1}
            />
            <button
              disabled={creating || (worktreeOn && wtInspect?.available !== true)}
              onClick={() => void start(target.cwd, target.workspaceId, worktreeOn && wtInspect?.available === true)}
              className="flex shrink-0 items-center justify-center rounded-full bg-accent px-4 py-1 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {creating ? <BrandSpinner size={13} /> : t('worktreeCreateStart')}
            </button>
          </div>
        </div>
      )}

      {creating && (
        <div className="flex items-center gap-2 text-ui text-ink-soft">
          <BrandSpinner size={14} />{' '}
          {creatingWorktree
            ? t('worktreePreparing')
            : `${t('startingEngine')} ${ENGINE_LABELS[creatingEngine ?? engine]} …`}
        </div>
      )}
      {error && <div className="max-w-lg rounded-lg bg-err/10 px-4 py-2 text-ui text-err">{error}</div>}

      {/* Workspace 卡：新建多目录工作区后选定它，经创建条开会话 */}
      <WorkspaceDialog
        open={wsDialogOpen}
        onClose={() => setWsDialogOpen(false)}
        onCreated={(ws) => {
          setWsDialogOpen(false);
          selectTarget({ cwd: '', workspaceId: ws.id, label: ws.name });
        }}
      />

      <FolderBrowserModal
        open={folderBrowserOpen}
        onClose={() => setFolderBrowserOpen(false)}
        onPick={(folders) => void handlePickedFolders(folders)}
      />
    </div>
  );
}
