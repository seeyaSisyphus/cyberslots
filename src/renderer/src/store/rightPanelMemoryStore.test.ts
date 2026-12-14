import { beforeEach, describe, expect, it } from 'vitest';

import {
  allocateWebWriteGen,
  appendSavedWebPasteImage,
  beginPasteSave,
  beginSidechatOpening,
  bumpPasteDraftEpoch,
  panelPathEq,
  panelPathKey,
  computeContentSignature,
  confirmRootCaseInsensitive,
  disposeRightPanelSession,
  endPasteSave,
  ensureSessionMemory,
  finishSidechatOpening,
  getCachedChanges,
  getCachedDiffData,
  getCachedSearchGroups,
  getCachedTreeChildren,
  getOrCreateFilePreviewMemory,
  getOrCreateWebTabMemory,
  getTierBStatsForTest,
  isPathSameOrUnder,
  isSessionMemoryDeleted,
  isWindowsFlavorPath,
  makeWebPasteOwnerKey,
  markSessionMemoryLive,
  peekSessionMemory,
  peekWebTabCoord,
  peekWebTabMemory,
  pruneStaleWebEpochs,
  rebaseCanonicalPath,
  recordSettledWebWriteGen,
  resetAllRightPanelMemoryForTest,
  setCachedChanges,
  setCachedDiffData,
  setCachedSearchGroups,
  setCachedTreeChildren,
  useRightPanelMemoryStore,
} from './rightPanelMemoryStore';
import { annotationCache, forgetPlanAnnotationsForSession } from '@shared/planAnnotation';

describe('rightPanelMemoryStore · 路径规范化、三区隔离、LRU 压测与防覆盖不变量', () => {
  beforeEach(() => {
    resetAllRightPanelMemoryForTest();
    annotationCache.clear();
  });

  it('POSIX 大小写严格隔离（foo.ts !== Foo.ts）& WSL /mnt/c 不强制等同 Windows & Windows 折叠', () => {
    expect(panelPathKey('/repo/foo.ts')).toBe('/repo/foo.ts');
    expect(panelPathKey('/repo/Foo.ts')).toBe('/repo/Foo.ts');
    expect(panelPathEq('/repo/foo.ts', '/repo/Foo.ts')).toBe(false);

    // WSL 路径绝不启发式等同 C:\
    expect(isWindowsFlavorPath('/mnt/c/Work/a.ts')).toBe(false);
    expect(panelPathEq('/mnt/c/Work/a.ts', 'C:\\Work\\a.ts')).toBe(false);
    expect(panelPathEq('/mnt/c/Work/a.ts', '/mnt/c/work/a.ts')).toBe(false);

    // Windows 形态统一规范
    expect(panelPathEq('C:\\Work\\Src\\a.ts', 'c:/work/src/A.TS')).toBe(true);
    expect(isPathSameOrUnder('/repo/Src/a.ts', '/repo/src')).toBe(false);
    expect(isPathSameOrUnder('C:\\Work\\Src\\A.ts', 'c:/work/src')).toBe(true);
    expect(rebaseCanonicalPath('/repo/src/A.ts', '/repo/src', '/repo/lib', true)).toBe('/repo/lib/A.ts');

    // FilePreview 桶中 POSIX 大小写绝不碰撞
    const a = getOrCreateFilePreviewMemory('s1', '/repo/foo.ts', { root: '/repo' })!;
    a.sourceView.scrollTop = 123;
    const b = getOrCreateFilePreviewMemory('s1', '/repo/Foo.ts', { root: '/repo' })!;
    b.sourceView.scrollTop = 456;
    expect(getOrCreateFilePreviewMemory('s1', '/repo/foo.ts', { root: '/repo' })!.sourceView.scrollTop).toBe(123);
    expect(getOrCreateFilePreviewMemory('s1', '/repo/Foo.ts', { root: '/repo' })!.sourceView.scrollTop).toBe(456);

    // 已证实大小写不敏感的显式根在对应根下才折叠
    confirmRootCaseInsensitive('s1', '/Volumes/MacRoot', true);
    expect(panelPathEq('/Volumes/MacRoot/Foo.ts', '/Volumes/MacRoot/foo.ts', { sessionId: 's1', root: '/Volumes/MacRoot' })).toBe(true);
  });

  it('Tier B 大量淘汰后，Tier A 全量状态与全部 PlanAnnotation 零丢失', () => {
    const sMem = ensureSessionMemory('s1')!;
    sMem.dock.tabStripScrollLeft = 210;
    sMem.sidechatScroll = { ratio: 0.42, atBottom: false };
    const planKey = 's1\0msg-1';
    annotationCache.set(planKey, [{ id: 'a1', selectedText: 'step 1', comment: 'critical', status: 'anchored' }]);

    // 填爆 Tier B（>240 目录 / >64 diff / >32 search / >64 changes）
    for (let i = 0; i < 300; i += 1) {
      setCachedTreeChildren('s-lru', `/repo/dir-${i}`, [{ name: `f-${i}.ts`, path: `/repo/dir-${i}/f-${i}.ts`, dir: false }]);
    }
    for (let i = 0; i < 90; i += 1) {
      setCachedDiffData('s-lru', `/repo/f-${i}.ts`, { before: 'a'.repeat(1000), after: 'b'.repeat(1000) });
      setCachedSearchGroups(`s-lru-${i}`, [{ root: '/repo', relPath: 'x.ts', path: '/repo/x.ts', hits: [], truncated: false }]);
      setCachedChanges(`s-lru-${i}`, { changes: [], settledGen: i });
    }
    const stats = getTierBStatsForTest();
    expect(stats.treeChildrenEntries).toBeLessThanOrEqual(240);
    expect(stats.diffDataEntries).toBeLessThanOrEqual(64);
    expect(stats.searchGroupsEntries).toBeLessThanOrEqual(32);
    expect(stats.changesEntries).toBeLessThanOrEqual(64);

    // Tier A & annotationCache 丝毫无损
    expect(peekSessionMemory('s1')?.dock.tabStripScrollLeft).toBe(210);
    expect(peekSessionMemory('s1')?.sidechatScroll).toEqual({ ratio: 0.42, atBottom: false });
    expect(annotationCache.get(planKey)?.[0]?.comment).toBe('critical');

    // 同理，大体积字符串不会撑爆字节预算
    setCachedDiffData('s1', '/repo/huge.ts', { huge: 'x'.repeat(20 * 1024 * 1024) });
    expect(getCachedDiffData('s1', '/repo/huge.ts')).toBeUndefined();

    forgetPlanAnnotationsForSession('s1');
    expect(annotationCache.has(planKey)).toBe(false);
  });

  it('墓碑保护 + 粘贴保存 epoch + Web (epoch, tabId) 隔离与三游标校验', () => {
    // sidechat opening token 竞态防错关
    const t1 = beginSidechatOpening('s1');
    const t2 = beginSidechatOpening('s1');
    finishSidechatOpening('s1', t1);
    expect(useRightPanelMemoryStore.getState().sidechatOpening.s1).toBe(true);
    finishSidechatOpening('s1', t2);
    expect(useRightPanelMemoryStore.getState().sidechatOpening.s1).toBe(false);

    // Web (epoch, tabId) 隔离与 epoch 清退
    const tabA1 = getOrCreateWebTabMemory('s1', 1, 'tab-A')!;
    tabA1.recordingReview = { startedAt: 100, includeNet: true, draft: 'hello', pastedImagePaths: [], stepsScrollTop: 88 };
    const tabB1 = getOrCreateWebTabMemory('s1', 1, 'tab-B')!;
    tabB1.findText = 'query-b';

    // 粘贴保存 epoch 取消防复活
    const owner = makeWebPasteOwnerKey(1, 'tab-A', 'recording-review');
    const pasteEpoch = beginPasteSave('s1', owner, 'tok-1')!;
    bumpPasteDraftEpoch('s1', owner); // 用户取消/清空草稿
    expect(appendSavedWebPasteImage('s1', 1, 'tab-A', 'recording-review', pasteEpoch, '/tmp/late.png')).toBe(false);
    endPasteSave('s1', owner, 'tok-1');

    // Web writeGen 单调性与乱序判定 + 未创建桶时不复活 Coord (P2-4)
    const g1 = allocateWebWriteGen('s1', 1, 'tab-A');
    const g2 = allocateWebWriteGen('s1', 1, 'tab-A');
    expect(g2).toBeGreaterThan(g1);
    expect(recordSettledWebWriteGen('s1', 1, 'tab-A', g1)).toBe(false);
    expect(recordSettledWebWriteGen('s1', 1, 'tab-A', g2)).toBe(true);
    expect(recordSettledWebWriteGen('s1', 1, 'missing-tab', 1)).toBe(false);
    expect(peekWebTabCoord('s1', 1, 'missing-tab')).toBeNull();

    // 组 off (epoch = 0) 或新 epoch 彻底清理旧 epoch 桶
    pruneStaleWebEpochs('s1', 0);
    expect(peekWebTabMemory('s1', 1, 'tab-A')).toBeNull();
    expect(peekWebTabMemory('s1', 1, 'tab-B')).toBeNull();
    expect(peekWebTabCoord('s1', 1, 'tab-A')).toBeNull();

    // 删除墓碑拦住异步迟到写入，且严格封顶 512 防无界泄漏 (P2-4)
    disposeRightPanelSession('s1', { tombstone: true });
    expect(ensureSessionMemory('s1')).toBeNull();
    expect(getCachedTreeChildren('s1', '/repo')).toBeUndefined();
    expect(getCachedChanges('s1')).toBeUndefined();
    expect(getCachedSearchGroups('s1')).toBeUndefined();
    for (let i = 0; i < 600; i += 1) {
      disposeRightPanelSession(`s-tomb-${i}`, { tombstone: true });
    }
    // 最早淘汰出 512 上限的墓碑已回收，最近删除仍在墓碑内
    expect(isSessionMemoryDeleted('s-tomb-599')).toBe(true);
    expect(isSessionMemoryDeleted('s1')).toBe(false);

    // 重新激活恢复可写
    markSessionMemoryLive('s1');
    expect(ensureSessionMemory('s1')).not.toBeNull();
    expect(computeContentSignature('abc')).not.toBe(computeContentSignature('abd'));
  });
});
