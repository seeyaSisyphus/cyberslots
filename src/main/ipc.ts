/**
 * IPC registration — thin, typed glue between channels and SessionManager
 * / SettingsStore. No business logic lives here.
 */

import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from 'electron';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DialogDirKey, rememberDirFrom, withRememberedDir } from './dialogDir';
import { clearUpgradeMarker, readUpgradeMarker, reconcileUpgradeMarker } from './engine/upgradeMarker';
import { openPreviewExternal, publishPreview, releasePreview, savePreviewAs } from './preview/PreviewProtocol';

import type { AnswerPermissionRequest, FsCreateKind, FsReplaceRequest, FsSearchRequest, HtmlPreviewPublishRequest, OpenTarget, OutboxEnqueueRequest, SessionCreateRequest, SessionPromptRequest, SessionRaceResultPatchRequest, SessionSearchRequest, SessionWorkspaceUpdateRequest, SkillConflictAction, SkillProposalSaveFailureCode, SkillProposalSaveRequest, SkillProposalSaveResult, SkillProposalStatusRequest, SkillProposalStatusResult, SlashListRequest, TrustCheckRequest, TrustConfirmRequest, WorktreeInspectRequest, WorktreeMergeFinalizeRequest, WorktreeMigrateRequest, WorkspaceCreateRequest } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import { isErrorToolResultText, validateProposal } from '@shared/skillProposal';
import type { AppSettings, CronRailDecision, CronTask, EngineCliUpdateProgress, EngineCliUpdateResult, EngineConfigsSnapshot, EngineId, EngineSwitchOptions, GoalControlAction, PermissionMode, QueuedMessage, SkillTargetId, TurnUsageCostRequest, UsageStatsQuery, WindowAppearance } from '@shared/types';
import type { DirectUsageRecorder } from './usage/directUsage';
import type { RaceAdoptStrategy, RaceCreateRequest, RaceRole, RaceRoleConfig } from '@shared/race';
import type { SessionManager } from './engine/SessionManager';
import type { BrowserService } from './browser/BrowserService';
import type { ComputerService } from './computer/ComputerService';
import type { SkillService } from './extension/skillService';
import { normalizeExpectedHash, skillProposalStatuses } from './extension/skillProposalStatus';
import type { PetWindow } from './pet/PetWindow';
import { importEngineMcpConfig } from './extension/mcpImport';
import { testMcpServer } from './extension/mcpTest';
import { exportSessionToMarkdown } from './engine/sessionExport';
import { exportSessionLogBundle } from './engine/sessionLogExport';
import type { SettingsStore } from './config/settings';
import type { CronService } from './cron/CronService';
import { actCronRail, attachCronRail } from './cron/rail';
import type { OpencodeServerHost } from './engine/opencode/OpencodeServerHost';
import type { DshCatalogService } from './engine/dsh/DshCatalog';
import type { XAgentService } from './xagent/XAgentService';
import type { TerminalService } from './terminal/TerminalService';
import type { RaceManager } from './race/RaceManager';
import { registerWebBrowserIpc, type WebBrowserService } from './webbrowser/WebBrowserService';
import { registerExternalCaptureIpc } from './webbrowser/externalCapture';
import { readEngineConfigs } from './config/engineConfigs';
import { warmPiCatalog, piCatalogSnapshotFromProbe } from './engine/pi/piCatalogProbe';
import { warmQoderCatalog, qoderCatalogSnapshotFromProbe } from './engine/qoder/qoderCatalogProbe';
import { warmAntigravityCatalog, antigravityCatalogSnapshotFromProbe } from './engine/antigravity/antigravityCatalogProbe';
import { antigravityAccountPool } from './providers/antigravity/accountPool';
import { getAntigravityWarmupService } from './engine/antigravity/antigravityWarmup';
import { isAntigravityAccountSlot, type AntigravityAccountSlotId } from '@shared/antigravity';
import { probeClaudeSkillProposals } from './engine/claude/claudeSkillProposalProbe';
import { computeAllEngineCliPlans, cancelEngineCliUpdate, engineCliUpdateQueued, engineCliUpdateRunning, flushQueuedEngineCliUpdate, runEngineCliUpdate, setEngineCliUpdateOutcomeListener, setEngineCliUpdateProgressListener } from './engine/engineCliUpdate';
import { engineCliReadingFromSnapshot, engineCliReadingsFromSnapshot } from './engine/engineCliReadings';
import { invalidateFailedCliVersionProbes } from './engine/cliVersionProbe';
import { inspectDataDir, migrateDataDir, scheduleOldDataDirRemoval, setDataDir } from './config/dataDir';
import { isRaceActive } from '@shared/race';
import { imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type { SettingsWritePatch } from '@shared/remote';
import { createApplicationServices, type ApplicationServices } from './composition/application';
import { invalidateStorageUsage, scanStorageUsage } from './storage/storageUsage';
import { fetchOmpCatalogCached } from './engine/ompShared/resolveOmp';
import { applyWindowTheme } from './windowTheme';
import { clampZoom, setZoomFactor } from './windowState';
import { loginItemStatus, setLoginItemEnabled } from './platform/autostart';
import { contextMenuLabel, disableContextMenu, enableContextMenu, getContextMenuStatus } from './platform/contextMenu';
import { copyEntry, createEntry, deleteEntry, detectOpeners, gitBaseContent, gitStatusWithIgnored, importPaths, isDirectory, listTree, moveEntry, openIn, pathExists, readFilePreview, renameEntry, resolveSessionWorkspaceFile, saveTempAttachment, searchWorkspaceText, writeFileChecked } from './fs/fsService';
import { replaceWorkspaceText } from './fs/fsReplace';
import { clearWatcher, initFileWatcher, setWatchedFiles } from './fs/fileWatcher';
import { compatAudit } from './engine/compatAudit';
import { inlineImageDataUrl, inlineImageMime } from './engine/attachments';
import { listSlashItems } from './slash/slashService';
import { trustService } from './trust/trustService';
import { worktreeService } from './worktree/WorktreeService';
import { getProviderQuotas } from './usage/providerQuota';
import { effectivePricingTable, pricingRefreshStatus, refreshModelPricing, setHolidayCalendar, setPricingExcluded, setUserPricing } from './usage/pricing';
import { holidayCalendar, holidayCalendarStatus, refreshHolidayCalendar } from './usage/holidayCalendar';
import { queryOmpQuota } from './usage/ompQuota';
import { generateTitle } from './titleGen';
import { explainScript } from './scriptExplain';
import { L } from './i18n';
import { notificationCenter } from './notify/NotificationCenter';
import { log, logDir, writeRendererLogs, setLogRetentionDays, sweepOldShards } from './log/logger';
import type { OutboxMoveDirection } from './outbox';
import { listDirs, listRoots, listStart } from './fs/browse';
import { handleIpc as handle, summarizeIpcArgs } from './util/ipcHandle';

// 本文件 180+ 个 handler 统一走主进程唯一包装（见 util/ipcHandle.ts）；别名保持既有调用点不变。

/** engineConfigsGet 的短 TTL 结果缓存 — 配置读取 + CLI 版本探测改走异步
 *  spawn（见 readEngineConfigs），主进程事件循环不再被 spawnSync 占住。 */
let engineConfigsCache: { at: number; key: string; snap: EngineConfigsSnapshot } | null = null;
let engineConfigsLoading: Promise<EngineConfigsSnapshot> | null = null;
let engineConfigsLoadingKey = '';
/** 缓存代数：升级尝试后作废时 ++，作废前发出的读取不得再写回（哪怕它后来才落定）。 */
let engineConfigsGen = 0;
const ENGINE_CONFIGS_CACHE_TTL = 10_000;

/**
 * 作废 engineConfigs 快照缓存 —— **连在途读取一起去重**。
 *
 * 只把 `engineConfigsCache` 置 null 不够：升级期间可能已有一个非 force 的读取挂在
 * `engineConfigsLoading` 上（替换窗口里探到「未安装」），升级收尾后的首屏会 join
 * 到它并拿到瞬态快照。故同时清在途账本并用代数拒绝迟到的写回。
 */
function invalidateEngineConfigsSnapshot(): void {
  engineConfigsGen++;
  engineConfigsCache = null;
  engineConfigsLoading = null;
  engineConfigsLoadingKey = '';
}

/** 快照 → 单引擎计划读数（版本 + 安装态）的映射在
 *  `engine/engineCliReadings`（唯一映射点，含各引擎 installed 口径说明）。
 *  这里只消费：**只取 version 会丢掉「装没装」**，计划层就只能靠版本号猜。 */

function readEngineConfigsCached(
  force: boolean,
  opts: { claudeCliPath?: string; dshCliPath?: string; dshSourceDir?: string; piCliPath?: string; qoderCliPath?: string; antigravityCliPath?: string },
): Promise<EngineConfigsSnapshot> {
  // 缓存键覆盖所有影响探测结果的设置项，改路径后下一次读取自动失效。
  const key = `${opts.claudeCliPath ?? ''}|${opts.dshCliPath ?? ''}|${opts.dshSourceDir ?? ''}|${opts.piCliPath ?? ''}|${opts.qoderCliPath ?? ''}|${opts.antigravityCliPath ?? ''}`;
  const now = Date.now();
  if (
    !force &&
    engineConfigsCache &&
    engineConfigsCache.key === key &&
    now - engineConfigsCache.at < ENGINE_CONFIGS_CACHE_TTL
  ) {
    return Promise.resolve(engineConfigsCache.snap);
  }
  // 并发读取（含 force）汇合到同一次在途读取；force 只绕过上面的 10s 结果缓存。
  // 升级收尾的 invalidate 会清掉在途账本，所以这里 join 到的必是作废后新起的读取。
  if (engineConfigsLoading && engineConfigsLoadingKey === key) {
    return engineConfigsLoading;
  }
  const gen = engineConfigsGen;
  const loaded = readEngineConfigs(opts).then((snap) => {
    // 读取期间被作废（升级收尾）→ 结果只回给调用方，不得写回缓存。
    if (gen === engineConfigsGen) engineConfigsCache = { at: Date.now(), key, snap };
    return snap;
  });
  engineConfigsLoading = loaded;
  engineConfigsLoadingKey = key;
  return loaded.finally(() => {
    if (engineConfigsLoading === loaded) {
      engineConfigsLoading = null;
      engineConfigsLoadingKey = '';
    }
  });
}

/** 技能提案保存的结构化失败（主进程不向 IPC 抛异常）。 */
function saveProposalFailure(code: SkillProposalSaveFailureCode, error: string): SkillProposalSaveResult {
  return { ok: false, code, error };
}

/** tool_result 正文的错误前缀判据（防御性兜底）。
 *  Claude 的 tool_result 已由适配器按 `is_error` 映射成 `status: failed`，
 *  这里再挡一层「status 仍是 completed 但正文明显是错误」的历史/异形数据；
 *  判据本体收口在 @shared/skillProposal（与远程 RPC 共用，契约 202）。 */

export function registerIpc(
  sessions: SessionManager,
  directUsage: DirectUsageRecorder,
  settings: SettingsStore,
  cron: CronService,
  opencodeHost: OpencodeServerHost,
  dshCatalog: DshCatalogService,
  terminal: TerminalService,
  race: RaceManager,
  browser: BrowserService,
  computer: ComputerService,
  skillService: SkillService,
  pet?: PetWindow,
  webBrowser?: WebBrowserService,
  /** 主进程 settings 落库后的统一广播出口（桌面渲染层 + 在线手机端）。
   *
   *  为什么必须有：桌面 `IPC.settingsSet` 与手机 RPC `settings.update` 是两条独立写入
   *  路径，但**共享同一个 settings.json 真源**。若桌面写入不广播，手机端会一直拿着旧
   *  快照渲染与回写——典型后果是用户在桌面改了识别服务（STT provider），手机端仍按
   *  旧值发起识别，甚至下一次手机改设置时把桌面改动整表覆盖回去。
   *  由 index.ts 注入（remote 服务在 registerIpc 之后创建，无法直接依赖）。
   *
   *  `before` 可选：只有 `settingsSet` 传（模型展示黑名单的派生投影副作用要做
   *  before/after 判定）。workspace.* / sessionWorkspaceUpdate 四条路径不传 ——
   *  它们不改黑名单，跳过副作用是**正确**行为（且此刻 `settings.get()` 已返回 next，
   *  也补不回 before）。 */
  broadcastSettings?: (next: AppSettings, before?: AppSettings) => void,
  /** 引擎 CLI 升级终态出口（推渲染层）：直接升级与排队收口共用同一出口。
   *  升级期间用户可能已切走设置页（组件重挂载），结果必须主动告知而不是
   *  等它回来重拉，否则新实例会永远停在「升级中」。由 index.ts 注入。 */
  onEngineCliUpdateOutcome?: (outcome: EngineCliUpdateResult) => void,
  /** 升级实时进度出口（推渲染层）：阶段 / 字节 / 速度 / ETA。 */
  onEngineCliUpdateProgress?: (progress: EngineCliUpdateProgress) => void,
  /** 应用服务层实例（桌面 IPC 与手机 RPC 共用的唯一业务实现）。
   *
   *  生产入口由 `index.ts` 显式注入同一实例；缺省时走 `composition/application`
   *  的同一工厂（仅供测试/容错构造），**不得**在这里另写一份业务逻辑。 */
  application?: ApplicationServices,
  relaunchApp?: () => void,
  xagent?: XAgentService,
): void {
  // 唯一装配点：缺省时**懒建**。注册期不调用工厂 —— 生产入口恒显式注入，
  // 测试/容错构造则等真正读取某个服务时才落一次，避免注册阶段提前求值副作用。
  let fallbackApplications: ApplicationServices | undefined;
  const fallback = (): ApplicationServices =>
    (fallbackApplications ??= createApplicationServices({
      settings, sessions, cron, race, notifications: notificationCenter(),
    }));
  const apps: ApplicationServices = application ?? {
    get settings() {
      return fallback().settings;
    },
    get sessionLifecycle() {
      return fallback().sessionLifecycle;
    },
  };
  // 内置浏览器（web:* 域，自带 ipcMain.handle 注册；cwdOf 解析会话工程根）。
  if (webBrowser) registerWebBrowserIpc(webBrowser, (id) => sessions.cwdOf(id) ?? '');
  // 外部窗口批注（来源 2 无 CDP 降级形态）：desktopCapturer 枚举 + 整窗截图，无服务依赖。
  registerExternalCaptureIpc();

  // 渲染进程日志批量落盘（send/on，无应答）；日志目录查询与打开。
  ipcMain.on(IPC.logWrite, (_e, entries: Parameters<typeof writeRendererLogs>[0]) => writeRendererLogs(entries));
  handle(IPC.logsDir, () => logDir());
  handle(IPC.logsOpenDir, async () => {
    const err = await shell.openPath(logDir());
    if (err) log.warn('log', 'open log dir failed', { err });
  });

  handle(IPC.sessionCreate, (_e, req: SessionCreateRequest) => sessions.create(req));
  handle(IPC.trustCheck, (_e, req: TrustCheckRequest) => trustService.isTrusted(req.engine, req.cwd));
  handle(IPC.trustConfirm, (_e, req: TrustConfirmRequest) => trustService.confirm(req.engine, req.cwd));
  handle(IPC.sessionList, () => sessions.list().filter((m) => m.derivedKind !== 'xagent'));
  handle(IPC.sessionPrompt, (_e, req: SessionPromptRequest) => {
    xagent?.onParentUserTurn(req.sessionId);
    return sessions.prompt(req.sessionId, req.text, req.attachments, req.effort, req.userMessageId, req.origin, {
      selections: req.selections,
      webDebugCard: req.webDebugCard,
      raceResult: req.raceResult,
      displayText: req.displayText,
    }, req.ack, undefined, req.commandId);
  });
  handle(IPC.sessionCancel, (_e, sessionId: string) => sessions.cancel(sessionId));
  handle(IPC.sessionCancelSubagents, (_e, sessionId: string, subagentIds: string[]) =>
    sessions.cancelSubagents(sessionId, subagentIds),
  );
  handle(IPC.sessionRetryCancel, (_e, sessionId: string) => sessions.cancelAutoRetry(sessionId));
  handle(IPC.sessionWarmUp, (_e, sessionId: string) => sessions.warmUp(sessionId));
  handle(IPC.sessionSetModel, (_e, sessionId: string, modelId: string) =>
    sessions.setModel(sessionId, modelId),
  );
  handle(IPC.sessionTakeover, (_e, sessionId: string) => sessions.takeoverSession(sessionId));
  handle(IPC.sessionReload, (_e, sessionId: string) => sessions.reloadSession(sessionId));
  handle(IPC.sessionAppendNote, (_e, sessionId: string, text: string) => {
    if (typeof text !== 'string' || !text.trim()) throw new Error('invalid note text');
    return sessions.appendSystemText(sessionId, text.slice(0, 600));
  });
  // 「按此计划实施」落标：主进程直写 + 广播回声（桌面此前靠消息全量回写
  // 持久化，渲染层落盘通道已拆除）。
  handle(IPC.sessionMarkPlanImplemented, (_e, sessionId: string, messageId: string) =>
    sessions.markPlanImplemented(sessionId, messageId),
  );
  // Workflow 子代理执行过程：按需读取该 agent 的逐字转录（读盘、尾部窗口、路径校验在
  // SessionManager 内），不随消息投影下发（体量可达 MB 级）。
  handle(IPC.sessionWorkflowTranscript, (_e, sessionId: string, messageId: string, agentId: string) =>
    sessions.workflowAgentTranscript(sessionId, messageId, agentId),
  );
  // 赛马结果卡的交付态翻案（人工放行）：主进程就地改写落库卡 + 广播回声。
  handle(IPC.sessionRaceResultPatch, (_e, req: SessionRaceResultPatchRequest) =>
    sessions.patchRaceResultCard(req),
  );
  handle(IPC.sessionSetSubagentModel, (_e, sessionId: string, engine: EngineId, slug: string, model: string) =>
    sessions.setSubagentModel(sessionId, engine, slug, model),
  );

  handle(IPC.sessionSetEffort, (_e, sessionId: string, effort: string | null) =>
    sessions.setEffort(sessionId, effort),
  );
  handle(IPC.sessionSetMode, (_e, sessionId: string, mode: PermissionMode) =>
    sessions.setMode(sessionId, mode),
  );
  handle(IPC.sessionSetPlanMode, (_e, sessionId: string, active: boolean) =>
    sessions.setPlanMode(sessionId, active),
  );
  handle(IPC.sessionAnswerPermission, (_e, req: AnswerPermissionRequest) => {
    sessions.answerPermission(req.sessionId, req.requestId, req.optionId, req.note);
    notificationCenter().markReadForRequest(req.sessionId, req.requestId);
  });
  handle(IPC.sessionClose, (_e, sessionId: string) => sessions.close(sessionId));
  handle(IPC.sessionRename, (_e, sessionId: string, title: string) =>
    sessions.rename(sessionId, title),
  );
  handle(IPC.sessionDelete, (_e, sessionId: string, opts?: { worktreeForce?: boolean }) =>
    // 级联（通知→定时任务→赛马标记→会话本体）收口在应用服务层，与手机 RPC 同一实现。
    apps.sessionLifecycle.delete(sessionId, opts),
  );
  // worktree 开关可用性预查：工作区按实体目录集逐目录判定，项目按 cwd。
  handle(IPC.worktreeInspect, (_e, req: WorktreeInspectRequest) => {
    const ws = req.workspaceId ? settings.get().workspaces.find((w) => w.id === req.workspaceId) : undefined;
    const folders = ws ? ws.folders : req.cwd ? [req.cwd] : [];
    return worktreeService.inspect(folders);
  });
  handle(IPC.worktreeDeletePrecheck, (_e, sessionId: string) => sessions.worktreeDeletePrecheck(sessionId));
  handle(IPC.worktreeCurrentBranch, (_e, sessionId: string) => sessions.worktreeCurrentBranch(sessionId));
  handle(IPC.worktreeMergePrecheck, (_e, sessionId: string) => sessions.worktreeMergePrecheck(sessionId));
  handle(IPC.worktreeMergeApply, (_e, sessionId: string) => sessions.worktreeMergeApply(sessionId));
  handle(IPC.worktreeMergeAbort, (_e, sessionId: string) => sessions.worktreeMergeAbort(sessionId));
  handle(IPC.worktreeMergeFinalize, (_e, req: WorktreeMergeFinalizeRequest) => sessions.worktreeMergeFinalize(req));
  handle(IPC.worktreePendingSummary, () => sessions.worktreePendingSummary());
  handle(IPC.worktreeQuickCommit, (_e, req: { sessionId: string; title: string }) => sessions.worktreeQuickCommit(req));
  handle(IPC.worktreeMigrate, (_e, req: WorktreeMigrateRequest) => sessions.worktreeMigrate(req));
  // 隔离工作区管理界面（契约 370）：编排（含会话台账反查）在 SessionManager。
  handle(IPC.worktreeManageList, () => sessions.worktreeManageList());
  handle(IPC.worktreeManageRemoveCheckout, (_e, req: { path: string; force?: boolean }) => sessions.worktreeManageRemoveCheckout(req));
  handle(IPC.worktreeManageDeleteBranch, (_e, req: { repoRoot: string; branch: string; force?: boolean }) => sessions.worktreeManageDeleteBranch(req));
  handle(IPC.sessionMessagesGet, (_e, sessionId: string) => sessions.getMessages(sessionId));
  // 跨引擎后台任务台账补拉（`background.tasks` 事件只在变化时下发，切会话/
  // 重连窗口必须能取权威快照）。会话不存在返回 null，与事件投影同形。
  handle(IPC.sessionBackgroundTasks, (_e, sessionId: string) => sessions.backgroundTasksSnapshot(sessionId) ?? null);
  handle(IPC.sessionSearch, (_e, req: SessionSearchRequest) => sessions.search(req));
  handle(IPC.sessionExport, async (e, sessionId: string) => {
    const meta = sessions.list().find((m) => m.id === sessionId);
    if (!meta) throw new Error('Session not found');
    return exportSessionToMarkdown(BrowserWindow.fromWebContents(e.sender) ?? undefined, meta, sessions.getMessages(sessionId));
  });
  handle(IPC.sessionExportLogs, async (e, sessionId: string) => {
    const meta = sessions.list().find((m) => m.id === sessionId);
    if (!meta) throw new Error('Session not found');
    return exportSessionLogBundle(
      BrowserWindow.fromWebContents(e.sender) ?? undefined,
      meta,
      sessions.getMessages(sessionId),
      settings.get(),
      // 运行期 wire 采集（默认关）：开启过才有；一并带走，省一次「请再导出引擎帧」往返。
      sessions.exportRuntimeWireCapture(sessionId, 'session-log-export'),
    );
  });
  // 远程队列操作回执：渲染层应用 remote.enqueue/steer/remove/move 后落定 RPC 应答。
  handle(IPC.remoteQueueOpAck, (_e, opId: string, ok: boolean) => sessions.ackRemoteQueueOp(opId, ok));
  // fork / 切引擎产出新会话时挂「定时任务去向」rail：源会话有绑定任务才挂，
  // 候选是当时的任务 id 快照（原地换引擎同 id、sidechat 临时分支都不挂）。
  handle(IPC.sessionFork, async (_e, sessionId: string, opts?: { sidechat?: boolean }) => {
    const meta = await sessions.fork(sessionId, opts);
    return attachCronRail(sessions, cron, meta, sessionId);
  });
  // 切引擎预检：纯测量（不建会话/不建 worktree），双端据此决定是否弹决策框。
  handle(IPC.sessionEngineSwitchPlan, (_e, sessionId: string, engine: EngineId, opts?: EngineSwitchOptions) =>
    sessions.planEngineSwitch(sessionId, engine, opts),
  );
  handle(IPC.sessionForkEngine, async (_e, sessionId: string, engine: EngineId, opts?: EngineSwitchOptions) => {
    const meta = await sessions.forkToEngine(sessionId, engine, opts);
    return attachCronRail(sessions, cron, meta, sessionId);
  });
  handle(IPC.sessionCompact, (_e, sessionId: string) => sessions.compact(sessionId));
  handle(IPC.sessionContinue, (_e, sessionId: string) => sessions.continueTurn(sessionId));
  handle(IPC.sessionShadowRefusal, (_e, sessionId: string) => sessions.shadowRefusalFor(sessionId));
  handle(IPC.sessionChangesList, (_e, sessionId: string) => sessions.changesList(sessionId));
  handle(IPC.sessionChangesDiff, (_e, sessionId: string, path: string) =>
    sessions.changesDiff(sessionId, path),
  );
  handle(IPC.sessionChangesRevert, (_e, sessionId: string, path?: string, force?: boolean) =>
    sessions.changesRevert(sessionId, path, force),
  );
  handle(IPC.sessionChangesAccept, (_e, sessionId: string, path?: string) =>
    sessions.changesAccept(sessionId, path),
  );
  handle(IPC.sessionChangesRevertSafety, (_e, sessionId: string) => sessions.changesRevertSafety(sessionId));
  handle(IPC.sessionChangesUndoRevert, (_e, sessionId: string) => sessions.changesUndoRevert(sessionId));
  handle(IPC.sessionUndoPreview, (_e, sessionId: string, messageId: string) =>
    sessions.undoPreview(sessionId, messageId),
  );
  handle(IPC.sessionMessageExists, (_e, sessionId: string, messageId: string) =>
    sessions.messageExists(sessionId, messageId),
  );
  handle(IPC.sessionUndo, (_e, sessionId: string, messageId: string) =>
    sessions.undoToMessage(sessionId, messageId),
  );
  handle(IPC.sessionSteer, (_e, sessionId: string, text: string, attachments?: string[], messageId?: string, displayText?: string) => {
    xagent?.onParentUserTurn(sessionId);
    return sessions.steer(sessionId, text, attachments, messageId, displayText);
  });
  // 引导中撤回：只撤「已受理、尚未消费」的 steer；'consumed' 如实返回给渲染层
  // 提示「已进入当前回合，无法撤回」（不静默删除队列项）。
  handle(IPC.sessionCancelSteer, (_e, sessionId: string, messageId: string) =>
    sessions.cancelSteer(sessionId, messageId),
  );
  handle(IPC.sessionGoalSet, (_e, sessionId: string, objective: string, attachments?: string[], userMessageId?: string) =>
    sessions.setGoal(sessionId, objective, attachments, userMessageId),
  );
  handle(IPC.sessionGoalControl, (_e, sessionId: string, action: GoalControlAction) =>
    sessions.controlGoal(sessionId, action),
  );
  handle(IPC.sessionSetSwarm, (_e, sessionId: string, active: boolean) =>
    sessions.setSwarm(sessionId, active),
  );
  handle(IPC.sessionSetTower, (_e, sessionId: string, active: boolean, base?: string) =>
    sessions.setTower(sessionId, active, base),
  );
  handle(IPC.sessionTowerSnapshot, (_e, sessionId: string) => {
    // 补拉快照的同时补发一次在跑成员数（F4）：`tower.members` 只在计数变化时推送，
    // 渲染层重载后内存已清空 —— 不补发则「N 在跑」显示 0，而手机端（runtime 回落）
    // 显示正确，双端口径分裂。补发走同一事件通道，渲染层归约零分叉。
    sessions.pushTowerMemberCount(sessionId);
    return sessions.refreshTowerSnapshot(sessionId);
  });
  // 塔基准分支候选（开塔弹层下拉）。只读、无副作用 —— 刻意**不** ensureRuntime：
  // 弹层要在用户点开关之前就摆出候选，此时引擎可能还没起。
  handle(IPC.sessionTowerBranches, (_e, sessionId: string) =>
    sessions.towerBranchesFor(sessionId),
  );
  // 当前对话实例的塔收件箱（只读投影）。同样刻意**不** ensureRuntime：
  // 纯读盘，用户点开收件箱时引擎可能还没起。**绝不标已读**（见 shared/types 的红线）。
  handle(IPC.sessionTowerInbox, (_e, sessionId: string) => sessions.towerInboxFor(sessionId));
  handle(IPC.sessionMarkRead, (_e, sessionId: string) => {
    sessions.markRead(sessionId);
    // 会话被查看/标记已读 = 关联通知在源头上已消费，通知中心同步回显。
    notificationCenter().markReadForSession(sessionId);
  });
  handle(IPC.sessionSetArchived, (_e, sessionId: string, archived: boolean) =>
    // 归档不删任务：级联顺序（会话→定时任务→归档时通知置已读）收口在应用服务层。
    apps.sessionLifecycle.archive(sessionId, archived),
  );
  handle(IPC.sessionSetPinned, (_e, sessionId: string, pinned: boolean) =>
    sessions.setPinned(sessionId, pinned),
  );
  handle(IPC.sessionSetLocked, (_e, sessionId: string, locked: boolean) =>
    sessions.setLocked(sessionId, locked),
  );
  // 工作区实体的增删改都要广播设置快照：手机端首页按 workspaceId 聚合分组、
  // 创建抽屉列实体，都只认 settings 投影 —— 桌面改完不推，手机端会一直显示
  // 旧名字（或把已删实体当有效分组键），直到下次重启才自愈。
  handle(IPC.workspaceCreate, async (_e, req: WorkspaceCreateRequest) => {
    const before = settings.get();
    const r = await sessions.workspaceCreate(req);
    // 目录集合命中已有实体（reused）时 settings 原样返回：不必推一条等价快照。
    if (r.settings !== before) broadcastSettings?.(r.settings);
    return r;
  });
  handle(IPC.workspaceRename, async (_e, id: string, name: string) => {
    const r = await sessions.workspaceRename(id, name);
    broadcastSettings?.(r.settings);
    return r;
  });
  handle(IPC.workspaceRemove, (_e, id: string) => {
    const next = sessions.workspaceRemove(id);
    broadcastSettings?.(next);
    return next;
  });
  handle(IPC.sessionWorkspaceUpdate, async (_e, req: SessionWorkspaceUpdateRequest) => {
    // 目录集合变更可能新落一个工作区实体（指纹未命中）：与 workspace.* 同口径广播，
    // 手机端首页的分组名与创建抽屉列表当场跟上。
    // 不做「引用变了才推」判定 —— settings.set 恒定返回新对象，那样的判定恒真只是噪音。
    const r = await sessions.sessionWorkspaceUpdate(req);
    broadcastSettings?.(r.settings);
    return r;
  });

  handle(IPC.settingsGet, () => settings.get());
  // 用户费率覆盖/排除注入费率模块（启动初始 + 每次变更）— 估算与设置页表同步生效。
  setUserPricing(settings.get().userPricing);
  setPricingExcluded(settings.get().pricingExcluded);
  handle(IPC.settingsSet, (_e, rawPatch: SettingsWritePatch) => {
    // 公共写入链（权威 before / 增量黑名单归一 / 落库 / 语言·子代理·内置代理·kimi·
    // 费率副作用）收口在应用服务层，与手机 RPC `settings.update` 共用同一实现；
    // 这里只保留桌面专属副作用（萌宠/登录项/缩放/日志保留）与广播，顺序同迁移前。
    const { before, patch, next } = apps.settings.update(rawPatch);
    pet?.applyMode(); // 桌面萌宠显示模式即时生效（off 隐藏 / desktop、overlay 切置顶层级）
    if (patch.openAtLogin !== undefined) setLoginItemEnabled(next.openAtLogin === true);
    // 缩放落地后由 windowState 的 hook 统一通知内置浏览器重算让位（见 setZoomFactor 注释）。
    if (patch.zoomFactor !== undefined) setZoomFactor(next.zoomFactor ?? 1, settings);
    // 日志保留时长变更 → 立即按新阈值清一轮过期分片（启动时那轮按旧值清过）。
    if (patch.logRetentionDays !== undefined) {
      setLogRetentionDays(next.logRetentionDays);
      const swept = sweepOldShards();
      if (swept > 0) log.info('settings', 'log retention changed, swept expired shards', { days: next.logRetentionDays, swept });
    }
    // 跨端下发：与手机 RPC `settings.update` 同口径（那条走 rpcHandler.broadcastSettings）。
    // 两条写入路径共用同一 settings.json 真源，只写不推会让手机端持旧快照渲染与回写。
    // `before` 一并带上：模型展示黑名单的副作用判定要 before/after 对比
    //（不是「键存在」判定），少它就会出现「桌面改了黑名单、手机端选择器不更新」。
    broadcastSettings?.(next, before);
    return next;
  });
  // 数据目录：get 返回本次启动生效目录；set 写指针文件（'' = 恢复默认），
  // 目录不存在由主进程在下次启动时自动创建。
  handle(IPC.dataDirGet, () => app.getPath('userData'));
  handle(IPC.dataDirSet, (_e, path: string) => setDataDir(path));
  // 迁移：inspect 预览目标（路径/非空警告）；migrate-check 前置闸口
  //（运行中会话/赛马/定时任务 → 渲染层提示先停止再迁移，主进程 migrate 同样拒绝）；
  // migrate 复制完全量数据才写指针，进度经 data-dir:migrate-progress 节流推送
  //（含总百分比，窗口已销毁则丢弃）。
  handle(IPC.dataDirInspect, (_e, path: string) => inspectDataDir(path));
  handle(IPC.dataDirMigrateCheck, () => {
    const runningSessions = sessions.list().filter((m) => m.status === 'running' || m.status === 'starting' || m.status === 'awaiting').length;
    const activeRaces = race.list().filter(isRaceActive).length;
    const runningCrons = cron.runningCount();
    return { runningSessions, activeRaces, runningCrons };
  });
  handle(IPC.dataDirMigrate, (e, path: string) => {
    // 双保险：渲染层 migrate-check 通过后用户仍可能抢跑（赛马刚好到点），
    // 主进程再拦一道 —— 复制期间写数据会把半成品落进新目录。
    const running = sessions.list().filter((m) => m.status === 'running' || m.status === 'starting' || m.status === 'awaiting').length;
    const races = race.list().filter(isRaceActive).length;
    const crons = cron.runningCount();
    if (running + races + crons > 0) {
      throw new Error(L('有任务正在进行，请先停止后再迁移', 'Tasks are running; stop them before migrating'));
    }
    return migrateDataDir(path, (p) => {
      if (!e.sender.isDestroyed()) e.sender.send(IPC.dataDirMigrateProgress, p);
    });
  });
  // 删除原目录 = 写待删标记，实际删除延迟到重启后（Chromium 句柄释放）。
  handle(IPC.dataDirRemoveOld, (_e, path: string) => scheduleOldDataDirRemoval(path));
  handle(IPC.appRelaunch, () => {
    if (relaunchApp) {
      relaunchApp();
      return;
    }
    app.relaunch();
    app.quit();
  });
  handle(IPC.appLoginItemGet, () => loginItemStatus());
  handle(IPC.appLoginItemSet, (_e, enabled: boolean) => setLoginItemEnabled(!!enabled));
  // 查询失败（注册表被安全软件拦截 / Linux 配置文件不可读）时 enabled 回退到用户偏好并带
  // queryFailed，渲染层据其提示「状态未知」—— 严禁把未知态谎报成「关」。语言随设置传下去：
  // 生效后端的显示名（Linux 各文件管理器）与菜单文案都要本地化。
  handle(IPC.appContextMenuGet, () =>
    getContextMenuStatus(settings.get().contextMenuEnabled === true, settings.get().language),
  );
  handle(IPC.appContextMenuSet, async (_e, enabled: boolean) => {
    const lang = settings.get().language;
    const res = enabled
      ? await enableContextMenu(contextMenuLabel(lang), lang)
      : await disableContextMenu(lang);
    // 注册/注销成功才落偏好；失败保持原值，由返回的实时状态驱动开关回落。
    if (res.success) settings.set({ contextMenuEnabled: enabled });
    return getContextMenuStatus(enabled, lang);
  });
  handle(IPC.appZoomGet, () => clampZoom(settings.get().zoomFactor));
  // 缩放落地后的内置浏览器重算由 windowState 的 hook 统一负责（见 setZoomFactor 注释）。
  handle(IPC.appZoomSet, (_e, factor: number) => setZoomFactor(factor, settings));
  // 自绘窗口控制（Linux 红绿灯三键，契约 144）：目标窗口 = 调用方 webContents 所在窗口
  // （主窗与内置浏览器弹窗共用同一组通道）。win32/darwin 渲染层不渲染自绘三键，不会调用。
  handle(IPC.windowMinimize, (e) => {
    BrowserWindow.fromWebContents(e.sender)?.minimize();
  });
  handle(IPC.windowToggleMaximize, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handle(IPC.windowClose, (e) => {
    // close() 走窗口既有 close 流程（Windows 托盘拦截 / 其余平台直接关闭），不绕行 destroy。
    BrowserWindow.fromWebContents(e.sender)?.close();
  });
  handle(IPC.windowChromeState, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return { focused: win?.isFocused() ?? true, maximized: win?.isMaximized() ?? false };
  });
  // 存储占用：分类统计带缓存；清理/压缩后失效缓存，前端重扫拿新值。
  handle(IPC.storageUsageGet, (_e, force?: boolean) => scanStorageUsage(!!force));
  handle(IPC.storageShadowClean, async () => {
    const r = await sessions.shadowMaintenance('clean');
    invalidateStorageUsage();
    return r.clean;
  });
  handle(IPC.storageShadowGc, async () => {
    const r = await sessions.shadowMaintenance('gc');
    invalidateStorageUsage();
    return r.gc;
  });
  // AI 生成会话标题 — key 只在主进程使用；失败返回 null 由渲染层回退。
  handle(IPC.titleGenerate, (_e, text: string) => generateTitle(settings.get().titleGen, text, directUsage));
  // AI 解读审批弹窗中的危险脚本/命令用途与风险。
  handle(IPC.scriptExplain, (_e, params: { script: string; title?: string }) =>
    explainScript(settings.get().titleGen, params, directUsage),
  );
  // 用量统计 — 扫描各会话消息文件的 turn_end 统计行按时间桶聚合。
  handle(IPC.usageStats, (_e, query: UsageStatsQuery) => sessions.usageStats(query));
  // 会话顶栏累计费用：与该会话 usageRows 同口径（fork/切引擎历史自然保留）。
  handle(IPC.sessionUsageCost, (_e, sessionId: string) => sessions.sessionUsageCost(sessionId));
  // 单条回答费用：渲染层传 turn_end 快照批量计算（同费率表/归一/错峰口径）。
  handle(IPC.turnUsageCosts, (_e, sessionId: string, turns: TurnUsageCostRequest[]) => sessions.turnUsageCosts(sessionId, turns));
  // 供应商套餐余量/余额 — key 只在主进程使用，结果不含任何密钥。
  // deepseek 余额固定追加 dsh 凭据链探测（dsh 引擎默认启用，dshCredential.ts）。
  handle(IPC.providerQuota, (_e, force?: boolean) => getProviderQuotas(!!force));
  // 当前生效费率表（含来源标记）— 设置页费率管理展示。
  handle(IPC.pricingTable, () => effectivePricingTable());
  // 在线费率表现状与手动刷新：自动刷新只有「启动后台 + 7 天节流」一条路，
  // 用户看到用量页费用 `—` 时无从判断是模型上游无价还是本机缓存旧 ——
  // 故给出状态（更新时刻/在线条目/上次失败）与跳过净流的刷新入口（同节假日日历）。
  handle(IPC.pricingStatus, () => pricingRefreshStatus());
  handle(IPC.pricingRefresh, async () => {
    await refreshModelPricing(join(app.getPath('userData'), 'model-pricing.json'), { force: true });
    return pricingRefreshStatus();
  });
  // 非工作日日历（法定节假日 + 调休补班）— 「非工作日全天谷价」的判定依据。
  // 数据源是第三方开放镜像（非官方 API），拿不到时降级为只认周末；状态查询
  // 必须把降级态透出，刷新入口让用户可手动重试（新年份通知未发布时如此）。
  handle(IPC.holidayCalendarStatus, () => holidayCalendarStatus());
  handle(IPC.holidayCalendarRefresh, async () => {
    await refreshHolidayCalendar(join(app.getPath('userData'), 'holiday-cn.json'), true);
    setHolidayCalendar(holidayCalendar());
    return holidayCalendarStatus();
  });
  // CLI 配置只读快照 — key 从不跨进 renderer（只有 hasKey 标记）。
  // 短 TTL 结果缓存：选择器每次展开都会调这里；版本/auth 探测走异步 spawn，
  // 不会再因 spawnSync 卡住主进程。非显式场景复用缓存；设置页显式「刷新」传 force。
  handle(IPC.engineConfigsGet, (_e, force?: boolean) => {
    const s = settings.get();
    return readEngineConfigsCached(!!force, { claudeCliPath: s.claudeCliPath ?? '', dshCliPath: s.dshCliPath, dshSourceDir: s.dshSourceDir, piCliPath: s.piCliPath, qoderCliPath: s.qoderCliPath, antigravityCliPath: s.antigravityCliPath });
  });
  // Claude ProposeSkills 能力探针（设置页开关用；5min 缓存，force = 重新检测）。
  handle(IPC.claudeSkillProposalsProbe, (_e, force?: boolean) => {
    const s = settings.get();
    return probeClaudeSkillProposals(s.claudeCliPath, !!force, s.engineDefaults?.claude?.modelId);
  });
  // 引擎 CLI 版本检测：current 复用 engineConfigs 快照（10s TTL，选择器高频路径），
  // latest 走 engineCliUpdate 自己的 registry 缓存（10min TTL，force = 显式「检查更新」）。
  // 两条缓存的 TTL 差异是刻意的：版本读数要跟手，registry 查询是外网动作。
  handle(IPC.engineCliVersionsGet, async (_e, force?: boolean) => {
    const s = settings.get();
    // force = 显式「检查更新」/ 升级终态后的重拉：必须绕过 10s 快照与在途读取，
    // 否则会 join 到升级替换窗口里发起的旧读取，把瞬态「未安装」再端回来。
    // 失败探测还有 5 分钟 TTL：用户可能刚按提示修好运行时（如升 Bun），此时
    // 「检查更新」必须真的重探失败项，否则界面继续报「未检测到」，看起来像无响应。
    if (force) invalidateFailedCliVersionProbes();
    const snap = await readEngineConfigsCached(!!force, {
      claudeCliPath: s.claudeCliPath ?? '',
      dshCliPath: s.dshCliPath,
      dshSourceDir: s.dshSourceDir,
      piCliPath: s.piCliPath,
      qoderCliPath: s.qoderCliPath,
      antigravityCliPath: s.antigravityCliPath,
    });
    const versions = await computeAllEngineCliPlans(s, engineCliReadingsFromSnapshot(snap), !!force);
    return {
      versions,
      updating: engineCliUpdateRunning(),
      queued: engineCliUpdateQueued(),
    };
  });
  // 一键升级：忙闸（在跑的引擎**入队等空闲**）+ 停引擎 + 锚定 npm 安装 + 版本校验。
  // 版本探测缓存的作废在 core 的回读校验前完成（契约 336）；这里只负责让
  // engineConfigs 的 10s 快照失效（含在途读取），否则升级结束后的首屏会读到旧值。
  const cliUpdateDeps = {
    // 升级中断标记落在 userData：只有应用被硬杀/崩溃时才会留下，下次启动据此对账。
    markerDir: app.getPath('userData'),
    gate: {
      busySessions: (e: EngineId) => sessions.engineCliUpdateBlockers(e),
      // 明细只用于日志/诊断：与计数同源（同一 SessionManager 方法产出），不会分叉。
      blockersDetail: (e: EngineId) => sessions.engineCliUpdateBlockersDetail(e),
      stopEngine: (e: EngineId) => sessions.stopEngineForCliUpdate(e),
      // 外部实例（用户自己起的 kimi web）停不掉也不该被替换：有就拒绝升级。
      externalRunning: (e: EngineId) => sessions.externalEngineRunning(e),
    },
    readCurrent: async (e: EngineId) => {
      const s = settings.get();
      const snap = await readEngineConfigsCached(true, {
        claudeCliPath: s.claudeCliPath ?? '',
        dshCliPath: s.dshCliPath,
        dshSourceDir: s.dshSourceDir,
        piCliPath: s.piCliPath,
        qoderCliPath: s.qoderCliPath,
        antigravityCliPath: s.antigravityCliPath,
      });
      return engineCliReadingFromSnapshot(snap, e).version;
    },
  };
  /** 排队升级的低频兜底扫描句柄（见下方 setInterval 注释）。 */
  let cliUpdateQueueSweep: NodeJS.Timeout;
  // 引擎回到空闲 → 收口排队中的升级（与子代理账本同一批钩子：判据同为「能否停引擎进程」）。
  sessions.onEngineIdleForCliUpdate = (engine) => {
    void flushQueuedEngineCliUpdate(engine, settings.get(), cliUpdateDeps).then(() => {
      // 升级可能刚替换了包文件：让设置页下次读取拿到新版本（含作废在途读取）。
      invalidateEngineConfigsSnapshot();
    });
  };
  // 安全网：排队收口主要靠事件钩子（会话转 idle / 后台账本归零），但「挡住升级」
  // 的条件不止回合在跑 —— 例如会话 idle 却挂着活跃 goal（canSuspendAdapter 明拒），
  // 其结束路径未必发 session.status 事件。低频兜底扫描保证排队项最终一定收敛，
  // 不会因为某条结束路径没发事件而永久挂着（用户以为排了队、实际永远不执行）。
  // flush 内部会复查忙闸，仍忙则原样保留，故这里无脑调用是幂等且廉价的。
  cliUpdateQueueSweep = setInterval(() => {
    for (const engine of engineCliUpdateQueued()) {
      void flushQueuedEngineCliUpdate(engine, settings.get(), cliUpdateDeps).then(() => {
        invalidateEngineConfigsSnapshot();
      });
    }
  }, 30_000);
  cliUpdateQueueSweep.unref?.();
  // 升级状态告知：用户点下按钮后可能已离开设置页，结果必须主动推。
  // 推送出口由 index.ts 注入（mainWindow 归它持有）—— 这里只负责先让快照失效。
  // 版本探测缓存的作废在 core 里（成功：回读校验前；失败：finally），此处不重复清。
  setEngineCliUpdateOutcomeListener((outcome) => {
    invalidateEngineConfigsSnapshot();
    onEngineCliUpdateOutcome?.(outcome);
  });
  /**
   * 上次升级是否被硬杀/崩溃打断（POSIX 上 npm 子进程 detached，退出后仍会跑完）。
   *
   * 只做「如实对账 + 留痕」：装到目标 / 仍是起点都清标记；既不是起点也不是目标、
   * 或读不到版本时保留标记并 warn —— 这时 CLI 可能处于半替换状态，界面版本表会
   * 显示「未安装/读不到」，比假装无事发生更容易被用户发现。
   */
  const reconcileInterruptedUpgrade = async (): Promise<void> => {
    const dir = cliUpdateDeps.markerDir;
    const marker = readUpgradeMarker(dir);
    if (!marker) return;
    const engine = marker.engine as EngineId;
    let installed: string | undefined;
    try {
      installed = await cliUpdateDeps.readCurrent(engine);
    } catch {
      installed = undefined;
    }
    const verdict = reconcileUpgradeMarker({ marker, installed });
    if (verdict.kind === 'completed' || verdict.kind === 'not-applied') {
      clearUpgradeMarker(dir);
      log.info('engine.update', 'interrupted upgrade reconciled', {
        engine,
        from: marker.from,
        to: marker.to,
        installed,
        verdict: verdict.kind,
      });
      invalidateEngineConfigsSnapshot();
      return;
    }
    log.warn('engine.update', 'interrupted upgrade left an unverified CLI', {
      engine,
      from: marker.from,
      to: marker.to,
      installed,
      verdict: verdict.kind,
      phase: marker.phase,
      at: marker.at,
    });
    invalidateEngineConfigsSnapshot();
  };
  setTimeout(() => {
    void reconcileInterruptedUpgrade().catch(() => undefined);
  }, 3_000).unref?.();

  handle(IPC.engineCliUpdate, async (_e, engine: EngineId, options?: { allowUncertified?: boolean }) => {
    // 用户一键升级：只升到认证清单内的版本（未认证时返回 uncertified，提示先跑 doctor）。
    // `allowUncertified` = 用户在「未认证」提示里显式选择「仍要升级」（一次一确认，不记忆）。
    const result = await runEngineCliUpdate(engine, settings.get(), cliUpdateDeps, {
      enforceCertification: true,
      allowUncertified: options?.allowUncertified === true,
    });
    // 升级尝试**无论成败**都可能动过包文件：engineConfigs 的 10s 快照必须失效，
    // 否则升级结束后的首屏仍可能读到替换窗口里的「未安装 / 无法自动升级」。
    invalidateEngineConfigsSnapshot();
    return result;
  });
  // 升级进度（阶段 / 字节 / 速度 / ETA）：主进程节流后推，渲染层只做展示。
  setEngineCliUpdateProgressListener((progress) => onEngineCliUpdateProgress?.(progress));
  // 取消：排队项直接撤销；正在跑的直接中止（直连下载保留分片，更新器杀进程）。
  handle(IPC.engineCliUpdateCancel, (_e, engine: EngineId) => cancelEngineCliUpdate(engine));
  // 引擎兼容性审计快照（设置页诊断卡首次打开时拉取；增量走推送）。
  handle(IPC.compatAuditGet, () => compatAudit.snapshot());
  // opencode 模型目录 — 主进程代理 /config/providers（renderer 不直连
  // serve 端口，server 密码不出主进程）；按需启动 server。
  handle(IPC.opencodeCatalogGet, (_e, force?: boolean) => opencodeHost.getCatalog(force));
  // dsh 模型目录 — 主进程代理 session/modelCatalog（renderer 不直连 server 端口）；
  // 按 server 代次缓存（force = 重拉），按需启动 server。
  handle(IPC.dshCatalogGet, (_e, force?: boolean) => dshCatalog.get(force));
  // omp 模型目录 — 主进程代理 `omp models --json`，进程级缓存（force = 重拉）。
  // 注意：fast 路径（--no-extensions）只含静态模型，会丢 codebuddy 等运行时扩展。
  // 如果 renderer 端发现"已知运行时 provider 缺失"，应 force=true 重拉一次 full 路径。
  handle(IPC.ompCatalogGet, (_e, force?: boolean) => fetchOmpCatalogCached(!!force));
  // Pi 模型目录 — 无活会话时由主进程起一次性只读 RPC 探针（复用 PiTransport /
  // resolvePiCli / rememberPiCatalog）。renderer 只在 Pi 消费点懒调用；force =
  // 显式刷新（绕过成功缓存与失败冷却）。
  handle(IPC.piCatalogGet, async (_e, force?: boolean) => {
    const s = settings.get();
    const result = await warmPiCatalog({ explicitPath: s.piCliPath, force: !!force });
    // 身份未解析时投影为空目录（不得回落到 authority 的旧模型）；已解析同一
    // CLI 的旧可靠目录随 error 一起保留。
    return piCatalogSnapshotFromProbe(result);
  });
  const accountPool = (): ReturnType<typeof antigravityAccountPool> =>
    antigravityAccountPool({ rootDir: join(app.getPath('userData'), 'antigravity'), cliPath: settings.get().antigravityCliPath });
  const accountSlot = (slot: unknown): AntigravityAccountSlotId => {
    if (!isAntigravityAccountSlot(slot)) throw new Error('Invalid Antigravity account slot');
    return slot;
  };
  // 模型目录按 catalogKey（CLI 身份 + 账号槽）分键：每个槽各有自己的目录缓存，
  // 并发探测互不顶掉（见 antigravityCatalogProbe 的分键 generation/inflight）。
  // 第二个参数缺省 = activeSlot（既有调用只传 force，语义不变）；显式传槽时按该
  // 会话/账号取目录，切槽（accountSelect）后读到的本来就是目标槽自己的目录键。
  handle(IPC.antigravityCatalogGet, async (_e, force?: boolean, slot?: unknown) => {
    const s = settings.get();
    const pool = accountPool();
    const target = slot === undefined ? pool.activeSlot : accountSlot(slot);
    const result = await warmAntigravityCatalog({ cliPath: s.antigravityCliPath, account: pool.account(target), force: !!force });
    return antigravityCatalogSnapshotFromProbe(result);
  });
  handle(IPC.antigravityAccountsGet, (_e, refresh?: boolean) => accountPool().queryAll(!!refresh));
  handle(IPC.antigravityAccountAdd, () => accountPool().addSlot());
  handle(IPC.antigravityAccountRemove, (_e, slot: unknown) => accountPool().removeSlot(accountSlot(slot)));
  handle(IPC.antigravityAccountSelect, (_e, slot: unknown) => accountPool().setActiveSlot(accountSlot(slot)));
  handle(IPC.antigravityAccountLogin, (_e, slot: unknown) => accountPool().login(accountSlot(slot)));
  handle(IPC.antigravityAccountAuthSubmit, (_e, slot: unknown, input: string) => accountPool().submitLogin(accountSlot(slot), input), 'ipc', (args) => [
    { slot: (summarizeIpcArgs([args[0]]) as unknown[])[0], input: { len: typeof args[1] === 'string' ? (args[1] as string).length : 0 } },
  ]);
  handle(IPC.antigravityAccountLoginCancel, (_e, slot: unknown) => accountPool().cancelLogin(accountSlot(slot)));
  handle(IPC.antigravityAccountLogout, (_e, slot: unknown) => accountPool().logout(accountSlot(slot)));
  handle(IPC.antigravityWarmupStatus, () =>
    getAntigravityWarmupService()?.status() ?? { running: false, activeSlots: [], accounts: [] },
  );
  handle(IPC.antigravityWarmupRun, (_e, slots?: unknown) => {
    const validSlots = Array.isArray(slots) ? slots.filter(isAntigravityAccountSlot) : undefined;
    const svc = getAntigravityWarmupService();
    return svc ? svc.runNow(validSlots) : { running: false, activeSlots: [], accounts: [] };
  });
  // Qoder ACP 模型目录 — 无活会话时起一次性只读 ACP 探针（initialize → session/new
  // → 逐模型 reasoning_effort → 清理）。force = 显式刷新（绕过成功缓存与失败冷却）。
  handle(IPC.qoderCatalogGet, async (_e, force?: boolean) => {
    const s = settings.get();
    const result = await warmQoderCatalog({ explicitPath: s.qoderCliPath, force: !!force });
    return qoderCatalogSnapshotFromProbe(result);
  });
  // omp Claude 系列余量 — 调 `omp usage --json --provider google-antigravity`，无需活跃会话。
  handle(IPC.ompQuota, (_e, force?: boolean) => queryOmpQuota(!!force));

  handle(IPC.themeSync, (e, appearance: WindowAppearance) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win) applyWindowTheme(win, appearance);
    pet?.setTheme(appearance.mode);
  });

  // 任务栏角标（Windows overlay icon）— renderer 用 canvas 画好角标图推过来，
  // null = 清除。非 Windows 平台 setOverlayIcon 是 no-op，无需分支。
  handle(IPC.badgeSet, (e, dataUrl: string | null, description: string) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    win.setOverlayIcon(dataUrl ? nativeImage.createFromDataURL(dataUrl) : null, description);
  });

  handle(IPC.cronList, () => cron.list());
  handle(IPC.cronSave, (_e, task: CronTask) => cron.save(task));
  handle(IPC.cronDelete, (_e, id: string) => cron.delete(id));
  handle(IPC.cronRunNow, (_e, id: string, onlySessionIds?: string[]) => cron.runNow(id, onlySessionIds));
  handle(IPC.cronRunsList, (_e, taskId?: string) => cron.listRuns(taskId));
  handle(IPC.cronCancelRun, (_e, runId: string) => cron.cancelRun(runId));
  // rail 表态：主进程原子批处理（候选归属校验 + 迁移 + 落定），桌面/手机共用。
  handle(IPC.cronRailAct, (_e, sessionId: string, decision: CronRailDecision) =>
    actCronRail(sessions, cron, sessionId, decision),
  );

  // 原生「选文件夹」对话框的起点兜底（跟随「起始位置」设置）：主目录 → 显式传 home
  // （绕开 Electron 43 起的「下载目录」默认）；根层 → 不传（原生对话框没有根层概念，
  // 交回系统默认）。仅在本进程尚无「上次目录」记忆时生效（有记忆时仍回填上次目录）。
  const nativePickFallback = (): string | undefined =>
    settings.get().folderPickerStart === 'home' ? app.getPath('home') : undefined;
  handle(IPC.dialogPickFolder, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    // Electron 43 起不传 defaultPath 会强制从「下载」目录起，且 OS 不再记忆上次目录
    // （见 dialogDir 模块注释）；这里回填本进程记住的上次选择，恢复旧行为。
    const opts = {
      ...withRememberedDir(DialogDirKey.PickFolder, nativePickFallback()),
      properties: ['openDirectory' as const],
    };
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    rememberDirFrom(DialogDirKey.PickFolder, result);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  // 缺省 path = 「起始位置」设置的默认起点（主目录 / 根层）；'' = 显式回根层（「此电脑」按钮，
  // 不随设置漂移）；其余 = 列该目录。
  handle(IPC.fsBrowse, (_e, p?: string) =>
    p == null ? listStart(settings.get().folderPickerStart) : p === '' ? listRoots() : listDirs(p),
  );
  handle(IPC.fsTree, (_e, root: string, sub?: string) => listTree(root, sub));
  handle(IPC.fsRead, (_e, path: string, full?: boolean) => readFilePreview(path, full));
  handle(IPC.fsSearch, (_e, root: string, req?: FsSearchRequest) => searchWorkspaceText(root, req));
  // 工作区文本替换：与 fsWrite 共用同一份 fsGuard 写入门禁，逐文件回执。
  handle(IPC.fsReplace, (_e, root: string, req: FsReplaceRequest) =>
    replaceWorkspaceText(root, req, settings.get().fsGuard),
  );
  handle(IPC.fsWrite, (_e, path: string, text: string, root: string) =>
    writeFileChecked(path, text, root, settings.get().fsGuard),
  );
  handle(IPC.fsGitStatus, (_e, root: string) => gitStatusWithIgnored(root));
  handle(IPC.gitBaseContent, (_e, root: string, path: string) => gitBaseContent(root, path));
  handle(IPC.fsImport, (_e, root: string, srcPaths: string[]) => importPaths(root, srcPaths));
  handle(IPC.fsIsDir, (_e, path: string) => isDirectory(path));
  // 存在性探针：ENOENT → false；权限/网络盘等其它错误原样抛出（渲染层按
  // 「无法确认」处理，不据此关闭预览）。
  handle(IPC.fsExists, (_e, path: string) => pathExists(path));
  // 已打开文件的外部变更监视：渲染层声明「当前关心哪些文件」（覆盖式），
  // 主进程按父目录共享 watcher、stat 指纹确认、去抖后推 fs:file-changed。
  // 监视器本身不读文件内容，只发「这个路径变了」的通知。
  initFileWatcher((paths) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isLoading()) continue;
      w.webContents.send(IPC.fsFileChanged, paths);
    }
  });
  // 窗口销毁即摘订阅：否则关掉的面板会永久占着目录 watcher（句柄泄漏）。
  const watchOwnersHooked = new Set<number>();
  handle(IPC.fsWatch, (e, paths: string[]) => {
    const id = e.sender.id;
    if (!watchOwnersHooked.has(id)) {
      watchOwnersHooked.add(id);
      e.sender.once('destroyed', () => {
        watchOwnersHooked.delete(id);
        clearWatcher(id);
      });
    }
    setWatchedFiles(id, paths);
  });
  // 文件魔法贴解析：按会话全部工作区根解析（不是只认 active cwd）。核心逻辑
  // 收口在 resolveSessionWorkspaceFile（可单测），handler 只做会话查找。
  handle(IPC.fsResolve, (_e, sessionId: string, rawPath: string) => {
    const meta = sessions.list().find((m) => m.id === sessionId);
    return meta && typeof rawPath === 'string' ? resolveSessionWorkspaceFile(meta, rawPath) : null;
  });
  handle(IPC.fsRename, (_e, root: string, oldPath: string, newName: string) => renameEntry(root, oldPath, newName));
  handle(IPC.fsMove, (_e, root: string, oldPath: string, destDir: string) => moveEntry(root, oldPath, destDir));
  handle(IPC.fsCopy, (_e, root: string, oldPath: string, destDir: string) => copyEntry(root, oldPath, destDir));
  handle(IPC.fsDelete, (_e, root: string, path: string) => deleteEntry(root, path));
  handle(IPC.fsCreate, (_e, root: string, parentDir: string, name: string, kind: FsCreateKind) =>
    createEntry(root, parentDir, name, kind, settings.get().fsGuard),
  );
  handle(IPC.openIn, (_e, target: OpenTarget, path: string) => openIn(target, path));
  handle(IPC.openersDetect, (_e, force?: boolean) => detectOpeners(force));
  handle(IPC.attachmentSaveTemp, (_e, bytes: Uint8Array, ext: string) => saveTempAttachment(bytes, ext));
  handle(IPC.attachmentDataUrl, (_e, path: string) => inlineImageDataUrl(path) ?? null);

  // 斜线命令候选（skills/commands 目录扫描，纯只读）。skillManager 开时叠加
  // 「受管」标记（realpath 解析进 userData/skills 托管根的投影项）。
  // 额外工作区根由主进程按 sessionId 解析（与引擎 spawn 侧同源）——多根会话
  // 里引擎会从其余根加载技能，菜单必须同样扫到并回贴来源，否则误标「引擎」。
  handle(IPC.slashList, (_e, req: SlashListRequest) =>
    listSlashItems(
      req.cwd,
      req.engine,
      req.pushedCommands,
      settings.get().skillManager ? join(app.getPath('userData'), 'skills') : undefined,
      req.sessionId ? sessions.extraRootsOf(req.sessionId) : [],
    ),
  );

  // 统一扩展管理（skill / MCP 注册表）：丢弃计数 / 引擎配置只读导入 / skill CRUD+投影。
  handle(IPC.extensionRegistryDropped, () => settings.registryDropped());
  handle(IPC.mcpImportEngine, (_e, engine: 'codex' | 'claude') => importEngineMcpConfig(engine));
  handle(IPC.mcpTest, async (_e, entry) => {
    const result = await testMcpServer(entry);
    const next = settings.get().mcpServers.map((e) =>
      e.id === entry.id
        ? {
            ...e,
            lastTestStatus: result.status,
            lastTestAt: Date.now(),
            ...(result.ok
              ? { tools: result.tools, lastTestError: undefined }
              : { lastTestError: result.error }),
          }
        : e,
    );
    settings.set({ mcpServers: next });
    return result;
  });
  handle(IPC.skillState, () => skillService.state());
  handle(IPC.skillDiscovered, () => skillService.discovered());
  handle(IPC.skillInstall, async (e, path?: string) => {
    let dir = path;
    if (!dir) {
      const win = BrowserWindow.fromWebContents(e.sender);
      // 同 dialogPickFolder：回填上次选过的目录，绕开 Electron 43 的「下载目录」默认。
      const opts = {
        ...withRememberedDir(DialogDirKey.PickFolder, nativePickFallback()),
        properties: ['openDirectory' as const],
      };
      const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (result.canceled || !result.filePaths[0]) return { ok: false, error: 'canceled' };
      rememberDirFrom(DialogDirKey.PickFolder, result);
      dir = result.filePaths[0];
    }
    return skillService.install(dir);
  });
  handle(IPC.skillUpdateMeta, (_e, id: string, patch: { name?: string; description?: string }) =>
    skillService.updateMeta(id, patch),
  );
  handle(IPC.skillSetTarget, (_e, id: string, target: SkillTargetId, enabled: boolean) =>
    skillService.setTarget(id, target, enabled),
  );
  handle(IPC.skillResolveConflict, (_e, id: string, target: SkillTargetId, action: SkillConflictAction, newName?: string) =>
    skillService.resolveConflict(id, target, action, newName),
  );
  handle(IPC.skillDelete, (_e, id: string) => skillService.delete(id));
  handle(IPC.skillAdopt, (_e, path: string) => skillService.adopt(path));
  handle(IPC.skillReproject, (_e, id: string, target?: SkillTargetId) => skillService.reproject(id, target));
  handle(IPC.skillCleanupAll, () => skillService.cleanupAll());

  // 技能提案（Claude ProposeSkills）保存：**渲染层只传定位信息**。
  // 主进程按 messageId 从 SessionManager 回读权威消息，校验卡终态后取提案正文；
  // 渲染层传来的 name/skillMd 一律不参与保存（防陈旧帧/篡改覆盖磁盘）。
  handle(IPC.skillProposalSave, async (_e, req: SkillProposalSaveRequest): Promise<SkillProposalSaveResult> => {
    if (!req || typeof req.sessionId !== 'string' || !req.sessionId || typeof req.messageId !== 'string' || !req.messageId) {
      return saveProposalFailure('invalid-request', '缺少 sessionId / messageId');
    }
    if (!Number.isInteger(req.index) || req.index < 0) {
      return saveProposalFailure('invalid-request', '提案下标非法');
    }
    // 赛马角色会话（无人值守泳道）只读：与远程 RPC 同口径，先于消息回读拒绝。
    // 桌面 RaceLane 复用 MessageList 渲染审核卡，UI 只读态之外这里必须再挡一层，
    // 否则桌面入口会成为远程只读策略的绕过路径。
    const meta = sessions.list().find((s) => s.id === req.sessionId);
    if (meta?.raceId) {
      return saveProposalFailure('invalid-request', '赛马泳道只读，不能保存技能提案');
    }
    let messages;
    try {
      messages = sessions.getMessages(req.sessionId);
    } catch {
      return saveProposalFailure('message-not-found', '会话不存在或消息库不可读');
    }
    const msg = messages.find((m) => m.id === req.messageId);
    if (!msg) return saveProposalFailure('message-not-found', '找不到该技能提案消息');
    if (msg.kind !== 'tool_call' || msg.toolKind !== 'skill_proposal') {
      return saveProposalFailure('not-proposal', '该消息不是技能提案');
    }
    if (msg.status !== 'completed') {
      return saveProposalFailure('not-completed', '提案尚未完成或已失败，不能保存');
    }
    if (isErrorToolResultText(msg.content?.text)) {
      return saveProposalFailure('error-result', '工具结果为错误，不能保存');
    }
    const items = msg.content?.skillProposals?.items ?? [];
    if (req.index >= items.length) {
      return saveProposalFailure('index-out-of-range', '提案下标越界');
    }
    const proposal = validateProposal(items[req.index]);
    if (!proposal) return saveProposalFailure('invalid-proposal', '提案内容不合法，无法保存');
    // expectedHash 只接受 canonical 的 sha256 hex；非法/缺省 = 跳过复核（老客户端兼容）。
    const expectedHash = normalizeExpectedHash(req.expectedHash);
    const result = await skillService.saveProposal({
      sessionId: req.sessionId,
      messageId: req.messageId,
      index: req.index,
      targets: Array.isArray(req.targets) ? req.targets : [],
      proposal,
      // 发现技能就地改进需要与斜线菜单同源的 cwd / engine / 额外根；
      // 渲染层不传路径，主进程按会话元信息解析。
      cwd: meta?.cwd ?? '',
      engine: meta?.engine,
      extraRoots: sessions.extraRootsOf(req.sessionId),
      ...(expectedHash ? { expectedHash } : {}),
    });
    // 保存会写 settings.skills（注册表 + 投影状态）：只要落过盘就必须显式广播，
    // 桌面设置页与在线手机端据此重载，而不是等下次启动。判据不能只看
    // 「至少一个 target 投影成功」——新技能登记成功但全部 target 冲突时
    // settings 同样已变；`io-error` 也可能在写盘之后才抛（磁盘已变、注册表
    // 未必），广播是幂等重拉，宁可多推一次也不能让设置页停在旧快照。
    if (result.ok || result.targets !== undefined || result.code === 'io-error') {
      broadcastSettings?.(settings.get());
    }
    return result;
  });

  // 技能提案状态查询（只读）：与保存共用消息回读/目标解析/canonical hash，
  // 但**不写盘**。渲染层挂载/聚焦/手动重查时调用，避免重进对话后又显示可覆盖。
  handle(IPC.skillProposalStatus, async (_e, req: SkillProposalStatusRequest): Promise<SkillProposalStatusResult> => {
    if (!req || typeof req.sessionId !== 'string' || !req.sessionId || typeof req.messageId !== 'string' || !req.messageId) {
      return { ok: false, code: 'invalid-request', error: '缺少 sessionId / messageId' };
    }
    const meta = sessions.list().find((s) => s.id === req.sessionId);
    if (meta?.raceId) {
      return { ok: false, code: 'invalid-request', error: '赛马泳道只读' };
    }
    let messages;
    try {
      messages = sessions.getMessages(req.sessionId);
    } catch {
      return { ok: false, code: 'message-not-found', error: '会话不存在或消息库不可读' };
    }
    return skillProposalStatuses(
      skillService,
      {
        sessionId: req.sessionId,
        messageId: req.messageId,
        msg: messages.find((m) => m.id === req.messageId),
        cwd: meta?.cwd ?? '',
        engine: meta?.engine,
        extraRoots: sessions.extraRootsOf(req.sessionId),
        skillManager: settings.get().skillManager,
      },
      req.indexes,
    );
  });

  // 受管浏览器（browser use 工具服务）：状态查询 / 懒启动 / 停止；
  // 工具调用本体不走 IPC —— 引擎经 MCP → loopback HTTP 出口进 BrowserService。
  handle(IPC.browserGetState, () => browser.getState());
  handle(IPC.browserEnsure, () => browser.ensure());
  handle(IPC.browserStop, () => browser.stop());

  // 受管桌面（computer use 工具服务）：状态查询 / 懒启动 / 停止；
  // 工具调用本体不走 IPC —— 引擎经 MCP → loopback HTTP 出口进 ComputerService。
  handle(IPC.computerGetState, () => computer.getState());
  handle(IPC.computerEnsure, () => computer.ensure());
  handle(IPC.computerStop, () => computer.stop());

  // 面板内嵌终端：每会话一个管道式 shell（cwd = 会话目录）。
  // owner = 所属会话 id（手机端「只读查看桌面终端」按它分组投影）。
  handle(IPC.terminalCreate, (_e, id: string, cwd: string, owner?: string) => terminal.create(id, cwd, owner));
  handle(IPC.terminalInput, (_e, id: string, data: string) => terminal.input(id, data));
  handle(IPC.terminalResize, (_e, id: string, cols: number, rows: number) => terminal.resize(id, cols, rows));
  handle(IPC.terminalDispose, (_e, id: string) => terminal.dispose(id));

  // 大模型赛马：编排层公开的动作（事件走 IPC.raceEvent 主动推送）。
  handle(IPC.raceCreate, (_e, req: RaceCreateRequest) => race.create(req));
  handle(IPC.raceList, () => race.list());
  handle(IPC.raceGet, (_e, raceId: string) => race.get(raceId));
  handle(IPC.raceAdopt, (_e, raceId: string, strategy: RaceAdoptStrategy, comment?: string) =>
    race.adopt(raceId, strategy, comment),
  );
  handle(IPC.raceRevise, (_e, raceId: string, annotation: string) => race.revise(raceId, annotation));
  handle(IPC.raceFinalize, (_e, raceId: string) => race.finalize(raceId));
  handle(IPC.raceResume, (_e, raceId: string) => race.resume(raceId));
  handle(IPC.raceOverrideAudit, (_e, raceId: string) => race.overrideAudit(raceId));
  handle(IPC.raceUpdateRole, (_e, raceId: string, role: RaceRole, cfg: RaceRoleConfig) =>
    race.updateRole(raceId, role, cfg),
  );
  handle(IPC.raceRetryRacer, (_e, raceId: string, role: RaceRole) => race.retryRacer(raceId, role));
  handle(IPC.raceRevokeAdopt, (_e, raceId: string) => race.revokeAdopt(raceId));
  handle(IPC.raceRerunJudge, (_e, raceId: string) => race.rerunJudge(raceId));
  handle(IPC.raceEliminate, (_e, raceId: string, role: RaceRole) => race.eliminateRacer(raceId, role));
  handle(IPC.raceRestartPlanning, (_e, raceId: string) => race.restartPlanning(raceId));
  handle(IPC.raceCancel, (_e, raceId: string) => race.cancel(raceId));
  handle(IPC.raceAcceptPreJudge, (_e, raceId: string) => race.acceptPreJudge(raceId));
  handle(IPC.raceDismissPreJudge, (_e, raceId: string) => race.dismissPreJudge(raceId));
  handle(IPC.raceSendSteering, (_e, raceId: string, sessionId: string, text: string, attachments?: string[]) => {
    const group = race.get(raceId);
    const role = group?.sessions.builder === sessionId && (group.stage === 'building' || group.stage === 'repairing')
      ? 'builder' : group?.sessions.auditor === sessionId && group.stage === 'auditing' ? 'auditor' : undefined;
    if (!group || !role || group.interrupted) throw new Error('race_not_steerable');
    if (attachments !== undefined) {
      if (!Array.isArray(attachments) || attachments.length > imageLimitForEngine(group.roles[role].engine)) {
        throw new Error('race_invalid_image_attachment');
      }
      let totalBytes = 0;
      for (const path of attachments) {
        if (typeof path !== 'string' || !inlineImageMime(path)) throw new Error('race_invalid_image_attachment');
        try {
          totalBytes += statSync(path).size;
        } catch {
          throw new Error('race_invalid_image_attachment');
        }
        if (totalBytes > MOBILE_IMAGE_BASE64_MAX * 0.75) throw new Error('race_invalid_image_attachment');
      }
    }
    return race.sendSteering(raceId, sessionId, text, attachments);
  });
  handle(IPC.notificationList, () => notificationCenter().list());
  handle(IPC.notificationMarkRead, (_e, id: string) => notificationCenter().markRead(id));
  handle(IPC.notificationMarkReadForSession, (_e, sessionId: string) =>
    notificationCenter().markReadForSession(sessionId),
  );
  handle(IPC.notificationMarkAllRead, () => notificationCenter().markAllRead());
  handle(IPC.notificationClearRead, () => notificationCenter().clearRead());

  // 排队队列（outbox）主进程单一真相源：渲染层加载与队列变更直达 SessionManager。
  handle(IPC.outboxLoad, () => sessions.outboxSnapshot());
  handle(IPC.outboxSave, (_e, outbox: Record<string, QueuedMessage[]>) => sessions.outboxReplaceAll(outbox));
  handle(IPC.outboxEnqueue, (_e, req: OutboxEnqueueRequest) => sessions.outboxEnqueue(req));
  handle(IPC.outboxRemove, (_e, sessionId: string, itemId: string) => sessions.outboxRemove(sessionId, itemId));
  handle(IPC.outboxMove, (_e, sessionId: string, itemId: string, direction: OutboxMoveDirection) =>
    sessions.outboxMove(sessionId, itemId, direction),
  );
  handle(IPC.outboxSteer, (_e, sessionId: string, itemId: string) => sessions.outboxSteer(sessionId, itemId));
  handle(IPC.outboxCancelSteer, (_e, sessionId: string, itemId: string) =>
    sessions.outboxCancelSteer(sessionId, itemId),
  );

  // HTML 代码块预览：发布/释放走内存 store（cs-preview:// 协议承载），出口走
  // 系统浏览器与另存对话框。失败一律结构化结果，不向上抛（publish 侧自身吞异常）。
  handle(IPC.htmlPreviewPublish, (_e, req: HtmlPreviewPublishRequest) => publishPreview(req));
  handle(IPC.htmlPreviewRelease, (_e, id: string) => releasePreview(id));
  handle(IPC.htmlPreviewOpenExternal, (_e, id: string) => openPreviewExternal(id));
  handle(IPC.htmlPreviewSave, (e, id: string) => savePreviewAs(id, BrowserWindow.fromWebContents(e.sender)));
  handle(IPC.xagentTasks, (_e, sessionId: string) => xagent?.listTasksForParent(sessionId) ?? []);
  handle(IPC.xagentParentSignals, () => xagent?.listParentSignals() ?? {});
  handle(IPC.xagentCancel, (_e, taskId: string, parentSessionId?: string) =>
    xagent?.cancelTaskFromUi(taskId, parentSessionId) ?? Promise.resolve(false),
  );
  handle(IPC.xagentReturnDispatch, (_e, parentSessionId: string) =>
    xagent?.dispatchPendingReturn(parentSessionId) ?? Promise.resolve({ dispatched: false, count: 0, reason: 'unavailable' }),
  );
  ipcMain.on(IPC.xagentComposerPresence, (_e, sessionId: string, active: boolean) => {
    xagent?.setComposerPresence(sessionId, !!active);
  });
}
