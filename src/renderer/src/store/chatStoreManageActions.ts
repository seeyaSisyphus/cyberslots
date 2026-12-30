import { MAX_MARK_READ_BATCH } from '@shared/ipc';
import { ABS_PATH_RE, isPathInsideAnyRoot } from '@shared/localLinks';
import { stripIpcError } from '@shared/ipcError';
import {
  indexRacesByHost,
  resolveSessionActivity,
  summarizeHostRaces,
  summarizeHostSidechats,
} from '@shared/sessionActivity';
import { mergeSessionListTitles } from '@shared/remote';
import { sessionRootsOf } from '@shared/sessionRoots';
import type { SessionActivitySnapshot } from '@shared/sessionActivity';
import type { DiffComment, SessionMeta } from '@shared/types';

let nextWorktreeDeleteRequestId = 0;

import { translate, type MsgKey } from '../i18n';
import { rlog } from '../log/logger';
import { clearPromoteSidechatOpId } from './chatStoreSessionActions';
import {
  CHANGES_DISMISS_KEY,
  PLAN_DISMISS_KEY,
  SHADOW_DISMISS_KEY,
  SWARM_DISMISS_KEY,
  TOWER_DISMISS_KEY,
  WORKFLOW_DISMISS_KEY,
  isSidechatRouteAlive,
  persistDiffComments,
  reportFileResolutionFailure,
  resolveDockFocusSidebarPatch,
  resolvePanelPath,
  resolveRightDockHostSessionId,
  resolveSessionFileFromSessions,
  seedEffortsFromMetas,
} from './chatStoreHelpers';
import {
  changePreviewSeq,
  chatRuntimeFlags,
  clearMissionWarmUpTimer,
  getResidentHistoryStats as readResidentHistoryStats,
  pinHistoryRef,
  scheduleEvictSessionHistories,
  unpinHistoryRef,
  WARM_UP_DELAY,
} from './chatStoreRuntime';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import { CTX_OVERFLOW_DISMISS_KEY, persistDismissMap } from './dismissMap';
import { useRaceStore } from './raceStore';
import { useSessionLinkStore } from './sessionLinkStore';
import { captureInteractionRequestTime, reconcileInteractionSessions } from './interactionStateStore';
import { buildStorePatchForRemovedSessions, disposeRemovedSessionsEffects } from './sessionMemoryLifecycle';
import { showToast } from './toastStore';
import { clearXAgentAskReturn } from './xagentStore';
import { peekSessionMemory } from './rightPanelMemoryStore';

/** 单调递增的预览请求序号：避免同毫秒连点同一文件:行号时被 FilePreview 的 path:line:nonce 去重吞掉。 */
let previewNonceSeq = 0;
const nextPreviewNonce = (): number => ++previewNonceSeq;

/** 导航切换时原子清场并保留在途 Git 提交弹窗（防丢锁）。 */
export function resetNavigationOverlayPatch(
  s: ChatState,
  nextShellView: ChatState['shellView'],
): Partial<ChatState> {
  return {
    sidebarSearchOpen: false,
    shellView: nextShellView,
    worktreeMergeSessionId: null,
    ...(s.gitCommitBusy ? {} : { gitCommitDialog: null }),
    engineSwitchOver: null,
    missionZoomSessionId: null,
    navigationEpoch: s.navigationEpoch + 1,
  };
}

/** 切换会话时关闭非忙态的 Git 提交弹窗（避免跨会话悬浮串窗）。 */
export function gitCommitDialogOnSelect(
  s: ChatState,
  nextSessionId: string,
): ChatState['gitCommitDialog'] {
  if (!s.gitCommitBusy && s.gitCommitDialog && s.gitCommitDialog.sessionId !== nextSessionId) {
    return null;
  }
  return s.gitCommitDialog;
}

export type ChatManageActions = Pick<
  ChatState,
  | 'openSidechatBranch'
  | 'setRightPanel'
  | 'warmUpSessionDebounced'
  | 'cancelWarmUpSessionDebounced'
  | 'pinHistory'
  | 'unpinHistory'
  | 'getResidentHistoryStats'
  | 'setMissionZoomSessionId'
  | 'openDashboard'
  | 'markSessionRead'
  | 'markSessionsRead'
  | 'addDiffComment'
  | 'deleteDiffComment'
  | 'markDiffCommentsSent'
  | 'clearSentDiffComments'
  | 'requestFilePreview'
  | 'requestChangePreview'
  | 'requestTurnChangePreview'
  | 'renameSession'
  | 'pinSession'
  | 'lockSession'
  | 'archiveSession'
  | 'deleteSession'
  | 'requestDeleteSession'
  | 'confirmWorktreeDelete'
  | 'closeWorktreeDeleteConfirm'
  | 'openWorktreeMerge'
  | 'closeWorktreeMerge'
  | 'setWorktreeMergeActionError'
  | 'clearWorktreeMergeActionError'
  | 'openGitCommitDialog'
  | 'closeGitCommitDialog'
  | 'openCommitFromMerge'
  | 'returnFromCommitToMerge'
  | 'setGitCommitBusy'
  | 'setGitPushError'
  | 'clearGitPushError'
  | 'refreshWorktreePending'
  | 'bumpWorktreeDirty'
  | 'loadCron'
  | 'saveCron'
  | 'deleteCron'
  | 'runCronNow'
  | 'loadCronRuns'
  | 'cancelCronRun'
  | 'openCronForSession'
  | 'openCronListForSession'
  | 'openCronEdit'
  | 'actCronRail'
>;

/** 单会话归档/删除禁用原因 i18n key（与 `archiveBlocked` 同口径，供侧栏右键菜单与会话顶栏 ⋯ 菜单共用）。 */
export function sessionActionBlockedKey(
  meta: Pick<SessionMeta, 'locked' | 'status'> | undefined,
  activity: Pick<SessionActivitySnapshot, 'raceActive' | 'sidechatActive' | 'inFlight'>,
  kind: 'archive' | 'delete',
): MsgKey | undefined {
  const isDelete = kind === 'delete';
  if (meta?.locked) return isDelete ? 'deleteBlockedLocked' : 'archiveBlockedLocked';
  if (activity.raceActive) return isDelete ? 'deleteBlockedRace' : 'archiveBlockedRace';
  if (activity.sidechatActive) return isDelete ? 'deleteBlockedSidechat' : 'archiveBlockedSidechat';
  if (meta?.status === 'awaiting') return isDelete ? 'deleteBlockedAwaiting' : 'archiveBlockedAwaiting';
  if (meta?.status === 'starting' || (activity.inFlight && meta?.status !== 'running')) {
    return isDelete ? 'deleteBlockedStarting' : 'archiveBlockedStarting';
  }
  if (meta?.status === 'running') return isDelete ? 'deleteBlockedRunning' : 'archiveBlockedRunning';
  return undefined;
}

/** 单会话交互归档/还原包装：保留 `archiveSession` 对批量归档的静默兜底与异常计数口径，
 *  同时为单条 UI 入口捕获主进程拒绝（如侧支正在压缩/竞态活跃）并给出 Toast 提示。 */
export function runSingleSessionArchive(
  archiveFn: (id: string, archived: boolean) => Promise<void>,
  id: string,
  archived: boolean,
): void {
  void archiveFn(id, archived).catch((err) => {
    const detail = stripIpcError(err) || translate(archived ? 'archiveBlockedBusy' : 'unarchiveChat');
    showToast({ message: `⚠ ${detail}`, kind: 'warn' });
  });
}

/** 单会话交互删除包装：走 worktree 预检的 `requestDeleteSession`；脏 worktree 竞态兜底
 *  已由 `deleteSession` 打开确认弹窗，其余异常弹 warn Toast 避免静默无反馈。 */
export function runSingleSessionDelete(
  requestDeleteFn: (id: string) => Promise<void>,
  id: string,
): void {
  void requestDeleteFn(id).catch((err) => {
    const msg = String(err instanceof Error ? err.message : err);
    if (msg.includes('WORKTREE_CONFIRM_REQUIRED')) return;
    const detail = stripIpcError(err) || translate('deleteBlockedBusy');
    showToast({ message: `⚠ ${detail}`, kind: 'warn' });
  });
}

/** 当前正停留在展开的某个 sidechat 分支 tab 时，就地消掉该分支未读状态并同步主进程。 */
export function syncVisibleSidechatRead(set: ChatSetFn, get: ChatGetFn): void {
  if (useRaceStore.getState().activeRaceId) return;
  const s = get();
  const hostId = s.activeSessionId;
  if (!hostId) return;
  const rp = s.rightPanels[hostId];
  if (!rp?.open || !rp.activeTab.startsWith('side:')) return;
  const branchId = rp.activeTab.slice(5);
  if (!s.sidechats[hostId]?.includes(branchId)) return;
  const branch = s.sessions.find((m) => m.id === branchId);
  if (!branch || (!branch.unread && !branch.interrupted)) return;
  void window.cyberslots?.sessionMarkRead?.(branchId);
  set((cur) => ({
    sessions: cur.sessions.map((m) =>
      m.id === branchId ? { ...m, unread: false, interrupted: undefined } : m,
    ),
  }));
}

export function createChatManageActions(set: ChatSetFn, get: ChatGetFn): ChatManageActions {
  return {
    openSidechatBranch(parentId, branchId) {
      const targetId = branchId ?? get().sidechats[parentId]?.[0];
      const validTarget = Boolean(targetId && get().sidechats[parentId]?.includes(targetId));
      if (validTarget && targetId) {
        // 先切好目标 sidechat tab 再 selectSession，防止 selectSession 末尾的
        // syncVisibleSidechatRead 误把之前停留在另一条 sidechat 分支的未读提前消掉。
        set((s) => {
          const rightPanels = {
            ...s.rightPanels,
            [parentId]: {
              ...s.rightPanels[parentId],
              open: true,
              activeTab: `side:${targetId}`,
            },
          };
          return {
            rightPanels,
            ...resolveDockFocusSidebarPatch(s, {
              activeSessionId: s.activeSessionId,
              dockFocusBySession: s.dockFocusBySession,
              rightPanels,
            }),
          };
        });
      }
      get().selectSession(parentId, { restoreRace: false });
      if (validTarget) syncVisibleSidechatRead(set, get);
    },

    setRightPanel(sessionId, patch) {
      set((s) => {
        const rightPanels = {
          ...s.rightPanels,
          [sessionId]: { open: false, activeTab: 'files', ...s.rightPanels[sessionId], ...patch },
        };
        return {
          rightPanels,
          ...resolveDockFocusSidebarPatch(s, {
            activeSessionId: s.activeSessionId,
            dockFocusBySession: s.dockFocusBySession,
            rightPanels,
          }),
        };
      });
      syncVisibleSidechatRead(set, get);
    },

    addDiffComment(sessionId, path, line, body) {
      const text = body.trim();
      if (!text) return;
      const comment: DiffComment = {
        id: crypto.randomUUID(),
        path,
        line: Math.max(0, Math.round(line)),
        body: text,
        createdAt: Date.now(),
      };
      const next: Record<string, DiffComment[]> = {
        ...get().diffComments,
        [sessionId]: [...(get().diffComments[sessionId] ?? []), comment],
      };
      persistDiffComments(next);
      set({ diffComments: next });
    },

    deleteDiffComment(sessionId, id) {
      const next: Record<string, DiffComment[]> = {
        ...get().diffComments,
        [sessionId]: (get().diffComments[sessionId] ?? []).filter((c) => c.id !== id),
      };
      persistDiffComments(next);
      set({ diffComments: next });
    },

    markDiffCommentsSent(sessionId, ids) {
      const idSet = new Set(ids);
      const next: Record<string, DiffComment[]> = {
        ...get().diffComments,
        [sessionId]: (get().diffComments[sessionId] ?? []).map((c) => (idSet.has(c.id) && !c.sentAt ? { ...c, sentAt: Date.now() } : c)),
      };
      persistDiffComments(next);
      set({ diffComments: next });
    },

    clearSentDiffComments(sessionId, path) {
      const next: Record<string, DiffComment[]> = {
        ...get().diffComments,
        [sessionId]: (get().diffComments[sessionId] ?? []).filter((c) => c.path !== path || !c.sentAt),
      };
      persistDiffComments(next);
      set({ diffComments: next });
    },

    async requestFilePreview(sessionId, rawPath, line) {
      const startSessions = get().sessions;
      const startMeta = startSessions.find((m) => m.id === sessionId);
      const startedWithHost = Boolean(
        startMeta?.sidechat && isSidechatRouteAlive(startSessions, sessionId, startMeta.parentId),
      );
      const result = await resolveSessionFileFromSessions(startSessions, sessionId, rawPath);
      if (!result.ok) return result;
      const sessions = get().sessions;
      // 解析期间若分支或（原本存活的）宿主任一被删，不再写出悬空/孤儿预览信号。
      if (result.meta.sidechat && !sessions.some((m) => m.id === sessionId)) return result;
      if (startedWithHost && !isSidechatRouteAlive(sessions, sessionId, result.meta.parentId)) return result;
      const targetSessionId = resolveRightDockHostSessionId(sessions, sessionId);
      const sourceSessionId = targetSessionId !== sessionId ? sessionId : undefined;
      set((s) => ({
        pendingFilePreview: {
          ...s.pendingFilePreview,
          [targetSessionId]: {
            path: result.path,
            nonce: nextPreviewNonce(),
            ...(line ? { line } : {}),
            ...(sourceSessionId ? { sourceSessionId } : {}),
          },
        },
      }));
      return result;
    },

    requestChangePreview(sessionId, rawPath, line) {
      const sessions = get().sessions;
      const meta = sessions.find((m) => m.id === sessionId);
      // 非 work 会话没有变更面板 — 点击回退为卡内展开（EditCard 自行判断）。
      if (!meta || meta.chatMode !== 'work') return;
      const hostSessionId = resolveRightDockHostSessionId(sessions, sessionId);
      if (hostSessionId !== sessionId) {
        // sidechat 分支的变更未进宿主 ChangeTracker，且分支可能带独立 worktree；
        // 用分支自身工作区根解析后落到宿主文件预览，透传 line 并在失败时走统一 Toast 反馈。
        void get().requestFilePreview(sessionId, rawPath, line).then((result) => {
          if (!result.ok && isSidechatRouteAlive(get().sessions, sessionId, meta.parentId)) {
            reportFileResolutionFailure(sessionId, result);
          }
        });
        return;
      }
      const roots = sessionRootsOf(meta);
      if (roots.length === 0) return;
      const seq = (changePreviewSeq.get(sessionId) ?? 0) + 1;
      changePreviewSeq.set(sessionId, seq);
      const fallback = resolvePanelPath(roots, meta.cwd, rawPath);
      const open = (path: string): void => {
        // 越界路径绝不进 changesDiff/changesRevert（主进程 diff 数据源仍锚 cwd，
        // 但至少不能由本入口把工作区外文件带进读盘/回退链路）。切会话后迟到的
        // 解析结果也作废，避免异步返回时把已离开的 changes tab 重新打开。
        if (
          changePreviewSeq.get(sessionId) !== seq ||
          get().activeSessionId !== sessionId ||
          !isPathInsideAnyRoot(path, roots)
        ) {
          return;
        }
        set((s) => ({
          pendingChangePreview: {
            ...s.pendingChangePreview,
            [sessionId]: { path, nonce: nextPreviewNonce(), ...(line ? { line } : {}) },
          },
        }));
      };
      if (ABS_PATH_RE.test(rawPath)) {
        open(fallback);
        return;
      }
      // 相对路径交给主进程按会话全部根解析（与文件预览同口径）；删除文件的
      // diff 没有磁盘实体，解析失败时回落到同步拼装路径。但**裸文件名**（无目录
      // 分隔符）无法区分「删除」与「多处同名歧义」，一律不回落 —— 与文件预览
      // 「宁可 not-found 不猜」同口径。
      const fallbackAllowed = /[\\/]/.test(rawPath);
      void resolveSessionFileFromSessions(get().sessions, sessionId, rawPath).then((result) => {
        if (result.ok) {
          open(result.path);
          return;
        }
        if (fallbackAllowed) open(fallback);
      });
    },

    requestTurnChangePreview(sessionId, messageId, rawPath) {
      const sessions = get().sessions;
      const meta = sessions.find((m) => m.id === sessionId);
      if (!meta || meta.chatMode !== 'work' || !meta.cwd || meta.sidechat || meta.raceId) return;
      const roots = sessionRootsOf(meta);
      if (roots.length === 0) return;
      const path = resolvePanelPath(roots, meta.cwd, rawPath);
      if (!isPathInsideAnyRoot(path, roots)) return;
      // 切离当前会话时不写陈旧 pending，避免回到该会话时被重放切回 changes tab（与 requestChangePreview 同口径）。
      if (get().activeSessionId !== sessionId) return;
      // 同步推进 changePreviewSeq，作废任何在途异步 requestChangePreview 相对路径解析。
      changePreviewSeq.set(sessionId, (changePreviewSeq.get(sessionId) ?? 0) + 1);
      const mem = peekSessionMemory(sessionId);
      if (mem) mem.workspace.externalDiffGate = null;
      // 经 pendingChangePreview 交由 WorkspacePanel 消费，统一按实时 !curView?.diff 与宽窄分栏执行规则 A 自动折起变更列表。
      set((s) => ({
        pendingChangePreview: {
          ...s.pendingChangePreview,
          [sessionId]: { path, nonce: nextPreviewNonce(), turn: { messageId } },
        },
      }));
      get().setRightPanel(sessionId, { activeTab: 'changes', open: true });
    },

    async renameSession(id, title) {
      await window.cyberslots.sessionRename(id, title);
      set((s) => ({ sessions: s.sessions.map((m) => (m.id === id ? { ...m, title } : m)) }));
    },

    async pinSession(id, pinned) {
      // 已归档会话只读：不改变置顶状态（菜单已禁用，这里兜底）。
      if (get().sessions.find((m) => m.id === id)?.archived) return;
      await window.cyberslots.sessionSetPinned(id, pinned);
      set((s) => ({ sessions: s.sessions.map((m) => (m.id === id ? { ...m, pinned } : m)) }));
    },

    async lockSession(id, locked) {
      // 已归档会话只读：不改变锁定状态（菜单已禁用，这里兜底）。
      if (get().sessions.find((m) => m.id === id)?.archived) return;
      await window.cyberslots.sessionSetLocked(id, locked);
      set((s) => ({ sessions: s.sessions.map((m) => (m.id === id ? { ...m, locked } : m)) }));
    },

    async archiveSession(id, archived) {
      // 归档闸口由共享 resolveSessionActivity 统一覆盖 locked / status / sending /
      // dispatching / undoing / raceActive；meta.raceId 是角色会话的独立拦截。
      // 还原不拦；归档不停引擎，随后删除会让等在 turn.ended 上的调用方永久悬挂。
      if (archived) {
        const meta = get().sessions.find((m) => m.id === id);
        const hostRace = summarizeHostRaces(indexRacesByHost(useRaceStore.getState().races).get(id));
        const sidechatIds = get().sidechats[id] ?? [];
        const allSessions = get().sessions;
        const hostSidechat = summarizeHostSidechats(
          sidechatIds
            .map((bid) => allSessions.find((m) => m.id === bid))
            .filter((m): m is NonNullable<typeof m> => Boolean(m && m.sidechat && m.parentId === id))
            .map((m) => ({
              id: m.id,
              status: m.status,
              sending: Boolean(get().sending[m.id]),
              dispatching: Boolean(get().dispatching[m.id]),
              undoing: Boolean(get().undoing[m.id]),
              unread: m.unread,
              interrupted: m.interrupted,
              updatedAt: m.updatedAt,
            })),
        );
        const activity = resolveSessionActivity({
          status: meta?.status ?? 'idle',
          sending: Boolean(get().sending[id]),
          dispatching: Boolean(get().dispatching[id]),
          undoing: Boolean(get().undoing[id]),
          locked: meta?.locked,
          interrupted: Boolean(meta?.interrupted),
          hostRace,
          hostSidechat,
        });
        // meta.raceId 是赛马角色会话独立拦截（不并入宿主赛马 active）。
        if (meta?.raceId || activity.archiveBlocked) return;
      }
      await window.cyberslots.sessionSetArchived(id, archived);
      // 主进程已暂停/恢复绑定到本会话的定时任务；刷新本地任务态（开关、下次运行）。
      let cronTasks = get().cronTasks;
      try {
        cronTasks = await window.cyberslots.cronList();
      } catch {
        rlog.warn('chat', 'archiveSession cronList refresh failed', { sessionId: id });
      }
      set((s) => {
        // 归档当前正打开的会话 → 退回新会话页（它已从侧栏消失）。
        const archivingActive = archived && s.activeSessionId === id;
        const nextActiveSessionId = archivingActive ? null : s.activeSessionId;
        return {
          sessions: s.sessions.map((m) => (m.id === id ? { ...m, archived, archivedAt: archived ? Date.now() : undefined, unread: archived ? false : m.unread } : m)),
          activeSessionId: nextActiveSessionId,
          ...(archivingActive ? { homeView: 'new-session' as const } : {}),
          ...(archived && s.gitCommitDialog?.sessionId === id && !s.gitCommitBusy ? { gitCommitDialog: null } : {}),
          ...(archived && s.gitPushError[id]
            ? {
                gitPushError: (() => {
                  const next = { ...s.gitPushError };
                  delete next[id];
                  return next;
                })(),
              }
            : {}),
          cronTasks,
          ...resolveDockFocusSidebarPatch(s, {
            activeSessionId: nextActiveSessionId,
            dockFocusBySession: s.dockFocusBySession,
            rightPanels: s.rightPanels,
          }),
        };
      });
    },

    async deleteSession(id, opts) {
      rlog.info('chat', 'session delete requested', { sessionId: id, worktreeForce: !!opts?.worktreeForce });
      await window.cyberslots.sessionDelete(id, opts).catch(async (err) => {
        // worktree 防御兜底：脏工作区未走预检直删被主进程拦下 → 当作 dirty 处理，
        // 重新预检并打开确认框（由确认动作带 force 重试）；原错误照常上抛。
        if (String(err instanceof Error ? err.message : err).includes('WORKTREE_CONFIRM_REQUIRED')) {
          const precheck = await window.cyberslots.worktreeDeletePrecheck(id).catch(() => null);
          if (precheck) set({ worktreeDeleteConfirm: { sessionId: id, precheck, requestId: ++nextWorktreeDeleteRequestId } });
        }
        rlog.error('chat', 'sessionDelete ipc failed', { sessionId: id }, err);
        throw err;
      });
      // 同步清理：终端 PTY、草稿预览 URL、赛马/关联/rightPanelMemoryStore 与运行时台账。
      const snapshotBefore = { terminals: get().terminals, draftAttachments: get().draftAttachments };
      useRaceStore.getState().setRaceView(id, undefined);
      clearXAgentAskReturn(id);
      clearPromoteSidechatOpId(id);
      useSessionLinkStore.getState().pruneTargetDraftLinks(id);
      set((s) => {
        const nextSessions = s.sessions.filter((m) => m.id !== id);
        return {
          sessions: nextSessions,
          ...buildStorePatchForRemovedSessions(s, [id], nextSessions, {
            clearDismissMaps: true,
            clearActiveSession: true,
          }),
        };
      });
      persistDismissMap(PLAN_DISMISS_KEY, get().planDismissed);
      persistDismissMap(CHANGES_DISMISS_KEY, get().dismissedChanges);
      persistDismissMap(SHADOW_DISMISS_KEY, get().dismissedShadowRefusal);
      persistDismissMap(CTX_OVERFLOW_DISMISS_KEY, get().dismissedContextOverflow);
      persistDismissMap(TOWER_DISMISS_KEY, get().dismissedTower);
      persistDismissMap(SWARM_DISMISS_KEY, get().dismissedSwarm);
      persistDismissMap(WORKFLOW_DISMISS_KEY, get().workflowDismissed);
      persistDiffComments(get().diffComments);
      // 其余按会话 id 键控的散表一并摘（会话已不存在，残留即泄漏）。
      disposeRemovedSessionsEffects([id], snapshotBefore, get().sessions.map((m) => m.id));
    },

    async requestDeleteSession(id) {
      const meta = get().sessions.find((m) => m.id === id);
      // sidechat 阅后即焚：无确认框，worktree 直接 force 清理（分支有提交仍保留）。
      if (meta?.sidechat && meta.worktree) {
        await get().deleteSession(id, { worktreeForce: true });
        return;
      }
      if (!meta?.worktree) {
        await get().deleteSession(id);
        return;
      }
      const precheck = await window.cyberslots.worktreeDeletePrecheck(id).catch((err) => {
        rlog.error('chat', 'worktreeDeletePrecheck ipc failed', { sessionId: id }, err);
        return undefined;
      });
      // precheck 失败（undefined）/ 竞态返回 null / 全干净 → 走现有删除流不打扰
      // （脏工作区有主进程 WORKTREE_CONFIRM_REQUIRED 兜底，deleteSession 会再弹框）。
      if (!precheck || (!precheck.dirty && !precheck.hasCommits)) {
        await get().deleteSession(id);
        return;
      }
      set({ worktreeDeleteConfirm: { sessionId: id, precheck, requestId: ++nextWorktreeDeleteRequestId } });
    },

    async confirmWorktreeDelete() {
      const c = get().worktreeDeleteConfirm;
      if (!c) return;
      set({ worktreeDeleteConfirm: null });
      await get().deleteSession(c.sessionId, c.precheck.dirty ? { worktreeForce: true } : undefined);
    },

    closeWorktreeDeleteConfirm() {
      set({ worktreeDeleteConfirm: null });
    },

    openWorktreeMerge(id) {
      set({ worktreeMergeSessionId: id });
    },

    closeWorktreeMerge() {
      set({ worktreeMergeSessionId: null });
    },

    setWorktreeMergeActionError(sessionId, msg) {
      set((s) => ({
        worktreeMergeActionError: { ...s.worktreeMergeActionError, [sessionId]: { msg, ts: Date.now() } },
      }));
    },

    clearWorktreeMergeActionError(sessionId) {
      set((s) => {
        if (!(sessionId in s.worktreeMergeActionError)) return s;
        const next = { ...s.worktreeMergeActionError };
        delete next[sessionId];
        return { worktreeMergeActionError: next };
      });
    },

    openGitCommitDialog({ sessionId, mode = 'commit', returnToMerge }) {
      if (get().gitCommitBusy) return;
      set({ gitCommitDialog: { sessionId, mode, ...(returnToMerge ? { returnToMerge: true } : {}) } });
    },

    closeGitCommitDialog() {
      if (get().gitCommitBusy) return;
      set({ gitCommitDialog: null });
    },

    openCommitFromMerge(sessionId) {
      if (get().gitCommitBusy) return;
      // 单次原子 set：先关合流面板，再开统一提交弹窗（带 returnToMerge）。
      set({
        worktreeMergeSessionId: null,
        gitCommitDialog: { sessionId, mode: 'commit', returnToMerge: true },
      });
    },

    returnFromCommitToMerge(sessionId) {
      set((s) => {
        if (s.gitCommitDialog && s.gitCommitDialog.sessionId !== sessionId) return s;
        if (s.gitCommitBusy) return s;
        const canReopen = s.activeSessionId === sessionId && !s.shellView;
        return {
          gitCommitDialog: null,
          gitCommitBusy: false,
          ...(canReopen ? { worktreeMergeSessionId: sessionId } : {}),
        };
      });
    },

    setGitCommitBusy(busy) {
      set({ gitCommitBusy: busy });
    },

    setGitPushError(sessionId, results) {
      set((s) => ({
        gitPushError: { ...s.gitPushError, [sessionId]: { ts: Date.now(), results } },
      }));
    },

    clearGitPushError(sessionId) {
      set((s) => {
        if (!(sessionId in s.gitPushError)) return s;
        const next = { ...s.gitPushError };
        delete next[sessionId];
        return { gitPushError: next };
      });
    },

    async refreshWorktreePending() {
      // 在途去重 + 尾随补拉：pendingSummary 每次要跑全套 git 探测，多触发点
      // （回合收尾连发/面板动作叠启动首拉）合并为单次在途请求；在途期间的新
      // 调用记尾随标记，完成后补拉一次防陈旧（如 quickCommit 恰逢回合收尾在途）。
      if (chatRuntimeFlags.worktreePendingInflight) {
        chatRuntimeFlags.worktreePendingQueued = true;
        return;
      }
      chatRuntimeFlags.worktreePendingInflight = true;
      try {
        set({ worktreePending: await window.cyberslots.worktreePendingSummary() });
      } catch (err) {
        // 探测失败保留旧表（筛选/高亮按旧数据呈现），只落日志。
        rlog.error('chat', 'worktreePendingSummary ipc failed', {}, err);
      } finally {
        chatRuntimeFlags.worktreePendingInflight = false;
        if (chatRuntimeFlags.worktreePendingQueued) {
          chatRuntimeFlags.worktreePendingQueued = false;
          void get().refreshWorktreePending();
        }
      }
    },

    bumpWorktreeDirty() {
      set((s) => ({ worktreeDirtyNonce: s.worktreeDirtyNonce + 1 }));
    },

    async loadCron() {
      set({ cronTasks: await window.cyberslots.cronList() });
    },

    async saveCron(task) {
      set({ cronTasks: await window.cyberslots.cronSave(task) });
    },

    async deleteCron(id) {
      set({ cronTasks: await window.cyberslots.cronDelete(id) });
    },

    async runCronNow(id, onlySessionIds) {
      await window.cyberslots.cronRunNow(id, onlySessionIds);
      // Refresh sessions shortly after — the run creates a new visible session.
      // 全量回拉按 titleUpdatedAt 合并：定时任务触发的列表快照可能早于一次
      // 手机端自动命名，整表替换会把桌面刚收到的新标题打回旧值。
      setTimeout(() => {
        const requestedAt = captureInteractionRequestTime();
        void window.cyberslots
          .sessionList()
          .then((sessions) => {
            let reconciledIds: string[] | null = null;
            set((s) => {
              const next = mergeSessionListTitles(s.sessions, sessions);
              reconciledIds = next.map((m) => m.id);
              return { sessions: next, efforts: seedEffortsFromMetas(s.efforts, next) };
            });
            if (reconciledIds) reconcileInteractionSessions(reconciledIds, requestedAt);
          });
      }, 1200);
    },

    async loadCronRuns() {
      if (typeof window.cyberslots.cronRunsList !== 'function') return;
      set({ cronRuns: await window.cyberslots.cronRunsList() });
    },

    async cancelCronRun(runId) {
      await window.cyberslots.cronCancelRun(runId);
      // 终态由 onCronRunsChanged 全量推送回填；这里补拉一次兜底（事件缺失时
      // 行内进度也能在下一拍收敛）。
      void get().loadCronRuns().catch(() => undefined);
    },

    /** 从对话菜单进入：打开定时任务面板并预绑定到该会话（新建态）。 */
    openCronForSession(sessionId) {
      // 已归档会话只读：不允许新建定时任务；查看已有任务仍走 openCronListForSession。
      if (get().sessions.find((m) => m.id === sessionId)?.archived) return;
      get().closeNavigationOverlays({ kind: 'cron', scope: { mode: 'attach', sessionId } });
    },

    /** 从对话菜单进入：打开定时任务面板并只展示绑定该会话的任务列表。 */
    openCronListForSession(sessionId) {
      get().closeNavigationOverlays({ kind: 'cron', scope: { mode: 'list', sessionId } });
    },

    /** 从面板进入：打开定时任务面板并载入该任务（编辑态）。 */
    openCronEdit(task) {
      get().closeNavigationOverlays({ kind: 'cron', scope: { mode: 'edit', task } });
    },

    /** 「定时任务去向」rail 表态：主进程原子处理（候选归属实时校验 + 迁移 + 落定），
     *  两端共用同一语义；返回后补拉任务列表，rail 是否留在由 meta.cronRail 决定。 */
    async actCronRail(sessionId, decision) {
      const result = await window.cyberslots.cronRailAct(sessionId, decision);
      if (result.resolved) await get().loadCron();
      return result;
    },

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

    pinHistory(id) {
      pinHistoryRef(id);
    },

    unpinHistory(id) {
      if (!unpinHistoryRef(id)) return;
      scheduleEvictSessionHistories(set, get);
    },

    getResidentHistoryStats() {
      return readResidentHistoryStats(get);
    },

    setMissionZoomSessionId(id) {
      set((s) => ({
        missionZoomSessionId: id,
        ...(id ? { navigationEpoch: s.navigationEpoch + 1 } : {}),
      }));
    },

    openDashboard() {
      const raceStore = useRaceStore.getState();
      const prevSessionId = get().activeSessionId;
      if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
      raceStore.closeRace();
      get().closeNavigationOverlays();
      set((s) => ({
        activeSessionId: null,
        homeView: 'dashboard',
        ...resolveDockFocusSidebarPatch(s, {
          activeSessionId: null,
          dockFocusBySession: s.dockFocusBySession,
          rightPanels: s.rightPanels,
        }),
      }));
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
  };
}
