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
import { confirmRootCaseInsensitive, disposeRightPanelSession } from '../../store/rightPanelMemoryStore';
import { resetUiPreferenceStoreForTest } from '../../store/uiPreferenceStore';
import { LayerScopeProvider } from '../../layers/LayerScope';
import { getI18nLang, setI18nLang } from '../../i18nLang';
import { translate } from '../../i18n';
import { installGlobalShortcuts } from '../../shortcuts';
import RightDock from '../RightDock';
import { UnsavedChangesDialog } from './FilePreviewChrome';
import UnsavedTabsDialog from './UnsavedTabsDialog';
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
    dockFocusBySession: {},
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
    expect(children[2]?.className).toContain('flex-auto');
    expect(children[2]?.className).not.toContain('shrink-0');
    expect(host.querySelector('[data-change-active="true"]')).toBeTruthy();

    // 收起变更列表
    const collapseBtn = host.querySelector<HTMLButtonElement>('[data-workspace-pane="list"] button[data-action="collapse-list"]')!;
    await act(async () => collapseBtn.click());
    await flush();
    expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.dataset.paneMode).toBe('collapsed-list');
    expect(host.querySelector<HTMLElement>('[data-workspace-pane="diff"]')?.className).toContain('flex-auto');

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
    expect(useChatStore.getState().dockFocusBySession[SID]).toBe(true);
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(focusBtn.getAttribute('aria-pressed')).toBe('true');

    await act(async () => focusBtn.click());
    expect(useChatStore.getState().dockFocusBySession[SID]).toBeUndefined();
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
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')?.className).toContain('flex-auto');

      // 窄屏 Ctrl+B 立即翻转 narrowShowList（列表可见、预览 inert），且不污染 fileTreeCollapsed
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true }));
      });
      await flush();
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.hasAttribute('inert')).toBe(false);
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')?.hasAttribute('inert')).toBe(true);
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')?.className).toContain('shrink-0');
      expect(host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')?.className).not.toContain('flex-auto');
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

  it('EditorTabBar 与 FileTree 顶栏同为 h-10（40px）与右侧 Rail 首个文件图标（pt-2 + h-8）底边对齐', async () => {
    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          diff: null,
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

    const treeHeader = host.querySelector<HTMLElement>('[data-file-tree-header]')!;
    const treeHeaderRow = host.querySelector<HTMLElement>('[data-file-tree-header-row]')!;
    const tabBar = host.querySelector<HTMLElement>('[data-editor-tab-bar]')!;
    const tabItem = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!;
    expect(treeHeader.className).toContain('h-10');
    expect(treeHeader.className).toContain('items-end');
    expect(treeHeaderRow.className).toContain('h-8');
    expect(treeHeaderRow.className).toContain('items-center');
    expect(tabBar.className).toContain('h-10');
    expect(tabBar.className).toContain('items-end');
    expect(tabItem.className).toContain('h-8');
  });

  it('FileTree 单一高亮不变量：打开 A 再点击 B、切回 A 标签、点文件夹、右键菜单与全关均最多只高亮 1 个文件', async () => {
    disposeRightPanelSession(SID, { tombstone: false });
    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_C }],
          activeFilePath: FILE_C,
          file: { path: FILE_C },
          diff: null,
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

    const highlightedPaths = (): string[] =>
      Array.from(host.querySelectorAll<HTMLElement>('[data-tree-path]'))
        .filter((el) => el.className.split(/\s+/).includes('bg-bg-active'))
        .map((el) => el.dataset.treePath!);

    // 1. 初始已打开 FILE_C：仅 FILE_C 高亮
    expect(highlightedPaths()).toEqual([FILE_C]);

    // 2. 展开 src、src/main 与 src/renderer：点击目录不新增高亮
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-tree-path="${ROOT}/src"]`)!.click();
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_C]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-tree-path="${ROOT}/src/main"]`)!.click();
    });
    await flush();
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-tree-path="${ROOT}/src/renderer"]`)!.click();
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_C]);

    // 3. 点击 FILE_A 后再点击 FILE_B：每次只有当前点击打开的文件高亮，FILE_A 不得残留高亮
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-tree-path="${FILE_A}"]`)!.click();
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_A]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>(`[data-tree-path="${FILE_B}"]`)!.click();
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_B]);

    // 4. 在 EditorTabBar 切回 FILE_A：旧选中态 FILE_B 必须清除，仅 FILE_A 高亮
    await act(async () => {
      host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!.click();
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_A]);

    // 5. 在 FILE_A 激活态下右键 FILE_B：菜单目标仅加框，不出现两个 bg-bg-active；Esc 关闭菜单后仅 FILE_A 高亮
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>(`[data-tree-path="${FILE_B}"]`)!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_A]);
    expect(host.querySelector<HTMLButtonElement>(`[data-tree-path="${FILE_B}"]`)!.className).toContain('ring-1');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(highlightedPaths()).toEqual([FILE_A]);

    // 6. 关闭所有标签：文件树清空高亮，不残留旧高亮
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_C}"]`)!.click();
    });
    await flush();
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_A}"]`)!.click();
    });
    await flush();
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_B}"]`)!.click();
    });
    await flush();
    expect(highlightedPaths()).toEqual([]);
  });

  it('RightDock 最大化/缩小（dockFocus）为 WorkspacePanel 提供同步 width 过渡，结构跳变与拖拽期间关闭过渡', async () => {
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1920 });
    try {
      useChatStore.setState({ workspaceViews: {} });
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
      await flush();

      const listPane = (): HTMLElement => host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
      const previewPane = (): HTMLElement => host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')!;
      const focusBtn = host.querySelector<HTMLButtonElement>('button[data-action="dock-focus"]')!;

      // 1. 无文件预览态：点击放大与再点缩小，listPane 均保留与左侧栏同频同曲线的 width 过渡
      expect(listPane().style.width).toBe('800px');
      expect(listPane().className).toContain('transition-[width]');
      expect(listPane().className).toContain('duration-300');
      await act(async () => focusBtn.click());
      await flush();
      expect(parseInt(listPane().style.width, 10)).toBeGreaterThan(800);
      expect(listPane().className).toContain('transition-[width]');

      await act(async () => focusBtn.click());
      await flush();
      expect(listPane().style.width).toBe('800px');
      expect(listPane().className).toContain('transition-[width]');

      // 2. 首开文件（hasPreview false→true）：listPane 在结构落位帧暂闭 width 过渡避免 dock 撑宽，双 rAF 后自动恢复
      await act(async () => {
        useChatStore.getState().setWorkspaceView(SID, {
          openFiles: [{ path: FILE_A }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
        });
      });
      expect(listPane().style.width).toBe(`${TREE_MINI_DEF}px`);
      expect(listPane().className).not.toContain('transition-[width]');
      expect(previewPane().className).toContain('transition-[width]');

      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(listPane().className).toContain('transition-[width]');

      // 3. 有文件分栏态：最大化与再点缩小，previewPane 全程保持 300ms width 过渡
      const normalPreviewWidth = parseInt(previewPane().style.width, 10);
      await act(async () => focusBtn.click());
      await flush();
      const focusPreviewWidth = parseInt(previewPane().style.width, 10);
      expect(focusPreviewWidth).toBeGreaterThan(normalPreviewWidth);
      expect(previewPane().className).toContain('transition-[width]');
      expect(previewPane().className).toContain('duration-300');

      await act(async () => focusBtn.click());
      await flush();
      expect(parseInt(previewPane().style.width, 10)).toBe(normalPreviewWidth);
      expect(previewPane().className).toContain('transition-[width]');

      // 4. 拖拽内部竖直分割条与 RightDock 左缘把手期间，均立即关闭 width 过渡；松手后恢复
      const divider = host.querySelector<HTMLElement>('[data-workspace-divider]')!;
      await act(async () => {
        divider.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 240 }));
      });
      expect(listPane().className).not.toContain('transition-[width]');
      expect(previewPane().className).not.toContain('transition-[width]');
      await act(async () => {
        divider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 240 }));
      });
      expect(listPane().className).toContain('transition-[width]');
      expect(previewPane().className).toContain('transition-[width]');

      const resizer = host.querySelector<HTMLElement>('[data-right-dock-resizer="true"]')!;
      await act(async () => {
        resizer.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: 1000 }));
      });
      expect(listPane().className).not.toContain('transition-[width]');
      expect(previewPane().className).not.toContain('transition-[width]');
      await act(async () => {
        resizer.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 2, clientX: 1000 }));
      });
      expect(listPane().className).toContain('transition-[width]');
      expect(previewPane().className).toContain('transition-[width]');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
    }
  });

  it('文件树展开/收起：顶栏图标与标签行底对齐、固定内宽滑轨不挤压且 RightDock 机身不跳宽', async () => {
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1600 });
    try {
      useChatStore.setState({
        sessions: [makeSession(SID)],
        activeSessionId: SID,
        workspaceViews: {
          [SID]: {
            openFiles: [{ path: FILE_A }],
            activeFilePath: FILE_A,
            file: { path: FILE_A },
            diff: null,
          },
        },
        settings: {
          language: 'zh',
          engineOrder: ['codex'],
          workspaces: [],
          panelDefaultWidth: 800,
        } as unknown as AppSettings,
      });

      const { host } = await mount(
        <LayerScopeProvider scope="column">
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
          />
        </LayerScopeProvider>,
      );

      const listPane = () => host.querySelector<HTMLElement>('[data-workspace-pane="list"]')!;
      const listInner = () => host.querySelector<HTMLElement>('[data-workspace-list-inner]')!;
      const previewPane = () => host.querySelector<HTMLElement>('[data-workspace-pane="preview"]')!;
      const dockBody = Array.from(host.querySelectorAll<HTMLElement>('div[style]')).find(
        (el) => el.contains(listPane()) && el.style.width === '800px',
      );
      expect(dockBody).toBeTruthy();
      expect(dockBody!.className).toContain('overflow-clip');
      expect(dockBody!.className).toContain('transition-[width]');
      expect(previewPane().className).toContain('flex-auto');
      expect(previewPane().className).not.toContain('shrink-0');

      // 1. 文件树头部与右侧 EditorTabBar 同用 h-10 items-end + h-8 items-center 行壳底对齐（工程名、操作钮、标签与右侧下拉钮同落 y=24 轴）
      const treeHeader = host.querySelector<HTMLElement>('[data-file-tree-header]')!;
      expect(treeHeader.className).toContain('items-end');
      const treeHeaderRow = treeHeader.querySelector<HTMLElement>('[data-file-tree-header-row]')!;
      expect(treeHeaderRow.className).toContain('h-8');
      expect(treeHeaderRow.className).toContain('items-center');
      const collapseBtn = treeHeaderRow.querySelector<HTMLButtonElement>('button[data-action="collapse-list"]')!;
      expect(collapseBtn.className).toContain('h-6');
      const projectSlot = collapseBtn.nextElementSibling as HTMLElement;
      expect(projectSlot.className).toContain('h-6');
      expect(projectSlot.className).toContain('items-center');

      const tabBar = host.querySelector<HTMLElement>('[data-editor-tab-bar]')!;
      expect(tabBar.className).toContain('items-end');
      const tabItem = tabBar.querySelector<HTMLElement>('[data-editor-tab]')!;
      expect(tabItem.className).toContain('h-8');
      const trailingSlot = tabBar.querySelector<HTMLElement>('[data-tab-bar-trailing]')!;
      expect(trailingSlot.className).toContain('h-8');
      expect(trailingSlot.className).toContain('items-center');
      expect(trailingSlot.querySelector('button[data-action="all-open-files"]')).toBeTruthy();

      // 2. 分栏展开态：内层滑轨固定 240px 且携带 border-r，listPane 与 dockBody 均保持预期宽度
      expect(listPane().style.width).toBe(`${TREE_MINI_DEF}px`);
      expect(listInner().style.width).toBe(`${TREE_MINI_DEF}px`);
      expect(listInner().className).toContain('border-r');
      expect(host.querySelector('[data-workspace-divider]')).toBeTruthy();

      // 3. 点击收起文件树：listPane 过渡至 0px，内层滑轨仍锁 240px（保留 border-r 与 collapse-list 不跳帧），divider 卸载但 dockBody 仍锁 800px
      await act(async () => collapseBtn.click());
      await flush();

      expect(listPane().style.width).toBe('0px');
      expect(listPane().className).toContain('transition-[width]');
      expect(listPane().className).toContain('overflow-clip');
      expect(listInner().style.width).toBe(`${TREE_MINI_DEF}px`);
      expect(listInner().className).toContain('border-r');
      expect(listInner().querySelector('button[data-action="collapse-list"]')).toBeTruthy();
      expect(host.querySelector('[data-workspace-divider]')).toBeNull();
      expect(dockBody!.style.width).toBe('800px');
      expect(previewPane().className).toContain('flex-auto');
      expect(previewPane().className).not.toContain('shrink-0');

      // 4. 收起后左侧展开按钮与标签行同处 h-8 容器内底对齐
      const leadingSlot = host.querySelector<HTMLElement>('[data-tab-bar-leading]')!;
      expect(leadingSlot.className).toContain('h-8');
      expect(leadingSlot.className).toContain('items-center');
      const showBtn = leadingSlot.querySelector<HTMLButtonElement>('button[data-action="show-list"]')!;
      expect(showBtn).toBeTruthy();

      // 5. 点击展开按钮恢复分栏：listPane 过渡回 240px，内层宽与 dockBody 始终不变
      await act(async () => showBtn.click());
      await flush();

      expect(listPane().style.width).toBe(`${TREE_MINI_DEF}px`);
      expect(listPane().className).toContain('transition-[width]');
      expect(listInner().style.width).toBe(`${TREE_MINI_DEF}px`);
      expect(host.querySelector('[data-workspace-divider]')).toBeTruthy();
      expect(dockBody!.style.width).toBe('800px');
      expect(previewPane().className).toContain('flex-auto');
      expect(previewPane().className).not.toContain('shrink-0');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
    }
  });

  it('FileTree 目录展开/折叠：直接切换箭头方向并立即渲染子树，不播放过渡或 pane-in 动画', async () => {
    const ANIM_SID = 's-tree-anim';
    const srcPath = `${ROOT}/src`;
    useChatStore.setState({
      sessions: [makeSession(ANIM_SID)],
      activeSessionId: ANIM_SID,
      workspaceViews: {
        [ANIM_SID]: { openFiles: [], activeFilePath: undefined, file: null, diff: null },
      },
    });
    try {
      const { host } = await mount(
        <WorkspacePanel
          sessionId={ANIM_SID}
          roots={[ROOT]}
          activeRoot={ROOT}
          tab="files"
          treeWidth={600}
          changes={[]}
          changesLoading={false}
          changesNonce={0}
          onRefreshChanges={() => undefined}
        />,
      );

      const srcBtn = () => host.querySelector<HTMLButtonElement>(`button[data-tree-path="${srcPath}"]`)!;
      const chevronClass = () => srcBtn().querySelector('svg')!.getAttribute('class') ?? '';

      // 初始收起态：无过渡动画类、未旋转，无子项也没有 pane-in 包装
      expect(chevronClass()).not.toContain('transition-transform');
      expect(chevronClass()).not.toContain('ease-spring');
      expect(chevronClass()).not.toContain('rotate-90');
      expect(host.querySelector(`[data-tree-path^="${srcPath}/"]`)).toBeNull();
      expect(host.querySelector('.pane-in')).toBeNull();

      // 交互点击展开：箭头立即 rotate-90，子树直接渲染、无 pane-in 包装
      await act(async () => srcBtn().click());
      await flush();

      expect(chevronClass()).toContain('rotate-90');
      expect(chevronClass()).not.toContain('transition-transform');
      const childNode = host.querySelector<HTMLElement>(`[data-tree-path^="${srcPath}/"]`)!;
      expect(childNode).toBeTruthy();
      expect(childNode.closest('.pane-in')).toBeNull();

      // 再次点击折叠：立即收起且不带 rotate-90
      await act(async () => srcBtn().click());
      await flush();
      expect(chevronClass()).not.toContain('rotate-90');
      expect(host.querySelector(`[data-tree-path^="${srcPath}/"]`)).toBeNull();
    } finally {
      disposeRightPanelSession(ANIM_SID);
    }
  });

  it('英文版未保存确认弹窗（UnsavedTabsDialog / UnsavedChangesDialog）：440px 宽与按钮 whitespace-nowrap 防换行', async () => {
    const prevLang = getI18nLang();
    setI18nLang('en');
    try {
      // 1. UnsavedTabsDialog 单文件关闭 & 多文件批量关闭
      const { root: tabsRoot } = await mount(
        <UnsavedTabsDialog
          open
          dirtyPaths={[FILE_A]}
          saving={false}
          onCancel={vi.fn()}
          onDiscard={vi.fn()}
          onSaveAndClose={vi.fn()}
        />,
      );

      const tabsBox = document.body.querySelector('[data-unsaved-tabs-dialog]')!;
      const tabsDialog = tabsBox.closest('[role="dialog"]') as HTMLElement;
      expect(tabsDialog.className).toContain('w-[440px]');
      expect(tabsDialog.className).toContain('max-w-[calc(100vw-32px)]');

      const assertActionRow = (scopeEl: Element, discardText: string, saveText: string): void => {
        const cancelBtn = scopeEl.querySelector<HTMLButtonElement>('button[data-action="unsaved-cancel"]')!;
        const discardBtn = scopeEl.querySelector<HTMLButtonElement>('button[data-action="unsaved-discard"]')!;
        const saveBtn = scopeEl.querySelector<HTMLButtonElement>('button[data-action="unsaved-save"]')!;
        expect(cancelBtn.textContent).toBe('Cancel');
        expect(discardBtn.textContent).toBe(discardText);
        expect(saveBtn.textContent).toBe(saveText);
        expect(cancelBtn.parentElement?.className).toContain('flex-wrap');
        for (const btn of [cancelBtn, discardBtn, saveBtn]) {
          expect(btn.className).toContain('whitespace-nowrap');
          expect(btn.className).toContain('shrink-0');
        }
      };

      assertActionRow(tabsBox, 'Close without saving', 'Save & close');

      await act(async () => {
        tabsRoot.render(
          <UnsavedTabsDialog
            open
            dirtyPaths={[FILE_A, FILE_B]}
            saving={false}
            onCancel={vi.fn()}
            onDiscard={vi.fn()}
            onSaveAndClose={vi.fn()}
          />,
        );
      });
      await flush();
      assertActionRow(tabsBox, 'Discard all', 'Save all & close');

      // 2. FilePreview 的 UnsavedChangesDialog（close / exit 双变体）
      const { root: previewDialogRoot } = await mount(
        <UnsavedChangesDialog
          variant="close"
          open
          fileName="index.ts"
          saving={false}
          onCancel={vi.fn()}
          onDiscard={vi.fn()}
          onSaveConfirm={vi.fn()}
        />,
      );

      const previewDialog = document.body.querySelector<HTMLElement>('[data-unsaved-changes-dialog][role="dialog"]')!;
      expect(previewDialog.className).toContain('w-[440px]');
      expect(previewDialog.className).toContain('max-w-[calc(100vw-32px)]');
      assertActionRow(previewDialog, 'Close without saving', 'Save & close');

      await act(async () => {
        previewDialogRoot.render(
          <UnsavedChangesDialog
            variant="exit"
            open
            fileName="index.ts"
            saving={false}
            onCancel={vi.fn()}
            onDiscard={vi.fn()}
            onSaveConfirm={vi.fn()}
          />,
        );
      });
      await flush();
      assertActionRow(previewDialog, 'Discard changes', 'Save & exit');
    } finally {
      setI18nLang(prevLang);
    }
  });

  it('方案 A 极简去线收口：文件树头/标签栏/面包屑去 border-b，中缝柔化且编辑区与状态栏统一 bg-bg', async () => {
    useChatStore.setState({
      workspaceViews: {
        [SID]: {
          openFiles: [{ path: FILE_A }, { path: FILE_C }],
          activeFilePath: FILE_A,
          file: { path: FILE_A },
          diff: null,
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

    const listInner = host.querySelector<HTMLElement>('[data-workspace-list-inner]')!;
    const divider = host.querySelector<HTMLElement>('[data-workspace-divider]')!;
    const treeHeader = host.querySelector<HTMLElement>('[data-file-tree-header]')!;
    const searchInput = host.querySelector<HTMLInputElement>(`input[placeholder="${translate('treeSearch')}"]`)!;
    const tabBar = host.querySelector<HTMLElement>('[data-editor-tab-bar]')!;
    const activeTab = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_A}"]`)!;
    const inactiveTab = host.querySelector<HTMLElement>(`[data-editor-tab="${FILE_C}"]`)!;
    const previewHeader = host.querySelector<HTMLElement>('[data-file-preview-header]')!;
    const cmWrapper = host.querySelector<HTMLElement>('.cm-editor')?.parentElement ?? null;
    const statusBar = host.querySelector<HTMLElement>('[data-editor-status-bar]')!;

    expect(listInner.className).toContain('border-r');
    expect(listInner.className).toContain('border-line/45');
    expect(divider.className).toContain('bg-bg');

    expect(treeHeader.className).not.toContain('border-b');
    expect(searchInput.className).toContain('border-transparent');
    expect(searchInput.className).not.toContain('border-line');

    expect(tabBar.className).toContain('bg-bg');
    expect(tabBar.className).not.toContain('bg-bg-panel/60');
    expect(tabBar.className).not.toContain('border-b');
    expect(activeTab.className).toContain('rounded-md');
    expect(activeTab.className).toContain('bg-bg-active');
    expect(activeTab.className).not.toContain('after:bg-accent');
    expect(inactiveTab.className).toContain('rounded-md');

    expect(previewHeader.className).not.toContain('border-b');
    expect(previewHeader.className).not.toContain('border-line');

    expect(cmWrapper).toBeTruthy();
    expect(cmWrapper!.className).toContain('bg-bg');
    expect(cmWrapper!.className).not.toContain('bg-bg-input');
    expect(statusBar.className).toContain('bg-bg');
    expect(statusBar.className).toContain('border-line/40');
    expect(statusBar.className).not.toContain('bg-bg-panel');
  });

  it('pendingFilePreview 规则 A（零新状态）：空标签宽屏首开默认折叠树且零多余 fsTree，已有标签保持原展开态，窄屏不污染 fileTreeCollapsed', async () => {
    const fsTreeSpy = vi.mocked(window.cyberslots.fsTree);
    fsTreeSpy.mockClear();

    // 1. 空标签 + 宽屏（800px）：首次挂载即带 pendingFilePreview → 默认折起文件树、零 fsTree 请求
    useChatStore.setState({
      workspaceViews: {},
      pendingFilePreview: { [SID]: { path: FILE_A, nonce: 1 } },
    });
    const first = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="files"
        treeWidth={800}
        changes={[]}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );
    expect(useChatStore.getState().workspaceViews[SID]?.openFiles?.map((f) => f.path)).toEqual([FILE_A]);
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(true);
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('collapsed-list');
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.style.width).toBe('0px');
    expect(fsTreeSpy).not.toHaveBeenCalled();

    // 关掉最后标签 → 自动复位展开树并按需拉取
    await act(async () => {
      first.host.querySelector<HTMLButtonElement>(`button[data-close-tab="${FILE_A}"]`)!.click();
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(false);
    expect(fsTreeSpy).toHaveBeenCalled();

    // 2. 已有全宽树挂载（openFiles 为空），此时收到 pendingFilePreview → 折起文件树并可一键展开
    await act(async () => {
      useChatStore.setState({
        pendingFilePreview: { [SID]: { path: FILE_A, nonce: 2 } },
      });
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(true);
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('collapsed-list');

    // 手动展开树后，再从非树入口打开 FILE_B（规则 A：已有打开标签 → 尊重当前展开态，绝不强折）
    await act(async () => {
      useChatStore.getState().toggleWorkspaceListCollapsed(SID, 'files');
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(false);
    await act(async () => {
      useChatStore.setState({
        pendingFilePreview: { [SID]: { path: FILE_B, nonce: 3 } },
      });
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.openFiles?.map((f) => f.path)).toEqual([FILE_A, FILE_B]);
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(false);
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('split');

    // 手动折叠后再次打开 FILE_B：保持折叠态
    await act(async () => {
      useChatStore.getState().toggleWorkspaceListCollapsed(SID, 'files');
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(true);
    await act(async () => {
      useChatStore.setState({
        pendingFilePreview: { [SID]: { path: FILE_C, nonce: 5 } },
      });
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBe(true);
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('collapsed-list');

    // 3. 窄屏单栏（340px）+ 空标签新鲜挂载：首帧即隐藏不触发 fsTree，且绝不污染 fileTreeCollapsed
    await act(async () => {
      first.root.unmount();
    });
    first.host.remove();
    fsTreeSpy.mockClear();
    useChatStore.setState({
      workspaceViews: {},
      pendingFilePreview: { [SID]: { path: FILE_C, nonce: 4 } },
    });
    const narrow = await mount(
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
    expect(useChatStore.getState().workspaceViews[SID]?.openFiles?.map((f) => f.path)).toEqual([FILE_C]);
    expect(useChatStore.getState().workspaceViews[SID]?.fileTreeCollapsed).toBeFalsy();
    expect(fsTreeSpy).not.toHaveBeenCalled();
    expect(narrow.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('single');
    expect(narrow.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.hasAttribute('inert')).toBe(true);
  });

  it('pendingChangePreview / requestTurnChangePreview 规则 A（零新状态）：空 diff 宽屏默认收起变更列表，已有 diff 保持展开态，关 diff 自动复位，窄屏不污染 changesListCollapsed', async () => {
    const changes = [makeChange(FILE_A, 'index.ts'), makeChange(FILE_B, 'index.ts')];
    const onRefresh = vi.fn();

    // 1. 累计 diff：无已开 diff + 宽屏（800px）→ 默认收起变更列表
    useChatStore.setState({
      sessions: [makeSession(SID)],
      workspaceViews: {},
      pendingChangePreview: { [SID]: { path: FILE_A, nonce: 1 } },
    });
    const first = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="changes"
        treeWidth={800}
        changes={changes}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={onRefresh}
      />,
    );
    expect(useChatStore.getState().workspaceViews[SID]?.diff?.path).toBe(FILE_A);
    expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBe(true);
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('collapsed-list');
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.style.width).toBe('0px');

    // 手动展开变更列表后，再从外部打开另一条 diff（规则 A：已有 diff → 保持展开态）
    await act(async () => {
      useChatStore.getState().toggleWorkspaceListCollapsed(SID, 'changes');
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBe(false);
    await act(async () => {
      useChatStore.setState({
        pendingChangePreview: { [SID]: { path: FILE_B, nonce: 2 } },
      });
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.diff?.path).toBe(FILE_B);
    expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBe(false);
    expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('split');

    // 关 diff → 自动复位 changesListCollapsed: false；再通过 requestTurnChangePreview 打开单轮 diff → 默认收起且不调 onRefresh
    await act(async () => {
      useChatStore.getState().setWorkspaceView(SID, { diff: null });
    });
    await flush();
    expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBe(false);
    onRefresh.mockClear();
    const cs = window.cyberslots as unknown as {
      sessionTurnFileDiff?: ReturnType<typeof vi.fn>;
      sessionChangesDiff: ReturnType<typeof vi.fn>;
    };
    const prevTurnFileDiff = cs.sessionTurnFileDiff;
    const turnDiffSpy = vi.fn(async () => ({
      path: FILE_A,
      before: 'const a = 1;\n',
      after: 'const a = 2;\n',
      status: 'modified',
    }));
    cs.sessionTurnFileDiff = turnDiffSpy;
    vi.mocked(cs.sessionChangesDiff).mockClear();
    try {
      await act(async () => {
        useChatStore.getState().requestTurnChangePreview(SID, 'msg-turn-1', FILE_A);
      });
      await flush();
      expect(useChatStore.getState().workspaceViews[SID]?.diff).toEqual({
        path: FILE_A,
        turn: { messageId: 'msg-turn-1' },
        external: false,
        accepted: false,
      });
      expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBe(true);
      expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('collapsed-list');
      expect(first.host.querySelector<HTMLElement>('[data-workspace-pane="diff"]')).toBeTruthy();
      expect(turnDiffSpy).toHaveBeenCalledTimes(1);
      expect(turnDiffSpy).toHaveBeenCalledWith(SID, 'msg-turn-1', FILE_A);
      expect(cs.sessionChangesDiff).not.toHaveBeenCalled();
      expect(onRefresh).not.toHaveBeenCalled();

      // 1b. P1 回归：重挂载时旧累计 openDiff 缺失（external deferred / 普通缺失）+ pendingChange 携带 turn →
      // 旧清理 effect 不得覆盖刚写入的单轮 diff。
      for (const staleExternal of [true, false]) {
        await act(async () => {
          first.root.unmount();
        });
        first.host.remove();
        turnDiffSpy.mockClear();
        useChatStore.setState({
          sessions: [makeSession(SID)],
          workspaceViews: {
            [SID]: {
              diff: { path: `${ROOT}/stale-gone.ts`, external: staleExternal },
              changesListCollapsed: false,
            },
          },
          pendingChangePreview: { [SID]: { path: FILE_A, nonce: staleExternal ? 10 : 11, turn: { messageId: 'msg-turn-remount' } } },
        });
        const remounted = await mount(
          <WorkspacePanel
            sessionId={SID}
            roots={[ROOT]}
            activeRoot={ROOT}
            tab="changes"
            treeWidth={800}
            changes={[]}
            changesLoading={false}
            changesNonce={0}
            onRefreshChanges={onRefresh}
          />,
        );
        expect(useChatStore.getState().workspaceViews[SID]?.diff).toEqual({
          path: FILE_A,
          turn: { messageId: 'msg-turn-remount' },
          external: false,
          accepted: false,
        });
        expect(remounted.host.querySelector<HTMLElement>('[data-workspace-pane="diff"]')).toBeTruthy();
        expect(turnDiffSpy).toHaveBeenCalledWith(SID, 'msg-turn-remount', FILE_A);
        await act(async () => {
          remounted.root.unmount();
        });
        remounted.host.remove();
      }
    } finally {
      cs.sessionTurnFileDiff = prevTurnFileDiff;
    }

    // 1c. P2 回归：openDiffDeferred 挂起期（changes=[] + changesLoading=true）列表栏持续保持 0px 无滑入回弹
    useChatStore.setState({
      workspaceViews: {},
      pendingChangePreview: { [SID]: { path: FILE_A, nonce: 12 } },
    });
    const deferred = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="changes"
        treeWidth={800}
        changes={[]}
        changesLoading={true}
        changesNonce={0}
        changesSettledSeq={0}
        onRefreshChanges={() => undefined}
      />,
    );
    expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBe(true);
    expect(deferred.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.style.width).toBe('0px');
    expect(deferred.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.className).not.toContain('transition-[width]');
    await act(async () => {
      deferred.root.render(
        <WorkspacePanel
          sessionId={SID}
          roots={[ROOT]}
          activeRoot={ROOT}
          tab="changes"
          treeWidth={800}
          changes={changes}
          changesLoading={false}
          changesNonce={1}
          changesSettledSeq={1}
          onRefreshChanges={() => undefined}
        />,
      );
    });
    await flush();
    expect(deferred.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('collapsed-list');
    expect(deferred.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.style.width).toBe('0px');
    expect(deferred.host.querySelector<HTMLElement>('[data-workspace-pane="diff"]')).toBeTruthy();
    await act(async () => {
      deferred.root.unmount();
    });
    deferred.host.remove();

    // 2. 窄屏单栏（340px）+ 空 diff：不污染 changesListCollapsed，且强切到详情预览
    useChatStore.setState({
      workspaceViews: {},
      pendingChangePreview: { [SID]: { path: FILE_A, nonce: 3 } },
    });
    const narrow = await mount(
      <WorkspacePanel
        sessionId={SID}
        roots={[ROOT]}
        activeRoot={ROOT}
        tab="changes"
        treeWidth={340}
        changes={changes}
        changesLoading={false}
        changesNonce={0}
        onRefreshChanges={() => undefined}
      />,
    );
    expect(useChatStore.getState().workspaceViews[SID]?.diff?.path).toBe(FILE_A);
    expect(useChatStore.getState().workspaceViews[SID]?.changesListCollapsed).toBeFalsy();
    expect(narrow.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.getAttribute('data-pane-mode')).toBe('single');
    expect(narrow.host.querySelector<HTMLElement>('[data-workspace-pane="list"]')?.hasAttribute('inert')).toBe(true);
    expect(narrow.host.querySelector<HTMLElement>('[data-workspace-pane="diff"]')?.hasAttribute('inert')).toBe(false);
  });
});
