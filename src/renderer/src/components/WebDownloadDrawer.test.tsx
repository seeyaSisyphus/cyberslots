// @vitest-environment jsdom
/**
 * WebDownloadDrawer 契约：
 *   1. 打开即拉权威快照 + 标记已读（徽标清零靠它）；
 *   2. 五态行各有其操作（进行中=取消 / 已完成=打开·文件夹 / 中断=重试常显）；
 *   3. 动作只传 id 给主进程，返回 false 时就地在行内给反馈（不静默、不擅自删行）；
 *   4. 空态有文案。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import type { WebDownloadItem } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import WebDownloadDrawer from './WebDownloadDrawer';

const SID = 's-dl';

const item = (over: Partial<WebDownloadItem>): WebDownloadItem => ({
  id: 'dl-1',
  filename: 'design.zip',
  host: 'example.com',
  url: 'https://example.com/design.zip',
  state: 'progressing',
  receivedBytes: 0,
  totalBytes: 0,
  startedAt: 0,
  resumable: true,
  unread: false,
  ...over,
});

const roots: Root[] = [];
const mockSnapshot = vi.fn(async (): Promise<WebDownloadItem[]> => []);
const mockMarkRead = vi.fn(async () => undefined);
const mockCmd = vi.fn(async () => true);
  const mockClear = vi.fn(async (): Promise<WebDownloadItem[]> => []);
 const mockOpenFolder = vi.fn(async () => true);
function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
}

async function mount(items: WebDownloadItem[]): Promise<void> {
  // 打开抽屉会用主进程快照整体换源（SSOT）——先把快照备好，否则清单被空快照抹掉。
  mockSnapshot.mockResolvedValue(items);
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: { tabLimit: 8 } } as unknown as AppSettings,
      webDownloads: { [SID]: items },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebDownloadDrawer sessionId={SID} onClose={() => undefined} />);
  });
}

beforeEach(() => {
  mockSnapshot.mockClear();
  mockMarkRead.mockClear();
  mockCmd.mockClear();
  mockClear.mockClear();
  window.cyberslots = {
    ...window.cyberslots,
    webDownloadSnapshot: mockSnapshot,
    webDownloadMarkRead: mockMarkRead,
    webDownloadCmd: mockCmd,
    webDownloadClear: mockClear,
   webDownloadOpenFolder: mockOpenFolder,
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  useChatStore.setState({ webDownloads: {} });
  useToastStore.setState({ active: null });
});

describe('WebDownloadDrawer', () => {
  it('打开即拉快照并标记已读', async () => {
    await mount([item({})]);
    expect(mockSnapshot).toHaveBeenCalledWith(SID);
    expect(mockMarkRead).toHaveBeenCalledWith(SID);
  });

  it('空态有文案', async () => {
    await mount([]);
    expect(document.body.textContent).toContain(translate('webDownloadEmpty'));
  });

  it('进行中：给取消、不给打开；进度条按字节渲染', async () => {
    await mount([item({ receivedBytes: 5 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 })]);
    expect(buttonByText(translate('webDownloadCancel'))).toBeTruthy();
    expect(buttonByText(translate('webDownloadOpen'))).toBeUndefined();
    expect(document.body.textContent).toContain('50%');
  });

  it('已完成：给打开 + 在文件夹中显示', async () => {
    await mount([item({ state: 'completed', receivedBytes: 248 * 1024, totalBytes: 248 * 1024 })]);
    expect(buttonByText(translate('webDownloadOpen'))).toBeTruthy();
    expect(buttonByText(translate('webDownloadFolder'))).toBeTruthy();
  });

  it('中断：重试常显（不靠 hover），来源行标红', async () => {
    await mount([item({ state: 'interrupted' })]);
    const retry = buttonByText(translate('webDownloadRetry'));
    expect(retry).toBeTruthy();
    expect(retry?.parentElement?.className).toContain('opacity-100');
    expect(document.body.textContent).toContain(translate('webDownloadInterrupted'));
  });

  it('点操作只传 id（路径不出主进程）', async () => {
    await mount([item({ state: 'completed', resumable: false })]);
    await act(async () => {
      buttonByText(translate('webDownloadOpen'))?.click();
    });
    expect(mockCmd).toHaveBeenCalledWith(SID, 'dl-1', 'open');
  });

  it('动作未生效：行内就地提示（不静默）', async () => {
    mockCmd.mockResolvedValueOnce(false);
    await mount([item({ state: 'interrupted' })]);
    await act(async () => {
      buttonByText(translate('webDownloadRetry'))?.click();
    });
    expect(document.body.textContent).toContain(translate('webDownloadRetryFailed'));
  });

  it('暂停仅在可续传时提供（canResume 为假不给假按钮）', async () => {
    await mount([item({ resumable: false })]);
    expect(buttonByText(translate('webDownloadPause'))).toBeUndefined();
    expect(buttonByText(translate('webDownloadCancel'))).toBeTruthy();
  });

  it('头部渲染近期下载记录标题，底部提供完整的下载记录入口并可打开目录', async () => {
    await mount([item({ state: 'completed', filename: 'Autoruns.zip', receivedBytes: 3 * 1024 * 1024, totalBytes: 3 * 1024 * 1024, endedAt: Date.now() - 120_000 })]);
    expect(document.body.textContent).toContain(translate('webDownloadRecent'));
    expect(document.body.textContent).toContain('Autoruns.zip');
    expect(document.body.textContent).toContain('3.0 MB');
    const fullBtn = buttonByText(translate('webDownloadFullHistory'));
    expect(fullBtn).toBeTruthy();
    await act(async () => {
      fullBtn?.click();
    });
    expect(mockOpenFolder).toHaveBeenCalled();
  });

  it('点垃圾桶清空终态记录并保留在途下载', async () => {
    const active = item({ id: 'dl-active', filename: 'active.zip' });
    const done = item({ id: 'dl-done', filename: 'done.zip', state: 'completed' });
    mockClear.mockResolvedValueOnce([active]);
    await mount([done, active]);

    const clearBtn = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('webDownloadClear')}"]`,
    );
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn?.click();
    });

    expect(mockClear).toHaveBeenCalledWith(SID);
    expect(useChatStore.getState().webDownloads[SID]).toEqual([active]);
    expect(document.body.textContent).not.toContain('done.zip');
    expect(document.body.textContent).toContain('active.zip');
  });

  it('清空请求失败：重新拉权威快照对账并提示错误，不静默', async () => {
    const done = item({ id: 'dl-done', filename: 'done.zip', state: 'completed' });
    await mount([done]);
    mockSnapshot.mockResolvedValueOnce([]);
    mockClear.mockRejectedValueOnce(new Error('clear boom'));

    const clearBtn = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('webDownloadClear')}"]`,
    );
    await act(async () => {
      clearBtn?.click();
    });

    expect(mockClear).toHaveBeenCalledWith(SID);
    expect(mockSnapshot).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().webDownloads[SID]).toEqual([]);
    expect(useToastStore.getState().active?.kind).toBe('error');
    expect(useToastStore.getState().active?.message).toContain('clear boom');
  });
});
