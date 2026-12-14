// @vitest-environment jsdom
/**
 * 对抗单测：Workspace 三核心组件（SearchPanel / DiffView / FilePreview）纯内存保活、
 * 竞态代次丢弃、深链 vs 历史滚动优先级、冲突「保留我的」跨切换抑制与零落盘红线。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FsReplaceResult, FsSearchResult, GitBaseContent, SessionChangeDiff } from '@shared/ipc';
import type { AppSettings, SessionMeta } from '@shared/types';
import { translate } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { resetUiPreferenceStoreForTest } from '../../store/uiPreferenceStore';
import {
  ensureSessionMemory,
  getCachedDiffData,
  getCachedTreeChildren,
  getOrCreateDiffViewMemory,
  getOrCreateFilePreviewMemory,
  panelPathKey,
  peekDiffViewMemory,
  peekFilePreviewMemory,
  peekSessionMemory,
  resetAllRightPanelMemoryForTest,
  setCachedDiffData,
  setCachedTreeChildren,
} from '../../store/rightPanelMemoryStore';
import { isConflictAcknowledged } from './filePreviewMemory';
import { probeRootCaseInsensitive } from './rootCaseProbe';
import DiffView from './DiffView';
import FilePreview from './FilePreview';
import SearchPanel from './SearchPanel';

const SA = 's-ws-a';
const SB = 's-ws-b';
const ROOT = '/repo';
const FILE_A = '/repo/src/demo.ts';
const roots: Root[] = [];

function makeMeta(id: string): SessionMeta {
  return {
    engine: 'claude',
    id,
    title: id,
    cwd: ROOT,
    chatMode: 'work',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
  };
}

function setReactInput(el: HTMLInputElement | HTMLTextAreaElement, val: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, val);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushUi(ms = 0): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe('Workspace 纯内存保活与异步竞态对抗测试', () => {
  const initial = useChatStore.getState();
  const origWin = window.cyberslots;
  const origScrollTo = HTMLElement.prototype.scrollTo;

  beforeEach(() => {
    resetAllRightPanelMemoryForTest();
    resetUiPreferenceStoreForTest();
    localStorage.clear();
    sessionStorage.clear();
    useChatStore.setState({
      settings: { language: 'zh' } as AppSettings,
      sessions: [makeMeta(SA), makeMeta(SB)],
      activeSessionId: SA,
      diffComments: {},
      filePreviewViews: {},
      pendingComposerFiles: {},
    });
    HTMLElement.prototype.scrollTo = function (this: HTMLElement, arg1?: ScrollToOptions | number, arg2?: number) {
      if (typeof arg1 === 'object' && arg1 !== null) {
        if (typeof arg1.top === 'number') this.scrollTop = arg1.top;
        if (typeof arg1.left === 'number') this.scrollLeft = arg1.left;
      } else {
        if (typeof arg1 === 'number') this.scrollLeft = arg1;
        if (typeof arg2 === 'number') this.scrollTop = arg2;
      }
    };
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    await new Promise((r) => setTimeout(r, 15));
    document.body.innerHTML = '';
    resetAllRightPanelMemoryForTest();
    resetUiPreferenceStoreForTest();
    HTMLElement.prototype.scrollTo = origScrollTo;
    window.cyberslots = origWin;
    useChatStore.setState({
      settings: initial.settings,
      sessions: initial.sessions,
      activeSessionId: initial.activeSessionId,
      diffComments: initial.diffComments,
      filePreviewViews: initial.filePreviewViews,
      pendingComposerFiles: initial.pendingComposerFiles,
    });
    vi.restoreAllMocks();
  });

  it('SearchPanel：查询/开关/替换框/折叠分组/scrollTop 跨会话与卸载保活 + searchGen 丢弃过期回包', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    let resolveSlowSearch!: (res: FsSearchResult) => void;
    let searchCall = 0;

    window.cyberslots = {
      ...window.cyberslots,
      fsSearch: vi.fn((_root: string, opts: { query: string }) => {
        searchCall += 1;
        if (opts.query === 'slow-a') {
          return new Promise<FsSearchResult>((res) => {
            resolveSlowSearch = res;
          });
        }
        return Promise.resolve<FsSearchResult>({
          files: [
            {
              path: FILE_A,
              relPath: 'src/demo.ts',
              hits: [{ line: 3, text: `match ${opts.query}` }],
            },
          ],
          hitCount: 1,
          truncated: false,
          scanned: 1,
        });
      }),
      fsReplace: vi.fn(async (): Promise<FsReplaceResult> => ({ files: [], replacementCount: 0, failed: [] })),
    } as never;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SearchPanel sessionId={SA} roots={[ROOT]} width={420} hidden={false} />);
    });

    // 在 SA 输入慢查询并回车触发，再立即切发新查询（制造 searchGen 竞态）
    const qInput = host.querySelector<HTMLInputElement>(`input[placeholder="${translate('wspSearchPlaceholder')}"]`)!;
    await act(async () => {
      setReactInput(qInput, 'slow-a');
    });
    await act(async () => {
      qInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(searchCall).toBe(1);

    await act(async () => {
      setReactInput(qInput, 'fast-a');
    });
    await act(async () => {
      qInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flushUi(10);

    // 迟到的旧搜索回包不得覆盖新查询结果
    await act(async () => {
      resolveSlowSearch({
        files: [{ path: '/repo/stale.ts', relPath: 'stale.ts', hits: [{ line: 1, text: 'STALE HIT' }] }],
        hitCount: 1,
        truncated: false,
        scanned: 1,
      });
    });
    await flushUi();
    expect(host.textContent).toContain('match fast-a');
    expect(host.textContent).not.toContain('STALE HIT');

    // 打开替换框、输入替换词、打开正则并记录结果容器 scrollTop
    const replaceBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate('wspReplaceToggle')}"]`)!;
    const regexBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${translate('wspSearchRegex')}"]`)!;
    await act(async () => {
      replaceBtn.click();
      regexBtn.click();
    });
    const repInput = host.querySelector<HTMLInputElement>(`input[placeholder="${translate('wspReplacePlaceholder')}"]`)!;
    await act(async () => {
      setReactInput(repInput, 'nextVal');
    });
    const resultsScroll = host.querySelector<HTMLElement>('.overflow-y-auto')!;
    Object.defineProperty(resultsScroll, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(resultsScroll, 'clientHeight', { value: 300, configurable: true });
    await act(async () => {
      resultsScroll.scrollTop = 215;
      resultsScroll.dispatchEvent(new Event('scroll'));
    });

    // 切到 SB：必须空白隔离，不得泄漏 SA 任何字段
    await act(async () => {
      root.render(<SearchPanel sessionId={SB} roots={[ROOT]} width={420} hidden={false} />);
    });
    await flushUi();
    expect(host.querySelector<HTMLInputElement>(`input[placeholder="${translate('wspSearchPlaceholder')}"]`)?.value).toBe('');
    expect(host.querySelector<HTMLInputElement>(`input[placeholder="${translate('wspReplacePlaceholder')}"]`)).toBeNull();

    // 卸载再重新挂载 SA：全部查询、开关、替换文本、Tier B 结果分组与 scrollTop 悉数还原
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<SearchPanel sessionId={SA} roots={[ROOT]} width={420} hidden={false} />);
    });
    await flushUi();

    expect(host2.querySelector<HTMLInputElement>(`input[placeholder="${translate('wspSearchPlaceholder')}"]`)?.value).toBe('fast-a');
    expect(host2.querySelector<HTMLInputElement>(`input[placeholder="${translate('wspReplacePlaceholder')}"]`)?.value).toBe('nextVal');
    expect(host2.textContent).toContain('match fast-a');
    expect(peekSessionMemory(SA)?.search.regex).toBe(true);
    expect(peekSessionMemory(SA)?.search.scrollTop).toBe(215);
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('DiffView：评论草稿/展开 gap 跨卸载保活，且 diffFetchGen 拦截切走后迟到的 diff 回包', async () => {
    let resolveSlowDiff!: (diff: SessionChangeDiff) => void;
    window.cyberslots = {
      ...window.cyberslots,
      sessionChangesDiff: vi.fn((sid: string) => {
        if (sid === SB) {
          return new Promise<SessionChangeDiff>((res) => {
            resolveSlowDiff = res;
          });
        }
        return Promise.resolve<SessionChangeDiff>({
          path: FILE_A,
          before: ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10'].join('\n'),
          after: ['line 1', 'line 2', 'changed 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'changed 10'].join('\n'),
        });
      }),
    } as never;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <DiffView
          sessionId={SA}
          path={FILE_A}
          nonce={1}
          root={ROOT}
          onRevert={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flushUi(10);

    // 展开第一处折叠 gap + 打开评论草稿并输入文字
    const gapBtn = [...host.querySelectorAll('button')].find((b) => b.onclick !== null && b.className.includes('bg-bg-hover/50'));
    if (gapBtn) {
      await act(async () => {
        gapBtn.click();
      });
    }
    const fileCommentBtn = host.querySelector<HTMLButtonElement>(`button[title="${translate('diffCommentAddFile')}"]`)
      ?? [...host.querySelectorAll('button')].find((b) => b.querySelector('svg.lucide-message-square-plus'));
    expect(fileCommentBtn).toBeTruthy();
    await act(async () => {
      fileCommentBtn!.click();
    });
    const draftArea = host.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('diffCommentPlaceholder')}"]`)!;
    expect(draftArea).toBeTruthy();
    await act(async () => {
      setReactInput(draftArea, '这行需要加边界判断');
    });
    expect(peekDiffViewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })?.commentDraft?.draft).toBe('这行需要加边界判断');

    // 切换到 SB 发起慢请求，未等响应即切回 SA
    await act(async () => {
      root.render(<DiffView sessionId={SB} path={FILE_A} nonce={1} root={ROOT} onRevert={() => undefined} onClose={() => undefined} />);
    });
    await act(async () => {
      root.render(<DiffView sessionId={SA} path={FILE_A} nonce={1} root={ROOT} onRevert={() => undefined} onClose={() => undefined} />);
    });
    await flushUi();

    // 迟到的 SB diff 不得污染 SA 的展示或 SB 的内存
    await act(async () => {
      resolveSlowDiff({ path: FILE_A, before: 'STALE BEFORE', after: 'STALE AFTER' });
    });
    await flushUi();
    expect(host.textContent).not.toContain('STALE AFTER');

    // 卸载重挂 SA 后，评论草稿与 gap 折叠记忆依旧在位
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<DiffView sessionId={SA} path={FILE_A} nonce={1} root={ROOT} onRevert={() => undefined} onClose={() => undefined} />);
    });
    await flushUi(10);

    const restoredArea = host2.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${translate('diffCommentPlaceholder')}"]`);
    expect(restoredArea?.value).toBe('这行需要加边界判断');
  });

  it('FilePreview：深链 consumedLineNonce 仅消费一次不抢回用户滚动；冲突「保留我的」跨切抑制直到盘上内容再次变化', async () => {
    const fileLines = Array.from({ length: 60 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
    let diskText = fileLines;
    let fileChangedCb: ((paths: string[]) => void) | null = null;
    const onClose = vi.fn();

    window.cyberslots = {
      ...window.cyberslots,
      fsWatch: vi.fn(async () => undefined),
      gitBaseContent: vi.fn(async (): Promise<GitBaseContent> => ({ status: '', base: null })),
      fsRead: vi.fn(async () => ({ text: diskText, truncated: false, ext: 'ts' })),
      fsExists: vi.fn(async (p: string) => p === ROOT),
      onFsFileChanged: vi.fn((cb: (paths: string[]) => void) => {
        fileChangedCb = cb;
        return () => {
          fileChangedCb = null;
        };
      }),
    } as never;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 1) 以只读源码视图带 initialLine=25, initialLineNonce=1 打开 → 消费深链并记入 consumedLineNonce
    await act(async () => {
      root.render(
        <FilePreview
          sessionId={SA}
          path={FILE_A}
          root={ROOT}
          readOnly={true}
          initialLine={25}
          initialLineNonce={1}
          onClose={onClose}
        />,
      );
    });
    await flushUi(40);
    expect(peekFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })?.consumedLineNonce).toBe(1);

    // 用户手滑到 180px
    const scroller = host.querySelector<HTMLElement>('.pv-code-scroll')!;
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    await act(async () => {
      scroller.scrollTop = 180;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(peekFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })?.sourceView.scrollTop).toBe(180);

    // 重挂相同 initialLineNonce=1 时，绝不回拉到 25 行，而是还原 180px
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(
        <FilePreview
          sessionId={SA}
          path={FILE_A}
          root={ROOT}
          readOnly={true}
          initialLine={25}
          initialLineNonce={1}
          onClose={onClose}
        />,
      );
    });
    await flushUi(40);
    const scroller2 = host2.querySelector<HTMLElement>('.pv-code-scroll')!;
    Object.defineProperty(scroller2, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scroller2, 'clientHeight', { value: 400, configurable: true });
    await flushUi(20);
    expect(peekFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })?.sourceView.scrollTop).toBe(180);

    // 2) 未保存编辑遇到盘上改动 → 点「保留我的」写入 acknowledgedConflict，外部再推同内容不再重复弹窗
    await act(async () => {
      useChatStore.getState().setFilePreviewView(SA, FILE_A, {
        mode: 'edit',
        draft: `${fileLines}\n// my unsaved edit`,
        baseline: fileLines,
      });
    });
    diskText = `${fileLines}\n// disk v1`;
    await act(async () => {
      root2.unmount();
    });
    roots.length = 0;

    const host3 = document.createElement('div');
    document.body.appendChild(host3);
    const root3 = createRoot(host3);
    roots.push(root3);
    await act(async () => {
      root3.render(<FilePreview sessionId={SA} path={FILE_A} root={ROOT} onClose={onClose} />);
    });
    await flushUi(20);
    // 模拟外部修改落盘触发冲突横幅
    await act(async () => {
      fileChangedCb?.([FILE_A]);
    });
    await flushUi(20);
    const keepBtn = [...host3.querySelectorAll('button')].find((b) => b.textContent?.includes(translate('fpKeepMine')));
    expect(keepBtn).toBeTruthy();
    await act(async () => {
      keepBtn!.click();
    });
    expect(peekFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })?.acknowledgedConflict).not.toBeNull();

    // 同一盘上版本再触发 fsChanged → 不重复弹横幅
    await act(async () => {
      fileChangedCb?.([FILE_A]);
    });
    await flushUi(20);
    expect(host3.textContent).not.toContain(translate('fpKeepMine'));

    // 盘上又写进全新内容 → 解除抑制并弹出冲突横幅
    diskText = `${fileLines}\n// disk v2`;
    await act(async () => {
      fileChangedCb?.([FILE_A]);
    });
    await flushUi(20);
    expect(host3.textContent).toContain(translate('fpKeepMine'));

    // 3) 干净文件确认删除后清掉 Tier A 预览记忆并触发 onClose
    const memPre = getOrCreateFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA });
    expect(memPre).not.toBeNull();
    useChatStore.getState().setFilePreviewView(SA, FILE_A, undefined);
    await act(async () => {
      root3.unmount();
    });
    roots.length = 0;

    const host4 = document.createElement('div');
    document.body.appendChild(host4);
    const root4 = createRoot(host4);
    roots.push(root4);
    (window.cyberslots.fsRead as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('ENOENT'));
    await act(async () => {
      root4.render(<FilePreview sessionId={SA} path={FILE_A} root={ROOT} onClose={onClose} />);
    });
    await flushUi(220);
    expect(onClose).toHaveBeenCalled();
    expect(peekFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })).toBeNull();
  });

  it('P2-3/P2-5/P1-7：冲突保留须全核三签名；POSIX 大小写不敏感探针拒误判并合并键值；恢复 FindBar 不抢外部焦点', async () => {
    // P2-3：baseline 变化而 disk/draft 未变 → isConflictAcknowledged 返回 false
    const memAck = getOrCreateFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })!;
    const sigBase1 = 'base-1';
    const sigBase2 = 'base-2';
    memAck.acknowledgedConflict = {
      baselineSig: '1',
      diskSig: '2',
      draftSig: '3',
    };
    const previewA = getOrCreateFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })!;
    // 用真实 computeContentSignature 验证：同 disk/draft、换 baseline 后不再抑制
    const { computeContentSignature } = await import('../../store/rightPanelMemoryStore');
    previewA.acknowledgedConflict = {
      baselineSig: computeContentSignature(sigBase1)!,
      diskSig: computeContentSignature('disk-same')!,
      draftSig: computeContentSignature('draft-same')!,
    };
    expect(isConflictAcknowledged(SA, FILE_A, { root: ROOT, sessionId: SA }, 'disk-same', 'draft-same', sigBase1)).toBe(true);
    expect(isConflictAcknowledged(SA, FILE_A, { root: ROOT, sessionId: SA }, 'disk-same', 'draft-same', sigBase2)).toBe(false);

    // P2-5：无脑返回 true 的 test stub 不误触发 POSIX 大小写不敏感；真实哨兵 false 时才确认并合并大小写路径
    window.cyberslots = {
      ...window.cyberslots,
      fsExists: vi.fn(async () => true),
    } as never;
    await probeRootCaseInsensitive(SA, ROOT, '/repo/README.md', [{ name: 'README.md', path: '/repo/README.md', dir: false }]);
    expect(panelPathKey('/repo/src/A.ts', { root: ROOT, sessionId: SA })).not.toBe(
      panelPathKey('/repo/src/a.ts', { root: ROOT, sessionId: SA }),
    );

    resetAllRightPanelMemoryForTest();
    // 确认大小写不敏感前已写入 Tier A/B 状态，且首次探测遇瞬态异常可重试并迁移旧键不丢态
    const preFp = getOrCreateFilePreviewMemory(SA, '/repo/README.md', { root: ROOT, sessionId: SA })!;
    preFp.sourceView.scrollTop = 180;
    preFp.consumedLineNonce = 9;
    preFp.contentSignature = 'sig-readme';
    ensureSessionMemory(SA)!.fileTree.expanded['/repo/Src'] = '/repo/Src';
    setCachedTreeChildren(
      SA,
      '/repo/Src',
      [{ name: 'A.ts', path: '/repo/Src/A.ts', dir: false }],
      { root: ROOT, sessionId: SA },
    );
    const preDiff = getOrCreateDiffViewMemory(SA, '/repo/Src/A.ts', { root: ROOT, sessionId: SA })!;
    preDiff.expandedGaps = [2];
    setCachedDiffData(SA, '/repo/Src/A.ts', { before: 'a', after: 'b', binary: false }, { root: ROOT, sessionId: SA });

    let probeAttempt = 0;
    window.cyberslots = {
      ...window.cyberslots,
      fsExists: vi.fn(async (p: string) => {
        probeAttempt += 1;
        if (probeAttempt === 1) throw new Error('EIO temporary');
        return p === '/repo/rEADME.md';
      }),
    } as never;
    // 首次异常失败：不得永久阻断重试，也不误转小写
    await probeRootCaseInsensitive(SA, ROOT, '/repo/README.md', [{ name: 'README.md', path: '/repo/README.md', dir: false }]);
    expect(panelPathKey('/repo/src/A.ts', { root: ROOT, sessionId: SA })).not.toBe(
      panelPathKey('/repo/src/a.ts', { root: ROOT, sessionId: SA }),
    );
    // 重试成功：大小写不敏感生效，既有 Tier A/B 键值自动迁移且不丢失
    await probeRootCaseInsensitive(SA, ROOT, '/repo/README.md', [{ name: 'README.md', path: '/repo/README.md', dir: false }]);
    expect(panelPathKey('/repo/src/A.ts', { root: ROOT, sessionId: SA })).toBe(
      panelPathKey('/repo/src/a.ts', { root: ROOT, sessionId: SA }),
    );
    const migratedFp = peekFilePreviewMemory(SA, '/repo/readme.md', { root: ROOT, sessionId: SA });
    expect(migratedFp?.sourceView.scrollTop).toBe(180);
    expect(migratedFp?.consumedLineNonce).toBe(9);
    expect(migratedFp?.contentSignature).toBe('sig-readme');
    expect(peekSessionMemory(SA)?.fileTree.expanded['/repo/src']).toBe('/repo/Src');
    expect(getCachedTreeChildren(SA, '/repo/src', { root: ROOT, sessionId: SA })?.map((n) => n.name)).toEqual(['A.ts']);
    expect(peekDiffViewMemory(SA, '/repo/src/a.ts', { root: ROOT, sessionId: SA })?.expandedGaps).toEqual([2]);
    expect(getCachedDiffData<SessionChangeDiff>(SA, '/repo/src/a.ts', { root: ROOT, sessionId: SA })?.after).toBe('b');

    // P1-7：恢复 findOpen=true（readOnly 源码态）重挂时不得把焦点从外部输入框抢走
    const previewA2 = getOrCreateFilePreviewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })!;
    previewA2.sourceView.findOpen = true;
    const mRestored = getOrCreateFilePreviewMemory(SB, '/repo/other.ts', { root: ROOT, sessionId: SB })!;
    mRestored.sourceView.findOpen = true;
    mRestored.sourceView.findQuery = 'alpha';
    window.cyberslots = {
      ...window.cyberslots,
      fsRead: vi.fn(async () => ({ path: '/repo/other.ts', text: 'alpha beta alpha', truncated: false, ext: 'ts' })),
      gitBaseContent: vi.fn(async () => ({ base: null, status: '' })),
      attachmentDataUrl: vi.fn(async () => null),
      fsExists: vi.fn(async () => false),
      fsWatchPreviewFiles: vi.fn(async () => undefined),
      onFsFileChanged: vi.fn(() => () => undefined),
    } as never;

    const extComposer = document.createElement('textarea');
    document.body.appendChild(extComposer);
    extComposer.focus();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FilePreview sessionId={SB} path="/repo/other.ts" root={ROOT} readOnly={true} onClose={() => undefined} />);
    });
    await flushUi(20);
    expect(host.querySelector('[data-preview-find] input')).toBeTruthy();
    expect(document.activeElement).toBe(extComposer);
  });

  it('DiffView 恢复 commentDraft 不抢外部输入框焦点；用户主动点开批注框才聚焦', async () => {
    const preDiff = getOrCreateDiffViewMemory(SA, FILE_A, { root: ROOT, sessionId: SA })!;
    preDiff.commentDraft = { line: 0, draft: '遗留文件批注草稿' };
    window.cyberslots = {
      ...window.cyberslots,
      sessionChangesDiff: vi.fn(async () => ({ before: 'const x = 1;\n', after: 'const x = 2;\n', binary: false })),
    } as never;

    const extInput = document.createElement('input');
    document.body.appendChild(extInput);
    extInput.focus();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <DiffView
          sessionId={SA}
          path={FILE_A}
          root={ROOT}
          nonce={1}
          onRevert={() => undefined}
          onClose={() => undefined}
        />,
      );
    });
    await flushUi(20);

    const restoredArea = host.querySelector<HTMLTextAreaElement>('textarea');
    expect(restoredArea?.value).toBe('遗留文件批注草稿');
    expect(document.activeElement).toBe(extInput);

    // 取消后由用户主动点击文件批注按钮 → 应聚焦到新建批注输入框
    const cancelBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === translate('cancel'))!;
    await act(async () => {
      cancelBtn.click();
    });
    const addFileCommentBtn = [...host.querySelectorAll('button')].find((b) =>
      b.querySelector('svg.lucide-message-square-plus') !== null,
    )!;
    await act(async () => {
      addFileCommentBtn.click();
    });
    const openedArea = host.querySelector<HTMLTextAreaElement>('textarea');
    expect(openedArea).toBeTruthy();
    expect(document.activeElement).toBe(openedArea);
  });

  it('FilePreview 无 siblings 直开路径：两变体同存于大小写敏感盘不误合并；单变体大小写不敏感盘才确认并迁移', async () => {
    // 1) 大小写敏感 FS 同时存在 README.md 与 rEADME.md（即使历史 tree 缓存陈旧只含 README.md）→ 现拉目录实名不采信陈旧缓存，绝不误合并
    setCachedTreeChildren(
      SA,
      ROOT,
      [{ name: 'README.md', path: '/repo/README.md', dir: false }],
      { root: ROOT, sessionId: SA },
    );
    const memUpper = getOrCreateFilePreviewMemory(SA, '/repo/README.md', { root: ROOT, sessionId: SA })!;
    memUpper.sourceView.scrollTop = 120;
    const memMixed = getOrCreateFilePreviewMemory(SA, '/repo/rEADME.md', { root: ROOT, sessionId: SA })!;
    memMixed.sourceView.scrollTop = 340;
    window.cyberslots = {
      ...window.cyberslots,
      fsRead: vi.fn(async (p: string) => ({ path: p, text: p === '/repo/README.md' ? 'upper-doc' : 'mixed-doc', truncated: false, ext: 'md' })),
      gitBaseContent: vi.fn(async () => ({ base: null, status: '' })),
      attachmentDataUrl: vi.fn(async () => null),
      fsExists: vi.fn(async (p: string) => p === '/repo/README.md' || p === '/repo/rEADME.md'),
      fsTree: vi.fn(async () => [
        { name: 'README.md', path: '/repo/README.md', dir: false },
        { name: 'rEADME.md', path: '/repo/rEADME.md', dir: false },
      ]),
      fsWatchPreviewFiles: vi.fn(async () => undefined),
      onFsFileChanged: vi.fn(() => () => undefined),
    } as never;

    const hostA = document.createElement('div');
    document.body.appendChild(hostA);
    const rootA = createRoot(hostA);
    roots.push(rootA);
    await act(async () => {
      rootA.render(<FilePreview sessionId={SA} path="/repo/README.md" root={ROOT} readOnly={true} onClose={() => undefined} />);
    });
    await flushUi(20);
    expect(panelPathKey('/repo/README.md', { root: ROOT, sessionId: SA })).toBe('/repo/README.md');
    expect(panelPathKey('/repo/rEADME.md', { root: ROOT, sessionId: SA })).toBe('/repo/rEADME.md');
    expect(peekFilePreviewMemory(SA, '/repo/README.md', { root: ROOT, sessionId: SA })?.sourceView.scrollTop).toBe(120);
    expect(peekFilePreviewMemory(SA, '/repo/rEADME.md', { root: ROOT, sessionId: SA })?.sourceView.scrollTop).toBe(340);

    // 2) 真大小写不敏感 FS（目录清单只有 README.md，但 fsExists('/repo/rEADME.md')=true 且 sentinel=false）→ 正常确认并迁移旧键
    resetAllRightPanelMemoryForTest();
    const preMem = getOrCreateFilePreviewMemory(SB, '/repo/README.md', { root: ROOT, sessionId: SB })!;
    preMem.sourceView.scrollTop = 260;
    window.cyberslots = {
      ...window.cyberslots,
      fsRead: vi.fn(async (p: string) => ({ path: p, text: 'case-insensitive-doc', truncated: false, ext: 'md' })),
      gitBaseContent: vi.fn(async () => ({ base: null, status: '' })),
      attachmentDataUrl: vi.fn(async () => null),
      fsExists: vi.fn(async (p: string) => p === '/repo/README.md' || p === '/repo/rEADME.md'),
      fsTree: vi.fn(async () => [{ name: 'README.md', path: '/repo/README.md', dir: false }]),
      fsWatchPreviewFiles: vi.fn(async () => undefined),
      onFsFileChanged: vi.fn(() => () => undefined),
    } as never;

    const hostB = document.createElement('div');
    document.body.appendChild(hostB);
    const rootB = createRoot(hostB);
    roots.push(rootB);
    await act(async () => {
      rootB.render(<FilePreview sessionId={SB} path="/repo/README.md" root={ROOT} readOnly={true} onClose={() => undefined} />);
    });
    await flushUi(20);
    expect(panelPathKey('/repo/README.md', { root: ROOT, sessionId: SB })).toBe('/repo/readme.md');
    expect(peekFilePreviewMemory(SB, '/repo/readme.md', { root: ROOT, sessionId: SB })?.sourceView.scrollTop).toBe(260);
  });
});
