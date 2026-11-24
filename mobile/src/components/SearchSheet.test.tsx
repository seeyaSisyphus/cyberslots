/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchHit, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { SearchSheet } from './SearchSheet';
import { useSearchReturnStore } from '../services/searchReturn';
import { t, useI18nStore } from '../i18n';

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

/** 分组头部是唯一带 aria-expanded 的标题按钮，按标题文本定位（仅可折叠分组）。 */
function findGroupHeader(container: HTMLElement, title: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button[aria-expanded]')).find((b) =>
    b.textContent?.includes(title),
  ) as HTMLButtonElement | undefined;
}

/** 按 aria-label 前缀（会话标题 + 动作）定位分组头部，不依赖 aria-expanded 是否存在。 */
function findAnyGroupHeader(container: HTMLElement, title: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button[aria-label]')).find((b) =>
    (b.getAttribute('aria-label') || '').startsWith(title),
  ) as HTMLButtonElement | undefined;
}

function typeInput(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/** 按下任意键（options 可模拟 IME 组合态）：提交后检索为微任务异步，多轮冲刷至结果落定。 */
async function pressKey(input: HTMLInputElement, key: string, options?: { isComposing?: boolean }): Promise<void> {
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, isComposing: options?.isComposing ?? false }),
    );
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

/** 回车提交搜索词：无防抖定时器，一次检索请求在此结束前落定。 */
async function pressEnter(input: HTMLInputElement): Promise<void> {
  await pressKey(input, 'Enter');
}

const mockSessions: SessionSummary[] = [
  {
    id: 's-mobile-1',
    engine: 'kimi',
    title: '移动端搜索体验升级',
    cwd: '/work/cyberslots',
    status: 'idle',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now() - 30_000,
  },
  {
    id: 's-mobile-2',
    engine: 'codex',
    title: '重构通知中心气泡',
    cwd: '/work/cyberslots',
    status: 'idle',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now() - 60_000,
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  useSearchReturnStore.getState().set(null);
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    sessions: mockSessions,
    archivedSessions: [],
    connState: 'ready',
  });

  // vitest 4 起 `spyOn` 对已 mock 的方法恒定返回**同一实例**，且 `restoreAllMocks()`
  // 不再重置 automock 状态 —— 只靠 beforeEach 重挂 spyOn 会让 `client.call` 的
  // 调用记录跨用例累积（实测第 N 个用例读到 9/10/11/12 次调用，断言 0/1 次全假红）。
  // 契约 322：起跑前显式清除上一用例的调用历史（用 spyOn 返回值本体，避免首轮
  // 尚未 mock 时 `vi.mocked(...)` 无 mockClear 的时序坑）。
  const callSpy = vi.spyOn(client, 'call');
  callSpy.mockClear();
  callSpy.mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
    if (method === 'session.search') {
      const p = params as { query: string };
      if (p?.query === '搜索') {
        const hits: SearchHit[] = [
          { sessionId: 's-mobile-1', kind: 'title', snippet: '移动端搜索体验升级' },
          { sessionId: 's-mobile-1', kind: 'content', messageId: 'm-1', snippet: '移动端需要无硬线设计', msgKind: 'user' },
          { sessionId: 's-mobile-2', kind: 'content', messageId: 'm-2', snippet: '通知弹窗与搜索联动', msgKind: 'text' },
        ];
        return hits;
      }
      if (p?.query === '独占') {
        // 只有标题命中的会话：折叠无意义，头部应直接跳转对话
        const hits: SearchHit[] = [
          { sessionId: 's-mobile-3', kind: 'title', snippet: '标题独占命中的会话' },
        ];
        return hits;
      }
      if (p?.query === '通知') {
        // 供「折叠态随搜索词重置」用例使用：换词后仍命中 s-mobile-1
        const hits: SearchHit[] = [
          { sessionId: 's-mobile-1', kind: 'content', messageId: 'm-3', snippet: '通知与搜索联动', msgKind: 'text' },
        ];
        return hits;
      }
    }
    return [];
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('SearchSheet 移动端全局搜索抽屉', () => {
  it('空查询状态展示最近活跃会话', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );

    expect(container.textContent).toContain('移动端搜索体验升级');
    expect(container.textContent).toContain('重构通知中心气泡');
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('回车提交关键词触发 RPC session.search 并按会话聚合渲染', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    // 验证调用了 RPC session.search
    expect(client.call).toHaveBeenCalledWith('session.search', { query: '搜索', limit: 50 });

    // s-mobile-1 有 2 处匹配
    expect(container.textContent).toContain('2 处匹配');
    // s-mobile-2 有 1 处匹配
    expect(container.textContent).toContain('1 处匹配');
    // 角色胶囊
    expect(container.textContent).toContain('提问');
    expect(container.textContent).toContain('回复');
  });

  it('点击命中条目触发 onSelectSession 并关闭抽屉', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    // 点击 s-mobile-1 会话的卡片或子项
    const itemBtn = container.querySelector('button[type="button"]') as HTMLButtonElement;
    expect(itemBtn).not.toBeNull();

    // 找到包含内容摘要的按钮并点击
    const contentBtns = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('移动端需要无硬线设计'),
    );
    expect(contentBtns.length).toBeGreaterThan(0);

    await act(async () => {
      contentBtns[0]!.click();
    });

    expect(onSelect).toHaveBeenCalledWith('s-mobile-1', 'm-1');
    expect(onClose).toHaveBeenCalled();
  });

  it('搜索结果分组默认展开：命中行可见且 aria-expanded 为 true', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    const header = findGroupHeader(container, '移动端搜索体验升级')!;
    expect(header).toBeTruthy();
    expect(header.getAttribute('aria-expanded')).toBe('true');
    // 读屏可达：aria-label 覆盖会话上下文（标题），不再只有动作
    expect(header.getAttribute('aria-label')).toContain('移动端搜索体验升级');
    // 标题命中行与正文命中行都在
    expect(container.textContent).toContain('标题匹配');
    expect(container.textContent).toContain('移动端需要无硬线设计');
    expect(container.textContent).toContain('2 处匹配');
  });

  it('点击会话标题头部折叠该分组：命中行全部隐藏、角标仍可见，再点恢复展开且不跳转会话', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    await act(async () => {
      findGroupHeader(container, '移动端搜索体验升级')!.click();
    });

    // 头部专用于折叠，不再触发会话跳转
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const collapsedHeader = findGroupHeader(container, '移动端搜索体验升级')!;
    expect(collapsedHeader.getAttribute('aria-expanded')).toBe('false');
    expect(collapsedHeader.getAttribute('aria-label')).toContain('移动端搜索体验升级');
    // 标题命中行 + 正文命中行全部消失，但命中数角标仍可见
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('移动端需要无硬线设计');
    expect(container.textContent).toContain('2 处匹配');
    // 其它会话分组不受影响
    expect(container.textContent).toContain('通知弹窗与搜索联动');

    await act(async () => {
      findGroupHeader(container, '移动端搜索体验升级')!.click();
    });

    expect(findGroupHeader(container, '移动端搜索体验升级')!.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('标题匹配');
    expect(container.textContent).toContain('移动端需要无硬线设计');
  });

  it('折叠后修改搜索词再次命中同一会话：折叠态被重置为展开', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    await act(async () => {
      findGroupHeader(container, '移动端搜索体验升级')!.click();
    });
    expect(findGroupHeader(container, '移动端搜索体验升级')!.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      typeInput(input, '通知');
    });
    await pressEnter(input);

    // 新搜索词不继承旧折叠态：同一会话重新展开并展示命中行
    expect(findGroupHeader(container, '移动端搜索体验升级')!.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('通知与搜索联动');
  });


  it('只有标题命中的分组：头部不是折叠开关，点击头部与标题命中行都直达会话', async () => {
    const titleOnlySession: SessionSummary = {
      id: 's-mobile-3',
      engine: 'claude',
      title: '标题独占命中的会话',
      cwd: '/work/cyberslots',
      status: 'idle',
      chatMode: 'work',
      modelId: 'default',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      updatedAt: Date.now() - 10_000,
    };
    useRemoteStore.setState({ sessions: [...mockSessions, titleOnlySession], archivedSessions: [] });

    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '独占');
    });
    await pressEnter(input);

    const header = findAnyGroupHeader(container, '标题独占命中的会话')!;
    expect(header).toBeTruthy();
    // 不可折叠：不是可展开控件（无 aria-expanded），标签带会话语义 + 打开动作
    expect(header.hasAttribute('aria-expanded')).toBe(false);
    expect(header.getAttribute('aria-label')).toContain('标题独占命中的会话');
    expect(header.getAttribute('aria-label')).toContain('打开对话');
    // 不可折叠组永远按展开渲染：标题命中行可见
    expect(container.textContent).toContain('标题匹配');

    // 「标题匹配」行点击直达会话（这条语义必须保住）
    const titleRow = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('标题匹配'),
    )!;
    expect(titleRow).toBeTruthy();
    await act(async () => {
      titleRow.click();
    });
    // handlePick 显式下发 messageId（标题命中无 messageId，故为 undefined）
    expect(onSelect).toHaveBeenCalledWith('s-mobile-3', undefined);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 头部点击同样直达会话
    await act(async () => {
      header.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith('s-mobile-3', undefined);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('点击过滤标签可以在全部/仅标题/仅消息之间切换', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    // 找到 "仅标题" 按钮并点击
    const titleFilterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅标题'),
    );
    expect(titleFilterBtn).not.toBeUndefined();

    await act(async () => {
      titleFilterBtn!.click();
    });

    // 仅标题模式下只有 s-mobile-1 命中了标题，s-mobile-2 应当被过滤隐藏
    expect(container.textContent).toContain('移动端搜索体验升级');
    expect(container.textContent).not.toContain('重构通知中心气泡');
    // 仅标题模式为单层平铺圆角卡：无「标题匹配」子行、无「N 处匹配」角标、无折叠语义，点击卡片直接打开会话
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('处匹配');
    const titlesModeHeader = findAnyGroupHeader(container, '移动端搜索体验升级')!;
    expect(titlesModeHeader.className).toContain('rounded-2xl');
    expect(titlesModeHeader.hasAttribute('aria-expanded')).toBe(false);
    expect(titlesModeHeader.getAttribute('aria-label')).toContain('打开对话');

    await act(async () => {
      titlesModeHeader.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith('s-mobile-1', undefined);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 找到 "仅消息" 按钮并点击
    const msgFilterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅消息'),
    );
    expect(msgFilterBtn).not.toBeUndefined();

    await act(async () => {
      msgFilterBtn!.click();
    });

    // 此时两个会话都有消息命中，标题匹配标签不显示，且 s-mobile-1 仅统计正文命中数（1 处匹配）
    expect(container.textContent).toContain('重构通知中心气泡');
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).toContain('移动端需要无硬线设计');
    expect(container.textContent).not.toContain('2 处匹配');
    expect(container.textContent).toContain('1 处匹配');
  });

  it('archivedOnly 模式使用归档会话并携带 sessionIds 限定搜索范围，全模式均走 renderSession 包装', async () => {
    useRemoteStore.setState({ sessions: [], archivedSessions: mockSessions });
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet
        open
        onClose={onClose}
        onSelectSession={onSelect}
        archivedOnly
        renderSession={(sess, content) => (
          <div data-archived-wrap={sess.id}>{content}</div>
        )}
      />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);

    expect(client.call).toHaveBeenCalledWith('session.search', {
      query: '搜索',
      limit: 100,
      sessionIds: ['s-mobile-1', 's-mobile-2'],
    });
    // 空输入态最近列表与结果卡片都来自归档投影，且 all/titles/messages 三种过滤模式下都被 renderSession 包装。
    expect(container.textContent).toContain('移动端搜索体验升级');
    expect(container.textContent).toContain('重构通知中心气泡');
    expect(container.querySelector('[data-archived-wrap="s-mobile-1"]')).not.toBeNull();
    expect(container.querySelector('[data-archived-wrap="s-mobile-2"]')).not.toBeNull();

    const titleFilterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅标题'),
    )!;
    await act(async () => {
      titleFilterBtn.click();
    });
    expect(container.querySelector('[data-archived-wrap="s-mobile-1"]')).not.toBeNull();
    expect(container.querySelector('[data-archived-wrap="s-mobile-2"]')).toBeNull();
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('处匹配');

    const msgFilterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅消息'),
    )!;
    await act(async () => {
      msgFilterBtn.click();
    });
    expect(container.querySelector('[data-archived-wrap="s-mobile-1"]')).not.toBeNull();
    expect(container.querySelector('[data-archived-wrap="s-mobile-2"]')).not.toBeNull();
  });

  it('加载中阶段隐藏旧结果与计数角标，仅展示 loading 指示器', async () => {
    let resolveSearch!: (hits: SearchHit[]) => void;
    vi.spyOn(client, 'call').mockImplementation(
      async (method: string) => {
        if (method === 'session.search') {
          return new Promise<SearchHit[]>((resolve) => {
            resolveSearch = resolve;
          });
        }
        return [];
      },
    );

    const { container } = await mount(
      <SearchSheet open onClose={vi.fn()} onSelectSession={vi.fn()} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain(t('searchSearching'));
    expect(container.textContent).not.toContain(t('searchRecent'));
    const filterBtns = Array.from(container.querySelectorAll('button')).filter((b) =>
      ['全部', '仅标题', '仅消息'].some((label) => b.textContent?.includes(label)),
    );
    filterBtns.forEach((btn) => {
      expect(btn.querySelector('span.rounded-md')).toBeNull();
    });

    await act(async () => {
      resolveSearch([{ sessionId: 's-mobile-1', kind: 'title', snippet: '移动端搜索体验升级' }]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(container.textContent).not.toContain(t('searchSearching'));
    expect(container.textContent).toContain('移动端搜索体验升级');
  });

  it('过滤标签与计数字标严格遵循圆角规范（rounded-xl 与 rounded-md，严禁 rounded-full）', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const filterBtns = Array.from(container.querySelectorAll('button')).filter((b) =>
      ['全部', '仅标题', '仅消息'].some((t) => b.textContent?.includes(t)),
    );
    expect(filterBtns).toHaveLength(3);
    filterBtns.forEach((btn) => {
      expect(btn.className).toContain('rounded-xl');
      expect(btn.className).not.toContain('rounded-full');
    });
  });

  it('相对时间跟随 locale：zh 显示「刚刚」、en 显示 now（原硬编码中文的 i18n 修正）', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();

    useI18nStore.setState({ locale: 'zh' });
    const zh = await mount(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />);
    expect(zh.container.textContent).toContain('刚刚');

    await act(async () => {
      useI18nStore.setState({ locale: 'en' });
    });
    const en = await mount(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />);
    expect(en.container.textContent).toContain('now');
    expect(en.container.textContent).not.toContain('刚刚');
  });

  it('连续打字零请求：输入变化只更新视觉值，不发任何 session.search', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜');
      typeInput(input, '搜索');
      typeInput(input, '搜索体');
      typeInput(input, '搜索体验');
    });

    // 打字期间一条 RPC 都不发（旧防抖链路已删除）
    const searchCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search');
    expect(searchCalls).toHaveLength(0);
  });

  it('Enter 提交：恰好一次检索请求且参数为 trim 后的输入词', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '  搜索  ');
    });
    await pressEnter(input);

    const searchCalls = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search');
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]![1]).toEqual({ query: '搜索', limit: 50 });
    // 结果按已提交词聚合渲染
    expect(container.textContent).toContain('2 处匹配');

    // 词未再变化时重复回车：不重复发请求（intent 为 open，当前无选中项语义 → no-op）
    await pressEnter(input);
    expect(vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search')).toHaveLength(1);
  });

  it('IME 组合态回车让位输入法：不提交、不发请求', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressKey(input, 'Enter', { isComposing: true });

    expect(vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search')).toHaveLength(0);
    expect(container.textContent).not.toContain('2 处匹配');

    // 组合结束后的正常回车仍可提交
    await pressEnter(input);
    expect(container.textContent).toContain('2 处匹配');
  });

  it('提交后再打字进入脏态：结果变暗并显示按 Enter 搜索提示，点按卡片仍合法', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);
    expect(container.textContent).toContain('2 处匹配');
    expect(container.textContent).not.toContain(t('searchPressEnter'));

    // 已提交后再敲字：不触发新请求，结果区进入脏态
    await act(async () => {
      typeInput(input, '搜索体');
    });
    expect(vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search')).toHaveLength(1);
    expect(container.textContent).toContain(t('searchPressEnter'));
    // 旧结果仍在（按已提交词渲染），且未被 pointer-events-none 冻结
    const dimmed = Array.from(container.querySelectorAll('div')).find(
      (d) => d.className.includes('opacity-55') && d.textContent?.includes('2 处匹配'),
    );
    expect(dimmed).toBeTruthy();
    expect(dimmed!.className).not.toContain('pointer-events-none');
    // 列表未加 pointer-events-none，点按卡片仍直达会话
    const contentBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('移动端需要无硬线设计'),
    )!;
    await act(async () => {
      contentBtn.click();
    });
    expect(onSelect).toHaveBeenCalledWith('s-mobile-1', 'm-1');

    // 回车提交新词：脏态消失，提示隐藏
    await pressEnter(input);
    expect(container.textContent).not.toContain(t('searchPressEnter'));
  });

  it('命中后保留返场快照，重挂接管原历史帧并恢复结果、筛选与滚动', async () => {
    history.replaceState(null, '', '#home');
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const first = await mount(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />);
    const input = first.container.querySelector('input')!;
    await act(async () => typeInput(input, '搜索'));
    await pressEnter(input);
    const list = first.container.querySelector('.scroll-quiet.overflow-y-auto') as HTMLDivElement;
    list.scrollTop = 120;
    await act(async () => {
      findGroupHeader(first.container, '移动端搜索体验升级')!.click();
    });
    await act(async () => {
      Array.from(first.container.querySelectorAll('button')).find((b) => b.textContent?.includes('通知弹窗与搜索联动'))!.click();
      await Promise.resolve();
    });
    const saved = useSearchReturnStore.getState().snapshot!;
    expect(saved.originSessionId).toBe('s-mobile-2');
    expect(saved.committedQuery).toBe('搜索');
    expect(saved.scrollTop).toBe(120);
    expect(saved.collapsedGroups).toEqual(['s-mobile-1']);
    history.replaceState({ modal: 'mobile-search', entryKey: saved.entryKey }, '', '#home');
    await act(async () => first.root.unmount());
    const before = vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search').length;
    const restored = await mount(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />);
    expect(restored.container.querySelector('input')?.value).toBe('搜索');
    expect(restored.container.textContent).toContain('通知弹窗与搜索联动');
    expect(findGroupHeader(restored.container, '移动端搜索体验升级')?.getAttribute('aria-expanded')).toBe('false');
    expect((restored.container.querySelector('.scroll-quiet.overflow-y-auto') as HTMLDivElement).scrollTop).toBe(120);
    expect(vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search')).toHaveLength(before);
    await act(async () => restored.root.render(<SearchSheet open={false} onClose={onClose} onSelectSession={onSelect} />));
    await act(async () => restored.root.render(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />));
    const freshInput = restored.container.querySelector('input')!;
    expect(freshInput.value).toBe('');
    await act(async () => vi.advanceTimersByTime(150));
    expect(document.activeElement).toBe(freshInput);
  });

  it('恢复结果按当前搜索范围剔除已消失会话，计数同步收缩', async () => {
    const snapshot = {
      surface: 'mobile-home' as const,
      originSessionId: 's-mobile-1', entryKey: 'return-test', query: '搜索', committedQuery: '搜索',
      rawHits: [
        { sessionId: 's-mobile-1', kind: 'content' as const, messageId: 'm-1', snippet: '移动端需要无硬线设计' },
        { sessionId: 's-mobile-2', kind: 'content' as const, messageId: 'm-2', snippet: '通知弹窗与搜索联动' },
      ],
      filterMode: 'all' as const, collapsedGroups: [], scrollTop: 0,
    };
    useSearchReturnStore.getState().set(snapshot);
    useRemoteStore.setState({ sessions: [mockSessions[0]!] });
    history.replaceState({ modal: 'mobile-search', entryKey: 'return-test' }, '', '#home');
    const { container } = await mount(<SearchSheet open onClose={vi.fn()} onSelectSession={vi.fn()} />);
    expect(container.textContent).toContain('移动端需要无硬线设计');
    expect(container.textContent).not.toContain('通知弹窗与搜索联动');
    expect(container.textContent).toContain('1 处匹配');
    expect(container.textContent).not.toContain('2 处匹配');
  });

  it('清空输入立即复位：回到最近活跃列表，无需回车、不发请求', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
    });
    await pressEnter(input);
    expect(container.textContent).toContain('2 处匹配');

    await act(async () => {
      typeInput(input, '');
    });

    // 立即回到最近活跃列表态：结果与计数角标清除，最近列表可见
    expect(container.textContent).toContain('最近活跃对话');
    expect(container.textContent).not.toContain('2 处匹配');
    expect(container.textContent).not.toContain(t('searchPressEnter'));
    // 复位不产生任何检索请求
    expect(vi.mocked(client.call).mock.calls.filter((c) => c[0] === 'session.search')).toHaveLength(1);
  });
});
