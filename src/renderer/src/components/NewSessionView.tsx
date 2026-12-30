/**
 * NewSessionView — landing pane: pick engine (kimi / codex / opencode / omp),
 * then Chat (no workspace) or Work (bound to a project folder).
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Flag, Folder, FolderGit2, FolderOpen, GitBranch, MessageCircle, Layers, Smartphone, Sparkles, TriangleAlert, X } from 'lucide-react';
import { useEscClose } from '../hooks/useEscClose';
import { isEditableTarget } from '../shortcuts';

import type { EngineId, PartialEngineMap, WorkspaceInfo } from '@shared/types';
import { ACP_MANIFEST, isCustomAcpEngine } from '@shared/engines';
import { computeFamilyTimestamps, withDerivedFamilyNodes } from '@shared/sessionFamily';
import { deriveProjects } from '@shared/projects';
import {
  dshPresetDisplay,
  dshPresetLabel,
  filterDshPresetsForContext,
  isDshChatOnlyPreset,
  resolveEffectiveDshPreset,
  sanitizeDshPresetForContext,
} from '@shared/dshPresets';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { useChatStore } from '../store/chatStore';
import { selectEnabledCustomAcpProfiles, useCustomAcpStore } from '../store/customAcpStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import { engineHintTooltip, enginePseudoWsKey, useLang, useT } from '../i18n';
import WorkspaceDialog from './WorkspaceDialog';
import { FolderBrowserModal } from './FolderBrowserModal';
import DialogFrame from './DialogFrame';
import { Toggle } from './SettingsPrimitives';
import { EngineIcon, ENGINE_LABELS, PseudoWorkspaceBadge, useEngineOrder } from './EngineIcon';
import { BrandHero, BrandSpinner } from './brand';
import { Tip } from './Tip';
import { useDismissibleFlag } from './onboarding/OnboardingTipBanner';

const EMPTY_WORKSPACES: WorkspaceInfo[] = [];
const WORKTREE_STORAGE_KEY = 'cyberslots:new-session-worktree';
const STARTER_DISMISSED_KEY = 'cyberslots:onboarding-starter-dismissed';
// 方案B：Projects/Workspaces 独立限高，超出后用内部滚动，避免把顶部引擎选择器顶出视口。
const PROJECTS_MAX_HEIGHT = 148;
const WORKSPACES_MAX_HEIGHT = 252;
/** Derive unique project directories from sessions (unified with remote project.list). */
function useProjects(): Array<{ cwd: string; name: string }> {
  const sessions = useChatStore((s) => s.sessions);
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const xagentSignals = useXAgentStore((s) => s.parentSignals);
  return useMemo(() => {
    const familyTimes = computeFamilyTimestamps(
      withDerivedFamilyNodes(sessions, xagentSignals, '__xagent__'),
    );
    return deriveProjects(sessions, workspaces, { familyTimes });
  }, [sessions, workspaces, xagentSignals]);
}

export default function NewSessionView(): JSX.Element {
  const t = useT();
  const lang = useLang();
  const createSession = useChatStore((s) => s.createSession);
  const settings = useChatStore((s) => s.settings);
  const creating = useChatStore((s) => s.creating);
  const creatingEngine = useChatStore((s) => s.creatingEngine);
  const creatingWorktree = useChatStore((s) => s.creatingWorktree);
  const workspaces = useChatStore((s) => s.settings?.workspaces) ?? EMPTY_WORKSPACES;
  const externalProjectTarget = useChatStore((s) => s.externalProjectTarget);
  const setExternalProjectTarget = useChatStore((s) => s.setExternalProjectTarget);
  const availability = useChatStore((s) => s.engineAvailability);
  const sessionsEmpty = useChatStore((s) => s.sessions.length === 0);
  const openSettings = useChatStore((s) => s.openSettings);
  const [starterDismissed, dismissStarter] = useDismissibleFlag(STARTER_DISMISSED_KEY);
  // dsh 模式清单（仅 dsh 选中时用于渲染模式下拉；其余引擎不读）。
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  // 列表顺序跟随设置 engineOrder；默认选中排序首位引擎。
  const engineOrder = useEngineOrder();
  const customAcpSnapshot = useCustomAcpStore((s) => s.snapshot);
  const enabledCustomAcpProfiles = useMemo(
    () => selectEnabledCustomAcpProfiles(customAcpSnapshot),
    [customAcpSnapshot],
  );
  const [engine, setEngine] = useState<EngineId>(engineOrder[0] ?? 'codex');
  const [selectedCustomAcpId, setSelectedCustomAcpId] = useState<string | null>(null);
  const [showAllCustomAcp, setShowAllCustomAcp] = useState(false);
  const isCustomAcpSelected = isCustomAcpEngine(engine);
  const selectedCustomAcpProfile = useMemo(
    () => (selectedCustomAcpId ? enabledCustomAcpProfiles.find((p) => p.id === selectedCustomAcpId) ?? null : null),
    [enabledCustomAcpProfiles, selectedCustomAcpId],
  );
  // dsh 模式：会话级临时覆盖（'' = 跟随设置默认 → dsh 侧默认）。仅 engine==='dsh' 时呈现。
  // 预选外部项目时属于 work 会话，剔除仅限 chat 的预设。
  const [agentPreset, setAgentPreset] = useState<string>('');
  const allowChatPreset = !externalProjectTarget;
  const visibleDshPresets = useMemo(
    () => filterDshPresetsForContext(dshCatalog?.presets, allowChatPreset),
    [dshCatalog?.presets, allowChatPreset],
  );
  // 未配置时的「实际会用什么」：过滤后清单的 isDefault 项（拿不到则回落通用文案）。
  const dshDefaultPreset = visibleDshPresets.find((p) => p.isDefault) ?? visibleDshPresets[0];
  const effectiveAgentPreset = resolveEffectiveDshPreset(visibleDshPresets, agentPreset || undefined) ?? '';
  // 清单到达且用户尚未显式选过 → 落到引擎默认项（用户要求「默认选中默认的选项」）。
  // 用 ref 记住「用户是否手动选过」：手动选过就不再被清单回流覆盖。
  const presetTouched = useRef(false);
  useEffect(() => {
    if (presetTouched.current) return;
    if (!dshDefaultPreset) return;
    setAgentPreset((cur) => (cur === '' ? dshDefaultPreset.id : cur));
  }, [dshDefaultPreset]);
  useEffect(() => {
    if (!allowChatPreset && isDshChatOnlyPreset(agentPreset)) {
      setAgentPreset(dshDefaultPreset?.id ?? '');
    }
  }, [allowChatPreset, agentPreset, dshDefaultPreset]);
  // 模式段的滑动胶囊：与引擎段同机制（测量选中项位置）。
  useLayoutEffect(() => {
    const el = presetRefs.current[effectiveAgentPreset];
    if (!el) {
      setPresetPill(null);
      return;
    }
    setPresetPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [effectiveAgentPreset, visibleDshPresets]);
  const [error, setError] = useState<string | null>(null);
  const [wsDialogOpen, setWsDialogOpen] = useState(false);
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);
  // 常驻隔离 worktree 开关：偏好记录在 localStorage，创建时一步直达。
  const [worktreeOn, setWorktreeOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WORKTREE_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [nonGitConfirm, setNonGitConfirm] = useState<{ cwd: string; workspaceId?: string; label: string } | null>(null);
  const [gitInfo, setGitInfo] = useState<{ isGit: boolean } | null>(null);

  // 预选外部项目时的 Git 仓库异步轻量探测
  useEffect(() => {
    if (!externalProjectTarget?.cwd) {
      setGitInfo(null);
      return;
    }
    let alive = true;
    if (window.cyberslots?.worktreeInspect) {
      window.cyberslots
        .worktreeInspect({ cwd: externalProjectTarget.cwd })
        .then((r) => {
          if (alive) setGitInfo({ isGit: r.available });
        })
        .catch(() => {
          if (alive) setGitInfo({ isGit: false });
        });
    }
    return () => {
      alive = false;
    };
  }, [externalProjectTarget?.cwd]);

  // Esc 键退出预选聚焦态
  useEscClose(!!externalProjectTarget, () => setExternalProjectTarget(null));

  // Enter 键快捷起飞（仅在预选态且未聚焦其他可编辑文本框时触发）
  useEffect(() => {
    if (!externalProjectTarget) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (isEditableTarget(e.target)) return;
        if (creating || nonGitConfirm) return;
        e.preventDefault();
        void start(externalProjectTarget.cwd, undefined, worktreeOn, externalProjectTarget.name);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [externalProjectTarget, creating, nonGitConfirm, worktreeOn, engine, selectedCustomAcpId]);

  const handleWorktreeToggle = (val: boolean): void => {
    setWorktreeOn(val);
    try {
      localStorage.setItem(WORKTREE_STORAGE_KEY, String(val));
    } catch {}
  };
  // 滑动高亮胶囊：测量选中按钮在容器内的位置，用 transform/宽度过渡实现平移而非瞬移。
  const tabRefs = useRef<PartialEngineMap<HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  // dsh 模式段的滑动胶囊（与引擎段同机制：测量选中项在容器内的位置）。
  const presetRefs = useRef<Partial<Record<string, HTMLButtonElement | null>>>({});
  const [presetPill, setPresetPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  // dsh 模式段对齐与高度补偿测量引用
  const engineRowRef = useRef<HTMLDivElement | null>(null);
  const presetContainerRef = useRef<HTMLDivElement | null>(null);
  const dshExtraRef = useRef<HTMLDivElement | null>(null);

  // 模式选择器相对 engineRow 的左偏移量（让其水平中心与 dsh 按钮的水平中心对齐）
  const [presetLeft, setPresetLeft] = useState<number | null>(null);
  // 模式选择器高度（文档流占位用）
  const [presetHeight, setPresetHeight] = useState<number>(34);
  // 引擎行总宽度（保证下级扩展区与之绝对等宽）
  const [engineRowWidth, setEngineRowWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (isCustomAcpEngine(engine)) {
      setPill(null);
      return;
    }
    const el = tabRefs.current[engine];
    if (!el) return;
    setPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [engine, availability, engineOrder]);

  // 测量并对齐模式选择器到 dsh 按钮正下方中心
  useLayoutEffect(() => {
    const engineRow = engineRowRef.current;
    const dshButton = tabRefs.current['dsh'];
    const presetEl = presetContainerRef.current;

    if (dshButton && engineRow) {
      const rowW = engineRow.offsetWidth;
      setEngineRowWidth(rowW);
      const dshCenter = dshButton.offsetLeft + dshButton.offsetWidth / 2;
      const presetW = presetEl?.offsetWidth || 280;
      let left = Math.round(dshCenter - presetW / 2);
      const maxLeft = Math.max(0, rowW - presetW);
      left = Math.max(0, Math.min(left, maxLeft));
      setPresetLeft(left);
      if (presetEl && presetEl.offsetHeight > 0) {
        setPresetHeight(presetEl.offsetHeight);
      }
    }
  }, [engine, dshCatalog, availability, engineOrder]);

  // ResizeObserver + window resize：当窗口大小或内容几何改变时实时重算对齐
  useEffect(() => {
    const update = (): void => {
      const engineRow = engineRowRef.current;
      const dshButton = tabRefs.current['dsh'];
      const presetEl = presetContainerRef.current;
      if (dshButton && engineRow) {
        const rowW = engineRow.offsetWidth;
        setEngineRowWidth(rowW);
        const dshCenter = dshButton.offsetLeft + dshButton.offsetWidth / 2;
        const presetW = presetEl?.offsetWidth || 280;
        let left = Math.round(dshCenter - presetW / 2);
        const maxLeft = Math.max(0, rowW - presetW);
        left = Math.max(0, Math.min(left, maxLeft));
        setPresetLeft(left);
        if (presetEl && presetEl.offsetHeight > 0) {
          setPresetHeight(presetEl.offsetHeight);
        }
      }
    };

    const ro = new ResizeObserver(update);
    if (engineRowRef.current) ro.observe(engineRowRef.current);
    if (presetContainerRef.current) ro.observe(presetContainerRef.current);
    window.addEventListener('resize', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [dshCatalog]);
  // 探测结果到达后，若当前选中引擎未安装或自定义 ACP 配置被禁用/删除 → 自动回落到首个可用目标。
  useEffect(() => {
    if (isCustomAcpEngine(engine)) {
      if (selectedCustomAcpId && enabledCustomAcpProfiles.some((p) => p.id === selectedCustomAcpId)) return;
      if (enabledCustomAcpProfiles[0]) {
        setSelectedCustomAcpId(enabledCustomAcpProfiles[0].id);
        return;
      }
      const firstBuiltin = engineOrder.find((id) => availability?.[id]) ?? engineOrder[0];
      if (firstBuiltin) {
        setEngine(firstBuiltin);
        setSelectedCustomAcpId(null);
      }
      return;
    }
    if (!availability || availability[engine]) return;
    const first = engineOrder.find((id) => availability[id]);
    if (first) {
      setEngine(first);
      return;
    }
    if (enabledCustomAcpProfiles[0]) {
      setEngine(ACP_MANIFEST.id);
      setSelectedCustomAcpId(enabledCustomAcpProfiles[0].id);
    }
  }, [availability, engine, engineOrder, selectedCustomAcpId, enabledCustomAcpProfiles]);

  // 选中 dsh 时按需拉取模式清单（本页是模式下拉的唯一入口，但目录只在
  // 设置页/会话内/赛马面板被拉过 —— 漏这一步则新建页下拉恒空，用户「选不了模式」）。
  // 目录已在则不再拉（loadDshCatalog 内部有 per-generation 缓存与 inflight 去重）。
  const dshRetried = useRef(false);
  useEffect(() => {
    if (!engineSupportsAgentPreset(engine)) {
      dshRetried.current = false;
      return;
    }
    // 已有**成功**目录则不再拉；error 态允许**再试一次**（catch 路径会塞静态兜底，
    // 只看 presets.length 会因兜底非空而永不重试）。用一次性标记封顶：
    // loadDshCatalog 失败时会 set dshCatalog → 本 effect 重跑 → 不封顶就无限循环。
    if (dshCatalog && !dshCatalog.error && (dshCatalog.presets?.length ?? 0) > 0) return;
    if (dshRetried.current) return;
    dshRetried.current = true;
    void loadDshCatalog();
  }, [engine, dshCatalog, loadDshCatalog]);

  const start = async (
    cwd: string,
    workspaceId?: string,
    worktree?: boolean,
    label?: string,
  ): Promise<void> => {
    setError(null);
    const isWorkTarget = Boolean(cwd || workspaceId);
    if (isWorkTarget && engineSupportsAgentPreset(engine) && isDshChatOnlyPreset(effectiveAgentPreset)) {
      setError(t('dshChatOnlyHint'));
      return;
    }
    const effectiveWorktree = Boolean(worktree);
    if (isCustomAcpSelected && !selectedCustomAcpProfile) {
      setError(t('customAcpEmpty'));
      return;
    }
    const nextAgentPreset = engineSupportsAgentPreset(engine)
      ? sanitizeDshPresetForContext(effectiveAgentPreset, !isWorkTarget)
      : undefined;
    try {
      await createSession({
        engine,
        cwd,
        workspaceId,
        ...(isCustomAcpSelected && selectedCustomAcpProfile
          ? { customAcpEngineId: selectedCustomAcpProfile.id }
          : {}),
        // dsh 模式（会话级临时覆盖，不写回设置）：留空则由主进程按
        // engineDefaults.dsh.agentPreset → dsh 侧默认 回退。
        ...(nextAgentPreset ? { agentPreset: nextAgentPreset } : {}),
        ...(effectiveWorktree ? { worktree: { mode: 'new' as const } } : {}),
      });
      setExternalProjectTarget(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (effectiveWorktree && (msg.includes('NOT_GIT') || msg.includes('not a git repository'))) {
        setNonGitConfirm({
          cwd,
          workspaceId,
          label: label || cwd.split(/[\\/]/).filter(Boolean).pop() || cwd,
        });
      } else {
        setError(msg);
      }
    }
  };

  const handlePickedFolders = async (picked: string[]): Promise<void> => {
    if (!picked.length || !picked[0]) return;
    const folder = picked[0];
    const label = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
    void start(folder, undefined, worktreeOn, label);
  };

  const pickFolder = async (): Promise<void> => {
    const mode = settings?.folderPickerMode ?? 'builtin';
    if (mode === 'native') {
      const folder = await window.cyberslots.dialogPickFolder();
      if (folder) {
        const label = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
        void start(folder, undefined, worktreeOn, label);
      }
    } else {
      setFolderBrowserOpen(true);
    }
  };

  const projects = useProjects();
  // 全引擎未装（04-48）：跳过了首启引导的用户在落地页仍有常驻出口 ——
  // 探测未返回（null）不算，避免探测慢时误报；已启用自定义 ACP 时也不算全未装。
  const allMissing =
    !!availability && !engineOrder.some((id) => availability[id]) && enabledCustomAcpProfiles.length === 0;
  const readyEngineCount = useMemo(
    () => (availability ? engineOrder.filter((id) => availability[id]).length : 0),
    [availability, engineOrder],
  );
  // 当前选中的 dsh 模式项：胶囊 Tip 用它显示「名字 + 一句话描述」。清单未到/选中项
  // 不在清单里 → undefined，Tip 回落通用提示（不猜、不空白）。
  const selectedPreset = visibleDshPresets.find((p) => p.id === effectiveAgentPreset);
  const chatOnlySelected = engineSupportsAgentPreset(engine) && isDshChatOnlyPreset(effectiveAgentPreset);

  return (
    <div className="view-enter flex h-full w-full flex-col items-center justify-start overflow-y-auto overscroll-contain scroll-quiet px-8 pt-12 pb-8">
      {/* 内容包装器：顶部 Logo、标题与引擎选择器在视口中绝对锚定（0px 晃动），
          下方所有内容在模式选择器展开时顺畅单向向下推移 */}
      <div className="flex w-full flex-col items-center gap-4">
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

      {/* 引擎行 + dsh 模式行组成一个视觉组：模式段居中对齐 dsh 按钮正下方，
          且向下撑开高度推移下方内容，不向上挤压引擎选择器。 */}
      <div className="flex flex-col items-center gap-1">
        <div
          ref={engineRowRef}
          className="seg-track relative flex items-center gap-1 rounded-full border border-line/70 bg-bg-panel p-1"
        >
          {/* 滑动高亮胶囊：跟随选中项平移，替代逐按钮背景的瞬移切换 */}
          {pill && (
            <div
              className="seg-pill pointer-events-none absolute rounded-full bg-bg shadow-sm transition-all duration-200 ease-spring"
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
                  data-active={engine === id}
                  aria-disabled={unavailable}
                  onClick={() => {
                    if (!unavailable) {
                      setEngine(id);
                      setSelectedCustomAcpId(null);
                    }
                  }}
                  className={`relative flex items-center gap-1.5 rounded-full px-4 py-1.5 text-ui transition ${unavailable
                    ? 'cursor-not-allowed text-ink-faint opacity-40'
                    : engine === id
                      ? 'font-semibold text-ink'
                      : 'text-ink-soft hover:text-ink'
                    }`}
                >
                  <EngineIcon engine={id} size={14} />
                  {/* 隐形加粗占位：预留 font-semibold 宽度，选中变粗时不再挤动相邻按钮 */}
                  <span className="grid">
                    <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">{ENGINE_LABELS[id]}</span>
                    <span className="whitespace-nowrap [grid-area:1/1]">{ENGINE_LABELS[id]}</span>
                  </span>
                </button>
              </Tip>
            );
          })}
        </div>
        {/* 已启用的自定义 ACP 引擎轻量扩展行（超过 4 个自动折叠，遵守 D1/D2 无套娃框） */}
        {enabledCustomAcpProfiles.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1.5">
            {(showAllCustomAcp ? enabledCustomAcpProfiles : enabledCustomAcpProfiles.slice(0, 4)).map((profile) => {
              const active = isCustomAcpSelected && selectedCustomAcpId === profile.id;
              return (
                <Tip key={profile.id} content={profile.command}>
                  <button
                    type="button"
                    data-active={active}
                    onClick={() => {
                      setEngine(ACP_MANIFEST.id);
                      setSelectedCustomAcpId(profile.id);
                    }}
                    className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] transition ${
                      active
                        ? 'bg-bg font-semibold text-ink shadow-sm ring-1 ring-accent/40'
                        : 'bg-bg-panel/80 text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    <EngineIcon engine={ACP_MANIFEST.id} customIcon={profile.icon} size={13} />
                    <span className="max-w-[140px] truncate">{profile.label}</span>
                  </button>
                </Tip>
              );
            })}
            {enabledCustomAcpProfiles.length > 4 && (
              <button
                type="button"
                onClick={() => setShowAllCustomAcp((v) => !v)}
                className="rounded-full bg-bg-panel/60 px-2.5 py-1 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {showAllCustomAcp
                  ? t('close')
                  : t('customAcpMoreProfiles', { n: enabledCustomAcpProfiles.length - 4 })}
              </button>
            )}
          </div>
        )}
        {/* dsh 模式手风琴展开区：采用 CSS Grid 0fr ↔ 1fr 优雅单向向下推移后续内容，
            顶部引擎选择器绝对纹丝不动（0px 晃动）。 */}
        <div
          data-testid="dsh-mode-accordion"
          className={`group-collapse w-full ${engineSupportsAgentPreset(engine) ? 'expanded' : 'pointer-events-none'}`}
        >
          <div className="group-collapse-inner">
            <div
              ref={dshExtraRef}
              className="flex flex-col items-center gap-1 pt-2"
              style={{ width: engineRowWidth ? `${engineRowWidth}px` : '100%' }}
            >
              {visibleDshPresets.length > 0 && (
                <div
                  className="relative w-full"
                  style={{ height: presetHeight ? `${presetHeight}px` : '34px' }}
                >
                  <div
                    ref={presetContainerRef}
                    className="absolute top-0 transition-[left] duration-200 ease-out"
                    style={{
                      left: presetLeft !== null ? `${presetLeft}px` : undefined,
                      ...(presetLeft === null ? { left: '50%', transform: 'translateX(-50%)' } : {}),
                    }}
                  >
                    <Tip
                      content={
                        <div className="space-y-1">
                          <div className="text-ink">
                            {selectedPreset ? dshPresetDisplay(selectedPreset, lang).label : t('agentPresetTip')}
                          </div>
                          {/* dsh 内置四档在 roster 里**没有描述**（只有 id），若不带这一行，
                              用户看到的就是「ptc / cordis」两个词、完全不知道它们是什么。
                              描述走 @shared/dshPresets（与 dsh 自家 display.ts 同口径）。
                              清单降级时补一行说明（原先这段提示只在 presetsDegraded 时显示，
                              改成常驻后不能把降级信息吞掉）。 */}
                          {selectedPreset && dshPresetDisplay(selectedPreset, lang).description && (
                            <div className="max-w-72 text-ink-faint">{dshPresetDisplay(selectedPreset, lang).description}</div>
                          )}
                          {dshCatalog?.presetsDegraded && <div className="max-w-72 text-warn">{t('agentPresetDegraded')}</div>}
                          <div className="text-ink-faint">{t('agentPresetLocked')}</div>
                        </div>
                      }
                    >
                      <div className="seg-track relative flex items-center gap-1 rounded-full border border-line/70 bg-bg-panel p-1">
                        {presetPill && (
                          <div
                            className="seg-pill pointer-events-none absolute rounded-full bg-bg shadow-sm transition-all duration-200 ease-spring"
                            style={{ left: presetPill.left, top: presetPill.top, width: presetPill.width, height: presetPill.height }}
                          />
                        )}
                        {visibleDshPresets.map((p) => (
                          <button
                            key={p.id}
                            ref={(el) => { presetRefs.current[p.id] = el; }}
                            data-active={effectiveAgentPreset === p.id}
                            onClick={() => {
                              presetTouched.current = true;
                              setAgentPreset(p.id);
                            }}
                            className={`relative rounded-full px-3 py-1 text-[12px] transition ${
                              effectiveAgentPreset === p.id ? 'font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                            }`}
                          >
                            {/* 隐形加粗占位（同引擎段）：选中变粗时不挤动相邻项 */}
                            <span className="grid">
                              <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">{dshPresetLabel(p, lang)}</span>
                              <span className="whitespace-nowrap [grid-area:1/1]">{dshPresetLabel(p, lang)}</span>
                            </span>
                          </button>
                        ))}
                      </div>
                    </Tip>
                  </div>
                </div>
              )}
              {/* dsh 宿主不可用：**必须显式告知**。此前失败是静默的（目录为空 → 胶囊整段
                  不渲染），用户只看到「某个控件莫名其妙不见了」，无从排查。
                  最常见成因：dshSourceDir 指向的源码树未构建（dsh web 启动即退出）。 */}
              {dshCatalog?.error && (
                <div className="max-w-[520px] rounded-xl border border-warn/50 bg-warn/5 px-3 py-2 text-[11.5px] leading-5 text-warn">
                  {t('dshUnavailable', { reason: dshCatalog.error })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      {/* 隔离 worktree 设置行：DSH 聊天模式不读写文件，隐藏开关并给轻提示 */}
      {chatOnlySelected && (
        <div
          data-testid="dsh-chat-only-hint"
          className="flex w-full max-w-[504px] items-center justify-center gap-1.5 rounded-xl bg-bg-panel/60 px-3 py-2 text-[11.5px] text-ink-faint"
        >
          <MessageCircle size={13} className="shrink-0 text-accent" />
          <span>{t('dshChatOnlyHint')}</span>
        </div>
      )}
      {!chatOnlySelected && (
      <div
        data-testid="worktree-toggle-row"
        onClick={() => handleWorktreeToggle(!worktreeOn)}
        className={`group flex w-full max-w-[504px] cursor-pointer select-none items-center justify-between gap-3 rounded-2xl border px-3.5 py-2.5 transition active:scale-[0.99] ${
          worktreeOn
            ? 'border-accent/50 bg-accent/5 text-accent shadow-sm'
            : 'border-line/70 bg-bg-panel/75 text-ink hover:border-line hover:bg-bg-panel'
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl transition ${
              worktreeOn
                ? 'bg-accent/15 text-accent'
                : 'border border-line/80 bg-bg-input text-ink-faint group-hover:text-ink-soft'
            }`}
          >
            <GitBranch size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <div className={`text-[12.5px] font-medium leading-snug ${worktreeOn ? 'text-accent' : 'text-ink'}`}>
              {t('worktreeIsolate')}
            </div>
            <div className="truncate text-[11px] leading-4 text-ink-faint">
              {t('worktreeIsolateTip')}
            </div>
          </div>
        </div>
        <div className="shrink-0 pl-1" onClick={(e) => e.stopPropagation()}>
          <Toggle checked={worktreeOn} onChange={handleWorktreeToggle} />
        </div>
      </div>
      )}

      {externalProjectTarget ? (
        <div className="view-enter flex w-full max-w-[480px] flex-col items-center gap-4">
          {/* 预选目标项目卡片 */}
          <div className="group relative flex w-full flex-col gap-3 rounded-2xl border border-line/80 bg-bg-panel/90 p-5 shadow-sm transition hover:border-accent/40">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
                  <FolderGit2 size={20} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-semibold tracking-tight text-ink">
                    {externalProjectTarget.name}
                  </div>
                  <Tip content={externalProjectTarget.cwd} onlyOverflow>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-ink-soft">
                      {externalProjectTarget.cwd}
                    </div>
                  </Tip>
                </div>
              </div>
              <Tip content={t('cancel')}>
                <button
                  onClick={() => setExternalProjectTarget(null)}
                  className="rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
                  aria-label={t('cancel')}
                >
                  <X size={15} />
                </button>
              </Tip>
            </div>

            {gitInfo !== null && (
              <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                <GitBranch size={12} className={gitInfo.isGit ? 'text-accent' : 'text-ink-faint'} />
                <span>{gitInfo.isGit ? t('gitRepository') : t('normalFolder')}</span>
              </div>
            )}
          </div>

          {/* 主操作按钮：回车起飞 */}
          <div className="flex w-full flex-col items-center gap-2.5">
            <button
              disabled={creating}
              onClick={() => void start(externalProjectTarget.cwd, undefined, worktreeOn, externalProjectTarget.name)}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-3 text-[14px] font-medium text-white shadow-md transition hover:brightness-105 active:scale-[0.99] disabled:opacity-50"
            >
              {creating ? (
                <BrandSpinner size={15} color="#fff" />
              ) : (
                <Sparkles size={15} />
              )}
              <span>
                {t('startConversationWith', {
                  engine: isCustomAcpSelected && selectedCustomAcpProfile ? selectedCustomAcpProfile.label : ENGINE_LABELS[engine],
                })}
              </span>
            </button>

            <div className="flex items-center gap-1.5 text-[11.5px] text-ink-faint">
              <span>{t('pressKey')}</span>
              <kbd className="relative -top-px inline-flex h-4 items-center justify-center rounded border border-line bg-bg-panel px-1.5 font-mono text-[10px] leading-none text-ink-soft">
                Enter
              </kbd>
              <span>{t('toStartOr')}</span>
              <kbd className="relative -top-px inline-flex h-4 items-center justify-center rounded border border-line bg-bg-panel px-1.5 font-mono text-[10px] leading-none text-ink-soft">
                Esc
              </kbd>
              <button
                onClick={() => setExternalProjectTarget(null)}
                className="ml-0.5 text-accent underline underline-offset-2 transition hover:brightness-110"
              >
                {t('switchOtherProject')}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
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
            <Tip content={chatOnlySelected ? t('dshChatOnlyHint') : undefined} disabled={!chatOnlySelected}>
              <button
                disabled={creating || chatOnlySelected}
                onClick={() => void pickFolder()}
                className="flex w-40 flex-col items-center gap-2 rounded-2xl border border-line/70 bg-bg-input px-4 py-5 shadow-sm transition hover:bg-bg-hover hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FolderOpen size={20} className="text-accent" />
                <div className="text-sm font-medium">Project</div>
                <div className="text-center text-[11px] leading-4 text-ink-soft">{t('workCardHint')}</div>
              </button>
            </Tip>
            <Tip content={chatOnlySelected ? t('dshChatOnlyHint') : undefined} disabled={!chatOnlySelected}>
              <button
                disabled={creating || chatOnlySelected}
                onClick={() => void setWsDialogOpen(true)}
                className="flex w-40 flex-col items-center gap-2 rounded-2xl border border-line/70 bg-bg-input px-4 py-5 shadow-sm transition hover:bg-bg-hover hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Layers size={20} className="text-accent" />
                <div className="text-sm font-medium">Workspace</div>
                <div className="text-center text-[11px] leading-4 text-ink-soft">{t('workspaceCardHint')}</div>
              </button>
            </Tip>
          </div>

          {/* ---- PROJECTS 九宫格紧凑小块 + WORKSPACES 合并展示 ---- */}
          {(projects.length > 0 || workspaces.length > 0) && (
            <div className="flex w-full max-w-[520px] flex-col gap-3">
              {projects.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">{t('projects')}</div>
                  <div
                    className="scroll-quiet grid auto-rows-max grid-cols-4 gap-1.5 overflow-y-auto overscroll-contain pr-1"
                    style={{ maxHeight: PROJECTS_MAX_HEIGHT }}
                  >
                    {projects.map((p) => (
                      <Tip key={p.cwd} content={chatOnlySelected ? t('dshChatOnlyHint') : p.cwd}>
                        <button
                          disabled={creating || chatOnlySelected}
                          onClick={() => void start(p.cwd, undefined, worktreeOn, p.name)}
                          className="truncate rounded-lg border border-line bg-bg-input px-3 py-1.5 text-[12px] font-medium transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {p.name}
                        </button>
                      </Tip>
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
                        disabled={creating || chatOnlySelected}
                        title={chatOnlySelected ? t('dshChatOnlyHint') : undefined}
                        onClick={() => void start('', w.id, worktreeOn, w.name)}
                        className="flex items-center gap-2.5 rounded-lg border border-line bg-bg-input px-3 py-2 text-left shadow-sm transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <FolderGit2 size={14} className="shrink-0 text-accent" />
                        <Tip content={w.name} onlyOverflow>
                          <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{w.name}</span>
                        </Tip>
                        <span className="shrink-0 text-[11px] text-ink-faint">
                          {w.folders.length} {w.folders.length === 1 ? 'folder' : 'folders'}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 新手软着陆：仅在零历史会话时显示可关闭的 3 步快速路径（不挤占顶部锚定与三入口几何） */}
          {sessionsEmpty && !starterDismissed && (
            <div
              data-testid="new-session-starter-card"
              className="w-full max-w-[504px] rounded-2xl border border-line/70 bg-bg-panel/80 p-3.5"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-semibold text-ink-soft">{t('onboardingStarterTitle')}</span>
                <button
                  type="button"
                  onClick={dismissStarter}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <span>{t('onboardingStarterDismiss')}</span>
                  <X size={11} />
                </button>
              </div>
              <div className="flex flex-col gap-1.5">
                <button
                  type="button"
                  disabled={creating || chatOnlySelected}
                  title={chatOnlySelected ? t('dshChatOnlyHint') : undefined}
                  onClick={() => void pickFolder()}
                  className="flex items-center gap-3 rounded-xl border border-line/70 bg-bg-input px-3 py-2 text-left transition hover:border-accent/40 hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <FolderOpen size={15} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-ink">{t('onboardingStarterFolderTitle')}</div>
                    <div className="truncate text-[11px] text-ink-faint">{t('onboardingStarterFolderDesc')}</div>
                  </div>
                  <ChevronRight size={13} className="shrink-0 text-ink-faint" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (readyEngineCount >= 2) useRaceStore.getState().openSetup();
                    else openSettings({ category: 'engines' });
                  }}
                  className="flex items-center gap-3 rounded-xl border border-line/70 bg-bg-input px-3 py-2 text-left transition hover:border-accent/40 hover:bg-bg-hover"
                >
                  <Flag size={15} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-ink">{t('onboardingStarterRaceTitle')}</div>
                    <div className="truncate text-[11px] text-ink-faint">
                      {readyEngineCount >= 2
                        ? t('onboardingStarterRaceDesc')
                        : t('onboardingStarterRaceDescSingle', { n: readyEngineCount })}
                    </div>
                  </div>
                  <ChevronRight size={13} className="shrink-0 text-ink-faint" />
                </button>

                <button
                  type="button"
                  onClick={() => openSettings({ category: 'tool-remote' })}
                  className="flex items-center gap-3 rounded-xl border border-line/70 bg-bg-input px-3 py-2 text-left transition hover:border-accent/40 hover:bg-bg-hover"
                >
                  <Smartphone size={15} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-ink">{t('onboardingStarterRemoteTitle')}</div>
                    <div className="truncate text-[11px] text-ink-faint">{t('onboardingStarterRemoteDesc')}</div>
                  </div>
                  <span className="shrink-0 text-[11px] font-medium text-accent">{t('onboardingStarterRemoteAction')}</span>
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {creating && (
        <div className="flex items-center gap-2 text-ui text-ink-soft">
          <BrandSpinner size={14} color="var(--accent)" />{' '}
          {creatingWorktree
            ? t('worktreePreparing')
            : `${t('startingEngine')} ${
                isCustomAcpSelected && selectedCustomAcpProfile
                  ? selectedCustomAcpProfile.label
                  : ENGINE_LABELS[creatingEngine ?? engine]
              } …`}
        </div>
      )}
      {error && <div className="max-w-lg rounded-lg bg-err/10 px-4 py-2 text-ui text-err">{error}</div>}
      </div>

      {/* Workspace 卡：新建多目录工作区后选定它直接开会话；NewSessionView 在 <main isolate> 内且无列宿主，显式走 window 落入全窗根 */}
      <WorkspaceDialog
        open={wsDialogOpen}
        fallbackScope="window"
        onClose={() => setWsDialogOpen(false)}
        onCreated={(ws) => {
          setWsDialogOpen(false);
          void start('', ws.id, worktreeOn, ws.name);
        }}
      />

      <FolderBrowserModal
        open={folderBrowserOpen}
        multi={false}
        onClose={() => setFolderBrowserOpen(false)}
        onPick={(folders) => void handlePickedFolders(folders)}
      />

      {/* 非 Git 目录确认弹窗：开启隔离但选了非 Git 仓库时触发，回车直接以普通模式创建，Esc 关掉 */}
      <DialogFrame
        open={!!nonGitConfirm}
        onClose={() => setNonGitConfirm(null)}
        z="z-50"
        ariaLabel={t('worktreeNotGitTitle')}
        onEnter={() => {
          if (nonGitConfirm) {
            const { cwd, workspaceId, label } = nonGitConfirm;
            setNonGitConfirm(null);
            void start(cwd, workspaceId, false, label);
          }
        }}
        className="w-[400px] rounded-modal border border-line bg-bg p-5 shadow-2xl"
        closeOnBackdrop
      >
        <div className="mb-2.5 flex items-center gap-2">
          <GitBranch size={16} className="shrink-0 text-warn" />
          <span className="text-sm font-semibold text-ink">{t('worktreeNotGitTitle')}</span>
        </div>
        <p className="text-ui leading-relaxed text-ink-soft">
          {t('worktreeNotGitDesc', { name: nonGitConfirm?.label ?? '' })}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            onClick={() => setNonGitConfirm(null)}
            className="rounded-full border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
          >
            {t('cancel')}
          </button>
          <button
            data-autofocus
            onClick={() => {
              if (nonGitConfirm) {
                const { cwd, workspaceId, label } = nonGitConfirm;
                setNonGitConfirm(null);
                void start(cwd, workspaceId, false, label);
              }
            }}
            className="flex items-center gap-1.5 rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {t('worktreeStartNormal')}
          </button>
        </div>
      </DialogFrame>
    </div>
  );
}
