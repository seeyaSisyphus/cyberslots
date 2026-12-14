// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { annotationCache } from '@shared/planAnnotation';
import type { SessionMeta } from '@shared/types';
import {
  buildStorePatchForRemovedSessions,
  disposeRemovedSessionsEffects,
  inheritDerivedSessionMemory,
  migrateRightPanelMemoryOnFsEvent,
  normalizeInheritedActiveTab,
} from './sessionMemoryLifecycle';
import {
  ensureSessionMemory,
  getCachedDiffData,
  getCachedTreeChildren,
  getOrCreateDiffViewMemory,
  getOrCreateFilePreviewMemory,
  getOrCreateWebTabMemory,
  peekSessionMemory,
  resetAllRightPanelMemoryForTest,
  setCachedDiffData,
  setCachedTreeChildren,
} from './rightPanelMemoryStore';
import { chatViewScrollCache } from '../hooks/useStickToBottom';
import type { ChatState } from './chatStoreTypes';

function makeMeta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: id,
    engine: 'claude',
    cwd: '/repo/main',
    chatMode: 'work',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as SessionMeta;
}

describe('sessionMemoryLifecycle · 清理对称、派生继承、路径迁移与存活 sidechat 豁免', () => {
  beforeEach(() => {
    resetAllRightPanelMemoryForTest();
    annotationCache.clear();
  });

  it('onSessionMetasChanged 等价清理已移除会话全量内存与批注，且按契约 762 绝不误清仍存活的 sidechat 子会话', () => {
    const parent = makeMeta('s-parent');
    const deadSibling = makeMeta('s-dead');
    const liveChild = makeMeta('s-child', { sidechat: true, parentId: 's-parent' });

    const deadMem = ensureSessionMemory('s-dead')!;
    deadMem.dock.tabStripScrollLeft = 100;
    const childMem = ensureSessionMemory('s-child')!;
    childMem.sidechatScroll = { ratio: 0.7, atBottom: false };
    getOrCreateWebTabMemory('s-dead', 1, 't1');
    annotationCache.set('s-dead\0msg1', [{ id: '1', selectedText: 'a', comment: 'c' }]);
    annotationCache.set('s-child\0msg1', [{ id: '2', selectedText: 'b', comment: 'keep' }]);

    const disposeFn = vi.fn();
    window.cyberslots = { ...window.cyberslots, terminalDispose: disposeFn };
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const fakeState = {
      sessions: [parent, deadSibling, liveChild],
      ui: { 's-parent': {}, 's-dead': {}, 's-child': {} },
      pendingMessages: {},
      goals: {},
      efforts: {},
      queues: {},
      lastActivity: {},
      turnRetry: {},
      undoing: {},
      antigravityAccountSwitching: {},
      modelPickerRequests: {},
      changesRefreshTick: {},
      diffComments: {},
      drafts: {},
      draftAttachments: { 's-dead': [{ path: '/tmp/x.png', name: 'x.png', isImage: true, preview: 'blob:123' }] },
      draftSegments: {},
      draftXAgent: {},
      composerDrafts: {},
      composerAppends: {},
      selections: {},
      sending: {},
      dispatching: {},
      cancelling: {},
      foldProfileOverride: {},
      snoozedDecisions: {},
      pendingComposerFiles: {},
      pendingFilePreview: {},
      pendingChangePreview: {},
      workspaceViews: { 's-dead': { file: { path: '/repo/a.ts' } }, 's-child': {} },
      filePreviewViews: { 's-dead': { '/repo/a.ts': { mode: 'edit', draft: 'x', baseline: 'y' } } },
      fsEvents: { 's-dead': [] },
      terminals: { 's-dead': [{ id: 'term-dead', cwd: '/repo/main' }] },
      rightPanels: { 's-dead': { open: true, activeTab: 'files' }, 's-parent': { open: true, activeTab: 'side:s-child' } },
      planPreview: { 's-dead': 'm1' },
      webViews: { 's-dead': { status: 'ready', epoch: 1, url: 'https://a', title: '', canGoBack: false, canGoForward: false, popped: false, loading: false } },
      webAnnotations: { 's-dead': [] },
      webRecordings: { 's-dead': [] },
      webDownloads: {
        's-dead': [{ id: 'dl1', filename: 'x.zip' } as never],
        's-child': [{ id: 'dl2', filename: 'y.zip' } as never],
      },
      webDebugDrawerRequests: {},
      webDownloadDrawerRequests: {},
      webErrorReportRequests: {},
      sidechats: { 's-parent': ['s-child', 's-dead'] },
      activeSessionId: 's-dead',
      worktreeMergeSessionId: 's-dead',
    } as unknown as ChatState;

    const nextLive = [parent, liveChild];
    const patch = buildStorePatchForRemovedSessions(fakeState, ['s-dead'], nextLive, { clearActiveSession: true });
    disposeRemovedSessionsEffects(['s-dead'], fakeState, nextLive.map((m) => m.id));

    expect(patch.rightPanels?.['s-dead']).toBeUndefined();
    expect(patch.workspaceViews?.['s-dead']).toBeUndefined();
    expect(patch.filePreviewViews?.['s-dead']).toBeUndefined();
    expect(patch.terminals?.['s-dead']).toBeUndefined();
    expect(patch.webViews?.['s-dead']).toBeUndefined();
    expect(patch.webDownloads?.['s-dead']).toBeUndefined();
    expect(patch.webDownloads?.['s-child']?.length).toBe(1);
    expect(patch.planPreview?.['s-dead']).toBeUndefined();
    expect(patch.sidechats?.['s-parent']).toEqual(['s-child']);
    expect(patch.activeSessionId).toBeNull();
    expect(patch.worktreeMergeSessionId).toBeNull();

    expect(disposeFn).toHaveBeenCalledWith('term-dead');
    expect(revokeSpy).toHaveBeenCalledWith('blob:123');
    expect(peekSessionMemory('s-dead')).toBeNull();
    expect(annotationCache.has('s-dead\0msg1')).toBe(false);

    // 存活嵌套 sidechat 严格未受影响
    expect(peekSessionMemory('s-child')?.sidechatScroll).toEqual({ ratio: 0.7, atBottom: false });
    expect(annotationCache.get('s-child\0msg1')?.[0]?.comment).toBe('keep');
    expect(chatViewScrollCache.restoreRatio('s-dead')).toBeNull();
  });

  it('派生继承 4 类分支：只读态按矩阵复制，核心未保存草稿留在原会话，并归一化 activeTab', () => {
    const src = makeMeta('s-src', { cwd: '/repo/main' });
    const srcMem = ensureSessionMemory('s-src')!;
    srcMem.dock.focusWidth = 960;
    srcMem.workspace.narrowShowList = true;
    srcMem.fileTree.expanded = { '/repo/main/src': '/repo/main/src' };
    srcMem.fileTree.selectedNode = { path: '/repo/main/src/a.ts', canonicalKey: '/repo/main/src/a.ts', dir: false };
    srcMem.search.query = 'hello';
    srcMem.search.preserveCase = true;

    const fp = getOrCreateFilePreviewMemory('s-src', '/repo/main/src/a.ts', { root: '/repo/main' })!;
    fp.wrap = true;
    fp.sourceView.scrollTop = 180;
    fp.consumedLineNonce = 7;
    fp.acknowledgedConflict = { baselineSig: 'b', draftSig: 'd', diskSig: 'k' };

    const dv = getOrCreateDiffViewMemory('s-src', '/repo/main/src/a.ts', { root: '/repo/main' })!;
    dv.scrollByLayout = { inline: { body: { top: 44, left: 8 } } };
    dv.commentDraft = { line: 10, draft: 'unsent note' };

    const storeSnap = {
      rightPanels: { 's-src': { open: true, activeTab: 'term:t1' } },
      workspaceViews: { 's-src': { file: { path: '/repo/main/src/a.ts', line: 9, lineNonce: 7 }, diff: { path: '/repo/main/src/a.ts', external: true } } },
      filePreviewViews: {
        's-src': {
          '/repo/main/src/a.ts': { mode: 'edit' as const, draft: 'dirty', baseline: 'clean', full: true },
        },
      },
    };

    // 1. fork-to-engine（同 cwd）：继承只读态 + 归一化 activeTab，剥离未保存草稿与冲突确认
    const targetEngine = makeMeta('s-engine', { cwd: '/repo/main', engine: 'codex' });
    const resEngine = inheritDerivedSessionMemory({ kind: 'fork-to-engine', sourceMeta: src, targetMeta: targetEngine, state: storeSnap });
    expect(resEngine.rightPanel).toEqual({ open: true, activeTab: 'files' });
    expect(resEngine.filePreviewViews?.['/repo/main/src/a.ts']?.draft).toBeUndefined();
    expect(resEngine.filePreviewViews?.['/repo/main/src/a.ts']?.mode).toBe('source');
    const engMem = peekSessionMemory('s-engine')!;
    expect(engMem.dock.focusWidth).toBe(960);
    expect(engMem.search.query).toBe('hello');
    expect(engMem.search.preserveCase).toBe(true);
    expect(engMem.filePreviewByPath.get('/repo/main/src/a.ts')?.sourceView.scrollTop).toBe(180);
    expect(engMem.filePreviewByPath.get('/repo/main/src/a.ts')?.acknowledgedConflict).toBeNull();
    expect(engMem.diffViewByPath.get('/repo/main/src/a.ts')?.commentDraft).toBeNull();

    // 2. fork-session（隔离 worktree 新 cwd）：按相对路径重基址只读路径
    const targetWt = makeMeta('s-wt', {
      cwd: '/tmp/wt-1',
      worktree: { branch: 'b1', entries: [{ path: '/tmp/wt-1', sourceRepo: '/repo/main', repoRoot: '/repo/main', branch: 'b1', managed: true, baseCommit: 'HEAD' }] },
    });
    const resWt = inheritDerivedSessionMemory({ kind: 'fork-session', sourceMeta: src, targetMeta: targetWt, state: storeSnap });
    expect(resWt.workspaceView?.file?.path).toBe('/tmp/wt-1/src/a.ts');
    expect(peekSessionMemory('s-wt')?.fileTree.selectedNode?.path).toBe('/tmp/wt-1/src/a.ts');
    expect(peekSessionMemory('s-wt')?.filePreviewByPath.get('/tmp/wt-1/src/a.ts')?.sourceView.scrollTop).toBe(180);

    // 3. adopt-branch：只继承布局、不复制工作区与搜索
    const targetAdopt = makeMeta('s-adopt', { chatMode: 'chat', cwd: '/tmp/wt-2' });
    const resAdopt = inheritDerivedSessionMemory({ kind: 'adopt-branch', sourceMeta: src, targetMeta: targetAdopt, state: storeSnap });
    expect(resAdopt.rightPanel).toEqual({ open: true, activeTab: 'web' });
    expect(peekSessionMemory('s-adopt')?.dock.focusWidth).toBe(960);
    expect(peekSessionMemory('s-adopt')?.search.query).toBe('');
    expect(normalizeInheritedActiveTab('plan', makeMeta('x', { chatMode: 'work' }))).toBe('files');
  });

  it('文件系统目录重命名与删除事件联动迁移 Tier A/B 键（且删除时保护脏 orphan）', () => {
    const roots = ['/repo'];
    const fp = getOrCreateFilePreviewMemory('s1', '/repo/src/Foo.ts', { root: '/repo' })!;
    fp.sourceView.scrollTop = 99;
    getOrCreateDiffViewMemory('s1', '/repo/src/Foo.ts', { root: '/repo' })!.expanded = false;
    setCachedTreeChildren('s1', '/repo/src', [{ name: 'Foo.ts', path: '/repo/src/Foo.ts', dir: false }], { root: '/repo' });
    setCachedDiffData('s1', '/repo/src/Foo.ts', { rows: [] }, { root: '/repo' });

    migrateRightPanelMemoryOnFsEvent(
      's1',
      { nonce: 1, kind: 'moved', path: '/repo/src', newPath: '/repo/lib', dir: true },
      { roots },
    );
    expect(peekSessionMemory('s1')?.filePreviewByPath.get('/repo/lib/Foo.ts')?.sourceView.scrollTop).toBe(99);
    expect(peekSessionMemory('s1')?.filePreviewByPath.get('/repo/src/Foo.ts')).toBeUndefined();
    const movedNodes = getCachedTreeChildren('s1', '/repo/lib', { root: '/repo' });
    expect(movedNodes?.length).toBe(1);
    expect(movedNodes?.[0]?.path).toBe('/repo/lib/Foo.ts');
    expect(getCachedDiffData('s1', '/repo/lib/Foo.ts', { root: '/repo' })).toEqual({ rows: [] });

    // 删除时：如果在 dirtyPreviewKeys 中，保留 Tier A Preview 状态（orphan），其余清理
    const dirty = new Set(['/repo/lib/Foo.ts']);
    migrateRightPanelMemoryOnFsEvent(
      's1',
      { nonce: 2, kind: 'deleted', path: '/repo/lib/Foo.ts', dir: false },
      { roots, dirtyPreviewKeys: dirty },
    );
    expect(peekSessionMemory('s1')?.filePreviewByPath.get('/repo/lib/Foo.ts')?.sourceView.scrollTop).toBe(99);
    expect(peekSessionMemory('s1')?.diffViewByPath.get('/repo/lib/Foo.ts')).toBeUndefined();
    expect(getCachedDiffData('s1', '/repo/lib/Foo.ts', { root: '/repo' })).toBeUndefined();
  });
});
