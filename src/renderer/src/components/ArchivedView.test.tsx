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
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { makeTestRaceViewModel } from '../../../../test/raceViewModelFixture';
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
    shellView: { kind: 'archived' },
    settings: { ...useChatStore.getState().settings!, workspaces: [] },
  });

  window.cyberslots = {
    ...window.cyberslots,
    sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    // hydrateSession 先补拉影子 git 判拒（工作区级只读状态），缺了会中断整条水合。
    sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    sessionSearch: vi.fn().mockImplementation(async ({ query }: { query: string }): Promise<SearchHit[]> => {
      // 'needle2'：换词用例的第二组结果集（验证会话行折叠态随搜索词重置）。
      if (query === 'needle2') {
        return [{ sessionId: 's-1', kind: 'content', messageId: 'm-9', snippet: '换词 needle2 命中', msgKind: 'text' }];
      }
      // 'titleonly'：只有标题命中的会话（无正文命中 → 折叠开关应退化为静态角标）。
      if (query === 'titleonly') {
        return [{ sessionId: 's-1', kind: 'title', snippet: 'A 归档会话 titleonly 标题' }];
      }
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
  useChatStore.setState({ sessions: [], shellView: null, activeSessionId: null, searchHighlight: null });
  useRaceStore.setState({ races: {}, activeRaceId: null });
  vi.useRealTimers();
});

describe('ArchivedView', () => {
  /** 排序下拉已从原生 <select> 换成主题化 <Select>（弹层是自绘 DOM）：
   *  驱动方式随之改为「点开 → 点选项」，断言口径（排序结果）完全不变。 */
  async function pickSort(value: string): Promise<void> {
    const trigger = document.body.querySelector<HTMLButtonElement>('button[role="combobox"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const option = document.body.querySelector(`[role="option"][data-value="${value}"]`);
    expect(option, `排序选项 ${value} 应存在于弹层`).not.toBeNull();
    await act(async () => {
      option!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  it('supports folder collapse and sorting', async () => {
    await mount(<ArchivedView />);

    const rows = () => [...document.body.querySelectorAll<HTMLElement>('[data-session-id]')];
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-1', 's-2']);

    // 标题 A→Z：顺序翻转。
    await pickSort('title-asc');
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-1', 's-2']);
    // 标题字符串 A/B 在默认下已经同序，换 Z→A 验证排序真正生效。
    await pickSort('title-desc');
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-2', 's-1']);

    // 最早归档/最早更新
    await pickSort('archived-asc');
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-2', 's-1']);

    // 切回最近归档
    await pickSort('archived-desc');
    expect(rows().map((el) => el.dataset.sessionId)).toEqual(['s-1', 's-2']);

    // 分组折叠按钮：按 ChevronRight 图标锚定 —— 页面里第一个 aria-expanded
    // 现在是排序下拉的触发钮（主题化 Select），不能再靠「第一个」取到分组头。
    const groupToggle = document.body.querySelector<HTMLButtonElement>(
      'button[aria-expanded] .lucide-chevron-right',
    )?.parentElement as HTMLButtonElement | null;
    expect(groupToggle).not.toBeNull();
    expect(groupToggle!.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      groupToggle!.click();
    });
    expect(groupToggle!.getAttribute('aria-expanded')).toBe('false');
    expect(document.body.querySelector('.group-collapse')?.className).not.toContain('expanded');
  });

  it('searches archived titles and messages, and opens a content hit with highlight', async () => {
    await mount(<ArchivedView />);
    const input = document.body.querySelector('input')!;

    await act(async () => {
      typeInput(input, 'needle');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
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

  it('关闭后重开恢复原搜索，不重复请求；范围对账失败仍保留结果', async () => {
    await mount(<ArchivedView />);
    const input = document.body.querySelector('input')!;
    await act(async () => {
      typeInput(input, 'needle');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const search = window.cyberslots.sessionSearch as unknown as Mock;
    const calls = search.mock.calls.length;
    await act(async () => useChatStore.setState({ shellView: null }));
    await act(async () => useChatStore.setState({ shellView: { kind: 'archived' } }));
    expect(document.body.querySelector('input')?.value).toBe('needle');
    expect(document.body.textContent).toContain('正文命中 needle 的上下文');
    expect(search).toHaveBeenCalledTimes(calls);
    await act(async () => useChatStore.setState({ shellView: null }));
    search.mockRejectedValueOnce(new Error('offline'));
    const extra = { ...useChatStore.getState().sessions[0]!, id: 's-offline-extra' };
    await act(async () => useChatStore.setState({ sessions: [...useChatStore.getState().sessions, extra] }));
    expect(search).toHaveBeenCalledTimes(calls);
    await act(async () => useChatStore.setState({ shellView: { kind: 'archived' } }));
    expect(search).toHaveBeenCalledTimes(calls + 1);
    expect(document.body.textContent).toContain('正文命中 needle 的上下文');
  });

  it('collapses a session hit list from the match-count toggle without opening the session', async () => {
    // 折叠开关是独立小按钮：点它不得冒泡成「打开会话 / 切换选中」。
    const selectSessionSpy = vi.spyOn(useChatStore.getState(), 'selectSession');
    const markRead = window.cyberslots.sessionMarkRead as unknown as Mock;
    try {
      await mount(<ArchivedView />);
      const input = document.body.querySelector('input')!;

      await act(async () => {
        typeInput(input, 'needle');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });

      const row = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
      // 命中条目挂在会话行所在的外层容器里（行内只有会话行本体 + 折叠开关）。
      const scope = row.parentElement as HTMLElement;
      const toggle = row.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
      expect(toggle).toBeDefined();

      // 默认展开：匹配数可见（开关主体），标题命中 + 正文命中条目都渲染。
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      // 读屏上下文：aria-label 带会话标题（不断言翻译串本体）。
      const expandLabel = toggle.getAttribute('aria-label')!;
      expect(expandLabel).toContain(mockSessions[0]!.title);
      expect(toggle.textContent).toContain('2');
      expect(scope.textContent).toContain('标题匹配');
      expect(scope.textContent).toContain('正文命中 needle 的上下文');

      await act(async () => {
        toggle.click();
      });

      // 折叠：命中条目整体隐藏，匹配数仍可见（折叠态也知道「N 处匹配」）。
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      const collapseLabel = toggle.getAttribute('aria-label')!;
      expect(collapseLabel).toContain(mockSessions[0]!.title);
      expect(collapseLabel).not.toBe(expandLabel);
      expect(toggle.textContent).toContain('2');
      expect(scope.textContent).not.toContain('标题匹配');
      expect(scope.textContent).not.toContain('正文命中 needle 的上下文');
      // 折叠只作用于本会话：其它会话的命中条目不受影响。
      expect(document.body.textContent).toContain('另一条 needle');
      // 未触发行点击副作用（不打开会话：不选中、不标已读）。
      expect(selectSessionSpy).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();
      expect(useChatStore.getState().activeSessionId).toBeNull();

      // 再点一次恢复展开。
      await act(async () => {
        toggle.click();
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(toggle.getAttribute('aria-label')).toBe(expandLabel);
      expect(scope.textContent).toContain('正文命中 needle 的上下文');

      // 只追加尾随空格：trim 后仍是同一搜索词 → 折叠态保留（与另两端同口径）。
      await act(async () => {
        toggle.click();
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        typeInput(input, 'needle ');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(scope.textContent).not.toContain('正文命中 needle 的上下文');

      // 换真·新搜索词 → 折叠态重置为展开，新结果集不会被残留的隐藏态吞掉。
      await act(async () => {
        typeInput(input, 'needle2');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      const rowAfter = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
      const scopeAfter = rowAfter.parentElement as HTMLElement;
      const toggleAfter = rowAfter.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
      expect(toggleAfter.getAttribute('aria-expanded')).toBe('true');
      expect(scopeAfter.textContent).toContain('换词 needle2 命中');
      expect(selectSessionSpy).not.toHaveBeenCalled();
    } finally {
      selectSessionSpy.mockRestore();
    }
  });

  it('degrades to a static match badge when only the title matches', async () => {
    const selectSessionSpy = vi.spyOn(useChatStore.getState(), 'selectSession');
    try {
      await mount(<ArchivedView />);
      const input = document.body.querySelector('input')!;

      await act(async () => {
        typeInput(input, 'titleonly');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });

      const row = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
      const scope = row.parentElement as HTMLElement;
      // 只有标题命中 → 没有可收起的正文行：不渲染折叠开关（无 aria-expanded 按钮）。
      expect(row.querySelector('button[aria-expanded]')).toBeNull();
      // 命中数退化为静态角标，仍然可见。
      const badge = [...row.querySelectorAll<HTMLSpanElement>('span')].find(
        (el) => el.className.includes('rounded-full') && el.textContent?.trim() === '1 处匹配',
      );
      expect(badge).toBeDefined();

      // 「仅标题」模式下不存在正文命中 → 单行平铺展示，隐藏「标题匹配」子行与计数角标。
      const modeBtn = (label: string): HTMLButtonElement | undefined =>
        [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          (b.textContent ?? '').trim().startsWith(label),
        );
      await act(async () => {
        modeBtn('仅标题')!.click();
      });
      const titlesRow = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
      expect(document.body.querySelector('[data-session-id] button[aria-expanded]')).toBeNull();
      expect(titlesRow.textContent).not.toContain('标题匹配');
      expect(titlesRow.textContent).not.toContain('处匹配');
      await act(async () => {
        modeBtn('全部')!.click();
      });

      // 「标题匹配」行仍在，点击它照常直达会话（并关闭归档弹窗）。
      const titleHitRow = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('标题匹配'),
      );
      expect(titleHitRow).toBeDefined();
      await act(async () => {
        titleHitRow!.click();
      });
      expect(selectSessionSpy).toHaveBeenCalledWith('s-1');
      expect(useChatStore.getState().activeSessionId).toBe('s-1');
      expect(useChatStore.getState().shellView).toBeNull();

      // 会话行头部点击仍是「打开会话」：非折叠行点击头部直达打开，不动既有交互。
      await act(async () => {
        useChatStore.setState({ shellView: { kind: 'archived' }, activeSessionId: null });
      });
      const rowAgain = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
      const headerBtn = rowAgain.querySelector<HTMLButtonElement>('button')!;
      await act(async () => {
        headerBtn.click();
      });
      expect(useChatStore.getState().activeSessionId).toBe('s-1');
    } finally {
      selectSessionSpy.mockRestore();
    }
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

  it('dsh 引擎归档会话在列表定宽徽标中展示短名 DSH', async () => {
    useChatStore.setState({
      sessions: [baseSession({ id: 's-dsh', engine: 'dsh', title: 'DSH 会话' })],
    });
    await mount(<ArchivedView />);
    const badge = document.body.querySelector<HTMLElement>('[data-session-id="s-dsh"] .w-\\[74px\\]');
    expect(badge?.textContent?.trim()).toBe('DSH');
  });

  it('ranks workspaces, projects, and chats equally by sort order instead of pinning static workspaces first', async () => {
    const now = Date.now();
    const DAY = 86_400_000;
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [
          // 静态配置里 ws-old 在前、ws-mid 在后 —— 验证组序不再被静态配置顺序锁死
          { id: 'ws-old', name: 'slots + toolkit', folders: ['/repo/slots', '/repo/toolkit'], createdAt: 1 },
          { id: 'ws-mid', name: 'slots + kimi-code', folders: ['/repo/slots', '/repo/kimi'], createdAt: 2 },
        ],
      },
      sessions: [
        baseSession({
          id: 's-ws-old',
          title: '旧工作区会话',
          chatMode: 'work',
          cwd: '/repo/slots',
          workspaceId: 'ws-old',
          updatedAt: now - 22 * DAY,
          archivedAt: now - 22 * DAY,
        }),
        baseSession({
          id: 's-ws-mid',
          title: '近一周工作区会话',
          chatMode: 'work',
          cwd: '/repo/slots',
          workspaceId: 'ws-mid',
          updatedAt: now - 7 * DAY,
          archivedAt: now - 7 * DAY,
        }),
        baseSession({
          id: 's-proj-recent',
          title: '刚归档的项目会话',
          chatMode: 'work',
          cwd: '/repo/cyberslots',
          updatedAt: now - 10 * DAY,
          archivedAt: now - 3_600_000, // 1h 前归档（updatedAt 是 10d 前）
        }),
        baseSession({
          id: 's-proj-older',
          title: '同项目更早归档会话',
          chatMode: 'work',
          cwd: '/repo/cyberslots',
          updatedAt: now - 15 * DAY,
          archivedAt: now - 15 * DAY,
        }),
        baseSession({
          id: 's-chat-mid',
          title: '两天前归档的聊天',
          chatMode: 'chat',
          cwd: '/tmp/scratch/uuid-secret',
          updatedAt: now - 2 * DAY,
          archivedAt: now - 2 * DAY,
        }),
      ],
    });

    await mount(<ArchivedView />);

    const groupLabels = (): string[] =>
      [...document.body.querySelectorAll<HTMLButtonElement>('.group button[aria-expanded]')].map(
        (btn) => btn.querySelector('span.truncate')?.textContent ?? '',
      );
    const rowIds = (): string[] =>
      [...document.body.querySelectorAll<HTMLElement>('[data-session-id]')].map((el) => el.dataset.sessionId!);

    // 默认「最近归档」分组模式：1h 前的 cyberslots 项目组排第一，随后 2d Chats → 7d ws-mid → 22d ws-old
    expect(groupLabels()).toEqual(['cyberslots', 'Chats', 'slots + kimi-code', 'slots + toolkit']);
    expect(rowIds()).toEqual(['s-proj-recent', 's-proj-older', 's-chat-mid', 's-ws-mid', 's-ws-old']);

    // 排序下拉框只渲染一个下拉箭头（消除外层遗留的第二枚 ChevronDown）
    const sortCombo = document.body.querySelector<HTMLButtonElement>('button[role="combobox"]')!;
    expect(sortCombo.parentElement?.querySelectorAll('.lucide-chevron-down').length).toBe(1);

    // 标题正序 / 倒序：组间也同步按组名排序
    await pickSort('title-asc');
    expect(groupLabels()).toEqual(['Chats', 'cyberslots', 'slots + kimi-code', 'slots + toolkit']);
    await pickSort('title-desc');
    expect(groupLabels()).toEqual(['slots + toolkit', 'slots + kimi-code', 'cyberslots', 'Chats']);

    // 切回「最近归档」并切换到「平铺」视图：取消分组聚拢，严格按全局归档时间顺排，且展示归属徽标（不泄露 scratch 路径）
    await pickSort('archived-desc');
    const flatBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((b) =>
      b.textContent?.includes('平铺'),
    )!;
    const groupedBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((b) =>
      b.textContent?.includes('分组'),
    )!;
    expect(groupedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(flatBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      flatBtn.click();
    });
    expect(flatBtn.getAttribute('aria-pressed')).toBe('true');
    // 平铺下 s-proj-older (15d) 不再粘在 s-proj-recent (1h) 后面，排在 2d 与 7d 之后
    expect(rowIds()).toEqual(['s-proj-recent', 's-chat-mid', 's-ws-mid', 's-proj-older', 's-ws-old']);
    // 平铺下无分组折叠头，也不展示「全部折叠」
    expect(document.body.querySelector('.group button[aria-expanded]')).toBeNull();
    expect(document.body.textContent).not.toContain('全部折叠');
    // 归属徽标准确且绝不暴露普通聊天的内部临时目录
    const chatBadge = document.body.querySelector('[data-session-id="s-chat-mid"] [data-position-badge="chat"]');
    expect(chatBadge?.textContent).toBe('Chats');
    expect(document.body.textContent).not.toContain('uuid-secret');
  });

  it('displays relative timestamp matching active sort basis and paginates large groups without shrinking group select-all', async () => {
    const now = Date.now();
    const DAY = 86_400_000;
    useChatStore.setState({
      sessions: [
        baseSession({
          id: 's-basis',
          title: '时间戳基准校验',
          createdAt: now - 25 * DAY,
          updatedAt: now - 8 * DAY,
          archivedAt: now - 2 * 3_600_000, // 2h 前归档
        }),
      ],
    });

    await mount(<ArchivedView />);
    const rowText = () => document.body.querySelector<HTMLElement>('[data-session-id="s-basis"]')?.textContent ?? '';

    // 最近归档 → 显示 2h（而非旧 updatedAt 的 8d）
    expect(rowText()).toContain('2h');
    // 最近更新 → 显示 8d
    await pickSort('updated-desc');
    expect(rowText()).toContain('8d');
    // 最近创建 → 显示 25d
    await pickSort('created-desc');
    expect(rowText()).toContain('25d');

    // 大组渐进展开（60 条会话）：首屏只挂 50 行，但按组全选仍覆盖整组 60 条，点「展开剩余 10 条」补齐全部
    const many = Array.from({ length: 60 }, (_, i) =>
      baseSession({
        id: `m-${i}`,
        title: `批量归档 ${i}`,
        chatMode: 'work',
        cwd: '/repo/big',
        archivedAt: now - i * 1000,
      }),
    );
    await act(async () => {
      useChatStore.setState({ sessions: many });
    });
    expect(document.body.querySelectorAll('[data-session-id]').length).toBe(50);

    const batchToggleBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="批量选择"]')!;
    await act(async () => {
      batchToggleBtn.click();
    });
    const groupCheckbox = document.body.querySelector<HTMLButtonElement>('.group button[aria-checked]')!;
    await act(async () => {
      groupCheckbox.click();
    });
    expect(document.body.textContent).toContain('已选 60 项');

    const showMoreBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('展开剩余 10 条'),
    )!;
    expect(showMoreBtn).toBeDefined();
    await act(async () => {
      showMoreBtn.click();
    });
    expect(document.body.querySelectorAll('[data-session-id]').length).toBe(60);
  });

  it('filters results when clicking inline tabs and cycles filter mode via Tab key', async () => {
    await mount(<ArchivedView />);
    const input = document.body.querySelector('input')!;

    await act(async () => {
      typeInput(input, 'needle');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    const tabBtn = (label: string): HTMLButtonElement =>
      [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        (b.textContent ?? '').trim().startsWith(label),
      )!;

    // 全部模式：s-1 与 s-2 均可见，且全部标签处于激活态
    expect(tabBtn('全部').className).toContain('text-accent');
    expect(tabBtn('全部').textContent).toContain('3');
    expect(tabBtn('仅标题').textContent).toContain('1');
    expect(tabBtn('仅消息').textContent).toContain('2');
    expect(document.body.querySelector('[data-session-id="s-1"]')).not.toBeNull();
    expect(document.body.querySelector('[data-session-id="s-2"]')).not.toBeNull();

    // 点击「仅标题」：激活态切换，仅保留有标题命中的 s-1，无标题匹配子行与处匹配角标
    await act(async () => {
      tabBtn('仅标题').click();
    });
    expect(tabBtn('仅标题').className).toContain('text-accent');
    expect(tabBtn('全部').className).not.toContain('text-accent');
    expect(document.body.querySelector('[data-session-id="s-1"]')).not.toBeNull();
    expect(document.body.querySelector('[data-session-id="s-2"]')).toBeNull();
    const s1TitleRow = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
    expect(s1TitleRow.textContent).not.toContain('标题匹配');
    expect(s1TitleRow.textContent).not.toContain('处匹配');
    expect(s1TitleRow.querySelector('button[aria-expanded]')).toBeNull();

    // 「仅标题」卡片头部点击直接打开会话
    await act(async () => {
      s1TitleRow.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(useChatStore.getState().activeSessionId).toBe('s-1');
    expect(useChatStore.getState().shellView).toBeNull();

    // 重开后按 Tab 循环切换：仅标题 → 仅消息（输入法组合态下 Tab 不切换）
    await act(async () => {
      useChatStore.setState({ shellView: { kind: 'archived' }, activeSessionId: null });
    });
    const inputAfter = document.body.querySelector('input')!;
    await act(async () => {
      const composingEvt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true });
      Object.defineProperty(composingEvt, 'isComposing', { value: true });
      inputAfter.dispatchEvent(composingEvt);
    });
    expect(tabBtn('仅标题').className).toContain('text-accent');

    await act(async () => {
      inputAfter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(tabBtn('仅消息').className).toContain('text-accent');
    expect(document.body.querySelector('[data-session-id="s-1"]')).not.toBeNull();
    expect(document.body.querySelector('[data-session-id="s-2"]')).not.toBeNull();
    const s1MsgCard = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
    expect(s1MsgCard.textContent).toContain('1 处匹配');
    expect(s1MsgCard.textContent).not.toContain('标题匹配');
    expect(s1MsgCard.textContent).toContain('正文命中 needle 的上下文');

    // 再按 Tab 回到「全部」
    await act(async () => {
      inputAfter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(tabBtn('全部').className).toContain('text-accent');
    expect(document.body.querySelector('[data-session-id="s-1"]')?.textContent).toContain('标题匹配');
  });

  it('hides previous results during loading, renders a single loading indicator, and shows stale hint only outside loading', async () => {
    let resolveNext!: (hits: SearchHit[]) => void;
    const searchMock = window.cyberslots.sessionSearch as unknown as Mock;

    await mount(<ArchivedView />);
    const input = document.body.querySelector('input')!;

    await act(async () => {
      typeInput(input, 'needle');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(document.body.textContent).toContain('正文命中 needle 的上下文');

    // 输入未提交新词：出现脏态提示与 opacity-55 淡化
    await act(async () => {
      typeInput(input, 'needle2');
    });
    expect(document.body.textContent).toContain('按 Enter 检索');
    const listWrap = document.body.querySelector<HTMLElement>('.overflow-y-auto')!;
    expect(listWrap.className).toContain('opacity-55');

    // 提交新搜索且处于挂起态：隐藏旧结果与脏态提示/输入转圈/假 0 计数，仅渲染一处居中加载态
    searchMock.mockImplementationOnce(
      () =>
        new Promise<SearchHit[]>((resolve) => {
          resolveNext = resolve;
        }),
    );
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(document.body.textContent).not.toContain('正文命中 needle 的上下文');
    expect(document.body.textContent).not.toContain('按 Enter 检索');
    expect(listWrap.className).not.toContain('opacity-55');
    expect(document.body.textContent?.match(/正在检索归档会话…/g)).toHaveLength(1);
    expect(input.parentElement!.querySelector('svg:not(.lucide)')).toBeNull();
    const allTab = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').trim().startsWith('全部'),
    )!;
    expect(allTab.textContent?.trim()).toBe('全部');

    // 搜索完成：切回新结果
    await act(async () => {
      resolveNext([{ sessionId: 's-1', kind: 'content', messageId: 'm-9', snippet: '换词 needle2 命中', msgKind: 'text' }]);
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('换词 needle2 命中');
    expect(document.body.textContent).not.toContain('正在检索归档会话…');
  });

  it('uses compact card layout in search mode with hover-open action, flat position badge, and batch click selection', async () => {
    const archiveSessionSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ archiveSession: archiveSessionSpy });

    await mount(<ArchivedView />);
    const input = document.body.querySelector('input')!;

    await act(async () => {
      typeInput(input, 'needle');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    // 搜索态取消 74px 引擎文本栏与 ml-[94px] 左侧留白
    const s1Card = document.body.querySelector<HTMLElement>('[data-session-id="s-1"]')!;
    expect(s1Card.querySelector('.w-\\[74px\\]')).toBeNull();
    expect(s1Card.querySelector('.ml-\\[94px\\]')).toBeNull();
    expect(s1Card.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    // 切换到「平铺」视图：搜索卡片内联显示 positionBadge
    const flatBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].find((b) =>
      b.textContent?.includes('平铺'),
    )!;
    await act(async () => {
      flatBtn.click();
    });
    expect(document.body.querySelector('[data-session-id="s-1"] [data-position-badge="chat"]')).not.toBeNull();

    // 悬浮「打开查看」按钮直接打开可折叠会话，不改变折叠态；还原按钮仍可用
    const restoreBtn = document.body.querySelector<HTMLButtonElement>('[data-session-id="s-1"] button[aria-label="还原到侧栏"]')!;
    await act(async () => {
      restoreBtn.click();
    });
    expect(archiveSessionSpy).toHaveBeenCalledWith('s-1', false);

    const openActionBtn = document.body.querySelector<HTMLButtonElement>('[data-session-id="s-1"] button[aria-label="打开查看"]')!;
    expect(openActionBtn).not.toBeNull();
    await act(async () => {
      openActionBtn.click();
    });
    expect(useChatStore.getState().activeSessionId).toBe('s-1');
    expect(useChatStore.getState().shellView).toBeNull();

    // 批量模式：点击搜索卡片任意头部（包括全部与仅标题模式）仅切换勾选态，不折叠、不打开会话
    await act(async () => {
      useChatStore.setState({ shellView: { kind: 'archived' }, activeSessionId: null });
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('button[aria-label="批量选择"]')!.click();
    });
    const cardHeaderAll = document.body.querySelector<HTMLButtonElement>('[data-session-id="s-1"] button[aria-expanded]')!;
    await act(async () => {
      cardHeaderAll.click();
    });
    expect(document.body.textContent).toContain('已选 1 项');
    expect(cardHeaderAll.getAttribute('aria-expanded')).toBe('true');
    expect(useChatStore.getState().activeSessionId).toBeNull();

    const titlesTab = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').trim().startsWith('仅标题'),
    )!;
    await act(async () => {
      titlesTab.click();
    });
    const cardHeaderTitles = [...document.body.querySelectorAll<HTMLButtonElement>('[data-session-id="s-1"] button')].find(
      (b) => !b.hasAttribute('aria-checked'),
    )!;
    await act(async () => {
      cardHeaderTitles.click();
    });
    expect(document.body.textContent).toContain('已选 0 项');
    expect(useChatStore.getState().activeSessionId).toBeNull();
  });

  it('deletes host sessions with active/undelivered races: shows text-warn cascade notice and abort label', async () => {
    const activeRace = makeTestRaceViewModel({
      id: 'race-arch-active',
      parentSessionId: 's-1',
      stage: 'planning',
      roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
      sessions: { racerA: 'sa', racerB: 'sb' },
    });
    const haltedRace = makeTestRaceViewModel({
      id: 'race-arch-halted',
      parentSessionId: 's-1',
      stage: 'building',
      interrupted: true,
      roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
      sessions: { racerA: 'sa-h', racerB: 'sb-h', builder: 'sbld-h' },
    });
    const undeliveredRace = makeTestRaceViewModel(
      {
        id: 'race-arch-undeliv',
        parentSessionId: 's-2',
        stage: 'done',
        outcome: 'undelivered',
        delivered: false,
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
        sessions: { racerA: 'sa2', racerB: 'sb2' },
      },
      { outcomeKind: 'undelivered', needsAttention: true },
    );
    useRaceStore.setState({
      races: {
        [activeRace.id]: activeRace,
        [haltedRace.id]: haltedRace,
        [undeliveredRace.id]: undeliveredRace,
      },
    });

    await mount(<ArchivedView />);

    const clearAllBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('清空全部'),
    )!;
    await act(async () => {
      clearAllBtn.click();
    });
    expect(document.body.textContent).toContain('包含 1 场进行中和 2 场未完成的赛马');
    expect(document.body.textContent).toContain('中止并删除');
  });
});
