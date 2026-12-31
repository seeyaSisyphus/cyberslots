/**
 * CyberSlots (赛博老虎机) — Electron main entry.
 * Window management, single-instance lock, engine lifecycle & cleanup.
 */

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, shell, Tray, webContents } from 'electron';
import { installPreviewProtocol, isAllowedPreviewFrameUrl, registerPreviewScheme, sanitizePreviewUrl } from './preview/PreviewProtocol';
import { copyFileSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { cpus, homedir, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { logDataDirResolution, processPendingOldDataDir, resolveUserDataDir } from './config/dataDir';
import { invalidateEngineConfigVersionCache, kimiHomeDir } from './config/engineConfigs';
import { migrateDataDirSchemas, VERSIONED_FILES } from './config/schemaVersion';

import { SettingsStore } from './config/settings';
import { clampChatContentWidth } from '@shared/chatWidth';
import { engineDefaultEfforts } from '@shared/engineModelCatalog';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import { L, setMainLang } from './i18n';
import { SessionManager } from './engine/SessionManager';
import { markInterruptedOnQuit } from './engine/sessionInterruptedOnQuit';
import { compatAudit } from './engine/compatAudit';
import { enableObservability } from './engine/shadowGitObserver';
import { CronService, sanitizeCronAgentPreset } from './cron/CronService';
import { normalizeCronHandover } from './cron/cronHandover';
import { actCronRail, attachCronRail } from './cron/rail';
import { trustService } from './trust/trustService';
import { worktreeService } from './worktree/WorktreeService';
import { RaceManager } from './race/RaceManager';
import { RaceStagedContextStore } from './race/RaceStagedContextStore';
import { SpecDistillService } from './race/SpecDistillService';
import { RaceViewPushCoalescer } from './race/raceViewModel';
import { readClaudeAliasModelMap } from './engine/claude/resolveClaude';
import { OpencodeServerHost } from './engine/opencode/OpencodeServerHost';
import { OpencodeEventHub } from './engine/opencode/OpencodeEventHub';
import { OpencodeCatalogWatcher, pickRecentProjectDirectory } from './engine/opencode/OpencodeCatalogWatcher';
import { invalidateAntigravityCatalogProbe, invalidateEngineSettingsCatalog, invalidateKimiCatalogCaches, peekCachedModelDisplayLabel } from './engine/engineCatalogFacade';
import { KapServerHost } from './engine/kimi/KapServerHost';
import { DshServerHost } from './engine/dsh/DshServerHost';
import { DshHostRegistry } from './engine/dsh/dshHostRegistry';
import { DshCatalogService } from './engine/dsh/DshCatalog';
import { dshResolveInput, isDshLaunchAvailable } from './engine/dsh/resolveDsh';
import { TerminalService } from './terminal/TerminalService';
import { getDesktopAppVersion } from './appVersion';
import { colorSchemeFromMode } from '@shared/terminalTheme';
import { TerminalReadService } from './terminal/TerminalReadService';
import { TerminalMcpProvider } from './terminal/TerminalMcpProvider';
import { attachTerminalSessionLifecycle } from './terminal/terminalSessionLifecycle';
import { BrowserService } from './browser/BrowserService';
import { ComputerService } from './computer/ComputerService';
import { getSharedSkillService } from './extension/skillService';
import { invalidateSlashScanCache } from './slash/slashService';
import { defaultAntigravityStandbyPool } from './engine/antigravity/antigravityAcpStandbyPool';
import { refreshModelPricing, setHolidayCalendar } from './usage/pricing';
import { holidayCalendar, loadHolidayCalendar, refreshHolidayCalendar } from './usage/holidayCalendar';
import { DirectUsageRecorder } from './usage/directUsage';
import { ensureToastShortcut } from './notify/ToastRegistrar';
import { initNotificationCenter, notificationCenter, syncNotificationPopupTheme } from './notify/NotificationCenter';
import { ensureContextMenuRegistration } from './platform/contextMenu';
import {
  beginDarwinRegistryWatchdogShutdown,
  flushManagedChildRegistry,
  getKnownManagedChildPids,
  getKnownManagedChildren,
  initManagedChildrenRegistry,
  stopDarwinRegistryWatchdog,
  stopDarwinRegistryWatchdogAsync,
} from './platform/processOwnership';
import { setPersistErrorNotifier } from './util/atomicFile';
import { clearVertexTokenCache } from './stt/vertex/VertexAuth';
import { attachRemoteProjectionSubscriber, initRemoteSafely, registerRemoteIpc, seedRemoteInitialQueues } from './remote';
import { createApplicationServices } from './composition/application';
import { bridgeSessionDomainPort, createDomainEventBus } from './app/domainEventBus';
import { cleanupStaleSidechats } from './app/sessionLifecycle';
import { attachDesktopShellSubscriber } from './app/DesktopShellSubscriber';
import { isOpenInteraction, type OpenInteraction } from '@shared/interactionPolicy';
import { diffAntigravityPoolRemoteInvalidations, warmAntigravityAccountCatalog } from './remote/antigravityAccounts';
import type { RemoteService } from './remote';
import { PetWindow } from './pet/PetWindow';
import { WebBrowserService } from './webbrowser/WebBrowserService';
import { setExternalCaptureSecretRegistry } from './webbrowser/externalCapture';
import { handleSelectClientCertificate } from './webbrowser/webSecretTaintGuard';
import { SecretContextRegistry } from './infra/secretContextRegistry';
import { loadOutbox } from './outbox';
import {
  QuitConfirmation,
  countQueuedMessages,
  inspectQuitWork,
  prepareQuitDialogParent,
} from './quitGuard';
import {
  QuitFlow,
  installPosixTerminationSignals,
  mainWindowCloseAction,
  type PosixTerminationSignalsHandle,
} from './quitFlow';
import { engineCliUpdateQueued, engineCliUpdateRunning } from './engine/engineCliUpdate';
import {
  antigravityAccountPoolSupported,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
} from '@shared/antigravity';
import { antigravityPoolCatalogSignature } from '@shared/antigravityPoolCache';
import { defaultAntigravityWarmupSettings } from '@shared/antigravityWarmup';
import { isBackgroundRunning } from '@shared/boardSessions';
import { antigravityAccountPool } from './providers/antigravity/accountPool';
import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from './providers/antigravity/antigravityQuota';
import {
  onAntigravityCatalogChanged,
  onAntigravityCatalogForgotten,
} from './engine/antigravity/antigravityCatalog';
import { disposeAntigravityWarmupService, initAntigravityWarmupService } from './engine/antigravity/antigravityWarmup';

import { getDeviceMonitor } from './system/deviceMonitor';
import { createDiagnosisTrigger } from './system/diagnostics';
import { createMemoryPressureRelief } from './system/memoryPressureRelief';
import { collectMainPerfSample, MainPerfMonitor } from './system/perfMonitor';
import { disposeManagedRuntime } from './system/managedRuntime';
import { deviceMonitorConfigFromUser } from '@shared/deviceMetrics';
import { redactErrorLine } from '@shared/errorDetail';
import { perfLoggingEnabled } from '@shared/perfBudgets';
import { handleIpc } from './util/ipcHandle';
import { sendToRenderer } from './util/ipcSend';
import { customAcpProfileStore } from './config/customAcpProfileStore';
import { invalidateEngineConfigsSnapshot, registerIpc } from './ipc';
import { emitMetadataInvalidated, registerMetadataInvalidator } from './engine/metadataInvalidation';
import { initBootstrapDisplayStore } from './engine/bootstrapDisplayStore';
import { resetClaudeProbeCache } from './engine/claude/resolveClaude';
import { createMetadataProbeScheduler } from './infra/metadataProbeScheduler';
import { XAgentTaskStore } from './xagent/XAgentTaskStore';
import { XAgentService } from './xagent/XAgentService';
import { AgentsMcpProvider } from './xagent/agentsMcpProvider';
import { createXAgentCatalogPort, createXAgentSessionPort, createXAgentSettingsPort } from './xagent/sessionPortImpl';
import { SessionLinkStore } from './sessionLink/SessionLinkStore';
import { SessionLinkService } from './sessionLink/SessionLinkService';
import { PromptStore } from './prompts/promptStore';
import { SessionsMcpProvider } from './sessionLink/sessionsMcpProvider';
import { BuiltinMcpHttpGateway } from './infra/builtinMcpHttpGateway';
import { SessionMcpRouter, type SharedMcpEngineId } from './engine/mcp/SessionMcpRouter';
import { renderMcpServerInstructions, type McpHintNamingStyle } from './engine/mcpToolHints';
import {
  buildOpencodeMcpOverlay,
  OpencodeMcpHostSyncState,
  opencodeMcpStructuralKey,
} from './engine/opencode/opencodeMcpConfig';
import {
  createSessionLinkSessionPort,
  createSessionLinkSettingsPort,
} from './sessionLink/sessionPortImpl';
import { engineTurnSettleQuietMs } from '@shared/engineCapabilities';
import { flushLogsAsync, flushLogsSync, initLogger, log, logDir, logMainWithCounts, setLogRetentionDays, sweepOldShards } from './log/logger';
import { sweepOrphanEngines } from './orphanSweep';
import {
  decideLockFailureAction,
  EXTERNAL_FOLDER_FALLBACK_WINDOW_MS,
  externalFolderLockPayload,
  isSweptArgv,
  readExternalFolderSource,
  readExternalFolderTarget,
  type ExternalFolderSource,
} from './externalFolderGate';
import { ExternalFolderDeliveryQueue, ExternalFolderWindowDelivery } from './externalFolderDelivery';
import { executableDir, pickExternalFolder, resolveSecondInstanceFolder } from './externalFolderTarget';
import {
  TITLEBAR_HEIGHT,
  WCO_OVERLAY_COLOR,
  appIconPath,
  applyWindowTheme,
  attachWindowChromeState,
  chromeFor,
  resolveMode,
  syncNativeThemeSource,
  usesWcoOverlay,
  watchSystemTheme,
} from './windowTheme';
import { installAppMenu, routeSelectAll } from './appMenu';
import { clearSystemNodeCache } from './engine/systemNode';
import { invalidateAllCliVersionProbes, setCliVersionProbeScheduler } from './engine/cliVersionProbe';
import { invalidateOmpCatalogFailureCache } from './engine/ompShared/resolveOmp';
import { invalidateAntigravityCliPresence } from './engine/antigravity/resolveAntigravity';
import { applyDarwinStaticPathFallback, hydrateDarwinLoginShellEnv, setDarwinLoginShellEnvReady } from './platform/loginShellPath';
import {
  applyZoom,
  attachWindowBoundsPersistence,
  attachZoomShortcuts,
  boundsForBrowserWindow,
  clampZoom,
  resolveInitialWindowBounds,
  setZoomAppliedHook,
} from './windowState';
import { healAutostart } from './platform/autostart';
import { ensureLinuxSystemdOomPolicy } from './platform/linuxSystemdOomPolicy';
import { runStartupHostOrphanSweep } from './platform/hostOrphanSweep';
import { type AppSettings, type EngineEventEnvelope, type EngineId, type PermissionMode, type WindowAppearance } from '@shared/types';
import { formatXAgentHostLabel } from '@shared/xagent';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { isRaceActive } from '@shared/race';
import { IPC } from '@shared/ipc';
import {
  configureHarnessIsolation,
  configureHarnessSafeStorage,
  createScriptedHarnessAdapter,
  harnessEnabled,
  harnessOffline,
  harnessProfileDirOf,
  harnessSandboxDirOf,
  harnessWithRemoteFlag,
  startDevHarnessServer,
  validateHarnessRuntimeLayout,
  type DevHarnessServer,
} from './devHarness';

const isDev = !!process.env.ELECTRON_RENDERER_URL;
const isHarness = harnessEnabled();
const appWithPathOverride = app as typeof app & { setAppPath?: (path: string) => void };
if (!app.isPackaged && process.env.CS_DEV_APP_ROOT) appWithPathOverride.setAppPath?.(process.env.CS_DEV_APP_ROOT);
const PROCESS_STARTED_AT = Date.now();

// dev 热重启时新旧实例短暂共用同一 userData，会争抢 GPUCache/Cache 目录
// 导致“拒绝访问 0x5”刷屏（非致命，Chromium 退回内存缓存）。dev 不需
// 磁盘缓存，直接关掉消除噪音；必须在 app ready 前设置。
if (isDev) {
  app.commandLine.appendSwitch('disable-gpu-disk-cache');
  app.commandLine.appendSwitch('disable-http-cache');
}
if (isHarness) {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  configureHarnessSafeStorage(app, safeStorage);
}

// HTML 预览自定义协议必须在 app ready 前注册 scheme 权限（Electron 硬约束：
// ready 后再调 registerSchemesAsPrivileged 无效）。协议本体在 ready 后安装。
registerPreviewScheme();
// macOS GUI 冷启动 PATH 极简（/usr/bin:/bin:...）：先同步补齐静态工具链目录，再在 ready 后用交互登录 shell 完整水合。
applyDarwinStaticPathFallback();
// 数据目录解析（自定义指针 → 默认）：dev 与打包版统一默认 %APPDATA%\CyberSlots。
// 目标目录不存在会自动创建。必须在 app ready 之前设置（否则 userData
// 已被锁定到默认 userData）。
let resolvedUserDataDir: string;
try {
  resolvedUserDataDir = resolveUserDataDir();
} catch (error) {
  process.stderr.write(`[app.startup] strict data directory isolation failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
if (isHarness) {
  configureHarnessIsolation({
    bootId: 'startup',
    profileDir: harnessProfileDirOf(),
    sandboxDir: harnessSandboxDirOf(),
  });
  validateHarnessRuntimeLayout();
}
initManagedChildrenRegistry(resolvedUserDataDir);
// 持久化版本迁移：必须**先于**任何存储读取 —— 否则存储读到的是未迁移的旧结构，
// 正是「旧数据被按新语义静默解读」这类无异常错误的成因（见 config/schemaVersion.ts）。
// 失败不阻断启动：单文件坏了记日志跳过，交各存储既有的「留证 + 回退默认」流程。
try {
  const dir = app.getPath('userData');
  const report = migrateDataDirSchemas(dir, {
    read: (f) => readFileSync(f, 'utf8'),
    write: (f, data) => writeFileSync(f, data, 'utf8'),
    copy: (from, to) => copyFileSync(from, to),
    exists: (f) => existsSync(f),
    join: (d, name) => join(d, name),
  });
  if (report.migrated.length) {
    log.info('app.startup', 'persisted schemas migrated', {
      files: report.migrated.map((m) => `${m.file} v${m.from}→v${m.to}`),
      backups: report.migrated.map((m) => m.backup).filter(Boolean),
    });
  }
  for (const f of report.failed) {
    // 迁移失败不是致命错误：文件原样保留，由该存储自己的损坏流程处置。
    log.warn('app.startup', 'persisted schema migration skipped', { file: f.file, reason: f.reason });
  }
} catch (err) {
  log.warn('app.startup', 'persisted schema migration failed', { files: VERSIONED_FILES.join(', ') }, err);
}

// 内置浏览器 NTLM/Kerberos 静默 SSO 白名单（方案 §6.5）：Chromium 命令行
// 开关，必须在 app ready 前追加；改动后需重启生效（设置页已注明）。
try {
  const ntlmWl = new SettingsStore().get().browser.ntlmWhitelist.trim();
  if (ntlmWl) {
    app.commandLine.appendSwitch('auth-server-whitelist', ntlmWl);
    app.commandLine.appendSwitch('auth-negotiate-delegate-whitelist', ntlmWl);
  }
} catch { /* 设置不可读时跳过（首启等场景） */ }

let mainWindow: BrowserWindow | undefined;
let sessions: SessionManager | undefined;
let cron: CronService | undefined;
let opencodeHost: OpencodeServerHost | undefined;
let opencodeWatcher: OpencodeCatalogWatcher | undefined;
let sharedMcpRouter: SessionMcpRouter | undefined;
let builtinMcpGateway: BuiltinMcpHttpGateway | undefined;
let kapHost: KapServerHost | undefined;
let dshHost: DshServerHost | undefined;
let terminal: TerminalService | undefined;
let terminalRead: TerminalReadService | undefined;
let terminalProvider: TerminalMcpProvider | undefined;
let race: RaceManager | undefined;
let specDistill: SpecDistillService | undefined;
let remoteRacePushCoalescer: RaceViewPushCoalescer | undefined;
let browser: BrowserService | undefined;
let webBrowser: WebBrowserService | undefined;
let computer: ComputerService | undefined;
let xagent: XAgentService | undefined;
let agentsProvider: AgentsMcpProvider | undefined;
let sessionLink: SessionLinkService | undefined;
let sessionsProvider: SessionsMcpProvider | undefined;
let pet: PetWindow | undefined;
let tray: Tray | undefined;
let settingsStore: SettingsStore | undefined;
let remote: RemoteService | undefined;
let unsubAgyPool: (() => void) | undefined;
let pushAgyPoolGlobalInvalidation: (() => void) | undefined;
let unsubNativeTheme: (() => void) | undefined;
/** 真实退出路径标记：用户确认退出或系统关机后置位，窗口 close 不再走「缩到托盘」拦截。 */
let quitting = false;
/** 系统关机/重启路径：不再阻塞操作系统，也不弹任务确认。 */
let osSessionEnding = false;
let quitConfirmation: QuitConfirmation | undefined;
let quitFlow: QuitFlow | undefined;
let mainPerfMonitor: MainPerfMonitor | undefined;
let devHarness: DevHarnessServer | undefined;
let disposeMetadataInvalidators: Array<() => void> = [];
let quitFlushers: Array<() => Promise<void>> = [];
let posixSignals: PosixTerminationSignalsHandle | undefined;
let quitCopy: ReturnType<typeof buildQuitDialogCopy> | undefined;

function buildQuitDialogCopy() {
  return {
    title: 'CyberSlots',
    message: L('退出 CyberSlots？', 'Quit CyberSlots?'),
    active: L(
      '有任务尚未结束（当前回合、子代理、后台任务、赛马、引擎升级或排队消息）。退出会中断正在执行的工作。',
      'Work is still in progress (a running turn, subagent, background task, race, engine update, or queued message). Quitting will interrupt it.',
    ),
    scheduled: L(
      '应用关闭期间，已启用的定时任务不会运行。',
      'Enabled scheduled tasks will not run while the application is closed.',
    ),
    both: L(
      '有任务尚未结束；应用关闭期间，已启用的定时任务也不会运行。退出会中断正在执行的工作。',
      'Work is still in progress, and enabled scheduled tasks will not run while the application is closed. Quitting will interrupt the running work.',
    ),
    quit: L('退出', 'Quit'),
    cancel: L('取消', 'Cancel'),
  };
}

function relaunchApp(): void {
  app.relaunch();
  if (quitFlow) quitFlow.restart();
  else app.quit();
}

function syncMainZoomCss(win: BrowserWindow | undefined, store: SettingsStore | undefined): void {
  if (!win || win.isDestroyed() || !store) return;
  const z = clampZoom(store.get().zoomFactor);
  const w = clampChatContentWidth(store.get().chatContentWidth);
  const wideAttr = w > 768 ? `el.dataset.chatWide = '1';` : `delete el.dataset.chatWide;`;
  void win.webContents
    .executeJavaScript(
      `(() => { const el = document.documentElement; el.style.setProperty('--cs-zoom', '${z}'); el.style.setProperty('--chat-col-max-w', '${w}px'); ${wideAttr} })()`,
    )
    .catch(() => undefined);
}

function createWindow(appSettings: AppSettings): void {
  const appearance: WindowAppearance = { mode: resolveMode(appSettings.themeMode) };
  const chrome = chromeFor(appearance);
  const iconPath = appIconPath();
  const savedBounds = resolveInitialWindowBounds(appSettings.windowBounds);
  mainWindow = new BrowserWindow({
    ...boundsForBrowserWindow(savedBounds),
    minWidth: 960,
    minHeight: 600,
    title: 'CyberSlots',
    icon: iconPath,
    backgroundColor: chrome.bg,
    show: false,
    autoHideMenuBar: true,
    // Frameless-with-overlay: the renderer owns the header strip so the
    // window chrome follows the active theme (主题切换时顶部融为一体).
    // 三键区背景透明（WCO_OVERLAY_COLOR）后右上一小块同样归渲染层：控制光晕
    // 才能从三键背后透出，不被系统不透明底色截断成方角。
    // Linux 不用 WCO（Electron 三键为固定单色形态，无法呈现主题红绿灯）——
    // 关掉叠加层，改由渲染层自绘 macOS 风三键（契约 144）。
    titleBarStyle: 'hidden',
    ...(usesWcoOverlay()
      ? { titleBarOverlay: { color: WCO_OVERLAY_COLOR, symbolColor: chrome.symbol, height: TITLEBAR_HEIGHT } }
      : {}),
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 14, y: 12 } } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      // 首帧主题与缩放：把建窗时已解析的明暗与 zoom 传下去，preload 在页面脚本执行前
      // 同步挂 <html data-mode>、`--cs-zoom` 与 `--chat-col-max-w`，避免首帧浅色闪烁、红绿灯安全区与正文列宽跳变。
      zoomFactor: clampZoom(appSettings.zoomFactor),
      additionalArguments: [
        `--cs-theme=${appearance.mode}`,
        `--cs-zoom=${clampZoom(appSettings.zoomFactor)}`,
        `--cs-chat-width=${clampChatContentWidth(appSettings.chatContentWidth)}`,
      ],
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  applyWindowTheme(mainWindow, appearance);
  attachWindowChromeState(mainWindow);
  pet?.watch(mainWindow);

  // 主窗首次显示：优先等首帧 ready-to-show 避免白闪；但 Windows 打包版在
  // 部分环境下 ready-to-show 可能不触发（did-finish-load 已发生，窗口仍
  // 保持隐藏，表现就是只出现托盘图标）。这里加 did-finish-load 兜底：
  // 若渲染完成后 500ms 仍未显示，则强制 show + focus 唤到前台。
  let initialRevealDone = false;
  const revealMainWindow = (reason: string): void => {
    if (initialRevealDone || !mainWindow || mainWindow.isDestroyed()) return;
    initialRevealDone = true;
    showMainWindow();
    log.info('app.window', 'main window revealed', { reason });
  };
  mainWindow.once('ready-to-show', () => revealMainWindow('ready-to-show'));
  mainWindow.webContents.once('did-finish-load', () => {
    devHarness?.markStartup('didFinishLoadAt');
    setTimeout(() => revealMainWindow('did-finish-load-fallback'), 500);
  });

  externalFolderWindow.attachWindow(mainWindow);

  if (settingsStore && mainWindow) {
    const win = mainWindow;
    const store = settingsStore;
    applyZoom(win, store);
    win.webContents.on('did-finish-load', () => {
      applyZoom(win, store);
      syncMainZoomCss(win, store);
      // 冷启/崩溃重载/手动刷新后把主进程权威主题同步到窗口与渲染层（避免 launch-time --cs-theme 或陈旧 matchMedia 滞留）。
      const currentThemeMode = store.get().themeMode;
      const resolved = resolveMode(currentThemeMode);
      applyWindowTheme(win, { mode: resolved });
      if (currentThemeMode === 'system') {
        win.webContents.send(IPC.systemThemeChanged, resolved === 'dark');
      }
    });
    // 窗口重开/重载后回放子代理配置的待生效状态：主进程内存态不主动推，
    // 设置页的状态行会凭空消失，落地时的「已生效」反馈也会丢。
    win.webContents.on('did-finish-load', () => sessions?.pushSubagentApplyStatus());
    attachWindowBoundsPersistence(win, store);
    attachZoomShortcuts(win, store);
  }
  log.info('app.window', 'main window created', { mode: appearance.mode, isDev, savedBounds });
  devHarness?.markStartup('mainWindowCreatedAt');

  // 渲染进程崩溃/OOM 观测与有界自愈：防止窗口永久停在深色背景黑屏空壳且无任何日志。
  const winForHealth = mainWindow;
  let rendererRecoveryAttempts = 0;
  let lastRendererRecoveryAt = 0;
  winForHealth.webContents.on('render-process-gone', (_event, details) => {
    devHarness?.record('renderer.gone', { reason: details.reason, exitCode: details.exitCode });
    log.error('app.window', 'main renderer process gone', {
      reason: details.reason,
      exitCode: details.exitCode,
      quitting,
      osSessionEnding,
    });
    if (quitting || osSessionEnding || winForHealth.isDestroyed() || details.reason === 'clean-exit') return;
    const now = Date.now();
    if (now - lastRendererRecoveryAt > 60_000) rendererRecoveryAttempts = 0;
    if (rendererRecoveryAttempts >= 3) {
      log.error('app.window', 'main renderer recovery limit reached; skipping auto-reload', {
        reason: details.reason,
        exitCode: details.exitCode,
      });
      return;
    }
    rendererRecoveryAttempts += 1;
    lastRendererRecoveryAt = now;
    log.warn('app.window', 'reloading main window after renderer crash', {
      attempt: rendererRecoveryAttempts,
      reason: details.reason,
    });
    setTimeout(() => {
      if (quitting || osSessionEnding || winForHealth.isDestroyed()) return;
      winForHealth.reload();
    }, 500).unref();
  });
  winForHealth.on('unresponsive', () => {
    log.warn('app.window', 'main window became unresponsive', {});
  });
  winForHealth.on('responsive', () => {
    log.info('app.window', 'main window became responsive again', {});
  });

  // 托盘模式只隐藏；直接退出先拦下 close 进入确认，取消时原文档与滚动/草稿现场仍在。
  mainWindow.on('close', (event) => {
    const action = mainWindowCloseAction({
      quitting,
      osSessionEnding,
      platform: process.platform,
      closeBehavior: settingsStore?.get().closeBehavior ?? 'tray',
    });
    if (action === 'hide-to-tray' || action === 'hide-window') {
      event.preventDefault();
      mainWindow?.hide();
      log.info('app.window', 'window close intercepted, hidden', { action });
    } else if (action === 'request-quit') {
      event.preventDefault();
      app.quit();
    }
  });
  if (process.platform === 'darwin') {
    const syncFullscreen = (fullscreen: boolean): void => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      void mainWindow.webContents
        .executeJavaScript(`document.documentElement.classList.toggle('is-fullscreen', ${fullscreen ? 'true' : 'false'})`)
        .catch(() => undefined);
    };
    mainWindow.on('enter-full-screen', () => syncFullscreen(true));
    mainWindow.on('leave-full-screen', () => syncFullscreen(false));
    mainWindow.webContents.on('did-finish-load', () => syncFullscreen(Boolean(mainWindow?.isFullScreen())));
  }
  if (process.platform === 'win32') {
    // Windows 的 session-end 是确定的注销/关机信号；query-session-end 可被其他程序撤销，不能据此跳过确认。
    mainWindow.on('session-end', () => {
      osSessionEnding = true;
    });
  } else {
    // macOS/Linux 的 shutdown 可能被其他程序取消；窗口重新可见说明会话继续。
    const resumeSession = (): void => {
      osSessionEnding = false;
    };
    mainWindow.on('focus', resumeSession);
    mainWindow.on('show', resumeSession);
  }

  // 子帧导航闸（HTML 预览安全边界）：预览 iframe 只允许留在 cs-preview:// 与
  // about:blank；模型产出的任何跳转（含 https 外链、file:、自定义 scheme）一律
  // 拦下，避免预览帧被当作导航入口。主帧不干预（沿用既有行为）。
  mainWindow.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return;
    if (isAllowedPreviewFrameUrl(details.url)) return;
    details.preventDefault();
    log.warn('preview.navigate-blocked', 'subframe navigation blocked', { url: sanitizePreviewUrl(details.url) });
  });

  // 主帧导航兜底守卫：渲染层任何未绑定 custom link handler 的 <a> 外链均禁止劫持主窗。
  mainWindow.webContents.on('will-navigate', (details) => {
    let isAllowed = false;
    try {
      const targetUrl = new URL(details.url);
      if (isDev) {
        isAllowed = targetUrl.origin === new URL(process.env.ELECTRON_RENDERER_URL!).origin;
      } else {
        const expectedFileUrl = pathToFileURL(join(import.meta.dirname, '../renderer/index.html'));
        isAllowed = targetUrl.protocol === 'file:' && targetUrl.pathname === expectedFileUrl.pathname;
      }
    } catch {
      isAllowed = false;
    }
    if (isAllowed) return;
    details.preventDefault();
    if (/^https?:\/\//i.test(details.url)) void shell.openExternal(details.url);
    log.warn('preview.navigate-blocked', 'mainframe navigation blocked', { url: sanitizePreviewUrl(details.url) });
  });

  // External links open in the default browser, never in-app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('focus', () => {
    void opencodeWatcher?.checkExternalCredentialDrift().catch(() => undefined);
  });

  sessions?.attach(mainWindow.webContents);
  terminal?.attach(mainWindow.webContents);
  race?.attach(mainWindow.webContents);
  browser?.attach(mainWindow.webContents);
  computer?.attach(mainWindow.webContents);
  compatAudit.attach(mainWindow.webContents);
  webBrowser?.attach(mainWindow);

  if (isDev) {
    const rendererUrl = new URL(process.env.ELECTRON_RENDERER_URL!);
    if (isHarness) {
      rendererUrl.searchParams.set('csHarness', '1');
      rendererUrl.searchParams.set('csPerfLog', '1');
    }
    if (!perfLoggingEnabled()) rendererUrl.searchParams.set('csPerfLog', 'off');
    void mainWindow.loadURL(rendererUrl.toString());
  } else {
    void mainWindow.loadFile(join(import.meta.dirname, '../renderer/index.html'), perfLoggingEnabled() ? {} : { search: 'csPerfLog=off' });
  }
}

/** 系统托盘 / Dock 恢复主窗：若窗或应用处于隐藏态，一并拉回并聚焦。 */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isHarness) {
    mainWindow.showInactive();
    return;
  }
  if (process.platform === 'darwin') app.show();
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  // Windows 前台锁：进程在托盘/开机自启/二次启动等后台场景下，单纯
  // BrowserWindow.focus() 可能只闪任务栏而不真正抢到前台。补 app.focus()
  // 让 Electron 聚焦应用首个窗口，提升唤回成功率。
  if (process.platform === 'win32') app.focus();
}
/** 从命令行参数中解析出目标工作区文件夹路径（忽略 flags 与非目录）。
 *
 * 判据本体在 `externalFolderTarget`（纯函数、可单测）。这里只注入「本应用自身的路径」：
 * 开发态启动命令形如 `electron.exe "<appPath>" "%1"`，appPath 会**出现在 argv 里**，
 * 必须排除，否则会被当成用户右键的目录（2026-10-14 Windows 实测故障）。
 */
function extractFolderFromArgv(argv: string[]): string | null {
  return pickExternalFolder(argv, SELF_APP_PATHS);
}

/** `app.getAppPath()` 的容错取值（拿单实例锁之前就要用，缺方法/抛错时退回 cwd）。 */
function safeAppPath(): string {
  try {
    return app.getAppPath();
  } catch {
    return process.cwd();
  }
}

/**
 * 本应用自身的路径（argv 里出现即不是用户目标）：
 *  - `app.getAppPath()`：开发态命令行 `electron.exe "<appPath>" "%1"` 的第一个位置参数；
 *  - exe 所在目录：安装目录被当成参数传进来时同样不是「用户想打开的工程」。
 */
const SELF_APP_PATHS: readonly string[] = [safeAppPath(), executableDir(process.execPath)];

/**
 * 本进程 argv 解析出的目标目录（拿锁**之前**算好，随 `requestSingleInstanceLock` 载荷
 * 广播出去）。
 *
 * 为什么必须在拿锁前解析：见 `externalFolderTarget.ts` 头部 —— 广播方与首实例未必是
 * 同一份程序（2026-10-14 实测：开发态 Electron 命令行广播给打包版首实例），首实例
 * 自行解析 argv 会选中 appPath。判据放在产生 argv 的进程里，首实例只认结果。
 */
const SELF_LAUNCH_FOLDER: string | null = extractFolderFromArgv(process.argv);

const externalFolderDelivery = new ExternalFolderDeliveryQueue((folder, reason, elapsedMs) => {
  log.info('app.startup', 'duplicate external folder event suppressed', {
    folder,
    reason,
    elapsedMs,
    fallbackWindowMs: EXTERNAL_FOLDER_FALLBACK_WINDOW_MS,
  });
});
const externalFolderWindow = new ExternalFolderWindowDelivery(externalFolderDelivery, {
  getWindow: () => mainWindow,
  showWindow: showMainWindow,
  sendDelivery: (win, delivery) => {
    if (win !== mainWindow || !mainWindow) throw new Error('main window unavailable');
    if (!sendToRenderer(mainWindow, IPC.appOpenExternalFolder, delivery, { mode: 'ordered-stream' })) {
      throw new Error('main window webContents unavailable');
    }
  },
});

function enqueueExternalFolder(folder: string, source: ExternalFolderSource | null): void {
  externalFolderWindow.enqueue(folder, source);
}

/**
 * 本进程的身份标记。`bootId` 每次进程启动唯一：同一次启动内 requestSingleInstanceLock
 * 被调用多次（拿锁失败后的重试）时它不变，据此把「同一次启动的锁重试广播」与
 * 「用户又右键了一次」区分开 —— 后者必然来自另一个 bootId。
 * 掺入随机数：pid 会被系统复用，若两代进程恰好同 pid 且同毫秒启动，纯 pid+时间
 * 会碰撞，导致新的真实意图被误判成上一代进程的回声（静默吞掉用户的打开动作）。
 */
const BOOT_ID = `${process.pid}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
/** 本进程是否为单实例自愈链 relaunch 的产物（argv 带 --cs-swept）。 */
const IS_SWEPT_DESCENDANT = isSweptArgv(process.argv);
const SELF_SOURCE: ExternalFolderSource = { bootId: BOOT_ID, sweptDescendant: IS_SWEPT_DESCENDANT };
/**
 * 冷启动**自身** argv 携带的外部文件夹来源。刻意不带 swept 标记：能走到
 * 冷启动投递说明本进程已经拿到锁（即自愈链的胜者），它 argv 里的目录就是用户
 * 当初右键的那个 —— 是真实意图，必须投递，不能按「自愈链回声」抑制。
 */
const SELF_COLD_LAUNCH_SOURCE: ExternalFolderSource = { bootId: BOOT_ID, sweptDescendant: false };

/**
 * 外部文件夹事件去重投递。判据本体在 externalFolderGate（纯函数、可单测）：
 * swept 后代与同 bootId 的锁重试**与时间无关地**抑制（自愈链再长也不击穿）；
 * 其余情况（另一进程 / 来源不可识别）走时间窗。这里只负责取时钟、记日志、投 IPC。
 *
 * 为什么不能只靠固定时间窗：自愈链跨度可达 ~16s（2026-09-28 实测），窗口一旦被
 * 击穿，重复投递 openExternalFolder 会把用户已创建并进入的新会话硬拉回新建会话页
 * （activeSessionId 被重置为 null）。窗口聚焦（showMainWindow）不去重。
 */
function queueOrSendExternalFolder(folder: string, source: ExternalFolderSource | null = null): void {
  externalFolderWindow.queueOrSend(folder, source);
}

ipcMain.on(IPC.appOpenExternalFolderAck, (event, id: unknown) => {
  externalFolderWindow.ack(event.sender, id);
});
ipcMain.on(IPC.appSelectAllFallback, (event) => {
  if (!event.sender.isDestroyed()) event.sender.selectAll();
});


function focusSession(sessionId: string): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC.sessionActivate, sessionId);
  }
}

function applyAppMenu(lang: string): void {
  const withMainWindow = (fn: (win: BrowserWindow) => void): void => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (settingsStore) createWindow(settingsStore.get());
      else return;
    }
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    showMainWindow();
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        if (!win.isDestroyed()) fn(win);
      });
    } else {
      fn(win);
    }
  };
  try {
    installAppMenu({
      isDev,
      lang,
      onOpenSettings: () =>
        withMainWindow((win) => {
          void win.webContents
            .executeJavaScript("window.dispatchEvent(new CustomEvent('cyberslots:open-settings'))")
            .catch(() => undefined);
        }),
      onNewChat: () => withMainWindow((win) => win.webContents.send(IPC.appNewChat)),
      onRestart: relaunchApp,
      onSelectAll: () => {
        routeSelectAll(webContents.getFocusedWebContents(), mainWindow?.webContents);
      },
      onOpenLogs: () => {
        void shell.openPath(logDir()).then(
          (err) => {
            if (err) log.warn('app.menu', 'open log dir failed', { err });
          },
          (err) => log.warn('app.menu', 'open log dir failed', undefined, err),
        );
      },
      onOpenRepo: () => {
        void shell.openExternal('https://github.com/seeyaSisyphus/cyberslots').catch((err) => {
          log.warn('app.menu', 'open repo url failed', undefined, err);
        });
      },
    });
  } catch (err) {
    log.error('app.menu', 'install app menu failed', undefined, err);
  }
}

function trayNewChat(): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC.appNewChat);
  }
}

function listTrayRunningSessions(): ReturnType<SessionManager['list']> {
  const all = sessions?.list() ?? [];
  return all.filter(
    (m) =>
      !isHiddenDerivedSession(m) &&
      (m.status === 'running' ||
        m.status === 'starting' ||
        m.status === 'awaiting' ||
        isBackgroundRunning(m.status, sessions?.backgroundCountsFor(m.id), false, sessions?.backgroundTasksSnapshot(m.id)?.tasks)),
  );
}

function stopRunningSessions(): void {
  const running = listTrayRunningSessions();
  const ops: Array<Promise<unknown>> = [];
  for (const meta of running) {
    const turnActive = meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting';
    if (turnActive && sessions) {
      ops.push(sessions.cancel(meta.id).catch((err) => log.warn('app.tray', 'session cancel failed', { sessionId: meta.id }, err)));
    }
    const bgTaskIds = (sessions?.backgroundTasksSnapshot(meta.id)?.tasks ?? [])
      .filter((t) => t.status === 'pending' || t.status === 'running' || t.status === 'waiting')
      .map((t) => t.id);
    if (bgTaskIds.length > 0 && sessions) {
      ops.push(
        sessions.cancelSubagents(meta.id, bgTaskIds).then(
          async (res) => {
            if (res.failed > 0) {
              log.warn('app.tray', 'background subagent cancel reported failures', { sessionId: meta.id, failed: res.failed });
              if (!turnActive) await sessions?.cancel(meta.id);
            }
          },
          async (err) => {
            log.warn('app.tray', 'background subagent cancel rejected, falling back to session cancel', { sessionId: meta.id }, err);
            if (!turnActive) await sessions?.cancel(meta.id);
          },
        ),
      );
    } else if (!turnActive && sessions) {
      ops.push(sessions.cancel(meta.id).catch((err) => log.warn('app.tray', 'session cancel failed', { sessionId: meta.id }, err)));
    }
  }
  refreshTrayMenu();
  if (ops.length > 0) {
    void Promise.allSettled(ops).finally(() => refreshTrayMenu());
  }
}

/** 托盘菜单 = 显示窗口 / 新建会话 / 最近会话 / 运行中任务 / 重启 / 退出。 */
function refreshTrayMenu(): void {
  if (!tray) return;
  const all = sessions?.list() ?? [];
  const familyTimes = sessions?.derivedFamilyTimestamps(all) ?? computeFamilyTimestamps(all);
  const t = (m: (typeof all)[number]): number => familyTimes.get(m.id) ?? m.updatedAt;
  const recent = all
    .filter((m) => !m.archived && !m.sidechat && !isHiddenDerivedSession(m))
    .sort((a, b) => t(b) - t(a))
    .slice(0, 5);
  const running = listTrayRunningSessions();
  const recentItems: Electron.MenuItemConstructorOptions[] = recent.length
    ? [
        { type: 'separator' },
        { label: L('最近会话', 'Recent chats'), enabled: false },
        ...recent.map((m) => ({
          label: m.title.length > 24 ? m.title.slice(0, 24) + '…' : m.title,
          click: () => focusSession(m.id),
        })),
      ]
    : [];
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: L('显示主窗口', 'Show CyberSlots'), click: showMainWindow },
      { label: L('新建会话', 'New chat'), click: trayNewChat },
      ...recentItems,
      { type: 'separator' },
      {
        label: running.length > 0 ? L('运行中会话：' + running.length, 'Running sessions: ' + running.length) : L('运行中会话：0', 'Running sessions: 0'),
        enabled: false,
      },
      { label: L('停止全部会话', 'Stop all sessions'), enabled: running.length > 0, click: stopRunningSessions },
      { type: 'separator' },
      { label: L('重启应用', 'Restart'), click: relaunchApp },
      { label: L('退出', 'Quit'), click: () => app.quit() },
    ]),
  );
}

function ensureTray(): void {
  if ((process.platform !== 'win32' && process.platform !== 'darwin') || tray) return;
  try {
    const icon = nativeImage.createFromPath(appIconPath()).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip('CyberSlots');
    tray.on('click', showMainWindow);
    refreshTrayMenu();
    // 会话创建/改名/归档/运行态变化都会经 persistMetas 触发刷新（防抖 200ms 已在 SessionManager 内）。
    sessions?.onMetasChanged(() => refreshTrayMenu());
    log.info('app.tray', 'tray created');
  } catch (err) {
    log.warn('app.tray', 'tray creation failed', undefined, err);
  }
}

/**
 * 删除 userData 下 Chromium 残留的 SingletonLock / SingletonSocket /
 * SingletonCookie 文件。Windows 上重启电脑后（尤其 Fast Startup 场景），
 * 这些文件可能残留导致 Error Code 32。在 sweep 确认无孤儿进程后安全删除。
 *
 * 只限 win32：Windows 的单例锁是内核 mutex + 隐藏窗口，删这些文件不会影响
 * 活着的持有者（这正是本函数能安全存在的前提）。而 Linux 的单例锁**就是**
 * SingletonSocket 本体 —— 无条件删除会把单例保护整个废掉：第二个实例启动时
 * 先删掉活实例的 socket，再拿锁必然成功，于是���实例并存（2026-10-11 实测：
 * 双实例同 hostId 在中继互踢、抢占 LAN 中继 9190 端口，界面卡在「启动中」）。
 * Linux 的陈旧 socket 由 Chromium 自身自愈（connect 失败即接管重建），无需清理。
 */
function cleanupStaleLockFiles(): void {
  if (process.platform !== 'win32') return;
  const userDataPath = app.getPath('userData');
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const lockPath = join(userDataPath, name);
    try {
      if (existsSync(lockPath)) {
        unlinkSync(lockPath);
        log.info('app.startup', 'removed stale lock file', { name });
      }
    } catch (e) {
      log.warn('app.startup', 'failed to remove lock file', { name }, e);
    }
  }
}

const earlyOpenFileFolders: string[] = [];
let appStarted = false;

if (process.platform === 'darwin') {
  // 必须在 app ready / 单实例锁之前挂监听，否则冷启动 Finder 拖拽传入的 open-file 可能先于 startApp() 触发并丢失。
  app.on('open-file', (event, targetPath) => {
    event.preventDefault();
    try {
      if (!statSync(targetPath).isDirectory()) {
        log.info('app.startup', 'open-file ignored non-directory path', { targetPath });
        return;
      }
    } catch {
      log.info('app.startup', 'open-file ignored missing path', { targetPath });
      return;
    }
    if (!appStarted) {
      earlyOpenFileFolders.push(targetPath);
      return;
    }
    const source: ExternalFolderSource = { bootId: `open-file-${Date.now()}`, sweptDescendant: false };
    queueOrSendExternalFolder(targetPath, source);
    log.info('app.startup', 'external folder queued or delivered via open-file', { folder: targetPath });
  });
}

// 启动时清一遍孤儿引擎进程（~0.5s）：dev 热重启强杀旧主进程、生产环境
// 重启电脑（Fast Startup）都可能残留握着句柄的孤儿引擎，先清掉。
const preSweep = isHarness ? { ran: true, killed: 0 } : sweepOrphanEngines();
if (preSweep.killed > 0) {
  log.info('app.startup', 'pre-sweep killed orphan engines', { count: preSweep.killed });
} else if (!preSweep.ran) {
  // 清扫没能执行（非 win32 / PowerShell 失败/超时）也要留痕：否则「这台机器
  // sweep 坏了」只在锁失败路径才可见，平时完全静默。
  log.info('app.startup', 'pre-sweep did not run', { platform: process.platform });
}

// 单例锁只在生产环境启用（防用户开两份、并聚焦已有窗口）。
// dev 下 electron-vite 已管控唯一实例，热重启时新旧主进程会短暂重叠 ——
// Windows Chromium 的单例靠内核 mutex+隐藏窗口，删 SingletonLock 文件对
// 活持有者无效，requestSingleInstanceLock 必然报 process_singleton_win
// Error code 32。因此 dev 直接跳过这把锁（旧进程会随后自然退出）。
if (isDev) {
  startApp();
} else {
  cleanupStaleLockFiles();
  // 每次拿锁都带上本进程的来源标记 + 已解析的目标目录：拿锁失败会向首实例广播
  // second-instance，首实例据此认出「这是同一次启动的重试/自愈链回声」而非新的用户
  // 意图，并直接采用本进程解析出的目标（而不是自己重解析 argv —— 两边可能不是同一份
  // 程序，见 externalFolderTarget.ts 头部）。
  const gotLock = app.requestSingleInstanceLock(
    externalFolderLockPayload(SELF_SOURCE, SELF_LAUNCH_FOLDER),
  );
  if (!gotLock) {
    // 拿锁失败：可能是真实第二实例，也可能是残留锁/孤儿进程。
    // 清孤儿 + 删 lock 文件 + 重试一次。仍失败时的处置由纯函数判定（可单测）。
    const swept = isHarness ? { ran: true, killed: 0 } : sweepOrphanEngines();
    cleanupStaleLockFiles();
    if (
      app.requestSingleInstanceLock(externalFolderLockPayload(SELF_SOURCE, SELF_LAUNCH_FOLDER))
    ) {
      startApp();
    } else {
      const action = decideLockFailureAction({
        sweepRan: swept.ran,
        sweptCount: swept.killed,
        alreadySwept: process.argv.includes('--cs-swept'),
      });
      if (action === 'exit') {
        // 清扫**确实跑完了**且没清到任何孤儿 → 锁被活实例持有，确有另一个实例在跑。
        // 此时 relaunch 毫无意义：新进程同样拿不到锁，只会再走一遍这条链。
        // 实测 6/6 次 relaunch 都是这个场景（swept=0），全部无效，其中 5 次连
        // app ready 都没到 —— 纯粹的启动风暴。这条链还是外部文件夹事件被重复广播的
        // 源头（relaunch 派生的进程会向首实例再广播一次 second-instance），
        // 故直接聚焦已有实例并退出，从源头消除重投与 ~10s 卡顿。
        // 判据必须区分「没清到」与「清扫没跑成」：后者可能压根没有活实例
        // （如 PowerShell 失败/超时、非 win32），不能放弃自救。
        log.info('app.startup', 'another instance is running, exiting', {
          swept: swept.killed,
          sweepRan: swept.ran,
          relaunch: false,
        });
        app.quit();
      } else {
        // 清掉了孤儿（锁可能确由已死进程残留），或清扫没能执行（失败/非 win32）：
        // 两种情况都值得 relaunch 一次重新拿锁，不能直接放弃。
        log.warn('app.startup', 'single-instance lock unavailable, relaunching once', {
          swept: swept.killed,
          sweepRan: swept.ran,
        });
        app.relaunch({ args: [...process.argv.slice(1), '--cs-swept'] });
        app.quit();
      }
    }
  } else {
    startApp();
  }
}

function startApp(): void {
  appStarted = true;
  if (SELF_LAUNCH_FOLDER) {
    enqueueExternalFolder(SELF_LAUNCH_FOLDER, SELF_COLD_LAUNCH_SOURCE);
    log.info('app.startup', 'external folder detected on cold launch', { folder: SELF_LAUNCH_FOLDER });
  }
  for (const folder of earlyOpenFileFolders.splice(0)) {
    enqueueExternalFolder(folder, { bootId: `open-file-${Date.now()}`, sweptDescendant: false });
    log.info('app.startup', 'external folder detected from early open-file', { folder });
  }

  app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
    const windowAlive = Boolean(mainWindow && !mainWindow.isDestroyed());
    // 缩到托盘后主窗已隐藏：二次启动统一走 showMainWindow 唤回并抢前台；窗口尚未创建时先排队等 createWindow() 投递。
    if (windowAlive) showMainWindow();
    const resolved = resolveSecondInstanceFolder({
      payloadFolder: readExternalFolderTarget(additionalData),
      argv,
      selfPaths: SELF_APP_PATHS,
      cwd: workingDirectory || process.cwd(),
    });
    const folder = resolved.folder;
    if (folder) {
      const fromData = readExternalFolderSource(additionalData);
      const source: ExternalFolderSource | null =
        fromData ?? (isSweptArgv(argv) ? { bootId: 'unknown-swept', sweptDescendant: true } : null);
      log.info('app.startup', 'external folder received via second-instance', {
        folder,
        targetFrom: resolved.targetFrom,
        source: source ? (source.sweptDescendant ? 'swept-descendant' : 'instance') : 'unknown',
      });
      queueOrSendExternalFolder(folder, source);
    } else {
      log.info('app.startup', 'second-instance carried no usable external folder', {
        targetFrom: resolved.targetFrom,
        hadPayloadField: readExternalFolderTarget(additionalData) !== undefined,
      });
    }
  });

  void app.whenReady().then(async () => {
    const appReadyAt = Date.now();
    initLogger();
    // Chromium 的 ShutdownDetector 会在 ready 期间以 C++ sigaction 覆盖早期注册的 SIGTERM/SIGINT；
    // 在此重绑以夺回控制权，保证外部终止信号能进入 JS 回调置位 osSessionEnding 绕过退出确认。
    posixSignals?.rebindAfterReady();
    // 异步水合登录 shell PATH（不阻塞 createWindow 首屏渲染；静态目录已在 ready 前同步注入）。
    const loginEnvReady = hydrateDarwinLoginShellEnv()
      .then((loginEnv) => {
        if (loginEnv.applied) {
          clearSystemNodeCache();
          invalidateAntigravityCliPresence();
          invalidateAntigravityCatalogProbe();
          invalidateEngineConfigVersionCache();
          invalidateOmpCatalogFailureCache();
          emitMetadataInvalidated('darwin-login-env');
          sessions?.clearAntigravityRuntimeModels();
          remote?.clearAntigravityCatalogCache();
          pushAgyPoolGlobalInvalidation?.();
          log.info('app.startup', 'darwin login shell PATH hydrated', { keys: loginEnv.extractedKeys });
        }
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send(IPC.darwinLoginEnvReady, { applied: loginEnv.applied });
        }
        return loginEnv;
      })
      .catch((err) => {
        log.warn('app.startup', 'darwin login shell PATH hydrate failed', undefined, err);
        return { applied: false, extractedKeys: [] as string[] };
      });
    setDarwinLoginShellEnvReady(loginEnvReady);
    // 数据目录来源诊断行（解析发生在 ready 前，此处 logger 已就绪再输出）。
    logDataDirResolution();
    // 数据目录待删标记执行：仅在持有单例锁且 app ready + logger 就绪后执行，避开第二实例竞态与隔离模式误删。
    void processPendingOldDataDir().catch((err) => log.warn('app.startup', 'pending old data dir removal failed', undefined, err));
    // 主进程最后一道网：未捕获异常/未处理 rejection 全量落日志（不退出，
    // Electron 默认行为继续；崩溃类异常交给系统 crash reporter）。
    process.on('uncaughtException', (err) => {
      logMainWithCounts('error', 'app.error', 'uncaught exception', undefined, err);
      flushLogsSync({ emergencyExit: true, processSurvives: true });
    });
    process.on('unhandledRejection', (reason) => log.error('app.error', 'unhandled rejection', undefined, reason));
    // Windows toast 通知按 AUMID 归属应用；须与 electron-builder appId 一致，
    // 打包安装后通知才会显示「CyberSlots」名称与图标（否则是 electron.app.Electron）。
    if (process.platform === 'win32') app.setAppUserModelId('com.cyberslots.desktop');
    // toast 点击激活靠开始菜单 AUMID 快捷方式路由回本应用；dev 模式历史上
    // 从未创建过快捷方式，点 toast 无反应。启动即幂等确保其在位（失败不阻塞）。
    if (!isHarness) void ensureToastShortcut();
    // 开机自启启动期自愈（唯一门面，由平台后端决定动作）：
    //  - Windows：AUMID 值名兜底 → 品牌值名迁移（已停用的不复活）；
    //  - Linux：AppImage 升级后文件名变化 / 被挪目录时把 Exec 重写为当前路径；
    //  - 条目不存或已被用户在系统面板停用则一概不触碰；失败只记日志，不阻塞启动。
    healAutostart();
    // Linux systemd 用户态 CyberSlots scope/service 防子进程 OOM 连坐自愈（异步非阻塞）。
    void ensureLinuxSystemdOomPolicy().catch((err) =>
      log.warn('app.startup', 'linux systemd OOMPolicy ensure failed', undefined, err),
    );
    const settings = new SettingsStore();
    settingsStore = settings;
    let syncingThemeSource = false;
    syncNativeThemeSource(settings.get().themeMode);
    unsubNativeTheme?.();
    unsubNativeTheme = watchSystemTheme((dark) => {
      if (syncingThemeSource) return;
      if (settings.get().themeMode !== 'system') return;
      const mode = dark ? 'dark' : 'light';
      if (mainWindow && !mainWindow.isDestroyed()) {
        applyWindowTheme(mainWindow, { mode });
        mainWindow.webContents.send(IPC.systemThemeChanged, dark);
      }
      webBrowser?.syncTheme(mode);
      pet?.setTheme(mode);
      syncNotificationPopupTheme(mode);
    });
    // 日志保留时长注入：initLogger 已按默认 14 天清过一轮，此处按用户配置
    // 再清一轮（用户设 <14 天时把更早的分片一并删掉）。
    setLogRetentionDays(settings.get().logRetentionDays);
    sweepOldShards();
    setMainLang(settings.get().language);
    // 右键菜单启动自愈：偏好开启但注册表键被清理软件误删/换机丢失（或路径漂移）时
    // 静默重注册对齐；查询失败/未开启不动注册表，失败只记日志不阻塞启动。
    if (!isHarness) void ensureContextMenuRegistration(settings.get().contextMenuEnabled === true, settings.get().language);
    initNotificationCenter(settings, () => mainWindow);
    // 落盘失败（典型 ENOSPC）一等告警出口：通知中心（2026-09-15 磁盘写满事故
    // 曾 45 分钟 304 次写入失败无人知晓，最终截断 settings.json）。
    setPersistErrorNotifier(({ title, body }) => notificationCenter().record({ kind: 'error', title, body }));
    // 启动自检：设置/远程身份文件损坏不再静默回退——落库通知用户并指向留证副本。
    const corrupt = settings.corruptLoadInfo();
    if (corrupt.settings) {
      notificationCenter().record({
        kind: 'error',
        title: L('设置文件已损坏，已从默认配置启动', 'Settings file corrupted; started with defaults'),
        body: L(
          'settings.json 无法解析（损坏副本已保留为 settings.json.corrupt-* 供人工恢复）。远程控制身份与已配对设备保存在独立的 remote-identity.json，不受本次损坏影响。',
          'settings.json could not be parsed (a corrupted copy was preserved as settings.json.corrupt-* for manual recovery). Remote identity and paired devices are stored separately in remote-identity.json and are unaffected.',
        ),
      });
    }
    if (corrupt.identity) {
      notificationCenter().record({
        kind: 'error',
        title: L('远程控制身份数据损坏', 'Remote control identity data is corrupted'),
        body: L(
          'remote-identity.json 无法解析（损坏副本已保留为 remote-identity.json.corrupt-*）。hostId / Host Secret / 已配对设备无法恢复，请在设置页重新配置并重新配对手机。',
          'remote-identity.json could not be parsed (a corrupted copy was preserved as remote-identity.json.corrupt-*). hostId / Host Secret / paired devices cannot be recovered. Reconfigure them in Settings and pair your phone again.',
        ),
      });
    }
    // 启动期清扫上次运行残留的引擎共享宿主（kimi / opencode）：应用被硬杀/崩溃后
    // 池里的 server 会变成无主孤儿，继续占着旧程序文件，使「升级」永远被
    // external-instance 挡住。清扫必须在任何 host 构造/spawn 之前完成；结果只
    // 记日志，**不接入**单例锁决策（与 orphanSweep.ts 完全解耦）。
    // helper 内部自带 4s 等待上限与日志：失败/超时都只 log、不抛错、不无限阻塞。
    await runStartupHostOrphanSweep({
      // 显式 KIMI_CODE_HOME 与默认目录都算：两个 home 都可能是上次运行的落点。
      kimiHomes: isHarness ? [kimiHomeDir()] : [...new Set([kimiHomeDir(), join(homedir(), '.kimi-code')])],
      // opencode 的 cwd 判据取数据目录真源（迁移过目录的存量属安全漏杀）。
      opencodeCwd: app.getPath('userData'),
    });
    opencodeHost = new OpencodeServerHost();
    const opencodeHub = new OpencodeEventHub(opencodeHost);
    kapHost = new KapServerHost(isHarness ? { adoptExternal: false } : undefined);
    kapHost.onServerOwnershipChange(() => invalidateKimiCatalogCaches({ invalidateConfigSnap: true }));
    kapHost.onCatalogChanged(() => invalidateKimiCatalogCaches({ invalidateConfigSnap: false }));
    // dsh 共享 server 宿主（懒启动 ensure 驱动；解析输入变化下次 ensure 自动换代）。
    // host / catalog / plugin 必须共用 dshResolveInput（含 presetPatchDir），否则 keyOf 抖动会重启宿主。
    const currentDshInput = () => dshResolveInput(settings.get(), app.getPath('userData'));
    dshHost = new DshServerHost(
      currentDshInput(),
      new DshHostRegistry(join(app.getPath('userData'), 'dsh-hosts')),
    );
    const dshCatalog = new DshCatalogService(dshHost, currentDshInput);
    // 目录失效信号重拉成功后推全量给渲染层（设置页下拉 / 模型选择器自动补全）。
    dshCatalog.onUpdated((catalog) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.dshCatalogUpdated, catalog);
    });
    // 启动期引擎能力检测（只发现不拉起）：等待 login shell PATH 水合后再探测，
    // 避免冷启动 PATH 尚未含 Homebrew/nvm 时把 KAP 误缓存为未安装；水合应用后同步重拉 dsh 目录快照。
    void loginEnvReady.then((loginEnv) => {
      void kapHost?.detectAtStartup().catch(() => undefined);
      if (loginEnv.applied) {
        void isDshLaunchAvailable(currentDshInput())
          .then((available) => (available ? dshCatalog.get(true) : undefined))
          .catch(() => undefined);
      }
    });
    terminal = new TerminalService({
      resolveColorScheme: () => colorSchemeFromMode(resolveMode(settings.get().themeMode)),
      appVersion: getDesktopAppVersion(),
    });
    terminalRead = new TerminalReadService(terminal);
    // 在 SessionManager 构造前加载隔离侧车 custom-acp-profiles.json（不解密 encEnv，防启动 Keychain 弹窗）。
    customAcpProfileStore.load();
    trustService.setCustomAcpTrustBridge({
      isTrusted: (profileId, cwd) => customAcpProfileStore.isTrustedGrantAsync(profileId, cwd),
      confirm: (profileId, cwd) => customAcpProfileStore.addTrustedGrant(profileId, cwd),
      revoke: (profileId, cwd) => customAcpProfileStore.removeTrustedGrant(profileId, cwd),
    });
    customAcpProfileStore.onChange((snapshot) => {
      emitMetadataInvalidated('custom-acp-profiles');
      if (mainWindow && !mainWindow.isDestroyed()) {
        sendToRenderer(mainWindow, IPC.customAcpUpdated, snapshot, { mode: 'coalesce-latest' });
      }
    });
    // 直连 API 用量台账（标题生成）—— 单一写入者，先于使用方构造。
    const directUsage = new DirectUsageRecorder(join(app.getPath('userData'), 'usage-direct-ledger.json'));
    sessions = new SessionManager(settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage, {
      ...(isHarness && harnessOffline()
        ? { adapterFactory: (_engine, _sessionId, ctx) => createScriptedHarnessAdapter(ctx) }
        : {}),
    });
    const sharedMcpHintStyle: Record<SharedMcpEngineId, McpHintNamingStyle> = {
      opencode: 'opencode_single_underscore',
      dsh: 'mcp_double_underscore',
    };
    sharedMcpRouter = new SessionMcpRouter();
    builtinMcpGateway = new BuiltinMcpHttpGateway({
      router: sharedMcpRouter,
      renderInstructions: (providerId, engine) =>
        renderMcpServerInstructions(providerId, sharedMcpHintStyle[engine]),
    });
    sessions.setSharedMcp(sharedMcpRouter, builtinMcpGateway);
    terminalProvider = new TerminalMcpProvider({
      dir: join(app.getPath('userData'), 'terminal-mcp'),
      readService: terminalRead,
      resolveSession: (sessionId) => sessions?.metaOf(sessionId),
      getClaudeMcpConfig: () => settings.get().claudeMcpConfig || undefined,
    });
    sessions.registerBuiltinMcpProvider(terminalProvider);
    const opencodeMcpSync = new OpencodeMcpHostSyncState();
    const currentBuiltinServerNames = (): string[] =>
      builtinMcpGateway?.listRegisteredServers().map((s) => s.serverName) ?? [];
    const triggerIdleOpencodeMcpRestart = (reason: string): void => {
      if (
        !opencodeHost?.running ||
        (sessions?.engineCliUpdateBlockers('opencode') ?? 0) !== 0 ||
        !opencodeMcpSync.consumeRestartTrigger()
      ) {
        return;
      }
      log.info('host.opencode', reason);
      opencodeHost.stop();
    };
    opencodeHost.setMcpConfigProvider(async (hostGen) => {
      if (!sharedMcpRouter || !builtinMcpGateway) return undefined;
      let gatewayOrigin: string;
      try {
        gatewayOrigin = await builtinMcpGateway.ensure();
      } catch (err) {
        opencodeMcpSync.recordSpawnFailure(hostGen);
        throw err;
      }
      // 必须在 await gateway.ensure() 之后现读设置与已注册内置服务，防等待期间设置变更漏应用（审查 P1-3）。
      const builtinServers = builtinMcpGateway.listRegisteredServers();
      const curSettings = settings.get();
      const overlayKey = opencodeMcpStructuralKey(
        curSettings,
        builtinServers.map((s) => s.serverName),
      );
      opencodeMcpSync.recordSpawnOverlay(hostGen, overlayKey);
      const hostToken = sharedMcpRouter.issueHostToken('opencode', hostGen);
      return buildOpencodeMcpOverlay({
        gatewayOrigin,
        hostToken,
        builtinServers,
        settings: curSettings,
      });
    });
    opencodeHost.onReady(() => {
      if (opencodeHost && opencodeMcpSync.markHostReady(opencodeHost.gen)) {
        triggerIdleOpencodeMcpRestart('restarting idle opencode host to apply MCP change queued during startup');
      }
    });
    opencodeHost.onHostRetired((retiredGen) => {
      sharedMcpRouter?.retireHost('opencode', retiredGen);
      opencodeMcpSync.markHostRetired(retiredGen);
    });
    dshHost.setMcpBridgeProvider(async (hostGen) => {
      if (!sharedMcpRouter || !builtinMcpGateway) return false;
      await builtinMcpGateway.ensure();
      sharedMcpRouter.issueHostToken('dsh', hostGen);
      return true;
    });
    dshHost.onHostRetired((retiredGen) => {
      sharedMcpRouter?.retireHost('dsh', retiredGen);
    });
    opencodeHost.setDefaultDirectoryProvider(() =>
      pickRecentProjectDirectory(sessions?.list() ?? [], 'opencode'),
    );
    opencodeWatcher = new OpencodeCatalogWatcher(opencodeHost, opencodeHub, {
      isEngineIdle: () => (sessions?.engineCliUpdateBlockers('opencode') ?? 0) === 0,
      onCatalogUpdated: (catalog) => {
        emitMetadataInvalidated('opencode-watcher');
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.opencodeCatalogUpdated, catalog);
        }
      },
      onIntegrationsUpdated: (snap) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.opencodeIntegrationsUpdated, snap);
        }
      },
      onMaintenanceCleared: () => {
        sessions?.notifyEngineMaintenanceCleared('opencode');
      },
    });
    opencodeHost.setIntegrationsProvider((refresh) => opencodeWatcher!.getIntegrationsSnapshot(refresh));
    sessions.registerEngineMaintenanceGate('opencode', () => opencodeWatcher?.hasPendingCredentialSync() === true);
    sessions.addEngineIdleListener('opencode', () => {
      void opencodeWatcher?.onEngineIdle().catch(() => undefined);
      if (opencodeMcpSync.hasPendingRestart()) {
        triggerIdleOpencodeMcpRestart('restarting idle opencode host to apply MCP config/language change');
      }
    });
    // 启动影子 git 可观测性：JSONL 日志 + 性能监控（零侵入架构）。
    enableObservability();
    // 共享 server 引擎的全局子代理配置接线（host spawn 期现取，避免旧快照）。
    sessions.attachHostConfigProviders();
    const domainBus = createDomainEventBus();
    bridgeSessionDomainPort(domainBus, sessions.domainEvents);
    cron = new CronService(sessions, settings, directUsage);
    const stagedStore = new RaceStagedContextStore(join(app.getPath('userData'), 'race-staged'));
    race = new RaceManager(sessions, settings, {
      readClaudeAliases: readClaudeAliasModelMap,
      resolveModelLabel: (engine, modelId) =>
        peekCachedModelDisplayLabel(engine, modelId, {
          opencodeHost,
          dshCatalog,
          kapHost,
        }),
      stagedStore,
    });
    const sessionsForDistill = sessions;
    specDistill = new SpecDistillService({
      sessions: sessionsForDistill,
      userDataDir: () => app.getPath('userData'),
      onEvent: (event) => domainBus.emit({ type: 'race.distill', event }),
      getSupportedEfforts: async (engine, modelId) => {
        try {
          const info = modelId ? await sessionsForDistill.engineEffortsFor(engine, modelId) : undefined;
          if (info?.efforts?.length) return info.efforts;
        } catch {
          /* fall back to static engine efforts */
        }
        const fallback = engineDefaultEfforts(engine);
        return fallback.length > 0 ? fallback : undefined;
      },
    });
    void specDistill.sweepStranded().catch((err) => {
      log.warn('race.distill', 'sweepStranded failed on startup', undefined, err);
    });
    // 会话用量面板的赛马归并：按宿主会话解析其全部赛马的角色会话 id
    // （展示层归并；全局 usageStats 按会话各自聚合不受影响）。
    const raceForUsage = race;
    sessions.setRaceRoleSessionsResolver((parentSessionId) =>
      raceForUsage.list()
        .filter((g) => g.parentSessionId === parentSessionId)
        .flatMap((g) => Object.values(g.sessions).filter((sid): sid is string => !!sid)),
    );
    // 宿主归档闸口：名下有进行中赛马的会话不可归档（主进程兜底，同因注入）。
    sessions.setRaceActiveResolver((sessionId) =>
      raceForUsage.list().some((g) => g.parentSessionId === sessionId && isRaceActive(g)),
    );
    const promptStore = new PromptStore(() => join(app.getPath('userData'), 'prompts.json'), {
      onChanged: (items) => {
        domainBus.emit({ type: 'prompts.changed', items });
      },
    });
    const sessionLinkStore = new SessionLinkStore(() => join(app.getPath('userData'), 'session-links.json'));
    const sessionLinkSettings = createSessionLinkSettingsPort(settings);
    let applicationRef: ReturnType<typeof createApplicationServices> | undefined;
    sessionLink = new SessionLinkService({
      sessions: createSessionLinkSessionPort(sessions, () => applicationRef?.sessionDispatch),
      settings: sessionLinkSettings,
      store: sessionLinkStore,
      notify: {
        onStateChanged: (snapshot) => {
          domainBus.emit({ type: 'sessionLink.changed', snapshot });
        },
      },
    });
    sessions.setSessionLinkMaterializer((hostSessionId, links, totalBudget) =>
      sessionLink!.materializeReadLinks(hostSessionId, links, totalBudget),
    );
    domainBus.on('session.deleted', ({ sessionId }) => {
      sessionLink?.onSessionDeleted(sessionId);
    });
    domainBus.on('session.changesInvalidated', ({ sessionId }) => {
      const meta = sessions?.list().find((m) => m.id === sessionId);
      if (meta?.cwd) {
        invalidateSlashScanCache(meta.cwd);
        for (const r of meta.workspaceRoots ?? []) invalidateSlashScanCache(r);
      } else {
        invalidateSlashScanCache();
      }
    });
    domainBus.on('session.closed', ({ sessionId }) => {
      sessionLink?.onSessionClosed(sessionId);
    });
    domainBus.on('session.metasChanged', () => {
      sessionLink?.onSessionsMetasChanged();
    });
    domainBus.on('session.userTurnDispatched', ({ sessionId }) => {
      sessionLink?.onSessionActivated(sessionId);
    });
    domainBus.on('session.eventsBatch', ({ batch }) => {
      for (const env of batch) {
        if (env.sessionId) sessionLink?.onSessionActivated(env.sessionId);
      }
    });
    // 应用服务层（唯一实例）：桌面 IPC 与手机 RPC 共用同一份业务实现。必须在
    // sessions/cron/race 就绪后、remote 与 registerIpc 之前创建；两条传输层入口
    // 只消费它，不得各自再 new（否则双端行为会再次分叉）。
    const application = createApplicationServices({
      settings,
      sessions,
      cron: cron!,
      race,
      notifications: notificationCenter(),
      domainEvents: domainBus,
      skillService: getSharedSkillService(settings),
      managedSkillsRoot: () => join(app.getPath('userData'), 'skills'),
      worktree: worktreeService,
      directUsage,
      xagent: { onParentUserTurn: (sid) => xagent?.onParentUserTurn(sid) },
      sessionLink,
      prompts: promptStore,
      cronAttachRail: (meta, parentId) => attachCronRail(sessions!, cron!, meta, parentId),
      cronHelpers: {
        actRail: actCronRail,
        sanitizeAgentPreset: sanitizeCronAgentPreset,
        normalizeHandover: normalizeCronHandover,
      },
      trust: trustService,
      stagedStore,
      distill: specDistill,
    });
    applicationRef = application;
    void sessionLink.init().catch((err) => log.warn('sessionLink', 'sessionLink init failed', { error: redactErrorLine(err) }));
    const agyRoot = join(app.getPath('userData'), 'antigravity');
    const agyPool = antigravityAccountPool({ rootDir: agyRoot, cliPath: settings.get().antigravityCliPath });
    let lastAgyPoolSnap = agyPool.snapshot();
    let lastAgyPoolCatalogSig = antigravityPoolCatalogSignature(lastAgyPoolSnap);
    const pendingForgottenAgySlots = new Set<AntigravityAccountSlotId>();
    type AgyCatalogInvalidation = 'all' | ReadonlyArray<AntigravityAccountSlotId | 'active'>;
    const pushAgyPoolSnap = (
      snapshot: AntigravityAccountPoolSnapshot,
      invalidatedScopes?: AgyCatalogInvalidation,
    ): void => {
      lastAgyPoolSnap = snapshot;
      lastAgyPoolCatalogSig = antigravityPoolCatalogSignature(snapshot);
      const wireSnap: AntigravityAccountPoolSnapshot = invalidatedScopes
        ? { ...snapshot, invalidatedCatalogScopes: invalidatedScopes }
        : snapshot;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.antigravityAccountsUpdated, wireSnap);
      remote?.push('antigravity.accountsUpdated', wireSnap);
    };
    pushAgyPoolGlobalInvalidation = () => {
      pendingForgottenAgySlots.clear();
      pushAgyPoolSnap(agyPool.snapshot(), 'all');
    };
    const unsubPool = agyPool.onPoolUpdated((snapshot) => {
      const nextSig = antigravityPoolCatalogSignature(snapshot);
      const forgotten = pendingForgottenAgySlots.size > 0 ? [...pendingForgottenAgySlots] : [];
      pendingForgottenAgySlots.clear();
      let invalidatedScopes: AgyCatalogInvalidation | undefined;
      if (nextSig !== lastAgyPoolCatalogSig) {
        const remoteScopes = diffAntigravityPoolRemoteInvalidations(lastAgyPoolSnap, snapshot);
        if (remoteScopes === 'all') {
          invalidatedScopes = 'all';
          emitMetadataInvalidated('antigravity-account');
          sessions?.clearAntigravityRuntimeModels();
          remote?.clearAntigravityCatalogCache();
        } else if (remoteScopes.length > 0) {
          invalidatedScopes = forgotten.length > 0 ? [...new Set([...remoteScopes, ...forgotten])] : remoteScopes;
          emitMetadataInvalidated('antigravity-account');
          for (const scope of remoteScopes) {
            sessions?.clearAntigravityRuntimeModels(scope);
            remote?.clearAntigravityCatalogCache(scope);
          }
        } else if (forgotten.length > 0) {
          invalidatedScopes = forgotten;
          emitMetadataInvalidated('antigravity-account');
        } else {
          invalidateEngineSettingsCatalog({ coldAntigravityPopulate: true });
        }
      } else if (forgotten.length > 0) {
        invalidatedScopes = forgotten;
        emitMetadataInvalidated('antigravity-account');
      }
      pushAgyPoolSnap(snapshot, invalidatedScopes);
    });
    const unsubSlotInvalidated = agyPool.onSlotInvalidated((slot) => {
      pendingForgottenAgySlots.add(slot);
      invalidateEngineSettingsCatalog({ engines: ['antigravity'], invalidateConfigSnap: false });
      sessions?.clearAntigravityRuntimeModels(slot);
      remote?.clearAntigravityCatalogCache(slot);
    });
    const unsubAgyForgotten = onAntigravityCatalogForgotten((event) => {
      if (event.slot === undefined) return;
      pendingForgottenAgySlots.add(event.slot);
      sessions?.clearAntigravityRuntimeModels(event.slot);
      remote?.clearAntigravityCatalogCache(event.slot);
    });
    const unsubAgyCatalog = onAntigravityCatalogChanged((event) => {
      const snap = agyPool.snapshot();
      if (event.kind === 'updated' && !event.hadPrevious) {
        invalidateEngineSettingsCatalog({ coldAntigravityPopulate: true });
        pushAgyPoolSnap(snap);
        return;
      }
      if (event.slot !== undefined) pendingForgottenAgySlots.delete(event.slot);
      else pendingForgottenAgySlots.clear();
      invalidateEngineSettingsCatalog({ engines: ['antigravity'], invalidateConfigSnap: false });
      sessions?.clearAntigravityRuntimeModels(event.slot);
      remote?.clearAntigravityCatalogCache(event.slot);
      pushAgyPoolSnap(snap, event.slot !== undefined ? [event.slot] : 'all');
    });
    unsubAgyPool = () => {
      pushAgyPoolGlobalInvalidation = undefined;
      unsubPool();
      unsubSlotInvalidated();
      unsubAgyForgotten();
      unsubAgyCatalog();
    };
    const antigravityWarmup = initAntigravityWarmupService({
      rootDir: agyRoot,
      getSettings: () => settings.get().antigravityWarmup ?? defaultAntigravityWarmupSettings(),
      getHiddenSlugs: () => settings.get().antigravityHiddenModels,
      getCliPath: () => settings.get().antigravityCliPath,
      getPool: () => agyPool,
      quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
    });
    // 组合根唯一受保护上下文污点注册表（D17 叶子，零 browser⇄webbrowser 双向依赖，守 D8）。
    const secretRegistry = new SecretContextRegistry();
    setExternalCaptureSecretRegistry(secretRegistry);
    webBrowser = new WebBrowserService(settings, undefined, secretRegistry);
    // 缩放落地回调：内置浏览器的弹出窗 chrome 让位与 dock 内嵌 view 都按 DIP 摆，
    // 而 zoom 变化**不发任何事件**（实测 zoom-changed / resize 均不触发），
    // 故必须由缩放写入方主动通知重算。挂在这里（而非各调用点）是因为写入路径有三条：
    // 设置页 appZoomSet、settings.set 的 zoomFactor 补丁、Ctrl +/-/0 快捷键。
    setZoomAppliedHook(() => {
      syncMainZoomCss(mainWindow, settings);
      webBrowser?.refitPopups();
    });
    // mTLS 客户端证书（§7.3 + Wave 4.1 出生期硬隔离）：只处理内置浏览器 partition 的请求；
    // 隔离页签/客窗自出生起即禁止自动选择用户真实客户端证书并省略 url/subject 日志；
    // 普通页签保留唯一匹配证书自动选择并对 url 日志脱敏。
    app.on('select-client-certificate', (event, wc, url, list, callback) => {
      handleSelectClientCertificate({
        event,
        wc,
        url,
        list,
        callback: (cert) => (cert ? callback(cert as Electron.Certificate) : callback()),
        webBrowser,
        secretRegistry,
        logger: log,
      });
    });
    // builtin 宿主依赖内置浏览器内核（构造顺序：webBrowser 先于 browser 建好）。
    browser = new BrowserService(settings, webBrowser, secretRegistry);
    computer = new ComputerService(settings, secretRegistry);
    // 统一扩展管理：skill 管理器（注册表 SSOT + 单点投影器；IPC handler 经它进出）。
    if (!isHarness) {
      pet = new PetWindow(() => mainWindow, settings, sessions);
      pet.bindRaces(race, domainBus);
    }
    const skillService = getSharedSkillService(settings);
    // browser/computer use 工具服务接线：引擎 MCP 注册面 + 审批应答路由（requestId
    // 前缀 `browser:`/`computer:` 拦截出引擎通道）+ 审批卡外发知悉的会话信息解析。
    sessions.setBrowserTools(browser);
    sessions.setComputerTools(computer);
    // computer launch cdp:true 的 CDP 接管委托：ComputerService 选空闲端口、给目标
    // 进程追加 --remote-debugging-port 启动后，由 BrowserService 把应用主窗口接管
    // 进该会话的页面桶（browser 工具集获得桌面应用 DOM 级操作能力）。
    computer.attachCdpApp = (req) => browser!.attachCdpApp(req);
    sessions.registerPermissionHandler('browser:', (requestId, optionId) => {
      browser?.answerPermission(requestId, Array.isArray(optionId) ? optionId[0] : optionId);
      return true;
    });
    sessions.registerPermissionHandler('computer:', (requestId, optionId) =>
      // optionId 原样透传（与 BrowserService 同语义：'allow'/'allow_session'
      // 判通过，'allow_session' 由服务层写「本会话允许」记忆）；无匹配挂起
      // 审批时返回 false 回退引擎通道。
      computer?.answerPermission(requestId, Array.isArray(optionId) ? optionId[0] : optionId) ?? false,
    );
    // 会话信息解析器：两个服务共用同一解析逻辑（审批卡外发知悉 + 免审批档判定 + 派生子会话归属映射；root 供 builtin 宿主建组定 partition）。
    const sessionInfoResolver = (
      sessionId: string,
    ): {
      engine: EngineId;
      permissionMode?: PermissionMode;
      planMode?: boolean;
      root?: string;
      hostSessionId?: string;
      hostLabel?: string;
      hostRoot?: string;
    } | undefined => {
      const meta = sessions?.list().find((s) => s.id === sessionId);
      if (!meta) return undefined;
      let hostMeta: { hostSessionId: string; hostLabel: string; hostRoot: string } | undefined;
      if (meta.derivedKind === 'xagent' && meta.parentId) {
        hostMeta = {
          hostSessionId: meta.parentId,
          hostRoot: sessions?.cwdOf(meta.parentId) ?? '',
          hostLabel: formatXAgentHostLabel(meta.engine, meta.title),
        };
      }
      return {
        engine: meta.engine,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        root: sessions?.cwdOf(sessionId) ?? '',
        ...hostMeta,
      };
    };
    browser.bindSessionResolver(sessionInfoResolver); // builtin 组 partition 需要 root（cwdOf）
    webBrowser.setAgentGroupResolver((sessionId) => {
      const info = sessionInfoResolver(sessionId);
      return info?.hostSessionId ? { groupSessionId: info.hostSessionId, root: info.hostRoot } : undefined;
    });
    computer.bindSessionResolver(sessionInfoResolver);
    const xagentStore = new XAgentTaskStore(() => join(app.getPath('userData'), 'xagent-tasks.json'));
    xagentStore.load();
    const xagentSettings = createXAgentSettingsPort(settings);
    xagent = new XAgentService({
      sessions: createXAgentSessionPort(sessions, settings, SessionManager.normalizeModelName, engineTurnSettleQuietMs),
      catalog: createXAgentCatalogPort(settings, {
        opencodeHost,
        dshCatalog,
        kimiCatalog: (force = false) => sessions!.kimiCatalog(force, true, false),
        kimiCatalogSnapshot: (force = false) => sessions!.kimiCatalogSnapshot(force, false),
        kimiCatalogRevision: () => sessions!.kimiCatalogRevision(),
        warmAntigravity: warmAntigravityAccountCatalog,
      }),
      settings: xagentSettings,
      store: xagentStore,
      notify: {
        onTasksChanged: (parentSessionId, tasks) => {
          domainBus.emit({ type: 'xagent.changed', parentSessionId, tasks });
        },
        onAskReturnReady: (parentSessionId, tasks) => {
          domainBus.emit({ type: 'xagent.askReady', parentSessionId, tasks });
        },
      },
    });
    agentsProvider = new AgentsMcpProvider({
      dir: join(app.getPath('userData'), 'xagent-mcp'),
      service: xagent,
      settings: xagentSettings,
    });
    sessions.registerBuiltinMcpProvider(agentsProvider);
    if (sessionLink) {
      sessionsProvider = new SessionsMcpProvider({
        dir: join(app.getPath('userData'), 'session-link-mcp'),
        service: sessionLink,
        settings: createSessionLinkSettingsPort(settings),
      });
      sessions.registerBuiltinMcpProvider(sessionsProvider);
    }
    sessions.registerDerivedSessionsResolver('xagent', (parentSessionId) => xagent?.getDerivedSessionIds(parentSessionId) ?? []);
    sessions.registerDerivedUsageResolver('xagent', (parentSessionId) => xagent?.getDerivedUsageSnapshots(parentSessionId) ?? []);
    sessions.registerDerivedActiveResolver('xagent', (parentSessionId) => xagent?.hasActiveTasksForParent(parentSessionId) ?? false);
    sessions.registerDerivedContinuationResolver('xagent', (parentSessionId) => xagent?.hasPendingAutoReturn(parentSessionId) ?? false);
    sessions.registerDerivedFamilyResolver('xagent', () => xagent?.getDerivedFamilyNodes() ?? []);
    sessions.registerPermissionHandler('xagent:', (requestId, optionId, note) =>
      xagent?.answerPermission(requestId, optionId, note) ?? false,
    );
    sessions.registerSubagentCancelHandler('xagent:', async (subagentId, sessionId) =>
      xagent?.cancelTaskFromUi(subagentId.slice('xagent:'.length), sessionId) ?? false,
    );
    // 锁屏状态：powerMonitor 事件维护布尔（默认 false），锁屏下 computer 写
    // 动作直接拒绝（SendInput 在 Winlogon 安全桌面下静默丢失）。
    let screenLocked = false;
    powerMonitor.on('lock-screen', () => {
      screenLocked = true;
    });
    powerMonitor.on('unlock-screen', () => {
      screenLocked = false;
    });
    powerMonitor.on('shutdown', () => {
      osSessionEnding = true;
    });
    computer.setLockResolver(() => screenLocked);
    // 预热 MCP loopback 出口（仅无统一 HTTP 网关时启用；网关模式由 builtinMcpGateway 承接）。
    if (!isHarness && !builtinMcpGateway) void browser.warmEndpoint().catch((err) => log.warn('browser', 'warm endpoint failed', undefined, err));
    // 硬件监控单例：阈值来自设置（通用页可自定义）。**必须先于 initRemoteSafely
    // 建立** —— 手机端 RPC（settings.update）的回流回调在下面，两条写入路径
    // （桌面 IPC.settingsSet 与手机 settings.update）都要能即时热更新阈值。
    const deviceMonitor = getDeviceMonitor();
    const diagnosisTrigger = createDiagnosisTrigger();
    const memoryPressureRelief = createMemoryPressureRelief({
      collectSample: () => collectMainPerfSample(),
      reclaimers: [
        { name: 'webBrowser', scopes: ['memory pressure', 'child process bloat'], reclaim: (level) => webBrowser?.reclaimMemory(level === 'critical') },
        { name: 'browser', scopes: ['memory pressure', 'child process bloat'], reclaim: (level) => browser?.reclaimMemory(level === 'critical') },
        { name: 'computer', scopes: ['memory pressure', 'child process bloat'], reclaim: (level) => computer?.reclaimMemory(level === 'critical') },
        {
          name: 'idleAdapters',
          scopes: ['memory pressure', 'child process bloat'],
          reclaim: (level, reason) => {
            if (level === 'critical') void defaultAntigravityStandbyPool().drain();
            const reasonKind = reason === 'child process bloat' ? 'child process bloat' : 'memory pressure';
            return sessions?.reclaimIdleAdapters(level, reasonKind);
          },
        },
        { name: 'sessions', reclaim: (level) => sessions?.reclaimMemory(level) },
      ],
    });
    mainPerfMonitor = new MainPerfMonitor({
      onPressure: (pressure) => {
        memoryPressureRelief.handlePressure(pressure);
        const latest = deviceMonitor.getLatestMetrics();
        if (!latest) return;
        diagnosisTrigger.onAppPressure({
          cpuPercent: latest.cpuPercent,
          memoryPercent: latest.memoryPercent,
          thresholdPercent: latest.thresholdPercent,
          cpuCores: latest.cpuCores ?? cpus().length,
          totalMemoryBytes: latest.totalMemoryBytes ?? totalmem(),
        });
      },
    });
    mainPerfMonitor.start();
    memoryPressureRelief.startFallbackIfPerfLogOff();
    const harnessProfileDir = harnessProfileDirOf();
    const harnessCdpPort = Number(process.env.CS_DEV_CDP_PORT);
    try {
      devHarness = await startDevHarnessServer({
        bootId: BOOT_ID,
        processStartedAt: PROCESS_STARTED_AT,
        appReadyAt,
        packaged: app.isPackaged,
        profileDir: harnessProfileDir,
        sandboxDir: harnessSandboxDirOf(),
        userDataDir: app.getPath('userData'),
        cdpPort: Number.isSafeInteger(harnessCdpPort) && harnessCdpPort >= 1024 && harnessCdpPort <= 65535 ? harnessCdpPort : null,
        sessions,
        domainBus,
        workspaceFoldersById: (workspaceId) => settings.get().workspaces.find((workspace) => workspace.id === workspaceId)?.folders,
        terminalExists: (id) => terminal?.hasLiveOrExited(id) ?? false,
        cronTaskExists: (id) => cron?.list().some((task) => task.id === id) ?? false,
        mainWindow: () => mainWindow,
        mainPerfMonitor,
        collectMainPerfSample: () => collectMainPerfSample(),
        compatAuditSnapshot: () => compatAudit.snapshot(),
        managedChildPids: getKnownManagedChildPids,
        managedChildren: getKnownManagedChildren,
        requestQuit: () => {
          osSessionEnding = true;
          app.quit();
        },
      });
    } catch (error) {
      log.error('app.startup', 'dev harness startup failed; refusing to continue', undefined, error);
      process.exit(1);
    }
    // 组合根装配 Display-Only 引导展示存储与元数据探针限流器（健康快照回调注入，零 electron 静态依赖）。
    const bootstrapDisplayStore = initBootstrapDisplayStore(app.getPath('userData'));
    void bootstrapDisplayStore.load().catch(() => undefined);
    setCliVersionProbeScheduler(
      createMetadataProbeScheduler({
        getHealthSnapshot: () => mainPerfMonitor?.getHealthSnapshot(),
      }),
    );
    // 组合根集中注册元数据缓存失效器（metadataInvalidation 保持零业务静态依赖，防 D3/D7；按原因精确作用域）。
    for (const dispose of disposeMetadataInvalidators) dispose();
    disposeMetadataInvalidators = [
      registerMetadataInvalidator('engine-configs-snapshot', (reason, opts) => {
        if (reason !== 'opencode-watcher' && reason !== 'antigravity-account' && reason !== 'custom-acp-profiles') {
          invalidateEngineConfigsSnapshot(opts?.engines);
        }
      }),
      registerMetadataInvalidator('engine-settings-catalog', (reason, opts) => {
        if (reason === 'custom-acp-profiles') return;
        if (reason === 'antigravity-account') {
          invalidateEngineSettingsCatalog({ engines: ['antigravity'], invalidateConfigSnap: false });
        } else if (reason === 'opencode-watcher') {
          invalidateEngineSettingsCatalog({ engines: ['opencode'], invalidateConfigSnap: false });
        } else if (opts?.engines?.length) {
          invalidateEngineSettingsCatalog({ engines: opts.engines, invalidateConfigSnap: true });
        } else {
          invalidateEngineSettingsCatalog();
        }
      }),
      registerMetadataInvalidator('claude-probe-cache', (reason, opts) => {
        if (
          reason !== 'opencode-watcher' &&
          reason !== 'antigravity-account' &&
          reason !== 'custom-acp-profiles' &&
          (!opts?.engines?.length || opts.engines.includes('claude'))
        ) {
          resetClaudeProbeCache();
        }
      }),
      registerMetadataInvalidator('cli-version-probes', (reason) => {
        if (reason !== 'opencode-watcher' && reason !== 'antigravity-account' && reason !== 'custom-acp-profiles') {
          invalidateAllCliVersionProbes();
        }
      }),
      registerMetadataInvalidator('bootstrap-display', (reason, opts) => {
        if (reason === 'custom-acp-profiles') return;
        if (reason === 'opencode-watcher') {
          void bootstrapDisplayStore.clearEngine('opencode').catch(() => undefined);
        } else if (reason === 'antigravity-account') {
          void bootstrapDisplayStore.clearEngine('antigravity').catch(() => undefined);
        } else if (opts?.engines?.length) {
          for (const engine of opts.engines) {
            void bootstrapDisplayStore.clearEngine(engine).catch(() => undefined);
          }
        } else {
          void bootstrapDisplayStore.clearAll().catch(() => undefined);
        }
      }),
    ];
    const applyDeviceThresholds = (s: AppSettings): void => {
      deviceMonitor.setConfig(
        deviceMonitorConfigFromUser(s.deviceMonitor.thresholdPercent, s.deviceMonitor.minDurationSec),
      );
    };
    applyDeviceThresholds(settings.get());
    deviceMonitor.start();
    // 高负载进程归属诊断：越过阈值时抓一拍全机进程快照，回答「是本程序造成的
    // 还是这台机器本来就需要这么多」。自带 10 分钟节流 + 单飞（见 createDiagnosisTrigger），
    // 报告落 userData/logs/diagnostics/（JSON 全量明细 + 同名 .txt 人可读结论）。
    deviceMonitor.onOverload((metrics) => diagnosisTrigger.onOverload(metrics));
    deviceMonitor.onMetrics((metrics) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        sendToRenderer(mainWindow, IPC.deviceMetrics, metrics, { mode: 'coalesce-latest' });
      }
    });
    handleIpc(IPC.deviceGetMetrics, () => deviceMonitor.getLatestMetrics(), 'system.device');
    // 远程控制（docs/远程控制实施规格.md §4.2）：browser/computer 构造完成、
    // 锁屏/会话解析器接线完成之后；registerIpc 与 cron.start 之前。
    // tap 注入（全部在 registerIpc 前完成）：engine:event 审批在 target 未
    // attach 时也不漏；Browser/Computer 直发仍遵守自身 fail-closed。
    remote = initRemoteSafely({
      settings,
      sessions,
      notifications: notificationCenter(),
      cron: cron!,
      race,
      directUsage,
      opencodeHost,
      dshCatalog,
      terminal,
      browser,
      computer,
      secretRegistry,
      // 技能提案保存（skill.proposalSave）与桌面 IPC 共用同一个 SkillService 单例：
      // 两端的「回读权威消息 → 校验 → 落盘 → 投影 → 广播」必须只有一条链路，
      // 否则注册表单例/投影状态会出现两份视图。rpcHandler 在缺省时虽能按同一
      // settings 自建门面，但那只是容错兜底，正常运行一律走这里注入的实例。
      skillService,
      // 应用服务层实例（与桌面 registerIpc 是同一个）：手机 RPC 的设置写入与桌面
      // IPC 共用同一份业务实现，不在 rpcHandler 内重复拼装。
      application,
      xagent,
      domainBusAttached: true,
      getMainWindow: () => mainWindow,
    }, (err) => {
      // 远程只是可选能力：初始化失败绝不影响窗口/IPC/定时任务/托盘。
      log.error('remote.init', 'remote init failed; continuing without remote', undefined, err);
      // 仅当用户确实启用了远程时打扰：未启用用户的远程装配失败与其无关。
      if (settings.get().remote?.enabled) {
        notificationCenter().record({
          kind: 'error',
          title: L('远程控制初始化失败', 'Remote control failed to initialize'),
          body: L(
            '远程控制初始化失败，已跳过；桌面其他功能不受影响。修复配置后重启应用。',
            'Remote control failed to initialize and was skipped; other features are unaffected. Restart after fixing the configuration.',
          ),
        });
      }
    });
    if (terminal) {
      attachTerminalSessionLifecycle(domainBus, {
        terminal,
        ...(remote ? { remote } : {}),
      });
    }
    attachDesktopShellSubscriber(domainBus, {
      send: (channel, ...args) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
      },
      listMetasForBroadcast: () => sessions?.listForBroadcast() ?? [],
      // 只读查询：桌面壳判断「回合结束后提问是否仍可答」的唯一数据源。
      // 不从 SessionManager 反向导出未决表，也不依赖 remote 的审批快照。
      // close/delete 竞态下 getMessages 会触发全量加载，故先确认会话仍存在。
      listOpenInteractions: (sessionId): OpenInteraction[] => {
        if (!sessions?.hasSession(sessionId)) return [];
        return (sessions.getMessages(sessionId) ?? []).flatMap((m) => {
          if ((m.kind !== 'permission' && m.kind !== 'ask_user') || !isOpenInteraction(m)) return [];
          return [
            {
              kind: m.kind,
              requestId: m.requestId,
              ...(m.background !== undefined ? { background: m.background } : {}),
              ...(m.blocking !== undefined ? { blocking: m.blocking } : {}),
              ...(m.persistence !== undefined ? { persistence: m.persistence } : {}),
            },
          ];
        });
      },
      // 混合存活时逐条精确已读：只清本回合已取消的前台卡通知。
      listQuestionNotificationRequestIds: (sessionId) =>
        [...new Set(
          notificationCenter()
            .list()
            .filter((n) => n.sessionId === sessionId && n.kind === 'question' && !n.read && n.requestId !== undefined)
            .map((n) => n.requestId as string),
        )],
      listCronTasks: () => cron?.list() ?? [],
      listCronRuns: () => cron?.listRuns() ?? [],
      refreshTrayMenu,
      syncPetStatus: () => pet?.syncStatus(),
      markNotificationReadForRequest: (sessionId, requestId) => {
        notificationCenter().markReadForRequest(sessionId, requestId);
      },
      markNotificationReadForKind: (sessionId, kind) => {
        notificationCenter().markReadForKind(sessionId, kind);
      },
      markNotificationReadForSession: (sessionId) => {
        notificationCenter().markReadForSession(sessionId);
      },
      onParentUserTurn: (sessionId) => {
        xagent?.onParentUserTurn(sessionId);
      },
      onParentTurnEnded: (sessionId) => {
        xagent?.onParentTurnEnded(sessionId);
      },
      onParentSessionClosed: (sessionId) => {
        void xagent?.onParentSessionClosed(sessionId);
      },
      onParentSessionArchived: (sessionId) => {
        xagent?.onParentSessionArchived(sessionId);
      },
      applyDeviceThresholds,
      onAntigravityWarmupSettingsUpdated: () => antigravityWarmup.onSettingsUpdated(),
    });
    attachRemoteProjectionSubscriber(domainBus, {
      getRemote: () => remote,
      settings,
      sessions,
    });
    settings.onChanged((next, before) => {
      if (JSON.stringify(before.stt?.vertex) !== JSON.stringify(next.stt?.vertex)) {
        clearVertexTokenCache();
      }
      if (next.language !== before.language) {
        setMainLang(next.language);
        if (quitCopy) Object.assign(quitCopy, buildQuitDialogCopy());
        applyAppMenu(next.language);
        refreshTrayMenu();
      }
      if (next.themeMode !== before.themeMode) {
        syncingThemeSource = true;
        try {
          syncNativeThemeSource(next.themeMode);
        } finally {
          syncingThemeSource = false;
        }
        const mode = resolveMode(next.themeMode);
        if (mainWindow && !mainWindow.isDestroyed()) {
          applyWindowTheme(mainWindow, { mode });
          if (next.themeMode === 'system') {
            mainWindow.webContents.send(IPC.systemThemeChanged, mode === 'dark');
          }
        }
        webBrowser?.syncTheme(mode);
        pet?.setTheme(mode);
        syncNotificationPopupTheme(mode);
      }
      if (next.language !== before.language || next.themeMode !== before.themeMode) {
        webBrowser?.syncPopupChromeSettings();
      }
      if (
        next.browserUse.enabled !== before.browserUse.enabled ||
        next.browserUse.mode !== before.browserUse.mode ||
        next.browserUse.warmStart !== before.browserUse.warmStart
      ) {
        browser?.clearMissingExecutable();
      }
      if (
        next.claudeCliPath !== before.claudeCliPath ||
        next.dshCliPath !== before.dshCliPath ||
        next.dshSourceDir !== before.dshSourceDir ||
        next.piCliPath !== before.piCliPath
      ) {
        emitMetadataInvalidated('settings-changed');
      }
      if (next.antigravityCliPath !== before.antigravityCliPath) {
        invalidateAntigravityCliPresence();
        invalidateAntigravityCatalogProbe();
        emitMetadataInvalidated('settings-changed');
        agyPool.configure({ rootDir: agyRoot, cliPath: next.antigravityCliPath });
        sessions?.clearAntigravityRuntimeModels();
        remote?.clearAntigravityCatalogCache();
        pushAgyPoolGlobalInvalidation?.();
      }
      domainBus.emit({ type: 'settings.changed', next, before });
    });
    domainBus.on('settings.changed', ({ next }) => {
      // 共享宿主 MCP 热对账（P0-2 / 审查 P1-3）：
      //  1) 立即同步 Router 与活跃会话（OpenCode 实时同步权限；DSH 经 `csMcp/syncSession` 全量热同步，免重启宿主）；
      //  2) 仅当结构化连接参数或界面语言变化时在空闲边界重启 opencodeHost（启动期间变更入队待 ready 冲刷）。
      sessions?.syncMcpSessions();
      const nextKey = opencodeMcpStructuralKey(next, currentBuiltinServerNames());
      if (opencodeMcpSync.setDesiredKey(nextKey)) {
        triggerIdleOpencodeMcpRestart('restarting idle opencode host after MCP structural change');
      }
    });
    seedRemoteInitialQueues(remote, settings, sessions.outboxSnapshot());
    antigravityWarmup.onStatusChange((status) => {
      domainBus.emit({ type: 'antigravity.warmupUpdated', status });
    });
    domainBus.on('session.eventsBatch', ({ batch }) => {
      for (const env of batch) {
        const ev = env.event;
        if (ev.type !== 'turn.ended') continue;
        const meta = sessions?.metaOf(env.sessionId);
        if (!meta || !antigravityAccountPoolSupported(meta.engine)) continue;
        const usedSlot = meta.antigravityAccountSlot ?? 1;
        agyPool.markSlotDirty(usedSlot);
        if (
          ev.stopReason !== 'error' &&
          ev.stopReason !== 'cancelled' &&
          ev.stopReason !== 'interrupted' &&
          ev.userStopped !== true
        ) {
          antigravityWarmup.noteSlotModelUsed(usedSlot, ev.resolvedModel ?? meta.modelId);
        }
      }
    });
    remoteRacePushCoalescer?.dispose();
    remoteRacePushCoalescer = new RaceViewPushCoalescer({
      onFlush: (raceId, event) => {
        const group = race?.get(raceId);
        if (!group || !sessions || !race) {
          domainBus.emit({ type: 'race.updated', raceId, event });
          return;
        }
        const head = race.nextRemoteViewHead(raceId, group.revision ?? 0);
        const projected = race.remoteViewModel(raceId, { head });
        if (!projected) {
          domainBus.emit({ type: 'race.updated', raceId, event });
          return;
        }
        domainBus.emit({
          type: 'race.updated',
          raceId,
          event,
          wirePayload: {
            raceId,
            event,
            producerEpoch: projected.producerEpoch,
            seq: projected.seq,
            revision: projected.revision,
            viewModel: projected.viewModel,
            race: projected,
          },
        });
      },
    });
    race.setRemoteEmitter((raceId, event) => {
      remoteRacePushCoalescer?.schedule(raceId, event, event.type === 'race.sync');
    });
    const forwardExternalToolEnvelope = (envelope: EngineEventEnvelope): void => {
      if (sessions) {
        sessions.emitExternalEnvelope(envelope);
        return;
      }
      domainBus.emit({ type: 'session.eventsBatch', batch: [envelope] });
    };
    browser.setExternalEmitter(forwardExternalToolEnvelope);
    computer.setExternalEmitter(forwardExternalToolEnvelope);
    notificationCenter().setOnChanged((items) => domainBus.emit({ type: 'notification.updated', items }));
    cron.onChanged(() => domainBus.emit({ type: 'cron.changed' }));
    cron.onRunsChanged(() => domainBus.emit({ type: 'cron.runsChanged' }));
    try {
      registerRemoteIpc(remote, settings);
    } catch (err) {
      // 半注册残留只留痕不重试（重复 ipcMain.handle 会抛）；桌面启动链继续。
      log.error('remote.init', 'registerRemoteIpc failed; remote IPC may be partially registered', undefined, err);
    }
    if (!isHarness) {
      cron.start();
      antigravityWarmup.start();
    }
    // 非工作日日历（法定节假日 + 调休补班）— 计费口径的输入，必须在任何
    // 费用估算之前注入：先同步读缓存（零网络），网络刷新在下面 20s 批次里。
    setHolidayCalendar(loadHolidayCalendar(join(app.getPath('userData'), 'holiday-cn.json')));
    registerIpc(
      sessions, directUsage, settings, cron, opencodeHost, dshCatalog, terminal, race,
      browser, computer, skillService, pet, webBrowser,
      // 排队引擎 CLI 升级的终态 → 渲染层（排队期用户可能已离开设置页，
      // 不能只靠他回来重拉；主窗销毁/未创建时静默丢弃）。
      (outcome) => {
        invalidateEngineSettingsCatalog({ engines: [outcome.engine], invalidateConfigSnap: true });
        if (antigravityAccountPoolSupported(outcome.engine)) {
          invalidateAntigravityCliPresence();
          invalidateAntigravityCatalogProbe();
          sessions?.clearAntigravityRuntimeModels();
          remote?.clearAntigravityCatalogCache();
          pushAgyPoolGlobalInvalidation?.();
        }
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.engineCliUpdateDone, outcome);
      },
      // 升级实时进度（阶段 / 字节 / 速度 / ETA）：主进程已节流，这里只负责送到窗口。
      (progress) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.engineCliUpdateProgress, progress);
      },
      // 应用服务层实例（与 initRemoteSafely 是同一个）：settingsSet 与手机
      // settings.update 走同一份业务实现。
      application,
      relaunchApp,
      xagent,
      domainBus,
      (fn) => {
        quitFlushers.push(fn);
      },
    );
    // 自定义协议 handler 需在 ready 后安装（scheme 权限已在启动阶段注册）。
    installPreviewProtocol();
    const staleSidechatCleanup = cleanupStaleSidechats({
      listSessions: () => sessions!.list(),
      deleteSession: (id, opts) => application.sessionLifecycle.delete(id, opts),
      onError: (id, err) => {
        log.warn(
          'app.startup',
          'stale sidechat cleanup failed',
          { sessionId: id },
          err instanceof Error ? err : undefined,
        );
      },
    });

    createWindow(settings.get());
    devHarness?.markStartup('mainWindowCreatedAt');
    const focusQuitApp = (): void => {
      if (process.platform === 'darwin') app.focus({ steal: true });
      else if (process.platform === 'win32') app.focus();
    };
    quitCopy = buildQuitDialogCopy();
    quitConfirmation = new QuitConfirmation({
      copy: quitCopy,
      inspect: () => {
        const manager = sessions;
        const snapshot = inspectQuitWork({
          activeSessionCount: manager
            ? manager.list().filter((session) => manager.hasPendingWork(session.id, true)).length
            : 0,
          races: race?.list() ?? [],
          runningCronCount: cron?.runningCount() ?? 0,
          runningCliUpdateCount: engineCliUpdateRunning().length,
          queuedCliUpdateCount: engineCliUpdateQueued().length,
          queuedMessageCount: countQueuedMessages(manager ? manager.outboxSnapshot() : loadOutbox()),
          tasks: cron?.list() ?? [],
        });
        log.info('app.shutdown', 'quit inspection', {
          activeTasks: snapshot.activeTasks,
          scheduledTasks: snapshot.scheduledTasks,
        });
        return snapshot;
      },
      show: (options) => {
        const parent = prepareQuitDialogParent(mainWindow, focusQuitApp);
        return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
      },
      focus: () => {
        prepareQuitDialogParent(mainWindow, focusQuitApp);
      },
      ...(process.platform === 'win32'
        ? { icon: nativeImage.createFromPath(appIconPath()) }
        : {}),
      onError: (phase, error) => log.warn('app.shutdown', `quit ${phase} failed`, undefined, error),
    });
    if (!isHarness) ensureTray();
    applyAppMenu(settings.get().language);
    // 等渲染层 did-finish-load 再启动 remote：target/preload 均就绪，
    // 远端 send 的 user.echo 不会落在加载窗口。
    mainWindow?.webContents.once('did-finish-load', () => {
      devHarness?.markStartup('didFinishLoadAt');
      try {
        if (!isHarness || harnessWithRemoteFlag()) remote?.start();
      } catch (err) {
        // 远程启动失败不阻断渲染层加载与后续窗口逻辑（监听器本身已在加载后触发）。
        log.error('remote.init', 'remote start failed', undefined, err);
      }
    });
    // shadow-git 启动维护（延迟 20s 避开启动竞争）：只清陈旧 tmp 垃圾，
    // 不删整个仓库；到期（>7 天）安全 gc，失败只留痕不阻断。
    setTimeout(() => {
      if (isHarness) return;
      void sessions
        ?.shadowMaintenance('startup', { skipIfBusy: true })
        .then((r) => {
          if (r.clean.removedRepos > 0 || r.clean.removedTmpPacks > 0 || r.gc) {
            log.info('app.startup', 'shadow-git maintenance done', { clean: r.clean, gc: r.gc ?? undefined });
          }
        })
        .catch((err) => log.warn('app.startup', 'shadow-git maintenance failed', undefined, err));
      // 费率表刷新（延迟 20s 避开启动竞争，与 shadow 维护同批）：拉 models.dev
      // 开放费率源补充/覆盖内置 USD 条目（国内 CNY 原价条目不受覆盖）；
      // 7 天节流 + 网络不可达静默降级内置表，失败不阻塞。
      void refreshModelPricing(join(app.getPath('userData'), 'model-pricing.json'));
      // 非工作日日历刷新（同批、同思路）：拉国务院通知的开放镜像补当年与次年；
      // 7 天节流 + 取不到就沿用缓存/周末规则降级，绝不阻塞也不影响任何估算。
      void refreshHolidayCalendar(join(app.getPath('userData'), 'holiday-cn.json')).then(() => {
        setHolidayCalendar(holidayCalendar());
      });
      // 残留自动 stash 扫描（只读，同批）：上次合流若崩在 push 与 apply 之间，
      // 用户未提交改动只在 stash 里、无任何提示 —— 启动期如实点名并给恢复指引。
      void sessions?.sweepStashResidues().catch((err) => log.warn('app.startup', 'stash residue sweep failed', undefined, err));
      // 孤儿隔离检出扫描（只读，同批）：台账丢失/会话删除后残留的检出目录经通知
      // 中心逐条点名（契约 367），绝不自动删 —— 原始分支仍保留在源仓库。
      // 先等启动期一次性 sidechat 分支清扫完再扫孤儿，避免把刚退出的分支 worktree 误报为孤儿。
      void staleSidechatCleanup
        .then(() => sessions?.sweepOrphanedCheckouts())
        .catch((err) => log.warn('app.startup', 'orphan checkout sweep failed', undefined, err));
    }, 20_000).unref();
    log.info('app.startup', 'app ready', { isDev, singleInstance: !isDev });

    app.on('activate', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        showMainWindow();
      } else if (BrowserWindow.getAllWindows().length === 0) {
        createWindow(settings.get());
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Anti-orphan: every engine child dies with the app. 时序由可测试的 QuitFlow 统一管理。
  const flow = new QuitFlow({
    hasSessions: () => sessions !== undefined,
    confirm: () => {
      log.info('app.shutdown', 'quit requested; inspecting active work');
      return quitConfirmation?.confirm();
    },
    disposeConfirmation: () => quitConfirmation?.dispose(),
    setQuitting: () => {
      quitting = true;
      beginDarwinRegistryWatchdogShutdown();
    },
    cleanup: () => {
      log.info('app.shutdown', 'before-quit: disposing services', { isDev });
      // 必须在任何 host.stop()/adapter.dispose() 之前盖章：dsh/opencode 的共享宿主
      // stop 与 Pi 的 dispose 会把 status 改成 error/closed 并盖 completedAt，等重启
      // 时再按 wasActive 推断就会落进「待处理/最近完成」而不是总控台「被打断」列。
      const markInterrupted = sessions ? markInterruptedOnQuit(sessions) : Promise.resolve(0);
      void markInterrupted
        .then((count) => {
          if (count > 0) log.info('app.shutdown', 'interrupted sessions marked', { count });
        })
        .catch((err) => log.warn('app.shutdown', 'mark interrupted sessions failed', undefined, err));
      const remoteDispose = remote?.disposeAsync() ?? Promise.resolve();
      remoteRacePushCoalescer?.dispose();
      specDistill?.dispose();
      race?.dispose();
      cron?.stop();
      disposeAntigravityWarmupService();
      unsubAgyPool?.();
      unsubAgyPool = undefined;
      unsubNativeTheme?.();
      unsubNativeTheme = undefined;
      opencodeWatcher?.dispose();
      opencodeHost?.stop();
      kapHost?.stop();
      dshHost?.stop();
      terminal?.disposeAll();
      void browser?.stop();
      void computer?.stop();
      const agentsStop = agentsProvider?.stop();
      const xagentDispose = xagent?.dispose();
      const sessionsProviderStop = sessionsProvider?.stop();
      const terminalProviderStop = terminalProvider?.stop();
      const sessionLinkStop = sessionLink?.stop();
      const gatewayStop = builtinMcpGateway?.close();
      webBrowser?.dispose();
      const harnessStop = devHarness?.close();
      devHarness = undefined;
      mainPerfMonitor?.stop();
      mainPerfMonitor = undefined;
      for (const dispose of disposeMetadataInvalidators) dispose();
      disposeMetadataInvalidators = [];
      const flushTasks = quitFlushers.splice(0).map((fn) => fn());
      setCliVersionProbeScheduler(null);
      getDeviceMonitor().dispose();
      disposeManagedRuntime();
      const settleBatch = async (values: unknown[]): Promise<void> => {
        const results = await Promise.allSettled(values);
        if (!isHarness) return;
        const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length > 0) throw new AggregateError(errors, 'Harness cleanup failed');
      };
      return {
        detached: () =>
          Promise.allSettled([markInterrupted, sessions!.disposeAll(), ...flushTasks]).then(() =>
            Promise.allSettled([flushManagedChildRegistry(), stopDarwinRegistryWatchdogAsync(), flushLogsAsync()]).finally(() => {
              flushLogsSync({ emergencyExit: true });
            }),
          ),
        awaited: async () => {
          terminalRead?.dispose();
          const failures: unknown[] = [];
          for (const batch of [
            [
              markInterrupted,
              remoteDispose,
              agentsStop,
              xagentDispose,
              sessionsProviderStop,
              terminalProviderStop,
              sessionLinkStop,
              gatewayStop,
              harnessStop,
              sessions!.disposeAll(),
              browser?.stop(),
              computer?.stop(),
              ...flushTasks,
            ],
            [flushManagedChildRegistry(), stopDarwinRegistryWatchdogAsync()],
          ]) {
            try {
              await settleBatch(batch);
            } catch (error) {
              failures.push(error);
            }
          }
          await flushLogsAsync();
          flushLogsSync({ emergencyExit: true });
          if (failures.length > 0) throw new AggregateError(failures, 'Harness cleanup failed');
        },
      };
    },
    isDev: () => isDev,
    cleanupTimeoutMs: isHarness ? 30_000 : undefined,
    osSessionEnding: () => osSessionEnding,
    requestQuit: () => app.quit(),
    restoreWindow: () => {
      log.info('app.shutdown', 'quit cancelled');
      // 窗口已毁则重建；若在退出确认前已处于隐藏态（macOS 红灯 hide-window / Windows 缩到托盘），
      // 取消退出时保持隐藏，不强行弹出打扰用户。
      if (!mainWindow || mainWindow.isDestroyed()) {
        if (settingsStore) createWindow(settingsStore.get());
        else log.error('app.shutdown', 'quit cancelled without settings to restore the main window');
        return;
      }
      if (mainWindow.isVisible()) showMainWindow();
    },
    warn: (message) => log.warn('app.shutdown', message),
    error: (message, error) => log.error('app.shutdown', message, undefined, error),
  });
  quitFlow = flow;
  app.on('before-quit', (event) => flow.beforeQuit(event));
  app.on('will-quit', () => {
    stopDarwinRegistryWatchdog();
    flushLogsSync({ emergencyExit: true });
  });
  // POSIX 外部 SIGTERM/SIGINT（systemd scope stop / 桌面注销 / Ctrl+C / 系统管理终止）：
  // 跳过交互退出确认弹窗，直接进入优雅清理并落盘 interrupted 标记，避免弹窗卡死直至 systemd 90s SIGKILL。
  // 启动前先挂一次覆盖早期信号，并在 app.whenReady() 后由 rebindAfterReady() 夺回被 Chromium 覆盖的 sigaction。
  posixSignals = installPosixTerminationSignals({
    onSignal: (signal) => {
      log.info('app.shutdown', 'external signal received; bypassing quit confirmation', { signal });
      osSessionEnding = true;
      beginDarwinRegistryWatchdogShutdown();
      app.quit();
    },
    onDuplicate: (signal) => {
      log.info('app.shutdown', 'duplicate external signal ignored while shutting down', { signal });
    },
  });
}
