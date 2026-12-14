// @vitest-environment jsdom
/**
 * FilePreview 工具栏「添加到对话」按钮 & DiffOverview（右侧 git gutter 概览条）热区扩大回归测试。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_LINE_DIFF, type LineDiff } from '@shared/diffRows';
import type { SessionChangeDiff } from '@shared/ipc';
import type { DiffComment, SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import DiffView from './DiffView';
import FilePreview from './FilePreview';
import { DiffOverview } from './FilePreviewPanels';

const SID = 's-fp-toolbar';
const PATH = '/w/src/demo.ts';
const MD_PATH = '/w/README.md';
const ROOT = '/w';

const roots: Root[] = [];
let mockOverviewHeight = 400;

class MockResizeObserver {
  private cb: () => void;
  constructor(cb: () => void) {
    this.cb = cb;
  }
  observe(): void {
    this.cb();
  }
  unobserve(): void {}
  disconnect(): void {}
}

function makeSession(id: string, archived = false): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: ROOT,
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    archived,
  };
}

function stubCyberslots(over: Record<string, unknown> = {}): void {
  Object.assign(window, {
    cyberslots: {
      fsRead: vi.fn().mockImplementation((p: string) =>
        Promise.resolve({
          path: p,
          text: 'const a = 1;\nconst b = 2;\n',
          truncated: false,
          ext: p.endsWith('.md') ? 'md' : 'ts',
        }),
      ),
      fsWrite: vi.fn().mockResolvedValue(undefined),
      gitBaseContent: vi.fn().mockResolvedValue({ base: 'const a = 0;\nconst b = 2;\n', status: 'M' }),
      attachmentDataUrl: vi.fn().mockResolvedValue(null),
      fsExists: vi.fn().mockResolvedValue(true),
      fsWatch: vi.fn().mockResolvedValue(undefined),
      onFsFileChanged: vi.fn().mockReturnValue(() => {}),
      sessionChangesDiff: vi.fn(async (_sid: string, p: string): Promise<SessionChangeDiff> => ({ path: p, before: 'old line\n', after: 'new line\n' })),
      openIn: vi.fn(),
      openersDetect: vi.fn().mockResolvedValue({}),
      ...over,
    },
  });
}

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function setHeaderWidth(container: HTMLElement, selector: string, width: number): Promise<void> {
  const header = container.querySelector<HTMLElement>(selector);
  expect(header).toBeTruthy();
  Object.defineProperty(header!, 'clientWidth', { configurable: true, get: () => width });
  await act(async () => {
    window.dispatchEvent(new Event('resize'));
    await Promise.resolve();
  });
}

beforeEach(() => {
  mockOverviewHeight = 400;
  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return this.hasAttribute?.('data-diff-overview') ? mockOverviewHeight : 400;
    },
  });
  useChatStore.setState({
    sessions: [makeSession(SID)],
    filePreviewViews: {},
    fsEvents: {},
    workspaceViews: {},
    pendingComposerFiles: {},
  });
  stubCyberslots();
});

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    await act(async () => {
      root?.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('FilePreview 工具栏「添加到对话」按钮', () => {
  it('代码文件打开即直接可编辑，工具栏展示保存与添加到对话，点击后投递到 pendingComposerFiles', async () => {
    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    // 普通代码文件默认直接进入编辑态，无需先点铅笔
    expect(container.querySelector('[data-file-mode="edit"]')).toBeTruthy();
    expect(container.querySelector('button[data-action="edit"]')).toBeNull();
    const saveBtn = container.querySelector<HTMLButtonElement>('button[data-action="save"]');
    expect(saveBtn).toBeTruthy();
    expect(saveBtn?.disabled).toBe(true);

    const addBtn = container.querySelector<HTMLButtonElement>('button[data-action="add-to-chat"]');
    expect(addBtn).toBeTruthy();
    expect(addBtn?.disabled).toBe(false);

    await act(async () => {
      addBtn!.click();
    });
    expect(useChatStore.getState().pendingComposerFiles[SID]).toEqual([{ name: 'demo.ts', path: PATH }]);
  });

  it('可编辑 Markdown 默认渲染预览，支持 预览⇄编辑 二态切换，切回预览实时渲染未保存草稿并展示快捷保存条', async () => {
    const fsWrite = vi.fn().mockResolvedValue(undefined);
    stubCyberslots({ fsWrite });
    // 预置未保存 Markdown 草稿（初始在 edit 态）
    useChatStore.getState().setFilePreviewView(SID, MD_PATH, {
      mode: 'edit',
      draft: '# Draft Heading\nUpdated body',
      baseline: '# Original',
    });
    const { container } = await mount(<FilePreview path={MD_PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    const previewBtn = container.querySelector<HTMLButtonElement>('button[data-md-mode="preview"]');
    const editBtn = container.querySelector<HTMLButtonElement>('button[data-md-mode="edit"]');
    expect(previewBtn).toBeTruthy();
    expect(editBtn).toBeTruthy();
    expect(editBtn?.getAttribute('aria-pressed')).toBe('true');

    // 切回预览不弹窗、不丢草稿，展示草稿横幅并实时渲染草稿正文
    await act(async () => {
      previewBtn!.click();
    });
    await settle();
    expect(container.querySelector('[data-file-mode="preview"]')).toBeTruthy();
    expect(container.querySelector('[data-md-draft-banner]')).toBeTruthy();
    expect(container.textContent).toContain('Draft Heading');

    // 点击横幅「保存」后写盘，保持预览态且横幅消失
    const quickSave = container.querySelector<HTMLButtonElement>('button[data-action="md-draft-save"]')!;
    await act(async () => {
      quickSave.click();
    });
    await settle();
    expect(fsWrite).toHaveBeenCalledWith(MD_PATH, '# Draft Heading\nUpdated body', ROOT);
    expect(container.querySelector('[data-file-mode="preview"]')).toBeTruthy();
    expect(container.querySelector('[data-md-draft-banner]')).toBeNull();
  });

  it('Markdown 预览态与 readOnly 文档也提供工具栏添加到对话入口', async () => {
    const { container } = await mount(<FilePreview path={MD_PATH} root={ROOT} sessionId={SID} readOnly onClose={vi.fn()} />);
    await settle();

    expect(container.querySelector('button[data-action="edit"]')).toBeNull();
    const addBtn = container.querySelector<HTMLButtonElement>('button[data-action="add-to-chat"]');
    expect(addBtn).toBeTruthy();
    expect(addBtn?.disabled).toBe(false);

    await act(async () => {
      addBtn!.click();
    });
    expect(useChatStore.getState().pendingComposerFiles[SID]).toEqual([{ name: 'README.md', path: MD_PATH }]);
  });

  it('已归档会话禁点工具栏添加到对话按钮且不写入 pendingComposerFiles', async () => {
    useChatStore.setState({ sessions: [makeSession(SID, true)], pendingComposerFiles: {} });
    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    const addBtn = container.querySelector<HTMLButtonElement>('button[data-action="add-to-chat"]');
    expect(addBtn).toBeTruthy();
    expect(addBtn?.disabled).toBe(true);

    await act(async () => {
      addBtn!.click();
    });
    expect(useChatStore.getState().pendingComposerFiles[SID]).toBeUndefined();
  });
});

describe('DiffOverview（git gutter 概览条）点击热区扩大', () => {
  it('单行删除/修改标记热区高度不少于 16px、宽度为 w-4，且内部可见色条保 3px 与 z-10', async () => {
    const lineDiff: LineDiff = {
      ...EMPTY_LINE_DIFF,
      rows: new Map([
        [10, 'add'],
        [50, 'mod'],
      ]),
      dels: new Set([100]),
    };
    const onJump = vi.fn();
    const { container } = await mount(<DiffOverview lineDiff={lineDiff} total={400} onJump={onJump} />);
    await settle();

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-diff-overview] button'));
    expect(buttons).toHaveLength(3);

    for (const btn of buttons) {
      // 横向热区 w-4 (16px)，不再是 w-[3px]
      expect(btn.className).toContain('w-4');
      expect(btn.className).not.toContain('opacity-60');
      // 纵向热区至少 16px，即使单行 del 原色条仅 2px 高
      expect(parseFloat(btn.style.height)).toBeGreaterThanOrEqual(16);

      // 内部保留 3px 视觉色条且置 z-10（按钮不建 stacking context，防止邻居热区盖住可见色条）
      const bar = btn.querySelector('span');
      expect(bar).toBeTruthy();
      expect(bar?.className).toContain('w-[3px]');
      expect(bar?.className).toContain('z-10');
      expect(parseFloat(bar!.style.height)).toBeLessThan(parseFloat(btn.style.height));
    }

    await act(async () => {
      buttons[2]!.click();
    });
    expect(onJump).toHaveBeenCalledWith(100);
  });

  it('底部标记热区不越出容器下缘（不侵占横向滚动条命中区），顶部分割色条相对对齐准确', async () => {
    const lineDiff: LineDiff = {
      ...EMPTY_LINE_DIFF,
      rows: new Map([[400, 'mod']]),
      dels: new Set([1]),
    };
    const { container } = await mount(<DiffOverview lineDiff={lineDiff} total={400} onJump={vi.fn()} />);
    await settle();

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-diff-overview] button'));
    expect(buttons).toHaveLength(2);

    // 第一个：末行 L400 mod（top 397, barH 3）→ 热区 bottom = hitTop + hitH <= height(400)
    const bottomBtn = buttons[0]!;
    const hitTop = parseFloat(bottomBtn.style.top);
    const hitH = parseFloat(bottomBtn.style.height);
    expect(hitTop + hitH).toBeLessThanOrEqual(400);
    const bottomBar = bottomBtn.querySelector('span')!;
    expect(hitTop + parseFloat(bottomBar.style.top) + parseFloat(bottomBar.style.height)).toBeCloseTo(400, 1);

    // 第二个：首行 L1 del（barTop 0, barH 2）→ hitTop >= -6 且 barTop 还原到 0
    const topBtn = buttons[1]!;
    const topHitTop = parseFloat(topBtn.style.top);
    expect(topHitTop).toBeGreaterThanOrEqual(-6);
    const topBar = topBtn.querySelector('span')!;
    expect(topHitTop + parseFloat(topBar.style.top)).toBeCloseTo(0, 1);
  });
});

describe('FilePreview 窄宽顶栏防重叠', () => {
  it('长文件名在 FileLabel 中挂载 max-w-full + truncate 且目录前缀优先收缩，右侧按钮均不收缩', async () => {
    const longPath = '/w/assets/vendor/aliplayer.min.js%3Fv=2025111801';
    const { container } = await mount(<FilePreview path={longPath} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    const header = container.querySelector<HTMLElement>('[data-file-preview-ready] > div');
    expect(header?.className).toContain('min-w-0');

    const spans = Array.from(header!.querySelectorAll('span'));
    const dirSpan = spans.find((el) => el.children.length === 0 && el.textContent === 'assets/vendor/');
    const nameSpan = spans.find((el) => el.children.length === 0 && el.textContent === 'aliplayer.min.js%3Fv=2025111801');
    expect(dirSpan?.className).toContain('min-w-0');
    expect(dirSpan?.className).toContain('truncate');
    expect(nameSpan?.className).toContain('max-w-full');
    expect(nameSpan?.className).toContain('shrink-0');
    expect(nameSpan?.className).toContain('truncate');

    // 右侧全部操作按钮与 OpenInMenu 外层均带 shrink-0，窄宽下保持各自槽位
    const headerButtons = Array.from(header!.querySelectorAll<HTMLButtonElement>('button'));
    expect(headerButtons.length).toBeGreaterThanOrEqual(4);
    for (const btn of headerButtons) {
      expect(btn.className).toContain('shrink-0');
    }
    const openInButton = header!.querySelector<HTMLButtonElement>('button[data-action="open-in"]');
    expect(openInButton?.className).toContain('shrink-0');
  });

  it('无目录前缀的根路径长文件名同样挂载 max-w-full + truncate', async () => {
    const rootLongPath = '/w/aliplayer.min.js%3Fv=2025111801';
    const { container } = await mount(<FilePreview path={rootLongPath} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    const header = container.querySelector<HTMLElement>('[data-file-preview-ready] > div');
    const nameSpan = Array.from(header!.querySelectorAll('span')).find(
      (el) => el.children.length === 0 && el.textContent === 'aliplayer.min.js%3Fv=2025111801',
    );
    expect(nameSpan?.className).toContain('max-w-full');
    expect(nameSpan?.className).toContain('truncate');
  });
});


describe('FilePreview / DiffView 窄宽顶栏收纳与浮层逃逸', () => {
  it('FilePreview 顶栏 220px 时次级操作收入 ··· 菜单，菜单 portal 到 body 且支持 Esc 关闭', async () => {
    const onShowList = vi.fn();
    const { container } = await mount(
      <FilePreview path={PATH} root={ROOT} sessionId={SID} showListToggle onShowList={onShowList} onClose={vi.fn()} />,
    );
    await settle();

    await setHeaderWidth(container, '[data-file-preview-header]', 220);
    const showList = container.querySelector<HTMLButtonElement>('button[data-action="show-list"]');
    expect(showList).toBeTruthy();
    await act(async () => showList!.click());
    expect(onShowList).toHaveBeenCalledTimes(1);

    const more = container.querySelector<HTMLButtonElement>('button[data-action="more-menu"]');
    expect(more).toBeTruthy();
    expect(container.querySelector('button[data-action="add-to-chat"]')).toBeNull();

    await act(async () => more!.click());
    const menu = document.body.querySelector<HTMLElement>('[data-menu="file-preview-more"]');
    expect(menu).toBeTruthy();
    expect(container.contains(menu)).toBe(false);
    // 普通代码文件直接处于编辑态：··· 菜单直接提供自动换行、保存（无改动置灰）、添加到对话与外部打开。
    expect(menu!.querySelector('[data-action="more-word-wrap"]')).toBeTruthy();
    expect(menu!.querySelector<HTMLButtonElement>('[data-action="more-save"]')?.disabled).toBe(true);
    expect(menu!.querySelector('[data-action="more-add-to-chat"]')).toBeTruthy();
    expect(menu!.querySelector('[data-action="more-open-in-vscode"]')).toBeTruthy();

    await act(async () => menu!.querySelector<HTMLButtonElement>('[data-action="more-add-to-chat"]')!.click());
    expect(useChatStore.getState().pendingComposerFiles[SID]).toHaveLength(1);

    // 外部打开菜单项走 OPEN_TARGETS 统一真源。
    await act(async () => more!.click());
    const externalMenu = document.body.querySelector<HTMLElement>('[data-menu="file-preview-more"]')!;
    await act(async () => externalMenu.querySelector<HTMLButtonElement>('[data-action="more-open-in-vscode"]')!.click());
    expect((window as unknown as { cyberslots: { openIn: ReturnType<typeof vi.fn> } }).cyberslots.openIn).toHaveBeenCalledWith('vscode', PATH);

    // Esc 关闭：触发按钮立即回到 collapsed，离场动画结束后菜单卸载。
    await act(async () => more!.click());
    expect(document.body.querySelector('[data-menu="file-preview-more"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(more!.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(document.body.querySelector('[data-menu="file-preview-more"]')).toBeNull();
  });

  it('OpenInMenu 使用 PopoverSurface portal 到 document.body，并可用 Esc 关闭', async () => {
    const { container } = await mount(<FilePreview path={PATH} root={ROOT} sessionId={SID} onClose={vi.fn()} />);
    await settle();

    const trigger = container.querySelector<HTMLButtonElement>('button[data-action="open-in"]');
    expect(trigger).toBeTruthy();
    await act(async () => trigger!.click());
    const menu = document.body.querySelector<HTMLElement>('[data-menu="file-preview-open-in"]');
    expect(menu).toBeTruthy();
    expect(container.contains(menu)).toBe(false);
    expect(menu!.closest('[data-airspace-popover]')?.className).toContain('fixed');
    expect(menu!.closest('.relative')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(trigger!.getAttribute('aria-expanded')).toBe('false');
  });

  it('DiffView 顶栏 220px 时布局、批注、发送/清除、完整文件与回退收入 ··· 菜单', async () => {
    const onRevert = vi.fn();
    const comments: DiffComment[] = [
      { id: 'u1', path: PATH, line: 1, body: 'unsent', createdAt: 1 },
      { id: 's1', path: PATH, line: 2, body: 'sent', createdAt: 2, sentAt: 3 },
    ];
    let resolveSend!: (outcome: 'sent') => void;
    useChatStore.setState({
      diffComments: { [SID]: comments },
      deliverOrQueuePrompt: vi.fn(() => new Promise<'sent'>((resolve) => { resolveSend = resolve; })) as never,
    });
    const { container } = await mount(
      <DiffView
        sessionId={SID}
        path={PATH}
        nonce={1}
        root={ROOT}
        canRevert
        onClose={vi.fn()}
        onRevert={onRevert}
      />,
    );
    await settle();
    await setHeaderWidth(container, '[data-diff-header]', 220);

    const more = container.querySelector<HTMLButtonElement>('button[data-action="diff-more-menu"]');
    expect(more).toBeTruthy();
    expect(container.querySelector('[data-diff-layout="inline"]')).toBeNull();
    await act(async () => more!.click());
    const menu = document.body.querySelector<HTMLElement>('[data-menu="diff-more"]');
    expect(menu).toBeTruthy();
    expect(container.contains(menu)).toBe(false);
    expect(menu!.querySelectorAll('[data-diff-layout]')).toHaveLength(3);
    expect(menu!.querySelector('[data-action="diff-more-comment-file"]')).toBeTruthy();
    expect(menu!.querySelector('[data-action="diff-more-clear-sent"]')).toBeTruthy();
    expect(menu!.querySelector('[data-action="diff-more-full-file"]')).toBeTruthy();
    expect(menu!.querySelector('[data-action="diff-more-revert"]')).toBeTruthy();

    // 发送在途：菜单保留并置 disabled。
    await act(async () => menu!.querySelector<HTMLButtonElement>('[data-action="diff-more-send-comments"]')!.click());
    await act(async () => more!.click());
    const inFlightMenu = document.body.querySelector<HTMLElement>('[data-menu="diff-more"]')!;
    expect(inFlightMenu.querySelector<HTMLButtonElement>('[data-action="diff-more-send-comments"]')?.disabled).toBe(true);

    // 布局切换可从菜单执行，并落既有 localStorage 偏好。
    await act(async () => inFlightMenu.querySelector<HTMLButtonElement>('[data-action="diff-more-layout-side"]')!.click());
    await settle();
    expect(localStorage.getItem('cs.diffLayout')).toBe('side');
    expect(container.querySelectorAll('[data-diff-pane]')).toHaveLength(2);
    await act(async () => {
      resolveSend('sent');
      await Promise.resolve();
      await Promise.resolve();
    });
  });
});
