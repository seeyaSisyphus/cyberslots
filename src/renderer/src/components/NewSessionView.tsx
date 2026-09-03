/**
 * NewSessionView — landing pane: pick engine (kimi / codex / opencode / omp),
 * then Chat (no workspace) or Work (bound to a project folder).
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FolderGit2, FolderOpen, MessageCircle, Layers, TriangleAlert } from 'lucide-react';

import type { EngineId, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { engineHintTooltip, enginePseudoWsKey, useT } from '../i18n';
import WorkspaceDialog from './WorkspaceDialog';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { BrandHero, BrandSpinner } from './brand';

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
    const seen = new Set<string>();
    const latest = new Map<string, number>();
    for (const s of sessions) {
      if (s.raceId || s.sidechat) continue;
      if (s.chatMode !== 'work') continue;
      if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
      seen.add(s.cwd);
      latest.set(s.cwd, Math.max(latest.get(s.cwd) ?? 0, s.updatedAt));
    }
    return [...seen]
      .map((cwd) => ({ cwd, name: cwd.split(/[\\/]/).pop() ?? cwd }))
      .sort((a, b) => (latest.get(b.cwd) ?? 0) - (latest.get(a.cwd) ?? 0));
  }, [sessions, workspaces]);
}

export default function NewSessionView(): JSX.Element {
  const t = useT();
  const createSession = useChatStore((s) => s.createSession);
  const creating = useChatStore((s) => s.creating);
  const creatingEngine = useChatStore((s) => s.creatingEngine);
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const availability = useChatStore((s) => s.engineAvailability);
  // 列表顺序跟随设置 engineOrder；默认选中排序首位引擎。
  const engineOrder = useEngineOrder();
  const [engine, setEngine] = useState<EngineId>(engineOrder[0] ?? 'codex');
  const [error, setError] = useState<string | null>(null);
  const [wsDialogOpen, setWsDialogOpen] = useState(false);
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

  const start = async (cwd: string, workspaceId?: string): Promise<void> => {
    setError(null);
    try {
      await createSession({ engine, cwd, workspaceId });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const pickFolder = async (): Promise<void> => {
    const folder = await window.cyberslots.dialogPickFolder();
    if (folder) await start(folder);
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
        <p className="text-ui text-ink-soft">{t('newSessionHint')}</p>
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
          return (
            <button
              key={id}
              ref={(el) => { tabRefs.current[id] = el; }}
              title={unavailable ? `${engineHintTooltip(t, id)}${t('engineNotDetectedSuffix')}` : engineHintTooltip(t, id)}
              disabled={unavailable}
              onClick={() => setEngine(id)}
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
                {projects.map((p) => (
                  <button
                    key={p.cwd}
                    disabled={creating}
                    title={p.cwd}
                    onClick={() => void start(p.cwd)}
                    className="truncate rounded-lg border border-line bg-bg-input px-3 py-1.5 text-[12px] font-medium transition hover:border-accent/40 hover:bg-bg-hover disabled:opacity-50"
                  >
                    {p.name}
                  </button>
                ))}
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
                {workspaces.map((w) => (
                  <button
                    key={w.id}
                    disabled={creating}
                    title={w.folders.length > 1 && enginePseudoWsKey(engine) ? t(enginePseudoWsKey(engine)!) : undefined}
                    onClick={() => void start('', w.id)}
                    className="flex items-center gap-2.5 rounded-lg border border-line bg-bg-input px-3 py-2 text-left shadow-sm transition hover:bg-bg-hover disabled:opacity-50"
                  >
                    <FolderGit2 size={14} className="shrink-0 text-accent" />
                    <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{w.name}</span>
                    {w.folders.length > 1 && <PseudoWorkspaceBadge engine={engine} />}
                    <span className="shrink-0 text-[11px] text-ink-faint">{w.folders.length} {t('folders')}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {creating && (
        <div className="flex items-center gap-2 text-ui text-ink-soft">
          <BrandSpinner size={14} /> {t('startingEngine')}{' '}
          {ENGINE_LABELS[creatingEngine ?? engine]} …
        </div>
      )}
      {error && <div className="max-w-lg rounded-lg bg-err/10 px-4 py-2 text-ui text-err">{error}</div>}

      {/* Workspace 卡：新建多目录工作区后直接在其中开会话 */}
      <WorkspaceDialog
        open={wsDialogOpen}
        onClose={() => setWsDialogOpen(false)}
        onCreated={(ws) => {
          setWsDialogOpen(false);
          void start('', ws.id);
        }}
      />
    </div>
  );
}
