/**
 * Preload bridge — exposes the typed CyberSlotsApi to the renderer via
 * contextBridge. Only IPC passthrough; zero logic.
 */

import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron';

import type { CyberSlotsApi, DataDirMigrateProgress, ExternalFolderDelivery, HtmlPreviewPublishRequest, LoginItemStatus, RemoteConfigureRequest, RemotePushDeviceView, RemoteStatusView, WindowChromeState } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import type { AppSettings, CompatAuditSnapshot, ContextMenuStatus, CronRun, CronTask, DshCatalog, EngineCliUpdateProgress, EngineCliUpdateResult, EngineEventEnvelope, BrowserPanelState, ComputerPanelState, NotificationCenterItem, OpencodeCatalog, OpencodeIntegrationsSnapshot, QueuedMessage, ResolvedMode, SessionMeta, SubagentApplyStatus, UnifiedMessage } from '@shared/types';
import type { WebAnnotation, WebAnnotationEvent, WebBookmarkSnapshot, WebDebugEvent, WebDownloadEvent, WebPasswordSaveAsk, WebPermissionAsk, WebPopupBookmarkAction, WebPopupZoomState, WebRecordingEvent, WebShortcutEvent, WebViewState, WebNotifyEvent } from '@shared/webBrowser';
import type { RaceEventEnvelope } from '@shared/race';
import type { RaceDistillEvent } from '@shared/raceDistill';
import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { AdminCustomAcpStoreSnapshot } from '@shared/customAcp';
import type { AppUpdateState } from '@shared/appUpdate';
import type { StarPromptState } from '@shared/starPrompt';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';
import type { XAgentTaskPublicView } from '@shared/xagent';
import type { PromptChangedNotice, PromptImportMode, PromptSaveInput } from '@shared/prompts';
import type { SessionLinkUiStateSnapshot } from '@shared/sessionLink';
import { CHAT_CONTENT_WIDTH_KEY } from '@shared/uiPreferences';

// 首帧主题、缩放与平台标识注入：必须在页面脚本执行前同步设置 <html data-mode> /
// <html data-platform> / `--cs-zoom`，否则深色/白色主题闪烁且 macOS 无法在首帧按正确缩放预留红绿灯安全区。
const csThemeArg = process.argv.find((a) => a.startsWith('--cs-theme='));
const csTheme = csThemeArg?.slice('--cs-theme='.length);
const csZoomArg = process.argv.find((a) => a.startsWith('--cs-zoom='));
const csZoomRaw = Number(csZoomArg?.slice('--cs-zoom='.length));
const csChatWidthArg = process.argv.find((a) => a.startsWith('--cs-chat-width='));
const csChatWidthRaw = Number(csChatWidthArg?.slice('--cs-chat-width='.length));
const navEntry = (
  globalThis as unknown as {
    performance?: { getEntriesByType?: (t: string) => ReadonlyArray<{ type?: string }> };
  }
).performance?.getEntriesByType?.('navigation')?.[0];
const clampInitChatWidth = (raw: number): number => {
  if (!Number.isFinite(raw)) return 768;
  const clamped = Math.max(768, Math.min(1152, raw));
  return Math.max(768, Math.min(1152, Math.round((clamped - 768) / 16) * 16 + 768));
};
const reloadChatWidthRaw = (() => {
  if (navEntry?.type !== 'reload') return undefined;
  try {
    const saved = globalThis.sessionStorage?.getItem(CHAT_CONTENT_WIDTH_KEY);
    if (saved === null || saved === undefined || saved.trim() === '') return undefined;
    const n = Number(saved);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
})();
const csChatWidth =
  reloadChatWidthRaw !== undefined
    ? clampInitChatWidth(reloadChatWidthRaw)
    : csChatWidthArg !== undefined
      ? clampInitChatWidth(csChatWidthRaw)
      : undefined;
const liveZoom =
  navEntry?.type === 'reload' && typeof webFrame?.getZoomFactor === 'function'
    ? webFrame.getZoomFactor()
    : undefined;
const effectiveZoomRaw = typeof liveZoom === 'number' && Number.isFinite(liveZoom) && liveZoom > 0 ? liveZoom : csZoomRaw;
const csZoom = Number.isFinite(effectiveZoomRaw) && effectiveZoomRaw > 0 ? Math.max(0.5, Math.min(2, effectiveZoomRaw)) : undefined;

const earlyExternalFolders: ExternalFolderDelivery[] = [];
const deliveredExternalFolderIds = new Set<number>();
const externalFolderListeners = new Set<(delivery: ExternalFolderDelivery) => void>();
function deliverExternalFolder(delivery: ExternalFolderDelivery): void {
  if (deliveredExternalFolderIds.has(delivery.id)) {
    ipcRenderer.send(IPC.appOpenExternalFolderAck, delivery.id);
    return;
  }
  if (externalFolderListeners.size === 0) {
    if (!earlyExternalFolders.some((item) => item.id === delivery.id) && earlyExternalFolders.length < 64) {
      earlyExternalFolders.push(delivery);
    }
    return;
  }
  deliveredExternalFolderIds.add(delivery.id);
  try {
    for (const listener of [...externalFolderListeners]) listener(delivery);
  } finally {
    ipcRenderer.send(IPC.appOpenExternalFolderAck, delivery.id);
  }
}
ipcRenderer.on(IPC.appOpenExternalFolder, (_e: Electron.IpcRendererEvent, delivery: ExternalFolderDelivery) => {
  deliverExternalFolder(delivery);
});
ipcRenderer.on(IPC.appSelectAll, () => {
  const target = globalThis as unknown as {
    dispatchEvent(event: unknown): boolean;
    KeyboardEvent: new (type: string, init: Record<string, unknown>) => unknown;
  };
  const activeElement = (globalThis as unknown as { document?: { activeElement?: unknown } }).document?.activeElement;
  const eventTarget = (activeElement ?? target) as typeof target;
  const allowed = eventTarget.dispatchEvent(new target.KeyboardEvent('keydown', {
    key: 'a',
    code: 'KeyA',
    metaKey: process.platform === 'darwin',
    ctrlKey: process.platform !== 'darwin',
    bubbles: true,
    cancelable: true,
  }));
  if (allowed) ipcRenderer.send(IPC.appSelectAllFallback);
});
{
  interface PreloadRootDocument {
    documentElement:
      | {
          dataset: Record<string, string>;
          style?: { setProperty(name: string, value: string): void };
        }
      | null
      | undefined;
    addEventListener(
      type: 'DOMContentLoaded',
      listener: () => void,
      options?: { once?: boolean },
    ): void;
  }
  const rootDoc = (globalThis as unknown as { document?: PreloadRootDocument }).document;
  const applyInitialAttrs = (): void => {
    const el = rootDoc?.documentElement;
    if (!el) return;
    el.dataset.platform = process.platform;
    if (csZoom !== undefined) {
      el.style?.setProperty('--cs-zoom', String(csZoom));
    }
    if (csChatWidth !== undefined) {
      el.style?.setProperty('--chat-col-max-w', `${csChatWidth}px`);
      if (csChatWidth > 768) el.dataset.chatWide = '1';
      else delete el.dataset.chatWide;
    }
    if (csTheme === 'dark' || csTheme === 'light' || csTheme === 'white') {
      el.dataset.mode = csTheme;
      // 内置浏览器弹出窗（popup.html）用 data-theme 做自绘 chrome 条配色；
      // 主窗无此选择器，多写一个属性无副作用。
      el.dataset.theme = csTheme;
    }
  };
  if (rootDoc?.documentElement) {
    applyInitialAttrs();
  } else if (rootDoc) {
    rootDoc.addEventListener('DOMContentLoaded', applyInitialAttrs, { once: true });
  }
}

const api: CyberSlotsApi = {
  sessionCreate: (req) => ipcRenderer.invoke(IPC.sessionCreate, req),
  trustCheck: (req) => ipcRenderer.invoke(IPC.trustCheck, req),
  trustConfirm: (req) => ipcRenderer.invoke(IPC.trustConfirm, req),
  sessionList: () => ipcRenderer.invoke(IPC.sessionList),
  sessionPrompt: (req) => ipcRenderer.invoke(IPC.sessionPrompt, req),
  sessionCancel: (sessionId) => ipcRenderer.invoke(IPC.sessionCancel, sessionId),
  sessionCancelSubagents: (sessionId, subagentIds) =>
    ipcRenderer.invoke(IPC.sessionCancelSubagents, sessionId, subagentIds),
  sessionRetryCancel: (sessionId) => ipcRenderer.invoke(IPC.sessionRetryCancel, sessionId),
  sessionRetryNow: (sessionId) => ipcRenderer.invoke(IPC.sessionRetryNow, sessionId),
  sessionWarmUp: (sessionId) => ipcRenderer.invoke(IPC.sessionWarmUp, sessionId),
  sessionSetModel: (sessionId, modelId) => ipcRenderer.invoke(IPC.sessionSetModel, sessionId, modelId),
  sessionTakeover: (sessionId) => ipcRenderer.invoke(IPC.sessionTakeover, sessionId),
  sessionReload: (sessionId) => ipcRenderer.invoke(IPC.sessionReload, sessionId),
  sessionAppendNote: (sessionId, text) => ipcRenderer.invoke(IPC.sessionAppendNote, sessionId, text),
  sessionMarkPlanImplemented: (sessionId, messageId) => ipcRenderer.invoke(IPC.sessionMarkPlanImplemented, sessionId, messageId),
  sessionWorkflowTranscript: (sessionId, messageId, agentId) =>
    ipcRenderer.invoke(IPC.sessionWorkflowTranscript, sessionId, messageId, agentId),
  sessionBackgroundTasks: (sessionId) => ipcRenderer.invoke(IPC.sessionBackgroundTasks, sessionId),
  sessionRaceResultPatch: (req) => ipcRenderer.invoke(IPC.sessionRaceResultPatch, req),
    sessionSetSubagentModel: (sessionId, engine, slug, model) =>
      ipcRenderer.invoke(IPC.sessionSetSubagentModel, sessionId, engine, slug, model),

  sessionSetEffort: (sessionId, effort) => ipcRenderer.invoke(IPC.sessionSetEffort, sessionId, effort),
  sessionSetMode: (sessionId, mode) => ipcRenderer.invoke(IPC.sessionSetMode, sessionId, mode),
  sessionSetPlanMode: (sessionId, active) => ipcRenderer.invoke(IPC.sessionSetPlanMode, sessionId, active),
  sessionSwitchAntigravityAccount: (sessionId, slot) =>
    ipcRenderer.invoke(IPC.sessionSwitchAntigravityAccount, sessionId, slot),
  sessionSwitchProvider: (req) => ipcRenderer.invoke(IPC.sessionSwitchProvider, req),
  sessionAnswerPermission: (req) => ipcRenderer.invoke(IPC.sessionAnswerPermission, req),
  sessionClose: (sessionId) => ipcRenderer.invoke(IPC.sessionClose, sessionId),
  sessionRename: (sessionId, title) => ipcRenderer.invoke(IPC.sessionRename, sessionId, title),
  sessionDelete: (sessionId, opts) => ipcRenderer.invoke(IPC.sessionDelete, sessionId, opts),
  worktreeInspect: (req) => ipcRenderer.invoke(IPC.worktreeInspect, req),
  worktreeDeletePrecheck: (sessionId) => ipcRenderer.invoke(IPC.worktreeDeletePrecheck, sessionId),
  worktreeCurrentBranch: (sessionId) => ipcRenderer.invoke(IPC.worktreeCurrentBranch, sessionId),
  worktreeMergePrecheck: (sessionId) => ipcRenderer.invoke(IPC.worktreeMergePrecheck, sessionId),
  worktreeMergeApply: (sessionId) => ipcRenderer.invoke(IPC.worktreeMergeApply, sessionId),
  worktreeMergeAbort: (sessionId) => ipcRenderer.invoke(IPC.worktreeMergeAbort, sessionId),
  worktreeMergeFinalize: (req) => ipcRenderer.invoke(IPC.worktreeMergeFinalize, req),
  worktreeMergeDispatch: (req) => ipcRenderer.invoke(IPC.worktreeMergeDispatch, req),
  worktreePendingSummary: () => ipcRenderer.invoke(IPC.worktreePendingSummary),
  worktreeQuickCommit: (req) => ipcRenderer.invoke(IPC.worktreeQuickCommit, req),
  gitSessionStatus: (sessionId, opts) => ipcRenderer.invoke(IPC.gitSessionStatus, sessionId, opts),
  gitCommitPlan: (sessionId) => ipcRenderer.invoke(IPC.gitCommitPlan, sessionId),
  gitCommit: (req) => ipcRenderer.invoke(IPC.gitCommit, req),
  gitPush: (req) => ipcRenderer.invoke(IPC.gitPush, req),
  worktreeMigrate: (req) => ipcRenderer.invoke(IPC.worktreeMigrate, req),
  worktreeIsolatePrecheck: (req) => ipcRenderer.invoke(IPC.worktreeIsolatePrecheck, req),
  worktreeBranchToWorktree: (req) => ipcRenderer.invoke(IPC.worktreeBranchToWorktree, req),
  worktreeImplementPlanInWorktree: (req) => ipcRenderer.invoke(IPC.worktreeImplementPlanInWorktree, req),
  worktreeManageList: () => ipcRenderer.invoke(IPC.worktreeManageList),
  worktreeManageRemoveCheckout: (req) => ipcRenderer.invoke(IPC.worktreeManageRemoveCheckout, req),
  worktreeManageDeleteBranch: (req) => ipcRenderer.invoke(IPC.worktreeManageDeleteBranch, req),
  sessionMessagesGet: (sessionId) => ipcRenderer.invoke(IPC.sessionMessagesGet, sessionId),
  sessionMessagesPage: (sessionId, req) => ipcRenderer.invoke(IPC.sessionMessagesPage, sessionId, req),
  sessionHistoryIndex: (sessionId) => ipcRenderer.invoke(IPC.sessionHistoryIndex, sessionId),
  sessionMessagesTail: (sessionId, maxTurns) => ipcRenderer.invoke(IPC.sessionMessagesTail, sessionId, maxTurns),
  sessionMessageTranscript: (sessionId, messageId) =>
    ipcRenderer.invoke(IPC.sessionMessageTranscript, sessionId, messageId),
  sessionMessageToolBlobs: (sessionId, messageId) =>
    ipcRenderer.invoke(IPC.sessionMessageToolBlobs, sessionId, messageId),
  sessionMessageBodyGet: (sessionId, messageId) =>
    ipcRenderer.invoke(IPC.sessionMessageBodyGet, sessionId, messageId),
  sessionSetActive: (sessionId) => ipcRenderer.invoke(IPC.sessionSetActive, sessionId),
  sessionSearch: (req) => ipcRenderer.invoke(IPC.sessionSearch, req),
  sessionExport: (sessionId) => ipcRenderer.invoke(IPC.sessionExport, sessionId),
  sessionExportLogs: (sessionId) => ipcRenderer.invoke(IPC.sessionExportLogs, sessionId),
  sessionFork: (sessionId, opts) => ipcRenderer.invoke(IPC.sessionFork, sessionId, opts),
  sessionPromoteSidechat: (sidechatId, opId) => ipcRenderer.invoke(IPC.sessionPromoteSidechat, sidechatId, opId),
  sessionForkEngine: (sessionId, engine, opts) => ipcRenderer.invoke(IPC.sessionForkEngine, sessionId, engine, opts),
  sessionEngineSwitchPlan: (sessionId, engine, opts) => ipcRenderer.invoke(IPC.sessionEngineSwitchPlan, sessionId, engine, opts),
  sessionCompact: (sessionId) => ipcRenderer.invoke(IPC.sessionCompact, sessionId),
  sessionContinue: (sessionId) => ipcRenderer.invoke(IPC.sessionContinue, sessionId),
  sessionShadowRefusal: (sessionId) => ipcRenderer.invoke(IPC.sessionShadowRefusal, sessionId),
  sessionChangesList: (sessionId, opts) => ipcRenderer.invoke(IPC.sessionChangesList, sessionId, opts),
  sessionChangesDiff: (sessionId, path) => ipcRenderer.invoke(IPC.sessionChangesDiff, sessionId, path),
  sessionChangesRevert: (sessionId, path, force) => ipcRenderer.invoke(IPC.sessionChangesRevert, sessionId, path, force),
  sessionChangesAccept: (sessionId, path) => ipcRenderer.invoke(IPC.sessionChangesAccept, sessionId, path),
  sessionChangesRevertSafety: (sessionId) => ipcRenderer.invoke(IPC.sessionChangesRevertSafety, sessionId),
  sessionChangesUndoRevert: (sessionId) => ipcRenderer.invoke(IPC.sessionChangesUndoRevert, sessionId),
  sessionUndoPreview: (sessionId, messageId) => ipcRenderer.invoke(IPC.sessionUndoPreview, sessionId, messageId),
  sessionTurnChanges: (sessionId, messageId) => ipcRenderer.invoke(IPC.sessionTurnChanges, sessionId, messageId),
  sessionTurnChangesSummary: (sessionId) => ipcRenderer.invoke(IPC.sessionTurnChangesSummary, sessionId),
  sessionTurnFileDiff: (sessionId, messageId, path) => ipcRenderer.invoke(IPC.sessionTurnFileDiff, sessionId, messageId, path),
  sessionMessageExists: (sessionId, messageId) => ipcRenderer.invoke(IPC.sessionMessageExists, sessionId, messageId),
  sessionUndo: (sessionId, messageId) => ipcRenderer.invoke(IPC.sessionUndo, sessionId, messageId),
  sessionSteer: (sessionId, text, attachments, messageId, displayText, selections, xagentDispatch, sessionLinks, bypassRaceHostLockKey) =>
    ipcRenderer.invoke(IPC.sessionSteer, sessionId, text, attachments, messageId, displayText, selections, xagentDispatch, sessionLinks, bypassRaceHostLockKey),
  sessionCancelSteer: (sessionId, messageId) =>
    ipcRenderer.invoke(IPC.sessionCancelSteer, sessionId, messageId),
  sessionGoalSet: (sessionId, objective, attachments, userMessageId, bypassRaceHostLockKey) =>
    ipcRenderer.invoke(IPC.sessionGoalSet, sessionId, objective, attachments, userMessageId, bypassRaceHostLockKey),
  sessionGoalControl: (sessionId, action) => ipcRenderer.invoke(IPC.sessionGoalControl, sessionId, action),
  sessionSetSwarm: (sessionId, active) => ipcRenderer.invoke(IPC.sessionSetSwarm, sessionId, active),
  sessionSwarmSnapshot: (sessionId) => ipcRenderer.invoke(IPC.sessionSwarmSnapshot, sessionId),
  sessionSwarmBoard: (sessionId) => ipcRenderer.invoke(IPC.sessionSwarmBoard, sessionId),
  sessionSetTower: (sessionId, active, base) => ipcRenderer.invoke(IPC.sessionSetTower, sessionId, active, base),
  sessionTowerSnapshot: (sessionId) => ipcRenderer.invoke(IPC.sessionTowerSnapshot, sessionId),
  sessionTowerBranches: (sessionId) => ipcRenderer.invoke(IPC.sessionTowerBranches, sessionId),
  sessionTowerInbox: (sessionId) => ipcRenderer.invoke(IPC.sessionTowerInbox, sessionId),
  sessionMarkRead: (sessionId, opts) =>
    opts !== undefined
      ? ipcRenderer.invoke(IPC.sessionMarkRead, sessionId, opts)
      : ipcRenderer.invoke(IPC.sessionMarkRead, sessionId),
  sessionMarkReadBatch: (sessionIds, opts) =>
    opts !== undefined
      ? ipcRenderer.invoke(IPC.sessionMarkReadBatch, sessionIds, opts)
      : ipcRenderer.invoke(IPC.sessionMarkReadBatch, sessionIds),
  sessionSetArchived: (sessionId, archived) => ipcRenderer.invoke(IPC.sessionSetArchived, sessionId, archived),
  sessionSetPinned: (sessionId, pinned) => ipcRenderer.invoke(IPC.sessionSetPinned, sessionId, pinned),
  sessionSetLocked: (sessionId, locked) => ipcRenderer.invoke(IPC.sessionSetLocked, sessionId, locked),
  workspaceCreate: (req) => ipcRenderer.invoke(IPC.workspaceCreate, req),
  workspaceRename: (id, name) => ipcRenderer.invoke(IPC.workspaceRename, id, name),
  workspaceRemove: (id) => ipcRenderer.invoke(IPC.workspaceRemove, id),
  sessionWorkspaceUpdate: (req) => ipcRenderer.invoke(IPC.sessionWorkspaceUpdate, req),
  settingsGet: () => ipcRenderer.invoke(IPC.settingsGet),
  settingsSet: (patch) => ipcRenderer.invoke(IPC.settingsSet, patch),
  browserAutomationConfirmAll: () => ipcRenderer.invoke(IPC.browserAutomationConfirmAll),
  dataDirGet: () => ipcRenderer.invoke(IPC.dataDirGet),
  dataDirStatus: () => ipcRenderer.invoke(IPC.dataDirStatus),
  dataDirSet: (path) => ipcRenderer.invoke(IPC.dataDirSet, path),
  dataDirInspect: (path) => ipcRenderer.invoke(IPC.dataDirInspect, path),
  dataDirMigrateCheck: () => ipcRenderer.invoke(IPC.dataDirMigrateCheck),
  dataDirMigrate: (path) => ipcRenderer.invoke(IPC.dataDirMigrate, path),
  dataDirRemoveOld: (path) => ipcRenderer.invoke(IPC.dataDirRemoveOld, path),
  appRelaunch: () => ipcRenderer.invoke(IPC.appRelaunch),
  appInfoGet: () => ipcRenderer.invoke(IPC.appInfoGet),
  appUpdateGet: () => ipcRenderer.invoke(IPC.appUpdateGet) as Promise<AppUpdateState>,
  appUpdateCheck: () => ipcRenderer.invoke(IPC.appUpdateCheck) as Promise<AppUpdateState>,
  appUpdateSnooze: () => ipcRenderer.invoke(IPC.appUpdateSnooze) as Promise<AppUpdateState>,
  appUpdateHideCard: () => ipcRenderer.invoke(IPC.appUpdateHideCard) as Promise<AppUpdateState>,
  appUpdateSkip: (version) => ipcRenderer.invoke(IPC.appUpdateSkip, version) as Promise<AppUpdateState>,
  appUpdateSetAutoCheck: (enabled) => ipcRenderer.invoke(IPC.appUpdateSetAutoCheck, enabled) as Promise<AppUpdateState>,
  appUpdateOpenDownload: (url) => ipcRenderer.invoke(IPC.appUpdateOpenDownload, url) as Promise<boolean>,
  appUpdateOpenRelease: () => ipcRenderer.invoke(IPC.appUpdateOpenRelease) as Promise<boolean>,
  onAppUpdateState: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: AppUpdateState): void => listener(state);
    ipcRenderer.on(IPC.appUpdateState, wrapped);
    return () => ipcRenderer.removeListener(IPC.appUpdateState, wrapped);
  },
  starPromptGet: () => ipcRenderer.invoke(IPC.starPromptGet) as Promise<StarPromptState>,
  starPromptClaimReveal: () => ipcRenderer.invoke(IPC.starPromptClaimReveal) as Promise<StarPromptState>,
  starPromptConfirmReveal: (token) => ipcRenderer.invoke(IPC.starPromptConfirmReveal, token) as Promise<StarPromptState>,
  starPromptOpen: () => ipcRenderer.invoke(IPC.starPromptOpen) as Promise<{ ok: boolean; state: StarPromptState }>,
  starPromptSnooze: () => ipcRenderer.invoke(IPC.starPromptSnooze) as Promise<StarPromptState>,
  starPromptDismiss: () => ipcRenderer.invoke(IPC.starPromptDismiss) as Promise<StarPromptState>,
  starPromptHideCard: () => ipcRenderer.invoke(IPC.starPromptHideCard) as Promise<StarPromptState>,
  onStarPromptState: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: StarPromptState): void => listener(state);
    ipcRenderer.on(IPC.starPromptState, wrapped);
    return () => ipcRenderer.removeListener(IPC.starPromptState, wrapped);
  },
  onAppNewChat: (listener) => {
    const wrapped = (): void => listener();
    ipcRenderer.on(IPC.appNewChat, wrapped);
    return () => ipcRenderer.removeListener(IPC.appNewChat, wrapped);
  },
  appLoginItemGet: () => ipcRenderer.invoke(IPC.appLoginItemGet) as Promise<LoginItemStatus>,
  appLoginItemSet: (enabled) => ipcRenderer.invoke(IPC.appLoginItemSet, enabled) as Promise<LoginItemStatus>,
  appContextMenuGet: () => ipcRenderer.invoke(IPC.appContextMenuGet) as Promise<ContextMenuStatus>,
  appContextMenuSet: (enabled) => ipcRenderer.invoke(IPC.appContextMenuSet, enabled) as Promise<ContextMenuStatus>,
  onAppOpenExternalFolder: (listener) => {
    externalFolderListeners.add(listener);
    const batch = earlyExternalFolders.splice(0);
    for (const next of batch) deliverExternalFolder(next);
    return () => {
      externalFolderListeners.delete(listener);
    };
  },
  onDarwinLoginEnvReady: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, result: { applied: boolean }): void => listener(result);
    ipcRenderer.on(IPC.darwinLoginEnvReady, wrapped);
    return () => ipcRenderer.removeListener(IPC.darwinLoginEnvReady, wrapped);
  },
  onWebChromeLocale: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, lang: 'zh' | 'en'): void => listener(lang);
    ipcRenderer.on(IPC.webChromeLocale, wrapped);
    return () => ipcRenderer.removeListener(IPC.webChromeLocale, wrapped);
  },
  appZoomGet: () => ipcRenderer.invoke(IPC.appZoomGet),
  appZoomSet: (factor) => ipcRenderer.invoke(IPC.appZoomSet, factor),
  // 平台直传（渲染层平台分流的唯一真源）；非三大桌面平台归并为 'other'。
  platform: process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux'
    ? process.platform
    : 'other',
  // 自绘窗口控制（Linux 红绿灯三键；win32/darwin 走原生 WCO，契约 144）。
  windowMinimize: () => ipcRenderer.invoke(IPC.windowMinimize),
  windowToggleMaximize: () => ipcRenderer.invoke(IPC.windowToggleMaximize),
  windowClose: () => ipcRenderer.invoke(IPC.windowClose),
  windowChromeState: () => ipcRenderer.invoke(IPC.windowChromeState) as Promise<WindowChromeState>,
  onWindowChromeStateChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: WindowChromeState): void => listener(state);
    ipcRenderer.on(IPC.windowChromeStateChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.windowChromeStateChanged, wrapped);
  },
  onDataDirMigrateProgress: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, p: DataDirMigrateProgress): void => listener(p);
    ipcRenderer.on(IPC.dataDirMigrateProgress, wrapped);
    return () => ipcRenderer.removeListener(IPC.dataDirMigrateProgress, wrapped);
  },
  storageUsageGet: (force) => ipcRenderer.invoke(IPC.storageUsageGet, force),
  storageShadowClean: () => ipcRenderer.invoke(IPC.storageShadowClean),
  storageShadowGc: () => ipcRenderer.invoke(IPC.storageShadowGc),
  storageShadowPruneArchived: () => ipcRenderer.invoke(IPC.storageShadowPruneArchived),
  storageShadowRepos: () => ipcRenderer.invoke(IPC.storageShadowRepos),
  storageShadowDestroyRepo: (name) => ipcRenderer.invoke(IPC.storageShadowDestroyRepo, name),
  titleGenerate: (text) => ipcRenderer.invoke(IPC.titleGenerate, text),
  scriptExplain: (params) => ipcRenderer.invoke(IPC.scriptExplain, params),
  usageStats: (query) => ipcRenderer.invoke(IPC.usageStats, query),
  sessionUsageCost: (sessionId) => ipcRenderer.invoke(IPC.sessionUsageCost, sessionId),
  turnUsageCosts: (sessionId, turns) => ipcRenderer.invoke(IPC.turnUsageCosts, sessionId, turns),
  providerQuota: (force) => ipcRenderer.invoke(IPC.providerQuota, force),
  pricingTable: () => ipcRenderer.invoke(IPC.pricingTable),
  pricingStatus: () => ipcRenderer.invoke(IPC.pricingStatus),
  pricingRefresh: () => ipcRenderer.invoke(IPC.pricingRefresh),
  holidayCalendarStatus: () => ipcRenderer.invoke(IPC.holidayCalendarStatus),
  holidayCalendarRefresh: () => ipcRenderer.invoke(IPC.holidayCalendarRefresh),
  engineConfigsGet: (force, opts) =>
    opts?.tier === 'fast'
      ? ipcRenderer.invoke(IPC.engineConfigsGet, force, { tier: 'fast' })
      : ipcRenderer.invoke(IPC.engineConfigsGet, force),
  engineBootstrapDisplayGet: () => ipcRenderer.invoke(IPC.engineBootstrapDisplayGet),
  claudeSkillProposalsProbe: (force) => ipcRenderer.invoke(IPC.claudeSkillProposalsProbe, force),
  engineCliVersionsGet: (force) => ipcRenderer.invoke(IPC.engineCliVersionsGet, force),
  engineCliUpdate: (engine, options) =>
    ipcRenderer.invoke(
      IPC.engineCliUpdate,
      engine,
      options?.allowUncertified !== undefined
        ? { allowUncertified: options.allowUncertified === true }
        : undefined,
    ),
  engineCliRollback: (engine, targetVersion) =>
    ipcRenderer.invoke(IPC.engineCliRollback, engine, targetVersion),
  engineCliUpdateCancel: (engine) => ipcRenderer.invoke(IPC.engineCliUpdateCancel, engine),
  onEngineCliUpdateDone: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, result: EngineCliUpdateResult): void => listener(result);
    ipcRenderer.on(IPC.engineCliUpdateDone, wrapped);
    return () => ipcRenderer.removeListener(IPC.engineCliUpdateDone, wrapped);
  },
  onEngineCliUpdateProgress: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, progress: EngineCliUpdateProgress): void => listener(progress);
    ipcRenderer.on(IPC.engineCliUpdateProgress, wrapped);
    return () => ipcRenderer.removeListener(IPC.engineCliUpdateProgress, wrapped);
  },
  opencodeCatalogGet: (force) => ipcRenderer.invoke(IPC.opencodeCatalogGet, force),
  onOpencodeCatalogUpdated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, catalog: OpencodeCatalog): void => listener(catalog);
    ipcRenderer.on(IPC.opencodeCatalogUpdated, wrapped);
    return () => ipcRenderer.removeListener(IPC.opencodeCatalogUpdated, wrapped);
  },
  opencodeIntegrationsGet: (refresh) => ipcRenderer.invoke(IPC.opencodeIntegrationsGet, refresh),
  onOpencodeIntegrationsUpdated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, snapshot: OpencodeIntegrationsSnapshot): void => listener(snapshot);
    ipcRenderer.on(IPC.opencodeIntegrationsUpdated, wrapped);
    return () => ipcRenderer.removeListener(IPC.opencodeIntegrationsUpdated, wrapped);
  },
  ompCatalogGet: (force) => ipcRenderer.invoke(IPC.ompCatalogGet, force),
  dshCatalogGet: (force) => ipcRenderer.invoke(IPC.dshCatalogGet, force),
  kimiCatalogGet: (force) => ipcRenderer.invoke(IPC.kimiCatalogGet, force),
  piCatalogGet: (force) => ipcRenderer.invoke(IPC.piCatalogGet, force),
  codexProviderCatalog: (providerId, opts) =>
    ipcRenderer.invoke(IPC.codexProviderCatalog, providerId, opts),
  codexProviderCatalogsGet: () => ipcRenderer.invoke(IPC.codexProviderCatalogsGet),
  antigravityCatalogGet: (force, slot) => ipcRenderer.invoke(IPC.antigravityCatalogGet, force, slot),
  antigravityAccountsGet: (refresh, prioritySlot) => ipcRenderer.invoke(IPC.antigravityAccountsGet, refresh, prioritySlot),
  antigravityAccountRefresh: (slot) => ipcRenderer.invoke(IPC.antigravityAccountRefresh, slot),
  onAntigravityAccountsUpdated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, snapshot: AntigravityAccountPoolSnapshot): void => listener(snapshot);
    ipcRenderer.on(IPC.antigravityAccountsUpdated, wrapped);
    return () => ipcRenderer.removeListener(IPC.antigravityAccountsUpdated, wrapped);
  },
  antigravityAccountAdd: () => ipcRenderer.invoke(IPC.antigravityAccountAdd),
  antigravityAccountRemove: (slot) => ipcRenderer.invoke(IPC.antigravityAccountRemove, slot),
  antigravityAccountSelect: (slot) => ipcRenderer.invoke(IPC.antigravityAccountSelect, slot),
  antigravityAccountSkipAutoSwitch: (slot, skip) => ipcRenderer.invoke(IPC.antigravityAccountSkipAutoSwitch, slot, skip),
  antigravityAccountLogin: (slot) => ipcRenderer.invoke(IPC.antigravityAccountLogin, slot),
  antigravityAccountAuthSubmit: (slot, input) => ipcRenderer.invoke(IPC.antigravityAccountAuthSubmit, slot, input),
  antigravityAccountLoginCancel: (slot) => ipcRenderer.invoke(IPC.antigravityAccountLoginCancel, slot),
  antigravityAccountLogout: (slot) => ipcRenderer.invoke(IPC.antigravityAccountLogout, slot),
  antigravityWarmupStatus: () => ipcRenderer.invoke(IPC.antigravityWarmupStatus),
  antigravityWarmupRun: (slots) => ipcRenderer.invoke(IPC.antigravityWarmupRun, slots),
  onAntigravityWarmupUpdated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, status: AntigravityWarmupStatus): void => listener(status);
    ipcRenderer.on(IPC.antigravityWarmupUpdated, wrapped);
    return () => ipcRenderer.removeListener(IPC.antigravityWarmupUpdated, wrapped);
  },
  onDshCatalogUpdated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, catalog: DshCatalog): void => listener(catalog);
    ipcRenderer.on(IPC.dshCatalogUpdated, wrapped);
    return () => ipcRenderer.removeListener(IPC.dshCatalogUpdated, wrapped);
  },
  ompQuota: (force) => ipcRenderer.invoke(IPC.ompQuota, force),
  themeSync: (appearance) => ipcRenderer.invoke(IPC.themeSync, appearance),
  systemThemeGet: () => ipcRenderer.invoke(IPC.systemThemeGet),
  onSystemThemeChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, dark: boolean): void => listener(dark);
    ipcRenderer.on(IPC.systemThemeChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.systemThemeChanged, wrapped);
  },
  badgeSet: (dataUrl, description) => ipcRenderer.invoke(IPC.badgeSet, dataUrl, description),
  cronList: () => ipcRenderer.invoke(IPC.cronList),
  cronSave: (task) => ipcRenderer.invoke(IPC.cronSave, task),
  cronDelete: (id) => ipcRenderer.invoke(IPC.cronDelete, id),
  cronRunNow: (id, onlySessionIds) => ipcRenderer.invoke(IPC.cronRunNow, id, onlySessionIds),
  cronRunsList: (taskId) => ipcRenderer.invoke(IPC.cronRunsList, taskId),
  cronCancelRun: (runId) => ipcRenderer.invoke(IPC.cronCancelRun, runId),
  cronRailAct: (sessionId, decision) => ipcRenderer.invoke(IPC.cronRailAct, sessionId, decision),
  onCronChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, tasks: CronTask[]): void => listener(tasks);
    ipcRenderer.on(IPC.cronChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.cronChanged, wrapped);
  },
  onCronRunsChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, runs: CronRun[]): void => listener(runs);
    ipcRenderer.on(IPC.cronRunsChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.cronRunsChanged, wrapped);
  },
  onSettingsChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, settings: AppSettings): void => listener(settings);
    ipcRenderer.on(IPC.settingsChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.settingsChanged, wrapped);
  },
  onSubagentApplyStatus: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, status: SubagentApplyStatus): void => listener(status);
    ipcRenderer.on(IPC.subagentApplyStatus, wrapped);
    return () => ipcRenderer.removeListener(IPC.subagentApplyStatus, wrapped);
  },
  dialogPickFolder: () => ipcRenderer.invoke(IPC.dialogPickFolder),
  fsBrowse: (path) => ipcRenderer.invoke(IPC.fsBrowse, path),
  fsTree: (root, sub) => ipcRenderer.invoke(IPC.fsTree, root, sub),
  fsRead: (path, full) => ipcRenderer.invoke(IPC.fsRead, path, full),
  fsSearch: (root, req) => ipcRenderer.invoke(IPC.fsSearch, root, req),
  fsReplace: (root, req) => ipcRenderer.invoke(IPC.fsReplace, root, req),
  fsWrite: (path, text, root) => ipcRenderer.invoke(IPC.fsWrite, path, text, root),
  fsGitStatus: (root) => ipcRenderer.invoke(IPC.fsGitStatus, root),
  gitBaseContent: (root, path) => ipcRenderer.invoke(IPC.gitBaseContent, root, path),
  fsImport: (root, srcPaths) => ipcRenderer.invoke(IPC.fsImport, root, srcPaths),
  fsIsDir: (path) => ipcRenderer.invoke(IPC.fsIsDir, path),
  fsExists: (path) => ipcRenderer.invoke(IPC.fsExists, path),
  fsWatch: (paths) => ipcRenderer.invoke(IPC.fsWatch, paths),
  onFsFileChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, paths: string[]): void => listener(paths);
    ipcRenderer.on(IPC.fsFileChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.fsFileChanged, wrapped);
  },
  fsResolve: (sessionId, rawPath) => ipcRenderer.invoke(IPC.fsResolve, sessionId, rawPath),
  fsRename: (root, oldPath, newName) => ipcRenderer.invoke(IPC.fsRename, root, oldPath, newName),
  fsMove: (root, oldPath, destDir) => ipcRenderer.invoke(IPC.fsMove, root, oldPath, destDir),
  fsCopy: (root, oldPath, destDir) => ipcRenderer.invoke(IPC.fsCopy, root, oldPath, destDir),
  fsDelete: (root, path) => ipcRenderer.invoke(IPC.fsDelete, root, path),
  fsCreate: (root, parentDir, name, kind) => ipcRenderer.invoke(IPC.fsCreate, root, parentDir, name, kind),
  openIn: (target, path) => ipcRenderer.invoke(IPC.openIn, target, path),
  openersDetect: (force) => ipcRenderer.invoke(IPC.openersDetect, force),
  attachmentSaveTemp: (bytes, ext) => ipcRenderer.invoke(IPC.attachmentSaveTemp, bytes, ext),
  attachmentDataUrl: (path) => ipcRenderer.invoke(IPC.attachmentDataUrl, path),
  slashList: (req) => ipcRenderer.invoke(IPC.slashList, req),
  extensionRegistryDropped: () => ipcRenderer.invoke(IPC.extensionRegistryDropped),
  mcpImportEngine: (engine) => ipcRenderer.invoke(IPC.mcpImportEngine, engine),
  mcpTest: (entry) => ipcRenderer.invoke(IPC.mcpTest, entry),
  skillState: () => ipcRenderer.invoke(IPC.skillState),
  skillDiscovered: () => ipcRenderer.invoke(IPC.skillDiscovered),
  skillInstall: (path) => ipcRenderer.invoke(IPC.skillInstall, path),
  skillUpdateMeta: (id, patch) => ipcRenderer.invoke(IPC.skillUpdateMeta, id, patch),
  skillSetTarget: (id, target, enabled) => ipcRenderer.invoke(IPC.skillSetTarget, id, target, enabled),
  skillResolveConflict: (id, target, action, newName) => ipcRenderer.invoke(IPC.skillResolveConflict, id, target, action, newName),
  skillDelete: (id) => ipcRenderer.invoke(IPC.skillDelete, id),
  skillAdopt: (path) => ipcRenderer.invoke(IPC.skillAdopt, path),
  skillReproject: (id, target) => ipcRenderer.invoke(IPC.skillReproject, id, target),
  skillCleanupAll: () => ipcRenderer.invoke(IPC.skillCleanupAll),
  skillProposalSave: (req) => ipcRenderer.invoke(IPC.skillProposalSave, req),
  skillProposalStatus: (req) => ipcRenderer.invoke(IPC.skillProposalStatus, req),
  terminalCreate: (id, cwd, owner) => ipcRenderer.invoke(IPC.terminalCreate, id, cwd, owner),
  terminalInput: (id, data) => ipcRenderer.invoke(IPC.terminalInput, id, data),
  terminalResize: (id, cols, rows) => ipcRenderer.invoke(IPC.terminalResize, id, cols, rows),
  terminalDispose: (id) => ipcRenderer.invoke(IPC.terminalDispose, id),
  onTerminalData: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, payload: { id: string; data: string }): void => listener(payload);
    ipcRenderer.on(IPC.terminalData, wrapped);
    return () => ipcRenderer.removeListener(IPC.terminalData, wrapped);
  },
  onEngineEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, envelope: EngineEventEnvelope | EngineEventEnvelope[]): void =>
      listener(envelope);
    ipcRenderer.on(IPC.engineEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.engineEvent, wrapped);
  },
  onSessionActivate: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, sessionId: string): void => listener(sessionId);
    ipcRenderer.on(IPC.sessionActivate, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionActivate, wrapped);
  },
  onSessionMetasChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, metas: SessionMeta[] | undefined): void => listener(metas);
    ipcRenderer.on(IPC.sessionMetasChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionMetasChanged, wrapped);
  },
  onSessionMessagesTruncated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, payload: { sessionId: string; messageId: string }): void =>
      listener(payload);
    ipcRenderer.on(IPC.sessionMessagesTruncated, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionMessagesTruncated, wrapped);
  },
  onSessionChangesInvalidated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, payload: { sessionId: string }): void => listener(payload);
    ipcRenderer.on(IPC.sessionChangesInvalidated, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionChangesInvalidated, wrapped);
  },
  onSessionPlanImplemented: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, payload: { sessionId: string; messageId: string }): void =>
      listener(payload);
    ipcRenderer.on(IPC.sessionPlanImplemented, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionPlanImplemented, wrapped);
  },
  onSessionRaceResultPatched: (listener) => {
    const wrapped = (
      _e: Electron.IpcRendererEvent,
      payload: {
        sessionId: string;
        message: Extract<UnifiedMessage, { kind: 'user' | 'race_result' }>;
        removedIds?: string[];
      },
    ): void => listener(payload);
    ipcRenderer.on(IPC.sessionRaceResultPatched, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionRaceResultPatched, wrapped);
  },
  // --- 受管浏览器（browser use） ---
  browserGetState: () => ipcRenderer.invoke(IPC.browserGetState),
  browserEnsure: () => ipcRenderer.invoke(IPC.browserEnsure),
  browserStop: () => ipcRenderer.invoke(IPC.browserStop),
  browserRevealSessionPage: (sessionId, pageId) => ipcRenderer.invoke(IPC.browserRevealSessionPage, sessionId, pageId),
  onBrowserEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: BrowserPanelState): void => listener(state);
    ipcRenderer.on(IPC.browserEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.browserEvent, wrapped);
  },
  // --- 受管桌面（computer use） ---
  computerGetState: () => ipcRenderer.invoke(IPC.computerGetState),
  computerEnsure: () => ipcRenderer.invoke(IPC.computerEnsure),
  computerStop: () => ipcRenderer.invoke(IPC.computerStop),
  onComputerEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: ComputerPanelState): void => listener(state);
    ipcRenderer.on(IPC.computerEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.computerEvent, wrapped);
  },
  // --- 内置浏览器（WebContentsView dock + 页面批注） ---
  webOpen: (sessionId, url) => ipcRenderer.invoke(IPC.webOpen, { sessionId, url }),
  webClose: (sessionId) => ipcRenderer.invoke(IPC.webClose, { sessionId }),
  webNavigate: (sessionId, url) => ipcRenderer.invoke(IPC.webNavigate, { sessionId, url }),
  webTabNew: (sessionId, url) => ipcRenderer.invoke(IPC.webTabNew, { sessionId, url }),
  webTabClose: (sessionId, tabId) => ipcRenderer.invoke(IPC.webTabClose, { sessionId, tabId }),
  webTabActivate: (sessionId, tabId) => ipcRenderer.invoke(IPC.webTabActivate, { sessionId, tabId }),
  webTabFreeze: (sessionId, tabId, frozen) => ipcRenderer.invoke(IPC.webTabFreeze, { sessionId, tabId, frozen }),
  webGoBack: (sessionId) => ipcRenderer.invoke(IPC.webGoBack, { sessionId }),
  webGoForward: (sessionId) => ipcRenderer.invoke(IPC.webGoForward, { sessionId }),
  webReload: (sessionId, hard) => ipcRenderer.invoke(IPC.webReload, { sessionId, hard }),
  webSetBounds: (sessionId, rect) => ipcRenderer.invoke(IPC.webSetBounds, { sessionId, rect }),
  webFreezeFrame: (sessionId) => ipcRenderer.invoke(IPC.webFreezeFrame, { sessionId }),
  webGetState: (sessionId) => ipcRenderer.invoke(IPC.webGetState, { sessionId }),
  webSetViewport: (sessionId, preset) => ipcRenderer.invoke(IPC.webSetViewport, { sessionId, preset }),
  webOpenDevtools: (sessionId) => ipcRenderer.invoke(IPC.webOpenDevtools, { sessionId }),
  webSetDevtoolsMode: (sessionId, mode) => ipcRenderer.invoke(IPC.webSetDevtoolsMode, { sessionId, mode }),
  webDevtoolsModeMenu: (sessionId) => ipcRenderer.invoke(IPC.webDevtoolsModeMenu, { sessionId }),
  webAnnotate: (sessionId, active) => ipcRenderer.invoke(IPC.webAnnotate, { sessionId, active }),
  webAnnotationsSnapshot: (sessionId) => ipcRenderer.invoke(IPC.webAnnotationsSnapshot, { sessionId }),
  webAnnotationUpdate: (sessionId, annotationId, instruction) => ipcRenderer.invoke(IPC.webAnnotationUpdate, { sessionId, annotationId, instruction }),
  webAnnotationRemove: (sessionId, annotationId) => ipcRenderer.invoke(IPC.webAnnotationRemove, { sessionId, annotationId }),
  webAnnotationClear: (sessionId, ids) => ipcRenderer.invoke(IPC.webAnnotationClear, { sessionId, ids }),
  webAnnotateListToggle: (sessionId) => ipcRenderer.invoke(IPC.webAnnotateListToggle, { sessionId }),
  webRecord: (sessionId, active, pause) => ipcRenderer.invoke(IPC.webRecord, { sessionId, active, pause }),
  webRecordSnapshot: (sessionId, tabId, epoch) => ipcRenderer.invoke(IPC.webRecordSnapshot, { sessionId, tabId, epoch }),
  webRecordClear: (sessionId, keepCrops, tabId, epoch) => ipcRenderer.invoke(IPC.webRecordClear, { sessionId, keepCrops, tabId, epoch }),
  webRecordRemoveStep: (sessionId, stepId, tabId, epoch) => ipcRenderer.invoke(IPC.webRecordRemoveStep, { sessionId, stepId, tabId, epoch }),
  webRecordMoveStep: (sessionId, stepId, delta, tabId, epoch) => ipcRenderer.invoke(IPC.webRecordMoveStep, { sessionId, stepId, delta, tabId, epoch }),
  webRecordAttach: (sessionId, stepIds, includeNetwork, tabId, epoch) => ipcRenderer.invoke(IPC.webRecordAttach, { sessionId, stepIds, includeNetwork, tabId, epoch }),
  webRecordReview: (sessionId) => ipcRenderer.invoke(IPC.webRecordReview, { sessionId }),
  webAnnotateProbe: (sessionId, selector, framePath, shadowPath) => ipcRenderer.invoke(IPC.webAnnotateProbe, { sessionId, selector, framePath, shadowPath }),
  webRecapture: (req) => ipcRenderer.invoke(IPC.webRecapture, req),
  webErrorReport: (sessionId, tabId, epoch) => ipcRenderer.invoke(IPC.webErrorReport, { sessionId, tabId, epoch }),
  webPopToggle: (sessionId, title) => ipcRenderer.invoke(IPC.webPopToggle, { sessionId, title }),
  webPopupPin: (sessionId) => ipcRenderer.invoke(IPC.webPopupPin, { sessionId }),
  webPopupFocus: (sessionId) => ipcRenderer.invoke(IPC.webPopupFocus, { sessionId }),
  webTrustCert: (sessionId) => ipcRenderer.invoke(IPC.webTrustCert, { sessionId }),
  webClearData: (sessionId, keepCookies) => ipcRenderer.invoke(IPC.webClearData, { sessionId, keepCookies }),
  webClearAllData: (req) => ipcRenderer.invoke(IPC.webClearAllData, req),
  webSyncSessions: (list) => ipcRenderer.invoke(IPC.webSyncSessions, { sessions: list }),
  webUrlSeen: (root, url, sessionId) => ipcRenderer.invoke(IPC.webUrlSeen, { root, url, sessionId }),
  webUrlPool: (root) => ipcRenderer.invoke(IPC.webUrlPool, { root }),
  webUrlRemove: (root, url) => ipcRenderer.invoke(IPC.webUrlRemove, { root, url }),
  webUrlProbe: (url) => ipcRenderer.invoke(IPC.webUrlProbe, { url }),
  // --- Chrome 数据导入 / 内置浏览器书签 ---
  webChromeProfiles: () => ipcRenderer.invoke(IPC.webChromeProfiles),
  webChromeImport: (req) => ipcRenderer.invoke(IPC.webChromeImport, req),
  webChromeHistory: () => ipcRenderer.invoke(IPC.webChromeHistory),
  webChromeHistoryRemove: (url) => ipcRenderer.invoke(IPC.webChromeHistoryRemove, { url }),
  webBookmarkList: () => ipcRenderer.invoke(IPC.webBookmarkList),
  webBookmarkAdd: (url, title) => ipcRenderer.invoke(IPC.webBookmarkAdd, { url, title }),
  webBookmarkRemove: (id) => ipcRenderer.invoke(IPC.webBookmarkRemove, { id }),
  webBookmarkSnapshot: () => ipcRenderer.invoke(IPC.webBookmarkSnapshot),
  webBookmarkCreate: (input) => ipcRenderer.invoke(IPC.webBookmarkCreate, input),
  webBookmarkUpdate: (input) => ipcRenderer.invoke(IPC.webBookmarkUpdate, input),
  webBookmarkDelete: (id) => ipcRenderer.invoke(IPC.webBookmarkDelete, { id }),
  webBookmarkFolderCreate: (input) => ipcRenderer.invoke(IPC.webBookmarkFolderCreate, input),
  webBookmarkFolderUpdate: (input) => ipcRenderer.invoke(IPC.webBookmarkFolderUpdate, input),
  webBookmarkFolderDelete: (id) => ipcRenderer.invoke(IPC.webBookmarkFolderDelete, { id }),
  webBookmarkMove: (input) => ipcRenderer.invoke(IPC.webBookmarkMove, input),
  webBookmarkSetBarVisible: (visible) => ipcRenderer.invoke(IPC.webBookmarkSetBarVisible, { visible }),
  webBookmarkOpenAll: (sessionId, folderId) => ipcRenderer.invoke(IPC.webBookmarkOpenAll, { sessionId, folderId }),
  webBookmarkExportHtml: () => ipcRenderer.invoke(IPC.webBookmarkExportHtml),
  webBookmarkImportHtml: () => ipcRenderer.invoke(IPC.webBookmarkImportHtml),
  webPopupOverlay: (sessionId, open) => ipcRenderer.invoke(IPC.webPopupOverlay, { sessionId, open }),
  webPopupLayoutInsets: (sessionId, insets) => ipcRenderer.invoke(IPC.webPopupLayoutInsets, { sessionId, insets }),
  webPopupAction: (req) => ipcRenderer.invoke(IPC.webPopupAction, req),
  webPopupActionCancel: (sessionId, requestId) => ipcRenderer.invoke(IPC.webPopupActionCancel, { sessionId, requestId }),
  onWebMainAction: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, req: Parameters<typeof listener>[0]): void => listener(req);
    ipcRenderer.on(IPC.webMainAction, wrapped);
    return () => ipcRenderer.removeListener(IPC.webMainAction, wrapped);
  },
  webMainBridgeReady: () => ipcRenderer.invoke(IPC.webMainBridgeReady),
  webMainActionAck: (requestId, sessionId) => ipcRenderer.invoke(IPC.webMainActionAck, { requestId, sessionId }),
  onWebMainActionCancel: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, info: Parameters<typeof listener>[0]): void => listener(info);
    ipcRenderer.on(IPC.webMainActionCancel, wrapped);
    return () => ipcRenderer.removeListener(IPC.webMainActionCancel, wrapped);
  },
  webMainActionResult: (res) => ipcRenderer.invoke(IPC.webMainActionResult, res),
  webSendGateRelay: (sessionId, req) => ipcRenderer.invoke(IPC.webSendGateRelay, { sessionId, req }),
  onWebSendGatePopupAsk: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, req: Parameters<typeof listener>[0]): void => listener(req);
    ipcRenderer.on(IPC.webSendGatePopupAsk, wrapped);
    return () => ipcRenderer.removeListener(IPC.webSendGatePopupAsk, wrapped);
  },
  webSendGatePopupAnswer: (gateId, ok) => ipcRenderer.invoke(IPC.webSendGatePopupAnswer, { gateId, ok }),
  webPopupBookmarkMenu: (req) => ipcRenderer.invoke(IPC.webPopupBookmarkMenu, req),
  // --- 下载（落盘路径不出主进程：渲染层只传 id） ---
  webDownloadSnapshot: (sessionId) => ipcRenderer.invoke(IPC.webDownloadSnapshot, { sessionId }),
  webDownloadCmd: (sessionId, id, cmd) => ipcRenderer.invoke(IPC.webDownloadCmd, { sessionId, id, cmd }),
  webDownloadClear: (sessionId) => ipcRenderer.invoke(IPC.webDownloadClear, { sessionId }),
  webDownloadMarkRead: (sessionId) => ipcRenderer.invoke(IPC.webDownloadMarkRead, { sessionId }),
  webDownloadDrawerToggle: (sessionId) => ipcRenderer.invoke(IPC.webDownloadDrawerToggle, { sessionId }),
  webDownloadOpenFolder: () => ipcRenderer.invoke(IPC.webDownloadOpenFolder),
  webThemeSync: (mode) => ipcRenderer.invoke(IPC.webThemeSync, { mode }),
  webDebugSnapshot: (sessionId) => ipcRenderer.invoke(IPC.webDebugSnapshot, { sessionId }),
  webDebugWatch: (sessionId, on, preserve) => ipcRenderer.invoke(IPC.webDebugWatch, { sessionId, on, preserve }),
  webDebugClear: (sessionId) => ipcRenderer.invoke(IPC.webDebugClear, { sessionId }),
  webDebugDrawerToggle: (sessionId) => ipcRenderer.invoke(IPC.webDebugDrawerToggle, { sessionId }),
  webErrorReportSend: (sessionId) => ipcRenderer.invoke(IPC.webErrorReportSend, { sessionId }),
  webFocusSession: (sessionId) => ipcRenderer.invoke(IPC.webFocusSession, { sessionId }),
  webFindInPage: (sessionId, text, findNext) => ipcRenderer.invoke(IPC.webFindInPage, { sessionId, text, findNext }),
  webStopFind: (sessionId) => ipcRenderer.invoke(IPC.webStopFind, { sessionId }),
  webLocalStorage: (sessionId) => ipcRenderer.invoke(IPC.webLocalStorage, { sessionId }),
  // --- 外部窗口批注（来源 2 无 CDP 降级形态，V1.5） ---
  webExternalList: () => ipcRenderer.invoke(IPC.webExternalList),
  webExternalCapture: (id) => ipcRenderer.invoke(IPC.webExternalCapture, { id }),
  // --- 密码管理器（V2）：渲染层只见 origin/username；fill 通道不暴露（web view preload 专用） ---
  webPasswordList: () => ipcRenderer.invoke(IPC.webPasswordList),
  webPasswordDelete: (id) => ipcRenderer.invoke(IPC.webPasswordDelete, { id }),
  webPasswordClear: () => ipcRenderer.invoke(IPC.webPasswordClear),
  webPasswordBlacklistRemove: (origin) => ipcRenderer.invoke(IPC.webPasswordBlacklistRemove, { origin }),
  webPasswordSaveAnswer: (requestId, decision) => ipcRenderer.invoke(IPC.webPasswordSaveAnswer, { requestId, decision }),
  onWebPasswordSaveAsk: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, ask: WebPasswordSaveAsk | null): void => listener(ask);
    ipcRenderer.on(IPC.webPasswordSaveAsk, wrapped);
    return () => ipcRenderer.removeListener(IPC.webPasswordSaveAsk, wrapped);
  },
  webPermissionAnswer: (requestId, decision) => ipcRenderer.invoke(IPC.webPermissionAnswer, { requestId, decision }),
  onWebPermissionAsk: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, ask: WebPermissionAsk | null): void => listener(ask);
    ipcRenderer.on(IPC.webPermissionAsk, wrapped);
    return () => ipcRenderer.removeListener(IPC.webPermissionAsk, wrapped);
  },
  onWebDebugEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: WebDebugEvent): void => listener(evt);
    ipcRenderer.on(IPC.webDebugEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.webDebugEvent, wrapped);
  },
  onWebEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: WebViewState): void => listener(state);
    ipcRenderer.on(IPC.webEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.webEvent, wrapped);
  },
  onWebTheme: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, mode: ResolvedMode): void => listener(mode);
    ipcRenderer.on(IPC.webTheme, wrapped);
    return () => ipcRenderer.removeListener(IPC.webTheme, wrapped);
  },
  onWebZoom: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, state: WebPopupZoomState): void => listener(state);
    ipcRenderer.on(IPC.webZoom, wrapped);
    return () => ipcRenderer.removeListener(IPC.webZoom, wrapped);
  },
  onWebAnnotation: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: WebAnnotationEvent): void => listener(evt);
    ipcRenderer.on(IPC.webAnnotation, wrapped);
    return () => ipcRenderer.removeListener(IPC.webAnnotation, wrapped);
  },
  onWebAnnotationsSync: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: { sessionId: string; items: WebAnnotation[] }): void => listener(evt);
    ipcRenderer.on(IPC.webAnnotationsSync, wrapped);
    return () => ipcRenderer.removeListener(IPC.webAnnotationsSync, wrapped);
  },
  onWebRecordingEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: WebRecordingEvent): void => listener(evt);
    ipcRenderer.on(IPC.webRecordingEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.webRecordingEvent, wrapped);
  },
  onWebDownloadEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: WebDownloadEvent): void => listener(evt);
    ipcRenderer.on(IPC.webDownloadEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.webDownloadEvent, wrapped);
  },
  onWebShortcut: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: WebShortcutEvent): void => listener(evt);
    ipcRenderer.on(IPC.webShortcut, wrapped);
    return () => ipcRenderer.removeListener(IPC.webShortcut, wrapped);
  },
  onWebBookmarksChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, snap: WebBookmarkSnapshot): void => listener(snap);
    ipcRenderer.on(IPC.webBookmarksChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.webBookmarksChanged, wrapped);
  },
  onWebPopupBookmarkAction: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, action: WebPopupBookmarkAction): void => listener(action);
    ipcRenderer.on(IPC.webPopupBookmarkAction, wrapped);
    return () => ipcRenderer.removeListener(IPC.webPopupBookmarkAction, wrapped);
  },
  onWebNotify: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, evt: WebNotifyEvent): void => listener(evt);
    ipcRenderer.on(IPC.webNotify, wrapped);
    return () => ipcRenderer.removeListener(IPC.webNotify, wrapped);
  },
  compatAuditGet: () => ipcRenderer.invoke(IPC.compatAuditGet),
  onCompatAudit: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, snap: CompatAuditSnapshot): void => listener(snap);
    ipcRenderer.on(IPC.compatAudit, wrapped);
    return () => ipcRenderer.removeListener(IPC.compatAudit, wrapped);
  },
  raceCreate: (req) => ipcRenderer.invoke(IPC.raceCreate, req),
  raceList: () => ipcRenderer.invoke(IPC.raceList),
  raceGet: (raceId) => ipcRenderer.invoke(IPC.raceGet, raceId),
  raceArtifact: (req) => ipcRenderer.invoke(IPC.raceArtifact, req),
  raceHandoffToHost: (req) => ipcRenderer.invoke(IPC.raceHandoffToHost, req),
  raceAdopt: (raceId, strategy, comment) => ipcRenderer.invoke(IPC.raceAdopt, raceId, strategy, comment),
  raceRevokeAdopt: (raceId) => ipcRenderer.invoke(IPC.raceRevokeAdopt, raceId),
  raceRerunJudge: (raceId) => ipcRenderer.invoke(IPC.raceRerunJudge, raceId),
  raceRevise: (raceId, annotation) => ipcRenderer.invoke(IPC.raceRevise, raceId, annotation),
  raceFinalize: (raceId, opts) => ipcRenderer.invoke(IPC.raceFinalize, raceId, opts),
  raceReopen: (raceId, opts) => ipcRenderer.invoke(IPC.raceReopen, raceId, opts),
  raceSetPreJudgeMode: (raceId, opts) => ipcRenderer.invoke(IPC.raceSetPreJudgeMode, raceId, opts),
  raceResume: (raceId, opts) => ipcRenderer.invoke(IPC.raceResume, raceId, opts),
  raceOverrideAudit: (raceId) => ipcRenderer.invoke(IPC.raceOverrideAudit, raceId),
  raceUpdateRole: (raceId, role, cfg, opts) => ipcRenderer.invoke(IPC.raceUpdateRole, raceId, role, cfg, opts),
  raceStopRole: (raceId, role) => ipcRenderer.invoke(IPC.raceStopRole, raceId, role),
  raceRetryRacer: (raceId, role) => ipcRenderer.invoke(IPC.raceRetryRacer, raceId, role),
  raceSetAuditorRoster: (raceId, auditors) => ipcRenderer.invoke(IPC.raceSetAuditorRoster, raceId, auditors),
  raceRetryAuditor: (raceId, role) => ipcRenderer.invoke(IPC.raceRetryAuditor, raceId, role),
  raceEliminateAuditor: (raceId, role) => ipcRenderer.invoke(IPC.raceEliminateAuditor, raceId, role),
  raceEliminate: (raceId, role) => ipcRenderer.invoke(IPC.raceEliminate, raceId, role),
  raceRestartPlanning: (raceId) => ipcRenderer.invoke(IPC.raceRestartPlanning, raceId),
  raceCancel: (raceId) => ipcRenderer.invoke(IPC.raceCancel, raceId),
  raceAcceptPreJudge: (raceId) => ipcRenderer.invoke(IPC.raceAcceptPreJudge, raceId),
  raceDismissPreJudge: (raceId) => ipcRenderer.invoke(IPC.raceDismissPreJudge, raceId),
  raceSendSteering: (raceId, sessionId, text, attachments, opts) =>
    ipcRenderer.invoke(IPC.raceSendSteering, raceId, sessionId, text, attachments, opts),
  raceCancelSteering: (raceId, role, steerId) =>
    ipcRenderer.invoke(IPC.raceCancelSteering, raceId, role, steerId),
  raceDismissSteering: (raceId, role, steerId) =>
    ipcRenderer.invoke(IPC.raceDismissSteering, raceId, role, steerId),
  onRaceEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, envelope: RaceEventEnvelope): void => listener(envelope);
    ipcRenderer.on(IPC.raceEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.raceEvent, wrapped);
  },
  raceDistillStart: (req) => ipcRenderer.invoke(IPC.raceDistillStart, req),
  raceDistillCancel: (hostSessionId, taskId) => ipcRenderer.invoke(IPC.raceDistillCancel, hostSessionId, taskId),
  raceDistillGet: (hostSessionId, taskId) => ipcRenderer.invoke(IPC.raceDistillGet, hostSessionId, taskId),
  raceBattleReportSave: (req) => ipcRenderer.invoke(IPC.raceBattleReportSave, req),
  onRaceDistillEvent: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, ev: RaceDistillEvent): void => listener(ev);
    ipcRenderer.on(IPC.raceDistillEvent, wrapped);
    return () => ipcRenderer.removeListener(IPC.raceDistillEvent, wrapped);
  },
  // --- 应用内通知中心 ---
  notificationList: () => ipcRenderer.invoke(IPC.notificationList),
  notificationMarkRead: (id) => ipcRenderer.invoke(IPC.notificationMarkRead, id),
  notificationMarkAllRead: () => ipcRenderer.invoke(IPC.notificationMarkAllRead),
  notificationClearRead: () => ipcRenderer.invoke(IPC.notificationClearRead),
  notificationMarkReadForSession: (sessionId) => ipcRenderer.invoke(IPC.notificationMarkReadForSession, sessionId),
  onNotificationCenter: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, items: NotificationCenterItem[]): void => listener(items);
    ipcRenderer.on(IPC.notificationCenterPush, wrapped);
    return () => ipcRenderer.removeListener(IPC.notificationCenterPush, wrapped);
  },
  outboxLoad: () => ipcRenderer.invoke(IPC.outboxLoad),
  outboxSave: (outbox) => ipcRenderer.invoke(IPC.outboxSave, outbox),
  mainOwnedOutbox: true,
  outboxEnqueue: (req) => ipcRenderer.invoke(IPC.outboxEnqueue, req),
  outboxRemove: (sessionId, itemId) => ipcRenderer.invoke(IPC.outboxRemove, sessionId, itemId),
  outboxMove: (sessionId, itemId, direction) => ipcRenderer.invoke(IPC.outboxMove, sessionId, itemId, direction),
  outboxSteer: (sessionId, itemId) => ipcRenderer.invoke(IPC.outboxSteer, sessionId, itemId),
  outboxCancelSteer: (sessionId, itemId) => ipcRenderer.invoke(IPC.outboxCancelSteer, sessionId, itemId),
  onOutboxSnapshot: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, sessionId: string, items: QueuedMessage[]): void =>
      listener(sessionId, items);
    ipcRenderer.on(IPC.outboxSnapshot, wrapped);
    return () => ipcRenderer.removeListener(IPC.outboxSnapshot, wrapped);
  },
  onOutboxDispatchNotice: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, sessionId: string): void => listener(sessionId);
    ipcRenderer.on(IPC.outboxDispatchNotice, wrapped);
    return () => ipcRenderer.removeListener(IPC.outboxDispatchNotice, wrapped);
  },

  // HTML 代码块预览（cs-preview:// 自定义协议）：发布/释放 + 两个出口。
  htmlPreviewPublish: (req: HtmlPreviewPublishRequest) => ipcRenderer.invoke(IPC.htmlPreviewPublish, req),
  htmlPreviewRelease: (id: string) => ipcRenderer.invoke(IPC.htmlPreviewRelease, id),
  htmlPreviewOpenExternal: (id: string) => ipcRenderer.invoke(IPC.htmlPreviewOpenExternal, id),
  htmlPreviewSave: (id: string) => ipcRenderer.invoke(IPC.htmlPreviewSave, id),
  // --- 远程控制（设置页「远程连接」区块） ---
  remoteGetStatus: () => ipcRenderer.invoke(IPC.remoteGetStatus) as Promise<RemoteStatusView>,
  remoteConfigure: (req: RemoteConfigureRequest) => ipcRenderer.invoke(IPC.remoteConfigure, req) as Promise<RemoteStatusView>,
  remoteGetHostSecret: () => ipcRenderer.invoke(IPC.remoteGetHostSecret),
  remoteGeneratePairing: () => ipcRenderer.invoke(IPC.remoteGeneratePairing),
  remoteExportLanCert: () => ipcRenderer.invoke(IPC.remoteExportLanCert) as Promise<string | null>,
  remoteRevokeDevice: (deviceId) => ipcRenderer.invoke(IPC.remoteRevokeDevice, deviceId) as Promise<RemoteStatusView>,
  remotePushList: () => ipcRenderer.invoke(IPC.remotePushList) as Promise<RemotePushDeviceView[]>,
  remotePushRemove: (deviceId) => ipcRenderer.invoke(IPC.remotePushRemove, deviceId) as Promise<RemotePushDeviceView[]>,
  remoteScreencastInputGet: () => ipcRenderer.invoke(IPC.remoteScreencastInputGet) as Promise<RemoteStatusView>,
  remoteScreencastInputConfigure: (req) => ipcRenderer.invoke(IPC.remoteScreencastInputConfigure, req) as Promise<RemoteStatusView>,
  remoteScreencastInputRevoke: () => ipcRenderer.invoke(IPC.remoteScreencastInputRevoke) as Promise<RemoteStatusView>,
  onRemoteStatus: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, status: RemoteStatusView): void => listener(status);
    ipcRenderer.on(IPC.remoteStatusChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.remoteStatusChanged, wrapped);
  },
  // 日志：批量转发主进程落盘（send 不等待应答；渲染 logger 捕获失败并保留缓冲）。
  logWrite: (entries) => {
    ipcRenderer.send(IPC.logWrite, entries);
  },
  // 队列快照推送：转发主进程广播手机（send 不等待应答；失败静默，下轮变更再推）。
  remoteQueueSync: (entries) => {
    try {
      ipcRenderer.send(IPC.remoteQueueSync, entries);
    } catch {
      /* 推送通道故障静默 */
    }
  },
  // 队列项派发消费通知：转发主进程推手机桥接 pending 气泡（同 snapshot 通道语义）。
  remoteQueueConsumed: (entry) => {
    try {
      ipcRenderer.send(IPC.remoteQueueConsumed, entry);
    } catch {
      /* 推送通道故障静默 */
    }
  },
  logsDir: () => ipcRenderer.invoke(IPC.logsDir),
  logsOpenDir: () => ipcRenderer.invoke(IPC.logsOpenDir),
  deviceGetMetrics: () => ipcRenderer.invoke(IPC.deviceGetMetrics) as Promise<DevicePerformanceMetrics | null>,
  onDeviceMetrics: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, metrics: DevicePerformanceMetrics): void => listener(metrics);
    ipcRenderer.on(IPC.deviceMetrics, wrapped);
    return () => ipcRenderer.removeListener(IPC.deviceMetrics, wrapped);
  },
  xagentTasks: (sessionId) => ipcRenderer.invoke(IPC.xagentTasks, sessionId),
  xagentParentSignals: () => ipcRenderer.invoke(IPC.xagentParentSignals),
  xagentCancel: (taskId, parentSessionId) => ipcRenderer.invoke(IPC.xagentCancel, taskId, parentSessionId),
  xagentReturnDispatch: (parentSessionId) => ipcRenderer.invoke(IPC.xagentReturnDispatch, parentSessionId),
  xagentComposerPresence: (sessionId, active) => ipcRenderer.send(IPC.xagentComposerPresence, sessionId, active),
  onXAgentTasksChanged: (listener) => {
    const wrapped = (
      _e: Electron.IpcRendererEvent,
      payload: { parentSessionId: string; tasks: XAgentTaskPublicView[] },
    ): void => listener(payload);
    ipcRenderer.on(IPC.xagentTasksChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.xagentTasksChanged, wrapped);
  },
  onXAgentAskReturnReady: (listener) => {
    const wrapped = (
      _e: Electron.IpcRendererEvent,
      payload: { parentSessionId: string; tasks: XAgentTaskPublicView[] },
    ): void => listener(payload);
    ipcRenderer.on(IPC.xagentAskReturnReady, wrapped);
    return () => ipcRenderer.removeListener(IPC.xagentAskReturnReady, wrapped);
  },
  sessionLinkListCandidates: (req) => ipcRenderer.invoke(IPC.sessionLinkListCandidates, req),
  sessionLinkOutline: (req) => ipcRenderer.invoke(IPC.sessionLinkOutline, req),
  sessionLinkSourceOutline: (req) => ipcRenderer.invoke(IPC.sessionLinkSourceOutline, req),
  sessionLinkSubmit: (req) => ipcRenderer.invoke(IPC.sessionLinkSubmit, req),
  sessionLinkState: () => ipcRenderer.invoke(IPC.sessionLinkState),
  sessionLinkCancel: (linkId) => ipcRenderer.invoke(IPC.sessionLinkCancel, linkId),
  sessionLinkDismissAlerts: (sessionId) => ipcRenderer.invoke(IPC.sessionLinkDismissAlerts, sessionId),
  onSessionLinkChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, snapshot: SessionLinkUiStateSnapshot): void => listener(snapshot);
    ipcRenderer.on(IPC.sessionLinkChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.sessionLinkChanged, wrapped);
  },
  promptsList: () => ipcRenderer.invoke(IPC.promptsList),
  promptsSave: (input: PromptSaveInput) => ipcRenderer.invoke(IPC.promptsSave, input),
  promptsDelete: (id) => ipcRenderer.invoke(IPC.promptsDelete, id),
  promptsTogglePin: (id) => ipcRenderer.invoke(IPC.promptsTogglePin, id),
  promptsReorderPinned: (ids) => ipcRenderer.invoke(IPC.promptsReorderPinned, ids),
  promptsDuplicate: (id) => ipcRenderer.invoke(IPC.promptsDuplicate, id),
  promptsRecordUse: (id) => ipcRenderer.invoke(IPC.promptsRecordUse, id),
  promptsImport: (raw, mode: PromptImportMode) => ipcRenderer.invoke(IPC.promptsImport, raw, mode),
  promptsImportStarters: (locale) => ipcRenderer.invoke(IPC.promptsImportStarters, locale),
  promptsImportFile: (mode: PromptImportMode) => ipcRenderer.invoke(IPC.promptsImportFile, mode),
  promptsExportFile: () => ipcRenderer.invoke(IPC.promptsExportFile),
  promptsInfo: () => ipcRenderer.invoke(IPC.promptsInfo),
  promptsRevealFile: () => ipcRenderer.invoke(IPC.promptsRevealFile),
  onPromptsChanged: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, notice: PromptChangedNotice): void => listener(notice);
    ipcRenderer.on(IPC.promptsChanged, wrapped);
    return () => ipcRenderer.removeListener(IPC.promptsChanged, wrapped);
  },
  sttGetTencentSignedUrl: () => ipcRenderer.invoke(IPC.sttGetTencentSignedUrl),
  sttGetVertexToken: () => ipcRenderer.invoke(IPC.sttGetVertexToken),
  customAcpList: () => ipcRenderer.invoke(IPC.customAcpList),
  customAcpUpsert: (input) => ipcRenderer.invoke(IPC.customAcpUpsert, input),
  customAcpDelete: (id) => ipcRenderer.invoke(IPC.customAcpDelete, id),
  customAcpReorder: (ids) => ipcRenderer.invoke(IPC.customAcpReorder, ids),
  customAcpSetGroupAnchor: (anchor) => ipcRenderer.invoke(IPC.customAcpSetGroupAnchor, anchor),
  customAcpProbe: (id, mode) => ipcRenderer.invoke(IPC.customAcpProbe, id, mode),
  customAcpDiscover: () => ipcRenderer.invoke(IPC.customAcpDiscover),
  customAcpPickExecutable: () => ipcRenderer.invoke(IPC.customAcpPickExecutable),
  customAcpGetTrustSummary: (profileId, cwd) => ipcRenderer.invoke(IPC.customAcpGetTrustSummary, profileId, cwd),
  onCustomAcpUpdated: (listener) => {
    const wrapped = (_e: Electron.IpcRendererEvent, snapshot: AdminCustomAcpStoreSnapshot): void => listener(snapshot);
    ipcRenderer.on(IPC.customAcpUpdated, wrapped);
    return () => ipcRenderer.removeListener(IPC.customAcpUpdated, wrapped);
  },
  /** Absolute path of a dropped File (drag-and-drop attachments). */
  getPathForFile: (file) => webUtils.getPathForFile(file),
};

contextBridge.exposeInMainWorld('cyberslots', api);
