/**
 * Session, trust, tower, outbox, and xagent IPC domain registration.
 */

import { BrowserWindow, ipcMain } from 'electron';
import type { AnswerPermissionRequest, MarkReadOptions, OutboxEnqueueRequest, SessionCreateRequest, SessionPromptRequest, SessionRaceResultPatchRequest, SessionSearchRequest, TrustCheckRequest, TrustConfirmRequest } from '@shared/ipc';
import { CONFIRM_REBUILD_ERROR_TAG, CONFIRM_REBUILD_REQUIRED_CODE, type SwitchProviderRequest } from '@shared/codexProvider';
import { IPC } from '@shared/ipc';
import type { EngineId, EngineSwitchOptions, GoalControlAction, PermissionMode, QueuedMessage } from '@shared/types';
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import { exportSessionLogBundle } from '../engine/sessionLogExport';
import { exportSessionToMarkdown } from '../engine/sessionExport';
import type { OutboxMoveDirection } from '../outbox';
import { assertHarnessIpcAllowed } from '../devHarness/isolationPolicy';
import { trustService } from '../trust/trustService';
import { MAX_MARK_READ_BATCH } from '../app/sessionDispatch';
import { projectMetaForBroadcast } from '../engine/session/sessionTypes';
import { handleIpc as handle } from '../util/ipcHandle';
import { AppCodedError } from '../app/appResult';
import { L } from '../i18n';
import { waitForDarwinLoginShellEnv } from '../platform/loginShellPath';
import type { IpcRegisterContext } from './types';

export function registerSessionIpc({ sessions, settings, apps, xagent }: IpcRegisterContext): void {
  handle(IPC.sessionCreate, async (_e, req: SessionCreateRequest) => {
    await waitForDarwinLoginShellEnv();
    return projectMetaForBroadcast(await sessions.create(req));
  });
  handle(IPC.trustCheck, (_e, req: TrustCheckRequest) => trustService.isTrusted(req.engine, req.cwd));
  handle(IPC.trustConfirm, (_e, req: TrustConfirmRequest) => trustService.confirm(req.engine, req.cwd));
  handle(IPC.sessionList, () => sessions.listForBroadcast());
  handle(IPC.sessionPrompt, async (_e, req: SessionPromptRequest) => {
    await waitForDarwinLoginShellEnv();
    return apps.sessionDispatch.prompt({
      sessionId: req.sessionId,
      text: req.text,
      attachments: req.attachments,
      effort: req.effort,
      userMessageId: req.userMessageId,
      origin: req.origin,
      selections: req.selections,
      webDebugCard: req.webDebugCard,
      raceResult: req.raceResult,
      displayText: req.displayText,
      xagentDispatch: req.xagentDispatch,
      sessionLinks: req.sessionLinks,
      sessionLink: req.sessionLink,
      ack: req.ack,
      commandId: req.commandId,
    });
  });
  handle(IPC.sessionCancel, (_e, sessionId: string) => apps.sessionDispatch.cancel(sessionId));
  handle(IPC.sessionCancelSubagents, (_e, sessionId: string, subagentIds: string[]) =>
    apps.sessionDispatch.cancelSubagents(sessionId, subagentIds),
  );
  handle(IPC.sessionRetryCancel, (_e, sessionId: string) => apps.sessionDispatch.cancelAutoRetry(sessionId));
  handle(IPC.sessionRetryNow, (_e, sessionId: string) => apps.sessionDispatch.retryAutoRetryNow(sessionId));
  handle(IPC.sessionWarmUp, async (_e, sessionId: string) => {
    await waitForDarwinLoginShellEnv();
    return sessions.warmUp(sessionId);
  });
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
    apps.subagentRole.setSessionModel({ sessionId, engine, slug, model }),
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
  handle(IPC.sessionSwitchProvider, async (_e, req: SwitchProviderRequest) => {
    try {
      return await sessions.switchProvider(req);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === CONFIRM_REBUILD_REQUIRED_CODE) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`${CONFIRM_REBUILD_ERROR_TAG} ${msg}`);
      }
      throw err;
    }
  });
  handle(IPC.sessionAnswerPermission, (_e, req: AnswerPermissionRequest) =>
    apps.sessionDispatch.answerPermission(req),
  );
  handle(IPC.sessionClose, (_e, sessionId: string) => sessions.close(sessionId));
  handle(IPC.sessionRename, (_e, sessionId: string, title: string) =>
    sessions.rename(sessionId, title),
  );
  handle(IPC.sessionDelete, (_e, sessionId: string, opts?: { worktreeForce?: boolean }) =>
    // 级联（通知→定时任务→赛马标记→会话本体）收口在应用服务层，与手机 RPC 同一实现。
    apps.sessionLifecycle.delete(sessionId, opts),
  );
  handle(IPC.sessionMessagesGet, (_e, sessionId: string) => sessions.getMessagesForDesktop(sessionId));
  handle(IPC.sessionMessagesTail, (_e, sessionId: string, maxTurns?: number) =>
    sessions.getRecentTurnsForDesktop(sessionId, maxTurns),
  );
  handle(IPC.sessionMessageTranscript, (_e, sessionId: string, messageId: string) =>
    sessions.readMessageTranscript(sessionId, messageId),
  );
  handle(IPC.sessionSetActive, (_e, sessionId: string | null) => {
    sessions.noteDesktopActiveSession(sessionId ?? undefined);
  });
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
    sessions.reportSessionIncident(sessionId, 'user-export-logs');
    return exportSessionLogBundle(
      BrowserWindow.fromWebContents(e.sender) ?? undefined,
      meta,
      await sessions.getHydratedMessagesAsync(sessionId),
      settings.get(),
      // 运行期 wire 采集（默认关）：开启过才有；一并带走，省一次「请再导出引擎帧」往返。
      sessions.exportRuntimeWireCapture(sessionId, 'session-log-export'),
    );
  });
  // fork / 切引擎产出新会话时挂「定时任务去向」rail：收口在 SessionDispatchAppService。
  handle(IPC.sessionFork, async (_e, sessionId: string, opts?: { sidechat?: boolean }) =>
    projectMetaForBroadcast(await apps.sessionDispatch.forkSession(sessionId, opts)),
  );
  // Sidechat 转正独立通道（参数白名单仅 sidechatId 与可选 opId，严禁向 sessionFork 塞提权标志，契约 705）。
  handle(IPC.sessionPromoteSidechat, async (_e, sidechatId: string, opId?: string) => {
    if (typeof sidechatId !== 'string' || !sidechatId.trim() || sidechatId !== sidechatId.trim()) {
      throw new AppCodedError('invalid-params', L('会话 ID 无效', 'Invalid session ID'));
    }
    if (opId !== undefined && (typeof opId !== 'string' || !opId.trim() || opId.length > 64)) {
      throw new AppCodedError('invalid-params', L('操作 ID 无效或超过 64 字符', 'Invalid or too-long operation ID'));
    }
    return projectMetaForBroadcast(await apps.sessionDispatch.promoteSidechat(sidechatId, opId));
  });
  // 切引擎预检：纯测量（不建会话/不建 worktree），双端据此决定是否弹决策框。
  handle(IPC.sessionEngineSwitchPlan, (_e, sessionId: string, engine: EngineId, opts?: EngineSwitchOptions) =>
    sessions.planEngineSwitch(sessionId, engine, opts),
  );
  handle(IPC.sessionForkEngine, async (_e, sessionId: string, engine: EngineId, opts?: EngineSwitchOptions) =>
    projectMetaForBroadcast(await apps.sessionDispatch.forkToEngine(sessionId, engine, opts)),
  );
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
  handle(IPC.sessionSteer, (_e, sessionId: string, text: string, attachments?: string[], messageId?: string, displayText?: string, selections?: import('@shared/types').ChatSelection[], xagentDispatch?: import('@shared/xagentDispatch').XAgentDispatchSpec, sessionLinks?: SessionLinkDraftItem[]) =>
    apps.sessionDispatch.steer({ sessionId, text, attachments, messageId, displayText, selections, xagentDispatch, sessionLinks }),
  );
  // 引导中撤回：只撤「已受理、尚未消费」的 steer；'consumed' 如实返回给渲染层
  // 提示「已进入当前回合，无法撤回」（不静默删除队列项）。
  handle(IPC.sessionCancelSteer, (_e, sessionId: string, messageId: string) =>
    apps.sessionDispatch.cancelSteer(sessionId, messageId),
  );
  handle(IPC.sessionGoalSet, (_e, sessionId: string, objective: string, attachments?: string[], userMessageId?: string) =>
    apps.sessionDispatch.setGoal({ sessionId, objective, attachments, userMessageId }),
  );
  handle(IPC.sessionGoalControl, (_e, sessionId: string, action: GoalControlAction) =>
    apps.sessionDispatch.controlGoal(sessionId, action),
  );
  handle(IPC.sessionSetSwarm, (_e, sessionId: string, active: boolean) =>
    sessions.setSwarm(sessionId, active),
  );
  handle(IPC.sessionSwarmSnapshot, (_e, sessionId: string) =>
    sessions.refreshSwarmSnapshot(sessionId, { force: true }),
  );
  handle(IPC.sessionSwarmBoard, (_e, sessionId: string) =>
    sessions.swarmBoardFor(sessionId),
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
  handle(IPC.sessionMarkRead, (_e, sessionId: string, opts?: MarkReadOptions) =>
    opts !== undefined ? apps.sessionDispatch.markRead(sessionId, opts) : apps.sessionDispatch.markRead(sessionId),
  );
  handle(IPC.sessionMarkReadBatch, (_e, sessionIds: string[], opts?: MarkReadOptions) => {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) return [];
    const bounded = sessionIds.slice(0, MAX_MARK_READ_BATCH * 4);
    return opts !== undefined
      ? apps.sessionDispatch.markReadBatch(bounded, opts)
      : apps.sessionDispatch.markReadBatch(bounded);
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

  // 排队队列（outbox）主进程单一真相源：统一经 SessionDispatchAppService 转发 SessionManager。
  handle(IPC.outboxLoad, () => apps.sessionDispatch.outboxSnapshot());
  handle(IPC.outboxSave, (_e, outbox: Record<string, QueuedMessage[]>) => apps.sessionDispatch.outboxReplaceAll(outbox));
  handle(IPC.outboxEnqueue, (_e, req: OutboxEnqueueRequest) => apps.sessionDispatch.outboxEnqueue(req));
  handle(IPC.outboxRemove, (_e, sessionId: string, itemId: string) => apps.sessionDispatch.outboxRemove(sessionId, itemId));
  handle(IPC.outboxMove, (_e, sessionId: string, itemId: string, direction: OutboxMoveDirection) =>
    apps.sessionDispatch.outboxMove(sessionId, itemId, direction),
  );
  handle(IPC.outboxSteer, (_e, sessionId: string, itemId: string) => apps.sessionDispatch.outboxSteer(sessionId, itemId));
  handle(IPC.outboxCancelSteer, (_e, sessionId: string, itemId: string) =>
    apps.sessionDispatch.outboxCancelSteer(sessionId, itemId),
  );

  handle(IPC.xagentTasks, (_e, sessionId: string) => xagent?.listTasksForParent(sessionId) ?? []);
  handle(IPC.xagentParentSignals, () => xagent?.listParentSignals() ?? {});
  handle(IPC.xagentCancel, (_e, taskId: string, parentSessionId?: string) =>
    xagent?.cancelTaskFromUi(taskId, parentSessionId) ?? Promise.resolve(false),
  );
  handle(IPC.xagentReturnDispatch, (_e, parentSessionId: string) =>
    xagent?.dispatchPendingReturn(parentSessionId) ?? Promise.resolve({ dispatched: false, count: 0, reason: 'unavailable' }),
  );
  ipcMain.on(IPC.xagentComposerPresence, (_e, sessionId: string, active: boolean) => {
    try {
      assertHarnessIpcAllowed(IPC.xagentComposerPresence, [sessionId, active]);
    } catch {
      return;
    }
    xagent?.setComposerPresence(sessionId, !!active);
    apps.sessionLink.setComposerPresence(sessionId, !!active);
  });
}
