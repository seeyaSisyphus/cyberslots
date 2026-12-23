import { homedir } from 'node:os';
import { isAbsolute, parse, resolve } from 'node:path';

import { IPC } from '@shared/ipc';

import { isPathWithinPhysical, samePhysicalPath } from '../util/pathIdentity';

interface OwnedSession {
  bootId: string;
  runId: string;
  /** 从 profile 持久化台账恢复的历史会话：由本 Harness 创建但允许跨重启继续驱动。 */
  persistent?: boolean;
}

interface HarnessIsolationState {
  bootId: string;
  profileDir: string;
  sandboxDir: string;
  runId: string;
  generation: number;
  inFlight: number;
  ownedSessions: Map<string, OwnedSession>;
}

let ownershipListener: (() => void) | undefined;

let state: HarnessIsolationState = {
  bootId: '',
  profileDir: '',
  sandboxDir: '',
  runId: 'boot',
  generation: 0,
  inFlight: 0,
  ownedSessions: new Map(),
};

export class HarnessIsolationError extends Error {
  override readonly name = 'HarnessIsolationError';
  readonly code = 'CS_HARNESS_DENIED';

  constructor(channel: string, detail: string) {
    super(`[CS_HARNESS_DENIED] Harness blocked ${channel}: ${detail}`);
  }
}

export function harnessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CS_TEST_HARNESS === '1' && process.defaultApp === true;
}

export function harnessProfileDirOf(env: NodeJS.ProcessEnv = process.env): string {
  return harnessEnabled(env) ? (env.CS_HARNESS_PROFILE_DIR?.trim() ?? '') : '';
}

export function harnessSandboxDirOf(env: NodeJS.ProcessEnv = process.env): string {
  return harnessEnabled(env) ? (env.CS_HARNESS_SANDBOX_DIR?.trim() ?? '') : '';
}

export function harnessWithRemoteFlag(env: NodeJS.ProcessEnv = process.env): boolean {
  return harnessEnabled(env) && env.CS_HARNESS_WITH_REMOTE === '1';
}

export function harnessRemoteAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return !harnessEnabled(env) || env.CS_HARNESS_WITH_REMOTE === '1';
}

export function harnessOffline(env: NodeJS.ProcessEnv = process.env): boolean {
  return harnessEnabled(env) && env.CS_TEST_LIVE !== '1';
}

export function harnessStrictIsolationEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.CS_STRICT_ISOLATION ?? '';
}

export function harnessProductionDataDirsEnv(env: NodeJS.ProcessEnv = process.env): string {
  return harnessEnabled(env) ? (env.CS_HARNESS_PRODUCTION_DATA_DIRS?.trim() ?? '') : '';
}

export function configureHarnessIsolation(input: { bootId: string; profileDir: string; sandboxDir: string }): void {
  if (!isAbsolute(input.profileDir) || !isAbsolute(input.sandboxDir)) {
    throw new HarnessIsolationError('configure', 'profileDir and sandboxDir must be absolute paths');
  }
  if (samePhysicalPath(input.profileDir, parse(input.profileDir).root) || samePhysicalPath(input.profileDir, homedir())) {
    throw new HarnessIsolationError('configure', 'profileDir must be a dedicated directory, not a filesystem root or home');
  }
  if (!isPathWithinPhysical(input.sandboxDir, input.profileDir)) {
    throw new HarnessIsolationError('configure', 'sandboxDir must be inside profileDir');
  }
  if (harnessPathsOverlap(input.profileDir, process.cwd()) || harnessPathsOverlap(input.sandboxDir, process.cwd())) {
    throw new HarnessIsolationError('configure', 'profileDir and sandboxDir must be outside the source repository');
  }
  if (
    state.bootId === input.bootId &&
    samePhysicalPath(state.profileDir, input.profileDir) &&
    samePhysicalPath(state.sandboxDir, input.sandboxDir)
  ) {
    return;
  }
  state = {
    bootId: input.bootId,
    profileDir: input.profileDir,
    sandboxDir: input.sandboxDir,
    runId: 'boot',
    generation: 0,
    inFlight: 0,
    ownedSessions: new Map(),
  };
}

export function validateHarnessRuntimeLayout(): void {
  if (!harnessEnabled()) return;
  const required = [
    'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'CS_USER_DATA_DIR',
    'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME', 'PI_CODING_AGENT_DIR',
    'OPENCODE_CONFIG_DIR', 'DSH_HOME', 'GEMINI_HOME',
  ];
  for (const key of required) {
    const value = process.env[key]?.trim();
    if (!value || !isAbsolute(value) || !isPathWithinPhysical(value, state.profileDir)) {
      throw new HarnessIsolationError('configure', `${key} must be inside the Harness profile`);
    }
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'CS_USER_DATA_DIR']) {
    if (harnessPathsOverlap(process.env[key]!, process.cwd())) {
      throw new HarnessIsolationError('configure', `${key} must not overlap the source repository`);
    }
  }
}

function deny(channel: string, detail: string): never {
  throw new HarnessIsolationError(channel, detail);
}

function inside(child: string, root: string): boolean {
  return isAbsolute(child) && isPathWithinPhysical(child, root);
}

function requireSandboxPath(channel: string, value: unknown): void {
  if (typeof value !== 'string' || !inside(value, state.sandboxDir)) deny(channel, 'path is outside the Harness sandbox');
}

function ownedSessionValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const sessionId = (value as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === 'string' && sessionId) return sessionId;
  }
  return undefined;
}

function requireOwnedSessionId(channel: string, sessionId: string | undefined): void {
  if (!sessionId) deny(channel, 'missing session id');
  const owned = state.ownedSessions.get(sessionId);
  if (!owned) deny(channel, 'session is not owned by the active run');
  if (owned.persistent === true) return;
  if (owned.bootId !== state.bootId || owned.runId !== state.runId) {
    deny(channel, 'session is not owned by the active run');
  }
}

function requireOwnedSession(channel: string, args: unknown[]): void {
  const value = args[0];
  if (Array.isArray(value)) {
    if (value.length === 0) deny(channel, 'missing session id');
    for (const item of value) requireOwnedSessionId(channel, ownedSessionValue(item));
    return;
  }
  requireOwnedSessionId(channel, ownedSessionValue(value));
}

function checkPathArray(channel: string, value: unknown, label = 'attachments'): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) deny(channel, `${label} must be an array`);
  for (const item of value) requireSandboxPath(channel, item);
}

function checkSelections(channel: string, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) deny(channel, 'selections must be an array');
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) deny(channel, 'selection must be an object');
    const selection = item as Record<string, unknown>;
    if (typeof selection.path === 'string') requireSandboxPath(channel, selection.path);
    if (typeof selection.cwd === 'string') requireSandboxPath(channel, selection.cwd);
    if (typeof selection.attachmentPath === 'string') requireSandboxPath(channel, selection.attachmentPath);
    if (selection.attachmentPaths !== undefined) checkPathArray(channel, selection.attachmentPaths, 'attachmentPaths');
  }
}

function checkPromptPayload(channel: string, req: { attachments?: unknown; selections?: unknown }): void {
  checkPathArray(channel, req.attachments);
  checkSelections(channel, req.selections);
}

function checkSessionChangePath(channel: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value || value.includes('\0')) deny(channel, 'invalid change path');
  if (isAbsolute(value)) {
    requireSandboxPath(channel, value);
    return;
  }
  const segments = value.replace(/\\/g, '/').split('/');
  if (segments.some((segment) => segment === '..')) deny(channel, 'change path escapes the session sandbox');
  if (/^[A-Za-z]:/.test(value)) requireSandboxPath(channel, value);
}

function checkSettingsPatch(channel: string, patch: unknown): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) deny(channel, 'settings patch must be an object');
  const allowed = new Set([
    'themeMode',
    'language',
    'zoomFactor',
    'logRetentionDays',
    'errorRetry',
    'displayCurrency',
    'cnyRate',
    'closeBehavior',
  ]);
  for (const key of Object.keys(patch as Record<string, unknown>)) {
    if (key !== 'browserUse' && !allowed.has(key)) deny(channel, `settings field ${key} is not allowed`);
  }
  const browserUse = (patch as { browserUse?: { mode?: unknown } }).browserUse;
  if (browserUse?.mode === 'everyday') deny(channel, 'everyday Chrome mode is forbidden');
}

function checkFsRead(channel: string, args: unknown[]): void {
  if (channel === IPC.fsBrowse && (args[0] === undefined || args[0] === null || args[0] === '')) {
    deny(channel, 'unscoped filesystem browse is forbidden');
  }
  if (args[0] !== undefined) requireSandboxPath(channel, args[0]);
  if (channel === IPC.fsTree && args[1] !== undefined) {
    if (typeof args[0] !== 'string' || typeof args[1] !== 'string') deny(channel, 'fsTree root and subpath must be strings');
    requireSandboxPath(channel, resolve(args[0], args[1]));
  }
}

function checkRemoteSettingsPatch(channel: string, patch: unknown): void {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) deny(channel, 'settings patch must be validated');
  if (Object.prototype.hasOwnProperty.call(patch, 'remote')) deny(channel, 'remote settings are not writable');
  const browserUse = (patch as { browserUse?: { mode?: unknown } }).browserUse;
  if (browserUse?.mode === 'everyday') deny(channel, 'everyday Chrome mode is forbidden');
}

const HARNESS_ALLOWED_IPC = new Set<string>([
  IPC.sessionList,
  IPC.outboxLoad,
  IPC.windowChromeState,
  IPC.badgeSet,
  IPC.raceList,
  IPC.cronList,
  IPC.cronRunsList,
  IPC.sessionPrompt,
  IPC.sessionCancel,
  IPC.sessionWarmUp,
  IPC.sessionSetModel,
  IPC.sessionSetEffort,
  IPC.sessionSetMode,
  IPC.sessionSetPlanMode,
  IPC.sessionAnswerPermission,
  IPC.sessionClose,
  IPC.sessionRename,
  IPC.sessionMessagesGet,
  IPC.sessionMessagesTail,
  IPC.sessionMessageTranscript,
  IPC.sessionWorkflowTranscript,
  IPC.sessionBackgroundTasks,
  IPC.sessionSetActive,
  IPC.sessionSearch,
  IPC.sessionShadowRefusal,
  IPC.sessionChangesList,
  IPC.sessionChangesDiff,
  IPC.sessionMessageExists,
  IPC.sessionUndoPreview,
  IPC.sessionMarkRead,
  IPC.sessionMarkReadBatch,
  IPC.sessionSetPinned,
  IPC.sessionSetLocked,
  IPC.sessionReload,
  IPC.settingsGet,
  IPC.appZoomGet,
  IPC.appUpdateGet,
  IPC.appUpdateState,
  IPC.usageStats,
  IPC.sessionUsageCost,
  IPC.providerQuota,
  IPC.engineConfigsGet,
  IPC.engineBootstrapDisplayGet,
  IPC.engineCliVersionsGet,
  IPC.opencodeCatalogGet,
  IPC.opencodeIntegrationsGet,
  IPC.ompCatalogGet,
  IPC.dshCatalogGet,
  IPC.kimiCatalogGet,
  IPC.codexProviderCatalog,
  IPC.codexProviderCatalogsGet,
  IPC.piCatalogGet,
  IPC.antigravityCatalogGet,
  IPC.antigravityAccountsGet,
  IPC.antigravityWarmupStatus,
  IPC.ompQuota,
  IPC.enginesStatus,
  IPC.notificationList,
  IPC.notificationMarkRead,
  IPC.notificationMarkAllRead,
  IPC.notificationClearRead,
  IPC.notificationMarkReadForSession,
  IPC.remoteGetStatus,
  IPC.remotePushList,
  IPC.remoteScreencastInputGet,
  IPC.deviceGetMetrics,
  IPC.logsDir,
  IPC.logWrite,
  IPC.fsRead,
  IPC.fsTree,
  IPC.fsBrowse,
  IPC.fsSearch,
  IPC.fsIsDir,
  IPC.fsExists,
  IPC.fsWatch,
  IPC.fsResolve,
  IPC.attachmentDataUrl,
  IPC.slashList,
  IPC.extensionRegistryDropped,
  IPC.promptsList,
  IPC.promptsSave,
  IPC.promptsDelete,
  IPC.promptsTogglePin,
  IPC.promptsReorderPinned,
  IPC.promptsDuplicate,
  IPC.promptsRecordUse,
  IPC.promptsImport,
  IPC.promptsImportStarters,
  IPC.promptsInfo,
]);

export function assertHarnessIpcAllowed(channel: string, args: unknown[]): void {
  if (!harnessEnabled()) return;
  if (!state.profileDir || !state.sandboxDir) deny(channel, 'isolation policy is not configured');

  if (channel === IPC.settingsSet) {
    checkSettingsPatch(channel, args[0]);
    return;
  }
  if (channel === IPC.sessionCreate) {
    const req = args[0] as Record<string, unknown> | undefined;
    requireSandboxPath(channel, req?.cwd);
    for (const field of ['workspaceId', 'worktree', 'raceId', 'derivedKind', 'parentSessionId', 'scheduleAntigravitySlot']) {
      if (req?.[field] !== undefined) deny(channel, `${field} is disabled in Harness mode`);
    }
    return;
  }
  if (channel === IPC.trustCheck || channel === IPC.trustConfirm) {
    const req = args[0] as { cwd?: unknown } | undefined;
    requireSandboxPath(channel, req?.cwd);
    return;
  }
  if (channel === IPC.sessionDelete || channel === IPC.sessionSetArchived) {
    requireOwnedSession(channel, args);
    return;
  }
  if (channel === IPC.sessionPrompt) {
    requireOwnedSession(channel, args);
    const req = args[0] as { attachments?: unknown; selections?: unknown } | undefined;
    if (!req) deny(channel, 'missing prompt request');
    checkPromptPayload(channel, req);
    return;
  }
  const ownedSessionChannels = new Set<string>([
    IPC.sessionCancel,
    IPC.sessionWarmUp,
    IPC.sessionSetModel,
    IPC.sessionSetEffort,
    IPC.sessionSetMode,
    IPC.sessionSetPlanMode,
    IPC.sessionAnswerPermission,
    IPC.sessionClose,
    IPC.sessionRename,
    IPC.sessionReload,
    IPC.sessionSetPinned,
    IPC.sessionSetLocked,
    IPC.sessionMarkRead,
    IPC.sessionMarkReadBatch,
    IPC.sessionSteer,
    IPC.sessionCancelSteer,
    IPC.sessionGoalSet,
    IPC.sessionGoalControl,
    IPC.sessionCompact,
    IPC.sessionContinue,
    IPC.sessionFork,
    IPC.sessionPromoteSidechat,
    IPC.sessionForkEngine,
    IPC.sessionEngineSwitchPlan,
    IPC.sessionTakeover,
    IPC.sessionChangesList,
    IPC.sessionChangesDiff,
    IPC.sessionChangesRevert,
    IPC.sessionChangesAccept,
    IPC.sessionChangesRevertSafety,
    IPC.sessionChangesUndoRevert,
    IPC.sessionUndo,
    IPC.sessionUndoPreview,
  ]);
  if (ownedSessionChannels.has(channel)) {
    requireOwnedSession(channel, args);
    if (channel === IPC.sessionSteer || channel === IPC.sessionGoalSet) {
      checkPathArray(channel, args[2]);
      if (channel === IPC.sessionSteer) checkSelections(channel, args[5]);
    }
    if (channel === IPC.sessionChangesDiff || channel === IPC.sessionChangesRevert || channel === IPC.sessionChangesAccept) {
      checkSessionChangePath(channel, args[1]);
    }
    return;
  }
  if (channel === IPC.remoteConfigure) {
    if (!harnessWithRemoteFlag()) deny(channel, 'remote configuration is disabled in this Harness run');
    const req = args[0] as Record<string, unknown> | undefined;
    if (req?.relayUrl !== undefined && req.relayUrl !== '') deny(channel, 'external relayUrl is disabled in Harness mode');
    if (req?.relayExtraUrls !== undefined && (!Array.isArray(req.relayExtraUrls) || req.relayExtraUrls.length > 0)) {
      deny(channel, 'extra relay URLs are disabled in Harness mode');
    }
    if (req?.tailscaleRelayEnabled !== undefined) deny(channel, 'provider tailscale is disabled in Harness mode');
    if (req?.lanRelayEnabled !== undefined && req.lanRelayEnabled !== true) deny(channel, 'only the isolated LAN relay may be enabled in Harness mode');
    const providers = req?.providers as Record<string, unknown> | undefined;
    if (providers) {
      for (const key of Object.keys(providers)) {
        if (key !== 'lan') deny(channel, `provider ${key} is disabled in Harness mode`);
      }
      const lan = providers.lan as { enabled?: unknown } | undefined;
      if (lan?.enabled !== true) deny(channel, 'only the isolated LAN relay may be enabled in Harness mode');
    }
    return;
  }
  if ((channel === IPC.remoteQueueSync || channel === IPC.remoteQueueConsumed) && harnessWithRemoteFlag()) return;
  if (channel === IPC.remoteGeneratePairing && harnessWithRemoteFlag()) return;
  if (channel === IPC.remoteRevokeDevice && harnessWithRemoteFlag()) return;
  if (channel === IPC.remoteGetStatus || channel === IPC.remotePushList || channel === IPC.remoteScreencastInputGet) return;

  const hardDenied = new Set<string>([
    IPC.dataDirSet,
    IPC.dataDirInspect,
    IPC.dataDirMigrate,
    IPC.dataDirMigrateCheck,
    IPC.dataDirRemoveOld,
    IPC.appRelaunch,
    IPC.appLoginItemSet,
    IPC.appContextMenuSet,
    IPC.engineCliUpdate,
    IPC.engineCliUpdateCancel,
    IPC.engineCliRollback,
    IPC.dialogPickFolder,
    IPC.sessionExport,
    IPC.sessionExportLogs,
    IPC.sessionWorkspaceUpdate,
    IPC.promptsImportFile,
    IPC.promptsExportFile,
    IPC.promptsRevealFile,
    IPC.htmlPreviewSave,
    IPC.htmlPreviewOpenExternal,
    IPC.logsOpenDir,
    IPC.terminalCreate,
    IPC.terminalInput,
    IPC.mcpTest,
    IPC.openIn,
    IPC.fsGitStatus,
    IPC.gitBaseContent,
    IPC.attachmentSaveTemp,
    IPC.webExternalList,
    IPC.webExternalCapture,
  ]);
  if (hardDenied.has(channel)) deny(channel, 'operation is disabled in Harness mode');
  if (
    channel.startsWith('remote:') ||
    channel.startsWith('web:') ||
    channel.startsWith('browser:') ||
    channel.startsWith('computer:') ||
    channel.startsWith('worktree:') ||
    channel.startsWith('workspace:') ||
    channel.startsWith('extension:skill-') ||
    channel.startsWith('terminal:') ||
    channel.startsWith('xagent:') ||
    channel.startsWith('session-link:') ||
    channel.startsWith('html-preview:') ||
    channel === IPC.mcpImportEngine
  ) {
    deny(channel, 'operation family is disabled in Harness mode');
  }

  const fsWriteChannels = new Set<string>([
    IPC.fsWrite,
    IPC.fsReplace,
    IPC.fsImport,
    IPC.fsRename,
    IPC.fsMove,
    IPC.fsCopy,
    IPC.fsDelete,
    IPC.fsCreate,
  ]);
  if (fsWriteChannels.has(channel)) {
    requireSandboxPath(channel, args[0]);
    if (channel === IPC.fsWrite) requireSandboxPath(channel, args[2]);
    if (channel === IPC.fsMove || channel === IPC.fsCopy || channel === IPC.fsRename || channel === IPC.fsDelete || channel === IPC.fsCreate) {
      requireSandboxPath(channel, args[1]);
    }
    if (channel === IPC.fsMove || channel === IPC.fsCopy) requireSandboxPath(channel, args[2]);
    if (channel === IPC.fsImport && Array.isArray(args[1])) {
      for (const source of args[1]) requireSandboxPath(channel, source);
    }
    return;
  }
  if (channel === IPC.fsRead || channel === IPC.fsTree || channel === IPC.fsBrowse || channel === IPC.fsSearch) {
    checkFsRead(channel, args);
    return;
  }
  if (channel === IPC.fsIsDir || channel === IPC.fsExists) {
    if (args[0] !== undefined) requireSandboxPath(channel, args[0]);
    return;
  }
  if (channel === IPC.fsWatch) {
    if (!Array.isArray(args[0])) deny(channel, 'fsWatch expects a path array');
    for (const path of args[0]) requireSandboxPath(channel, path);
    return;
  }
  if (channel === IPC.fsResolve) {
    requireOwnedSession(channel, args);
    return;
  }
  if (channel === IPC.attachmentDataUrl) {
    requireSandboxPath(channel, args[0]);
    return;
  }
  if (HARNESS_ALLOWED_IPC.has(channel)) return;
  deny(channel, 'channel is not in the Harness allowlist');
}

const HARNESS_ALLOWED_RPC = new Set([
  'session.list',
  'session.listArchived',
  'session.digests',
  'session.getMessages',
  'session.getMessagesTail',
  'session.getTurnOutline',
  'session.messageBody',
  'session.workflowTranscript',
  'session.locate',
  'session.search',
  'session.getQueued',
  'session.getMeta',
  'session.getRuntime',
  'session.selectionSnapshot',
  'session.getUserImages',
  'session.getProviderCatalog',
  'session.changesList',
  'session.changesDiff',
  'engine.listAvailable',
  'engine.settingsCatalog',
  'settings.getPublic',
  'usage.stats',
  'usage.providerQuota',
  'race.list',
  'prompts.list',
  'prompts.recordUse',
  'cron.list',
  'cron.runs',
  'workspace.list',
  'project.list',
  'sessionLink.state',
  'archive.deleteFlowStatus',
  'subagent.getApplyStatus',
  'worktree.pendingSummary',
  'notification.list',
  'notification.markRead',
  'notification.markReadForSession',
  'notification.markAllRead',
  'notification.clearRead',
  'approval.list',
  'device.createTransfer',
  'device.ping',
  'device.setVisibility',
  'device.report',
  'device.logs',
]);

export function assertHarnessRpcAllowed(
  method: string,
  params: Record<string, unknown>,
  options?: { sanitizedSettingsPatch?: unknown },
): void {
  if (!harnessEnabled()) return;
  if (!state.profileDir || !state.sandboxDir) deny(method, 'isolation policy is not configured');
  if (process.env.CS_HARNESS_WITH_REMOTE !== '1') deny(method, 'remote RPC is disabled in this Harness run');
  if (method === 'session.create') {
    if (params.workspaceId !== undefined) deny(method, 'workspace creation is disabled in Harness mode');
    if (params.worktree !== undefined) deny(method, 'worktree creation is disabled in Harness mode');
    for (const field of ['raceId', 'derivedKind', 'parentSessionId', 'scheduleAntigravitySlot']) {
      if (params[field] !== undefined) deny(method, `${field} is disabled in Harness mode`);
    }
    requireSandboxPath(method, params.cwd);
    return;
  }
  if (method === 'trust.confirm') {
    requireSandboxPath(method, params.cwd);
    return;
  }
  if (method === 'settings.update') {
    if (!options || !Object.prototype.hasOwnProperty.call(options, 'sanitizedSettingsPatch')) {
      deny(method, 'settings patch must be validated before asserting Harness access');
    }
    checkRemoteSettingsPatch(method, options.sanitizedSettingsPatch);
    return;
  }
  if (method === 'session.send' || method === 'session.enqueue') {
    requireOwnedSessionId(method, ownedSessionValue(params));
    checkPromptPayload(method, params);
    return;
  }
  if (method === 'session.changesDiff') {
    requireOwnedSessionId(method, ownedSessionValue(params));
    checkSessionChangePath(method, params.path);
    return;
  }
  if (method === 'sidechat.open') {
    requireOwnedSessionId(method, typeof params.parentId === 'string' ? params.parentId : undefined);
    return;
  }
  const ownedRpcMethods = new Set([
    'approval.respond',
    'session.cancel',
    'session.setArchived',
    'session.markRead',
    'session.rename',
    'session.setModel',
    'session.setEffort',
    'session.setMode',
    'session.setPlanMode',
    'session.setPinned',
    'session.setLocked',
    'session.setSwarm',
    'session.warmUp',
    'session.compact',
    'session.continue',
    'session.retryCancel',
    'session.retryNow',
    'session.undo',
    'session.fork',
    'sidechat.promote',
    'session.forkToEngine',
    'session.send',
    'session.enqueue',
    'session.changesList',
  ]);
  if (ownedRpcMethods.has(method)) {
    requireOwnedSessionId(method, ownedSessionValue(params));
    return;
  }
  if (HARNESS_ALLOWED_RPC.has(method)) return;
  deny(method, 'RPC method is not in the Harness allowlist');
}

function resultSessionId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const value = result as { id?: unknown; sessionId?: unknown; session?: { id?: unknown } };
  for (const candidate of [value.id, value.sessionId, value.session?.id]) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

export function trackHarnessRpcResult(method: string, result: unknown): void {
  if (!harnessEnabled() || !['session.create', 'session.fork', 'sidechat.open', 'sidechat.promote', 'session.forkToEngine'].includes(method)) return;
  const id = resultSessionId(result);
  if (id) {
    state.ownedSessions.set(id, { bootId: state.bootId, runId: state.runId });
    ownershipListener?.();
  }
}

export function trackHarnessIpcResult(channel: string, result: unknown): void {
  if (!harnessEnabled() || (channel !== IPC.sessionCreate && channel !== IPC.sessionFork && channel !== IPC.sessionPromoteSidechat && channel !== IPC.sessionForkEngine)) return;
  const id = resultSessionId(result);
  if (id) {
    state.ownedSessions.set(id, { bootId: state.bootId, runId: state.runId });
    ownershipListener?.();
  }
}

export function seedHarnessOwnedSessions(ids: readonly unknown[]): void {
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue;
    const existing = state.ownedSessions.get(id);
    if (existing && existing.persistent !== true && existing.bootId === state.bootId) continue;
    state.ownedSessions.set(id, { bootId: state.bootId, runId: state.runId, persistent: true });
  }
}

export function setHarnessOwnershipListener(listener: (() => void) | undefined): void {
  ownershipListener = listener;
}

export function harnessOwnedSessionIds(): string[] {
  return [...state.ownedSessions.keys()].sort();
}

export function beginHarnessIpc(): void {
  if (harnessEnabled()) state.inFlight += 1;
}

export function endHarnessIpc(): void {
  if (harnessEnabled()) state.inFlight = Math.max(0, state.inFlight - 1);
}

export function setHarnessRunLease(runId: string): { runId: string; generation: number } {
  if (!harnessEnabled()) return { runId, generation: 0 };
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(runId)) throw new HarnessIsolationError('/trace/run', 'invalid run id');
  if (state.inFlight > 0) throw new HarnessIsolationError('/trace/run', 'an IPC operation is still in flight');
  state.runId = runId;
  state.generation += 1;
  return { runId: state.runId, generation: state.generation };
}

export function harnessRunLease(): { runId: string; generation: number; inFlight: number } {
  return { runId: state.runId, generation: state.generation, inFlight: state.inFlight };
}

export function harnessOwnershipSnapshot(): Record<string, OwnedSession> {
  return Object.fromEntries(state.ownedSessions);
}

export function harnessPathsOverlap(left: string, right: string): boolean {
  return samePhysicalPath(left, right) || isPathWithinPhysical(left, right) || isPathWithinPhysical(right, left);
}
