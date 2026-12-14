// @vitest-environment jsdom
/**
 * WorkspacePanel & RightDock 多开标签、左树右编辑布局、主动收起/展开（Ctrl+B）与顶栏一键放大回归测试。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FsNode, SessionChangeEntry } from '@shared/ipc';
import type { AppSettings, SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { confirmRootCaseInsensitive } from '../../store/rightPanelMemoryStore';
import { resetUiPreferenceStoreForTest } from '../../store/uiPreferenceStore';
import { LayerScopeProvider } from '../../layers/LayerScope';
import { installGlobalShortcuts } from '../../shortcuts';
import RightDock from '../RightDock';
import WorkspacePanel from './WorkspacePanel';
import { TREE_MINI_DEF } from './panelPaneWidths';

const SID = 's-ws-multitab';
const ROOT = '/repo/demo';

const FILE_A = `${ROOT}/src/main/index.ts`;
const FILE_B = `${ROOT}/src/renderer/index.ts`;
const FILE_C = `${ROOT}/package.json`;

const roots: Root[] = [];
let uninstallShortcuts: (() => void) | null = null;

function makeSession(id: string): SessionMeta {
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
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

function makeChange(path: string, name: string): SessionChangeEntry {
  return {
    path,
    name,
    adds: 4,
    dels: 1,
    status: 'modified',
    sessions: 1,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(ui: React.ReactElement): Promise<{ host: HTMLDivElement; root: Root }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  await flush();
  return { host, root };
}

beforeEach(() => {
  localStorage.clear();
  resetUiPreferenceStoreForTest();
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined;
  }

  const treeByDir: Record<string, FsNode[]> = {
    [ROOT]: [
      { name: 'src', path: `${ROOT}/src`, dir: true },
      { name: 'package.json', path: FILE_C, dir: false },
    ],
    [`${ROOT}/src`]: [
      { name: 'main', path: `${ROOT}/src/main`, dir: true },
      { name: 'renderer', path: `${ROOT}/src/renderer`, dir: true },
    ],
    [`${ROOT}/src/main`]: [{ name: 'index.ts', path: FILE_A, dir: false }],
    [`${ROOT}/src/renderer`]: [{ name: 'index.ts', path: FILE_B, dir: false }],
  };

  Object.assign(window, {
    cyberslots: {
      platform: 'linux',
      fsTree: vi.fn(async (_root: string, dir: string) => treeByDir[dir] ?? []),
      fsGitStatus: vi.fn(async () => ({ status: {}, ignored: [] })),
      fsRead: vi.fn(async (p: string) => ({
        path: p,
        text: `// content of ${p}\n`,
        truncated: false,
        ext: p.split('.').pop() ?? '',
      })),
      fsWrite: vi.fn(async () => undefined),
      fsExists: vi.fn(async () => true),
      fsWatch: vi.fn(async () => undefined),
      onFsFileChanged: vi.fn(() => () => {}),
      gitBaseContent: vi.fn(async () => ({ base: null, status: '' })),
      attachmentDataUrl: vi.fn(async () => null),
      openIn: vi.fn(),
      openersDetect: vi.fn(async () => ({})),
      sessionChangesList: vi.fn(async () => []),
      sessionChangesRevertSafety: vi.fn(async () => null),
      sessionChangesDiff: vi.fn(async (_sid: string, p: string) => ({
        path: p,
        before: 'const a = 1;\n',
        after: 'const a = 2;\n',
      })),
      sessionChangesAccept: vi.fn(async () => undefined),
      sessionChangesRevert: vi.fn(async () => ({ reverted: [], conflicts: [] })),
      sessionChangesUndoRevert: vi.fn(async () => []),
    },
  });

  useChatStore.setState({
    activeSessionId: SID,
    sessions: [makeSession(SID)],
    settings: {
      language: 'zh',
      panelDefaultWidth: 800,
      treeMiniWidth: TREE_MINI_DEF,
      workspaces: [],
      browser: { tabLimit: 8 },
    } as unknown as AppSettings,
    rightPanels: { [SID]: { open: true, activeTab: 'files' } },
    workspaceViews: {},
    filePreviewViews: {},
    pendingFilePreview: {},
    pendingChangePreview: {},
    fsEvents: {},
    diffComments: {},
    dockFocus: false,
    dockFocusSidebar: null,
    sidebarCollapsed: false,
  });
});

afterEach(async () => {
  uninstallShortcuts?.();
  uninstallShortcuts = null;
  while (roots.length > 0) {
    const r = roots.pop()!;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('WorkspacePanel 左树 + 右多标签编辑区与主动收起/展开', () => {
  it('DOM 顺序为左树、中间分隔把手、右预览；向右拖把手增宽左树，双击恢复默认宽', async () => {
    useChatStore.setState({
      workspaceViews: {
        [SID]: { openFiles: [{ path: FILE_C }], activeFilePath: FILE_C, file: { path: FILE_C }, diff: null },
      },
    });
    const saveSettingsSpy = vi.fn(async () => undefined);
    useChatStore.setState({ saveSettings: saveSettingsSpy as never });

    const { host } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={760}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    const children = Array.from(host.children);
    expect(children[0]?.getAttribute('data-workspace-pane')).toBe('list');
    expect(children[1]?.hasAttribute('data-workspace-divider')).toBe(true);
    expect(children[2]?.getAttribute('data-workspace-pane')).toBe('preview');

    const listPane = children[0] as HTMLElement;
    const divider = children[1] as HTMLElement;
    expect(parseInt(listPane.style.width, 10)).toBe(TREE_MINI_DEF);

    // 列表在左：向右拖 +40px → 左树变宽到 280px
    const Evt = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    await act(async () => {
      divider.dispatchEvent(new Evt('pointerdown', { bubbles: true, clientX: 240, pointerId: 1 } as PointerEventInit));
      divider.dispatchEvent(new Evt('pointermove', { bubbles: true, clientX: 280, pointerId: 1 } as PointerEventInit));
      divider.dispatchEvent(new Evt('pointerup', { bubbles: true, clientX: 280, pointerId: 1 } as PointerEventInit));
    });
    expect(parseInt(listPane.style.width, 10)).toBe(280);
    expect(saveSettingsSpy).toHaveBeenCalledWith({ treeMiniWidth: 280 });

    // 双击把手恢复默认宽度
    await act(async () => {
      divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(parseInt(listPane.style.width, 10)).toBe(TREE_MINI_DEF);
    expect(saveSettingsSpy).toHaveBeenLastCalledWith({ treeMiniWidth: TREE_MINI_DEF });
  });

  it('多开标签支持同名父目录消歧、切换保草稿、主动收起/展开与 Ctrl+B 快捷键', async () => {
    uninstallShortcuts = installGlobalShortcuts();
    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }, { path: FILE_B }, { path: FILE_C }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          diff: null,
        },
      },
      filePreviewViews: {
        [SID]: {
          [FILE_A]: { mode: 'edit', draft: '// edited A', baseline: '// content of ' + FILE_A + '\n' },
        },
      },
    });

    const { host } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={760}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    const tabA = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!;
    const tabB = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_B}"]`)!;
    const tabC = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_C}"]`)!;
    expect(tabA).toBeTruthy();
    expect(tabB).toBeTruthy();
    expect(tabC).toBeTruthy();

    // 同名文件 index.ts 自动展示父目录消歧（main / renderer），唯一文件名无消歧
    expect(tabA.querySelector('[data-tab-disambig]')?.textContent).toBe('main');
    expect(tabB.querySelector('[data-tab-disambig]')?.textContent).toBe('renderer');
    expect(tabC.querySelector('[data-tab-disambig]')).toBeNull();
    // 脏文件标签展示未保存圆点
    expect(tabA.querySelector('[data-tab-dirty-dot]')).toBeTruthy();
    expect(tabB.querySelector('[data-tab-dirty-dot]')).toBeNull();

    // 切到干净标签 B：不弹窗，A 的草稿继续保活
    await act(async () => tabB.click());
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.activeFilePath).toBe(FILE_B);
    expect(useChatStore.getState().filePreviewViews[SID]?.[FILE_A]?.draft).toBe('// edited A');

    // 点击文件树头部的收起按钮 → 左树宽 0，标签栏左端露出展开按钮
    const collapseBtn = host.querySelector<HTMLButtonElement>('[data-workspace-pane="list"] button[data-action="collapse-list"]')!;
    expect(collapseBtn).toBeTruthy();
    await act(async () => collapseBtn.click());
    await flush();

    const listPane = host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
    const previewPane = host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')!;
    expect(listPane.dataset.paneMode).toBe('collapsed-list');
    expect(listPane.style.width).toBe('0px');
    expect(previewPane.style.width).toBe('760px');
    expect(host.querySelector('[data-workspace-divider]')).toBeNull();

    const expandBtn = host.querySelector<HTMLButtonElement>('[data-editor-tab-bar] button[data-action="show-list"]')!;
    expect(expandBtn).toBeTruthy();

    // Ctrl+B 快捷键重新展开文件树
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
    });
    await flush();
    expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.dataset.paneMode).toBe('split');
    expect(host.querySelector('[data-workspace-divider]')).toBeTruthy();
  });

  it('关闭含未保存草稿的标签弹出确认框；批量「全部保存并关闭」落盘后移除标签并自动展开文件树', async () => {
    const fsWrite = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.fsWrite = fsWrite;

    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }, { path: FILE_C }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          fileTreeCollapsed: true,
          diff: null,
        },
      },
      filePreviewViews: {
        [SID]: {
          [FILE_A]: { mode: 'edit', draft: '// new draft A', baseline: `// content of ${FILE_A}\n` },
        },
      },
    });

    const { host } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={760}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    // 右键标签 A → 点击「关闭全部」
    const tabA = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!;
    await act(async () => {
      tabA.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 60 }));
    });
    const ctxCloseAll = document.body.querySelector<HTMLButtonElement>('[data-menu="editor-tab-ctx"] [data-action="ctx-close-all"]')!;
    expect(ctxCloseAll).toBeTruthy();
    await act(async () => ctxCloseAll.click());

    // 弹出未保存确认弹窗
    const dialog = document.body.querySelector('[data-unsaved-tabs-dialog]');
    expect(dialog).toBeTruthy();
    const saveBtn = dialog!.querySelector<HTMLButtonElement>('button[data-action="unsaved-save"]')!;
    await act(async () => saveBtn.click());
    await flush();

    expect(fsWrite).toHaveBeenCalledWith(FILE_A, '// new draft A', ROOT);
    expect(useChatStore.getState().workspaceViews[SID]?.openFiles).toEqual([]);
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(false);
    expect(host.querySelector('[data-workspace-pane="preview"]')).toBeNull();
  });

  it('变更 Tab 同构：左列表高亮激活行 + 右 DiffView，支持主动收起/展开变更列表', async () => {
    const changes = [makeChange(FILE_A, 'index.ts'), makeChange(FILE_C, 'package.json')];
    useChatStore.setState({
      rightPanels: { [SID]: { open: true, activeTab: 'changes' } },
      workspaceViews: {
        [SID]: { diff: { path: FILE_A, external: false }, file: null },
      },
    });

    const { host } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="changes"
        treeWidth={760}
        changes={changes}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    const children = Array.from(host.children);
    expect(children[0]?.getAttribute('data-workspace-pane')).toBe('list');
    expect(children[1]?.hasAttribute('data-workspace-divider')).toBe(true);
    expect(children[2]?.getAttribute('data-workspace-pane')).toBe('diff');
    expect(host.querySelector('[data-change-active="true"]')).toBeTruthy();

    // 收起变更列表
    const collapseBtn = host.querySelector<HTMLButtonElement>('[data-workspace-pane="list"] button[data-action="collapse-list"]')!;
    await act(async () => collapseBtn.click());
    await flush();
    expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.dataset.paneMode).toBe('collapsed-list');

    // 从 DiffView 顶栏重新展开
    const expandBtn = host.querySelector<HTMLButtonElement>('[data-workspace-pane="diff"] button[data-action="diff-show-list"]')!;
    expect(expandBtn).toBeTruthy();
    await act(async () => expandBtn.click());
    await flush();
    expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.dataset.paneMode).toBe('split');
  });

  it('RightDock 顶栏一键放大按钮全 Tab 可见且联动切换 dockFocus 与 sidebarCollapsed', async () => {
    const { host } = await mount(
      <RightDock
        sessionId={SID}
        meta={makeSession(SID)}
        activeTab="files"
        terms={[]}
        sidechatIds={[]}
        creating={false}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onAddTerminal={vi.fn()}
        onAddSidechat={vi.fn()}
      />,
    );

    const focusBtn = host.querySelector<HTMLButtonElement>('button[data-action="dock-focus"]')!;
    expect(focusBtn).toBeTruthy();
    expect(focusBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => focusBtn.click());
    expect(useChatStore.getState().dockFocus).toBe(true);
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(focusBtn.getAttribute('aria-pressed')).toBe('true');

    await act(async () => focusBtn.click());
    expect(useChatStore.getState().dockFocus).toBe(false);
    expect(useChatStore.getState().sidebarCollapsed).toBe(false);
    expect(focusBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('P0-2 批量「全部保存并关闭」：后台脏标签磁盘冲突时拒绝覆写、自动激活冲突标签，其余无冲突项正常保存关闭', async () => {
    const fsWrite = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.fsWrite = fsWrite;

    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }, { path: FILE_B }, { path: FILE_C }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          diff: null,
        },
      },
      filePreviewViews: {
        [SID]: {
          // A 与现盘基线一致（可安全写盘）；B 基线与现盘不一致（后台磁盘冲突！）
          [FILE_A]: { mode: 'edit', draft: '// updated A', baseline: `// content of ${FILE_A}\n` },
          [FILE_B]: { mode: 'edit', draft: '// user draft B', baseline: '// stale old B\n' },
        },
      },
    });

    const { host } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={760}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    // 打开右键菜单 → 关闭全部 → 弹窗展示双同名文件消歧列表 + role="dialog"
    const tabA = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!;
    await act(async () => {
      tabA.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 60 }));
    });
    const ctxCloseAll = document.body.querySelector<HTMLButtonElement>('[data-menu="editor-tab-ctx"] [data-action="ctx-close-all"]')!;
    await act(async () => ctxCloseAll.click());

    const dialogEl = document.body.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(dialogEl).toBeTruthy();
    expect(dialogEl!.textContent).toContain('main');
    expect(dialogEl!.textContent).toContain('renderer');

    const saveBtn = document.body.querySelector<HTMLButtonElement>('[data-unsaved-tabs-dialog] button[data-action="unsaved-save"]')!;
    await act(async () => saveBtn.click());
    await flush();

    // A 写入并关闭，C（干净）关闭，B（冲突）禁止 fsWrite 且保留并自动激活！
    expect(fsWrite).toHaveBeenCalledTimes(1);
    expect(fsWrite).toHaveBeenCalledWith(FILE_A, '// updated A', ROOT);
    expect(useChatStore.getState().workspaceViews[SID]?.openFiles?.map((f) => f.path)).toEqual([FILE_B]);
    expect(useChatStore.getState().workspaceViews[SID]?.activeFilePath).toBe(FILE_B);
    expect(useChatStore.getState().filePreviewViews[SID]?.[FILE_B]?.draft).toBe('// user draft B');
  });

  it('P1-1 & P1-4：窄屏单栏 Ctrl+B 立即切列表、repeat 忽略、隐藏容器 inert、「全部已开文件」Esc 与切 tab 自动关闭', async () => {
    const cleanupShortcuts = installGlobalShortcuts();
    try {
      useChatStore.setState({
        rightPanels: { [SID]: { open: true, activeTab: 'files' } },
        workspaceViews: {
          [SID]: {
            openFiles: [{ path: FILE_A }, { path: FILE_C }],
            activeFilePath: FILE_A,
            file: { path: FILE_A },
            diff: null,
          },
        },
      });

      const { host, root } = await mount(
        <WorkspacePanel
          sessionId={SID}
          roots={[ROOT]}
          activeRoot={ROOT}
          tab="files"
          treeWidth={340}
          changes={[]}
          changesLoading={false}
          changesNonce={0}
          onRefreshChanges={() => undefined}
        />,
      );

      // 窄屏初始：列表隐藏（inert），预览可见
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.hasAttribute('inert')).toBe(true);
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')?.hasAttribute('inert')).toBe(false);

      // 窄屏 Ctrl+B 立即翻转 narrowShowList（列表可见、预览 inert），且不污染 fileTreeCollapsed
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
      });
      await flush();
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.hasAttribute('inert')).toBe(false);
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')?.hasAttribute('inert')).toBe(true);
      expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).not.toBe(true);

      // repeat=true 长按必须忽略
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, repeat: true, bubbles: true }));
      });
      await flush();
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.hasAttribute('inert')).toBe(false);

      // 再按 Ctrl+B 切回预览，测「全部已开文件」下拉按 Esc 关闭及切 changes tab 关闭
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
      });
      await flush();

      const allBtn = host.querySelector<HTMLButtonElement>('button[data-action="all-open-files"]')!;
      await act(async () => allBtn.click());
      expect(document.body.querySelector('[data-menu="all-open-files"]')).toBeTruthy();

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      await flush();
      // 打开下拉再切到 changes tab → 浮层自动关闭不残留
      await act(async () => allBtn.click());
      expect(document.body.querySelector('[data-menu="all-open-files"]')).toBeTruthy();
      await act(async () => {
        root.render(
          <WorkspacePanel
            sessionId={SID}
            roots={[ROOT]}
            activeRoot={ROOT}
            tab="changes"
            treeWidth={760}
            changes={[]}
            changesLoading={false}
            changesNonce={0}
            onRefreshChanges={() => undefined}
          />,
        );
      });
      await flush();
      expect(allBtn.getAttribute('aria-expanded')).toBe('false');
    } finally {
      cleanupShortcuts();
    }
  });

  it('P1-1 FileTree「在文件树中定位」：父组件传新 roots 引用重渲染不打断展开与滚位，且 Windows 大小写路径不留幽灵脏键', async () => {
    // 1. chatStore.setFilePreviewView 大小写/斜杠去重防幽灵脏键
    useChatStore.getState().setFilePreviewView(SID, 'C:\\Work\\a.ts', {
      mode: 'edit',
      draft: 'dirty',
      baseline: 'clean',
    });
    useChatStore.getState().setFilePreviewView(SID, 'c:/work/a.ts', { mode: 'edit' });
    expect(Object.keys(useChatStore.getState().filePreviewViews[SID] ?? {})).toEqual(['c:/work/a.ts']);

    // 2. 右键「在文件树中定位」深层文件 /w/src/main/index.ts，期间父组件传新 roots 数组重渲染
    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          fileTreeCollapsed: true,
          diff: null,
        },
      },
      filePreviewViews: {},
    });

    const { host, root } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={760}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    const tabA = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!;
    await act(async () => {
      tabA.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 60 }));
    });
    const revealBtn = document.body.querySelector<HTMLButtonElement>('[data-menu="editor-tab-ctx"] [data-action="ctx-reveal"]')!;
    expect(revealBtn.disabled).toBe(false);
    await act(async () => revealBtn.click());

    // 立刻模拟父组件 RightDock 传新数组引用重渲染
    await act(async () => {
      root.render(
        <WorkspacePanel
          sessionId={SID}
          roots={[ROOT]}
          activeRoot={ROOT}
          tab="files"
          treeWidth={760}
          changes={[]}
          changesLoading={false}
          changesNonce={1}
          onRefreshChanges={() => undefined}
        />,
      );
    });
    await flush();
    await flush();

    // 文件树自动展开且深层目标文件 /w/src/main/index.ts 渲染就位
    expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.dataset.paneMode).toBe('split');
    expect(host.querySelector(`[data-tree-path="${FILE_A}"]`)).toBeTruthy();
  });

  it('Round-2 P1-1 & Kimi P1-1 & P1-3：column scope 内弹窗强制走 window 全窗蒙层并吞掉 Ctrl+S；标签子关闭钮支持键盘激活', async () => {
    const chatViewSidechatSpy = vi.fn();
    const onChatViewKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey && e.key.toLowerCase() === 's') chatViewSidechatSpy();
    };
    window.addEventListener('keydown', onChatViewKey);

    try {
      useChatStore.setState({
        workspaceViews: {
          [SID]: {
            openFiles: [{ path: FILE_A }, { path: FILE_C }],
            activeFilePath: FILE_A,
            file: { path: FILE_A },
            diff: null,
          },
        },
        filePreviewViews: {
          [SID]: {
            [FILE_A]: { mode: 'edit', draft: '// edited A', baseline: `// content of ${FILE_A}\n` },
          },
        },
      });

      const { host } = await mount(
        <LayerScopeProvider scope="column">
          <WorkspacePanel
            sessionId={SID}
            roots={[ROOT]}
            activeRoot={ROOT}
            tab="files"
            treeWidth={760}
            changes={[]}
            changesLoading={false}
            changesNonce={0}
            onRefreshChanges={() => undefined}
          />
        </LayerScopeProvider>,
      );

      // P1-3：在标签子关闭按钮上派发 Enter keydown，父级 role="tab" 不得 preventDefault 拦截
      const closeBtnC = host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_C}"]`)!;
      const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      await act(async () => {
        closeBtnC.dispatchEvent(enterEv);
      });
      expect(enterEv.defaultPrevented).toBe(false);

      // 点标签 A 关闭触发未保存确认弹窗
      const closeBtnA = host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_A}"]`)!;
      await act(async () => closeBtnA.click());

      // P1-1：虽然外层套了 column scope，确认弹窗必须强制全窗 modal-backdrop（不得降为 bg-transparent）
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
      expect(dialog).toBeTruthy();
      expect(dialog.parentElement?.className).toContain('modal-backdrop');
      expect(dialog.parentElement?.className).not.toContain('bg-transparent');

      // Kimi P1-1：确认弹窗打开时按 Ctrl+S 绝不穿透给 ChatView 新建 Sidechat
      await act(async () => {
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(chatViewSidechatSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onChatViewKey);
    }
  });

  it('Round-2 P1-2(1)：已激活脏标签点击保存并关闭命中磁盘冲突时递增 fsProbeNonce 立即拉出冲突横幅', async () => {
    const fsWrite = vi.fn(async () => undefined);
    let readCall = 0;
    const fsRead = vi.fn(async (p: string) => {
      readCall += 1;
      // 首次挂载与草稿基线一致，随后磁盘被外部改写
      return {
        path: p,
        text: readCall === 1 ? 'v0' : 'v-from-ai',
        truncated: false,
        ext: 'ts',
      };
    });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.fsRead = fsRead;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.fsWrite = fsWrite;

    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          diff: null,
        },
      },
      filePreviewViews: {
        [SID]: {
          [FILE_A]: { mode: 'edit', draft: 'v-user', baseline: 'v0' },
        },
      },
    });

    const { host } = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={760}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );

    // 初始无冲突条；点击关闭 → 保存并关闭 → safeWriteDraftForClose 检出磁盘冲突并驱动 FilePreview 重读拉出冲突条
    expect(host.textContent).not.toContain('加载 AI 版本');
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_A}"]`)!.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-unsaved-tabs-dialog] button[data-action="unsaved-save"]')!.click();
    });
    await flush();
    await flush();

    expect(fsWrite).not.toHaveBeenCalled();
    expect(host.textContent).toContain('加载 AI 版本');
  });

  it('Round-2 Kimi P1-2：已确认大小写不敏感 POSIX 根下混合大小写目录改名同步迁移脏草稿不搁浅', () => {
    const ciSid = 's-ci-move';
    confirmRootCaseInsensitive(ciSid, '/Repo', true);
    useChatStore.getState().setFilePreviewView(ciSid, '/repo/Src/a.ts', {
      mode: 'edit',
      draft: 'unsaved-ci',
      baseline: 'disk',
    });

    useChatStore.getState().moveFilePreviewView(ciSid, '/Repo/Src', '/Repo/Lib', true, {
      root: '/Repo',
      sessionId: ciSid,
    });

    const views = useChatStore.getState().filePreviewViews[ciSid] ?? {};
    expect(views['/repo/Src/a.ts']).toBeUndefined();
    expect(views['/Repo/Lib/a.ts']?.draft).toBe('unsaved-ci');
  });

  it('Round-3 P2-2：moveFilePreviewView 源脏键排在目标干净键之前时两趟合并不丢草稿', () => {
    const sid = 's-move-order';
    useChatStore.setState({
      filePreviewViews: {
        [sid]: {
          '/w/old/a.ts': { mode: 'edit', draft: 'important-draft', baseline: 'disk' },
          '/w/new/a.ts': { mode: 'source' },
        },
      },
    });
    useChatStore.getState().moveFilePreviewView(sid, '/w/old', '/w/new', true, { root: '/w', sessionId: sid });
    const views = useChatStore.getState().filePreviewViews[sid] ?? {};
    expect(views['/w/old/a.ts']).toBeUndefined();
    expect(views['/w/new/a.ts']?.draft).toBe('important-draft');
  });
});
