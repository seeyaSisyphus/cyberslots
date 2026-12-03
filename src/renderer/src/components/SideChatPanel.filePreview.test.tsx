// @vitest-environment jsdom
/**
 * SideChatPanel 文件魔法贴 / 链接点击打开宿主文件预览 + 切 tab 滚动保活回归（方案 A1）。
 *
 * 根因：SideChatPanel 把分支自己的 sessionId 传给 MessageList，点击 FileChip/MdLink 后
 * requestFilePreview 只写入 pendingFilePreview[sideId]，而桌面只有主对话 ChatView 与
 * WorkspacePanel 监听 pendingFilePreview[parentId]，导致点击静默失效。
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import RightDock from './RightDock';
import SideChatPanel from './SideChatPanel';

const PARENT_ID = 'p-main';
const SIDE_ID = 's-side-preview';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const mkMeta = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'codex',
  title: id,
  cwd: 'D:/work',
  workspaceRoots: ['D:/work'],
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...extra,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.body.innerHTML = '';
  const fsResolve = vi.fn(async (_sid: string, raw: string) => `D:/work/${raw}`);
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {
      fsResolve,
      turnUsageCosts: vi.fn(async () => ({})),
      openIn: vi.fn(async () => undefined),
      webOpen: vi.fn(async () => undefined),
    },
    {
      get: (target, key) =>
        key in target
          ? (target as Record<PropertyKey, unknown>)[key]
          : vi.fn(async () => undefined),
    },
  );
  const msgs: UnifiedMessage[] = [
    {
      kind: 'user',
      id: 'u1',
      turnId: 1,
      text: '先看下 liulanqi.md',
      createdAt: 1000,
    },
    {
      kind: 'text',
      id: 'a1',
      turnId: 1,
      text: '已存在 `liulanqi.md` (223KB)，细节见 [规范](docs/spec.md:18)。',
      streaming: false,
      createdAt: 1001,
    },
  ];
  useChatStore.setState({
    activeSessionId: PARENT_ID,
    sessions: [
      mkMeta(PARENT_ID),
      mkMeta(SIDE_ID, { sidechat: true, parentId: PARENT_ID, forkSeedCount: 0 }),
    ],
    ui: {
      [SIDE_ID]: {
        messages: msgs,
        models: { current: '', available: [] },
        modes: { current: 'default', available: [], planMode: false },
        commands: [],
      },
    },
    pendingMessages: {},
    pendingFilePreview: {},
    pendingChangePreview: {},
    rightPanels: { [PARENT_ID]: { open: true, activeTab: `side:${SIDE_ID}` } },
    drafts: {},
    draftAttachments: {},
    composerDrafts: {},
    sending: {},
    dispatching: {},
    cancelling: {},
    undoing: {},
  } as never);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  useToastStore.setState({ active: null });
  delete (window as unknown as { cyberslots?: unknown }).cyberslots;
});

describe('SideChatPanel · 文件魔法贴/链接打开宿主文件预览与切 tab 保活', () => {
  it('点击 AI 回复中的 FileChip 与 MdLink：用分支解析并落入宿主 pendingFilePreview[parentId]', async () => {
    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={400} />);
    });

    const chip = Array.from(container.querySelectorAll('button.file-chip')).find((b) =>
      b.textContent?.includes('liulanqi.md'),
    ) as HTMLButtonElement | undefined;
    expect(chip).toBeTruthy();

    await act(async () => {
      chip!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    const bridge = (window as unknown as { cyberslots: { fsResolve: ReturnType<typeof vi.fn> } }).cyberslots;
    expect(bridge.fsResolve).toHaveBeenCalledWith(SIDE_ID, 'liulanqi.md');
    expect(useChatStore.getState().pendingFilePreview[PARENT_ID]).toMatchObject({
      path: 'D:/work/liulanqi.md',
    });
    expect(useChatStore.getState().pendingFilePreview[SIDE_ID]).toBeUndefined();

    const link = container.querySelector('a[href="docs/spec.md:18"]') as HTMLAnchorElement | null;
    expect(link).toBeTruthy();
    await act(async () => {
      link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    expect(bridge.fsResolve).toHaveBeenCalledWith(SIDE_ID, 'docs/spec.md');
    expect(useChatStore.getState().pendingFilePreview[PARENT_ID]).toMatchObject({
      path: 'D:/work/docs/spec.md',
      line: 18,
    });
  });

  it('切到 files tab 卸载后切回 SideChatPanel：恢复离底滚动位置而非强制回底', async () => {
    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={400} />);
    });

    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement | null;
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller!, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(scroller!, 'clientHeight', { configurable: true, value: 400 });
    // 先把初始贴底位置拉到 800，再滚轮上滑并触发 onScroll 落盘到 cache
    scroller!.scrollTop = 800;
    await act(async () => {
      scroller!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
      scroller!.scrollTop = 240;
      scroller!.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    // 模拟 RightDock 从 side tab 切去 files tab（卸载）再切回（重挂载）
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(<SideChatPanel sessionId={SIDE_ID} width={400} />);
    });

    const remounted = container.querySelector('.overflow-y-auto') as HTMLDivElement | null;
    expect(remounted).toBeTruthy();
    // jsdom 刚挂上时若 scrollHeight 为 0，先确保恢复逻辑写回非底部比例（0 在 maxScroll=0 下为 0，
    // 给定维度后在 SWITCH_GUARD_MS 内会继续同步；这里直接验证离开前 ratio 已记录且未进入强制写底）
    Object.defineProperty(remounted!, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(remounted!, 'clientHeight', { configurable: true, value: 400 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 550));
    });
    expect(remounted!.scrollTop).toBeCloseTo(240, 0);
  });

  it('端到端消费链（带独立 worktree）：SideChat 点击文件/ReviewCard → RightDock 切 files 挂载真实 FilePreview（只读+行号），文档内二级相对链接与 Alt+HTML 沿用分支根', async () => {
    const WT_ROOT = 'D:/userData/worktrees/side-wt';
    const WT_SIDE = 's-side-wt';
    const files: Record<string, string> = {
      [`${WT_ROOT}/docs/a.md`]: '# Worktree Doc A\n\nSee [Doc B](./b.md) or [Page](./preview.html).\n',
      [`${WT_ROOT}/docs/b.md`]: '# Worktree Doc B\n\nSecond file body.\n',
      [`${WT_ROOT}/src/foo.ts`]: Array.from({ length: 210 }, (_, idx) => `export const line${idx + 1} = ${idx + 1};`).join('\n'),
    };
    const fsResolve = vi.fn(async (sid: string, raw: string) => {
      if (sid !== WT_SIDE) return null;
      const norm = raw.replace(/\\/g, '/').replace(/\/docs\/\.\//g, '/docs/');
      if (norm in files || norm === `${WT_ROOT}/docs/preview.html`) return norm;
      const joined = `${WT_ROOT}/${norm.replace(/^\.\//, '')}`;
      return joined in files || joined === `${WT_ROOT}/docs/preview.html` ? joined : null;
    });
    const fsRead = vi.fn(async (p: string) => {
      const text = files[p];
      if (text === undefined) throw new Error('ENOENT');
      const ext = p.split('.').pop() ?? '';
      return { path: p, text, truncated: false, ext };
    });
    const openIn = vi.fn(async () => undefined);
    const webOpen = vi.fn(async () => undefined);

    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      {
        fsResolve,
        fsRead,
        fsTree: vi.fn(async () => []),
        fsExists: vi.fn(async () => true),
        fsWatch: vi.fn(async () => undefined),
        gitBaseContent: vi.fn(async () => null),
        onFsFileChanged: vi.fn(() => () => {}),
        sessionChangesList: vi.fn(async () => []),
        turnUsageCosts: vi.fn(async () => ({})),
        openIn,
        webOpen,
        webUrlPool: vi.fn(async () => []),
        webChromeHistory: vi.fn(async () => []),
        webBookmarkList: vi.fn(async () => []),
        webDownloadSnapshot: vi.fn(async () => []),
      },
      {
        get: (target, key) => {
          if (key in target) return (target as Record<PropertyKey, unknown>)[key];
          if (typeof key === 'string' && key.startsWith('on')) return vi.fn(() => () => {});
          return vi.fn(async () => undefined);
        },
      },
    );

    const parentMeta = mkMeta(PARENT_ID, { cwd: 'D:/repo/main', workspaceRoots: ['D:/repo/main'] });
    const sideMeta = mkMeta(WT_SIDE, {
      sidechat: true,
      parentId: PARENT_ID,
      forkSeedCount: 0,
      cwd: WT_ROOT,
      workspaceRoots: [WT_ROOT],
      worktree: {
        branch: 'side',
        entries: [
          {
            sourceRepo: 'D:/repo/main',
            repoRoot: 'D:/repo/main',
            branch: 'side',
            path: WT_ROOT,
            managed: true,
            baseCommit: 'abc',
          },
        ],
      },
    });
    const sideMsgs: UnifiedMessage[] = [
      {
        kind: 'text',
        id: 'a-wt',
        turnId: 1,
        text: '请检查 `docs/a.md`。',
        streaming: false,
        createdAt: 1001,
      },
      {
        kind: 'tool_call',
        id: 't-rev',
        turnId: 1,
        toolCallId: 'tu-rev',
        toolKind: 'review',
        toolName: 'ReportFindings',
        title: '1 finding',
        status: 'completed',
        createdAt: 1002,
        content: {
          findings: {
            level: 'medium',
            items: [
              {
                file: 'src/foo.ts',
                line: 200,
                summary: '边界检查缺失',
                failureScenario: '越界读取',
                category: 'correctness',
                verdict: 'CONFIRMED',
              },
              {
                file: 'src/missing.ts',
                line: 9,
                summary: '已删文件测试',
                failureScenario: 'missing',
                category: 'correctness',
                verdict: 'PLAUSIBLE',
              },
            ],
          },
        },
      },
    ];

    useChatStore.setState({
      activeSessionId: PARENT_ID,
      sessions: [parentMeta, sideMeta],
      ui: {
        [PARENT_ID]: { messages: [], models: { current: '', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] },
        [WT_SIDE]: { messages: sideMsgs, models: { current: '', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] },
      },
      sidechats: { [PARENT_ID]: [WT_SIDE] },
      rightPanels: { [PARENT_ID]: { open: true, activeTab: `side:${WT_SIDE}` } },
      workspaceViews: {},
      filePreviewViews: {},
      fsEvents: {},
      pendingFilePreview: {},
      pendingChangePreview: {},
      changesRefreshTick: {},
      webViews: {},
      webAnnotations: {},
      terminals: {},
      diffComments: {},
      settings: { language: 'zh', workspaces: [], browser: { tabLimit: 8 }, panelDefaultWidth: 800 } as never,
    } as never);

    function HostDockHarness(): JSX.Element {
      const pendingFilePreview = useChatStore((s) => s.pendingFilePreview[PARENT_ID]);
      const setRightPanel = useChatStore((s) => s.setRightPanel);
      const activeTab = useChatStore((s) => s.rightPanels[PARENT_ID]?.activeTab ?? `side:${WT_SIDE}`);
      const sidechatIds = useChatStore((s) => s.sidechats[PARENT_ID] ?? []);
      useEffect(() => {
        if (pendingFilePreview) setRightPanel(PARENT_ID, { activeTab: 'files', open: true });
      }, [pendingFilePreview, setRightPanel]);
      return (
        <RightDock
          sessionId={PARENT_ID}
          meta={parentMeta}
          activeTab={activeTab}
          terms={[]}
          sidechatIds={sidechatIds}
          creating={false}
          onSelectTab={(tab) => setRightPanel(PARENT_ID, { activeTab: tab, open: true })}
          onCloseTab={() => {}}
          onAddTerminal={() => {}}
          onAddSidechat={() => {}}
        />
      );
    }

    await act(async () => {
      root.render(<HostDockHarness />);
    });

    // 1) 点击 SideChat 中的文件魔法贴 docs/a.md → 真实 RightDock 切至 files tab 并渲染只读 FilePreview
    const chip = Array.from(container.querySelectorAll('button.file-chip')).find((b) =>
      b.textContent?.includes('docs/a.md'),
    ) as HTMLButtonElement | undefined;
    expect(chip).toBeTruthy();
    await act(async () => {
      chip!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(useChatStore.getState().rightPanels[PARENT_ID]?.activeTab).toBe('files');
      expect(container.textContent).toContain('Worktree Doc A');
    });
    // 跨工作区 worktree 文件处于只读态，不展示编辑按钮
    expect(container.querySelector('[data-action="edit"]')).toBeNull();

    // 2) 在该 worktree Markdown 预览中：普通点击二级相对链接 ./b.md → 继续在宿主 FilePreview 打开 b.md（不退回资源管理器）
    const linkB = container.querySelector('a[href$="b.md"]') as HTMLAnchorElement | null;
    expect(linkB).toBeTruthy();
    await act(async () => {
      linkB!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Worktree Doc B');
    });
    expect(openIn).not.toHaveBeenCalled();

    // 3) 切回 a.md 后 Alt+点击 ./preview.html → 沿用分支根校验通过，打开宿主内置浏览器而非报工作区外
    await act(async () => {
      useChatStore.getState().setRightPanel(PARENT_ID, { activeTab: `side:${WT_SIDE}`, open: true });
    });
    const chipAgain = Array.from(container.querySelectorAll('button.file-chip')).find((b) =>
      b.textContent?.includes('docs/a.md'),
    ) as HTMLButtonElement;
    await act(async () => {
      chipAgain.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Worktree Doc A');
    });
    const linkHtml = container.querySelector('a[href$="preview.html"]') as HTMLAnchorElement | null;
    expect(linkHtml).toBeTruthy();
    await act(async () => {
      linkHtml!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));
    });
    await vi.waitFor(() => {
      expect(webOpen).toHaveBeenCalledWith(PARENT_ID, `file:///${WT_ROOT}/docs/preview.html`);
    });
    expect(useToastStore.getState().active).toBeNull();

    // 4) 切回 SideChat 点击 ReviewCard 的 src/foo.ts:200 → 切 files tab 真实执行滚行定位与脉冲高亮；点缺失文件弹 Toast
    const origScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    const scrollToSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: scrollToSpy });
    try {
      await act(async () => {
        useChatStore.getState().setRightPanel(PARENT_ID, { activeTab: `side:${WT_SIDE}`, open: true });
      });
      const revBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent === 'src/foo.ts:200',
      ) as HTMLButtonElement | undefined;
      expect(revBtn).toBeTruthy();
      await act(async () => {
        revBtn!.click();
      });
      await vi.waitFor(() => {
        expect(useChatStore.getState().rightPanels[PARENT_ID]?.activeTab).toBe('files');
        const row200 = container.querySelector('[data-ln="200"]');
        expect(row200).toBeTruthy();
        expect(row200!.classList.contains('search-flash')).toBe(true);
        expect(scrollToSpy).toHaveBeenCalledWith(
          expect.objectContaining({ top: (200 - 1) * 20 + 8, behavior: 'smooth' }),
        );
      });
    } finally {
      if (origScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', origScrollTo);
      else delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    }

    await act(async () => {
      useChatStore.getState().setRightPanel(PARENT_ID, { activeTab: `side:${WT_SIDE}`, open: true });
    });
    const missingBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent === 'src/missing.ts:9',
    ) as HTMLButtonElement | undefined;
    expect(missingBtn).toBeTruthy();
    await act(async () => {
      missingBtn!.click();
    });
    await vi.waitFor(() => {
      expect(useToastStore.getState().active?.kind).toBe('warn');
      expect(useToastStore.getState().active?.message).toContain('src/missing.ts');
    });
  });
});
