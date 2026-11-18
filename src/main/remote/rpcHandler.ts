/**
 * RpcHandler — 远程 RPC 方法路由与会话写操作门面（docs/远程控制实施规格.md §3.4/§3.5/§4.4）。
 *
 * 按领域拆分为 rpcRaceHandlers / rpcWorktreeFsHandlers / rpcDeviceHandlers /
 * rpcCronSkillHandlers / rpcSessionReadHandlers / rpcSessionControlHandlers 与
 * rpcSettingsPatch / rpcShared；本文件保留统一分发 switch 与核心会话状态编排。
 */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { app } from 'electron';
import { type AppSettings, type SessionMeta, type SubagentApplyStatus, coerceEngineId } from '@shared/types';
import { ENGINE_MANIFESTS, type EngineModelCatalogSource } from '@shared/engines';
import { engineSupportsAgentPreset, engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { antigravityAccountRpc, hydrateAntigravityAccountCatalog, warmAntigravityAccountCatalog } from './antigravityAccounts';
import { antigravityWarmupRpc } from './antigravityWarmupRpc';
import { dispatchXAgentRpc } from './xagentRpc';
import { CLAUDE_EFFORTS, CODEX_FALLBACK_EFFORTS } from '@shared/engineModelCatalog';
import { hiddenModelsChanged, isRemoteEventVisible, type EngineInfo, type PublicSettings, type RemoteCronTask, type SessionDigest, type SessionSummary, type RemoteEngineSettingsCatalog } from '@shared/remote';
import { subagentCapability } from '@shared/subagentCapabilities';
import { SUBAGENT_APPLY_RPC } from '@shared/subagentApply';
import { SIDECHAT_GUARD, sidechatNeedsGuard } from '@shared/sidechat';
import { serializeSelections } from '@shared/selectionChips';
import { DSH_CATALOG_BUDGET_MS, OPENCODE_CATALOG_BUDGET_MS, PI_CATALOG_BUDGET_MS, getEngineSettingsCatalog, invalidateEngineSettingsCatalog, listAvailableEngines, loadEngineConfigsSnap, settleSegment } from '../engine/engineCatalogFacade';
import { fetchOmpCatalogCached } from '../engine/ompShared/resolveOmp';
import { getPiCatalog } from '../engine/pi/piCatalog';
import { piCatalogSnapshotFromProbe, warmPiCatalog } from '../engine/pi/piCatalogProbe';
import { WorktreeError } from '../worktree/WorktreeService';
import { handleSessionMarkRead, handleSessionResumeInterrupted } from './rpcSessionInterrupted';
import { isRaceActive } from '@shared/race';
import { log } from '../log/logger';
import { createDomainEventBus, type DomainEventBus } from '../app/domainEventBus';
import { createApplicationServices, type ApplicationServices } from '../composition/application';
import { UntrustedWorkspaceError } from '../trust/trustService';
import { RemoteError } from './deviceRegistry';
import { sessionAttachmentLimits } from './attachmentStore';
import { toPublicSettings, toSessionSummary } from './settingsProjection';
import { getProviderQuotas } from '../usage/providerQuota';
import { queryOmpQuota } from '../usage/ompQuota';

import {
  MAX_SEND_TEXT_CHARS,
  NONCE_RE,
  SCOPE,
  assertNotUndoing,
  autoTitleRemote,
  ingestAttachments,
  ingestFileAttachments,
  ingestSelections,
  modelLabelsFrom,
  msgLang,
  requireArchivedRemoteSession,
  requireRemoteSession,
  requireRemoteSessionOrSidechat,
  str,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';
import { sanitizeRemotePublicPatch } from './rpcSettingsPatch';
import * as raceHandlers from './rpcRaceHandlers';
import * as worktreeFsHandlers from './rpcWorktreeFsHandlers';
import * as deviceHandlers from './rpcDeviceHandlers';
import * as cronSkillHandlers from './rpcCronSkillHandlers';
import * as sessionReadHandlers from './rpcSessionReadHandlers';
import * as sessionControlHandlers from './rpcSessionControlHandlers';

export {
  MAX_APPROVAL_NOTE_CHARS,
  MAX_SEND_TEXT_CHARS,
  REMOTE_TERMINAL_PREFIX,
  remoteTerminalKey,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';
export { sanitizeRemotePublicPatch } from './rpcSettingsPatch';
export { DSH_CATALOG_BUDGET_MS, OPENCODE_CATALOG_BUDGET_MS, PI_CATALOG_BUDGET_MS, invalidateEngineSettingsCatalog };

interface SendInFlightEntry {
  promise: Promise<{ accepted: true; messageId: string }>;
}

/** 同 nonce 重试去重键必须含 deviceId 与 sessionId。 */
const sendInFlight = new Map<string, SendInFlightEntry>();

const SEND_DEDUPE_TTL_MS = 120_000;

/** goal 提交的同 nonce 去重（独立于 send：同 nonce 语义各管各的通道）。 */
const goalInFlight = new Map<string, SendInFlightEntry>();

export class RpcHandler {
  constructor(private readonly deps: RpcDeps) {}

  /** 缺省 application 的兜底实例（仍走 composition 唯一工厂，懒建一次）。 */
  private fallbackApplications?: ApplicationServices;

  /** 本地领域事件总线（独立构造未接入主进程全局总线时懒建并桥接 settings.changed）。 */
  private localDomainBus?: DomainEventBus;

  private domainEvents(): DomainEventBus {
    if (this.deps.domainEvents) return this.deps.domainEvents;
    if (!this.localDomainBus) {
      const bus = createDomainEventBus();
      bus.on('settings.changed', ({ next, before }) => {
        if (this.deps.managedSettingsBroadcast) return;
        if (before) this.applyHiddenModelsSideEffects(before, next);
        this.deps.onSettingsChanged?.(next);
        this.deps.service.push('settings.updated', toPublicSettings(next));
      });
      this.localDomainBus = bus;
    }
    return this.localDomainBus;
  }

  /** 应用服务入口：显式注入优先，缺省回落到同一工厂的兜底实例。 */
  private applications(): ApplicationServices {
    if (this.deps.application) return this.deps.application;
    return (this.fallbackApplications ??= createApplicationServices({
      settings: this.deps.settings,
      sessions: this.deps.sessions,
      cron: this.deps.cron,
      ...(this.deps.race ? { race: this.deps.race } : {}),
      notifications: this.deps.notifications,
      domainEvents: this.domainEvents(),
    }));
  }

  /** engine.listAvailable 数据源（remoteService 转发用，委托 engineCatalogFacade）。 */
  async engineList(force: boolean): Promise<EngineInfo[]> {
    return listAvailableEngines(force, this.deps.settings);
  }

  /** engine.settingsCatalog — 手机端引擎设置页的模型/思考深度目录（委托 engineCatalogFacade）。 */
  async engineSettingsCatalog(force: boolean, ctx?: RpcCtx, refresh = false): Promise<RemoteEngineSettingsCatalog> {
    return getEngineSettingsCatalog(
      {
        settings: this.deps.settings,
        opencodeHost: this.deps.opencodeHost,
        dshCatalog: this.deps.dshCatalog,
        warmAntigravity: warmAntigravityAccountCatalog,
        onOcProviderNames: (names) => this.deps.service.setModelProviderNames('opencode', names),
      },
      {
        force,
        refresh,
        onDiag: ctx ? (diag) => { ctx.diag = diag; } : undefined,
      },
    );
  }

  async handle(method: string, params: Record<string, unknown>, ctx: RpcCtx): Promise<unknown> {
    switch (method) {
      // ---------------------------------------------------------- 查询
      case 'race.list':
        return raceHandlers.raceList(this.raceHost(), params);
      case 'race.defaults':
        return raceHandlers.raceDefaults(this.raceHost());
      case 'race.create':
        return raceHandlers.raceCreate(this.raceHost(), params);
      case 'race.get':
        return raceHandlers.raceGet(this.raceHost(), params);
      case 'race.messages':
        return raceHandlers.raceMessages(this.raceHost(), params);
      case 'race.messageBody':
        return raceHandlers.raceMessageBody(this.raceHost(), params);
      case 'race.workflowTranscript':
        return await raceHandlers.raceWorkflowTranscript(this.raceHost(), params);
      case 'race.steer':
        return raceHandlers.raceSteer(this.raceHost(), params);
      case 'race.stop':
        return raceHandlers.raceStop(this.raceHost(), params);
      case 'race.resume':
        return raceHandlers.raceResume(this.raceHost(), params);
      case 'race.adopt':
        return raceHandlers.raceAdopt(this.raceHost(), params);
      case 'race.revise':
        return raceHandlers.raceRevise(this.raceHost(), params);
      case 'race.finalize':
        return raceHandlers.raceFinalize(this.raceHost(), params);
      case 'race.artifact':
        return raceHandlers.raceArtifact(this.raceHost(), params);
      case 'race.overrideAudit':
        return raceHandlers.raceOverrideAudit(this.raceHost(), params);
      case 'race.eliminateRacer':
        return raceHandlers.raceEliminateRacer(this.raceHost(), params);
      case 'race.retryRacer':
        return raceHandlers.raceRetryRacer(this.raceHost(), params);
      case 'race.acceptPreJudge':
        return raceHandlers.raceAcceptPreJudge(this.raceHost(), params);
      case 'race.dismissPreJudge':
        return raceHandlers.raceDismissPreJudge(this.raceHost(), params);
      case 'race.updateRole':
        return raceHandlers.raceUpdateRole(this.raceHost(), params);
      case 'race.stopRole':
        return raceHandlers.raceStopRole(this.raceHost(), params);
      case 'race.restartPlanning':
        return raceHandlers.raceRestartPlanning(this.raceHost(), params);
      case 'race.rerunJudge':
        return raceHandlers.raceRerunJudge(this.raceHost(), params);
      case 'race.revokeAdopt':
        return raceHandlers.raceRevokeAdopt(this.raceHost(), params);
      case 'session.list':
        return sessionReadHandlers.sessionList(this.sessionReadHost());
      case 'session.listArchived':
        return sessionReadHandlers.sessionListArchived(this.sessionReadHost());
      case 'session.digests':
        return sessionReadHandlers.sessionDigests(this.sessionReadHost());
      case 'session.search':
        return sessionReadHandlers.sessionSearch(this.sessionReadHost(), params);
      case 'session.getMeta':
        return sessionReadHandlers.sessionGetMeta(this.sessionReadHost(), params);
      case 'session.getMessages':
        return sessionReadHandlers.sessionGetMessages(this.sessionReadHost(), params);
      case 'session.workflowTranscript':
        return await sessionReadHandlers.sessionWorkflowTranscript(this.sessionReadHost(), params);
      case 'session.messageBody':
        return sessionReadHandlers.sessionMessageBody(this.sessionReadHost(), params);
        case 'session.getMessagesTail':
          return sessionReadHandlers.sessionGetMessagesTail(this.sessionReadHost(), params);
      case 'session.getTurnOutline':
        return sessionReadHandlers.sessionGetTurnOutline(this.sessionReadHost(), params);
      case 'session.exportData':
        return sessionReadHandlers.sessionExportData(this.sessionReadHost(), params);
      case 'session.exportToHost':
        return sessionReadHandlers.sessionExportToHost(this.sessionReadHost(), params);
        case 'session.getUserImages':
          return sessionReadHandlers.sessionGetUserImages(this.sessionReadHost(), params);
      case 'session.selectionSnapshot':
        return sessionReadHandlers.sessionSelectionSnapshot(this.sessionReadHost(), params);
      case 'session.getRuntime':
        return sessionReadHandlers.sessionGetRuntime(this.sessionReadHost(), params);
      case 'session.getQueued':
        return sessionControlHandlers.sessionGetQueued(this.sessionControlHost(), params);
      case 'session.locate':
        return sessionReadHandlers.sessionLocate(this.sessionReadHost(), params);
      case 'session.markPlanImplemented':
        return sessionReadHandlers.sessionMarkPlanImplemented(this.sessionReadHost(), params);
      case 'skill.proposalSave':
        return cronSkillHandlers.skillProposalSave(this.cronSkillHost(), params);
      case 'skill.proposalStatus':
        return cronSkillHandlers.skillProposalStatus(this.cronSkillHost(), params);
      case 'slash.list':
        return cronSkillHandlers.slashList(this.cronSkillHost(), params);
      case 'engine.listAvailable':
        return this.engineList(params.force === true);
        case 'engine.settingsCatalog':
          // refresh=true 只绕聚合缓存（手机端「重试」按钮）；force 仍走全量重探。
          return this.engineSettingsCatalog(params.force === true, ctx, params.refresh === true);
      case 'project.list':
        return worktreeFsHandlers.projectList(this.worktreeFsHost());
      case 'workspace.list':
        return worktreeFsHandlers.workspaceList(this.worktreeFsHost());
      case 'workspace.rename':
        return worktreeFsHandlers.workspaceRename(this.worktreeFsHost(), params);
      case 'worktree.inspect':
        return worktreeFsHandlers.worktreeInspectRpc(this.worktreeFsHost(), params);
      case 'worktree.mergePrecheck':
        return worktreeFsHandlers.worktreeMergePrecheckRpc(this.worktreeFsHost(), params);
      case 'worktree.mergeApply':
        return worktreeFsHandlers.worktreeMergeApplyRpc(this.worktreeFsHost(), params);
      case 'worktree.mergeAbort':
        return worktreeFsHandlers.worktreeMergeAbortRpc(this.worktreeFsHost(), params);
      case 'worktree.mergeFinalize':
        return worktreeFsHandlers.worktreeMergeFinalizeRpc(this.worktreeFsHost(), params);
      case 'worktree.mergeDispatch':
        return worktreeFsHandlers.worktreeMergeDispatchRpc(this.worktreeFsHost(), params, ctx);
      case 'worktree.pendingSummary':
        return worktreeFsHandlers.worktreePendingSummaryRpc(this.worktreeFsHost(), ctx);
      case 'worktree.quickCommit':
        return worktreeFsHandlers.worktreeQuickCommitRpc(this.worktreeFsHost(), params);
      case 'workspace.create':
        return worktreeFsHandlers.workspaceCreate(this.worktreeFsHost(), params);
      case 'fs.browse':
        return worktreeFsHandlers.fsBrowse(this.worktreeFsHost(), params);
      case 'fs.tree':
        return worktreeFsHandlers.fsTree(this.worktreeFsHost(), params);
      case 'fs.resolve':
        return await worktreeFsHandlers.fsResolve(this.worktreeFsHost(), params);
      case 'fs.read':
        return worktreeFsHandlers.fsRead(this.worktreeFsHost(), params);
      case 'fs.exists':
        return worktreeFsHandlers.fsExists(this.worktreeFsHost(), params);
      case 'fs.write':
        return worktreeFsHandlers.fsWrite(this.worktreeFsHost(), params);
      case 'fs.gitStatus':
        return worktreeFsHandlers.fsGitStatus(this.worktreeFsHost(), params);
      case 'fs.gitBase':
        return worktreeFsHandlers.fsGitBase(this.worktreeFsHost(), params);
      case 'session.changesList':
        return worktreeFsHandlers.sessionChangesList(this.worktreeFsHost(), params, ctx);
      case 'session.changesDiff':
        return worktreeFsHandlers.sessionChangesDiff(this.worktreeFsHost(), params);
      case 'session.undoPreview':
        return worktreeFsHandlers.sessionUndoPreview(this.worktreeFsHost(), params);
      case 'session.undo':
        return worktreeFsHandlers.sessionUndo(this.worktreeFsHost(), params);
      case 'settings.getPublic':
        return this.publicSettings();
      case SUBAGENT_APPLY_RPC:
        return this.subagentApplyStatus();
        case 'settings.update':
          return this.updateSettings(params);
      case 'usage.stats':
        return deviceHandlers.usageStats(this.deviceHost(), params);
      case 'usage.providerQuota':
        return getProviderQuotas(params.force === true);
      case 'usage.ompQuota':
        return queryOmpQuota(params.force === true);
      case 'antigravity.accounts':
      case 'antigravity.accountAdd':
      case 'antigravity.accountRemove':
      case 'antigravity.accountSelect':
      case 'antigravity.accountLogin':
      case 'antigravity.accountAuthSubmit':
      case 'antigravity.accountLoginCancel':
      case 'antigravity.accountLogout':
        return antigravityAccountRpc(method, params, this.deps.settings.get().antigravityCliPath);
      case 'antigravity.warmupStatus':
      case 'antigravity.warmupRun':
        return antigravityWarmupRpc(method, params);
      case 'session.usageCost':
        return deviceHandlers.sessionUsageCost(this.deviceHost(), params);
      case 'session.turnUsageCosts':
        return deviceHandlers.sessionTurnUsageCosts(this.deviceHost(), params);
      case 'session.workspaceUpdate':
        return worktreeFsHandlers.sessionWorkspaceUpdate(this.worktreeFsHost(), params);
      case 'trust.confirm':
        return sessionControlHandlers.trustConfirm(this.sessionControlHost(), params);
      case 'notification.list':
        return this.deps.notifications.list();
      // ------------------------------------------------------- 手机系统通知
      case 'push.config':
        return deviceHandlers.pushConfig(this.deviceHost());
      case 'push.status':
        return deviceHandlers.pushStatus(this.deviceHost(), ctx);
      case 'push.list':
        return deviceHandlers.pushList(this.deviceHost());
      case 'push.remove':
        return deviceHandlers.pushRemove(this.deviceHost(), params);
      case 'push.register':
        return deviceHandlers.pushRegister(this.deviceHost(), params, ctx);
      case 'push.unregister':
        return deviceHandlers.pushUnregister(this.deviceHost(), ctx);
      case 'push.test':
        return deviceHandlers.pushTest(this.deviceHost(), ctx);
      case 'approval.list':
        return this.deps.tracker.list();
      case 'cron.list':
        return cronSkillHandlers.cronList(this.cronSkillHost());
      case 'cron.save':
        return cronSkillHandlers.cronSave(this.cronSkillHost(), params);
      case 'cron.delete':
        return cronSkillHandlers.cronDelete(this.cronSkillHost(), params);
      case 'cron.runs':
        return cronSkillHandlers.cronRuns(this.cronSkillHost(), params);
      case 'cron.cancelRun':
        return cronSkillHandlers.cronCancelRun(this.cronSkillHost(), params);
      // ---------------------------------------------------------- STT 语音输入
      case 'stt.getTencentSignedUrl':
        return deviceHandlers.sttGetTencentSignedUrl(this.deviceHost());
      case 'stt.getVertexToken':
        return await deviceHandlers.sttGetVertexToken(this.deviceHost());
      case 'device.ping': {
        this.deps.registry.touchLastSeen(ctx.deviceId);
        return { version: app.getVersion(), uptime: Math.round(process.uptime()), hostname: hostname(), now: Date.now() };
      }
      /** 手机侧观测上报（RTT 分布 / ping 超时 / 断开原因）。
       *  手机才知道自己的 RTT 曲线与断开原因，桌面只能看到连接消失 —— 这条把两端
       *  的观测并到同一个日志文件，让「局域网延迟高/不稳」的归因不再靠反推。
       *  只落日志、不回存、不参与任何业务判定；字段经形状校验后按原样记录。 */
      case 'device.report':
        return deviceHandlers.deviceReport(this.deviceHost(), params, ctx);
      /** 手机端日志回传（运行期 warn/error + 上次异常启动的面包屑）。
       *  与 device.report 同契约：只落日志、不回存、不参与业务判定。
       *  旧桌面不认此方法 → 手机端收到 -32601 后静默降级（不重试、不打扰用户）。 */
      case 'device.logs':
        return deviceHandlers.deviceLogs(this.deviceHost(), params, ctx);
      case 'device.createTransfer':
        return this.deps.service.transfer.issue(ctx.deviceId, ctx.deviceName);
      // ---------------------------------------------------------- 动作
      case 'session.send':
        return this.sessionSend(params, ctx);
      case 'session.goalSet':
        return this.sessionGoalSet(params, ctx);
      case 'session.goalControl':
        return sessionControlHandlers.sessionGoalControl(this.sessionControlHost(), params);
      case 'session.enqueue':
        return sessionControlHandlers.sessionEnqueue(this.sessionControlHost(), params);
      case 'session.steerQueued':
        return sessionControlHandlers.sessionSteerQueued(this.sessionControlHost(), params);
      case 'session.cancelSteer':
        return sessionControlHandlers.sessionCancelSteer(this.sessionControlHost(), params);
      case 'session.removeQueued':
        return sessionControlHandlers.sessionRemoveQueued(this.sessionControlHost(), params);
      case 'session.moveQueued':
        return sessionControlHandlers.sessionMoveQueued(this.sessionControlHost(), params);
      case 'session.create':
        return this.sessionCreate(params);
      case 'session.cancel':
        return sessionControlHandlers.sessionCancel(this.sessionControlHost(), params);
      case 'session.cancelSubagents':
        return sessionControlHandlers.sessionCancelSubagents(this.sessionControlHost(), params);
      case 'session.retryCancel':
        return sessionControlHandlers.sessionRetryCancel(this.sessionControlHost(), params);
      case 'session.compact':
        return sessionControlHandlers.sessionCompact(this.sessionControlHost(), params);
      case 'session.warmUp':
        return sessionControlHandlers.sessionWarmUp(this.sessionControlHost(), params, ctx);
      case 'session.markRead':
        return handleSessionMarkRead(params, {
          sessions: this.deps.sessions,
          notifications: this.deps.notifications,
          requireSession: (id) => requireRemoteSession(this.deps.sessions, id),
        });
      case 'session.resumeInterrupted':
        return handleSessionResumeInterrupted(params, {
          msgLang: () => msgLang(this.deps),
          requireSession: (id) => requireRemoteSession(this.deps.sessions, id),
          parseNonce: (raw) => str(raw, 'nonce', 64),
          sendPrompt: (meta, text, nonce) => this.sessionSend({ sessionId: meta.id, text, nonce }, ctx),
        });
      case 'session.setArchived':
        return this.sessionSetArchived(params);
      case 'session.delete':
        return this.sessionDelete(params);
      case 'session.setPinned':
        return sessionControlHandlers.sessionToggleFlag(this.sessionControlHost(), params, 'pinned');
      case 'session.setLocked':
        return sessionControlHandlers.sessionToggleFlag(this.sessionControlHost(), params, 'locked');
      case 'session.rename':
        return sessionControlHandlers.sessionRename(this.sessionControlHost(), params);
      case 'session.setModel':
        return sessionControlHandlers.sessionSetModel(this.sessionControlHost(), params);
      case 'session.setEffort':
        return sessionControlHandlers.sessionSetEffort(this.sessionControlHost(), params);
      case 'session.setSubagentModel':
        return this.sessionSetSubagentModel(params);
      case 'session.setMode':
        return sessionControlHandlers.sessionSetMode(this.sessionControlHost(), params);
      case 'session.setPlanMode':
        return sessionControlHandlers.sessionSetPlanMode(this.sessionControlHost(), params);
      case 'session.switchAntigravityAccount':
        return sessionControlHandlers.sessionSwitchAntigravityAccount(this.sessionControlHost(), params);
      case 'session.setTower':
        return sessionControlHandlers.sessionSetTower(this.sessionControlHost(), params);
      case 'session.towerInbox':
        return sessionControlHandlers.sessionTowerInbox(this.sessionControlHost(), params);
      case 'session.towerSnapshot':
        return sessionControlHandlers.sessionTowerSnapshot(this.sessionControlHost(), params);
      case 'session.fork':
        return sessionControlHandlers.sessionFork(this.sessionControlHost(), params);
      case 'session.forkToEngine':
        return sessionControlHandlers.sessionForkToEngine(this.sessionControlHost(), params);
      case 'session.engineSwitchPlan':
        return sessionControlHandlers.sessionEngineSwitchPlan(this.sessionControlHost(), params);
      case 'sidechat.open':
        return sessionControlHandlers.sidechatOpen(this.sessionControlHost(), params);
      case 'sidechat.close':
        return this.sidechatClose(params);
      case 'approval.respond':
        return sessionControlHandlers.approvalRespond(this.sessionControlHost(), params);
      case 'notification.markRead':
        return this.deps.notifications.markRead(str(params.id, 'id', 128));
      case 'notification.markReadForSession':
        return this.deps.notifications.markReadForSession(str(params.sessionId, 'sessionId', 128));
      case 'notification.markAllRead':
        return this.deps.notifications.markAllRead();
      case 'notification.clearRead':
        return this.deps.notifications.clearRead();
      case 'cron.trigger':
        return cronSkillHandlers.cronTrigger(this.cronSkillHost(), params);
      case 'cron.railAct':
        return cronSkillHandlers.cronRailAct(this.cronSkillHost(), params);
      // ---------------------------------------------------------- 远程终端
      case 'terminal.open':
        return deviceHandlers.terminalOpen(this.deviceHost(), params);
      case 'terminal.input':
        return deviceHandlers.terminalInput(this.deviceHost(), params);
      case 'terminal.resize':
        return deviceHandlers.terminalResize(this.deviceHost(), params);
      case 'terminal.dispose':
        return deviceHandlers.terminalDispose(this.deviceHost(), params);
      case 'terminal.list':
        return deviceHandlers.terminalList(this.deviceHost(), params);
      case 'terminal.attach':
        return deviceHandlers.terminalAttach(this.deviceHost(), params);
      case 'terminal.detach':
        return deviceHandlers.terminalDetach(this.deviceHost(), params);
      // ---------------------------------------------------------- 画面观测/接管
      case 'screencast.subscribe':
        return deviceHandlers.screencastSubscribe(this.deviceHost(), params, ctx);
      case 'screencast.unsubscribe':
        return deviceHandlers.screencastUnsubscribe(this.deviceHost(), params, ctx);
      case 'screencast.snapshot':
        return deviceHandlers.screencastSnapshot(this.deviceHost(), params);
      case 'screencast.input':
        return deviceHandlers.screencastInput(this.deviceHost(), params, ctx);
      case 'screencast.unlockInput':
        return deviceHandlers.screencastUnlockInput(this.deviceHost(), params, ctx);
      case 'screencast.stat':
        return deviceHandlers.screencastStat(this.deviceHost(), params);
      case 'xagent.tasks':
      case 'xagent.dispatchReturn':
      case 'xagent.cancel':
      case 'xagent.composerPresence':
        return dispatchXAgentRpc(method, params, {
          xagent: this.deps.xagent,
          requireSession: (id) => requireRemoteSession(this.deps.sessions, id),
        });
      default:
        throw new RemoteError(-32601, 'method_not_found');
    }
  }

  /** 摘要缓存：key = `${sessionId}`，值带消息文件签名（mtimeMs:size）——
   *  签名未变直接复用，避免每次 refreshAll 都整读+JSON.parse 全部历史。 */
  private digestCache = new Map<string, { stamp: string; digest: SessionDigest }>();

  /** 远端发起中的压缩会话：防重入 —— codex/KAP 提交即返回，状态尚未翻到
   *  running 的窗口里仅靠 meta.status 拦不住连点/多设备重复触发。 */
  private readonly compactingSessions = new Set<string>();

  private publicSettings(): PublicSettings {
    return toPublicSettings(this.deps.settings.get());
  }

  /** subagent.getApplyStatus — 子代理配置生效进度的**全量快照**（每个有子代理
   *  能力的引擎都出条目，含 pending=0）。手机端在连接 / 回前台刷新时拉取：
   *  subagent.applyStatus 实时事件只覆盖在线窗口，断线期间归零或新排队的引擎
   *  补不回来 —— 没有这个快照，设置页会一直挂着永不收敛的假排队。 */
  private subagentApplyStatus(): { statuses: SubagentApplyStatus[] } {
    return { statuses: this.deps.sessions.subagentApplyStatusSnapshot() };
  }

  /** settings.update — 手机端修改公开设置。只接受 PublicSettings 白名单字段，
   *  内部与当前值合并后写回，避免冲掉 browserUse 等未投影的内部字段。 */
  private updateSettings(params: Record<string, unknown>): PublicSettings {
    const current = this.deps.settings.get();
    const sanitized = sanitizeRemotePublicPatch(params, current);
    if (!sanitized) throw new RemoteError(-32602, 'invalid_params');
    // 公共写入链（权威 before / 增量命令字段落成最终数组 / 落库 / 语言·子代理·
    // 内置代理·kimi·费率副作用）收口在应用服务层，与桌面 `IPC.settingsSet` 共用
    // 同一实现；这里只保留 RPC 专属的派生投影副作用（目录缓存作废 + runtime 重推）
    // 与跨端广播。before 必须取服务返回的权威前值，不得用本地快照替代。
    const { before, next } = this.applications().settings.update(sanitized);
    if (!this.deps.managedSettingsBroadcast) {
      this.domainEvents().emit({ type: 'settings.changed', next, before });
    }
    return toPublicSettings(next);
  }

  /** 模型展示黑名单变更后的副作用（**两条写入路径共用**：手机 RPC `settings.update`
   *  与桌面 `IPC.settingsSet`）。少接一条就会出现「一端改了、另一端静默不生效」——
   *  与 `builtinAgentSwitches` 当年踩的是同一个坑（见 `src/main/app/updateSettings.ts`
   *  的类注释：双端共用同一份写入链，任一端漏接即静默失效）。
   *
   *  两件必须做的事（少任一件用户都会看到「点了没反应」）：
   *   ① 作废聚合目录缓存：`models`（选择面）与 `visibility.rows`（管理面）都由黑名单
   *      派生，60s TTL 内命中旧缓存会让两端都看到改动前的目录；
   *   ② 重推各会话 runtime：手机端选择器读的是 `session.runtime.models.available`，
   *      而它是**服务端**按黑名单过滤好的（remoteService.filterHiddenModels）——
   *      不重推的话，刚隐藏的模型会一直留在手机端会话内的模型选择器里，直到下一次
   *      引擎自己发 models.update（可能永远不来）。
   *
   *  判据用 `hiddenModelsChanged`（排序后比对）而非「键存在」：手机端每次提交都是
   *  增量，但同一集合的重复提交不该触发几十个会话的整份 runtime 重推。 */
  applyHiddenModelsSideEffects(before: AppSettings | undefined, next: AppSettings): void {
    // `before` 缺省 = 该写入路径没带前值（workspace.* 等四条，本就不改黑名单）。
    // 这里**主动容忍 undefined** 而不是靠调用点的 `if (before)`：那条守卫一旦被删掉，
    // 就会在设置写入路径上抛 TypeError（把「改设置」整条链打断），而单测覆盖不到
    // index.ts 的启动闭包 —— 把安全性做进被调方，删守卫也只会退化成「跳过副作用」。
    if (!before) return;
    if (!hiddenModelsChanged(before, next)) return;
    invalidateEngineSettingsCatalog();
    for (const meta of this.deps.sessions.list()) {
      if (isRemoteEventVisible(meta)) this.deps.service.pushRuntimeFor(meta.id);
    }
  }

  // ------------------------------------------------------------- 动作实现

  private async sessionSend(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
    const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
    const selections = ingestSelections(this.deps, params.selections);
    if (!text.trim() && !hasAttachments && !selections.length) throw new RemoteError(-32602, 'invalid_params: text');
    const nonce = str(params.nonce, 'nonce', 64);
    if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');

    // busy 预检：running/awaiting 一律拒绝（手机端转排队）。starting 放行 ——
    // 与桌面渲染层 sendPromptTo 同语义：主进程 prompt 会先等引擎启动完再投递；
    // 若把 starting 折进队列，新建会话没有可依赖的 turn.ended 触发点，首条消息会滞留。
    // closed 不拦 —— 桌面语义里它是懒挂起标记，prompt 会自动复活（同桌面行为）。
    if (meta.status === 'running' || meta.status === 'awaiting') {
      throw new RemoteError(4009, 'busy');
    }
    if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');

    // nonce 去重：同 nonce 重试复用同一 messageId，绝不二次投递。
    // 响应已改为即时返回（见下），TTL 只覆盖网络层重试窗口。
    const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
    const existing = sendInFlight.get(key);
    if (existing) return existing.promise;

    // 附件（手机图片 + 文档）：先分类校验再落盘，失败即整个请求报错（不产生半条消息）。
    // 文件引用（魔法贴）：会话工作区边界校验（resolveSessionFs），合并进消息附件。
    const fileRefPaths = ingestFileAttachments(this.deps, meta, params.fileAttachments);
    const attachmentPaths = [
      ...(await ingestAttachments(this.deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
      ...fileRefPaths,
    ];

    // ⚠ 不能 await prompt()：adapter.prompt 语义 = 等到回合结束才 resolve
    // （实测长回合 871s），await 会把 RPC 拖过手机端超时 → 手机误判失败、
    // 撤气泡回显输入框。与桌面渲染层同构：announce 后台投递、状态走事件推送。
    const messageId = randomUUID();
    autoTitleRemote(this.deps, meta.id, text, fileRefPaths, selections);
    // 思考深度所见即所得：与桌面 sendPromptTo 同解析口径。会话显式选档优先；
    // 未显选时 codex/kimi/claude/omp 下发 buildRuntimeView 解析出的默认档，
    // opencode/dsh 无默认声明则不下发、跟随引擎当前档。
    const effort = this.deps.service.promptEffort(meta);
    // sidechat 只读护栏（kimi/opencode）与选区信封仅随引擎正文下发；气泡保留 displayText（含胶囊标记）。
    const selPrefix = selections.length ? serializeSelections(selections) : '';
    const sidechatPrefix = meta.sidechat && sidechatNeedsGuard(meta.engine) ? `${SIDECHAT_GUARD}\n\n` : '';
    const engineText = `${sidechatPrefix}${selPrefix}${text}`;
    // displayText 保持引擎下发文本与气泡文本双轨；投递中止由 session.dispatchAborted 收敛 pending。
    this.deps.xagent?.onParentUserTurn(meta.id);
    void sessions
      .prompt(meta.id, engineText, attachmentPaths.length ? attachmentPaths : undefined, effort, messageId, 'user', {
        displayText: text,
        ...(selections.length ? { selections } : {}),
      })
      .then((delivery) => {
        if (!delivery.delivered) {
          log.warn(SCOPE, 'remote send dispatch aborted before reaching engine', {
            sessionId: meta.id,
            messageId,
            reason: delivery.reason,
            persisted: delivery.persisted,
            phase: delivery.phase,
          });
        }
      })
      .catch((err) => {
        log.error(SCOPE, 'remote send dispatch failed', { sessionId: meta.id, messageId }, err instanceof Error ? err : undefined);
      });
    log.info(SCOPE, 'session send accepted', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length });

    const result = { accepted: true as const, messageId };
    const entry: SendInFlightEntry = { promise: Promise.resolve(result) };
    sendInFlight.set(key, entry);
    setTimeout(() => {
      if (sendInFlight.get(key) === entry) sendInFlight.delete(key);
    }, SEND_DEDUPE_TTL_MS).unref();
    return result;
  }

  /** session.goalSet：手机端提交引擎原生 Goal（桌面 Composer 目标模式发送同语义）。
   *  busy 预检：具备中途替换能力（goalLiveEdit）的引擎放行直发（替换原 goal 继续
   *  任务）；其余同 session.send（4009 → 手机转排队，goal 标记随队列项落桌面 FIFO，
   *  派发时走 setGoalTo）；nonce 去重同 send（超时重试复用原 nonce 防重复创建）。
   *  objective 先经 user.echo(sentAsGoal) 落账再下发 —— 引擎 goal 通道不产出用户
   *  消息，不落账则目标文本在手机/桌面消息流里都不可见（渲染层无远程撤气泡通道，
   *  故顺序同 send：先 echo 后投递，失败后残留气泡仍是用户真实输入）。
   *  与 prompt 不同，setGoal await 的只是目标创建（含懒启动/视觉转写/首回合认领），
   *  不是回合执行，可直接随 RPC 返回结果让手机端感知失败。 */
  private async sessionGoalSet(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSession(sessions, params.sessionId);
    const objective = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
    const goalSelections = ingestSelections(this.deps, params.selections);
    if (!objective.trim() && !goalSelections.length) throw new RemoteError(-32602, 'invalid_params: text');
    const nonce = str(params.nonce, 'nonce', 64);
    if (!NONCE_RE.test(nonce)) throw new RemoteError(-32602, 'invalid_params: nonce');
    // 中途替换能力（goalLiveEdit，codex 线程级元数据与回合正交）：busy 也放行
    // 直发 —— 这是「替换原 goal 继续任务」而非排队等新 goal。不支持的引擎维持
    // 4009（手机转排队，回合结束后按 goal 补发）。投递在途/回退中仍一律拦截。
    const liveEdit = meta.capabilities?.goalLiveEdit ?? engineSupportsGoalLiveEdit(meta.engine);
    if (!liveEdit && (meta.status === 'running' || meta.status === 'awaiting')) {
      throw new RemoteError(4009, 'busy');
    }
    if (sessions.isDispatching(meta.id) || sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'busy');
    const key = `${ctx.deviceId}|${meta.id}|${nonce}`;
    const existing = goalInFlight.get(key);
    if (existing) return existing.promise;
    const goalFileRefPaths = ingestFileAttachments(this.deps, meta, params.fileAttachments);
    const attachmentPaths = [
      ...(await ingestAttachments(this.deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
      ...goalFileRefPaths,
    ];
    const engineObjective = (goalSelections.length ? serializeSelections(goalSelections) : '') + objective;
    const promise = (async (): Promise<{ accepted: true; messageId: string }> => {
      const messageId = randomUUID();
      autoTitleRemote(this.deps, meta.id, objective, goalFileRefPaths, goalSelections);
      sessions.announceUser(
        meta.id,
        objective,
        attachmentPaths.length ? attachmentPaths : undefined,
        messageId,
        { sentAsGoal: true, ...(goalSelections.length ? { selections: goalSelections } : {}) },
      );
      try {
        // userMessageId 必须传：setGoalInner 落库后若投递失败会按该 id 回滚这条
        // 「Sent as goal」气泡。旧实现漏传 → 守卫不成立 → 手机端报失败并撤气泡、
        // 而**桌面库里那条气泡仍在**，用户按提示重发即产生第二条同文本消息
        //（2026-10-01 审核发现的「已落库却报失败」错位）。
        await sessions.setGoal(
          meta.id,
          engineObjective,
          attachmentPaths.length ? attachmentPaths : undefined,
          messageId,
          undefined,
          undefined,
          goalSelections.length ? { selections: goalSelections, displayText: objective } : undefined,
        );
        this.deps.xagent?.onParentUserTurn(meta.id);
      } catch (err) {
        // 业务错误透传 message（同 sessionUndo 的 4000 模式）：kimi「已有进行中的
        // Goal，请先停止当前回合再改目标」/「引擎不支持原生 Goal」这类可操作指导
        // 若被统一 -32603 掩码吞掉，手机端只剩「目标创建失败」无从知道怎么办。
        throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 160));
      }
      log.info(SCOPE, 'session goal set via remote', { sessionId: meta.id, chars: objective.length, attachments: attachmentPaths.length });
      return { accepted: true as const, messageId };
    })();
    const entry: SendInFlightEntry = { promise };
    goalInFlight.set(key, entry);
    // 去重台账只承担「网络层重试窗口」——失败结果不应被后续重试复用，立即撤账。
    promise.catch(() => {
      if (goalInFlight.get(key) === entry) goalInFlight.delete(key);
    });
    setTimeout(() => {
      if (goalInFlight.get(key) === entry) goalInFlight.delete(key);
    }, SEND_DEDUPE_TTL_MS).unref();
    return promise;
  }

  /** 引擎目录 → runtime 兜底表（RemoteService.buildRuntimeView 消费）：**思考档位**
   *  与**模型展示名**。codex 无 catalog 也补通用四档（桌面选择器同款兜底）；
   *  kimi 取 KAP 目录、命不中再回落 config 别名表；opencode/dsh 运行时目录无声明
   *  也保持隐藏。
   *
   *  展示名只有引擎目录里有（手机端不持有目录）—— 缺这份投影时手机端只能显示
   *  原始 slug（provider 前缀剥掉后的技术 id），用户在目录里改的名字两端不一致。
   *  目录**确无展示名**才清表（回落原始 slug）；拉取失败一律跳过，保留旧表防抖动。 */
  private async hydrateEngineCatalog(meta: SessionMeta): Promise<void> {
    try {
      const snap = await loadEngineConfigsSnap(false, this.deps.settings);
      type HydratedCatalog = {
        efforts?: string[];
        defaultEffort?: string;
        catalog?: ReadonlyArray<{ slug: string; displayName?: string }>;
      };
      const hydrateFromRuntimeCatalog = async (
        fetchCat: (() => Promise<{ error?: string; models: ReadonlyArray<{ slug: string; displayName?: string }> }>) | undefined,
      ): Promise<HydratedCatalog> => {
        const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
        const cat = fetchCat ? await fetchCat().catch(() => null) : null;
        return {
          efforts: info?.efforts,
          defaultEffort: info?.defaultEffort,
          ...(cat && !cat.error ? { catalog: cat.models } : {}),
        };
      };
      const hydrators: Record<EngineModelCatalogSource, () => Promise<HydratedCatalog>> = {
        'codex-config': async () => {
          const models = snap.codex.catalogModels;
          const entry = models?.find((m) => m.slug === meta.modelId);
          const efforts = entry?.efforts ?? CODEX_FALLBACK_EFFORTS;
          const defaultEffort = [snap.codex.reasoningEffort, entry?.defaultEffort, 'medium'].find((e) => e && efforts?.includes(e)) ?? efforts[efforts.length - 1];
          return { efforts, defaultEffort, ...(models ? { catalog: models } : {}) };
        },
        'kimi-catalog': async () => {
          // KAP 目录是引擎权威面（含未在 config.toml 声明过的模型）：展示名与思考
          // 档位同源取一次（server 级共享缓存）。目录缺该 id（用户自建别名）时回落
          // config 别名表 —— 别名即展示名，alias/model 两个键都命中。
          const entries = await this.deps.sessions.kimiCatalog().catch(() => []);
          const entry = entries.find((m) => m.model === meta.modelId);
          const cfg = snap.kimi.providers
            .flatMap((p) => p.models)
            .find((m) => m.model === meta.modelId || m.alias === meta.modelId);
          const efforts = entry?.efforts ?? cfg?.efforts;
          const defaultEffort = entry?.defaultEffort ?? cfg?.defaultEffort;
          let catalog: ReadonlyArray<{ slug: string; displayName?: string }> | undefined;
          // alias guard（与桌面 @shared/engineModelCatalog 的 kimi 分支同判据，契约 260 双端同构）
          if (entries.length) {
            const cfgs = snap.kimi.providers.flatMap((p) => p.models);
            catalog = entries
              .map((m) => ({ slug: m.model, displayName: m.displayName }))
              .filter((e) => {
                if (!e.displayName) return true;
                const matched = cfgs.find((c) => c.alias === e.slug);
                return matched?.model !== e.displayName;
              });
            const providers: Record<string, string> = {};
            for (const m of entries) if (m.provider) providers[m.model] = m.provider;
            if (Object.keys(providers).length) this.deps.service.setModelProviders('kimi', providers);
          }
          return { efforts, defaultEffort, catalog };
        },
        'claude-aliases': async () => ({ efforts: CLAUDE_EFFORTS, defaultEffort: 'max' }),
        'omp-catalog': async () => hydrateFromRuntimeCatalog(() => fetchOmpCatalogCached()),
        'pi-probe': async () => {
          const settled = snap.pi?.installed
            ? await settleSegment(
                warmPiCatalog({ explicitPath: this.deps.settings.get().piCliPath, force: false }).then(piCatalogSnapshotFromProbe),
                PI_CATALOG_BUDGET_MS,
                'pi',
              )
            : null;
          if (settled?.error && settled.models.length === 0) {
            const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
            return { efforts: info?.efforts, defaultEffort: info?.defaultEffort };
          }
          const identity = settled?.cliIdentity || undefined;
          const info = await this.deps.sessions.engineEffortsFor(meta.engine, meta.modelId);
          const piCatalog = getPiCatalog(identity);
          return {
            efforts: info?.efforts,
            defaultEffort: info?.defaultEffort,
            catalog: piCatalog?.models.map((m) => ({
              slug: m.slug,
              provider: m.provider,
              modelID: m.modelID,
              displayName: m.displayName,
              contextWindow: m.contextWindow,
              efforts: m.thinkingLevels,
              defaultEffort: m.defaultEffort,
            })),
          };
        },
        'antigravity-probe': () =>
          hydrateAntigravityAccountCatalog(
            this.deps.settings.get().antigravityCliPath,
            meta.antigravityAccountSlot,
            meta.modelId,
            settleSegment,
            (modelId, catalogKey) => this.deps.sessions.engineEffortsFor(meta.engine, modelId, catalogKey),
          ),
        'opencode-catalog': () => hydrateFromRuntimeCatalog(this.deps.opencodeHost ? () => this.deps.opencodeHost!.getCatalog(false) : undefined),
        'dsh-catalog': () => hydrateFromRuntimeCatalog(this.deps.dshCatalog ? () => this.deps.dshCatalog!.get(false) : undefined),
      };
      const source = ENGINE_MANIFESTS[meta.engine].modelCatalogSource;
      const { efforts, defaultEffort, catalog } = await hydrators[source]();
      if (efforts?.length) this.deps.service.setThinkingFallback(meta.engine, meta.modelId, efforts, defaultEffort);
      if (catalog) {
        this.deps.service.setModelLabels(meta.engine, modelLabelsFrom(catalog));
        // 模型列表兜底投影（契约 380）：fork 后 warmUp 完成前手机端模型抽屉
        // 也能选到目标引擎全目录（「换大模型」不至于只剩当前模型一条）。
        this.deps.service.setModelFallback(meta.engine, catalog.map((m) => m.slug));
      }
    } catch {
      /* 目录探测失败静默（codex/claude/omp 仍有 buildRuntimeView 静态兜底） */
    }
  }

  private pushRuntime(sessionId: string): void {
    this.deps.service.pushRuntimeFor(sessionId);
  }

  /** 远端新建会话（与桌面 NewSessionView 对齐）：cwd='' → 纯聊天 scratch；
   *  cwd=已有项目目录 → work 会话；workspaceId → 多目录工作区会话。
   *  模型/权限等跟随桌面默认链；信任门在 sessions.create 内统一把关。
   *  响应携带完整 SessionSummary：手机端可立即插入本地会话列表并跳转渲染，
   *  省掉「创建 → 再拉 session.list」的第二个往返；旧版手机端忽略多余字段。 */
  private async sessionCreate(params: Record<string, unknown>): Promise<{ sessionId: string; session: SessionSummary }> {
    const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
    const engines = await this.engineList(false);
    const info = engines.find((e) => e.id === engineId);
    if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 80) : undefined;
    // cwd / workspaceId 二选一：工作区优先（同桌面 create 语义，folders[0] 为 cwd）。
    let cwd = '';
    if (typeof params.cwd === 'string' && params.cwd.trim()) {
      cwd = params.cwd.trim();
      if (cwd.length > 1024 || cwd.includes('\0')) throw new RemoteError(-32602, 'invalid_params: cwd');
    }
    let workspaceId: string | undefined;
    if (typeof params.workspaceId === 'string' && params.workspaceId) {
      workspaceId = params.workspaceId.slice(0, 128);
      if (!this.deps.settings.get().workspaces.some((w) => w.id === workspaceId)) {
        throw new RemoteError(-32602, 'workspace_not_found');
      }
    }
    try {
      const created = await this.deps.sessions.create({
        engine: engineId,
        cwd: workspaceId ? '' : cwd,
        ...(workspaceId ? { workspaceId } : {}),
        title,
        permissionMode: this.deps.settings.get().defaultPermissionMode,
        planMode: this.deps.settings.get().defaultPlanMode,
        // dsh agent preset（仅 dsh 消费）：手机端新建页的模式选择据此下发。
        // 缺省不传 → sessions.create 的默认链（engineDefaults.dsh.agentPreset
        // → dsh 侧 roster 默认）。长度上限与桌面同口径（engineDefaults 的 64）。
        ...(engineSupportsAgentPreset(engineId) && typeof params.agentPreset === 'string' && params.agentPreset.trim()
          ? { agentPreset: params.agentPreset.trim().slice(0, 64) }
          : {}),
        // 手机端隔离 worktree 创建入口：布尔透传（不可用目录由主进程类型化报错）。
        ...(params.worktree === true ? { worktree: { mode: 'new' as const } } : {}),
      });
      const session = toSessionSummary(created);
      // 桌面侧栏/托盘立即出现新会话（不等 sessions.json 防抖落盘）；
      // 创建端直接拿响应；其他在线手机端先收到 session.updated 立即上屏。
      this.deps.sessions.notifyMetasChanged();
      this.deps.service.push('session.updated', session);
      log.info(SCOPE, 'session created via remote', { sessionId: created.id, engineId, chatMode: created.chatMode, workspaceId });
      return { sessionId: created.id, session };
    } catch (err) {
      // 未信任目录：映射为可识别错误码并携带 engine/cwd —— 手机端可就地
      // 弹「信任并创建」（trust.confirm 后重试），不必再退回桌面端操作。
      if (err instanceof UntrustedWorkspaceError) {
        throw new RemoteError(4030, 'workspace_untrusted', { engine: err.engine, cwd: err.cwd });
      }
      // worktree 类型化错误：保留 WORKTREE_ 前缀 message 透给手机端归因展示
      // （非 RemoteError 会被 remoteService 统一掩码成 internal_error）。
      if (err instanceof WorktreeError) {
        throw new RemoteError(-32602, err.message);
      }
      throw err;
    }
  }

  /** session.setArchived — 手机端左滑归档与撤销还原。
   *  archived=true 时 busy 拦截同桌面 chatStore.archiveSession 口径：starting/running、
   *  发送在途（dispatching/undoing）、宿主名下有进行中赛马 → 4009，手机端提示后
   *  卡片弹回不归档。archived=false 时支持对已归档会话执行还原撤销。
   *  成功后 touch→persistMetas→onMetasChanged 链路自动推 session.listChanged 对账。 */
  private sessionSetArchived(params: Record<string, unknown>): Record<string, never> {
    const sessions = this.deps.sessions;
    const archived = params.archived !== undefined ? Boolean(params.archived) : true;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) throw new RemoteError(-32602, 'invalid_params');
    const meta = archived
      ? requireRemoteSession(sessions, sessionId)
      : sessions.list().find((s) => s.id === sessionId && !s.sidechat && !s.raceId);
    if (!meta) throw new RemoteError(4004, 'session not found');
    if (archived) {
      // 锁定对话不可归档：4011 让手机端明确提示「先解锁」，并回滚乐观移除。
      if (meta.locked) throw new RemoteError(4011, 'locked');
      const raceActive =
        this.deps.race?.list().some((g) => g.parentSessionId === meta.id && isRaceActive(g)) ?? false;
      if (
        meta.status === 'starting' ||
        meta.status === 'running' ||
        // awaiting（引擎正等用户应答）必须一并拦：此刻归档不停引擎，随后删除会让
        // 等在 turn.ended 上的调用方永远等不到终态（与 SessionManager.setArchived
        // 的主进程兜底同口径，双端拉平）。
        meta.status === 'awaiting' ||
        sessions.isDispatching(meta.id) ||
        sessions.isUndoing(meta.id) ||
        raceActive
      ) {
        throw new RemoteError(4009, 'busy');
      }
    }
    // 级联（会话→定时任务→归档时通知置已读）收口在应用服务层，与桌面 IPC 同一实现；
    // 远程守卫（可见性/locked/busy）留在上面，不做端内重复实现。
    this.applications().sessionLifecycle.archive(meta.id, archived);
    log.info(SCOPE, archived ? 'session archived via remote' : 'session unarchived via remote', { sessionId: meta.id });
    return {};
  }

  /** session.delete — 手机归档页彻底删除。只允许删除已归档普通会话；级联清理
   *  （通知已读、定时任务、赛马侧后台挂起标记、会话本体）与桌面 IPC 同一应用服务。 */
  private async sessionDelete(params: Record<string, unknown>): Promise<Record<string, never>> {
    const meta = requireArchivedRemoteSession(this.deps.sessions, params.sessionId);
    // 与迁移前一致：远程删除不传 opts（隔离工作区未合流时由 SessionManager 拒绝）。
    await this.applications().sessionLifecycle.delete(meta.id);
    log.info(SCOPE, 'session deleted via remote', { sessionId: meta.id });
    return {};
  }

  /** session.setSubagentModel — 手机端改某会话的子代理角色模型（会话级覆盖）。
   *  与桌面同一条主进程链路（meta.subagentOverrides + 空闲挂起生效），不做第二套。
   *  引擎级作用域（opencode/kimi）拒绝：那两个只能在设置页改全局角色表。
   *  响应附带生效真值：setSubagentModel 内部已同步完成「空闲即挂起 / 忙则排队」，
   *  sessionPending 是「本会话这次改动」是否仍在等收尾；applyStatus 是引擎级计数
   *  （供报数）。手机端据此把「操作成功」细分成「已生效 / N 个对话结束后生效」——
   *  只回中性成功，用户无从知道改动有没有落地。
   *  sidechat 分支恒不挂起（留给自身生命周期读新配置）：spawn 级引擎的进程若在跑，
   *  下一条消息仍用旧模型，报「已生效」是谎报 → 不附字段，手机端回落中性文案。
   *  旧桌面整体无这两个字段，手机端同样回落。 */
  private async sessionSetSubagentModel(
    params: Record<string, unknown>,
  ): Promise<{ applyStatus?: SubagentApplyStatus; sessionPending?: boolean }> {
    const sessions = this.deps.sessions;
    const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
    assertNotUndoing(sessions, meta);
    const cap = subagentCapability(meta.engine);
    if (cap?.scope === 'global') {
      throw new RemoteError(-32602, `invalid_params: ${meta.engine} subagent models are engine-wide`);
    }
    const slug = str(params.slug, 'slug', 64);
    const model = str(params.model, 'model', 256);
    await sessions.setSubagentModel(meta.id, meta.engine, slug, model);
    this.pushRuntime(meta.id);
    if (meta.sidechat && !cap?.hotApply) return {};
    const applyStatus = sessions.subagentApplyStatusSnapshot().find((s) => s.engine === meta.engine);
    return {
      ...(applyStatus ? { applyStatus } : {}),
      sessionPending: sessions.subagentApplyPendingFor(meta.engine, meta.id),
    };
  }

  /** sidechat.close — 删除分支会话（阅后即焚，同桌面关 tab 语义）。
   *  只放行 sidechat 会话：普通会话的删除能力不开放给手机。
   *  级联与桌面/手机普通删除共用同一应用服务（通知→定时任务→赛马标记→会话本体），
   *  避免阅后即焚分支漏清绑定任务/后台挂起标记。 */
  private async sidechatClose(params: Record<string, unknown>): Promise<Record<string, never>> {
    const sessions = this.deps.sessions;
    const sessionId = str(params.sessionId, 'sessionId', 128);
    const meta = sessions.list().find((s) => s.id === sessionId);
    if (!meta || !meta.sidechat) throw new RemoteError(4004, 'session not found');
    await this.applications().sessionLifecycle.delete(meta.id);
    log.info(SCOPE, 'sidechat closed via remote', { sessionId: meta.id });
    return {};
  }

  private raceHost(): raceHandlers.RpcRaceHost {
    return { deps: this.deps };
  }

  private emitSettingsChanged(next: AppSettings, before?: AppSettings): void {
    if (this.deps.managedSettingsBroadcast) return;
    this.domainEvents().emit({ type: 'settings.changed', next, ...(before ? { before } : {}) });
  }

  private worktreeFsHost(): worktreeFsHandlers.RpcWorktreeFsHost {
    return {
      deps: this.deps,
      sessionSend: (p, c) => this.sessionSend(p, c),
      emitSettingsChanged: (n, b) => this.emitSettingsChanged(n, b),
    };
  }

  private deviceHost(): deviceHandlers.RpcDeviceHost {
    return { deps: this.deps };
  }

  private cronSkillHost(): cronSkillHandlers.RpcCronSkillHost {
    return { deps: this.deps, emitSettingsChanged: (n, b) => this.emitSettingsChanged(n, b) };
  }

  private sessionReadHost(): sessionReadHandlers.RpcSessionReadHost {
    return {
      deps: this.deps,
      digestCache: this.digestCache,
      compactingSessions: this.compactingSessions,
      hydrateEngineCatalog: (m) => this.hydrateEngineCatalog(m),
    };
  }

  private sessionControlHost(): sessionControlHandlers.RpcSessionControlHost {
    return {
      deps: this.deps,
      compactingSessions: this.compactingSessions,
      engineList: (f) => this.engineList(f),
      hydrateEngineCatalog: (m) => this.hydrateEngineCatalog(m),
      pushRuntime: (id) => this.pushRuntime(id),
    };
  }

  /** 定时任务推送与部分测试直调入口的薄委托。 */
  pushCronUpdated(): RemoteCronTask[] {
    return cronSkillHandlers.pushCronUpdated(this.cronSkillHost());
  }

  pushCronRunsUpdated(): void {
    cronSkillHandlers.pushCronRunsUpdated(this.cronSkillHost());
  }

  private ingestFileAttachments(meta: SessionMeta, raw: unknown): string[] {
    return ingestFileAttachments(this.deps, meta, raw);
  }
  private slashList(params: Record<string, unknown>) {
    return cronSkillHandlers.slashList(this.cronSkillHost(), params);
  }
  private fsResolve(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsResolve(this.worktreeFsHost(), params);
  }
  private fsRead(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsRead(this.worktreeFsHost(), params);
  }
  private fsWrite(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsWrite(this.worktreeFsHost(), params);
  }
  private fsExists(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsExists(this.worktreeFsHost(), params);
  }
  private fsGitBase(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsGitBase(this.worktreeFsHost(), params);
  }
  private fsTree(params: Record<string, unknown>) {
    return worktreeFsHandlers.fsTree(this.worktreeFsHost(), params);
  }
  private sessionMessageBody(params: Record<string, unknown>) {
    return sessionReadHandlers.sessionMessageBody(this.sessionReadHost(), params);
  }
  private raceCreate(params: Record<string, unknown>) {
    return raceHandlers.raceCreate(this.raceHost(), params);
  }
  private raceMessages(params: Record<string, unknown>) {
    return raceHandlers.raceMessages(this.raceHost(), params);
  }
  private raceMessageBody(params: Record<string, unknown>) {
    return raceHandlers.raceMessageBody(this.raceHost(), params);
  }
  private raceWorkflowTranscript(params: Record<string, unknown>) {
    return raceHandlers.raceWorkflowTranscript(this.raceHost(), params);
  }
  private raceArtifact(params: Record<string, unknown>) {
    return raceHandlers.raceArtifact(this.raceHost(), params);
  }
  private raceStopRole(params: Record<string, unknown>) {
    return raceHandlers.raceStopRole(this.raceHost(), params);
  }
  private raceUpdateRole(params: Record<string, unknown>) {
    return raceHandlers.raceUpdateRole(this.raceHost(), params);
  }
}
