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
    const sortTrigger = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('最近更新'));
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
});
