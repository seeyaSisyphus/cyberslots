// @vitest-environment jsdom
/**
 * ChatView 导出回执瞬态化契约测试（契约 306）。
 *
 * 用户报障（2026-10-01）：「导出成功/失败」这类**一次性回执**被写进会话消息流
 * （`messages.jsonl`，kind:'system'），翻旧对话是一串与上下文无关的提示，且跨
 * 重启重刷。修复后：回执走全局 Toast（`showToast`），**绝不** `sessionAppendNote`。
 *
 * 本文件走真实组件路径（渲染 ChatView → 打开 ⋯ 菜单 → 点「导出为 Markdown」），
 * 而不是只测纯函数 —— 历史上「数据齐了但界面没接」的缺陷都是这么漏掉的。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import ChatView from './ChatView';

const SID = 's-export-toast';

type Bridge = {
  sessionExport: ReturnType<typeof vi.fn>;
  sessionExportLogs: ReturnType<typeof vi.fn>;
  sessionAppendNote: ReturnType<typeof vi.fn>;
};
let bridge: Bridge;
let root: Root | null = null;

function renderChatView(): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(<ChatView sessionId={SID} />);
  });
  return host;
}

/** 打开标题栏 ⋯ 菜单并点击指定文案的项。 */
async function clickMenuItem(host: HTMLElement, label: string): Promise<void> {
  const buttons = [...host.querySelectorAll('button')];
  const menuBtn = buttons.find((b) => b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'))
    ?? buttons[buttons.length - 1];
  expect(menuBtn, '应找到 ⋯ 触发按钮').toBeTruthy();
  await act(async () => {
    menuBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  // DotMenu portal 到 body；文案在按钮内的 span 里。
  const item = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
  expect(item, `应找到菜单项「${label}」`).toBeTruthy();
  await act(async () => {
    item?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  useToastStore.setState({ active: null });
  bridge = {
    sessionExport: vi.fn(async () => ({ path: 'D:/tmp/chat.md' })),
    sessionExportLogs: vi.fn(async () => ({ path: 'D:/tmp/logs.zip' })),
    sessionAppendNote: vi.fn(async () => undefined),
  };
  window.cyberslots = new Proxy(
    {
      worktreeInspect: vi.fn(async () => ({ available: false, nonGitFolders: [] })),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      cronList: vi.fn().mockResolvedValue([]),
    } as Record<string, unknown>,
    {
      // 读时回落 `bridge` 的实时属性 —— 用例可在渲染后替换 mock 实现（同 chatStore 测试范式）。
      get: (target, key) =>
        key in target ? target[key as string] : (bridge as unknown as Record<PropertyKey, unknown>)[key] ?? (() => Promise.resolve(undefined)),
    },
  ) as unknown as typeof window.cyberslots;

  useChatStore.setState({
    sessions: [
      {
        id: SID,
        title: 'Export Toast Test',
        cwd: 'D:\\test',
        chatMode: 'work',
        engine: 'codex',
        status: 'idle',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as unknown as SessionMeta,
    ],
    activeSessionId: SID,
    settings: { language: 'zh', workspaces: [], browserUse: false } as never,
    ui: {},
  });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => {
      r.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  useToastStore.setState({ active: null });
});

describe('ChatView 导出回执（契约 306：瞬态 Toast，不落消息流）', () => {
  it('★ 导出成功 → Toast 显示落盘路径，绝不 sessionAppendNote', async () => {
    const host = renderChatView();

    await clickMenuItem(host, '导出为 Markdown');

    expect(bridge.sessionExport).toHaveBeenCalledWith(SID);
    const toast = useToastStore.getState().active;
    expect(toast, '应弹 Toast').not.toBeNull();
    expect(toast?.message).toContain('D:/tmp/chat.md');
    expect(toast?.kind).toBe('success');
    expect(bridge.sessionAppendNote, '导出回执绝不可写进会话消息流').not.toHaveBeenCalled();
  });

  it('导出失败 → Toast 标 error，不落消息流', async () => {
    bridge.sessionExport = vi.fn(async () => ({ error: '磁盘已满' }));
    const host = renderChatView();

    await clickMenuItem(host, '导出为 Markdown');

    const toast = useToastStore.getState().active;
    expect(toast?.message).toContain('磁盘已满');
    expect(toast?.kind).toBe('error');
    expect(bridge.sessionAppendNote).not.toHaveBeenCalled();
  });

  it('IPC 抛错 → Toast 标 error，不落消息流', async () => {
    bridge.sessionExportLogs = vi.fn(async () => {
      throw new Error('bridge down');
    });
    const host = renderChatView();

    await clickMenuItem(host, '导出对话日志');

    const toast = useToastStore.getState().active;
    expect(toast?.message).toContain('bridge down');
    expect(toast?.kind).toBe('error');
    expect(bridge.sessionAppendNote).not.toHaveBeenCalled();
  });

  it('用户取消导出 → 静默（不弹 Toast、不落库）', async () => {
    bridge.sessionExport = vi.fn(async () => ({ canceled: true }));
    const host = renderChatView();

    await clickMenuItem(host, '导出为 Markdown');

    expect(useToastStore.getState().active).toBeNull();
    expect(bridge.sessionAppendNote).not.toHaveBeenCalled();
  });
});
