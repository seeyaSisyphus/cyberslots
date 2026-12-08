/**
 * Chat store — 消息视图 = 主进程权威消息库（messageStore）的渲染侧投影：
 * 每条 EngineEvent 信封携带主进程折叠产出的 ops（@shared/messageOps），本 store
 * 只做 applyOpsTolerant 应用与 UI 副作用（状态/队列/用量），不再折叠、不再落盘。
 */

import { create, type StoreApi, type UseBoundStore } from 'zustand';

import { useRaceStore } from './raceStore';
import { registerChatRaceBridge } from './chatRaceBridge';
import { copyRightDockSessionWidth, reconcileRightDockSessionWidths } from './rightDockLayoutStore';
import { setI18nLang } from '../i18nLang';
// 瞬态操作反馈统一出口（契约 306）：失败/回执这类**一次性 UI 反馈**绝不落消息流，
// 一律走全局轻量 Toast（严禁 announceSystem → sessionAppendNote 持久化落盘）。
import { showCompactSessionError, showToast } from './toastStore';
import { isXAgentDispatchUnavailableError, withoutXAgentDispatchId, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { runContinueTurn } from './continueTurnAction';
import { clearXAgentAskReturn } from './xagentStore';
import { translate } from '../i18n';

import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import { AUTOMATED_PROMPT_BLOCKED, isAutomatedPromptOrigin, planModeSupported } from '@shared/types';
import type { UnifiedMessage } from '@shared/types';
import { MAX_MARK_READ_BATCH, type SessionWorkspaceUpdateRequest } from '@shared/ipc';
import { mergeSessionListTitles, mergeSessionTitle } from '@shared/remote';
import { shouldAnnounceSubagentApply } from '@shared/subagentApply';
import { stripIpcError } from '@shared/ipcError';
import { isSwarmSnapshot } from '@shared/swarmRail';
import { liveProjectKeys, pathBaseName, pathKey, sessionProjectKey } from '../workspaceContext';
import { isAnnotationSelection, isCodeSelection, isRaceArtifactSelection, isTerminalSelection, serializeSelections, selectionRangeLabel } from '../selections';
import { resolveEffectiveEffort } from '../effort';
import { engineModelDefault } from '@shared/engineModelCatalog';
import { resolveFoldProfile, type FoldProfile } from '@shared/transcriptFold';
import { CTX_OVERFLOW_DISMISS_KEY, persistDismissMap, readDismissMap } from './dismissMap';
import { appendPendingMessage } from './pendingMessages';
import { buildRaceResultReport } from '@shared/raceResultReport';
import { rlog } from '../log/logger';
import { useTrustStore } from './trustStore';

import { antigravityModelsForSession } from './antigravityCatalogLoader';
import {
  createChatCatalogInitActions,
  syncAntigravityCliPathChanged,
} from './chatStoreCatalogInit';
import { createChatManageActions } from './chatStoreManageActions';
import { createChatQueueActions } from './chatStoreQueueActions';
import { applySessionModeSwitch, createChatSessionActions } from './chatStoreSessionActions';
import { createChatWebActions } from './chatStoreWebActions';
import {
  announceSystem,
  autoTitleSession,
  bumpSessionUpdatedAt,
  bumpSwarmRefreshSeq,
  CHANGES_DISMISS_KEY,
  clearSessionSwarmDismiss,
  COLLAPSED_PROJECTS_KEY,
  COLLAPSED_WORKSPACES_KEY,
  currentSwarmRefreshSeq,
  HIDE_EMPTY_GROUPS_STORAGE_KEY,
  isDefaultTitle,
  mergeHydratedMessages,
  mutateUi,
  nextSwarmRefreshSeq,
  normPath,
  pathKeyEq,
  isSameOrUnder,
  persistJsonMap,
  PLAN_DISMISS_KEY,
  PROJ_COLLAPSED_KEY,
  readDiffComments,
  readHideEmptyGroups,
  readJsonMap,
  rebasePath,
  removePendingMessage,
  resolveSessionFileFromSessions,
  seedEffortsFromMetas,
  seedMetaMode,
  selectSubagentRows,
  sessionMetasEqual,
  SHADOW_DISMISS_KEY,
  stampTurnStart,
  SWARM_DISMISS_KEY,
  TOWER_DISMISS_KEY,
  turnErrorRetryInFlight,
  withIpcTimeout,
  WORKFLOW_DISMISS_KEY,
  WS_COLLAPSED_KEY,
  applyRaceResultPatched,
  applySessionMessagesTruncated,
} from './chatStoreHelpers';
import {
  applyEnvelope,
  applyEnvelopeBatch,
  cancelWatchdogs,
  chatRuntimeFlags,
  clearCancelling,
  clearMissionWarmUpTimer,
  getResidentHistoryStats,
  isHistoryPinned,
  persistSessionEffort,
  pinHistoryRef,
  resetQueueDispatchForTest,
  scheduleEvictSessionHistories,
  touchHistory,
  unpinHistoryRef,
  WARM_UP_DELAY,
  type ResidentHistoryStats,
} from './chatStoreRuntime';
import {
  DEFAULT_FILTER,
  type ChatState,
  type DraftAttachment,
  type FileLinkFailureReason,
  type FilePreviewMode,
  type FilePreviewViewState,
  type FsPathEvent,
  type QueuedMessage,
  type RightPanelState,
  type SearchPanelCause,
  type SessionFileResolution,
  type SessionUiState,
  type SettingEffectItem,
  type SettingEffectNotice,
  type SidebarFilter,
  type SubagentRow,
  type TerminalTab,
  type WorkspaceDiffView,
  type WorkspaceFileView,
  type WorkspacePanelView,
} from './chatStoreTypes';

export { applySessionDispatchAborted, coalesceEngineEventEnvelopes } from './pendingMessages';
export { buildRecordingSelectionText as buildWebRecordingMessage } from '@shared/selectionChips';

/** Plan-in-Worktree 后台派生在途会话集（由 usePlanWorktreeIsolate 同步，避免反向循环依赖，供跨视图 answerPermissionTo 防重入）。 */
const planWorktreeBusyIds = new Set<string>();
export function markPlanWorktreeBusy(sessionId: string, active: boolean): void {
  if (active) planWorktreeBusyIds.add(sessionId);
  else planWorktreeBusyIds.delete(sessionId);
}
export function clearPlanWorktreeBusyForTest(): void {
  planWorktreeBusyIds.clear();
}
export {
  announceSystem,
  applyEnvelope,
  applyEnvelopeBatch,
  applyRaceResultPatched,
  applySessionMessagesTruncated,
  bumpSessionUpdatedAt,
  DEFAULT_FILTER,
  getResidentHistoryStats,
  HIDE_EMPTY_GROUPS_STORAGE_KEY,
  isHistoryPinned,
  isSameOrUnder,
  mergeHydratedMessages,
  normPath,
  pathKeyEq,
  pinHistoryRef,
  rebasePath,
  resetQueueDispatchForTest,
  seedEffortsFromMetas,
  selectSubagentRows,
  sessionMetasEqual,
  turnErrorRetryInFlight,
  unpinHistoryRef,
};
export type { ResidentHistoryStats };
export type {
  ChatState,
  DraftAttachment,
  FileLinkFailureReason,
  FilePreviewMode,
  FilePreviewViewState,
  FsPathEvent,
  QueuedMessage,
  RightPanelState,
  SearchPanelCause,
  SessionFileResolution,
  SessionUiState,
  SettingEffectItem,
  SettingEffectNotice,
  SidebarFilter,
  SubagentRow,
  TerminalTab,
  WorkspaceDiffView,
  WorkspaceFileView,
  WorkspacePanelView,
};

const EXTERNAL_PROJECT_TARGET_KEY = 'cs.externalProjectTarget';

export function readExternalProjectTarget(): { cwd: string; name: string } | null {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(EXTERNAL_PROJECT_TARGET_KEY) ?? 'null') as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const value = parsed as { cwd?: unknown; name?: unknown };
    return typeof value.cwd === 'string' && typeof value.name === 'string' ? { cwd: value.cwd, name: value.name } : null;
  } catch {
    return null;
  }
}

export const useChatStore: UseBoundStore<StoreApi<ChatState>> = create<ChatState>((set, get) => ({
  sessions: [],
  ui: {},
  pendingMessages: {},
  activeSessionId: null,
  creating: false,
  creatingEngine: null,
  creatingWorktree: false,
  engineSwitch: null,
  engineSwitchPlanning: null,
  engineSwitchOver: null,
  antigravityAccountSwitching: {},
  settings: null,
  settingsOpen: false,
  settingsFocusEngine: null,
  settingsFocusCategory: null,
  onboardingOpen: false,
  cronOpen: false,
  cronAttachSessionId: null,
  cronListSessionId: null,
  cronEditTask: null,
  worktreeDeleteConfirm: null,
  worktreeMergeSessionId: null,
  worktreeMergeActionError: {},
  archivedOpen: false,
  usageOpen: false,
  dashboardOpen: true,
  missionZoomSessionId: null,
  lastActivity: {},
  cronTasks: [],
  cronRuns: [],
  filter: { ...DEFAULT_FILTER, hideEmptyGroups: readHideEmptyGroups() },
  worktreePending: {},
  worktreeDirtyNonce: 0,
  goals: {},
  efforts: {},
  settingEffectNotice: null,
  subagentApply: {},
  subagentApplyEvidence: {},
  subagentApplyDegraded: {},
  queues: {},
  selections: {},
  sending: {},
  dispatching: {},
  turnRetry: {},
  cancelling: {},
  undoing: {},
  composerDrafts: {},
  draftXAgent: {},
  composerAppends: {},
  drafts: {},
  draftAttachments: {},
  draftSegments: {},
  sidebarCollapsed: localStorage.getItem('cs.sidebarCollapsed') === '1',
  collapsedWorkspaces: readJsonMap<boolean>(COLLAPSED_WORKSPACES_KEY),
  collapsedProjects: readJsonMap<boolean>(COLLAPSED_PROJECTS_KEY),
  wsCollapsed: localStorage.getItem(WS_COLLAPSED_KEY) === '1',
  projCollapsed: localStorage.getItem(PROJ_COLLAPSED_KEY) === '1',
  dockFocus: false,
  dockFocusSidebar: null,
  sidebarReveal: null,
  rightPanels: {},
  searchFocusTick: 0,
  workspaceViews: {},
  filePreviewViews: {},
  fsEvents: {},
  sidechats: {},
  terminals: {},
  planPreview: {},
  snoozedDecisions: {},
  planDismissed: readDismissMap(PLAN_DISMISS_KEY),
  dismissedChanges: readDismissMap(CHANGES_DISMISS_KEY),
  dismissedShadowRefusal: readDismissMap(SHADOW_DISMISS_KEY),
  dismissedContextOverflow: readDismissMap(CTX_OVERFLOW_DISMISS_KEY),
  dismissedTower: readDismissMap(TOWER_DISMISS_KEY),
  dismissedSwarm: readDismissMap(SWARM_DISMISS_KEY),
  workflowDismissed: readDismissMap(WORKFLOW_DISMISS_KEY),
  modelPickerRequests: {},
  changesRefreshTick: {},
  diffComments: readDiffComments(),
  pendingFilePreview: {},
  pendingChangePreview: {},
  pendingComposerFiles: {},
  searchHighlight: null,
  foldProfileOverride: {},
  /** 侧栏搜索面板开关（Ctrl+F 快捷键驱动）。 */
  sidebarSearchOpen: false,
  externalProjectTarget: readExternalProjectTarget(),
  codexCatalog: [],
  codexDefaultEffort: undefined,
  codexDefaultModel: undefined,
  codexMultiAgentV2: undefined,
  codexMultiAgentCollab: undefined,
  codexAgentsEnabled: undefined,
  kimiModels: [],
  claudeModelLabels: null,
  opencodeCatalog: null,
  opencodeIntegrations: null,
  ompCatalog: null,
  piModels: [],
  antigravityModels: [],
  antigravitySlotModels: {},
  antigravityActiveSlotModels: [],
  dshCatalog: null,
  dshCatalogLoading: false,
  engineAvailability: null,
  openerAvailability: null,
  compatAudit: null,
  cliVersions: null,
  browser: { status: 'off', actions: [], acting: false },
  computer: { status: 'off', locked: false, actions: [], acting: false },
  webViews: {},
  webAnnotations: {},
  webRecordings: {},
  webShortcut: null,
  webDebugDrawerRequests: {},
  webDownloadDrawerRequests: {},
  webErrorReportRequests: {},
  webDownloads: {},

  ...createChatCatalogInitActions(set, get, (listener) => useChatStore.subscribe(listener)),

  async saveSettings(patch) {
    const prev = get().settings;
    const settings = await window.cyberslots.settingsSet(patch);
    set({ settings });
    if (prev && (prev.antigravityCliPath ?? '') !== (settings.antigravityCliPath ?? '')) {
      syncAntigravityCliPathChanged(settings.antigravityCliPath, get, set);
    }
    // browserUse 刚由关转开 → 立刻补拉一次受管浏览器快照（面板不必等下一次推送）。
    if (!prev?.browserUse.enabled && settings.browserUse.enabled) {
      void window.cyberslots.browserGetState().then((state) => set({ browser: state })).catch(() => undefined);
    }
    // computerUse 同理：变化才推的模式下，刚开启时补拉一次受管桌面快照。
    if (!prev?.computerUse && settings.computerUse) {
      void window.cyberslots.computerGetState().then((state) => set({ computer: state })).catch(() => undefined);
    }
  },

  /** 主进程直写 settings 后的重拉（skill 管理操作等）：settingsGet 全量回流。 */
  async refreshSettings() {
    set({ settings: await window.cyberslots.settingsGet() });
  },

  async addWorkspace(name, folders) {
    const res = await window.cyberslots.workspaceCreate({ name, folders });
    set({ settings: res.settings });
    return res.workspace;
  },

  async updateWorkspace(id, name) {
    const res = await window.cyberslots.workspaceRename(id, name);
    set({ settings: res.settings });
  },

  async removeWorkspace(id) {
    const settings = await window.cyberslots.workspaceRemove(id);
    set({ settings });
  },

  async sessionWorkspaceUpdate(sessionId, members, opts) {
    const req: SessionWorkspaceUpdateRequest = {
      sessionId,
      members,
      activeCwd: opts?.activeCwd,
      workspaceId: opts?.workspaceId,
    };
    const res = await window.cyberslots.sessionWorkspaceUpdate(req);
    // 新根未过信任门：弹现有 workspaceTrust 确认，确认后重试同一动作。
    if (res.untrusted) {
      useTrustStore.getState().requestTrust({
        engine: res.untrusted.engine,
        cwd: res.untrusted.cwd,
        resume: () => void get().sessionWorkspaceUpdate(sessionId, members, opts),
      });
      return { deferred: true };
    }
    set((s) => ({
      settings: res.settings,
      // 工作区变更的回包可能带**旧标题**（主进程回写的是它读到的 meta）：
      // 手机端已自动命名、桌面已有更高 titleUpdatedAt 时不得被这次覆盖打回。
      sessions: s.sessions.map((m) => (m.id === sessionId ? mergeSessionTitle(m, { ...m, ...res.meta }) : m)),
    }));
    return res.ambiguous ? { ambiguous: res.ambiguous } : undefined;
  },

  async setSessionActiveRoot(sessionId, cwd) {
    await get().sessionWorkspaceUpdate(sessionId, undefined, { activeCwd: cwd });
  },

  async createSession(req) {
    // workspaceTrust 预查（主进程 create/startRuntime 还有硬卡口兜底）：未信任
    // 不开引擎、不进 creating — 弹确认框，确认后 resume 重试本动作。
    const trustWs = req.workspaceId ? get().settings?.workspaces.find((w) => w.id === req.workspaceId) : undefined;
    const trustCwd = trustWs?.folders[0] ?? req.cwd ?? '';
    // 自动信任开启时跳过预查 — 主进程卡口会静默落信任，不弹窗。
    if (trustCwd && !get().settings?.workspaceAutoTrust) {
      const chk = await window.cyberslots.trustCheck({ engine: req.engine, cwd: trustCwd }).catch(() => undefined);
      if (chk && !chk.trusted) {
        useTrustStore.getState().requestTrust({ engine: req.engine, cwd: trustCwd, resume: () => get().createSession(req) });
        return;
      }
    }
    // 任何会话导航都退出赛马全屏视图（赛马继续后台跑，Composer 🏇 可回），
    // 否则 RaceView 压在 ChatView 上，侧栏点击看起来全部失灵。
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
    raceStore.closeRace();
    set({ creating: true, creatingEngine: req.engine, creatingWorktree: !!req.worktree });
    let meta: Awaited<ReturnType<typeof window.cyberslots.sessionCreate>> | undefined;
    try {
      const engineDef = get().settings?.engineDefaults?.[req.engine];
      meta = await withIpcTimeout(
        window.cyberslots.sessionCreate(req.effort === undefined && engineDef?.effort ? { ...req, effort: engineDef.effort } : req),
        translate('opCreateSession'),
      ).catch((err) => {
        // 主进程卡口兜底（预查后被撤信/竞态）：弹信任框重试，不当错误上抛。
        if (String(err?.message ?? err).includes('UNTRUSTED_WORKSPACE')) {
          useTrustStore.getState().requestTrust({ engine: req.engine, cwd: trustCwd, resume: () => get().createSession(req) });
          return undefined;
        }
        rlog.error('chat', 'sessionCreate ipc failed', { engine: req.engine, cwd: req.cwd }, err);
        throw err;
      });
      if (!meta) return;
      const created = meta;
      // 新会话默认思考深度已随 meta.effort 落盘；未设置则走引擎配置/目录
      // 默认链（不写 override）。只作用于新建会话。
      set((s) => ({
        sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
        // 新会话没有历史可水合 — 直接标记 hydrated，避免首条消息被水合门禁拖延落盘。
        ui: { ...s.ui, [created.id]: { ...seedMetaMode(s.ui[created.id], created), hydrated: true } },
        activeSessionId: created.id,
        missionZoomSessionId: null,
        efforts: created.effort ? { ...s.efforts, [created.id]: created.effort } : s.efforts,
      }));
    } finally {
      set({ creating: false, creatingEngine: null, creatingWorktree: false });
    }
  },

  selectSession(id, opts) {
    // 会话导航优先于赛马全屏视图，但按会话记住「当前对话正停在哪个赛马页」：
    // 从赛马页切走时保存，切回该会话时恢复；显式从赛马页返回对话则不恢复。
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    const currentRaceId = raceStore.activeRaceId;
    if (currentRaceId) {
      if (prevSessionId && prevSessionId !== id) raceStore.setRaceView(prevSessionId, currentRaceId);
      else if (prevSessionId === id || opts?.restoreRace === false) raceStore.setRaceView(id, undefined);
      raceStore.closeRace();
    } else if (opts?.restoreRace === false) {
      raceStore.setRaceView(id, undefined);
    }
    if (prevSessionId && prevSessionId !== id) touchHistory(prevSessionId); // 刚切走的会话仍视为最近使用
    set({ activeSessionId: id, missionZoomSessionId: null });
    touchHistory(id); // 已水合历史切回也算最近使用，LRU 不误杀刚切走的会话
    void get().markSessionRead(id);
    get().hydrateSession(id);
    get().cancelWarmUpSessionDebounced();
    // 预热引擎：恢复态会话不再等首条消息才懒启动，选中即唤醒，
    // 模型/思考深度选择器、命令等立即就绪，首次发送也无启动延迟。
    // 防抖：停留满 WARM_UP_DELAY 且仍是当前会话才真正预热。
    clearTimeout(chatRuntimeFlags.warmUpTimer);
    chatRuntimeFlags.warmUpTimer = setTimeout(() => {
      chatRuntimeFlags.warmUpTimer = undefined;
      if (get().activeSessionId === id) void window.cyberslots.sessionWarmUp(id);
    }, WARM_UP_DELAY);
    // 切回该会话时恢复它上次停留的赛马页；仅当赛马快照仍存在。
    if (opts?.restoreRace !== false) {
      const after = useRaceStore.getState();
      const savedRaceId = after.raceViews[id];
      if (savedRaceId && after.races[savedRaceId]) after.openRace(savedRaceId);
    }
  },

  async activateSessionFromNotification(sessionId) {
    let meta = get().sessions.find((m) => m.id === sessionId);
    if (!meta) {
      // 通知可能来自刚创建、渲染层列表尚未同步的会话 — 重拉一次再定位。
      try {
        const list = await window.cyberslots.sessionList();
        // 全量回拉同样按 titleUpdatedAt 合并：回包可能比本地旧（手机端刚改名、
        // 桌面已有更新标题），整表替换会把新标题打回旧值。
        const next = mergeSessionListTitles(get().sessions, list);
        set((s) => ({ sessions: next, efforts: seedEffortsFromMetas(s.efforts, next) }));
        reconcileRightDockSessionWidths(next.map((m) => m.id));
        meta = next.find((m) => m.id === sessionId);
      } catch (err) {
        rlog.error('chat', 'notification activate: sessionList failed', { sessionId }, err);
        return;
      }
    }
    // sidechat 分支不存在「点击通知跳转」语义：它只活在右侧面板，不该被
    // 当主对话打开。主进程已不再为 sidechat 发通知，此处防御历史残留数据。
    if (!meta || meta.sidechat) {
      if (!meta) rlog.warn('chat', 'notification activate: session not found', { sessionId });
      return;
    }
    // 关掉可能挡在主视图上的覆盖层与模态（设置/用量/归档/定时任务/侧栏搜索/
    // 赛马配置/角色调校/切号）——否则对话切了但模态还盖着，等同没跳。
    get().closeNavigationOverlays();
    set({ dashboardOpen: false });
    // 赛马角色会话在侧栏隐藏，点击通知应定位到所属赛马页而不是隐藏对话。
    if (meta.raceId) {
      const race = useRaceStore.getState().races[meta.raceId];
      if (race) {
        if (race.parentSessionId) {
          get().selectSession(race.parentSessionId, { restoreRace: false });
          get().requestSidebarReveal(race.parentSessionId);
        }
        useRaceStore.getState().openRace(meta.raceId);
      } else {
        // 赛马快照缺失（如启动早期 raceList 尚未回包）：兜底进会话本体，
        // 不静默吞掉这次点击。（角色会话不入侧栏，无需 reveal。）
        rlog.warn('chat', 'notification activate: race snapshot missing, fallback to session', { sessionId, raceId: meta.raceId });
        get().selectSession(sessionId, { restoreRace: false });
      }
      return;
    }
    // 已归档会话先从归档还原，保证侧栏可见、返回可点。
    if (meta.archived) await get().archiveSession(sessionId, false);
    // 通知点击的意图是「看这条对话」：显式不恢复该会话停驻的赛马页，
    // 否则会被带到赛马全屏视图而不是对话。
    get().selectSession(sessionId, { restoreRace: false });
    // 侧栏同步定位：展开所在分组并滚动到该行（sidechat 分支不入侧栏，跳过）。
    if (!meta.sidechat) get().requestSidebarReveal(sessionId);
  },

  /** 会话级思考深度：内存态（EffortPicker/下发解析）与持久化（sessions.json）
   *  同步更新。null = 清除 override，回落到引擎默认解析链。 */
  setSessionEffort(sessionId, effort) {
    const next = effort?.trim() ? effort : undefined;
    const prev = get().efforts[sessionId];
    const prevMetaEffort = get().sessions.find((m) => m.id === sessionId)?.effort;
    set((s) => {
      const efforts = { ...s.efforts };
      if (next) efforts[sessionId] = next;
      else delete efforts[sessionId];
      return { efforts };
    });
    set((s) => ({
      sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, effort: next } : m)),
    }));
    // 内存值或会话 meta 任一与目标不一致都落盘 —— 只有一侧已对齐时也要
    // 显式覆盖，避免刷新后回落到旧档。
    if (prev !== next || prevMetaEffort !== next) persistSessionEffort(sessionId, next);
  },

  /** Ctrl/Cmd+O：本会话「标准 / 详细过程」临时切换（**纯内存**，不落盘）。
   *  写入规则：切换结果与设置里的档位一致时删除覆盖键（回到跟随设置），
   *  避免残留一个与设置同值的「假覆盖」。 */
  toggleFoldProfile(sessionId) {
    const s = get();
    const engine = s.sessions.find((m) => m.id === sessionId)?.engine;
    const current = resolveFoldProfile(s.settings?.verboseTranscript, engine, s.foldProfileOverride[sessionId]);
    const next: FoldProfile = current === 'verbose' ? 'standard' : 'verbose';
    const fromSettings = resolveFoldProfile(s.settings?.verboseTranscript, engine);
    const overrides = { ...s.foldProfileOverride };
    if (next === fromSettings) delete overrides[sessionId];
    else overrides[sessionId] = next;
    set({ foldProfileOverride: overrides });
    showToast({
      message: translate(next === 'verbose' ? 'verboseTranscriptToastOn' : 'verboseTranscriptToastOff'),
      kind: 'info',
    });
    return next;
  },

  raiseSettingEffectNotice(engine, item, opts) {
    set((s) => ({
      settingEffectNotice: {
        id: (s.settingEffectNotice?.id ?? 0) + 1,
        engine,
        item,
        ...(opts ?? {}),
      },
    }));
  },
  setSubagentApply(status) {
    set((s) => {
      // 0 = 无待生效 → 删键（不残留假状态）；设置页据此渲染「已生效」或不渲染。
      const next = { ...s.subagentApply };
      if (status.pending > 0) next[status.engine] = status.pending;
      else delete next[status.engine];
      // 降级（外部实例接管 / 残留清不掉）只记成因：绝不弹「已生效」。
      // 成因缺席（旧主进程只发 degraded）→ 按 external 兜底，至少不会谎报已生效。
      const degraded = { ...s.subagentApplyDegraded };
      if (status.degraded) degraded[status.engine] = status.degradedReason ?? 'external';
      else delete degraded[status.engine];
      // 证据档（ack/assumed）：主进程 SSOT，随状态帧带来；缺席 = 保持上次（「最近一次下发」语义）。
      const evidence = { ...s.subagentApplyEvidence };
      if (status.evidence) evidence[status.engine] = status.evidence;
      // 排队 → 生效的落地时刻给一次轻反馈（用户此时多半已离开设置页）。
      // 判定规则与手机端共用 @shared/subagentApply（两处抄同一段最易漂移）；
      // evidence 传入本帧或已落库的最近档位，避免 assumed 误弹「已生效」。
      if (
        shouldAnnounceSubagentApply(s.subagentApply[status.engine] ?? 0, {
          ...status,
          evidence: status.evidence ?? evidence[status.engine],
        })
      ) {
        queueMicrotask(() => get().raiseSettingEffectNotice(status.engine, 'subagents'));
      }
      return { subagentApply: next, subagentApplyDegraded: degraded, subagentApplyEvidence: evidence };
    });
  },
  dismissSettingEffectNotice() {
    set({ settingEffectNotice: null });
  },

  /** Lazy-hydrate persisted history the first time a session is rendered.
   *  force = digest 对账不一致时的自愈重水合（视图与主进程库已分叉，强拉对齐）。 */
  ...createChatSessionActions(set, get),

  warmUpSessionDebounced(sessionId) {
    if (!sessionId) return;
    get().cancelWarmUpSessionDebounced();
    chatRuntimeFlags.missionWarmUpSessionId = sessionId;
    chatRuntimeFlags.missionWarmUpTimer = setTimeout(() => {
      chatRuntimeFlags.missionWarmUpTimer = undefined;
      if (chatRuntimeFlags.missionWarmUpSessionId !== sessionId) return;
      chatRuntimeFlags.missionWarmUpSessionId = null;
      const meta = get().sessions.find((m) => m.id === sessionId);
      if (!meta || meta.archived) return;
      void window.cyberslots?.sessionWarmUp?.(sessionId);
    }, WARM_UP_DELAY);
  },

  cancelWarmUpSessionDebounced(sessionId) {
    clearMissionWarmUpTimer(sessionId);
  },

  /** 组件持有消息引用期间 pin 住历史，防止 LRU 淘汰后被组件重新水合。 */
  pinHistory(id) {
    pinHistoryRef(id);
  },
  unpinHistory(id) {
    if (!unpinHistoryRef(id)) return;
    // 面板卸载后防抖收口：把多出来的历史交还给 LRU，避免卡片批量卸载时同步扫描阻塞主线程。
    scheduleEvictSessionHistories(set, get);
  },

  /** Sidechat: branch off the given session and jump into the branch. */
  async forkSession(id) {
    set({ creating: true, creatingEngine: get().sessions.find((s) => s.id === id)?.engine ?? null });
    try {
      const meta = await withIpcTimeout(window.cyberslots.sessionFork(id), translate('opForkSession'));
      set((s) => ({
        sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
        ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
        efforts: meta.effort ? { ...s.efforts, [meta.id]: meta.effort } : s.efforts,
      }));
      copyRightDockSessionWidth(id, meta.id);
      get().selectSession(meta.id);
      // 主进程已在 fork 产物上挂好「定时任务去向」rail（源会话无绑定任务则不挂）；
      // 这里补拉一次任务列表，保证候选计数/清单首帧就是最新。
      void get().loadCron();
    } finally {
      set({ creating: false, creatingEngine: null });
    }
  },

  adoptBranchedSession(meta, opts) {
    set((s) => ({
      sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
      ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
      efforts: meta.effort ? { ...s.efforts, [meta.id]: meta.effort } : s.efforts,
    }));
    if (meta.parentId) copyRightDockSessionWidth(meta.parentId, meta.id);
    if (opts?.switchTo !== false) {
      get().selectSession(meta.id);
      get().requestSidebarReveal(meta.id);
    }
  },

  /** Sidechat（右侧分支对话）：fork 出只读分支，在主对话右侧面板打开，
   *  不切换主会话。隔离形态（plan / guard / none）的判据与策略理由见
   *  `@shared/sidechat` 的 `sidechatIsolation`（单一真源，主进程同源）。 */
  async openSidechat(parentId) {
    set({ creating: true, creatingEngine: get().sessions.find((s) => s.id === parentId)?.engine ?? null });
    try {
      // 分支的 plan 隔离与引擎默认思考档由主进程 fork 的 sidechat 路径统一落定
      //（与手机端 sidechat.open 同一条链，见 SessionManager.applySidechatDefaults），
      // 这里只采用返回的最终 meta，不再本地补写 —— 两端各写一份必然漂移。
      const meta = await withIpcTimeout(window.cyberslots.sessionFork(parentId, { sidechat: true }), translate('opOpenSidechat'));
      set((s) => ({
        sessions: [meta, ...s.sessions.filter((x) => x.id !== meta.id)],
        ui: { ...s.ui, [meta.id]: seedMetaMode(s.ui[meta.id], meta) },
        sidechats: { ...s.sidechats, [parentId]: [...(s.sidechats[parentId] ?? []), meta.id] },
        efforts: meta.effort ? { ...s.efforts, [meta.id]: meta.effort } : s.efforts,
      }));
      get().hydrateSession(meta.id);
      // 预热分支引擎（fork 只建元数据、不启动进程；已在跑时主进程 warmUp 为空操作）。
      void window.cyberslots.sessionWarmUp(meta.id);
      return meta.id;
    } finally {
      set({ creating: false, creatingEngine: null });
    }
  },

  async closeSidechat(branchId) {
    // 关 tab 即清理：分支是阅后即焚的只读问答，直接删会话；
    // sidechats 映射由 deleteSession 内统一摘除。
    await get().deleteSession(branchId);
  },

  addTerminal(sessionId, cwd) {
    const id = crypto.randomUUID();
    set((s) => ({
      terminals: { ...s.terminals, [sessionId]: [...(s.terminals[sessionId] ?? []), { id, cwd }] },
    }));
    return id;
  },

  removeTerminal(sessionId, termId) {
    void window.cyberslots.terminalDispose(termId); // 同步杀掉后端 PTY
    set((s) => ({
      terminals: { ...s.terminals, [sessionId]: (s.terminals[sessionId] ?? []).filter((t) => t.id !== termId) },
    }));
  },

  toggleSidebar() {
    const next = !get().sidebarCollapsed;
    localStorage.setItem('cs.sidebarCollapsed', next ? '1' : '0');
    // 网页调试模式期间用户手动切侧栏：把最新选择记为退出时恢复目标，
    // 否则退出调试模式会把侧栏弹回进入前的旧状态，覆盖用户手动操作。
    set({ sidebarCollapsed: next, ...(get().dockFocus ? { dockFocusSidebar: next } : {}) });
  },

  setWsCollapsed(collapsed) {
    try {
      localStorage.setItem(WS_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {}
    set({ wsCollapsed: collapsed });
  },

  setProjCollapsed(collapsed) {
    try {
      localStorage.setItem(PROJ_COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {}
    set({ projCollapsed: collapsed });
  },

  toggleWorkspaceCollapse(workspaceId) {
    const next = !get().collapsedWorkspaces[workspaceId];
    const map = { ...get().collapsedWorkspaces, [workspaceId]: next };
    persistJsonMap(COLLAPSED_WORKSPACES_KEY, map);
    set({ collapsedWorkspaces: map });
  },

  toggleProjectCollapse(projectKey) {
    const next = !get().collapsedProjects[projectKey];
    const map = { ...get().collapsedProjects, [projectKey]: next };
    persistJsonMap(COLLAPSED_PROJECTS_KEY, map);
    set({ collapsedProjects: map });
  },

  toggleAllWorkspacesCollapse() {
    const s = get();
    const workspaces = s.settings?.workspaces ?? [];
    if (workspaces.length === 0) return;
    // 判断是否全部二级工作区都已展开（全为 false/undefined）
    const allExpanded = workspaces.every((w) => !s.collapsedWorkspaces[w.id]);
    const nextCollapsed = allExpanded; // 全展开 -> 全部折叠；否则 -> 全部展开
    const map: Record<string, boolean> = { ...s.collapsedWorkspaces };
    for (const w of workspaces) {
      map[w.id] = nextCollapsed;
    }
    persistJsonMap(COLLAPSED_WORKSPACES_KEY, map);
    if (!nextCollapsed && s.wsCollapsed) {
      try {
        localStorage.setItem(WS_COLLAPSED_KEY, '0');
      } catch {}
    }
    set({
      collapsedWorkspaces: map,
      ...(nextCollapsed ? {} : { wsCollapsed: false }),
    });
  },

  toggleAllProjectsCollapse() {
    const s = get();
    // 目标集合与侧栏按钮文案判据共用同一真源（workspaceContext.liveProjectKeys）：
    // 排除归档会话与工作区归属会话，保证「看到什么就折叠/展开什么」。
    const projectKeys = liveProjectKeys(s.sessions, s.settings?.workspaces ?? []);
    if (projectKeys.size === 0) return;
    const allExpanded = Array.from(projectKeys).every((k) => !s.collapsedProjects[k]);
    const nextCollapsed = allExpanded;
    const map: Record<string, boolean> = { ...s.collapsedProjects };
    for (const k of projectKeys) {
      map[k] = nextCollapsed;
    }
    persistJsonMap(COLLAPSED_PROJECTS_KEY, map);
    if (!nextCollapsed && s.projCollapsed) {
      try {
        localStorage.setItem(PROJ_COLLAPSED_KEY, '0');
      } catch {}
    }
    set({
      collapsedProjects: map,
      ...(nextCollapsed ? {} : { projCollapsed: false }),
    });
  },

  toggleDockFocus() {
    // 只写内存态，不碰 localStorage 的侧栏持久偏好 —— 中途崩溃/强退不会把
    // 调试模式的临时收起固化成用户偏好；用户期间手动动过侧栏也以记忆为准。
    if (get().dockFocus) {
      const prev = get().dockFocusSidebar;
      set({ dockFocus: false, dockFocusSidebar: null, ...(prev === null ? {} : { sidebarCollapsed: prev }) });
    } else {
      set({ dockFocus: true, dockFocusSidebar: get().sidebarCollapsed, sidebarCollapsed: true });
    }
  },

  requestSidebarReveal(sessionId) {
    set((s) => ({ sidebarReveal: { sessionId, nonce: (s.sidebarReveal?.nonce ?? 0) + 1 } }));
  },
  setExternalProjectTarget(target) {
    try {
      if (target) sessionStorage.setItem(EXTERNAL_PROJECT_TARGET_KEY, JSON.stringify(target));
      else sessionStorage.removeItem(EXTERNAL_PROJECT_TARGET_KEY);
    } catch {
      // sessionStorage 不可用时仅保留内存态，不能影响目录打开。
    }
    set({ externalProjectTarget: target });
  },
  setSearchPanelOpen(open, cause) {
    const prev = get().sidebarSearchOpen;
    // 幂等：同值写入不触发渲染、不重复记日志（键盘 auto-repeat 会高频打这里）。
    if (prev === open) return;
    // 归因埋点（本函数是 sidebarSearchOpen 的唯一写入者）：「刚关掉的搜索框自己又
    // 弹出来」类反馈此前无任何日志可查，只能靠读代码猜。
    rlog.info('ui.search', 'search panel toggled', { open, cause });
    set({ sidebarSearchOpen: open });
  },
  setMissionZoomSessionId(id) {
    set({ missionZoomSessionId: id });
  },
  closeNavigationOverlays() {
    get().cancelWarmUpSessionDebounced();
    // 搜索面板也走单一写入者（带 navigate 归因）；其余覆盖层仍是纯布尔位。
    get().setSearchPanelOpen(false, 'navigate');
    set({
      settingsOpen: false,
      usageOpen: false,
      archivedOpen: false,
      cronOpen: false,
      // 定时任务面板的会话作用域子状态与面板自身 close 同口径全清 ——
      // 只关面板不清过滤/草稿，下次打开会带着上一个会话的残留（见 ScheduledView.close）。
      cronAttachSessionId: null,
      cronListSessionId: null,
      cronEditTask: null,
      // worktree 合流面板自带「切会话即收」语义，但只在 activeSessionId 变化时触发；
      // 停在落地页/看板（已经 null）时导航不会触发，必须由导航出口显式收起。
      worktreeMergeSessionId: null,
      // 总控台 Quick Zoom 弹窗（window 级）：任何导航切换主视图/打开设置/选会话时同步关闭。
      missionZoomSessionId: null,
    });
    const raceStore = useRaceStore.getState();
    raceStore.closeSetup();
    raceStore.closeTune();
  },
  openSettings(opts) {
    // 反向叠加防护：cron/归档等 z-40 覆盖层盖着时点 Ctrl+, 开设置页（z-30），
    // 表现为「快捷键没反应」。先清掉其它覆盖层再开设置。
    get().closeNavigationOverlays();
    set({
      settingsOpen: true,
      settingsFocusEngine: opts?.engine ?? null,
      settingsFocusCategory: opts?.category ?? null,
    });
  },
  clearSettingsFocusEngine() {
    set({ settingsFocusEngine: null });
  },
  clearSettingsFocusCategory() {
    set({ settingsFocusCategory: null });
  },
  openNewSession(options) {
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
    raceStore.closeRace();
    // 覆盖层必须先关：设置页等全屏覆盖层会盖住新建会话落地页，不关会表现为
    // 「右键打开目录/托盘新建会话后什么都没发生」，用户得手动退出设置页
    // （2026-09-15 用户实测反馈）。
    get().closeNavigationOverlays();
    if (options?.project !== undefined) get().setExternalProjectTarget(options.project);
    set({
      activeSessionId: null,
      dashboardOpen: false,
    });
  },
  openExternalFolder(folderPath) {
    get().openNewSession({ project: { cwd: folderPath, name: pathBaseName(folderPath) } });
    const matched = get().sessions.find(
      (s) => !s.archived && s.chatMode === 'work' && pathKey(sessionProjectKey(s)) === pathKey(folderPath),
    );
    if (matched) {
      get().requestSidebarReveal(matched.id);
    }
  },

  setRightPanel(sessionId, patch) {
    set((s) => ({
      rightPanels: {
        ...s.rightPanels,
        [sessionId]: { open: false, activeTab: 'files', ...s.rightPanels[sessionId], ...patch },
      },
    }));
  },

  requestSearchFocus() {
    set((s) => ({ searchFocusTick: s.searchFocusTick + 1 }));
  },

  setWorkspaceView(sessionId, patch) {
    set((s) => {
      const prev = s.workspaceViews[sessionId];
      const next: WorkspacePanelView = { file: null, diff: null, ...prev, ...patch };
      return { workspaceViews: { ...s.workspaceViews, [sessionId]: next } };
    });
  },

  setFilePreviewView(sessionId, path, view) {
    set((s) => {
      const byPath = { ...(s.filePreviewViews[sessionId] ?? {}) };
      if (view === undefined) delete byPath[path];
      else byPath[path] = view;
      const filePreviewViews = { ...s.filePreviewViews };
      if (Object.keys(byPath).length === 0) delete filePreviewViews[sessionId];
      else filePreviewViews[sessionId] = byPath;
      return { filePreviewViews };
    });
  },

  pushFsEvent(sessionId, ev) {
    set((s) => ({
      fsEvents: { ...s.fsEvents, [sessionId]: [...(s.fsEvents[sessionId] ?? []), { ...ev, nonce: ++chatRuntimeFlags.fsEventNonce }] },
    }));
  },

  consumeFsEvents(sessionId) {
    const pending = get().fsEvents[sessionId];
    if (!pending?.length) return [];
    set((s) => ({ fsEvents: { ...s.fsEvents, [sessionId]: undefined } }));
    return pending;
  },

  moveFilePreviewView(sessionId, oldPath, newPath, dir) {
    set((s) => {
      const byPath = s.filePreviewViews[sessionId];
      if (!byPath) return {};
      const next: Record<string, FilePreviewViewState | undefined> = {};
      let changed = false;
      const hasDraft = (v: FilePreviewViewState | undefined): boolean =>
        v?.draft !== undefined && v.draft !== v.baseline;
      for (const [key, view] of Object.entries(byPath)) {
        const moved = rebasePath(key, oldPath, newPath, dir);
        if (moved === null) {
          next[key] = view;
          continue;
        }
        changed = true;
        // 目标键已有快照（罕见：该路径曾被打开过且遗留快照）时**不得静默丢草稿**：
        // 未保存改动优先保留；两边都是草稿则认被迁移者（用户刚操作的那一份）。
        const existing = next[moved];
        if (existing !== undefined && hasDraft(existing) && !hasDraft(view)) continue;
        next[moved] = view;
      }
      if (!changed) return {};
      return { filePreviewViews: { ...s.filePreviewViews, [sessionId]: next } };
    });
  },

  setPlanPreview(sessionId, messageId) {
    set((s) => ({ planPreview: { ...s.planPreview, [sessionId]: messageId } }));
  },

  ...createChatWebActions(set, get),

  snoozeDecision(sessionId, requestId) {
    set((s) => {
      const cur = s.snoozedDecisions[sessionId] ?? [];
      if (cur.includes(requestId)) return {};
      return { snoozedDecisions: { ...s.snoozedDecisions, [sessionId]: [...cur, requestId] } };
    });
  },

  resumeDecisions(sessionId) {
    set((s) => {
      if (!s.snoozedDecisions[sessionId]?.length) return {};
      const next = { ...s.snoozedDecisions };
      delete next[sessionId];
      return { snoozedDecisions: next };
    });
  },

  dismissPlan(sessionId, signature) {
    const next = { ...get().planDismissed, [sessionId]: signature };
    persistDismissMap(PLAN_DISMISS_KEY, next);
    set({ planDismissed: next });
  },

  dismissChanges(sessionId, signature) {
    const next = { ...get().dismissedChanges, [sessionId]: signature };
    persistDismissMap(CHANGES_DISMISS_KEY, next);
    set({ dismissedChanges: next });
  },

  dismissShadowRefusal(sessionId, signature) {
    const next = { ...get().dismissedShadowRefusal, [sessionId]: signature };
    persistDismissMap(SHADOW_DISMISS_KEY, next);
    set({ dismissedShadowRefusal: next });
  },

  dismissContextOverflow(sessionId, signature) {
    const next = { ...get().dismissedContextOverflow, [sessionId]: signature };
    persistDismissMap(CTX_OVERFLOW_DISMISS_KEY, next);
    set({ dismissedContextOverflow: next });
  },

  dismissTower(sessionId, signature) {
    const next = { ...get().dismissedTower, [sessionId]: signature };
    persistDismissMap(TOWER_DISMISS_KEY, next);
    set({ dismissedTower: next });
  },

  dismissSwarm(sessionId, signature) {
    const next = { ...get().dismissedSwarm };
    if (signature) next[sessionId] = signature;
    else delete next[sessionId];
    persistDismissMap(SWARM_DISMISS_KEY, next);
    set({ dismissedSwarm: next });
  },

  dismissWorkflowRail(sessionId, signature) {
    const next = { ...get().workflowDismissed };
    // 空签名 = 撤销隐藏：删键而不是记空串（读取侧 `signature === dismissed`，
    // 留空串虽不会误匹配，但会让签名表里多一条永不生效的脏记忆）。
    if (signature) next[sessionId] = signature;
    else delete next[sessionId];
    persistDismissMap(WORKFLOW_DISMISS_KEY, next);
    set({ workflowDismissed: next });
  },

  dismissBackgroundRail(sessionId, signature) {
    // 会话级瞬态记忆（不落 localStorage）：任务结构签名变化即自动重现；
    // 跨重启保留没有意义（重启后引擎台账与消息流都会重新对账）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, backgroundRailDismissed: signature }));
  },

  requestModelPicker(sessionId) {
    set((s) => ({ modelPickerRequests: { ...s.modelPickerRequests, [sessionId]: (s.modelPickerRequests[sessionId] ?? 0) + 1 } }));
  },

  refreshSessionChanges(sessionId) {
    set((s) => ({ changesRefreshTick: { ...s.changesRefreshTick, [sessionId]: (s.changesRefreshTick[sessionId] ?? 0) + 1 } }));
  },

  ...createChatManageActions(set, get),

  /** 关闭「历史超出目标窗口」决策框（取消）：不 fork、不建会话，原会话不变。 */
  closeEngineSwitchOver() {
    if (get().engineSwitchOver) set({ engineSwitchOver: null });
  },

  /** 决策框选「正文全留」：显式有损交接（用户自己选的档位，不是我们替他选的）→
   *  真正 fork 并清决策态。清态放在 fork 之前：fork 失败时 Toast 已弹出，
   *  弹窗不该继续挂着（否则用户会以为还没执行）。
   *  2026-09-27：原先并列的「仅带最近 N 轮」已按用户口径删除（整轮丢弃正文）。 */
  /** 决策框选「正文全留」（唯一有损档）：取舍由主进程按预检同一个
   *  serializeHistoryFitted 算，渲染层不传切点（传了就是第二份口径，框里的数与
   *  真正带的量会劈叉）。 */
  async confirmEngineSwitchKeepProse() {
    const pending = get().engineSwitchOver;
    if (!pending) return;
    set({ engineSwitchOver: null });
    await get().forkToEngine(pending.sessionId, pending.engine, { ...pending.opts, handover: { mode: 'keep-prose' } });
  },

  async compactSession(sessionId) {
    const id = sessionId ?? get().activeSessionId;
    if (!id) return;
    // 能力快照前置门（单一真源 = 主进程 capabilities.compact）：不支持的引擎
    // **不发必败 IPC**，直接给明确文案（`!== false` 与移动端同解；undefined =
    // 会话未启动过，按支持处理，启动后快照纠正）。
    if (get().sessions.find((m) => m.id === id)?.capabilities?.compact === false) {
      showToast({ message: `⚠️ ${translate('compactUnsupported')}`, kind: 'warn' });
      return;
    }
    // 支持引擎的失败仍显性提示（剥掉 ipcRenderer.invoke 的包装前缀取主进程原消息）。
    try {
      await window.cyberslots.sessionCompact(id);
    } catch (err) {
      showCompactSessionError(err);
    }
  },

  async sendPrompt(text, attachments, selections, xagentDispatch?: XAgentDispatchSpec) {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    await get().sendPromptTo(activeSessionId, text, attachments, undefined, selections, undefined, 'user', undefined, xagentDispatch);
  },

  async sendPromptTo(sessionId, text, attachments, enginePrefix, selections, webDebugCard, origin = 'user', ack?: 'dispatch', xagentDispatch?: XAgentDispatchSpec) {
    const { efforts } = get();
    // 任何经渲染层的新发送都视为用户/队列接管：清掉重试终态（含 exhausted）。
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    const typedText = text;
    // 选区引用序列化后注在正文最前（上下文在前、提问在后；
    // 引擎前缀/机器人指令仍保持最前）。
    text = serializeSelections(selections, get().settings?.language === 'en' ? 'en' : 'zh') + text;
    // enginePrefix（如 sidechat 只读指令）不入气泡，仅随请求下发。
    const sessionMeta = get().sessions.find((m) => m.id === sessionId);
    // 已归档会话只读：渲染层兜底拦截用户来源发送（不插乐观气泡，直接抛错），
    // cron/auto 等自动化来源仍走原链路。
    if (sessionMeta?.archived && origin === 'user') {
      throw new Error(
        (get().settings?.language ?? 'zh') === 'zh'
          ? '已归档不能继续输入，若需要输入请还原归档'
          : 'This chat is archived — restore it before sending messages',
      );
    }
    // 发送正文不再注入任何子代理委派提示词（swarmBoost 软引导已废除）：
    // 子代理派发交由模型按任务自主决策；kimi KAP 的原生 swarm_mode 由
    // ⚡ SwarmToggle 走 profile 下发，与正文无关。
    const finalText = enginePrefix ? `${enginePrefix}\n\n${text}` : text;
    // 自动化来源先过渲染层安全门：running/awaiting 时不直接投递，转排队等
    // 回合/审批结束后再发（避免先插乐观气泡又被主进程安全门撤回）。starting
    // 不拦截 —— 主进程 prompt 会等启动完成后投递，这里排队反而会滞留到
    // 下个 turn.ended。
    if (isAutomatedPromptOrigin(origin)) {
      const status = get().sessions.find((m) => m.id === sessionId)?.status;
      if (status === 'running' || status === 'awaiting') {
        const queued = await get().enqueueTo(sessionId, typedText, attachments, selections, {
          source: origin === 'cron' ? 'cron' : 'auto',
          xagentDispatch,
          webDebugCard,
        });
        if (!queued) throw new Error('automated prompt enqueue failed');
        return;
      }
    }
    const userMsg: UnifiedMessage = {
      kind: 'user',
      id: crypto.randomUUID(),
      turnId: -1,
      text: typedText,
      attachments,
      selections: selections?.length ? selections : undefined,
      webDebugCard,
      xagentDispatch,
      createdAt: Date.now(),
    };
    // 乐观气泡先上屏；落库由主进程承载（userMessageId 同 id，ops 回声原位替换）。
    set((s) => appendPendingMessage(s, sessionId, userMsg));
    // 本轮计时起点：必须在 sending 置位前盖章（守卫按忙碌态跳过）。
    stampTurnStart(set, get, sessionId);
    // 在途标记：引擎启动中也允许发送（主进程 prompt 会等启动完再投递），
    // 期间后续消息据此走排队，避免并发 prompt 打架。
    set((s) => ({ sending: { ...s.sending, [sessionId]: true } }));
    clearXAgentAskReturn(sessionId);
    // First user message becomes the session title.
    const session = get().sessions.find((s) => s.id === sessionId);
    // 分支（fork / 切引擎）不自动命名：分支标题继承自源会话，首条消息只属于
    // 新分支，拿它覆盖「整段对话的名字」会造成切引擎后提问即改名。
    const firstMessage = !!(session && !session.parentId && isDefaultTitle(session.title));
    if (firstMessage) {
      const sel0 = selections?.[0];
      const selTitle = sel0
        ? isTerminalSelection(sel0)
          ? sel0.fileName
          : isAnnotationSelection(sel0)
            ? sel0.instruction
            : isRaceArtifactSelection(sel0)
              ? sel0.title
              : `${sel0.fileName} ${selectionRangeLabel(sel0)}`
        : '';
      const title = typedText.slice(0, 24) || selTitle || session.title;
      autoTitleSession(get, set, sessionId, typedText, title);
    }
    // 思考深度下发值 = EffortPicker 的显示值（共享解析 src/renderer/src/effort.ts）：
    // 用户未显选档时，界面展示的默认档同样是用户意图 —— 引擎会话档是引擎侧
    // 持久状态（KAP 服务端/claude /effort/omp），重启后 override 清空，
    // 不显式下发会静默沿用残留档，界面与实际运行脱节。explicit=false（opencode
    // 目录无默认档字段且未显选）或 undefined（无档位面）→ 不下发，跟随引擎当前档。
    const effortMeta = get().sessions.find((m) => m.id === sessionId);
    const effortModels = get().ui[sessionId]?.models;
    const defaultActiveModel =
      !effortModels?.current && !effortMeta?.modelId && effortMeta
        ? engineModelDefault(effortMeta.engine, {
            snap: null,
            settings: get().settings ?? undefined,
            ompCatalog: get().ompCatalog ?? null,
            ocCatalog: get().opencodeCatalog ?? null,
            dshCatalog: get().dshCatalog ?? null,
            piModels: get().piModels,
            antigravityModels: antigravityModelsForSession(get(), effortMeta.antigravityAccountSlot),
            lang: get().settings?.language ?? 'zh',
          })
        : '';
    const effectiveEffort = resolveEffectiveEffort({
      engine: effortMeta?.engine,
      override: efforts[sessionId],
      activeModel: effortModels?.current || effortMeta?.modelId || defaultActiveModel || effortModels?.available[0] || '',
      kimiModels: get().kimiModels,
      codexCatalog: get().codexCatalog,
      codexDefaultEffort: get().codexDefaultEffort,
      kimiCatalog: effortModels?.catalog,
      opencodeCatalog: get().opencodeCatalog,
      ompCatalog: get().ompCatalog,
      dshCatalog: get().dshCatalog,
      piModels: get().piModels,
      antigravityModels: antigravityModelsForSession(get(), effortMeta?.antigravityAccountSlot),
      ompThinking: get().ui[sessionId]?.thinking,
    });
    try {
      const delivery = await window.cyberslots.sessionPrompt({
        sessionId,
        text: finalText,
        // 气泡/落库用显示文本（用户真正打的那段）：引擎信封与只读护栏只随
        // 请求下发，落库后会被气泡渲染成用户自己说的话（且 undo/重发会再拼
        // 一遍信封 → 双份快照）。
        displayText: typedText,
        attachments,
        effort: effectiveEffort && effectiveEffort.explicit ? effectiveEffort.value : undefined,
        userMessageId: userMsg.id,
        origin,
        ack,
        // 用户消息完整字段随调用下发：主进程权威消息库据此落库（渲染层只是视图）。
        selections: userMsg.selections,
        webDebugCard: userMsg.webDebugCard,
        xagentDispatch: userMsg.xagentDispatch,
      }).catch(async (err) => {
        if (isXAgentDispatchUnavailableError(err)) {
          removePendingMessage(set, sessionId, userMsg.id);
          set((s) => ({
            composerDrafts: {
              ...s.composerDrafts,
              [sessionId]: {
                text: typedText,
                attachments,
                selections,
                xagentDispatch: withoutXAgentDispatchId(xagentDispatch),
                nonce: Date.now(),
              },
            },
          }));
          showToast({ message: translate('xagentUnavailable'), kind: 'warn' });
          if (ack === 'dispatch') throw err;
          return;
        }
        // workspaceTrust 卡口兜底（历史会话懒唤醒触发）：撤回乐观气泡，
        // 弹信任框，确认信任后整体重发本条（避免重复消息）。
        if (String(err?.message ?? err).includes('UNTRUSTED_WORKSPACE')) {
          const m = get().sessions.find((x) => x.id === sessionId);
          removePendingMessage(set, sessionId, userMsg.id);
          // dispatch ack 的调用方必须知道「尚未投递」；steerQueued 会把恢复动作
          // 接回自身，避免这里吞掉信任等待并误删队列项。
          if (ack === 'dispatch') throw err;
          if (m?.cwd) {
            useTrustStore.getState().requestTrust({
              engine: m.engine,
              cwd: m.cwd,
              resume: () => get().sendPromptTo(sessionId, typedText, attachments, enginePrefix, selections, webDebugCard, origin, ack, xagentDispatch),
            });
          }
          return;
        }
        // 主进程安全门复验拦截（转写/启动期间会话变忙）：撤回乐观气泡；
        // ack==='dispatch' 时将错误交给统一投递入口（deliverOrQueuePromptImpl）等待权威入队并
        // 如实返回 'queued'|'failed'（绝不伪报 'sent'）；其余直调方同步 await 入队并在失败时上抛。
        if (String(err?.message ?? err).includes(AUTOMATED_PROMPT_BLOCKED) && isAutomatedPromptOrigin(origin)) {
          removePendingMessage(set, sessionId, userMsg.id);
          if (ack === 'dispatch') throw err;
          const queued = await get().enqueueTo(sessionId, typedText, attachments, selections, {
            source: origin === 'cron' ? 'cron' : 'auto',
            xagentDispatch,
            webDebugCard,
          });
          if (!queued) throw err;
          return;
        }
        // 主进程早期拒绝（undoing/compacting/worktree/closing/archived 或引擎未受理前抛错）
        // 不会补发 session.dispatchAborted；此处统一撤销乐观层的待确认气泡（若主进程已落库并回声，
        // pendingMessages 中本已无该 id，绝不影响权威消息列表）。
        removePendingMessage(set, sessionId, userMsg.id);
        // superseded（并发总闸拒绝）由调用方按场景静默吞，
        // 此处不重复记 error。
        if (!String(err?.message ?? err).includes('superseded')) {
          rlog.error('chat', 'sessionPrompt ipc failed', { sessionId, chars: finalText.length }, err);
        }
        throw err;
      });
      if (ack === 'dispatch' && delivery?.delivered === false) {
        removePendingMessage(set, sessionId, userMsg.id);
        throw new Error('prompt not delivered');
      }
    } finally {
      set((s) => ({ sending: { ...s.sending, [sessionId]: false } }));
    }
  },

  async sendRaceResult(sessionId, result) {
    const lang = (get().settings?.language ?? 'zh') as 'zh' | 'en';
    const delivery = {
      delivered: result.delivered,
      overridden: result.overridden,
      auditPassed: result.auditPassed,
      repairRound: result.repairRound,
      version: result.version,
      finalPlan: result.finalPlan,
    };
    // **交付态翻案走主进程权威**（不再在渲染层视图里"合并"）：一场赛马可能发
    // 两次结果（先「未交付」，用户事后人工放行再发一次「已交付（人工放行）」）。
    // 旧实现在**视图**里找同 raceId 的卡就地替换 —— 落库的仍是旧态，渲染层一
    // 重启就从磁盘水合回「未交付」，导出/搜索/换引擎种子也读到自相矛盾的正文
    //（2026-09-30 用户报障）。判据必须在权威侧：主进程确有该卡即就地改写并去重。
    //
    // **顺序红线**：patch 必须先于 announceSystem 完成 —— 手机端的三段式
    // refetch 由该公告的 noteAppended 驱动，反序会 refetch 到旧值且不再自动重取。
    let patched = false;
    try {
      patched = await window.cyberslots.sessionRaceResultPatch({ sessionId, raceId: result.raceId, delivery, lang });
    } catch (err) {
      // 翻案失败不该阻断交付：退化为「按首次交付落库」，卡状态由加载期收敛兜底。
      rlog.error('chat', 'sessionRaceResultPatch ipc failed', { sessionId, raceId: result.raceId }, err);
    }
    if (patched) {
      announceSystem(
        sessionId,
        lang === 'zh'
          ? `赛马成果已人工放行交付（最终方案 v${result.version}）。`
          : `Race results delivered via manual override (final plan v${result.version}).`,
      );
      return;
    }
    // 主进程无卡 = 首次交付：走正常落库路径（append + 通知引擎）。
    // 守卫只该守这条真会向引擎注入 prompt 的路径 —— 放在函数最上方会让
    // 「宿主正忙时放行」变成卡永远陈旧（宿主常驻不淘汰，加载期收敛也够不着，
    // 只能重启才修好），而上面的 patch 是元数据直写、不需要会话空闲。
    const hostStatus = get().sessions.find((m) => m.id === sessionId)?.status;
    if (hostStatus === 'running' || hostStatus === 'awaiting') {
      throw new Error(`${AUTOMATED_PROMPT_BLOCKED}:${hostStatus}`);
    }
    const engineText = buildRaceResultReport(
      { ...delivery, prompt: result.prompt },
      lang,
    );
    // user 消息携带 raceResult 标记 —— UI 渲染为赛马结果卡片，而非普通用户气泡。
    // text 存完整汇报文本（持久化 + compact 时保留语义）。
    const userMsg: UnifiedMessage = {
      kind: 'user',
      id: crypto.randomUUID(),
      turnId: -1,
      text: engineText,
      createdAt: Date.now(),
      raceResult: result,
    };
    // 乐观气泡先上屏；落库由主进程承载（userMessageId 同 id，ops 回声原位替换）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, messages: [...ui.messages, userMsg] }));
    // 本轮计时起点：必须在 sending 置位前盖章（守卫按忙碌态跳过）。
    stampTurnStart(set, get, sessionId);
    set((s) => ({ sending: { ...s.sending, [sessionId]: true } }));
    try {
      await window.cyberslots.sessionPrompt({
        sessionId,
        text: engineText,
        userMessageId: userMsg.id,
        origin: 'auto',
        // 赛马结果卡随用户消息落库（主进程权威消息库）。
        raceResult: result,
      }).catch((err) => {
        // 主进程复验仍被安全门拦截：撤回未送达的结果卡，再交给调用方降级公告。
        if (String(err?.message ?? err).includes(AUTOMATED_PROMPT_BLOCKED)) {
          mutateUi(set, sessionId, (ui) => ({ ...ui, messages: ui.messages.filter((x) => x.id !== userMsg.id) }));
        }
        rlog.error('chat', 'sendRaceResult prompt failed', { sessionId, raceId: result.raceId }, err);
        throw err;
      });
    } finally {
      set((s) => ({ sending: { ...s.sending, [sessionId]: false } }));
    }
  },

  addSelection(sessionId, sel) {
    set((s) => {
      const list = s.selections[sessionId] ?? [];
      // 同出处同内容不重复添加（文件按路径+行号，终端按 tab+快照，赛马产物按
      // raceId+类别+正文快照 —— finalPlan 重定稿出新版本后正文变化、允许再引用；
      // 避免卡片刷屏 —— 同一产物两处入口连点会插两颗相同胶囊）。
      const dup = list.some((x) => {
        if (isAnnotationSelection(sel) || isAnnotationSelection(x)) {
          return isAnnotationSelection(sel) && isAnnotationSelection(x)
            ? x.id === sel.id || (x.instruction === sel.instruction && x.url === sel.url)
            : false;
        }
        if (isTerminalSelection(sel) && isTerminalSelection(x)) {
          return x.termId === sel.termId && x.text === sel.text;
        }
        if (isCodeSelection(sel) && isCodeSelection(x)) {
          return x.path === sel.path && x.startLine === sel.startLine && x.endLine === sel.endLine;
        }
        if (isRaceArtifactSelection(sel) && isRaceArtifactSelection(x)) {
          return x.raceId === sel.raceId && x.artifactKind === sel.artifactKind && x.text === sel.text;
        }
        return false;
      });
      if (dup) return {};
      return { selections: { ...s.selections, [sessionId]: [...list, sel] } };
    });
  },

  removeSelection(sessionId, id) {
    set((s) => ({
      selections: { ...s.selections, [sessionId]: (s.selections[sessionId] ?? []).filter((x) => x.id !== id) },
    }));
  },

  clearSelections(sessionId) {
    set((s) => ({ selections: { ...s.selections, [sessionId]: [] } }));
  },

  async cancel() {
    const { activeSessionId } = get();
    if (activeSessionId) await get().cancelSession(activeSessionId);
  },

  async cancelTurnRetry(sessionId) {
    // 乐观清态：主进程随后会补 turn.retry.cancelled 事件并落错误卡状态。
    set((s) => ({ turnRetry: { ...s.turnRetry, [sessionId]: undefined } }));
    try {
      await window.cyberslots.sessionRetryCancel(sessionId);
    } catch (err) {
      rlog.warn('chat', 'sessionRetryCancel ipc failed', { sessionId, err: String(err) });
    }
  },

  async cancelSession(sessionId) {
    if (get().cancelling[sessionId]) return;
    set((s) => ({ cancelling: { ...s.cancelling, [sessionId]: true } }));
    let failed = false;
    try {
      const res = await window.cyberslots.sessionCancel(sessionId);
      if (res?.goalPauseFailed) {
        const lang = get().settings?.language ?? 'zh';
        showToast({
          message:
            lang === 'zh'
              ? '⚠ 已发停止，但 goal 暂停失败：引擎可能自动续跑；若再次运行请再点一次停止。'
              : '⚠ Stop sent, but goal pause failed — the engine may auto-continue; press stop again if it resumes.',
          kind: 'warn',
        });
      }
    } catch (err) {
      // 中止被引擎拒绝/请求失败必须显性化 — 静默吞掉的话「点停止没反应」无从排查。
      failed = true;
      const emsg = stripIpcError(err);
      showToast({
        message: (get().settings?.language ?? 'zh') === 'zh' ? `⚠ 中止失败：${emsg}` : `⚠ Cancel failed: ${emsg}`,
        kind: 'warn',
      });
    } finally {
      // 请求本身失败 → 立刻复位，允许用户重试；只有请求成功才进入「等待引擎收尾」。
      if (failed) {
        clearCancelling(set, sessionId);
        return;
      }
      const meta = get().sessions.find((m) => m.id === sessionId);
      // 引擎已不在运行 → 立刻复位；仍在 running/awaiting → 保持「正在停止」
      // 直到 turn.ended / 状态回落，避免 ACP notify 型 cancel 立刻复位导致连点。
      if (!meta || (meta.status !== 'running' && meta.status !== 'awaiting')) {
        clearCancelling(set, sessionId);
        return;
      }
      const existing = cancelWatchdogs.get(sessionId);
      if (existing) clearTimeout(existing);
      cancelWatchdogs.set(
        sessionId,
        setTimeout(() => {
          if (!get().cancelling[sessionId]) return;
          const lang = get().settings?.language ?? 'zh';
          showToast({
            message:
              lang === 'zh'
                ? '⚠ 引擎长时间未确认停止（回合可能仍在运行）；按钮已恢复，可再次停止或检查引擎。'
                : '⚠ Engine did not confirm the stop for a long time (the turn may still be running); the button is back — stop again or check the engine.',
            kind: 'warn',
          });
          clearCancelling(set, sessionId);
        }, 15_000),
      );
    }
  },

  async undoToMessage(sessionId, messageId) {
    if (get().undoing[sessionId]) return;
    // 已归档会话只读：回退入口已在 UI 隐藏，这里兜底拦截竞态/直接调用。
    if (get().sessions.find((m) => m.id === sessionId)?.archived) return;
    set((s) => ({ undoing: { ...s.undoing, [sessionId]: true } }));
    try {
      const removed = await window.cyberslots.sessionUndo(sessionId, messageId);
      bumpSwarmRefreshSeq(sessionId);
      clearSessionSwarmDismiss(set, get, sessionId);
      mutateUi(set, sessionId, (ui) => {
        const idx = ui.messages.findIndex((m) => m.kind === 'user' && m.id === messageId);
        return idx < 0
          ? { ...ui, swarmSnapshot: undefined }
          : { ...ui, swarmSnapshot: undefined, messages: ui.messages.slice(0, idx) };
      });
      set((s) => ({
        composerDrafts: {
          ...s.composerDrafts,
          [sessionId]: { text: removed.text, attachments: removed.attachments, selections: removed.selections, goal: removed.sentAsGoal || undefined, xagentDispatch: withoutXAgentDispatchId(removed.xagentDispatch), nonce: Date.now() },
        },
      }));
    } catch (err) {
      // 弹窗确认后可能已切走：这里显性化错误，不依赖确认弹窗仍挂载。
      const emsg = stripIpcError(err);
      // 主进程库里该提问已不存在 = 本端视图持陈旧历史（另一端回退过、本端截断
      // 通知漏收/被吞），**或**该气泡是渲染层本地构造、从未落库的幽灵
      //（投递期中止/引擎启动失败 → 主进程 appendUser 从未执行）。
      // 这是一次**视图与库分叉**的证据，不只是「回退失败」：不收敛的话幽灵会
      // 一直留着、用户反复点它反复失败。两步收口：
      //  ① 就地按 id 移除该气泡 —— 主进程已**权威否定**这条消息的存在，
      //     不是启发式判断（同 applySessionMessagesTruncated 的按 id 截断口径）；
      //  ② 强制重水合对齐 —— 收敛同 id 之外的其它陈旧段（turnId>=0 的跨端幽灵）。
      // 顺序有讲究：先移除再水合，水合合并时该 id 已不在 live 里，不会被
      // mergeHydratedMessages 的「保留 turnId===-1 本地消息」规则再放行一次。
      if (/未找到该提问|Question message not found/i.test(emsg)) {
        mutateUi(set, sessionId, (ui) => ({
          ...ui,
          messages: ui.messages.filter((m) => m.id !== messageId),
        }));
        get().hydrateSession(sessionId, { force: true });
      }
      showToast({
        message:
          (get().settings?.language ?? 'zh') === 'zh'
            ? `⚠ 回退失败：${emsg}`
            : `⚠ Undo failed: ${emsg}`,
        kind: 'warn',
      });
      throw err;
    } finally {
      set((s) => ({ undoing: { ...s.undoing, [sessionId]: false } }));
    }
  },

  async setMode(mode, sessionId) {
    await applySessionModeSwitch(set, get, mode, sessionId);
  },

  async setPlanMode(active, sessionId) {
    const targetSessionId = sessionId ?? get().activeSessionId;
    if (!targetSessionId) return;
    // dsh + minimal 会话无 Plan 轴（引擎未挂载 plan-mode）：渲染层在任何调用点
    // 都不把请求 true 发往主进程（UI 按钮已禁用，这里是未来调用点的兜底）。
    const meta = get().sessions.find((m) => m.id === targetSessionId);
    const requested = meta && !planModeSupported(meta.engine, meta.agentPreset) ? false : active;
    try {
      // Main returns the effective plan toggle; sync meta and UI directly.
      const effective = await window.cyberslots.sessionSetPlanMode(targetSessionId, requested);
      set((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === targetSessionId ? { ...m, planMode: effective } : m,
        ),
      }));
      mutateUi(set, targetSessionId, (ui) => ({ ...ui, modes: { ...ui.modes, planMode: effective } }));
    } catch (err) {
      // Same as setMode: surface failures without optimistic UI updates.
      showToast({ message: translate('switchPlanModeFailed', { msg: stripIpcError(err) }), kind: 'warn' });
      return;
    }
  },

  async answerPermission(requestId, optionId) {
    const { activeSessionId } = get();
    if (activeSessionId) {
      await window.cyberslots.sessionAnswerPermission({
        sessionId: activeSessionId,
        requestId,
        optionId,
      });
    }
  },

  async answerPermissionTo(sessionId, requestId, optionId, note) {
    if (planWorktreeBusyIds.has(sessionId)) return;
    await window.cyberslots.sessionAnswerPermission({ sessionId, requestId, optionId, note });
    // 乐观标记已应答 — permission.resolved 未必即时回推，卡面按钮需立即定格。
    // 原文回显：`cleanNote` 只做空值判定/哨兵，answeredNote 保原文（不裁首尾空白/
    // 多行，与主进程落库、引擎收到的 value 同源）。
    const cleanNote = note?.trim();
    mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: ui.messages.map((m) => {
        if ((m.kind !== 'permission' && m.kind !== 'ask_user') || m.requestId !== requestId || m.answeredOptionId !== undefined) return m;
        // 多选作答：留 id 集；首项落 answeredOptionId 作未答哨兵。
        if (m.kind === 'ask_user') {
          if (Array.isArray(optionId)) {
            return {
              ...m,
              answeredOptionIds: optionId,
              answeredOptionId: optionId[0] ?? (cleanNote ? '__note__' : CANCELLED_INTERACTION_OPTION_ID),
              answeredNote: cleanNote ? note : m.answeredNote,
            };
          }
          return {
            ...m,
            answeredOptionId: optionId ?? (cleanNote ? '__note__' : CANCELLED_INTERACTION_OPTION_ID),
            answeredNote: cleanNote ? note : m.answeredNote,
          };
        }
        return {
          ...m,
          answeredOptionId: Array.isArray(optionId) ? optionId[0] ?? CANCELLED_INTERACTION_OPTION_ID : optionId ?? CANCELLED_INTERACTION_OPTION_ID,
        };
      }),
    }));
  },

  noteAskUserAnswer(sessionId, requestId, note) {
    // 视图就地更新；落库由随后的 answerPermission（note 透传）在主进程承载。
    mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: ui.messages.map((m) => (m.kind === 'ask_user' && m.requestId === requestId ? { ...m, answeredNote: note } : m)),
    }));
  },

  markPlanImplemented(sessionId, messageId) {
    // 乐观更新视图；主进程落库 + plan-implemented 广播回声（幂等，双端对账）。
    mutateUi(set, sessionId, (ui) => ({
      ...ui,
      messages: ui.messages.map((m) => (m.kind === 'text' && m.id === messageId ? { ...m, planImplemented: true } : m)),
    }));
    void window.cyberslots.sessionMarkPlanImplemented(sessionId, messageId).catch(() => undefined);
  },

  openDashboard() {
    const raceStore = useRaceStore.getState();
    const prevSessionId = get().activeSessionId;
    if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
    raceStore.closeRace();
    // 与新建会话页同款覆盖层清理：Ctrl+D 是全局快捷键，设置页等覆盖层若还盖着，
    // 看板切了也看不见。
    get().closeNavigationOverlays();
    set({ activeSessionId: null, dashboardOpen: true });
  },

  async markSessionRead(id, opts) {
    const fn = window.cyberslots?.sessionMarkRead as
      | ((id: string, opts?: { keepInterrupted?: boolean }) => Promise<void>)
      | undefined;
    if (typeof fn !== 'function') return;
    try {
      await (opts ? fn(id, opts) : fn(id));
    } catch (err) {
      rlog.error('chat', 'markSessionRead failed', { sessionId: id }, err);
      return;
    }
    set((s) => ({
      sessions: s.sessions.map((m) =>
        m.id === id
          ? opts?.keepInterrupted
            ? { ...m, unread: false }
            : { ...m, unread: false, interrupted: undefined }
          : m,
      ),
    }));
  },

  async markSessionsRead(ids) {
    const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)));
    if (uniqueIds.length === 0) return;
    const opts = { keepInterrupted: true } as const;
    const appliedIds: string[] = [];
    try {
      if (typeof window.cyberslots?.sessionMarkReadBatch === 'function') {
        for (let i = 0; i < uniqueIds.length; i += MAX_MARK_READ_BATCH) {
          const chunk = uniqueIds.slice(i, i + MAX_MARK_READ_BATCH);
          const res = await window.cyberslots.sessionMarkReadBatch(chunk, opts);
          if (Array.isArray(res)) appliedIds.push(...res);
          else appliedIds.push(...chunk);
        }
      } else if (typeof window.cyberslots?.sessionMarkRead === 'function') {
        await Promise.all(uniqueIds.map((id) => window.cyberslots.sessionMarkRead(id, opts)));
        appliedIds.push(...uniqueIds);
      }
    } catch (err) {
      rlog.error('chat', 'markSessionsRead failed', { count: uniqueIds.length }, err);
    }
    if (appliedIds.length === 0) return;
    const idSet = new Set(appliedIds);
    set((s) => {
      let changed = false;
      const sessions = s.sessions.map((m) => {
        if (!idSet.has(m.id) || !m.unread) return m;
        changed = true;
        return { ...m, unread: false };
      });
      return changed ? { sessions } : s;
    });
  },

  async retryLast(sessionId) {
    // 已归档会话只读：错误卡重试不发送。
    if (get().sessions.find((m) => m.id === sessionId)?.archived) return false;
    // 未水合时直接读持久化历史（只读，不触碰落盘路径）。
    const ui = get().ui[sessionId];
    const msgs = ui?.hydrated ? ui.messages : await window.cyberslots.sessionMessagesGet(sessionId);
    const lastUser = [...msgs].reverse().find((m) => m.kind === 'user');
    if (!lastUser || lastUser.kind !== 'user') return false;
    await get().sendPromptTo(sessionId, lastUser.text, lastUser.attachments, undefined, lastUser.selections, lastUser.webDebugCard, 'user', undefined, lastUser.xagentDispatch);
    return true;
  },

  async continueTurn(sessionId) {
    return runContinueTurn({
      archived: get().sessions.find((m) => m.id === sessionId)?.archived === true,
      native: () => window.cyberslots.sessionContinue(sessionId),
      fallback: () => get().sendPromptTo(sessionId, translate('continuePrompt')),
      onError: (err) =>
        rlog.warn('chat', 'sessionContinue ipc failed', { sessionId, err: String(err) }),
    });
  },

  ...createChatQueueActions(set, get),

  async setSwarm(sessionId, active) {
    // 乐观翻转；失败回滚（引擎真实状态随后经 swarm.update 回声纠正）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, swarm: active }));
    try {
      await window.cyberslots.sessionSetSwarm(sessionId, active);
    } catch {
      mutateUi(set, sessionId, (ui) => ({ ...ui, swarm: !active }));
    }
  },

  async setTower(sessionId, active, base) {
    // 乐观翻转；失败回滚（引擎真实状态随后经 tower.update 回声纠正）。
    mutateUi(set, sessionId, (ui) => ({ ...ui, tower: active }));
    try {
      await window.cyberslots.sessionSetTower(sessionId, active, base);
      // 开启成功后立即拉一次快照：本对话可能已有自己的塔，
      // mission 数据不该等下一个 Tower* 工具调用才出现。
      if (active) await get().refreshTower(sessionId);
    } catch (err) {
      mutateUi(set, sessionId, (ui) => ({ ...ui, tower: !active }));
      // 塔的失败原因必须如实到用户：实验开关 / 装配 / 状态归属异常都需要
      // 用户先做另一件事，不能概括成一句「操作失败」。
      throw err;
    }
  },

  async refreshTower(sessionId) {
    try {
      const snap = await window.cyberslots.sessionTowerSnapshot(sessionId);
      if (!snap) return;
      mutateUi(set, sessionId, (ui) => ({ ...ui, towerSnapshot: snap }));
    } catch (err) {
      rlog.warn('chat', 'tower snapshot refresh failed', {
        sessionId,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async refreshSwarm(sessionId, opts) {
    const seq = nextSwarmRefreshSeq(sessionId);
    const startSession = get().sessions.find((m) => m.id === sessionId);
    const startEngineSessionId = startSession?.engineSessionId;
    const startEngine = startSession?.engine;
    const startSlot = startSession?.antigravityAccountSlot;
    try {
      const snap = await window.cyberslots?.sessionSwarmSnapshot?.(sessionId);
      if (currentSwarmRefreshSeq(sessionId) !== seq) return;
      const currentSession = get().sessions.find((m) => m.id === sessionId);
      if (!isSwarmSnapshot(snap) || !currentSession) return;
      if (
        currentSession.engine !== startEngine ||
        currentSession.antigravityAccountSlot !== startSlot ||
        currentSession.engineSessionId !== startEngineSessionId
      ) {
        return;
      }
      const prevSnap = get().ui[sessionId]?.swarmSnapshot;
      if (prevSnap && snap.readAt < prevSnap.readAt) return;
      if (snap.status === 'not-initialized' && !prevSnap) return;
      mutateUi(set, sessionId, (ui) => ({ ...ui, swarmSnapshot: snap }));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      rlog.warn('chat', 'swarm snapshot refresh failed', {
        sessionId,
        detail,
      });
      if (opts?.surfaceError && currentSwarmRefreshSeq(sessionId) === seq) {
        showToast({ message: detail, kind: 'warn' });
      }
    }
  },

}));

/** 会话仍是默认标题时按首条消息规则自动命名 —— 赛马直发等「无提问
 *  入口」复用同一套命名（截取式 + 可选 AI 覆盖）。 */
export function autoTitleIfDefault(sessionId: string, sourceText: string): void {
  const session = useChatStore.getState().sessions.find((s) => s.id === sessionId);
  if (!session || session.parentId || !isDefaultTitle(session.title)) return;
  autoTitleSession(
    useChatStore.getState,
    (fn) => useChatStore.setState(fn),
    sessionId,
    sourceText,
    sourceText.slice(0, 24) || session.title,
  );
}

/** 文件链接动作共用的工作区文件解析：校验会话 / work 模式 / 工作区边界，
 *  再交给主进程 fsResolve 在**全部会话根**上定位（不是只认 active cwd）。 */
export function resolveSessionFile(sessionId: string, rawPath: string): Promise<SessionFileResolution> {
  return resolveSessionFileFromSessions(useChatStore.getState().sessions, sessionId, rawPath);
}

// 同步 i18n 订阅端，彻底切断 i18n.ts -> chatStore.ts 的模块级依赖环（契约：DAG 零环）。
setI18nLang(useChatStore.getState().settings?.language);
useChatStore.subscribe((s, prev) => {
  if (s.settings?.language !== prev.settings?.language) {
    setI18nLang(s.settings?.language);
  }
  const nextActive = s.dashboardOpen ? null : s.activeSessionId;
  const prevActive = prev.dashboardOpen ? null : prev.activeSessionId;
  if (nextActive !== prevActive && typeof window !== 'undefined') {
    const fn = window.cyberslots?.sessionSetActive;
    if (fn) void Promise.resolve(fn(nextActive)).catch(() => undefined);
  }
});

// 注册 chatRaceBridge，彻底切断 raceStore.ts -> chatStore.ts 的模块级依赖环（契约：DAG 零环）。
registerChatRaceBridge({
  setSessions(sessions) {
    useChatStore.setState({ sessions });
    reconcileRightDockSessionWidths(sessions.map((m) => m.id));
  },
  announceSystem,
  getWorkspaceAutoTrust() {
    return useChatStore.getState().settings?.workspaceAutoTrust ?? false;
  },
  autoTitleIfDefault,
  getActiveSessionId() {
    return useChatStore.getState().activeSessionId;
  },
});
