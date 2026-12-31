import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSafeCronTaskId } from '@shared/cronTaskId';
import { CUSTOM_ACP_CHAT_ONLY_CWD } from '@shared/customAcp';
import { isCustomAcpEngine } from '@shared/engines';
import { IPC } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';

import { isPathWithinPhysical, samePhysicalPath } from '../util/pathIdentity';
import { normalizeAddressBarInput, normalizeNavUrl } from '../webbrowser/urlClassify';
import { checkHarnessScopedReadIpc } from './harnessReadPolicy';
import { assertHarnessRpcAllowed as assertHarnessRpcPolicyAllowed, type HarnessRpcPolicyPort } from './isolationRpcPolicy';
import { checkHarnessSessionLinkIpc } from './sessionLinkPolicy';
import { assertTurnChangeIpcArgs } from './turnChangeIsolation';

interface OwnedSession {
  bootId: string;
  runId: string;
  /** 从 profile 持久化台账恢复的历史会话：由本 Harness 创建但允许跨重启继续驱动。 */
  persistent?: boolean;
}

interface HarnessWorkspaceAccess {
  userDataDir: string;
  metaOf(sessionId: string): SessionMeta | undefined;
  workspaceFoldersById(workspaceId: string): readonly string[] | undefined;
  terminalExists?(id: string): boolean;
  cronTaskExists?(id: string): boolean;
}

interface HarnessIsolationState {
  bootId: string;
  profileDir: string;
  sandboxDir: string;
  runId: string;
  generation: number;
  inFlight: number;
  ownedSessions: Map<string, OwnedSession>;
  ownedRaces: Map<string, OwnedSession>;
  /** 经 Harness 放行创建的桌面终端 id（handler 成功后登记，dispose 成功后移除）。 */
  ownedTerminals: Set<string>;
  /** 经 Harness 放行创建的定时任务 id（handler 成功后登记并持久化，cronDelete 成功后移除）。 */
  ownedCronIds: Set<string>;
  workspaceAccess?: HarnessWorkspaceAccess;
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
  ownedRaces: new Map(),
  ownedTerminals: new Set(),
  ownedCronIds: new Set(),
};

export class HarnessIsolationError extends Error {
  override readonly name = 'HarnessIsolationError';
  readonly code = 'CS_HARNESS_DENIED';
  readonly detail: string;

  constructor(channel: string, detail: string) {
    super(`[CS_HARNESS_DENIED] Harness blocked ${channel}: ${detail}`);
    this.detail = detail;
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

export function configureHarnessSafeStorage(
  electronApp: { commandLine: { appendSwitch: (name: string, value?: string) => void } },
  electronSafeStorage: { setUsePlainTextEncryption: (usePlainText: boolean) => void },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!harnessEnabled(env) || platform !== 'linux') return;
  // Never probe host GNOME Keyring / KWallet from an isolated Harness profile.
  electronApp.commandLine.appendSwitch('password-store', 'basic');
  if (harnessWithRemoteFlag(env)) {
    // Enable Chromium's basic_text backend strictly inside Harness --with-remote
    // so isolated Linux profiles can run remote pairing without modifying secretStore.
    electronSafeStorage.setUsePlainTextEncryption(true);
  }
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
    ownedRaces: new Map(),
    ownedTerminals: new Set(),
    ownedCronIds: new Set(),
  };
}

export function configureHarnessWorkspaceAccess(input: HarnessWorkspaceAccess): void {
  if (!state.profileDir) throw new HarnessIsolationError('configure', 'isolation policy is not configured');
  if (!isAbsolute(input.userDataDir) || !isPathWithinPhysical(input.userDataDir, state.profileDir)) {
    throw new HarnessIsolationError('configure', 'userDataDir must be inside the Harness profile');
  }
  state.workspaceAccess = input;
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

function requireRecordArg(channel: string, value: unknown, detail: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) deny(channel, detail);
  return value as Record<string, unknown>;
}

function strArg(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function requireSandboxPath(channel: string, value: unknown, opts: { sourceOnly?: boolean } = {}): void {
  if (typeof value === 'string' && inside(value, state.sandboxDir)) return;
  const managedRoot = state.workspaceAccess ? join(state.workspaceAccess.userDataDir, 'worktrees') : undefined;
  if (!opts.sourceOnly && typeof value === 'string' && managedRoot && inside(value, managedRoot)) return;
  deny(channel, 'path is outside the Harness sandbox');
}

function requireSourceSandboxPath(channel: string, value: unknown): void {
  requireSandboxPath(channel, value, { sourceOnly: true });
}

function requireWorkspaceFolders(channel: string, workspaceId: unknown, opts: { sourceOnly?: boolean } = {}): void {
  if (typeof workspaceId !== 'string' || !workspaceId) deny(channel, 'invalid workspace id');
  const access = state.workspaceAccess;
  if (!access) deny(channel, 'workspace metadata is not configured');
  const roots = access.workspaceFoldersById(workspaceId);
  if (!roots?.length) deny(channel, 'workspace folders are unavailable');
  for (const root of roots) requireSandboxPath(channel, root, opts);
}

function sessionRoots(meta: SessionMeta): string[] {
  if (meta.workspaceRoots?.length) return [...meta.workspaceRoots];
  const workspaceRoots = meta.workspaceId ? state.workspaceAccess?.workspaceFoldersById(meta.workspaceId) : undefined;
  if (workspaceRoots?.length) return [...workspaceRoots];
  return meta.cwd ? [meta.cwd] : [];
}

function requireOwnedSessionRoots(channel: string, value: unknown, opts: { sourceOnly?: boolean } = {}): void {
  const sessionId = ownedSessionValue(value);
  requireOwnedSessionId(channel, sessionId);
  const access = state.workspaceAccess;
  if (!access) deny(channel, 'workspace metadata is not configured');
  const meta = access.metaOf(sessionId!);
  if (!meta) deny(channel, 'session metadata is unavailable');
  const roots = sessionRoots(meta);
  if (roots.length === 0) deny(channel, 'session workspace roots are unavailable');
  for (const root of roots) requireSandboxPath(channel, root, opts);
}

function ownedSessionValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const sessionId = (value as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === 'string' && sessionId) return sessionId;
  }
  return undefined;
}

function isOwnedEntryActive(owned: OwnedSession | undefined): boolean {
  if (!owned) return false;
  if (owned.persistent === true) return true;
  return owned.bootId === state.bootId && owned.runId === state.runId;
}

function requireOwnedRaceId(channel: string, raceId: unknown): void {
  if (typeof raceId !== 'string' || !raceId) deny(channel, 'missing race id');
  if (!isOwnedEntryActive(state.ownedRaces.get(raceId))) {
    deny(channel, 'race is not owned by the active run');
  }
}

function requireOwnedSessionId(channel: string, sessionId: string | undefined): void {
  if (!sessionId) deny(channel, 'missing session id');
  if (isOwnedEntryActive(state.ownedSessions.get(sessionId))) return;
  const raceId = state.workspaceAccess?.metaOf(sessionId)?.raceId;
  if (raceId && isOwnedEntryActive(state.ownedRaces.get(raceId))) return;
  deny(channel, 'session is not owned by the active run');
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

function requireOwnedTerminalId(channel: string, id: unknown): void {
  if (typeof id !== 'string' || !id) deny(channel, 'missing terminal id');
  if (!state.ownedTerminals.has(id)) deny(channel, 'terminal is not owned by the active Harness boot');
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/**
 * Harness 内置浏览器（停靠 WCV）URL 白名单单一真源：
 *  - 离线模式（默认）：只允许 `about:blank`、回环 HTTP(S)（`localhost` / `127.0.0.1` / `[::1]`）及沙盒内 `file://`；
 *  - 所有 Harness 模式（含 `--live`）：`file://` 均须物理位于沙盒内，且拒绝 `file://evil-host/...` / 危险协议。
 */
export function isHarnessWebUrlAllowed(rawUrl: string): boolean {
  if (!harnessEnabled()) return true;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^about:blank$/i.test(trimmed)) return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === 'file:') {
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return false;
    if (!state.sandboxDir) return false;
    try {
      return inside(fileURLToPath(parsed), state.sandboxDir);
    } catch {
      return false;
    }
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return !harnessOffline() || isLoopbackHost(parsed.hostname);
  }
  return false;
}

function requireHarnessWebUrl(
  channel: string,
  rawUrl: unknown,
  opts: { allowEmpty: boolean; manualInput: boolean },
): void {
  if (rawUrl === undefined) {
    if (opts.allowEmpty) return;
    deny(channel, 'missing web URL');
  }
  if (typeof rawUrl !== 'string') deny(channel, 'web URL must be a string');
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    if (opts.allowEmpty) return;
    deny(channel, 'empty web URL');
  }
  if (/^about:blank$/i.test(trimmed)) return;
  const normalized = opts.manualInput ? normalizeAddressBarInput(trimmed) : normalizeNavUrl(trimmed);
  if (!normalized || !isHarnessWebUrlAllowed(normalized)) {
    deny(channel, 'web URL is not allowed in Harness mode');
  }
}

function requireWebPayload(channel: string, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) deny(channel, 'invalid web request');
  return value as Record<string, unknown>;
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
    'onboardingCompleted',
    'race',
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
  IPC.sessionMessagesPage,
  IPC.sessionHistoryIndex,
  IPC.sessionMessagesTail,
  IPC.sessionMessageTranscript,
  IPC.sessionMessageToolBlobs,
  IPC.sessionMessageBodyGet,
  IPC.sessionWorkflowTranscript,
  IPC.sessionBackgroundTasks,
  IPC.sessionSetActive,
  IPC.sessionSearch,
  IPC.htmlPreviewPublish,
  IPC.htmlPreviewRelease,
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
  IPC.appInfoGet,
  IPC.appZoomGet,
  IPC.appUpdateGet,
  IPC.appUpdateState,
  IPC.starPromptGet,
  IPC.starPromptState,
  IPC.appLoginItemGet,
  IPC.appContextMenuGet,
  IPC.compatAuditGet,
  IPC.themeSync,
  IPC.systemThemeGet,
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
  IPC.customAcpList,
  IPC.customAcpUpsert,
  IPC.customAcpDelete,
  IPC.customAcpReorder,
  IPC.customAcpSetGroupAnchor,
  IPC.customAcpDiscover,
]);

export function assertHarnessIpcAllowed(channel: string, args: unknown[]): void {
  if (!harnessEnabled()) return;
  if (!state.profileDir || !state.sandboxDir) deny(channel, 'isolation policy is not configured');

  if (channel === IPC.settingsSet) {
    checkSettingsPatch(channel, args[0]);
    return;
  }
  // 交互终端受控放行：cwd 必须落在沙盒内；无论是否传 owner，只要 id 是未归属的既有终端一律拒绝
  // （防止带合法自有 owner 碰撞杀掉或劫持存量终端）。登记与注销统一推迟到 trackHarnessIpcResult。
  if (channel === IPC.terminalCreate) {
    const [id, cwd, owner] = args;
    if (typeof id !== 'string' || !id || id.length > 128 || id.startsWith('remote:')) deny(channel, 'invalid terminal id');
    requireSandboxPath(channel, cwd);
    if (owner !== undefined) {
      requireOwnedSessionId(channel, typeof owner === 'string' ? owner : undefined);
    }
    if (!state.ownedTerminals.has(id) && state.workspaceAccess?.terminalExists?.(id)) {
      deny(channel, 'cannot collide with an unowned existing terminal');
    }
    return;
  }
  if (channel === IPC.terminalInput) {
    const [id, data] = args;
    requireOwnedTerminalId(channel, id);
    if (typeof data !== 'string' || data.length > 64 * 1024) deny(channel, 'invalid terminal input');
    return;
  }
  if (channel === IPC.terminalResize) {
    const [id, cols, rows] = args;
    requireOwnedTerminalId(channel, id);
    if (
      typeof cols !== 'number' ||
      typeof rows !== 'number' ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > 1000 ||
      rows > 1000
    ) {
      deny(channel, 'invalid terminal size');
    }
    return;
  }
  if (channel === IPC.terminalDispose) {
    const [id] = args;
    requireOwnedTerminalId(channel, id);
    return;
  }
  // cron.start() 在 Harness 下已由 main/index.ts 显式禁用且 cronRunNow 不在白名单内，
  // 这里严守任务 id 合法性（拒空串/'new' 与保留名 '_unsafe'）、禁覆写未归属存量任务、
  // 并逐项校验 sessionId / sessionIds 全量归属；所有权登记/注销推迟到 trackHarnessIpcResult。
  if (channel === IPC.cronSave) {
    const task = args[0] as Record<string, unknown> | undefined;
    if (!task || typeof task !== 'object' || Array.isArray(task)) deny(channel, 'cron task must be an object');
    const taskId = task.id;
    if (typeof taskId !== 'string' || !taskId || taskId === 'new' || taskId.length > 128 || !isSafeCronTaskId(taskId)) {
      deny(channel, 'cron task requires an explicit safe non-reserved id in Harness mode');
    }
    if (!state.ownedCronIds.has(taskId) && state.workspaceAccess?.cronTaskExists?.(taskId)) {
      deny(channel, 'cannot overwrite an unowned existing cron task');
    }
    if (task.cwd !== undefined && task.cwd !== '') requireSandboxPath(channel, task.cwd);
    if (task.workspaceId !== undefined) requireWorkspaceFolders(channel, task.workspaceId);
    checkPathArray(channel, task.attachments);
    if (task.sessionId !== undefined && task.sessionId !== '') {
      requireOwnedSessionId(channel, typeof task.sessionId === 'string' ? task.sessionId : undefined);
    }
    if (task.sessionIds !== undefined) {
      if (!Array.isArray(task.sessionIds)) deny(channel, 'sessionIds must be an array');
      for (const item of task.sessionIds) {
        if (typeof item !== 'string' || !item) deny(channel, 'sessionIds entries must be non-empty session id strings');
        requireOwnedSessionId(channel, item);
      }
    }
    return;
  }
  if (channel === IPC.cronDelete) {
    const id = args[0];
    if (typeof id !== 'string' || !state.ownedCronIds.has(id)) deny(channel, 'cron task is not owned by the active Harness profile');
    return;
  }
  // 停靠内置浏览器受控放行：仅放行自有会话的停靠视图生命周期与冻帧 IPC；
  // URL 由 isHarnessWebUrlAllowed 限定在 about:blank / 回环地址 / 沙盒内 file://，其余 web:* 一律继续硬拒。
  if (channel === IPC.webOpen || channel === IPC.webTabNew) {
    const req = requireWebPayload(channel, args[0]);
    requireOwnedSessionId(channel, typeof req.sessionId === 'string' ? req.sessionId : undefined);
    requireHarnessWebUrl(channel, req.url, { allowEmpty: true, manualInput: false });
    return;
  }
  if (channel === IPC.webNavigate) {
    const req = requireWebPayload(channel, args[0]);
    requireOwnedSessionId(channel, typeof req.sessionId === 'string' ? req.sessionId : undefined);
    requireHarnessWebUrl(channel, req.url, { allowEmpty: false, manualInput: true });
    return;
  }
  if (channel === IPC.webUrlPool) {
    const req = requireWebPayload(channel, args[0]);
    requireSandboxPath(channel, req.root);
    return;
  }
  const ownedWebChannels = new Set<string>([
    IPC.webClose,
    IPC.webTabClose,
    IPC.webTabActivate,
    IPC.webTabFreeze,
    IPC.webGoBack,
    IPC.webGoForward,
    IPC.webReload,
    IPC.webSetBounds,
    IPC.webFreezeFrame,
    IPC.webGetState,
    IPC.webSetViewport,
    IPC.webDebugWatch,
    IPC.webRecordSnapshot,
    IPC.webAnnotationsSnapshot,
  ]);
  if (ownedWebChannels.has(channel)) {
    const req = requireWebPayload(channel, args[0]);
    requireOwnedSessionId(channel, typeof req.sessionId === 'string' ? req.sessionId : undefined);
    return;
  }
  if (channel === IPC.sessionCreate) {
    const req = args[0] as Record<string, unknown> | undefined;
    requireSourceSandboxPath(channel, req?.cwd);
    for (const field of ['worktree', 'raceId', 'derivedKind', 'parentSessionId', 'scheduleAntigravitySlot']) {
      if (req?.[field] !== undefined) deny(channel, `${field} is disabled in Harness mode`);
    }
    if (req?.workspaceId !== undefined) requireWorkspaceFolders(channel, req.workspaceId, { sourceOnly: true });
    return;
  }
  if (channel === IPC.workspaceCreate) {
    const req = args[0] as { folders?: unknown } | undefined;
    if (!Array.isArray(req?.folders)) deny(channel, 'workspace folders must be an array');
    for (const folder of req.folders) requireSourceSandboxPath(channel, folder);
    return;
  }
  if (channel === IPC.worktreeInspect) {
    const req = args[0] as { cwd?: unknown; workspaceId?: unknown } | undefined;
    if (req?.cwd !== undefined) requireSourceSandboxPath(channel, req.cwd);
    if (req?.workspaceId !== undefined) requireWorkspaceFolders(channel, req.workspaceId, { sourceOnly: true });
    return;
  }
  if (channel === IPC.worktreeIsolatePrecheck || channel === IPC.worktreeBranchToWorktree || channel === IPC.worktreeImplementPlanInWorktree) {
    requireOwnedSessionRoots(channel, args[0], { sourceOnly: true });
    return;
  }
  if (channel === IPC.worktreeCurrentBranch || channel === IPC.worktreeDeletePrecheck || channel === IPC.worktreeMergePrecheck || channel === IPC.gitSessionStatus) {
    requireOwnedSessionRoots(channel, args[0]);
    return;
  }
  if (channel === IPC.sessionWorkspaceUpdate) {
    requireOwnedSessionRoots(channel, args[0]);
    const req = args[0] as { members?: unknown; activeCwd?: unknown; workspaceId?: unknown } | undefined;
    if (req?.members !== undefined) {
      if (!Array.isArray(req.members)) deny(channel, 'workspace members must be an array');
      for (const member of req.members) requireSandboxPath(channel, member);
    }
    if (req?.activeCwd !== undefined) requireSandboxPath(channel, req.activeCwd);
    if (req?.workspaceId !== undefined) requireWorkspaceFolders(channel, req.workspaceId);
    return;
  }
  if (channel === IPC.trustCheck || channel === IPC.trustConfirm) {
    const req = args[0] as { engine?: string; cwd?: unknown } | undefined;
    if (isCustomAcpEngine(req?.engine) && req?.cwd === CUSTOM_ACP_CHAT_ONLY_CWD) return;
    requireSandboxPath(channel, req?.cwd);
    return;
  }
  if (channel === IPC.customAcpGetTrustSummary) {
    const [profileId, cwd] = args;
    if (typeof profileId !== 'string' || !profileId.trim()) deny(channel, 'missing custom ACP profile id');
    if (cwd === CUSTOM_ACP_CHAT_ONLY_CWD) return;
    requireSandboxPath(channel, cwd);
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
    IPC.sessionAppendNote,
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
    IPC.sessionTurnChanges,
    IPC.sessionTurnChangesSummary,
    IPC.sessionTurnFileDiff,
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
    assertTurnChangeIpcArgs(channel, args, deny, requireSandboxPath);
    return;
  }
  if (channel === IPC.sessionRaceResultPatch) {
    const req = requireRecordArg(channel, args[0], 'missing race result patch request');
    requireOwnedSessionId(channel, strArg(req.sessionId));
    requireOwnedRaceId(channel, req.raceId);
    return;
  }
  if (channel === IPC.raceHandoffToHost) {
    const req = requireRecordArg(channel, args[0], 'missing race handoff request');
    requireOwnedRaceId(channel, req.raceId);
    return;
  }
  if (channel === IPC.raceDistillStart) {
    const req = requireRecordArg(channel, args[0], 'missing race distill request');
    requireOwnedSessionRoots(channel, strArg(req.hostSessionId));
    return;
  }
  if (channel === IPC.raceDistillCancel || channel === IPC.raceDistillGet) {
    requireOwnedSessionId(channel, strArg(args[0]));
    return;
  }
  if (channel === IPC.raceCreate) {
    const req = requireRecordArg(channel, args[0], 'missing race create request');
    const hasCwd = typeof req.cwd === 'string' && req.cwd.length > 0;
    const hasParent = typeof req.parentSessionId === 'string' && req.parentSessionId.length > 0;
    if (req.cwd !== undefined && req.cwd !== '') requireSandboxPath(channel, req.cwd);
    if (req.parentSessionId !== undefined && req.parentSessionId !== '') {
      requireOwnedSessionRoots(channel, req.parentSessionId);
    }
    checkPathArray(channel, req.attachments);
    if (!hasCwd && !hasParent) deny(channel, 'race cwd or parentSessionId is required');
    return;
  }
  const ownedRaceChannels = new Set<string>([
    IPC.raceGet,
    IPC.raceAdopt,
    IPC.raceRevokeAdopt,
    IPC.raceRerunJudge,
    IPC.raceRevise,
    IPC.raceFinalize,
    IPC.raceResume,
    IPC.raceOverrideAudit,
    IPC.raceReopen,
    IPC.raceSetPreJudgeMode,
    IPC.raceUpdateRole,
    IPC.raceStopRole,
    IPC.raceRetryRacer,
    IPC.raceEliminate,
    IPC.raceRestartPlanning,
    IPC.raceCancel,
    IPC.raceAcceptPreJudge,
    IPC.raceDismissPreJudge,
    IPC.raceSendSteering,
    IPC.raceCancelSteering,
    IPC.raceDismissSteering,
    // Multi-role audit channels (registered on cs-1224-zfxh branch; kept as literals here to avoid editing shared ipc.ts).
    'race:set-auditor-roster',
    'race:retry-auditor',
    'race:eliminate-auditor',
  ]);
  if (ownedRaceChannels.has(channel)) {
    requireOwnedRaceId(channel, args[0]);
    if (channel === IPC.raceSendSteering) {
      if (args[1] !== undefined) {
        requireOwnedSessionId(channel, typeof args[1] === 'string' ? args[1] : undefined);
      }
      checkPathArray(channel, args[3]);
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

  if (checkHarnessSessionLinkIpc(channel, args, requireOwnedSessionId, deny)) return;
  if (checkHarnessScopedReadIpc(channel, args, requireOwnedSessionId, requireSandboxPath, checkSessionChangePath, requireOwnedRaceId)) return;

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
    IPC.customAcpPickExecutable,
    IPC.sessionExport,
    IPC.sessionExportLogs,
    IPC.promptsImportFile,
    IPC.promptsExportFile,
    IPC.promptsRevealFile,
    IPC.raceBattleReportSave,
    IPC.htmlPreviewSave,
    IPC.htmlPreviewOpenExternal,
    IPC.logsOpenDir,
    IPC.mcpTest,
    IPC.customAcpProbe,
    IPC.openIn,
    IPC.gitCommitPlan,
    IPC.gitCommit,
    IPC.gitPush,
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
    channel.startsWith('xagent:') ||
    channel.startsWith('session-link:') ||
    (channel.startsWith('html-preview:') &&
      channel !== IPC.htmlPreviewPublish &&
      channel !== IPC.htmlPreviewRelease) ||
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
  if (channel === IPC.fsWatch) {
    if (!Array.isArray(args[0])) deny(channel, 'fsWatch expects a path array');
    for (const path of args[0]) requireSandboxPath(channel, path);
    return;
  }
  if (channel === IPC.fsResolve) {
    requireOwnedSession(channel, args);
    return;
  }
  if (HARNESS_ALLOWED_IPC.has(channel)) return;
  deny(channel, 'channel is not in the Harness allowlist');
}

const harnessRpcPolicyPort: HarnessRpcPolicyPort = {
  harnessEnabled,
  configuration: () => state,
  deny,
  requireSourceSandboxPath,
  requireSandboxPath,
  requireWorkspaceFolders,
  requireOwnedSessionRoots,
  ownedSessionValue,
  requireOwnedSessionId,
  requireOwnedRaceId,
  checkPromptPayload,
  checkSessionChangePath,
};

export function assertHarnessRpcAllowed(
  method: string,
  params: Record<string, unknown>,
  options?: { sanitizedSettingsPatch?: unknown },
): void {
  assertHarnessRpcPolicyAllowed(method, params, options, harnessRpcPolicyPort);
}

function resultSessionId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const value = result as { id?: unknown; sessionId?: unknown; session?: { id?: unknown }; meta?: { id?: unknown } };
  for (const candidate of [value.id, value.sessionId, value.session?.id, value.meta?.id]) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

function resultRaceId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const value = result as { id?: unknown; raceId?: unknown; race?: { id?: unknown } };
  for (const candidate of [value.raceId, value.race?.id, value.id]) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

export function trackHarnessRpcResult(method: string, result: unknown): void {
  if (!harnessEnabled()) return;
  if (method === 'race.create') {
    const raceId = resultRaceId(result);
    if (raceId) {
      state.ownedRaces.set(raceId, { bootId: state.bootId, runId: state.runId });
      ownershipListener?.();
    }
    return;
  }
  if (![
    'session.create',
    'session.fork',
    'sidechat.open',
    'sidechat.promote',
    'session.forkToEngine',
    'session.workspaceUpdate',
    'worktree.branchToWorktree',
    'worktree.implementPlanInWorktree',
  ].includes(method)) return;
  const id = resultSessionId(result);
  if (id) {
    state.ownedSessions.set(id, { bootId: state.bootId, runId: state.runId });
    ownershipListener?.();
  }
}

export function trackHarnessIpcResult(channel: string, result: unknown, args?: unknown[]): void {
  if (!harnessEnabled()) return;
  if (channel === IPC.terminalCreate) {
    const id = args?.[0];
    if (typeof id === 'string' && id) state.ownedTerminals.add(id);
    return;
  }
  if (channel === IPC.terminalDispose) {
    const id = args?.[0];
    if (typeof id === 'string' && id) state.ownedTerminals.delete(id);
    return;
  }
  if (channel === IPC.cronSave) {
    const task = args?.[0] as { id?: unknown } | undefined;
    const taskId = typeof task?.id === 'string' && task.id && task.id !== 'new' && task.id.length <= 128 && isSafeCronTaskId(task.id)
      ? task.id
      : undefined;
    const confirmedInResult =
      Array.isArray(result) && result.some((item) => item && typeof item === 'object' && (item as { id?: unknown }).id === taskId);
    if (taskId && confirmedInResult) {
      state.ownedCronIds.add(taskId);
      ownershipListener?.();
    }
    return;
  }
  if (channel === IPC.cronDelete) {
    const id = args?.[0];
    if (typeof id === 'string' && id && state.ownedCronIds.delete(id)) {
      ownershipListener?.();
    }
    return;
  }
  if (channel === IPC.raceCreate) {
    const raceId = resultRaceId(result);
    if (raceId) {
      state.ownedRaces.set(raceId, { bootId: state.bootId, runId: state.runId });
      ownershipListener?.();
    }
    return;
  }
  const tracked =
    channel === IPC.sessionCreate ||
    channel === IPC.sessionFork ||
    channel === IPC.sessionPromoteSidechat ||
    channel === IPC.sessionForkEngine ||
    channel === IPC.sessionWorkspaceUpdate ||
    channel === IPC.worktreeBranchToWorktree ||
    channel === IPC.worktreeImplementPlanInWorktree;
  if (!tracked) return;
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

export function seedHarnessOwnedRaces(ids: readonly unknown[]): void {
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue;
    const existing = state.ownedRaces.get(id);
    if (existing && existing.persistent !== true && existing.bootId === state.bootId) continue;
    state.ownedRaces.set(id, { bootId: state.bootId, runId: state.runId, persistent: true });
  }
}

export function seedHarnessOwnedCrons(ids: readonly unknown[]): void {
  for (const id of ids) {
    if (typeof id !== 'string' || !id || id === 'new' || id.length > 128 || !isSafeCronTaskId(id)) continue;
    state.ownedCronIds.add(id);
  }
}

export function setHarnessOwnershipListener(listener: (() => void) | undefined): void {
  ownershipListener = listener;
}

export function harnessOwnedSessionIds(): string[] {
  return [...state.ownedSessions.keys()].sort();
}

export function harnessOwnedRaceIds(): string[] {
  return [...state.ownedRaces.keys()].sort();
}

export function harnessOwnedCronIds(): string[] {
  return [...state.ownedCronIds].sort();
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
