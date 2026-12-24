/**
 * sessionMemoryLifecycle — 会话级右侧面板内存与 store 状态统一生命周期治理（v11 §4）。
 *
 * 集中收敛四类变更，确保任何入口不再各写一份遗漏清理：
 *  1. 会话删除（`deleteSession`）与远端/主进程全量列表对账（`onSessionMetasChanged`）的等价清理
 *     （按契约 762 严格保留仍存活的嵌套 sidechat 子会话，不波及兄弟）；
 *  2. 派生与分支继承（`forkToEngine`、`forkSession` 同根与隔离 worktree、`adoptBranchedSession`、`openSidechat`），
 *     逐字段复制只读视图态并同步归一化 `activeTab`，核心未保存草稿严格保留在原会话；
 *  3. 文件系统事件（`FsPathEvent` moved/deleted）触发的跨面板路径键迁移与失效；
 *  4. 销毁侧资源回收（terminalDispose / blob objectURL 释放 / 墓碑防异步回包重建）。
 */

import type { FsNode } from '@shared/ipc';
import { annotationCache, forgetPlanAnnotationsForSession } from '@shared/planAnnotation';
import { sessionRootsOf } from '@shared/sessionRoots';
import type { SessionMeta } from '@shared/types';

import { chatViewScrollCache } from '../hooks/useStickToBottom';
import { getActiveFile, getOpenFiles } from '../components/workspace/workspaceTabs';
import { cleanupDeletedSidechatHostArtifacts, resolveDockFocusSidebarPatch } from './chatStoreHelpers';
import { cleanupSessionRuntime } from './chatStoreRuntime';
import {
  captureInteractionRequestTime,
  copyInteractionSession,
  reconcileInteractionSessions,
} from './interactionStateStore';
import {
  panelPathEq,
  panelPathKey,
  createDefaultFilePreviewMemory,
  createDefaultDiffViewMemory,
  deleteCachedSearchGroups,
  ensureSessionMemory,
  findOwnerRoot,
  getSessionMemoryLiveAt,
  isPathSameOrUnder,
  listAllRightPanelTrackedSessionIds,
  listSessionTierBPathsForMove,
  markSessionMemoryLive,
  peekSessionMemory,
  rebaseCanonicalPath,
  replaceMovedTierBKeys,
  setSessionMemoryLivenessClock,
  disposeRightPanelSession,
  type CachedFilePreviewEntry,
  type FilePreviewMemory,
  type DiffViewMemory,
} from './rightPanelMemoryStore';

setSessionMemoryLivenessClock(() => captureInteractionRequestTime());
import type {
  ChatState,
  FilePreviewViewState,
  FsPathEvent,
  RightPanelState,
  WorkspacePanelView,
} from './chatStoreTypes';

// ── 1. 会话等价清理（deleteSession ∪ onSessionMetasChanged）─────────────────

function omitKeys<V>(
  record: Record<string, V> | undefined,
  removedIds: ReadonlySet<string>,
): Record<string, V> | undefined {
  if (!record) return record;
  let changed = false;
  const next: Record<string, V> = {};
  for (const [k, v] of Object.entries(record)) {
    if (removedIds.has(k)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : record;
}

function omitKeysOptional<V>(
  record: Record<string, V | undefined> | undefined,
  removedIds: ReadonlySet<string>,
): Record<string, V | undefined> | undefined {
  return omitKeys(record, removedIds);
}

/**
 * 清理已移除会话在 store 中的全部衍生与交互分片。
 * 不吞掉仍存活在 `nextSessions` 里的 sidechat 子会话（契约 762）。
 */
export function buildStorePatchForRemovedSessions(
  state: ChatState,
  removedIds: readonly string[],
  nextSessions: readonly SessionMeta[],
  opts?: { clearDismissMaps?: boolean; clearActiveSession?: boolean },
): Partial<ChatState> {
  if (removedIds.length === 0) return {};
  const removedSet = new Set(removedIds);
  const nextIdSet = new Set(nextSessions.map((m) => m.id));
  // 防御：若调用方误把仍在 nextSessions 内的会话放入 removedIds，剔除之。
  for (const liveId of nextIdSet) removedSet.delete(liveId);
  if (removedSet.size === 0) return {};

  // 先对被删 sidechat 清理其残留在宿主（仍存活者）上的预览信号与 web 文件页签。
  let pendingFilePreview = state.pendingFilePreview;
  let workspaceViews = state.workspaceViews;
  let filePreviewViews = state.filePreviewViews;
  for (const id of removedSet) {
    const deletedMeta = state.sessions.find((m) => m.id === id);
    if (!deletedMeta?.sidechat) continue;
    const hostCleanup = cleanupDeletedSidechatHostArtifacts(
      { pendingFilePreview, workspaceViews, filePreviewViews, webViews: state.webViews },
      deletedMeta,
      nextSessions,
    );
    if (hostCleanup.pendingFilePreview) pendingFilePreview = hostCleanup.pendingFilePreview;
    if (hostCleanup.workspaceViews) workspaceViews = hostCleanup.workspaceViews;
    if (hostCleanup.filePreviewViews) filePreviewViews = hostCleanup.filePreviewViews;
  }

  let sidechatsChanged = false;
  const nextSidechats: Record<string, string[] | undefined> = {};
  for (const [k, v] of Object.entries(state.sidechats)) {
    if (removedSet.has(k)) {
      sidechatsChanged = true;
      continue;
    }
    if (v && v.some((x) => removedSet.has(x))) {
      sidechatsChanged = true;
      const filtered = v.filter((x) => !removedSet.has(x));
      nextSidechats[k] = filtered.length > 0 ? filtered : undefined;
    } else {
      nextSidechats[k] = v;
    }
  }

  const nextRightPanels = omitKeysOptional(state.rightPanels, removedSet);
  const nextDockFocusBySession = omitKeys(state.dockFocusBySession, removedSet);
  const patch: Partial<ChatState> = {
    ui: omitKeys(state.ui, removedSet),
    pendingMessages: omitKeys(state.pendingMessages, removedSet),
    goals: omitKeysOptional(state.goals, removedSet),
    efforts: omitKeys(state.efforts, removedSet),
    queues: omitKeys(state.queues, removedSet),
    lastActivity: omitKeys(state.lastActivity, removedSet),
    turnRetry: omitKeys(state.turnRetry, removedSet),
    undoing: omitKeys(state.undoing, removedSet),
    ...(state.promotingSidechats ? { promotingSidechats: omitKeys(state.promotingSidechats, removedSet) } : {}),
    antigravityAccountSwitching: omitKeysOptional(state.antigravityAccountSwitching, removedSet),
    modelPickerRequests: omitKeysOptional(state.modelPickerRequests, removedSet),
    changesRefreshTick: omitKeys(state.changesRefreshTick, removedSet),
    diffComments: omitKeys(state.diffComments, removedSet),
    drafts: omitKeys(state.drafts, removedSet),
    draftAttachments: omitKeys(state.draftAttachments, removedSet),
    draftSegments: omitKeys(state.draftSegments, removedSet),
    draftXAgent: omitKeys(state.draftXAgent, removedSet),
    composerDrafts: omitKeysOptional(state.composerDrafts, removedSet),
    composerAppends: omitKeysOptional(state.composerAppends, removedSet),
    selections: omitKeys(state.selections, removedSet),
    sending: omitKeys(state.sending, removedSet),
    dispatching: omitKeys(state.dispatching, removedSet),
    ...(state.dispatchAcked ? { dispatchAcked: omitKeys(state.dispatchAcked, removedSet) } : {}),
    cancelling: omitKeys(state.cancelling, removedSet),
    foldProfileOverride: omitKeysOptional(state.foldProfileOverride, removedSet),
    snoozedDecisions: omitKeys(state.snoozedDecisions, removedSet),
    pendingComposerFiles: omitKeys(state.pendingComposerFiles, removedSet),
    pendingFilePreview: omitKeysOptional(pendingFilePreview, removedSet),
    pendingChangePreview: omitKeysOptional(state.pendingChangePreview, removedSet),
    workspaceViews: omitKeysOptional(workspaceViews, removedSet),
    filePreviewViews: omitKeysOptional(filePreviewViews, removedSet),
    fsEvents: omitKeysOptional(state.fsEvents, removedSet),
    terminals: omitKeysOptional(state.terminals, removedSet),
    rightPanels: nextRightPanels,
    ...(nextDockFocusBySession !== undefined ? { dockFocusBySession: nextDockFocusBySession } : {}),
    planPreview: omitKeysOptional(state.planPreview, removedSet),
    webViews: omitKeysOptional(state.webViews, removedSet),
    webAnnotations: omitKeysOptional(state.webAnnotations, removedSet),
    webRecordings: omitKeysOptional(state.webRecordings, removedSet),
    webDownloads: omitKeysOptional(state.webDownloads, removedSet),
    webDebugDrawerRequests: omitKeysOptional(state.webDebugDrawerRequests, removedSet),
    webDownloadDrawerRequests: omitKeysOptional(state.webDownloadDrawerRequests, removedSet),
    webErrorReportRequests: omitKeysOptional(state.webErrorReportRequests, removedSet),
    ...(sidechatsChanged ? { sidechats: nextSidechats } : {}),
  };

  if (opts?.clearDismissMaps) {
    patch.planDismissed = omitKeysOptional(state.planDismissed, removedSet);
    patch.dismissedChanges = omitKeysOptional(state.dismissedChanges, removedSet);
    patch.dismissedShadowRefusal = omitKeysOptional(state.dismissedShadowRefusal, removedSet);
    patch.dismissedContextOverflow = omitKeysOptional(state.dismissedContextOverflow, removedSet);
    patch.dismissedTower = omitKeysOptional(state.dismissedTower, removedSet);
    patch.dismissedSwarm = omitKeysOptional(state.dismissedSwarm, removedSet);
    patch.workflowDismissed = omitKeysOptional(state.workflowDismissed, removedSet);
  }

  let nextActiveSessionId = state.activeSessionId;
  if (opts?.clearActiveSession) {
    if (state.activeSessionId && removedSet.has(state.activeSessionId)) {
      patch.activeSessionId = null;
      patch.homeView = 'new-session';
      nextActiveSessionId = null;
    }
    if (state.worktreeMergeSessionId && removedSet.has(state.worktreeMergeSessionId)) {
      patch.worktreeMergeSessionId = null;
    }
    if (state.engineSwitchOver && removedSet.has(state.engineSwitchOver.sessionId)) {
      patch.engineSwitchOver = null;
    }
  }

  Object.assign(
    patch,
    resolveDockFocusSidebarPatch(state, {
      activeSessionId: nextActiveSessionId,
      dockFocusBySession: nextDockFocusBySession ?? state.dockFocusBySession,
      rightPanels: nextRightPanels ?? state.rightPanels,
    }),
  );

  return patch;
}

/** 释放被删会话的端内/主进程副作用资源、运行时、RightDock 内存桶与批注缓存。 */
export function disposeRemovedSessionsEffects(
  removedIds: readonly string[],
  snapshotState: Pick<ChatState, 'terminals' | 'draftAttachments'>,
  liveIds?: Iterable<string>,
): void {
  const liveSet = liveIds ? new Set(liveIds) : null;
  if (liveSet) {
    for (const id of liveSet) markSessionMemoryLive(id);
  }
  const actualRemoved: string[] = [];
  for (const id of removedIds) {
    if (liveSet?.has(id)) continue;
    actualRemoved.push(id);
  }
  if (actualRemoved.length === 0) return;

  for (const id of actualRemoved) {
    for (const tm of snapshotState.terminals[id] ?? []) {
      void window.cyberslots?.terminalDispose?.(tm.id);
    }
    for (const att of snapshotState.draftAttachments?.[id] ?? []) {
      if (att.preview && !att.preview.startsWith('data:')) {
        try {
          URL.revokeObjectURL(att.preview);
        } catch {
          /* ignore */
        }
      }
    }
    disposeRightPanelSession(id, { tombstone: true });
    forgetPlanAnnotationsForSession(id);
    chatViewScrollCache.delete(id);
    cleanupSessionRuntime(id);
  }
}

/** 提取全量列表对账中应连带清理的消失会话 id（尊重 requestTime 之后的并发新建会话）。 */
export function collectRemovedSessionIdsForReconcile(
  prevSessions: readonly SessionMeta[],
  nextSessions: readonly SessionMeta[],
  requestTime: number,
): string[] {
  const validIds = new Set(nextSessions.map((m) => m.id));
  const out: string[] = [];
  for (const m of prevSessions) {
    if (validIds.has(m.id)) continue;
    if (getSessionMemoryLiveAt(m.id) >= requestTime) continue;
    out.push(m.id);
  }
  return out;
}

function collectTrackedMemorySessionIds(): Set<string> {
  const tracked = new Set<string>(listAllRightPanelTrackedSessionIds());
  for (const k of annotationCache.keys()) {
    const sep = k.indexOf('\0');
    const sid = sep >= 0 ? k.slice(0, sep) : k;
    if (sid) tracked.add(sid);
  }
  for (const sid of chatViewScrollCache.keys()) {
    if (sid) tracked.add(sid);
  }
  return tracked;
}

/** `onSessionMetasChanged` / 全量列表回包对账：存活标活、并发新建保留、已消失旧会话同步释放纯内存/批注/滚动桶。 */
export function reconcileLiveSessionMemories(liveMetas: readonly SessionMeta[], requestTime: number): void {
  const validIds = new Set(liveMetas.map((m) => m.id));
  for (const id of validIds) markSessionMemoryLive(id);
  for (const id of collectTrackedMemorySessionIds()) {
    if (validIds.has(id)) continue;
    if (getSessionMemoryLiveAt(id) >= requestTime) continue;
    disposeRightPanelSession(id, { tombstone: true });
    forgetPlanAnnotationsForSession(id);
    chatViewScrollCache.delete(id);
    cleanupSessionRuntime(id);
  }
  reconcileInteractionSessions(validIds, requestTime);
}

// ── 2. 派生与分支继承（v4 §4.3 & v11 §4）──────────────────────────────────────

export type SessionDerivationKind = 'fork-to-engine' | 'fork-session' | 'adopt-branch' | 'sidechat';

export interface DeriveSessionMemoryInput {
  kind: SessionDerivationKind;
  sourceMeta: SessionMeta | undefined;
  targetMeta: SessionMeta;
  state: Pick<ChatState, 'rightPanels' | 'workspaceViews' | 'filePreviewViews'> &
    Partial<Pick<ChatState, 'dockFocusBySession'>>;
}

export interface DeriveSessionMemoryResult {
  rightPanel?: RightPanelState;
  dockFocus?: boolean;
  workspaceView?: WorkspacePanelView;
  filePreviewViews?: Record<string, FilePreviewViewState | undefined>;
}

/** 派生后归一化 `activeTab`：新会话初始不含终端/sidechat/plan 预览时安全回退。 */
export function normalizeInheritedActiveTab(
  activeTab: string | undefined,
  targetMeta: Pick<SessionMeta, 'chatMode'>,
): string {
  const isWork = targetMeta.chatMode === 'work';
  const validStatic = isWork ? new Set(['files', 'changes', 'search', 'web']) : new Set(['web']);
  if (activeTab && validStatic.has(activeTab)) return activeTab;
  return isWork ? 'files' : 'web';
}

function rebaseAcrossRoots(
  rawPath: string,
  oldRoots: readonly string[],
  newRoots: readonly string[],
  sourceSessionId: string,
): string | null {
  if (oldRoots.length === 0 || newRoots.length === 0) return null;
  const owner = findOwnerRoot(rawPath, oldRoots, sourceSessionId);
  const idx = oldRoots.findIndex((r) => panelPathEq(r, owner, { root: r, sessionId: sourceSessionId }));
  const targetRoot = idx >= 0 && newRoots[idx] ? newRoots[idx]! : newRoots[0]!;
  return rebaseCanonicalPath(rawPath, owner, targetRoot, true, { root: owner, sessionId: sourceSessionId });
}

function cloneReadonlyFilePreviewMemory(src: FilePreviewMemory, newRawPath: string, newKey: string): FilePreviewMemory {
  return {
    rawPath: newRawPath,
    canonicalKey: newKey,
    wrap: src.wrap,
    contentSignature: src.contentSignature,
    consumedLineNonce: null, // 深链消费是源会话事件，新会话不继承
    acknowledgedConflict: null, // 不继承源会话冲突确认
    sourceView: {
      scrollTop: src.sourceView.scrollTop,
      scrollLeft: src.sourceView.scrollLeft,
      folds: [...src.sourceView.folds],
      findOpen: src.sourceView.findOpen,
      findQuery: src.sourceView.findQuery,
      findMatchIdx: src.sourceView.findMatchIdx,
    },
    previewView: {
      scrollTop: src.previewView.scrollTop,
      findOpen: src.previewView.findOpen,
      findQuery: src.previewView.findQuery,
      findMatchIdx: src.previewView.findMatchIdx,
    },
    editView: {
      scrollTop: src.editView.scrollTop,
      scrollLeft: src.editView.scrollLeft,
      selection: null,
      cmFolds: src.editView.cmFolds.map((f) => ({ from: f.from, to: f.to })),
      findOpen: src.editView.findOpen,
      findQuery: src.editView.findQuery,
      findCase: src.editView.findCase,
      findRegex: src.editView.findRegex,
      findWholeWord: src.editView.findWholeWord,
      replaceOpen: src.editView.replaceOpen,
      replaceText: src.editView.replaceText,
    },
    htmlView: {
      mode: src.htmlView.mode,
      ...(src.htmlView.explicitMode ? { explicitMode: src.htmlView.explicitMode } : {}),
      scrollTop: src.htmlView.scrollTop,
      codeScrollTop: src.htmlView.codeScrollTop,
      codeScrollLeft: src.htmlView.codeScrollLeft,
      docRevision: 0,
    },
  };
}

function cloneReadonlyDiffViewMemory(src: DiffViewMemory, newRawPath: string, newKey: string): DiffViewMemory {
  const scrollByLayout: DiffViewMemory['scrollByLayout'] = {};
  for (const layout of ['inline', 'side', 'stack'] as const) {
    const entry = src.scrollByLayout[layout];
    if (!entry) continue;
    scrollByLayout[layout] = {
      ...(entry.body ? { body: { top: entry.body.top, left: entry.body.left } } : {}),
      ...(entry.before ? { before: { top: entry.before.top, left: entry.before.left } } : {}),
      ...(entry.after ? { after: { top: entry.after.top, left: entry.after.left } } : {}),
    };
  }
  return {
    rawPath: newRawPath,
    canonicalKey: newKey,
    contentSignature: src.contentSignature,
    expanded: src.expanded,
    ...(src.expandedGaps ? { expandedGaps: [...src.expandedGaps] } : {}),
    scrollByLayout,
    commentDraft: null, // 核心规则：未发送 diff 批注草稿严格留在原会话
  };
}

function stripReadonlyFilePreviewSnap(snap: FilePreviewViewState | undefined): FilePreviewViewState | undefined {
  if (!snap) return undefined;
  const hasDraft = snap.draft !== undefined && snap.draft !== snap.baseline;
  // 任何未保存草稿严格保留在原会话；若原会话处于编辑草稿态，派生会话只延续只读预览/源码模式。
  const strippedToSource = snap.mode === 'edit' && hasDraft;
  return {
    mode: strippedToSource ? 'source' : snap.mode,
    ...(snap.modeExplicit && !strippedToSource ? { modeExplicit: true } : {}),
    ...(snap.full !== undefined ? { full: snap.full } : {}),
  };
}

/** 执行派生内存继承并写入新会话 Tier A 桶（Tier B 与 Tier C 保持初始态不复制）。 */
export function inheritDerivedSessionMemory({
  kind,
  sourceMeta,
  targetMeta,
  state,
}: DeriveSessionMemoryInput): DeriveSessionMemoryResult {
  const sourceId = sourceMeta?.id ?? targetMeta.parentId;
  const targetId = targetMeta.id;
  if (!targetId || sourceId === targetId) return {};
  markSessionMemoryLive(targetId, captureInteractionRequestTime());

  // SideChat 子对话：按契约 744 仅复用宿主面板宽；rightPanelMemoryStore 独立空桶，不复制工作区/终端/网页。
  if (kind === 'sidechat' || !sourceId) {
    return {};
  }

  copyInteractionSession(sourceId, targetId);

  const srcRp = state.rightPanels[sourceId];
  const rightPanel: RightPanelState | undefined = srcRp
    ? {
        open: srcRp.open,
        activeTab: normalizeInheritedActiveTab(srcRp.activeTab, targetMeta),
      }
    : undefined;

  const srcMem = peekSessionMemory(sourceId);
  const dstMem = ensureSessionMemory(targetId);
  if (srcMem && dstMem) {
    dstMem.dock.focusWidth = srcMem.dock.focusWidth;
    dstMem.workspace.narrowShowList = srcMem.workspace.narrowShowList;
  }

  // adoptBranchedSession：只继承 RightDock 开合/宽度与 narrowShowList，重置其余全部工作区与搜索态。
  if (kind === 'adopt-branch') {
    return rightPanel ? { rightPanel } : {};
  }

  const oldRoots = sourceMeta ? sessionRootsOf(sourceMeta) : [];
  const newRoots = sessionRootsOf(targetMeta);
  const sameCwd = Boolean(
    sourceMeta &&
      panelPathEq(sourceMeta.cwd, targetMeta.cwd, { sessionId: sourceId }) &&
      Boolean(sourceMeta.worktree) === Boolean(targetMeta.worktree) &&
      oldRoots.length === newRoots.length &&
      oldRoots.every((r, i) => panelPathEq(r, newRoots[i] ?? '', { root: r })),
  );

  // 复制 Tier A 只读工作区/搜索态（同根直接复制，跨根 worktree 仅按相对路径重基址只读视图偏好）。
  if (srcMem && dstMem) {
    // 1) FileTree（不复制 clipboard）
    const nextExpanded: Record<string, string> = {};
    for (const [, rawDir] of Object.entries(srcMem.fileTree.expanded)) {
      const mapped = sameCwd ? rawDir : rebaseAcrossRoots(rawDir, oldRoots, newRoots, sourceId);
      if (mapped) {
        const mk = panelPathKey(mapped, { root: findOwnerRoot(mapped, newRoots, targetId), sessionId: targetId });
        nextExpanded[mk] = mapped;
      }
    }
    const nextCollapsed: Record<string, string> = {};
    for (const [, rawRoot] of Object.entries(srcMem.fileTree.collapsedRoots)) {
      const mapped = sameCwd ? rawRoot : rebaseAcrossRoots(rawRoot, oldRoots, newRoots, sourceId);
      if (mapped) {
        const mk = panelPathKey(mapped, { root: mapped, sessionId: targetId });
        nextCollapsed[mk] = mapped;
      }
    }
    const selMapped = srcMem.fileTree.selectedNode
      ? sameCwd
        ? srcMem.fileTree.selectedNode.path
        : rebaseAcrossRoots(srcMem.fileTree.selectedNode.path, oldRoots, newRoots, sourceId)
      : null;
    const focMapped = srcMem.fileTree.focusedNode
      ? sameCwd
        ? srcMem.fileTree.focusedNode.path
        : rebaseAcrossRoots(srcMem.fileTree.focusedNode.path, oldRoots, newRoots, sourceId)
      : null;

    dstMem.fileTree = {
      expanded: nextExpanded,
      collapsedRoots: nextCollapsed,
      filter: srcMem.fileTree.filter,
      clipboard: null,
      selectedNode: selMapped && srcMem.fileTree.selectedNode
        ? {
            path: selMapped,
            canonicalKey: panelPathKey(selMapped, { root: findOwnerRoot(selMapped, newRoots, targetId), sessionId: targetId }),
            dir: srcMem.fileTree.selectedNode.dir,
          }
        : null,
      focusedNode: focMapped && srcMem.fileTree.focusedNode
        ? {
            path: focMapped,
            canonicalKey: panelPathKey(focMapped, { root: findOwnerRoot(focMapped, newRoots, targetId), sessionId: targetId }),
            dir: srcMem.fileTree.focusedNode.dir,
          }
        : null,
      scrollTop: srcMem.fileTree.scrollTop,
      scrollLeft: srcMem.fileTree.scrollLeft,
    };

    // 2) FilePreview readonly view prefs
    for (const [, entry] of srcMem.filePreviewByPath) {
      const mapped = sameCwd ? entry.rawPath : rebaseAcrossRoots(entry.rawPath, oldRoots, newRoots, sourceId);
      if (!mapped) continue;
      const newKey = panelPathKey(mapped, { root: findOwnerRoot(mapped, newRoots, targetId), sessionId: targetId });
      const cloned = cloneReadonlyFilePreviewMemory(entry, mapped, newKey);
      if (!sameCwd) {
        // 跨隔离工作区仅保留只读预览 prefs，编辑模式态归位，避免误载入旧草稿编辑态
        cloned.contentSignature = null;
      }
      dstMem.filePreviewByPath.set(newKey, cloned);
    }

    // 3) DiffView readonly view prefs (只在同 cwd 继承，隔离 worktree 改动独立)
    if (sameCwd) {
      for (const [, entry] of srcMem.diffViewByPath) {
        dstMem.diffViewByPath.set(entry.canonicalKey, cloneReadonlyDiffViewMemory(entry, entry.rawPath, entry.canonicalKey));
      }
    }

    // 4) SearchPanel 查询词与筛选（请求代次归零）
    const nextScope = !srcMem.search.scope
      ? ''
      : sameCwd
        ? srcMem.search.scope
        : (rebaseAcrossRoots(srcMem.search.scope, oldRoots, newRoots, sourceId) ?? '');
    dstMem.search = {
      query: srcMem.search.query,
      caseSensitive: srcMem.search.caseSensitive,
      regex: srcMem.search.regex,
      scope: nextScope,
      ran: null,
      preserveCase: srcMem.search.preserveCase,
      stats: null,
      error: null,
      replaceOpen: srcMem.search.replaceOpen,
      replaceText: srcMem.search.replaceText,
      collapsedFiles: [],
      replaceFailures: [],
      scrollTop: 0,
    };
  }

  // 复制 store 侧 workspaceViews / filePreviewViews（只读剥离草稿）
  const srcWv = state.workspaceViews[sourceId];
  let workspaceView: WorkspacePanelView | undefined;
  if (srcWv) {
    const srcFiles = getOpenFiles(srcWv);
    const mappedFiles = srcFiles
      .map((f) => {
        const mapped = sameCwd ? f.path : rebaseAcrossRoots(f.path, oldRoots, newRoots, sourceId);
        return mapped ? { path: mapped } : null;
      })
      .filter((f): f is { path: string } => f !== null);
    const srcActive = getActiveFile(srcWv);
    const mappedActivePath = srcActive
      ? sameCwd
        ? srcActive.path
        : rebaseAcrossRoots(srcActive.path, oldRoots, newRoots, sourceId)
      : null;
    const activeItem =
      (mappedActivePath ? mappedFiles.find((f) => panelPathEq(f.path, mappedActivePath)) : null) ??
      mappedFiles[mappedFiles.length - 1] ??
      null;
    workspaceView = {
      file: activeItem,
      openFiles: mappedFiles,
      activeFilePath: activeItem?.path ?? null,
      fileTreeCollapsed: mappedFiles.length > 0 ? Boolean(srcWv.fileTreeCollapsed) : false,
      changesListCollapsed: sameCwd && srcWv.diff ? Boolean(srcWv.changesListCollapsed) : false,
      diff: sameCwd && srcWv.diff ? { path: srcWv.diff.path, external: false, accepted: srcWv.diff.accepted } : null,
    };
  }

  const srcFpViews = state.filePreviewViews[sourceId];
  let filePreviewViews: Record<string, FilePreviewViewState | undefined> | undefined;
  if (srcFpViews) {
    const out: Record<string, FilePreviewViewState | undefined> = {};
    let any = false;
    for (const [rawPath, snap] of Object.entries(srcFpViews)) {
      const stripped = stripReadonlyFilePreviewSnap(snap);
      if (!stripped) continue;
      const mapped = sameCwd ? rawPath : rebaseAcrossRoots(rawPath, oldRoots, newRoots, sourceId);
      if (!mapped) continue;
      out[mapped] = stripped;
      any = true;
    }
    if (any) filePreviewViews = out;
  }

  // 仅「切引擎继续聊」承接原会话的放大态，分支/克隆会话保持未放大以免串态。
  const dockFocus = kind === 'fork-to-engine' && state.dockFocusBySession?.[sourceId] ? true : undefined;

  return {
    ...(rightPanel ? { rightPanel } : {}),
    ...(dockFocus ? { dockFocus } : {}),
    ...(workspaceView ? { workspaceView } : {}),
    ...(filePreviewViews ? { filePreviewViews } : {}),
  };
}

// ── 3. 工作区文件系统事件迁移（FileTree 改名/目录移动/删除联动全部新旧缓存）────

export interface MigratePathsOptions {
  roots: readonly string[];
  /** 正被 FilePreview 保留为 dirty orphan 的规范化路径集合（删除事件时保留预览态）。 */
  dirtyPreviewKeys?: ReadonlySet<string>;
}

export function migrateRightPanelMemoryOnFsEvent(
  sessionId: string,
  ev: FsPathEvent,
  opts: MigratePathsOptions,
): void {
  const mem = peekSessionMemory(sessionId);
  if (ev.kind === 'moved' && ev.newPath) {
    const newPath = ev.newPath;
    const oldRoot = findOwnerRoot(ev.path, opts.roots, sessionId);
    const newRoot = findOwnerRoot(newPath, opts.roots, sessionId);
    const oldOpts = { root: oldRoot, sessionId };
    const newOpts = { root: newRoot, sessionId };

    if (mem) {
      // FileTree expanded + collapsedRoots
      const nextExp: Record<string, string> = {};
      for (const [, rawDir] of Object.entries(mem.fileTree.expanded)) {
        const moved = rebaseCanonicalPath(rawDir, ev.path, newPath, ev.dir, oldOpts);
        const finalPath = moved ?? rawDir;
        nextExp[panelPathKey(finalPath, moved ? newOpts : oldOpts)] = finalPath;
      }
      mem.fileTree.expanded = nextExp;

      const nextCol: Record<string, string> = {};
      for (const [, rawDir] of Object.entries(mem.fileTree.collapsedRoots)) {
        const moved = rebaseCanonicalPath(rawDir, ev.path, newPath, ev.dir, oldOpts);
        const finalPath = moved ?? rawDir;
        nextCol[panelPathKey(finalPath, moved ? newOpts : oldOpts)] = finalPath;
      }
      mem.fileTree.collapsedRoots = nextCol;

      if (mem.fileTree.selectedNode) {
        const moved = rebaseCanonicalPath(mem.fileTree.selectedNode.path, ev.path, newPath, ev.dir, oldOpts);
        if (moved) {
          mem.fileTree.selectedNode = {
            path: moved,
            canonicalKey: panelPathKey(moved, newOpts),
            dir: mem.fileTree.selectedNode.dir,
          };
        }
      }
      if (mem.fileTree.focusedNode) {
        const moved = rebaseCanonicalPath(mem.fileTree.focusedNode.path, ev.path, newPath, ev.dir, oldOpts);
        if (moved) {
          mem.fileTree.focusedNode = {
            path: moved,
            canonicalKey: panelPathKey(moved, newOpts),
            dir: mem.fileTree.focusedNode.dir,
          };
        }
      }
      if (mem.fileTree.clipboard) {
        const moved = rebaseCanonicalPath(mem.fileTree.clipboard.path, ev.path, newPath, ev.dir, oldOpts);
        if (moved) {
          mem.fileTree.clipboard = {
            ...mem.fileTree.clipboard,
            path: moved,
            canonicalKey: panelPathKey(moved, newOpts),
          };
        }
      }

      // FilePreview Tier A
      const nextFp = new Map<string, FilePreviewMemory>();
      for (const [k, fp] of mem.filePreviewByPath.entries()) {
        const moved = rebaseCanonicalPath(fp.rawPath, ev.path, newPath, ev.dir, oldOpts);
        if (!moved) {
          if (!nextFp.has(k)) nextFp.set(k, fp);
          continue;
        }
        const nk = panelPathKey(moved, newOpts);
        const existing = nextFp.get(nk);
        const rebased = createDefaultFilePreviewMemory(moved, nk);
        Object.assign(rebased, fp, { rawPath: moved, canonicalKey: nk });
        // 冲突避让：保留待迁者（或若目标已存在 dirty 状态而迁入非 dirty 则谨慎合并）
        if (!existing || opts.dirtyPreviewKeys?.has(k)) {
          nextFp.set(nk, rebased);
        }
      }
      mem.filePreviewByPath = nextFp;

      // DiffView Tier A
      const nextDiff = new Map<string, DiffViewMemory>();
      for (const [k, dv] of mem.diffViewByPath.entries()) {
        const moved = rebaseCanonicalPath(dv.rawPath, ev.path, newPath, ev.dir, oldOpts);
        if (!moved) {
          if (!nextDiff.has(k)) nextDiff.set(k, dv);
          continue;
        }
        const nk = panelPathKey(moved, newOpts);
        const rebased = createDefaultDiffViewMemory(moved, nk);
        Object.assign(rebased, dv, { rawPath: moved, canonicalKey: nk });
        nextDiff.set(nk, rebased);
      }
      mem.diffViewByPath = nextDiff;

      // SearchPanel collapsedFiles
      mem.search.collapsedFiles = mem.search.collapsedFiles.map(
        (p) => rebaseCanonicalPath(p, ev.path, newPath, ev.dir, oldOpts) ?? p,
      );
    }

    // Tier B children / diff / search groups
    const rebaseFsNodes = (nodes: readonly FsNode[]): FsNode[] => {
      let changed = false;
      const mapped = nodes.map((node) => {
        const movedNodePath = rebaseCanonicalPath(node.path, ev.path, newPath, ev.dir, oldOpts);
        if (!movedNodePath) return node;
        changed = true;
        return { ...node, path: movedNodePath };
      });
      return changed ? mapped : [...nodes];
    };
    const tierB = listSessionTierBPathsForMove(sessionId);
    const treeMoves: Array<{ oldMapKey: string; newRawPath: string; newCanonicalKey: string; nodes: FsNode[] }> = [];
    const treeDeletes: string[] = [];
    for (const item of tierB.treeDirs) {
      const moved = rebaseCanonicalPath(item.rawPath, ev.path, newPath, ev.dir, oldOpts);
      if (moved) {
        treeMoves.push({
          oldMapKey: item.oldMapKey,
          newRawPath: moved,
          newCanonicalKey: panelPathKey(moved, newOpts),
          nodes: rebaseFsNodes(item.nodes),
        });
      }
    }
    const diffMoves: Array<{ oldMapKey: string; newRawPath: string; newCanonicalKey: string; payload: unknown }> = [];
    const diffDeletes: string[] = [];
    for (const item of tierB.diffs) {
      const moved = rebaseCanonicalPath(item.rawPath, ev.path, newPath, ev.dir, oldOpts);
      if (moved) {
        diffMoves.push({
          oldMapKey: item.oldMapKey,
          newRawPath: moved,
          newCanonicalKey: panelPathKey(moved, newOpts),
          payload: item.payload,
        });
      }
    }
    const fileMoves: Array<{
      oldMapKey: string;
      newRawPath: string;
      newCanonicalKey: string;
      payload: CachedFilePreviewEntry;
    }> = [];
    const fileDeletes: string[] = [];
    for (const item of tierB.fileContents) {
      const moved = rebaseCanonicalPath(item.rawPath, ev.path, newPath, ev.dir, oldOpts);
      if (moved) {
        fileMoves.push({
          oldMapKey: item.oldMapKey,
          newRawPath: moved,
          newCanonicalKey: panelPathKey(moved, newOpts),
          payload: item.payload,
        });
      }
    }
    replaceMovedTierBKeys(sessionId, treeMoves, treeDeletes, diffMoves, diffDeletes, fileMoves, fileDeletes);
    deleteCachedSearchGroups(sessionId);
    return;
  }

  if (ev.kind === 'deleted') {
    const owner = findOwnerRoot(ev.path, opts.roots, sessionId);
    const pathOpts = { root: owner, sessionId };
    const hit = (candidate: string): boolean =>
      ev.dir ? isPathSameOrUnder(candidate, ev.path, pathOpts) : panelPathEq(candidate, ev.path, pathOpts);

    if (mem) {
      for (const [k, rawDir] of Object.entries(mem.fileTree.expanded)) {
        if (hit(rawDir)) delete mem.fileTree.expanded[k];
      }
      for (const [k, rawDir] of Object.entries(mem.fileTree.collapsedRoots)) {
        if (hit(rawDir)) delete mem.fileTree.collapsedRoots[k];
      }
      if (mem.fileTree.selectedNode && hit(mem.fileTree.selectedNode.path)) {
        mem.fileTree.selectedNode = null;
      }
      if (mem.fileTree.focusedNode && hit(mem.fileTree.focusedNode.path)) {
        mem.fileTree.focusedNode = null;
      }
      if (mem.fileTree.clipboard && hit(mem.fileTree.clipboard.path)) {
        mem.fileTree.clipboard = null;
      }

      for (const [k, fp] of [...mem.filePreviewByPath.entries()]) {
        if (!hit(fp.rawPath)) continue;
        // 脏编辑器进 orphan 态：保留预览视图与 editView 状态；仅清理干净文件
        if (opts.dirtyPreviewKeys?.has(k)) continue;
        mem.filePreviewByPath.delete(k);
      }
      for (const [k, dv] of [...mem.diffViewByPath.entries()]) {
        if (hit(dv.rawPath)) mem.diffViewByPath.delete(k);
      }
      mem.search.collapsedFiles = mem.search.collapsedFiles.filter((p) => !hit(p));
    }

    const tierB = listSessionTierBPathsForMove(sessionId);
    const treeDeletes = tierB.treeDirs.filter((i) => hit(i.rawPath)).map((i) => i.oldMapKey);
    const diffDeletes = tierB.diffs.filter((i) => hit(i.rawPath)).map((i) => i.oldMapKey);
    const fileDeletes = tierB.fileContents.filter((i) => hit(i.rawPath)).map((i) => i.oldMapKey);
    replaceMovedTierBKeys(sessionId, [], treeDeletes, [], diffDeletes, [], fileDeletes);
    deleteCachedSearchGroups(sessionId);
  }
}
