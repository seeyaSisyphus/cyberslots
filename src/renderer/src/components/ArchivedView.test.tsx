// @vitest-environment jsdom
/**
 * ArchivedView 契约测试：
 * 1. 文件夹组头可折叠（aria-expanded 翻转，CollapsibleGroup 展开态切换）；
 * 2. 排序下拉会在分组内按所选字段重排会话；
 * 3. 全文搜索复用主进程 sessionSearch（限定 archived sessionIds），
 *    标题/正文命中按会话聚合展示，点击正文命中可直达并高亮消息。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ArchivedView from './ArchivedView';

const roots: Root[] = [];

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

function typeInput(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const baseSession = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-1',
  engine: 'kimi',
  title: '默认会话',
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: true,
  ...overrides,
});

const mockSessions: SessionMeta[] = [
  baseSession({ id: 's-1', title: 'A 归档会话', createdAt: 300, updatedAt: 300 }),
  baseSession({ id: 's-2', title: 'B 归档会话', createdAt: 200, updatedAt: 200 }),
];

beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.setState({
    sessions: mockSessions,
    activeSessionId: null,
    searchHighlight: null,
    archivedOpen: true,
    settings: { ...useChatStore.getState().settings!, workspaces: [] },
  });

  window.cyberslots = {
    ...window.cyberslots,
    sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    sessionSearch: vi.fn().mockImplementation(async ({ query }: { query: string }): Promise<SearchHit[]> => {
      if (query === 'needle') {
        return [
          { sessionId: 's-1', kind: 'title', snippet: 'A 归档会话 needle 标题' },
          {
            sessionId: 's-1',
            kind: 'content',
            messageId: 'm-1',
            snippet: '正文命中 needle 的上下文',
            msgKind: 'user',
          },
          { sessionId: 's-2', kind: 'content', messageId: 'm-2', snippet: '另一条 needle', msgKind: 'text' },
        ];
      }
      return [];
    }),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  useChatStore.setState({ sessions: [], archivedOpen: false, activeSessionId: null, searchHighlight: null });
  vi.useRealTimers();
});

describe('ArchivedView', () => {
  it('supports folder collapse and sorting', async () => {
    await mount(<ArchivedView />);

    const rows = () => [...document.body.querySelectorAll<HTMLElement>('[data-session-id]')];
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-1', 's-2']);

    // 标题 A→Z：顺序翻转。
    const select = document.body.querySelector('select')!;
    await act(async () => {
      select.value = 'title-asc';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-1', 's-2']);
    // 标题字符串 A/B 在默认下已经同序，换 Z→A 验证排序真正生效。
    await act(async () => {
      select.value = 'title-desc';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-2', 's-1']);

    // 最早归档/最早更新
    await act(async () => {
      select.value = 'archived-asc';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-2', 's-1']);

    // 切回最近归档
    await act(async () => {
      select.value = 'archived-desc';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-1', 's-2']);

    const groupToggle = document.body.querySelector<HTMLButtonElement>('button[aria-expanded]');
    expect(groupToggle?.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      groupToggle!.click();
    });
    expect(groupToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(document.body.querySelector('.group-collapse')?.className).not.toContain('expanded');
  });

  it('searches archived titles and messages, and opens a content hit with highlight', async () => {
    await mount(<ArchivedView />);
    const input = document.body.querySelector('input')!;

    await act(async () => {
      typeInput(input, 'needle');
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(window.cyberslots.sessionSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'needle', limit: 200, sessionIds: ['s-1', 's-2'] }),
    );
    expect(document.body.textContent).toContain('标题匹配');
    expect(document.body.textContent).toContain('正文命中 needle 的上下文');

    const contentButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('正文命中 needle 的上下文'),
    );
    expect(contentButton).toBeDefined();
    await act(async () => {
      contentButton!.click();
    });

    expect(useChatStore.getState().activeSessionId).toBe('s-1');
    const highlight = useChatStore.getState().searchHighlight;
    expect(highlight?.sessionId).toBe('s-1');
    expect(highlight?.messageId).toBe('m-1');
    expect(highlight?.query).toBe('needle');
  });

  it('supports batch selection, project-level select all, and batch deletion', async () => {
    const deleteSessionSpy = vi.fn().mockImplementation(async (id: string) => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.filter((m) => m.id !== id),
      }));
    });
    useChatStore.setState({ deleteSession: deleteSessionSpy });

    await mount(<ArchivedView />);

    // 找到开启批量选择按钮
    const batchToggleBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="批量选择"]');
    expect(batchToggleBtn).toBeDefined();

    // 点击开启批量选择
    await act(async () => {
      batchToggleBtn!.click();
    });

    // 此时出现批量操作条，已选 0 项
    expect(document.body.textContent).toContain('已选 0 项');

    // 找到项目组头的选择圆圈
    const groupCheckbox = document.body.querySelector<HTMLButtonElement>('.group button[aria-checked]');
    expect(groupCheckbox).toBeDefined();
    expect(groupCheckbox?.getAttribute('aria-checked')).toBe('false');

    // 点击项目组头选择框进行全选
    await act(async () => {
      groupCheckbox!.click();
    });

    // 该项目下 2 个会话全选
    expect(document.body.textContent).toContain('已选 2 项');
    expect(groupCheckbox?.getAttribute('aria-checked')).toBe('true');

    // 找到批量删除按钮
    const batchDeleteBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('批量删除'),
    );
    expect(batchDeleteBtn).toBeDefined();

    // 点击批量删除打开二次确认弹窗
    await act(async () => {
      batchDeleteBtn!.click();
    });

    expect(document.body.textContent).toContain('永久删除选中的 2 个归档会话？');

    // 找到弹窗内的确认删除按钮
    const confirmDeleteBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.className.includes('bg-err') && btn.textContent?.includes('确认删除'),
    );
    expect(confirmDeleteBtn).toBeDefined();

    await act(async () => {
      confirmDeleteBtn!.click();
    });

    expect(deleteSessionSpy).toHaveBeenCalledWith('s-1');
    expect(deleteSessionSpy).toHaveBeenCalledWith('s-2');
  });

  it('clear-all: confirm modal, live progress, stop keeps the remaining sessions', async () => {
    const pending: Array<() => void> = [];
    const deleteSessionSpy = vi.fn().mockImplementation(async (id: string) => {
      // 挂起第一条：模拟删除在途，由测试决定何时放行。
      await new Promise<void>((resolve) => {
        pending.push(() => {
          useChatStore.setState((s) => ({ sessions: s.sessions.filter((m) => m.id !== id) }));
          resolve();
        });
      });
    });
    useChatStore.setState({ deleteSession: deleteSessionSpy });

    await mount(<ArchivedView />);

    const findButton = (pred: (b: HTMLButtonElement) => boolean): HTMLButtonElement | undefined =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(pred);

    // 批量高危操作必须过确认面（不再靠按钮二段武装直接开跑）。
    const clearAllBtn = findButton((b) => b.textContent?.trim() === '清空全部');
    expect(clearAllBtn).toBeDefined();
    await act(async () => {
      clearAllBtn!.click();
    });
    expect(document.body.textContent).toContain('永久删除全部 2 个归档会话？');
    expect(document.body.textContent).toContain('删除过程中可随时点「停止」');

    const confirmBtn = findButton((b) => b.className.includes('bg-err') && !!b.textContent?.includes('确认删除'));
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });

    // 进度可见，且只有第一条在途。
    expect(document.body.textContent).toContain('正在删除 0/2');
    expect(deleteSessionSpy).toHaveBeenCalledTimes(1);

    // 中止：在途那条自然收尾，剩余会话不再删除。
    const stopBtn = findButton((b) => b.textContent === '停止');
    expect(stopBtn).toBeDefined();
    await act(async () => {
      stopBtn!.click();
    });
    await act(async () => {
      pending.shift()!();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(deleteSessionSpy).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().sessions.map((s) => s.id)).toEqual(['s-2']);
    expect(document.body.textContent).toContain('已中止：已删除 1 条，保留 1 条');
  });

  it('clear-all: re-checks live state and skips sessions restored mid-run', async () => {
    const pending: Array<() => void> = [];
    const deleteSessionSpy = vi.fn().mockImplementation(async (id: string) => {
      await new Promise<void>((resolve) => {
        pending.push(() => {
          useChatStore.setState((s) => ({ sessions: s.sessions.filter((m) => m.id !== id) }));
          resolve();
        });
      });
    });
    useChatStore.setState({ deleteSession: deleteSessionSpy });

    await mount(<ArchivedView />);

    const findButton = (pred: (b: HTMLButtonElement) => boolean): HTMLButtonElement | undefined =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(pred);

    await act(async () => {
      findButton((b) => b.textContent?.trim() === '清空全部')!.click();
    });
    await act(async () => {
      findButton((b) => b.className.includes('bg-err') && !!b.textContent?.includes('确认删除'))!.click();
    });

    // 第一条在途时，另一端把 s-2 还原：它必须逃过这次清空。
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === 's-2' ? { ...m, archived: false } : m)),
      }));
    });
    await act(async () => {
      pending.shift()!();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(deleteSessionSpy).toHaveBeenCalledTimes(1);
    expect(deleteSessionSpy).toHaveBeenCalledWith('s-1');
    expect(useChatStore.getState().sessions.map((s) => s.id)).toEqual(['s-2']);
  });

  it('locks restore/delete entries while a delete flow is in flight', async () => {
    const pending: Array<() => void> = [];
    const deleteSessionSpy = vi.fn().mockImplementation(async () => {
      await new Promise<void>((resolve) => pending.push(resolve));
    });
    const archiveSessionSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ deleteSession: deleteSessionSpy, archiveSession: archiveSessionSpy });

    await mount(<ArchivedView />);

    const findButton = (pred: (b: HTMLButtonElement) => boolean): HTMLButtonElement | undefined =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(pred);

    await act(async () => {
      findButton((b) => b.textContent?.trim() === '清空全部')!.click();
    });
    await act(async () => {
      findButton((b) => b.className.includes('bg-err') && !!b.textContent?.includes('确认删除'))!.click();
    });

    // 行内「还原 / 删除」全部锁定：点击不产生任何写操作。
    const row = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
    const rowButtons = [...row.querySelectorAll<HTMLButtonElement>('button')];
    const [restoreBtn, deleteBtn] = rowButtons;
    expect(restoreBtn?.disabled).toBe(true);
    expect(deleteBtn?.disabled).toBe(true);
    await act(async () => {
      restoreBtn!.click();
      deleteBtn!.click();
    });
    expect(archiveSessionSpy).not.toHaveBeenCalled();

    // 工具入口（批量选择 / 按天清理）同样锁定。
    expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="批量选择"]')!.disabled).toBe(true);

    // 收尾：停止 + 放行在途删除，避免流程悬挂到下一个用例。
    await act(async () => {
      findButton((b) => b.textContent === '停止')!.click();
    });
    await act(async () => {
      pending.shift()!();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(deleteSessionSpy).toHaveBeenCalledTimes(1);
  });
});
