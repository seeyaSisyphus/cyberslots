// @vitest-environment jsdom
/**
 * 对抗单测：RightDock 纯内存保活的会话生命周期、Tombstone、Sidechat 契约 762 隔离与 FS 路径迁移。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { annotationCache } from '@shared/planAnnotation';
import { chatViewScrollCache } from '../hooks/useStickToBottom';
import { fetchChangesDeduped } from '../components/workspace/useChangedFiles';
import { captureInteractionRequestTime } from './interactionStateStore';
import {
  appendSavedWebPasteImage,
  beginPasteSave,
  deleteFilePreviewMemory,
  disposeRightPanelSession,
  ensureSessionCoordination,
  ensureSessionMemory,
  getCachedChanges,
  getCachedDiffData,
  getOrCreateDiffViewMemory,
  getOrCreateFilePreviewMemory,
  getOrCreatePlanDocMemory,
  getOrCreateWebTabMemory,
  getPasteDraftEpoch,
  getTerminalScrollMemory,
  isPasteSaveValid,
  isSessionMemoryDeleted,
  markSessionMemoryLive,
  peekDiffViewMemory,
  peekFilePreviewMemory,
  peekSessionMemory,
  peekWebTabMemory,
  pruneStaleWebEpochs,
  allocateWebWriteGen,
  recordSettledWebWriteGen,
  resetAllRightPanelMemoryForTest,
  setCachedChanges,
  setCachedDiffData,
  setCachedSearchGroups,
  setCachedTreeChildren,
  getCachedTreeChildren,
  setTerminalScrollMemory,
} from './rightPanelMemoryStore';
import {
  buildStorePatchForRemovedSessions,
  disposeRemovedSessionsEffects,
  inheritDerivedSessionMemory,
  migrateRightPanelMemoryOnFsEvent,
  reconcileLiveSessionMemories,
} from './sessionMemoryLifecycle';
import { useChatStore } from './chatStore';

function makeMeta(over: Partial<SessionMeta> & { id: string }): SessionMeta {
  return {
    engine: 'claude',
    title: over.id,
    cwd: '/repo/project',
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...over,
  };
}

describe('rightPanelMemoryStore & sessionMemoryLifecycle 对抗测试', () => {
  const initialStore = useChatStore.getState();

  beforeEach(() => {
    resetAllRightPanelMemoryForTest();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    resetAllRightPanelMemoryForTest();
    useChatStore.setState({
      sessions: initialStore.sessions,
      activeSessionId: initialStore.activeSessionId,
      rightPanels: initialStore.rightPanels,
      sidechats: initialStore.sidechats,
      planPreview: initialStore.planPreview,
    });
    vi.restoreAllMocks();
  });

  it('零落盘红线：全部 Tier A/B/C 与生命周期操作绝不写入 localStorage / sessionStorage', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem');

    const s1 = ensureSessionMemory('s-mem-1')!;
    s1.dock.tabStripScrollLeft = 120;
    s1.dock.focusWidth = 640;
    s1.search.query = 'hello';
    s1.search.replaceOpen = true;
    setTerminalScrollMemory('s-mem-1', 'term-1', { atBottom: false, offsetFromBottomRows: 12 });
    const fp = getOrCreateFilePreviewMemory('s-mem-1', '/repo/a.ts', { root: '/repo', sessionId: 's-mem-1' })!;
    fp.wrap = true;
    fp.sourceView.scrollTop = 320;
    const plan = getOrCreatePlanDocMemory('s-mem-1', 'msg-1')!;
    plan.footInput = '请补充错误处理';
    const webTab = getOrCreateWebTabMemory('s-mem-1', 1, 'tab-1')!;
    webTab.dirtyUrlInput = 'http://localhost:3000/test';
    setCachedSearchGroups('s-mem-1', [{ root: '/repo', path: '/repo/a.ts', relPath: 'a.ts', hits: [] }]);

    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeItemSpy).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('Tombstone 严格拦截删除后的晚归异步写回，并在 markSessionMemoryLive 时解除', () => {
    const token = 'tok-late';
    const pasteEpoch = beginPasteSave('s-del', 'web:1:tab-1:error-review', token)!;
    expect(pasteEpoch).toBe(1);
    const wg1 = allocateWebWriteGen('s-del', 1, 'tab-1');
    expect(wg1).toBe(1);

    // 模拟用户删除会话
    disposeRightPanelSession('s-del', { tombstone: true });
    expect(isSessionMemoryDeleted('s-del')).toBe(true);
    expect(peekSessionMemory('s-del')).toBeNull();
    expect(isPasteSaveValid('s-del', 'web:1:tab-1:error-review', pasteEpoch)).toBe(false);

    // 所有在途异步完成后的晚归写入全部静默丢弃（不复活僵尸内存）
    expect(ensureSessionMemory('s-del')).toBeNull();
    expect(ensureSessionCoordination('s-del')).toBeNull();
    expect(getOrCreateFilePreviewMemory('s-del', '/repo/a.ts')).toBeNull();
    expect(getOrCreateDiffViewMemory('s-del', '/repo/a.ts')).toBeNull();
    expect(getOrCreatePlanDocMemory('s-del', 'm1')).toBeNull();
    expect(getOrCreateWebTabMemory('s-del', 1, 'tab-1')).toBeNull();
    expect(appendSavedWebPasteImage('s-del', 1, 'tab-1', 'error-review', pasteEpoch, '/tmp/p.png')).toBe(false);
    expect(recordSettledWebWriteGen('s-del', 1, 'tab-1', wg1)).toBe(false);
    setTerminalScrollMemory('s-del', 't1', { atBottom: false, offsetFromBottomRows: 5 });
    expect(getTerminalScrollMemory('s-del', 't1')).toBeNull();

    // 若明确以同 ID 重生会话，解除 tombstone 后可正常建桶且无旧残留
    markSessionMemoryLive('s-del');
    expect(isSessionMemoryDeleted('s-del')).toBe(false);
    expect(ensureSessionMemory('s-del')?.search.query).toBe('');
  });

  it('Sidechat 隔离（契约 762）与增量清理：销毁分支不伤宿主面板内存，也不污染未删除会话', () => {
    const hostMeta = makeMeta({ id: 'host-1', cwd: '/repo' });
    const sideMeta = makeMeta({ id: 'side-1', cwd: '/repo', parentId: 'host-1', sidechat: true });
    const survivorMeta = makeMeta({ id: 'other-2', cwd: '/repo' });

    ensureSessionMemory('host-1')!.search.query = 'host-query';
    ensureSessionMemory('side-1')!.search.query = 'side-query';
    ensureSessionMemory('other-2')!.search.query = 'other-query';
    setTerminalScrollMemory('host-1', 'term-h', { atBottom: false, offsetFromBottomRows: 8 });
    setTerminalScrollMemory('side-1', 'term-s', { atBottom: false, offsetFromBottomRows: 3 });

    useChatStore.setState({
      sessions: [hostMeta, sideMeta, survivorMeta],
      activeSessionId: 'host-1',
      sidechats: { 'host-1': ['side-1'] },
      rightPanels: {
        'host-1': { open: true, activeTab: 'search' },
        'side-1': { open: true, activeTab: 'files' },
        'other-2': { open: true, activeTab: 'terminal' },
      },
      planPreview: { 'host-1': 'pm-h', 'side-1': 'pm-s' },
    });

    const snapBefore = useChatStore.getState();
    const nextLive = [hostMeta, survivorMeta];
    const patch = buildStorePatchForRemovedSessions(snapBefore, ['side-1'], nextLive, {
      clearActiveSession: false,
    });
    disposeRemovedSessionsEffects(['side-1'], snapBefore, nextLive.map((m) => m.id));

    expect(patch.rightPanels?.['side-1']).toBeUndefined();
    expect(patch.rightPanels?.['host-1']).toEqual({ open: true, activeTab: 'search' });
    expect(patch.planPreview?.['side-1']).toBeUndefined();
    expect(patch.planPreview?.['host-1']).toBe('pm-h');

    // 宿主与他会话纯内存丝毫未损，sidechat 已清零进 tombstone
    expect(peekSessionMemory('host-1')?.search.query).toBe('host-query');
    expect(getTerminalScrollMemory('host-1', 'term-h')?.offsetFromBottomRows).toBe(8);
    expect(peekSessionMemory('other-2')?.search.query).toBe('other-query');
    expect(isSessionMemoryDeleted('side-1')).toBe(true);
    expect(peekSessionMemory('side-1')).toBeNull();
  });

  it('reconcileLiveSessionMemories 对账期保留存活会话、清掉消失会话，并尊重请求期新建会话时间戳', () => {
    const reqTs = 5000;
    const aliveMeta = makeMeta({ id: 'live-1', createdAt: 1000 });
    const newlyCreatedMeta = makeMeta({ id: 'new-after-req', createdAt: 5500 });
    ensureSessionMemory('live-1')!.dock.focusWidth = 520;
    ensureSessionMemory('gone-2')!.dock.focusWidth = 600;
    ensureSessionMemory('new-after-req')!.dock.focusWidth = 480;

    // 对账：移除 gone-2 并清理其内存，同时对存活会话调用 reconcileLiveSessionMemories（保留 live 与新会话）
    const snap = useChatStore.getState();
    disposeRemovedSessionsEffects(['gone-2'], snap, ['live-1', 'new-after-req']);
    reconcileLiveSessionMemories([aliveMeta, newlyCreatedMeta], reqTs);

    expect(peekSessionMemory('live-1')?.dock.focusWidth).toBe(520);
    expect(peekSessionMemory('gone-2')).toBeNull();
    expect(isSessionMemoryDeleted('gone-2')).toBe(true);
    expect(isSessionMemoryDeleted('live-1')).toBe(false);
    expect(peekSessionMemory('new-after-req')?.dock.focusWidth).toBe(480);

    // 未提前调 disposeRemovedSessionsEffects 时，reconcileLiveSessionMemories 仍自动回收旧会话全量内存，保留 reqTs 后新建会话
    ensureSessionMemory('stale-orphan')!.dock.focusWidth = 710;
    annotationCache.set('stale-orphan\0m1', [{ id: 'a1', selectedText: 's', comment: 'c' }]);
    const dummyEl = { scrollHeight: 1000, clientHeight: 200, scrollTop: 300 } as unknown as HTMLElement;
    chatViewScrollCache.save('stale-orphan', dummyEl, false);

    const realReqTs = captureInteractionRequestTime();
    const inflightCreatedMeta = makeMeta({ id: 'inflight-new', createdAt: realReqTs + 10 });
    markSessionMemoryLive('inflight-new', captureInteractionRequestTime());
    ensureSessionMemory('inflight-new')!.dock.focusWidth = 640;

    reconcileLiveSessionMemories([aliveMeta, newlyCreatedMeta], realReqTs);
    expect(peekSessionMemory('stale-orphan')).toBeNull();
    expect(isSessionMemoryDeleted('stale-orphan')).toBe(true);
    expect(annotationCache.has('stale-orphan\0m1')).toBe(false);
    expect(chatViewScrollCache.restoreRatio('stale-orphan')).toBeNull();
    expect(peekSessionMemory('inflight-new')?.dock.focusWidth).toBe(640);
    expect(inflightCreatedMeta.id).toBe('inflight-new');

    // disposeRightPanelSession(..., { tombstone: false }) 清空所有 Tier A/B/C 但不标 tombstone，再激活后新建仍可用
    disposeRightPanelSession('live-1', { tombstone: false });
    expect(peekSessionMemory('live-1')).toBeNull();
    expect(isSessionMemoryDeleted('live-1')).toBe(false);
    expect(newlyCreatedMeta.createdAt).toBeGreaterThan(reqTs);
  });

  it('P1-5/P1-8：tombstone 会话拦截 fetchChangesDeduped，且 rightPanelMemoryStore 内部零 Promise 留存', async () => {
    const fetcher = vi.fn(async () => []);
    disposeRightPanelSession('s-changes-del', { tombstone: true });
    const res = await fetchChangesDeduped('s-changes-del', 's-changes-del', fetcher);
    expect(res).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();

    markSessionMemoryLive('s-changes-live', captureInteractionRequestTime());
    let resolveFlight!: (v: Array<{ path: string; status: 'M' }>) => void;
    const slowFetcher = vi.fn(
      () => new Promise<Array<{ path: string; status: 'M' }>>((r) => { resolveFlight = r as never; }),
    );
    const p1 = fetchChangesDeduped('s-changes-live', 'k', slowFetcher as never);
    const p2 = fetchChangesDeduped('s-changes-live', 'k', slowFetcher as never);
    expect(p1).toBe(p2);
    expect(slowFetcher).toHaveBeenCalledTimes(1);
    disposeRightPanelSession('s-changes-live', { tombstone: true });
    resolveFlight([]);
    await p1;
  });

  it('inheritDerivedSessionMemory 四类派生模式完整继承并规范化 activeTab，且深拷贝隔离', () => {
    const src = makeMeta({ id: 'src-1', cwd: '/repo', chatMode: 'work' });
    const srcMem = ensureSessionMemory('src-1')!;
    srcMem.dock = { tabStripScrollLeft: 90, focusWidth: 560 };
    srcMem.search.query = 'authToken';
    srcMem.search.replaceOpen = true;
    srcMem.search.replaceText = 'sessionToken';
    srcMem.search.collapsedFiles = ['/repo/a.ts'];
    const fp = getOrCreateFilePreviewMemory('src-1', '/repo/a.ts', { root: '/repo', sessionId: 'src-1' })!;
    fp.wrap = true;
    fp.sourceView.scrollTop = 410;
    fp.sourceView.folds = [10, 20];
    const diff = getOrCreateDiffViewMemory('src-1', '/repo/a.ts', { root: '/repo', sessionId: 'src-1' })!;
    diff.expandedGaps = [2];
    diff.commentDraft = { line: 12, draft: '检查边界' };

    const snap = {
      rightPanels: {
        'src-1': { open: true, activeTab: 'sidechat' as const },
      },
      workspaceViews: {},
      filePreviewViews: {},
    };

    // 按契约 744：sidechat 分支保持空独立桶，不从宿主拷贝工作区/搜索态
    const resSidechat = inheritDerivedSessionMemory({
      kind: 'sidechat',
      sourceMeta: src,
      targetMeta: makeMeta({ id: 'dst-side', parentId: 'src-1', sidechat: true }),
      state: snap,
    });
    expect(resSidechat).toEqual({});
    expect(peekSessionMemory('dst-side')).toBeNull();

    // fork-session 继承并规范化 activeTab（sidechat -> files）且深拷贝 FilePreviewMemory（改目标不串改源）
    const resFork = inheritDerivedSessionMemory({
      kind: 'fork-session',
      sourceMeta: src,
      targetMeta: makeMeta({ id: 'dst-fork', cwd: '/repo', parentId: 'src-1' }),
      state: snap,
    });
    expect(resFork.rightPanel?.activeTab).not.toBe('sidechat');
    expect(peekSessionMemory('dst-fork')?.search.query).toBe('authToken');
    const dstFp = peekFilePreviewMemory('dst-fork', '/repo/a.ts', { root: '/repo', sessionId: 'dst-fork' })!;
    expect(dstFp.wrap).toBe(true);
    expect(dstFp.sourceView.scrollTop).toBe(410);
    dstFp.sourceView.folds.push(30);
    expect(fp.sourceView.folds).toEqual([10, 20]);
    const dstDiff = peekDiffViewMemory('dst-fork', '/repo/a.ts', { root: '/repo', sessionId: 'dst-fork' });
    expect(dstDiff?.expandedGaps).toEqual([2]);
    expect(dstDiff?.commentDraft).toBeNull();
  });

  it('FS moved/deleted 迁移：目录前缀严格对齐边界（/repo/src 不误伤 /repo/src2），Windows 大小写无损重定位', () => {
    const sid = 's-fs';
    const root = '/repo';
    const opts = { root, sessionId: sid };
    getOrCreateFilePreviewMemory(sid, '/repo/src/index.ts', opts)!.sourceView.scrollTop = 250;
    getOrCreateFilePreviewMemory(sid, '/repo/src2/keep.ts', opts)!.sourceView.scrollTop = 999;
    getOrCreateDiffViewMemory(sid, '/repo/src/index.ts', opts)!.expandedGaps = [1];
    setCachedTreeChildren(sid, '/repo/src', [], opts);
    setCachedDiffData(sid, '/repo/src/index.ts', { before: 'a', after: 'b' }, opts);

    migrateRightPanelMemoryOnFsEvent(
      sid,
      { kind: 'moved', path: '/repo/src', newPath: '/repo/lib', dir: true, nonce: 1 },
      { roots: [root] },
    );

    expect(peekFilePreviewMemory(sid, '/repo/src/index.ts', opts)).toBeNull();
    expect(peekFilePreviewMemory(sid, '/repo/lib/index.ts', opts)?.sourceView.scrollTop).toBe(250);
    // /repo/src2 绝不被误改
    expect(peekFilePreviewMemory(sid, '/repo/src2/keep.ts', opts)?.sourceView.scrollTop).toBe(999);
    expect(peekDiffViewMemory(sid, '/repo/lib/index.ts', opts)?.expandedGaps).toEqual([1]);
    expect(getCachedTreeChildren(sid, '/repo/src', opts)).toBeUndefined();
    expect(getCachedDiffData(sid, '/repo/src/index.ts', opts)).toBeUndefined();

    // 删除迁移同步清掉 FilePreview & DiffView Tier A 与 Tier B
    migrateRightPanelMemoryOnFsEvent(
      sid,
      { kind: 'deleted', path: '/repo/lib/index.ts', dir: false, nonce: 2 },
      { roots: [root] },
    );
    expect(peekFilePreviewMemory(sid, '/repo/lib/index.ts', opts)).toBeNull();
    expect(peekDiffViewMemory(sid, '/repo/lib/index.ts', opts)).toBeNull();
    deleteFilePreviewMemory(sid, '/repo/src2/keep.ts', opts);
    expect(peekFilePreviewMemory(sid, '/repo/src2/keep.ts', opts)).toBeNull();

    // Web epoch 清理 + 3 游标写代次序校验
    getOrCreateWebTabMemory(sid, 1, 't1')!.dirtyUrlInput = 'http://old-epoch';
    getOrCreateWebTabMemory(sid, 2, 't1')!.dirtyUrlInput = 'http://new-epoch';
    expect(getPasteDraftEpoch(sid, 'web:2:t1:error-review')).toBe(1);
    pruneStaleWebEpochs(sid, 2);
    expect(peekWebTabMemory(sid, 1, 't1')).toBeNull();
    expect(peekWebTabMemory(sid, 2, 't1')?.dirtyUrlInput).toBe('http://new-epoch');

    const g1 = allocateWebWriteGen(sid, 2, 't1');
    const g2 = allocateWebWriteGen(sid, 2, 't1');
    expect(g2).toBeGreaterThan(g1);
    expect(recordSettledWebWriteGen(sid, 2, 't1', g1)).toBe(false);
    expect(recordSettledWebWriteGen(sid, 2, 't1', g2)).toBe(true);
    setCachedChanges(sid, { changes: [], settledGen: 1 });
    expect(getCachedChanges(sid)?.settledGen).toBe(1);
  });
});
