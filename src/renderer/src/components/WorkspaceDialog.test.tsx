/**
 * @vitest-environment jsdom
 *
 * WorkspaceDialog 命名行为回归锚点（与手机端 WorkspaceCreateSheet 同款）：
 *
 * 用户在手机端反馈「新建工作区怎么就以一个项目命名」—— 根因是两端弹窗都在选中首个
 * 目录时把目录名预填进名称框，使「留空 = 按目录集合自动命名」这条路径永远不可达。
 * 本用例把修好后的行为钉住：
 *  ① 选目录**不**预填名称（输入框保持空）；
 *  ② 空名时实时预览真实自动名（`alpha + beta`，@shared/workspaceName 真源）；
 *  ③ 提交时空名原样下发空串，命名交主进程 resolveWorkspaceName（不在弹窗臆造兜底）；
 *  ④ 用户显式输入的名称原样带出（去首尾空白），不被自动名顶替。
 *
 * 核心回归断言：名称框内容不得等于首个目录名 —— 这正是被修掉的历史症状。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { AppSettings, WorkspaceInfo } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import WorkspaceDialog from './WorkspaceDialog';

const roots: Root[] = [];

/** fsBrowse 返回的目录列表：两个待选目录（alpha / beta）。 */
const LISTING = {
  path: 'D:\\projects',
  parent: 'D:\\',
  dirs: [
    { name: 'alpha', path: 'D:\\projects\\alpha' },
    { name: 'beta', path: 'D:\\projects\\beta' },
  ],
};

const buttons = (): HTMLButtonElement[] => [...document.body.querySelectorAll('button')];
const findByText = (text: string): HTMLButtonElement | undefined =>
  buttons().find((b) => b.textContent?.includes(text));

const nameInput = (): HTMLInputElement => {
  const el = document.body.querySelector<HTMLInputElement>('input[placeholder]');
  expect(el, '应有名称输入框').toBeTruthy();
  return el!;
};

/** React 受控输入：走原生 setter + input 事件才能被 onChange 接住。 */
async function typeName(value: string): Promise<void> {
  const input = nameInput();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('WorkspaceDialog 工作区命名（不预填目录名，留空按目录集合自动命名）', () => {
  // 显式标注签名：vitest 4 起裸 vi.fn() 推导为 Mock<Procedure | Constructable>，
  // 不再能赋给 chatStore.addWorkspace 的 (name, folders) => Promise<WorkspaceInfo>。
  let addWorkspace: Mock<(name: string, folders: string[]) => Promise<WorkspaceInfo>>;

  /** 挂载弹窗并经内置目录浏览器勾选确认 alpha + beta。 */
  async function mountAndPickTwoFolders(): Promise<void> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<WorkspaceDialog open onClose={vi.fn()} onCreated={vi.fn()} />);
    });

    const addBtn = findByText('添加文件夹');
    expect(addBtn, '应有「添加文件夹」入口').toBeTruthy();
    await act(async () => {
      addBtn!.click();
    });

    const checks = buttons().filter((b) => b.getAttribute('aria-label')?.startsWith('勾选'));
    expect(checks.length, '浏览器应列出两个目录').toBe(2);
    await act(async () => {
      checks[0]!.click();
      checks[1]!.click();
    });

    const confirmBtn = findByText('确认选择 (2)');
    expect(confirmBtn, '应出现「确认选择 (2)」').toBeTruthy();
    await act(async () => {
      confirmBtn!.click();
    });
  }

  async function submit(): Promise<void> {
    const createBtn = findByText('创建工作区');
    expect(createBtn, '应有创建按钮').toBeTruthy();
    await act(async () => {
      createBtn!.click();
    });
  }

  beforeEach(() => {
    localStorage.clear();
    addWorkspace = vi.fn<(name: string, folders: string[]) => Promise<WorkspaceInfo>>(async (name, folders) => {
      const ws: WorkspaceInfo = { id: 'ws-new', name: name || 'alpha + beta', folders, createdAt: 1 };
      useChatStore.setState({
        settings: { ...useChatStore.getState().settings, workspaces: [ws] } as AppSettings,
      });
      return ws;
    });
    useChatStore.setState({
      settings: { workspaces: [], language: 'zh', folderPickerMode: 'builtin' } as unknown as AppSettings,
      addWorkspace,
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      ...((window as unknown as { cyberslots?: object }).cyberslots ?? {}),
      fsBrowse: vi.fn().mockResolvedValue(LISTING),
      dialogPickFolder: vi.fn(),
      getPathForFile: vi.fn(),
      fsIsDir: vi.fn(),
    };
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('选中目录后名称框保持为空（不被首个目录名预填）', async () => {
    await mountAndPickTwoFolders();

    // 核心回归：名称框必须是空的 —— 历史症状是它被填成 'alpha'
    expect(nameInput().value).toBe('');
    expect(nameInput().value).not.toBe('alpha');
  });

  it('空名时实时预览真实自动名（alpha + beta，与主进程落库同真源）', async () => {
    await mountAndPickTwoFolders();

    expect(document.body.textContent).toContain('留空将自动命名为 alpha + beta');
  });

  it('空名提交：原样下发空串，命名交主进程（不在弹窗臆造兜底）', async () => {
    await mountAndPickTwoFolders();
    await submit();

    expect(addWorkspace).toHaveBeenCalledTimes(1);
    // 传空串而非 'alpha' —— 主进程 resolveWorkspaceName 会落 'alpha + beta'
    expect(addWorkspace.mock.calls[0]?.[0]).toBe('');
    expect(addWorkspace.mock.calls[0]?.[1]).toEqual(['D:\\projects\\alpha', 'D:\\projects\\beta']);
  });

  it('用户显式输入的名称原样带出（去首尾空白），不被自动名顶替', async () => {
    await mountAndPickTwoFolders();
    await typeName('  agents  ');
    await submit();

    expect(addWorkspace.mock.calls[0]?.[0]).toBe('agents');
  });

  it('先选目录→清空名称→再选目录：名称仍为空（不因二次添加被重新预填）', async () => {
    await mountAndPickTwoFolders();
    await typeName('临时名');
    await typeName('');
    expect(nameInput().value).toBe('');

    await submit();
    expect(addWorkspace.mock.calls[0]?.[0]).toBe('');
  });

  it('点击非默认目录行或设为默认按钮可切换默认目录，提交时首位为新默认目录', async () => {
    await mountAndPickTwoFolders();

    // 初始状态：alpha 为默认目录
    expect(document.body.textContent).toContain('留空将自动命名为 alpha + beta');

    // 找到「设为默认」按钮并点击
    const setDefaultBtn = findByText('设为默认');
    expect(setDefaultBtn, '非默认目录应提供「设为默认」入口').toBeTruthy();

    await act(async () => {
      setDefaultBtn!.click();
    });

    // 切换后：默认目录徽标跟随至 beta，但 DOM 列表视觉顺序严格保持 [alpha, beta]，绝不洗牌跳位
    const folderTexts = Array.from(document.body.querySelectorAll<HTMLElement>('.bg-bg-input .truncate.text-ui')).map(
      (el) => el.textContent,
    );
    expect(folderTexts).toEqual(['alpha', 'beta']);

    // 自动名联动更新为 beta + alpha
    expect(document.body.textContent).toContain('留空将自动命名为 beta + alpha');

    // 基础提示文案已整体移除
    expect(document.body.textContent).not.toContain('首个 = 新会话默认目录');

    await submit();
    expect(addWorkspace.mock.calls[0]?.[1]).toEqual(['D:\\projects\\beta', 'D:\\projects\\alpha']);
  });
});
