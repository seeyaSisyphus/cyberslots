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
import type { DiffComment } from '@shared/types';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
import {
  CHANGES_DISMISS_KEY,
  PLAN_DISMISS_KEY,
  SHADOW_DISMISS_KEY,
  SWARM_DISMISS_KEY,
  TOWER_DISMISS_KEY,
  WORKFLOW_DISMISS_KEY,
  cleanupDeletedSidechatHostArtifacts,
  isSidechatRouteAlive,
  persistDiffComments,
  reportFileResolutionFailure,
  resolvePanelPath,
  resolveRightDockHostSessionId,
  resolveSessionFileFromSessions,
  seedEffortsFromMetas,
} from './chatStoreHelpers';
import {
  changePreviewSeq,
  chatRuntimeFlags,
  clearMissionWarmUpTimer,
  cleanupSessionRuntime,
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
import { showToast } from './toastStore';
import { clearXAgentAskReturn } from './xagentStore';

/** 单调递增的预览请求序号：避免同毫秒连点同一文件:行号时被 FilePreview 的 path:line:nonce 去重吞掉。 */
let previewNonceSeq = 0;
const nextPreviewNonce = (): number => ++previewNonceSeq;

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
        set((s) => ({
          rightPanels: {
            ...s.rightPanels,
            [parentId]: {
              ...s.rightPanels[parentId],
              open: true,
              activeTab: `side:${targetId}`,
            },
          },
        }));
      }
      get().selectSession(parentId, { restoreRace: false });
      if (validTarget) syncVisibleSidechatRead(set, get);
    },

    setRightPanel(sessionId, patch) {
      set((s) => ({
        rightPanels: {
          ...s.rightPanels,
          [sessionId]: { open: false, activeTab: 'files', ...s.rightPanels[sessionId], ...patch },
        },
      }));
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
      set((s) => ({
        sessions: s.sessions.map((m) => (m.id === id ? { ...m, archived, archivedAt: archived ? Date.now() : undefined, unread: archived ? false : m.unread } : m)),
        // 归档当前正打开的会话 → 退回新会话页（它已从侧栏消失）。
        activeSessionId: archived && s.activeSessionId === id ? null : s.activeSessionId,
        cronTasks,
      }));
    },

    async deleteSession(id, opts) {
      rlog.info('chat', 'session delete requested', { sessionId: id, worktreeForce: !!opts?.worktreeForce });
      await window.cyberslots.sessionDelete(id, opts).catch(async (err) => {
        // worktree 防御兜底：脏工作区未走预检直删被主进程拦下 → 当作 dirty 处理，
        // 重新预检并打开确认框（由确认动作带 force 重试）；原错误照常上抛。
        if (String(err instanceof Error ? err.message : err).includes('WORKTREE_CONFIRM_REQUIRED')) {
          const precheck = await window.cyberslots.worktreeDeletePrecheck(id).catch(() => null);
          if (precheck) set({ worktreeDeleteConfirm: { sessionId: id, precheck } });
        }
        rlog.error('chat', 'sessionDelete ipc failed', { sessionId: id }, err);
        throw err;
      });
      // 同步清理：该会话挂的终端 PTY，以及它在任意 sidechat 映射里的引用。
      for (const t of get().terminals[id] ?? []) void window.cyberslots.terminalDispose(t.id);
      for (const a of get().draftAttachments?.[id] ?? []) if (a.preview) URL.revokeObjectURL(a.preview);
      useRaceStore.getState().setRaceView(id, undefined);
      clearXAgentAskReturn(id);
      useSessionLinkStore.getState().pruneTargetDraftLinks(id);
      set((s) => {
        const deletedMeta = s.sessions.find((m) => m.id === id);
        const nextSessions = s.sessions.filter((m) => m.id !== id);
        const hostCleanup = deletedMeta ? cleanupDeletedSidechatHostArtifacts(s, deletedMeta, nextSessions) : {};
        return {
          sessions: nextSessions,
          activeSessionId: s.activeSessionId === id ? null : s.activeSessionId,
          worktreeMergeSessionId: s.worktreeMergeSessionId === id ? null : s.worktreeMergeSessionId,
          terminals: { ...s.terminals, [id]: undefined },
          rightPanels: { ...s.rightPanels, [id]: undefined },
          workspaceViews: Object.fromEntries(Object.entries(hostCleanup.workspaceViews ?? s.workspaceViews).filter(([k]) => k !== id)),
          ...(hostCleanup.pendingFilePreview ? { pendingFilePreview: hostCleanup.pendingFilePreview } : {}),
          filePreviewViews: Object.fromEntries(Object.entries(hostCleanup.filePreviewViews ?? s.filePreviewViews).filter(([k]) => k !== id)),
        fsEvents: Object.fromEntries(Object.entries(s.fsEvents).filter(([k]) => k !== id)),
        goals: { ...s.goals, [id]: undefined },
        efforts: Object.fromEntries(Object.entries(s.efforts).filter(([k]) => k !== id)),
        queues: Object.fromEntries(Object.entries(s.queues).filter(([k]) => k !== id)),
        lastActivity: Object.fromEntries(Object.entries(s.lastActivity).filter(([k]) => k !== id)),
        turnRetry: Object.fromEntries(Object.entries(s.turnRetry).filter(([k]) => k !== id)),
        undoing: Object.fromEntries(Object.entries(s.undoing).filter(([k]) => k !== id)),
        antigravityAccountSwitching: Object.fromEntries(
          Object.entries(s.antigravityAccountSwitching ?? {}).filter(([k]) => k !== id),
        ),
        ui: Object.fromEntries(Object.entries(s.ui).filter(([k]) => k !== id)),
        pendingMessages: Object.fromEntries(Object.entries(s.pendingMessages ?? {}).filter(([k]) => k !== id)),
        planDismissed: { ...s.planDismissed, [id]: undefined },
        dismissedChanges: { ...s.dismissedChanges, [id]: undefined },
        dismissedShadowRefusal: { ...s.dismissedShadowRefusal, [id]: undefined },
        dismissedContextOverflow: { ...s.dismissedContextOverflow, [id]: undefined },
        dismissedTower: { ...s.dismissedTower, [id]: undefined },
        dismissedSwarm: { ...s.dismissedSwarm, [id]: undefined },
        workflowDismissed: { ...s.workflowDismissed, [id]: undefined },
        modelPickerRequests: Object.fromEntries(Object.entries(s.modelPickerRequests).filter(([k]) => k !== id)),
        changesRefreshTick: Object.fromEntries(Object.entries(s.changesRefreshTick).filter(([k]) => k !== id)),
        diffComments: Object.fromEntries(Object.entries(s.diffComments).filter(([k]) => k !== id)),
        sidechats: Object.fromEntries(
          Object.entries(s.sidechats).map(([k, v]) => [k, k === id ? undefined : v?.filter((x) => x !== id)]),
        ),
        draftAttachments: Object.fromEntries(Object.entries(s.draftAttachments).filter(([k]) => k !== id)),
        draftSegments: Object.fromEntries(Object.entries(s.draftSegments).filter(([k]) => k !== id)),
        draftXAgent: Object.fromEntries(Object.entries(s.draftXAgent).filter(([k]) => k !== id)),
        composerDrafts: Object.fromEntries(Object.entries(s.composerDrafts).filter(([k]) => k !== id)),
        webAnnotations: Object.fromEntries(Object.entries(s.webAnnotations).filter(([k]) => k !== id)),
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
      cleanupSessionRuntime(id);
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
      set({ worktreeDeleteConfirm: { sessionId: id, precheck } });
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
      set({ cronAttachSessionId: sessionId, cronListSessionId: null, cronOpen: true });
    },

    /** 从对话菜单进入：打开定时任务面板并只展示绑定该会话的任务列表。 */
    openCronListForSession(sessionId) {
      set({ cronListSessionId: sessionId, cronAttachSessionId: null, cronEditTask: null, cronOpen: true });
    },

    /** 从面板进入：打开定时任务面板并载入该任务（编辑态）。 */
    openCronEdit(task) {
      set({ cronEditTask: task, cronListSessionId: null, cronOpen: true });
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
      set({ missionZoomSessionId: id });
    },

    openDashboard() {
      const raceStore = useRaceStore.getState();
      const prevSessionId = get().activeSessionId;
      if (raceStore.activeRaceId && prevSessionId) raceStore.setRaceView(prevSessionId, raceStore.activeRaceId);
      raceStore.closeRace();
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
  };
}
