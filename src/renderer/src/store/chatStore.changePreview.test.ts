// @vitest-environment jsdom
/**
 * requestChangePreview 的多根路径解析回归（契约 362 附带问题）。
 *
 * 变更面板与文件预览必须同口径：
 *   - 相对路径交给主进程按会话全部根解析（direct-first + 根基名亲和 + 后缀/同名）；
 *   - 删除文件没有磁盘实体时，回落到同步拼装路径；
 *   - 绝对路径/`..` 越界必须拒绝，不能把工作区外文件带进 changesDiff 读盘链路。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activateLocalFileLink, activateWebLink } from '../linkActions';
import { useChatStore } from './chatStore';
import { cleanupDeletedSidechatHostArtifacts } from './chatStoreHelpers';
import { useConfirmStore } from './confirmStore';
import { useToastStore } from './toastStore';

type AnyBridge = Record<string, unknown>;

function installBridge(fsResolve: (sessionId: string, rawPath: string) => Promise<string | null>): AnyBridge {
  const bridge: AnyBridge = { fsResolve: vi.fn(fsResolve) };
  (window as unknown as { cyberslots?: AnyBridge }).cyberslots = bridge;
  return bridge;
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  useChatStore.setState({
    activeSessionId: 's-multi',
    sessions: [
      {
        id: 's-multi',
        chatMode: 'work',
        cwd: 'D:/frontend/ws-a',
        workspaceRoots: [
          'D:/frontend/ws-a',
          'D:/frontend/ws-b',
          'D:/projects/app/app-api',
          'D:/projects/app/app-ui',
        ],
      } as never,
    ],
    pendingChangePreview: {},
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  useConfirmStore.getState().answer('cancel');
  useToastStore.setState({ active: null });
  delete (window as unknown as { cyberslots?: AnyBridge }).cyberslots;
});

describe('requestChangePreview — 多根工作区', () => {
  it('★ 非 active 根的裸相对路径：交给主进程按全部根解析', async () => {
    const bridge = installBridge(async () => 'D:/projects/app/app-api/config/config.uat.json');
    useChatStore.getState().requestChangePreview('s-multi', 'config/config.uat.json');
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
        'D:/projects/app/app-api/config/config.uat.json',
      );
    });
    expect(bridge.fsResolve).toHaveBeenCalledWith('s-multi', 'config/config.uat.json');
  });

  it('★ 与文件预览同优先级：主进程 direct-first 结果覆盖同步亲和兜底', async () => {
    useChatStore.setState({
      sessions: [
        {
          id: 's-multi',
          chatMode: 'work',
          cwd: 'D:/frontend/ws-a',
          workspaceRoots: [
            'D:/frontend/ws-a',
            'D:/projects/app/app-api',
            'D:/projects/app/app-ui',
          ],
        } as never,
      ],
    } as never);
    // 同步亲和兜底会拼到 app-api 根；主进程 direct-first 命中 active 根内的
    // 真实精确相对路径，changes 面板必须以主进程结果为准。
    installBridge(async () => 'D:/frontend/ws-a/app-api/entry.json');
    useChatStore.getState().requestChangePreview('s-multi', 'app-api/entry.json');
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
        'D:/frontend/ws-a/app-api/entry.json',
      );
    });
  });

  it('删除文件（主进程解析 null）回落到同步拼装路径', async () => {
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-multi', 'src/main/foo.ts');
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
        'D:/frontend/ws-a/src/main/foo.ts',
      );
    });
  });

  it('绝对路径在非 active 根内 → 正常打开', () => {
    useChatStore.getState().requestChangePreview('s-multi', 'D:/projects/app/app-ui/config/config.json');
    expect(useChatStore.getState().pendingChangePreview['s-multi']?.path).toBe(
      'D:/projects/app/app-ui/config/config.json',
    );
  });

  it('★ 绝对路径越界 → 不打开 changes 面板', async () => {
    useChatStore.getState().requestChangePreview('s-multi', 'D:/outside/secret.txt');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });

  it('★ 相对 `..` 越界 → 不打开 changes 面板', async () => {
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-multi', '../../secret.txt');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });

  it('★ 裸文件名主进程 not-found（删除/多处同名）→ 不回落猜测', async () => {
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-multi', 'config.json');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });

  it('★ 切会话后迟到的异步解析结果作废', async () => {
    let resolveFn!: (value: string | null) => void;
    installBridge(
      () =>
        new Promise<string | null>((resolve) => {
          resolveFn = resolve;
        }),
    );
    useChatStore.getState().requestChangePreview('s-multi', 'config/config.uat.json');
    useChatStore.setState({ activeSessionId: 's-other' } as never);
    resolveFn('D:/projects/app/app-api/config/config.uat.json');
    await tick();
    expect(useChatStore.getState().pendingChangePreview['s-multi']).toBeUndefined();
  });
});

describe('sidechat 分支 → 宿主 RightDock 面板路由', () => {
  it('requestFilePreview：用分支自身解析路径，预览信号落到宿主 parentId（worktree 同样适用）', async () => {
    const parent = {
      id: 's-parent',
      chatMode: 'work',
      cwd: 'D:/repo/main',
      workspaceRoots: ['D:/repo/main'],
    };
    const side = {
      id: 's-side',
      chatMode: 'work',
      sidechat: true,
      parentId: 's-parent',
      cwd: 'D:/userData/worktrees/side-branch',
      workspaceRoots: ['D:/userData/worktrees/side-branch'],
    };
    useChatStore.setState({
      activeSessionId: 's-parent',
      sessions: [parent as never, side as never],
      pendingFilePreview: {},
    } as never);
    const bridge = installBridge(async () => 'D:/userData/worktrees/side-branch/liulanqi.md');

    const res = await useChatStore.getState().requestFilePreview('s-side', 'liulanqi.md', 42);
    expect(res).toMatchObject({ ok: true, path: 'D:/userData/worktrees/side-branch/liulanqi.md' });
    expect(bridge.fsResolve).toHaveBeenCalledWith('s-side', 'liulanqi.md');
    expect(useChatStore.getState().pendingFilePreview['s-parent']).toMatchObject({
      path: 'D:/userData/worktrees/side-branch/liulanqi.md',
      line: 42,
    });
    expect(useChatStore.getState().pendingFilePreview['s-side']).toBeUndefined();
  });

  it('requestChangePreview：sidechat 分支走分支解析并落到宿主文件预览，透传 line，失败弹瞬态 Toast', async () => {
    const parent = {
      id: 's-parent',
      chatMode: 'work',
      cwd: 'D:/repo/main',
      workspaceRoots: ['D:/repo/main'],
    };
    const side = {
      id: 's-side',
      chatMode: 'work',
      sidechat: true,
      parentId: 's-parent',
      cwd: 'D:/repo/main',
      workspaceRoots: ['D:/repo/main'],
    };
    useChatStore.setState({
      activeSessionId: 's-parent',
      sessions: [parent as never, side as never],
      pendingFilePreview: {},
      pendingChangePreview: {},
    } as never);
    const bridge = installBridge(async () => 'D:/repo/main/src/foo.ts');

    useChatStore.getState().requestChangePreview('s-side', 'src/foo.ts', 200);
    await vi.waitFor(() => {
      expect(useChatStore.getState().pendingFilePreview['s-parent']).toMatchObject({
        path: 'D:/repo/main/src/foo.ts',
        line: 200,
        sourceSessionId: 's-side',
      });
    });
    expect(bridge.fsResolve).toHaveBeenCalledWith('s-side', 'src/foo.ts');
    expect(useChatStore.getState().pendingChangePreview['s-parent']).toBeUndefined();
    expect(useChatStore.getState().pendingChangePreview['s-side']).toBeUndefined();

    // 找不到文件 → 走 showToast 警告
    useToastStore.setState({ active: null });
    installBridge(async () => null);
    useChatStore.getState().requestChangePreview('s-side', 'missing.ts', 12);
    await vi.waitFor(() => {
      expect(useToastStore.getState().active?.kind).toBe('warn');
      expect(useToastStore.getState().active?.message).toContain('missing.ts');
    });

    // resolve 抛错 → 走 showToast 警告
    useToastStore.setState({ active: null });
    installBridge(async () => {
      throw new Error('ipc down');
    });
    useChatStore.getState().requestChangePreview('s-side', 'broken.ts', 5);
    await vi.waitFor(() => {
      expect(useToastStore.getState().active?.kind).toBe('warn');
      expect(useToastStore.getState().active?.message).toContain('ipc down');
    });
  });

  it('同毫秒连点 requestFilePreview：单调 nonce 严格递增，不被 FilePreview 同行去重吞掉', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00.000Z'));
    installBridge(async (_sid, raw) => `D:/repo/${raw}`);
    useChatStore.setState({
      sessions: [
        { id: 's-parent', chatMode: 'work', cwd: 'D:/repo' } as never,
        { id: 's-side', chatMode: 'work', sidechat: true, parentId: 's-parent', cwd: 'D:/repo' } as never,
      ],
      pendingFilePreview: {},
    } as never);

    await useChatStore.getState().requestFilePreview('s-side', 'a.md', 18);
    const n1 = useChatStore.getState().pendingFilePreview['s-parent']?.nonce;
    await useChatStore.getState().requestFilePreview('s-side', 'a.md', 18);
    const n2 = useChatStore.getState().pendingFilePreview['s-parent']?.nonce;

    expect(typeof n1).toBe('number');
    expect(typeof n2).toBe('number');
    expect(n2!).toBeGreaterThan(n1!);
  });

  it('webOpenInPanel：sidechat 内打开网页/HTML 时切开宿主 RightDock；宿主已弹出独立窗时保持原状不拆 dock', async () => {
    const webOpen = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: AnyBridge }).cyberslots = { webOpen };
    useChatStore.setState({
      sessions: [
        { id: 's-parent', chatMode: 'work', cwd: 'D:/repo' } as never,
        { id: 's-side', chatMode: 'work', sidechat: true, parentId: 's-parent', cwd: 'D:/repo' } as never,
      ],
      rightPanels: {},
      webViews: {},
      dockFocusBySession: {},
    } as never);

    await useChatStore.getState().webOpenInPanel('s-side', 'https://example.com/');
    expect(useChatStore.getState().rightPanels['s-parent']).toEqual({ open: true, activeTab: 'web' });
    expect(useChatStore.getState().rightPanels['s-side']).toBeUndefined();
    expect(webOpen).toHaveBeenCalledWith('s-parent', 'https://example.com/');

    // 宿主已弹出独立窗：保持 rightPanels['s-parent'] 与 dockFocus 不变，仅调 webOpen('s-parent', ...)
    webOpen.mockClear();
    useChatStore.setState({
      rightPanels: { 's-parent': { open: true, activeTab: 'side:s-side' } },
      webViews: { 's-parent': { popped: true } as never },
      dockFocusBySession: {},
    } as never);
    await useChatStore.getState().webOpenInPanel('s-side', 'https://example.com/pop', true);
    expect(useChatStore.getState().rightPanels['s-parent']).toEqual({ open: true, activeTab: 'side:s-side' });
    expect(useChatStore.getState().dockFocusBySession['s-parent']).toBeUndefined();
    expect(webOpen).toHaveBeenCalledWith('s-parent', 'https://example.com/pop');
  });

  it('关闭竞态：Alt+点击解析 / 网页选择框等待 / webOpen 途中关闭 sidechat，绝不生成孤儿 rightPanels 或 webOpen(sideId)', async () => {
    let resolveHtml!: (v: string | null) => void;
    const webOpen = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: AnyBridge }).cyberslots = {
      fsResolve: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveHtml = resolve;
          }),
      ),
      webOpen,
      openIn: vi.fn(async () => undefined),
    };
    const parent = { id: 's-parent', chatMode: 'work', cwd: 'D:/repo', workspaceRoots: ['D:/repo'] };
    const side = {
      id: 's-side',
      chatMode: 'work',
      sidechat: true,
      parentId: 's-parent',
      cwd: 'D:/repo',
      workspaceRoots: ['D:/repo'],
    };

    // 1) Alt+点击 HTML 解析途中关闭 sidechat
    useChatStore.setState({
      sessions: [parent as never, side as never],
      rightPanels: {},
      webViews: {},
      settings: { browser: { urlOpenPreference: 'ask' } } as never,
    } as never);
    activateLocalFileLink(
      's-side',
      { path: 'preview.html', rawReference: 'preview.html' },
      { altKey: true, ctrlKey: false, metaKey: false },
    );
    useChatStore.setState({ sessions: [parent as never] } as never);
    resolveHtml('D:/repo/preview.html');
    await tick();
    expect(webOpen).not.toHaveBeenCalled();
    expect(useChatStore.getState().rightPanels['s-side']).toBeUndefined();
    expect(useChatStore.getState().rightPanels['s-parent']).toBeUndefined();

    // 2) 网页三态选择框等待途中关闭 sidechat
    useChatStore.setState({ sessions: [parent as never, side as never] } as never);
    activateWebLink('s-side', 'https://example.com/ask', { altKey: false, ctrlKey: false, metaKey: false });
    useChatStore.setState({ sessions: [parent as never] } as never);
    useConfirmStore.getState().answer('confirm');
    await tick();
    expect(webOpen).not.toHaveBeenCalled();
    expect(useChatStore.getState().rightPanels['s-side']).toBeUndefined();

    // 3) 直接调 webOpenInPanel 对已消失/孤儿 sidechat 不产生写穿
    await useChatStore.getState().webOpenInPanel('s-side', 'https://example.com/gone');
    expect(webOpen).not.toHaveBeenCalled();
    expect(useChatStore.getState().rightPanels['s-side']).toBeUndefined();

    // 4) webOpen 执行途中 sidechat 被删（且打开分支独占 worktree 的 file://）：完成后不切宿主面板并仅关闭新开的分支 file:// tab
    const webTabClose = vi.fn(async () => undefined);
    const wtSide = {
      id: 's-side-wt',
      chatMode: 'work',
      sidechat: true,
      parentId: 's-parent',
      cwd: 'D:/worktrees/wt-1',
      workspaceRoots: ['D:/worktrees/wt-1'],
    };
    (window as unknown as { cyberslots: AnyBridge }).cyberslots = {
      webOpen: vi.fn(async () => {
        useChatStore.setState({
          sessions: [parent as never],
          webViews: {
            's-parent': {
              tabs: [
                { id: 'tab-wt', url: 'file:///D:/worktrees/wt-1/preview.html' },
                { id: 'tab-claude', url: 'file:///home/u/.claude/brain/task/keep.html' },
              ],
            } as never,
          },
        } as never);
      }),
      webTabClose,
    };
    useChatStore.setState({
      sessions: [parent as never, wtSide as never],
      rightPanels: { 's-parent': { open: true, activeTab: 'files' } },
      webViews: { 's-parent': { popped: true, tabs: [] } as never },
    } as never);
    await useChatStore.getState().webOpenInPanel('s-side-wt', 'file:///D:/worktrees/wt-1/preview.html');
    expect(useChatStore.getState().rightPanels['s-parent']).toEqual({ open: true, activeTab: 'files' });
    expect(webTabClose).toHaveBeenCalledTimes(1);
    expect(webTabClose).toHaveBeenCalledWith('s-parent', 'tab-wt');

    // 5) 解析途中仅 parent 被删（sidechat 尚在会话表）：放弃写 pendingFilePreview[sideId]，失败也不弹孤儿 Toast
    let resolveParentGone!: (v: string | null) => void;
    installBridge(
      () =>
        new Promise<string | null>((resolve) => {
          resolveParentGone = resolve;
        }),
    );
    useChatStore.setState({
      sessions: [parent as never, side as never],
      pendingFilePreview: {},
    } as never);
    const parentGonePromise = useChatStore.getState().requestFilePreview('s-side', 'a.md');
    useChatStore.setState({ sessions: [side as never] } as never);
    resolveParentGone('D:/repo/a.md');
    await parentGonePromise;
    expect(useChatStore.getState().pendingFilePreview['s-side']).toBeUndefined();
    expect(useChatStore.getState().pendingFilePreview['s-parent']).toBeUndefined();

    useToastStore.setState({ active: null });
    installBridge(
      () =>
        new Promise<string | null>((resolve) => {
          resolveParentGone = resolve;
        }),
    );
    useChatStore.setState({ sessions: [parent as never, side as never] } as never);
    useChatStore.getState().requestChangePreview('s-side', 'missing.ts', 9);
    useChatStore.setState({ sessions: [side as never] } as never);
    resolveParentGone(null);
    await tick();
    expect(useToastStore.getState().active).toBeNull();
  });

  it('删除带独立 worktree 的 sidechat：严格根匹配关闭分支页签并清 filePreviewViews，绝不误伤无关 .claude/scratch/嵌套存活根', async () => {
    const webTabClose = vi.fn(async () => undefined);
    const sessionDelete = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: AnyBridge }).cyberslots = {
      sessionDelete,
      webTabClose,
    };
    const parent = {
      id: 's-parent',
      chatMode: 'work',
      cwd: 'D:/repo/main',
      workspaceRoots: ['D:/repo/main'],
    };
    const nestedAlive = {
      id: 's-nested-alive',
      chatMode: 'work',
      cwd: 'D:/userData/worktrees/side-branch/nested',
      workspaceRoots: ['D:/userData/worktrees/side-branch/nested'],
    };
    const wtSide = {
      id: 's-side-wt',
      chatMode: 'work',
      sidechat: true,
      parentId: 's-parent',
      cwd: 'D:/userData/worktrees/side-branch',
      workspaceRoots: ['D:/userData/worktrees/side-branch'],
      worktree: {
        branch: 'side',
        entries: [
          {
            sourceRepo: 'D:/repo/main',
            repoRoot: 'D:/repo/main',
            branch: 'side',
            path: 'D:/userData/worktrees/side-branch',
            managed: true,
            baseCommit: 'abc',
          },
        ],
      },
    };

    const claudePlanPath = '/home/u/.claude/brain/task/plan.md';
    const scratchHtmlPath = '/home/u/scratch/s-other/report.html';
    const branchMdPath = 'D:/userData/worktrees/side-branch/a.md';
    const nestedMdPath = 'D:/userData/worktrees/side-branch/nested/keep.md';
    const hostTsPath = 'D:/repo/main/src/app.ts';

    useChatStore.setState({
      sessions: [parent as never, nestedAlive as never, wtSide as never],
      pendingFilePreview: {
        // 即使由被删 sidechat 发起，只要路径是受管产物（.claude）就不在已删除 worktree 内，绝不能被误清
        's-parent': { path: claudePlanPath, nonce: 1, sourceSessionId: 's-side-wt' },
      },
      workspaceViews: {
        's-parent': {
          file: { path: branchMdPath, sourceSessionId: 's-side-wt' },
        },
      },
      filePreviewViews: {
        's-parent': {
          [branchMdPath]: { mode: 'preview' },
          [nestedMdPath]: { mode: 'preview' },
          [hostTsPath]: { mode: 'source' },
          [claudePlanPath]: { mode: 'preview' },
        },
        's-side-wt': {
          [branchMdPath]: { mode: 'preview' },
        },
      },
      webViews: {
        's-parent': {
          tabs: [
            { id: 't-branch-html', url: 'file:///D:/userData/worktrees/side-branch/preview.html' },
            { id: 't-nested-alive', url: 'file:///D:/userData/worktrees/side-branch/nested/index.html' },
            { id: 't-claude', url: 'file:///home/u/.claude/brain/task/view.html' },
            { id: 't-scratch', url: `file://${scratchHtmlPath}` },
            { id: 't-parent-html', url: 'file:///D:/repo/main/index.html' },
            { id: 't-https', url: 'https://example.com/' },
          ],
        } as never,
      },
      terminals: {},
      draftAttachments: {},
      rightPanels: {},
      fsEvents: {},
      goals: {},
      efforts: {},
      queues: {},
      lastActivity: {},
      turnRetry: {},
      undoing: {},
      ui: {},
      pendingMessages: {},
      planDismissed: {},
      dismissedChanges: {},
      dismissedShadowRefusal: {},
      dismissedContextOverflow: {},
      dismissedTower: {},
      dismissedSwarm: {},
      workflowDismissed: {},
      modelPickerRequests: {},
      changesRefreshTick: {},
      diffComments: {},
      sidechats: { 's-parent': ['s-side-wt'] },
      draftSegments: {},
      draftXAgent: {},
      composerDrafts: {},
      webAnnotations: {},
    } as never);

    await useChatStore.getState().deleteSession('s-side-wt', { worktreeForce: true });
    expect(sessionDelete).toHaveBeenCalledWith('s-side-wt', { worktreeForce: true });
    expect(webTabClose).toHaveBeenCalledTimes(1);
    expect(webTabClose).toHaveBeenCalledWith('s-parent', 't-branch-html');
    expect(useChatStore.getState().pendingFilePreview['s-parent']?.path).toBe(claudePlanPath);
    expect(useChatStore.getState().workspaceViews['s-parent']?.file).toBeNull();
    expect(useChatStore.getState().filePreviewViews['s-parent']).toEqual({
      [nestedMdPath]: { mode: 'preview' },
      [hostTsPath]: { mode: 'source' },
      [claudePlanPath]: { mode: 'preview' },
    });
    expect(useChatStore.getState().filePreviewViews['s-side-wt']).toBeUndefined();

    // 远端推送路径（onSessionMetasChanged 复用 cleanupDeletedSidechatHostArtifacts）同构校验
    webTabClose.mockClear();
    const res = cleanupDeletedSidechatHostArtifacts(
      {
        pendingFilePreview: {
          's-parent': { path: 'D:/userData/worktrees/side-branch/b.md', nonce: 2, sourceSessionId: 's-side-wt' },
        },
        workspaceViews: {
          's-parent': { file: { path: 'D:/userData/worktrees/side-branch/b.md', sourceSessionId: 's-side-wt' } },
        },
        filePreviewViews: {
          's-parent': {
            'D:/userData/worktrees/side-branch/b.md': { mode: 'preview' },
            [hostTsPath]: { mode: 'edit', draft: 'x', baseline: 'y' },
          },
        },
        webViews: {
          's-parent': {
            tabs: [
              { id: 't-remote', url: 'file:///D:/userData/worktrees/side-branch/img.png' },
              { id: 't-remote-claude', url: 'file:///home/u/.claude/brain/task/keep.html' },
            ],
          } as never,
        },
      },
      wtSide as never,
      [parent as never],
    );
    expect(webTabClose).toHaveBeenCalledTimes(1);
    expect(webTabClose).toHaveBeenCalledWith('s-parent', 't-remote');
    expect(res.pendingFilePreview?.['s-parent']).toBeUndefined();
    expect(res.workspaceViews?.['s-parent']?.file).toBeNull();
    expect(res.filePreviewViews?.['s-parent']).toEqual({
      [hostTsPath]: { mode: 'edit', draft: 'x', baseline: 'y' },
    });

    // 反例补齐：sourceSessionId 指向已删除分支，但路径位于存活嵌套根或 scratch 产物时，pending/workspaceViews 均必须保留
    webTabClose.mockClear();
    const keepNestedRes = cleanupDeletedSidechatHostArtifacts(
      {
        pendingFilePreview: {
          's-parent': { path: nestedMdPath, nonce: 3, sourceSessionId: 's-side-wt' },
        },
        workspaceViews: {
          's-parent': { file: { path: nestedMdPath, sourceSessionId: 's-side-wt' } },
        },
        filePreviewViews: {},
        webViews: {},
      },
      wtSide as never,
      [parent as never, nestedAlive as never],
    );
    expect(keepNestedRes.pendingFilePreview).toBeUndefined();
    expect(keepNestedRes.workspaceViews).toBeUndefined();

    const keepScratchRes = cleanupDeletedSidechatHostArtifacts(
      {
        pendingFilePreview: {
          's-parent': { path: scratchHtmlPath, nonce: 4, sourceSessionId: 's-side-wt' },
        },
        workspaceViews: {
          's-parent': { file: { path: scratchHtmlPath, sourceSessionId: 's-side-wt' } },
        },
        filePreviewViews: {},
        webViews: {},
      },
      wtSide as never,
      [parent as never],
    );
    expect(keepScratchRes.pendingFilePreview).toBeUndefined();
    expect(keepScratchRes.workspaceViews).toBeUndefined();
  });

  it('普通 fork（非 sidechat）与孤儿 sidechat 不误路由到 parentId；解析期间分支被删则放弃写信号', async () => {
    let resolveFn!: (value: string | null) => void;
    installBridge(
      () =>
        new Promise<string | null>((resolve) => {
          resolveFn = resolve;
        }),
    );
    const parent = { id: 's-parent', chatMode: 'work', cwd: 'D:/repo' };
    const normalFork = { id: 's-fork', chatMode: 'work', parentId: 's-parent', cwd: 'D:/repo' };
    const orphanSide = { id: 's-orphan', chatMode: 'work', sidechat: true, parentId: 'missing', cwd: 'D:/repo' };
    const closingSide = { id: 's-closing', chatMode: 'work', sidechat: true, parentId: 's-parent', cwd: 'D:/repo' };

    useChatStore.setState({
      sessions: [parent as never, normalFork as never, orphanSide as never, closingSide as never],
      pendingFilePreview: {},
    } as never);

    const closingPromise = useChatStore.getState().requestFilePreview('s-closing', 'a.md');
    useChatStore.setState({
      sessions: [parent as never, normalFork as never, orphanSide as never],
    } as never);
    resolveFn('D:/repo/a.md');
    await closingPromise;
    expect(useChatStore.getState().pendingFilePreview['s-parent']).toBeUndefined();

    installBridge(async (_sid, raw) => `D:/repo/${raw}`);
    await useChatStore.getState().requestFilePreview('s-fork', 'fork.md');
    expect(useChatStore.getState().pendingFilePreview['s-fork']?.path).toBe('D:/repo/fork.md');
    expect(useChatStore.getState().pendingFilePreview['s-parent']).toBeUndefined();

    await useChatStore.getState().requestFilePreview('s-orphan', 'orphan.md');
    expect(useChatStore.getState().pendingFilePreview['s-orphan']?.path).toBe('D:/repo/orphan.md');
  });

  it('requestTurnChangePreview：走 pendingChangePreview 携带 turn、推进 seq 作废在途请求、守卫 activeSessionId', async () => {
    let resolveSlow!: (v: string | null) => void;
    installBridge(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const meta = {
      id: 's-turn',
      chatMode: 'work',
      cwd: 'D:/repo',
      workspaceRoots: ['D:/repo'],
    };
    useChatStore.setState({
      activeSessionId: 's-other',
      sessions: [meta as never],
      pendingChangePreview: {},
      workspaceViews: {},
      rightPanels: {},
    } as never);

    // 非当前会话：拒绝写入陈旧 pending
    useChatStore.getState().requestTurnChangePreview('s-turn', 'm-1', 'src/a.ts');
    expect(useChatStore.getState().pendingChangePreview['s-turn']).toBeUndefined();
    expect(useChatStore.getState().workspaceViews['s-turn']?.diff).toBeUndefined();

    // 切回目标会话：先发一条在途相对路径 requestChangePreview，再点单轮 diff
    useChatStore.setState({ activeSessionId: 's-turn' } as never);
    useChatStore.getState().requestChangePreview('s-turn', 'src/old.ts');
    useChatStore.getState().requestTurnChangePreview('s-turn', 'm-2', 'src/a.ts');

    expect(useChatStore.getState().workspaceViews['s-turn']?.diff).toBeUndefined();
    expect(useChatStore.getState().pendingChangePreview['s-turn']).toMatchObject({
      path: 'D:/repo/src/a.ts',
      turn: { messageId: 'm-2' },
    });
    expect(useChatStore.getState().rightPanels['s-turn']).toMatchObject({ activeTab: 'changes', open: true });

    // 在途 requestChangePreview 迟到返回：已被 seq 作废，不得覆盖单轮 pending
    resolveSlow('D:/repo/src/old.ts');
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().pendingChangePreview['s-turn']).toMatchObject({
      path: 'D:/repo/src/a.ts',
      turn: { messageId: 'm-2' },
    });
  });
});
