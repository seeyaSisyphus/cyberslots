/**
 * @vitest-environment jsdom
 *
 * WorkspaceCreateSheet 命名行为回归锚点（与桌面 WorkspaceDialog 同款）。
 *
 * 用户反馈：「手机端创建新 workspace 对话，workspace 名字怎么就以一个项目命名？」
 * 根因：`addFolders` 在第一次选目录时把首个目录名预填进 `name`，于是
 *  ① 名称框不再为空 → 「留空将自动命名为 alpha + beta」的提示与 placeholder 预览永不可见；
 *  ② 提交时 `name` 非空 → 命中主进程 `req.name` 分支 → 工作区名 = 第一个目录名，
 *     与 UI 承诺（`alpha + beta`）及主进程真源分叉。
 *
 * 本用例钉住修好后的行为：
 *  ① 选目录不预填名称；
 *  ② 空名实时预览 `alpha + beta`；
 *  ③ 提交空名 → 请求体 name 为空串（落库命名交主进程 resolveWorkspaceName）；
 *  ④ 显式输入的名称原样带出。
 *
 * 核心回归断言：名称框内容不得等于首个目录名。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type * as RpcClientModule from '../rpc/client';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { RemoteFsListing, RemoteWorkspaceEntry } from '../rpc/protocol';
import { WorkspaceCreateSheet } from './WorkspaceCreateSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const roots: Root[] = [];

const LISTING: RemoteFsListing = {
  path: 'D:\\projects',
  parent: 'D:\\',
  dirs: [
    { name: 'alpha', path: 'D:\\projects\\alpha' },
    { name: 'beta', path: 'D:\\projects\\beta' },
  ],
  truncated: false,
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

describe('WorkspaceCreateSheet 命名（不预填目录名，留空按目录集合自动命名）', () => {
  // 显式标注签名：vitest 4 起裸 vi.fn() 推导为 Mock<Procedure | Constructable>，
  // 不再能赋给 WorkspaceCreateSheet 的 onCreated 具名回调 prop。
  let onCreated: Mock<(workspace: RemoteWorkspaceEntry, reused: boolean) => void | Promise<boolean | void>>;
  let lastCreateParams: Record<string, unknown> | null;

  /** 挂载抽屉并经 FolderBrowser 勾选确认 alpha + beta。 */
  async function mountAndPickTwoFolders(): Promise<void> {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<WorkspaceCreateSheet open onClose={vi.fn()} onCreated={onCreated} />);
    });

    const addBtn = findByText('浏览电脑文件夹添加');
    expect(addBtn, '应有「浏览电脑文件夹添加」入口').toBeTruthy();
    await act(async () => {
      addBtn!.click();
    });
    // FolderBrowser 拉目录
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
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
    const createBtn = findByText('创建并开始对话');
    expect(createBtn, '应有创建按钮').toBeTruthy();
    await act(async () => {
      createBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    lastCreateParams = null;
    onCreated = vi
      .fn<(workspace: RemoteWorkspaceEntry, reused: boolean) => void | Promise<boolean | void>>()
      .mockResolvedValue(undefined);
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ showToast: vi.fn() } as never);
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      if (method === 'fs.browse') return LISTING;
      if (method === 'workspace.create') {
        lastCreateParams = (params ?? {}) as Record<string, unknown>;
        return {
          workspace: { id: 'ws-new', name: 'alpha + beta', folderCount: 2, folders: ['alpha', 'beta'] },
          reused: false,
        };
      }
      return {};
    });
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

    // 核心回归：历史症状是这里被填成 'alpha'
    expect(nameInput().value).toBe('');
    expect(nameInput().value).not.toBe('alpha');
  });

  it('空名时预览真实自动名并作为 placeholder（alpha + beta，与主进程同真源）', async () => {
    await mountAndPickTwoFolders();

    expect(document.body.textContent).toContain('留空将自动命名为 alpha + beta');
    // placeholder 也吃同一真源（而非静态「留空自动按目录名生成」）
    expect(nameInput().placeholder).toBe('alpha + beta');
  });

  it('空名提交：workspace.create 的 name 为空串，命名交主进程', async () => {
    await mountAndPickTwoFolders();
    await submit();

    expect(lastCreateParams).not.toBeNull();
    // 空串而非 'alpha' —— 主进程 resolveWorkspaceName 落 'alpha + beta'
    expect(lastCreateParams!.name).toBe('');
    expect(lastCreateParams!.folders).toEqual(['D:\\projects\\alpha', 'D:\\projects\\beta']);
  });

  it('用户显式输入的名称原样带出（去首尾空白）', async () => {
    await mountAndPickTwoFolders();
    await typeName('  agents  ');
    await submit();

    expect(lastCreateParams!.name).toBe('agents');
  });

  it('先选目录→清空名称→再选目录：名称仍为空（不因二次添加被重新预填）', async () => {
    await mountAndPickTwoFolders();
    await typeName('临时名');
    await typeName('');
    expect(nameInput().value).toBe('');

    await submit();
    expect(lastCreateParams!.name).toBe('');
  });

  it('点击非首项目录可切换为主目录，自动名同步更新且提交时首位为新主目录', async () => {
    await mountAndPickTwoFolders();

    // 初始状态：alpha 为主目录，自动名为 alpha + beta
    expect(document.body.textContent).toContain('留空将自动命名为 alpha + beta');

    // 找到 beta 行（具有 role="button"）并点击
    const betaRow = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
      el.textContent?.includes('beta'),
    );
    expect(betaRow, '应存在非主目录的 beta 点击行').toBeTruthy();

    await act(async () => {
      betaRow!.click();
    });

    // 切换后：金标跟随至 beta，但 DOM 列表视觉顺序严格保持 [alpha, beta]，绝不洗牌跳位
    const folderTexts = Array.from(document.body.querySelectorAll<HTMLElement>('.truncate.text-\\[12\\.5px\\]')).map(
      (el) => el.textContent,
    );
    expect(folderTexts).toEqual(['alpha', 'beta']);

    // 自动名联动更新为 beta + alpha，placeholder 同步更新
    expect(document.body.textContent).toContain('留空将自动命名为 beta + alpha');
    expect(nameInput().placeholder).toBe('beta + alpha');

    // 基础提示文案已整体移除（契约要求保持纯净留白）
    expect(document.body.textContent).not.toContain('首个目录 = 新会话默认工作目录');

    await submit();
    expect(lastCreateParams!.folders).toEqual(['D:\\projects\\beta', 'D:\\projects\\alpha']);
  });

  it('点击移除按钮仅删除目录，不触发主目录切换', async () => {
    await mountAndPickTwoFolders();

    // 移除第二项 beta
    const removeButtons = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).filter((b) =>
      b.getAttribute('aria-label')?.includes('移除此目录'),
    );
    expect(removeButtons.length).toBe(2);

    await act(async () => {
      removeButtons[1]!.click();
    });
    // 仅剩 1 个目录（alpha），beta 已从工作区列表中移除
    const remainingRemoves = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).filter((b) =>
      b.getAttribute('aria-label')?.includes('移除此目录'),
    );
    expect(remainingRemoves.length).toBe(1);
    expect(document.body.textContent).toContain('留空将自动命名为 alpha');
  });
});
