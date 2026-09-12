// @vitest-environment jsdom
/**
 * ArchivePage 移动端归档管理测试：
 * 1. 渲染已归档会话列表与空态/数量；
 * 2. 点击「还原」调用 store action；
 * 3. 点击「删除」弹出二次确认，确认后调用 store action。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ArchivePage from './ArchivePage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const roots: Root[] = [];
const now = Date.now();

beforeEach(() => {
  vi.clearAllMocks();
  useI18nStore.getState().setLocale('zh');
  useRemoteStore.setState({
    connState: 'ready',
    deviceToken: 'token',
    archivedLoaded: true,
    archivedSessions: [
      { id: 'a-1', title: '归档会话一', engine: 'codex', status: 'idle', cwd: 'D:/work', chatMode: 'work', updatedAt: now - 1000 } as never,
      { id: 'a-2', title: '归档会话二', engine: 'kimi', status: 'idle', cwd: '', chatMode: 'chat', updatedAt: now - 2000 } as never,
    ],
    refreshArchivedSessions: vi.fn().mockResolvedValue(undefined),
    restoreArchivedSession: vi.fn().mockResolvedValue(true),
    deleteArchivedSession: vi.fn().mockResolvedValue(true),
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<ArchivePage />);
  });
  return container;
}

describe('ArchivePage', () => {
  it('renders archived sessions and restores one', async () => {
    const container = await mount();
    expect(container.textContent).toContain('已归档会话');
    expect(container.textContent).toContain('归档会话一');
    expect(container.textContent).toContain('归档会话二');

    const restoreButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes('还原'));
    expect(restoreButtons.length).toBeGreaterThan(0);
    await act(async () => {
      restoreButtons[0]!.click();
    });
    expect(useRemoteStore.getState().restoreArchivedSession).toHaveBeenCalledWith('a-1');
  });

  it('requires confirmation before deleting an archived session', async () => {
    const container = await mount();
    const deleteButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes('删除'));
    expect(deleteButtons.length).toBeGreaterThan(0);

    await act(async () => {
      deleteButtons[0]!.click();
    });
    expect(container.textContent).toContain('永久删除该归档会话？');

    const confirmButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.trim() === '删除');
    const confirm = confirmButtons[confirmButtons.length - 1];
    expect(confirm).toBeTruthy();
    await act(async () => {
      confirm!.click();
    });
    expect(useRemoteStore.getState().deleteArchivedSession).toHaveBeenCalledWith('a-1');
  });

  it('sorts archived sessions by the selected order', async () => {
    const container = await mount();
    const ids = () => [...container.querySelectorAll<HTMLElement>('[data-session-id]')].map((el) => el.dataset.sessionId);
    expect(ids()).toEqual(['a-1', 'a-2']);

    // 打开排序选择器并选择「最早更新」。
    const sortTrigger = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('最近归档'));
    expect(sortTrigger).toBeTruthy();
    await act(async () => {
      sortTrigger!.click();
    });
    const oldestOption = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === '最早更新');
    expect(oldestOption).toBeTruthy();
    await act(async () => {
      oldestOption!.click();
    });

    expect(ids()).toEqual(['a-2', 'a-1']);
  });

  it('支持在「文件夹」与「平铺」分段选择器之间切换视图模式', async () => {
    const container = await mount();
    const folderBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('文件夹'));
    const flatBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('平铺'));
    expect(folderBtn).toBeTruthy();
    expect(flatBtn).toBeTruthy();

    // 默认开启文件夹分组
    expect(folderBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(flatBtn?.getAttribute('aria-pressed')).toBe('false');

    // 点击平铺
    await act(async () => {
      flatBtn!.click();
    });
    expect(folderBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(flatBtn?.getAttribute('aria-pressed')).toBe('true');

    // 点击切回文件夹
    await act(async () => {
      folderBtn!.click();
    });
    expect(folderBtn?.getAttribute('aria-pressed')).toBe('true');
  });

  it('卡片双向手势结构：左滑区包含删除与松手删除，右滑区包含还原与松手还原', async () => {
    const container = await mount();
    const firstCard = container.querySelector('[data-session-id="a-1"]');
    expect(firstCard).toBeTruthy();

    // 验证包含左侧金色还原区（右滑露出）和右侧红色删除区（左滑露出）
    const restoreBtn = firstCard?.querySelector('button[aria-label="还原"]');
    const deleteBtn = firstCard?.querySelector('button[aria-label="删除"]');
    expect(restoreBtn).toBeTruthy();
    expect(deleteBtn).toBeTruthy();
  });

  it('点击工具栏按天清理按钮可唤起清理抽屉', async () => {
    const container = await mount();
    const cleanupBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('按天清理'),
    );
    expect(cleanupBtn).toBeTruthy();

    // 点击唤起清理抽屉
    await act(async () => {
      cleanupBtn!.click();
    });
    expect(document.body.textContent).toContain('符合条件的会话');
  });

  it('支持开启批量选择模式、按项目全选与批量删除二次确认', async () => {
    const deleteSpy = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ deleteArchivedSession: deleteSpy });

    const container = await mount();

    // 找到开启批量选择按钮
    const batchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('批量选择'),
    );
    expect(batchBtn).toBeTruthy();

    // 点击进入批量选择模式
    await act(async () => {
      batchBtn!.click();
    });

    // 出现已选 0 项底栏
    expect(document.body.textContent).toContain('已选 0 项');

    // 找到项目组头的复选框
    const groupCheckbox = container.querySelector('div[role="checkbox"]');
    expect(groupCheckbox).toBeTruthy();

    // 点击项目组头进行该项目全选
    await act(async () => {
      (groupCheckbox as HTMLElement).click();
    });

    // 选中该项目下的 1 项
    expect(document.body.textContent).toContain('已选 1 项');

    // 点击底栏的「全选」按钮
    const selectAllBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === '全选',
    );
    expect(selectAllBtn).toBeTruthy();
    await act(async () => {
      selectAllBtn!.click();
    });

    // 找到批量删除按钮
    const batchDeleteBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('删除 (2)'),
    );
    expect(batchDeleteBtn).toBeTruthy();
    // 点击批量删除弹出确认弹窗
    await act(async () => {
      batchDeleteBtn!.click();
    });

    expect(document.body.textContent).toContain('永久删除选中的 2 个归档会话？');

    // 找到确认弹窗中的删除按钮
    const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
      (b) => b.textContent === '删除',
    );
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });
    expect(deleteSpy).toHaveBeenCalledWith('a-1');
    expect(deleteSpy).toHaveBeenCalledWith('a-2');
  });
});
