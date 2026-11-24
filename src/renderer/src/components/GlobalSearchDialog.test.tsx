// @vitest-environment jsdom
/**
 * GlobalSearchDialog 契约与交互测试：
 * 1. 挂载与空查询状态：展示最近活跃会话；
 * 2. 搜索与聚合：多条匹配项正确按会话聚合，消除会话重复刷屏；
 * 3. 键盘交互：ArrowDown 移动光标，Enter 触发跳转到对应会话与消息；
 * 4. 分类筛选：Tab 或点击可在全部/仅标题/仅消息间切换；
 * 5. 分组折叠：标题头部可折叠该会话命中列表，键盘序列同步收缩（见文末 describe）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import GlobalSearchDialog from './GlobalSearchDialog';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  // DialogFrame 经 OverlaySurface window 模式 portal 到 document.body：
  // 查询根返回 body（容器本身为空壳），否则所有查询都会落空。
  return { container: document.body as HTMLDivElement, root };
}

function typeInput(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const mockSessions: SessionMeta[] = [
  {
    id: 's-1',
    engine: 'kimi',
    title: '优化搜索组件样式',
    createdAt: Date.now() - 100_000,
    updatedAt: Date.now() - 20_000,
    status: 'idle',
    cwd: 'D:/work/cyberslots',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
  },
  {
    id: 's-2',
    engine: 'codex',
    title: '重构侧栏导航面板',
    createdAt: Date.now() - 200_000,
    updatedAt: Date.now() - 50_000,
    status: 'idle',
    cwd: 'D:/work/cyberslots',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.setState({
    sessions: mockSessions,
    activeSessionId: null,
    searchHighlight: null,
  });

  // Mock window.cyberslots
  window.cyberslots = {
    ...window.cyberslots,
    sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    // hydrateSession 先补拉影子 git 判拒（工作区级只读状态），缺了会中断整条水合。
    sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    sessionSearch: vi.fn().mockImplementation(async ({ query }: { query: string }): Promise<SearchHit[]> => {
      if (query === '搜索') {
        return [
          { sessionId: 's-1', kind: 'title', snippet: '优化搜索组件样式' },
          { sessionId: 's-1', kind: 'content', messageId: 'm-1', snippet: '搜索结果需要按会话聚合呈现', msgKind: 'user' },
          { sessionId: 's-1', kind: 'content', messageId: 'm-2', snippet: 'AI 回复：已完成搜索框重构', msgKind: 'text' },
          { sessionId: 's-2', kind: 'content', messageId: 'm-3', snippet: '在侧栏中支持搜索快捷键', msgKind: 'text' },
        ];
      }
      if (query === '快捷键') {
        return [
          { sessionId: 's-2', kind: 'content', messageId: 'm-3', snippet: '在侧栏中支持搜索快捷键', msgKind: 'text' },
          { sessionId: 's-2', kind: 'content', messageId: 'm-4', snippet: '快捷键可在输入框内触发', msgKind: 'text' },
          { sessionId: 's-2', kind: 'content', messageId: 'm-5', snippet: '快捷键提示面板悬停可见', msgKind: 'text' },
        ];
      }
      if (query === '标题') {
        return [{ sessionId: 's-1', kind: 'title', snippet: '优化搜索组件样式' }];
      }
      if (query === '多标题') {
        return [
          { sessionId: 's-1', kind: 'title', snippet: '优化搜索组件样式' },
          { sessionId: 's-1', kind: 'content', messageId: 'm-1', snippet: '多标题正文命中', msgKind: 'user' },
          { sessionId: 's-2', kind: 'title', snippet: '重构侧栏导航面板' },
        ];
      }
      if (query === '空结果') {
        return [];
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
  vi.useRealTimers();
});

describe('GlobalSearchDialog', () => {
  it('renders recent sessions when query is empty', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);

    // 默认空状态显示最近活跃对话
    expect(container.textContent).toContain('优化搜索组件样式');
    expect(container.textContent).toContain('重构侧栏导航面板');
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('aggregates search hits by session and eliminates duplicate session titles', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    // 输入搜索词：打字零请求（提交前不发起任何检索）
    await act(async () => {
      typeInput(input, '搜索');
    });
    expect(window.cyberslots.sessionSearch).not.toHaveBeenCalled();

    // 回车提交后才检索
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });

    // 两个会话聚合为两张卡片
    expect(container.textContent).toContain('优化搜索组件样式');
    expect(container.textContent).toContain('重构侧栏导航面板');
    // s-1 有 3 处匹配
    expect(container.textContent).toContain('3 处匹配');
    // s-2 有 1 处匹配
    expect(container.textContent).toContain('1 处匹配');
    // 底部状态行汇总
    expect(container.textContent).toContain('找到 2 个对话，共 4 处匹配');
    // 呈现提问与回复标签
    expect(container.textContent).toContain('提问');
    expect(container.textContent).toContain('回复');
  });

  it('navigates with ArrowDown and selects hit with Enter', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(0);
    });

    // 回车提交后检索，结果到达
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });

    // 分组头部（0）与标题命中（1）之后，s-1 的第一条正文匹配 m-1 落在索引 2
    const hitBtn = container.querySelector('[data-hit-index="2"]') as HTMLButtonElement;
    expect(hitBtn).not.toBeNull();
    await act(async () => {
      hitBtn.click();
    });
    // 验证状态变更与高亮跳转
    expect(useChatStore.getState().activeSessionId).toBe('s-1');
    const highlight = useChatStore.getState().searchHighlight;
    expect(highlight).not.toBeNull();
    expect(highlight?.sessionId).toBe('s-1');
    expect(highlight?.messageId).toBe('m-1');
    expect(onClose).toHaveBeenCalled();
  });

  it('filters between all, titles, and messages with Tab key', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    // 回车提交检索：结果到达后才能验证过滤
    await act(async () => {
      typeInput(input, '搜索');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });

    // 按 Tab 切换到 "仅标题"
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });

    // 仅标题模式下只有 s-1 命中了标题，s-2 不应该显示；无重复标题匹配行、无处匹配角标、底部显示对话总数
    expect(container.textContent).toContain('优化搜索组件样式');
    expect(container.textContent).not.toContain('重构侧栏导航面板');
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('处匹配');
    expect(container.textContent).toContain('找到 1 个对话');

    // 再次按 Tab 切换到 "仅消息"
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });

    // 此时 s-1 和 s-2 都有消息命中，但标题匹配标签不显示，s-1 分组角标仅统计 2 条消息命中
    expect(container.textContent).toContain('重构侧栏导航面板');
    expect(container.textContent).not.toContain('标题匹配');
    const s1Header = container.querySelector('[data-hit-index="0"]')!;
    expect(s1Header.textContent).toContain('2 处匹配');
    expect(s1Header.textContent).not.toContain('3 处匹配');
    expect(container.textContent).toContain('找到 2 个对话，共 3 处匹配');

    // 点击筛选标签直接切换过滤模式
    const titlesBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅标题'),
    )!;
    await act(async () => {
      titlesBtn.click();
    });
    expect(container.textContent).not.toContain('重构侧栏导航面板');
    expect(container.textContent).toContain('找到 1 个对话');
  });

  it('renders body-column width (780px) with an X close button and never grows an in-input clear button', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    // 1. 验证宽度与正文列对齐（COLUMN_DIALOG_WIDTH = w-[780px]，≥ 正文 768px 容器）
    const dialogFrame = container.querySelector('[role="dialog"]') ?? container.firstElementChild;
    expect(dialogFrame?.className).toContain('w-[780px]');

    // 2. 空查询：关闭控件是右上角 X 图标按钮（不再渲染 Esc 键帽文字）
    const closeBtn = container.querySelector('button[aria-label="退出"]') as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    expect(closeBtn.textContent).toBe('');
    expect(closeBtn.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('button[aria-label="清空"]')).toBeNull();

    // 点击 X 触发关闭
    await act(async () => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 3. 键入内容后输入框内不得再浮现任何一键清空控件（清空只走键盘全选删除）；
    //    打字零请求，无需提交检索
    await act(async () => {
      typeInput(input, '搜索');
    });
    expect(input.value).toBe('搜索');
    expect(container.querySelector('button[aria-label="清空"]')).toBeNull();
    // 顶部搜索行只剩「关闭」一个按钮：输入框右侧不得再挂任何清空控件
    const headerRow = input.parentElement!;
    const headerButtons = [...headerRow.querySelectorAll('button')];
    expect(headerButtons).toHaveLength(1);
    expect(headerButtons[0]!.getAttribute('aria-label')).toBe('退出');
  });

  it('closes on Escape even while the input holds text (no clear-first ladder)', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    // 打字零请求：只更新输入框现值，无需提交检索
    await act(async () => {
      typeInput(input, '搜索');
    });
    expect(input.value).toBe('搜索');

    // DialogFrame 在 document 捕获阶段接管 Escape：有内容也直接关闭，绝不先清空内容
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('搜索');
  });
});

/**
 * 分组折叠契约：
 * 1. 命中分组默认展开，点击标题头部折叠/展开，角标在折叠态仍可见；
 * 2. 分组头部恒为该分组首个可导航项，折叠后只保留头部；
 * 3. Enter 落在分组头部时只切换折叠，不导航、不关弹窗；
 * 4. 折叠分组内的命中不参与键盘序列，搜索词变化时折叠态清空。
 */
describe('GlobalSearchDialog group collapse', () => {
  async function setupSearch(query = '搜索'): Promise<{
    container: HTMLDivElement;
    root: Root;
    input: HTMLInputElement;
    onClose: Mock;
    pressKey: (key: string) => Promise<void>;
  }> {
    const onClose = vi.fn();
    const { container, root } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;
    await act(async () => {
      typeInput(input, query);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const pressKey = async (key: string): Promise<void> => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
    };
    return { container, root, input, onClose, pressKey };
  }

  function headerAt(container: HTMLElement, index: number): HTMLButtonElement {
    const el = container.querySelector(`[data-hit-index="${index}"]`);
    expect(el).not.toBeNull();
    return el as HTMLButtonElement;
  }

  /** 当前被游标选中的条目索引（默认落点 / 用户移动后的落点断言） */
  function selectedIndex(container: HTMLElement): number | null {
    const els = Array.from(container.querySelectorAll<HTMLElement>('[data-hit-index]'));
    const hit = els.find((el) => /(^|\s)bg-bg-hover(\s|$)/.test(el.className));
    return hit ? Number(hit.getAttribute('data-hit-index')) : null;
  }

  it('查看命中后重开恢复原搜索、折叠与游标，普通关闭仍清空', async () => {
    const { container, root, input, onClose, pressKey } = await setupSearch();
    await pressKey('ArrowUp');
    const resultList = container.querySelector<HTMLDivElement>('.scroll-quiet.min-h-0.flex-1.overflow-y-auto')!;
    resultList.scrollTop = 96;
    await act(async () => headerAt(container, 0).click());
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('[data-hit-index]')).find((el) => el.textContent?.includes('在侧栏中支持搜索快捷键'))!.click();
    });
    expect(useChatStore.getState().activeSessionId).toBe('s-2');
    await act(async () => root.render(<GlobalSearchDialog open={false} onClose={onClose} />));
    await act(async () => root.render(<GlobalSearchDialog open onClose={onClose} />));
    expect(input.value).toBe('搜索');
    expect(container.textContent).not.toContain('搜索结果需要按会话聚合呈现');
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('false');
    expect(selectedIndex(container)).toBe(0);
    expect(container.querySelector<HTMLDivElement>('.scroll-quiet.min-h-0.flex-1.overflow-y-auto')?.scrollTop).toBe(96);
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await act(async () => root.render(<GlobalSearchDialog open={false} onClose={onClose} />));
    await act(async () => root.render(<GlobalSearchDialog open onClose={onClose} />));
    expect(input.value).toBe('');
  });

  it('离开搜索来源会话后重开不复活旧结果', async () => {
    const { container, root, input, onClose } = await setupSearch();
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('[data-hit-index]')).find((el) => el.textContent?.includes('在侧栏中支持搜索快捷键'))!.click();
    });
    await act(async () => root.render(<GlobalSearchDialog open={false} onClose={onClose} />));
    await act(async () => useChatStore.setState({ activeSessionId: 's-1' }));
    await act(async () => root.render(<GlobalSearchDialog open onClose={onClose} />));
    expect(input.value).toBe('');
    expect(container.textContent).toContain('最近活跃对话');
  });

  it('expands hits by default and toggles a session group on header click', async () => {
    const { container } = await setupSearch();

    // 默认展开：s-1 的标题命中标签与正文命中行都可见
    expect(container.textContent).toContain('标题匹配');
    expect(container.textContent).toContain('搜索结果需要按会话聚合呈现');
    const header = headerAt(container, 0);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    // 头部不再渲染占空间的 `↵ 折叠此会话的匹配` / `↵ 打开对话` 文本，但保留读屏 aria-label
    expect(header.textContent).not.toContain('↵');
    expect(header.textContent).not.toContain('折叠此会话的匹配');
    expect(header.textContent).not.toContain('打开对话');
    // 头部 aria-label 保留会话标题上下文，读屏不丢所属会话
    expect(header.getAttribute('aria-label')).toContain('优化搜索组件样式');
    expect(header.getAttribute('aria-label')).toContain('折叠此会话的匹配');

    // 折叠：命中行整段隐藏，头部角标仍显示匹配数
    await act(async () => {
      header.click();
    });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.getAttribute('aria-label')).toContain('展开此会话的匹配');
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('搜索结果需要按会话聚合呈现');
    expect(container.textContent).not.toContain('AI 回复：已完成搜索框重构');
    expect(header.textContent).toContain('3 处匹配');
    // 其它会话分组不受影响
    expect(container.textContent).toContain('在侧栏中支持搜索快捷键');

    // 再次点击恢复展开
    await act(async () => {
      header.click();
    });
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('搜索结果需要按会话聚合呈现');
  });

  it('lands keyboard cursor on group headers and toggles with Enter without navigating', async () => {
    const { container, pressKey, onClose } = await setupSearch();
    const selectSession = vi.spyOn(useChatStore.getState(), 'selectSession');

    // ↓/↑ 都能落到分组头部：1（标题命中）向上回到 0（group s-1）
    // 默认落点在首条命中（1）：↑ 回到分组头部 0，说明游标能落到头部项
    expect(selectedIndex(container)).toBe(1);
    await pressKey('ArrowUp');
    expect(selectedIndex(container)).toBe(0);
    await pressKey('Enter');
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('false');
    await pressKey('Enter');
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('true');

    // 继续 ↓ 穿过 s-1 的命中行，落到 s-2 分组头部（索引 4）
    for (let i = 0; i < 4; i++) await pressKey('ArrowDown');
    const s2Header = headerAt(container, 4);
    expect(s2Header.getAttribute('aria-expanded')).toBe('true');

    await pressKey('Enter');
    expect(s2Header.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('在侧栏中支持搜索快捷键');
    expect(s2Header.textContent).toContain('1 处匹配');
    // Enter 只切换折叠：不选会话、不关弹窗、不写搜索高亮
    expect(selectSession).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(useChatStore.getState().searchHighlight).toBeNull();
    selectSession.mockRestore();
  });

  it('removes collapsed group hits from the keyboard sequence', async () => {
    const { container, pressKey } = await setupSearch();

    // 折叠 s-1：可导航序列收缩为 0=group s-1、1=group s-2、2=m-3
    await act(async () => {
      headerAt(container, 0).click();
    });
    expect(container.textContent).not.toContain('搜索结果需要按会话聚合呈现');
    expect(container.querySelectorAll('[data-hit-index]')).toHaveLength(3);
    expect(headerAt(container, 1).getAttribute('aria-expanded')).toBe('true');
    expect(headerAt(container, 2).textContent).toContain('在侧栏中支持搜索快捷键');

    // ↓ 从 s-1 头部落到 s-2 头部，Enter 直接折叠 s-2：游标完全跳过被隐藏的条目
    await pressKey('ArrowDown');
    await pressKey('Enter');
    expect(headerAt(container, 1).getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('[data-hit-index]')).toHaveLength(2);
    expect(container.textContent).not.toContain('在侧栏中支持搜索快捷键');
  });

  it('clears collapse state when the search term changes', async () => {
    const { container, input } = await setupSearch();

    await act(async () => {
      headerAt(container, 0).click();
    });
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('false');

    // 换成无结果搜索词再换回来（两次都回车提交）：折叠态随提交词变化清空，重新默认展开
    await act(async () => {
      typeInput(input, '搜索框');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      typeInput(input, '搜索');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('搜索结果需要按会话聚合呈现');
  });

  it('opens the first real hit with Enter by defaulting the cursor there', async () => {
    const { container, pressKey, onClose } = await setupSearch();
    const selectSession = vi.spyOn(useChatStore.getState(), 'selectSession');

    // 输入 → 结果到达：游标默认落在首个非分组项（s-1 标题命中），而非分组头部
    expect(selectedIndex(container)).toBe(1);
    expect(headerAt(container, 1).textContent).toContain('标题匹配');

    await pressKey('Enter');

    // 回车直达会话（旧版行为），而不是折叠首个分组
    expect(selectSession).toHaveBeenCalledWith('s-1');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('true');
    expect(useChatStore.getState().searchHighlight).toBeNull();
    selectSession.mockRestore();
  });

  it('keeps a user-moved cursor across a same-term result refresh', async () => {
    const { container, input, pressKey, onClose } = await setupSearch();
    const selectSession = vi.spyOn(useChatStore.getState(), 'selectSession');

    // 结果到达后游标在 1，用户主动 ↓ 到 2（第二条命中）
    expect(selectedIndex(container)).toBe(1);
    await pressKey('ArrowDown');
    expect(selectedIndex(container)).toBe(2);

    // 同词变体（尾部空格 trim 后词不变）：打字零请求、不触发重搜，
    // 游标保持用户落点
    await act(async () => {
      typeInput(input, '搜索 ');
    });
    expect(selectedIndex(container)).toBe(2);

    // 回车：词未变化不重新检索，直接直达用户选中的命中（m-1 正文）
    await pressKey('Enter');
    expect(selectSession).toHaveBeenCalledWith('s-1');
    expect(useChatStore.getState().searchHighlight?.messageId).toBe('m-1');
    expect(onClose).toHaveBeenCalledTimes(1);
    selectSession.mockRestore();
  });

  it('still auto-lands on the first hit when arrows move during searching', async () => {
    const { container, input, pressKey } = await setupSearch();
    expect(selectedIndex(container)).toBe(1);

    // 新词提交后卡在检索窗口内（挂起请求）：结果区显示 spinner，DOM 仍是旧列表
    let resolveSearch!: (hits: SearchHit[]) => void;
    (window.cyberslots.sessionSearch as unknown as Mock).mockImplementationOnce(
      () => new Promise<SearchHit[]>((resolve) => { resolveSearch = resolve; }),
    );
    await act(async () => {
      typeInput(input, '快捷键');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('正在全量检索');
    await pressKey('ArrowDown');
    await pressKey('ArrowDown');

    // 新结果到达（s-2 一个分组头 + 三条命中）：仍应落到首条命中索引 1，
    // 而不是停在检索窗内移动到的 2；消费掉落点标记会让此处断言失败
    await act(async () => {
      resolveSearch([
        { sessionId: 's-2', kind: 'content', messageId: 'm-3', snippet: '在侧栏中支持搜索快捷键', msgKind: 'text' },
        { sessionId: 's-2', kind: 'content', messageId: 'm-4', snippet: '快捷键可在输入框内触发', msgKind: 'text' },
        { sessionId: 's-2', kind: 'content', messageId: 'm-5', snippet: '快捷键提示面板悬停可见', msgKind: 'text' },
      ]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(selectedIndex(container)).toBe(1);
    expect(container.textContent).toContain('快捷键可在输入框内触发');
  });

  it('keeps the user-clicked header when the auto-landing flag is still armed', async () => {
    const { container, pressKey } = await setupSearch();

    // 折叠全部分组：可导航序列只剩两个分组头部
    await act(async () => {
      headerAt(container, 0).click();
    });
    await act(async () => {
      headerAt(container, 1).click();
    });
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('false');
    expect(headerAt(container, 1).getAttribute('aria-expanded')).toBe('false');

    // Tab 两次切到「仅消息」重新武装落点标记：两个分组仍为折叠态，
    // findIndex(非分组) < 0 → 落点 effect 早退，标记保持 armed
    await pressKey('Tab');
    await pressKey('Tab');
    expect(container.querySelectorAll('[data-hit-index]')).toHaveLength(2);
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('false');

    // 用户点击头部展开：必须停在用户点的头部上，不能被 armed 的落点抢到正文命中
    await act(async () => {
      headerAt(container, 0).click();
    });
    expect(headerAt(container, 0).getAttribute('aria-expanded')).toBe('true');
    expect(headerAt(container, 1).textContent).toContain('搜索结果需要按会话聚合呈现');
    expect(selectedIndex(container)).toBe(0);
  });

  it('opens a title-only group from its header instead of collapsing (keyboard)', async () => {
    const { container, pressKey, onClose } = await setupSearch('标题');
    const selectSession = vi.spyOn(useChatStore.getState(), 'selectSession');

    // 只有标题命中的分组不可折叠：头部无展开态属性，aria-label 是打开对话，但头部文本不再渲染 `↵ 打开对话`
    const header = headerAt(container, 0);
    expect(header.hasAttribute('aria-expanded')).toBe(false);
    expect(header.textContent).not.toContain('↵');
    expect(header.textContent).not.toContain('打开对话');
    expect(header.getAttribute('aria-label')).toContain('优化搜索组件样式');
    expect(header.getAttribute('aria-label')).toContain('打开对话');

    // 默认落点仍是标题命中行（1），↑ 走到头部后 Enter 直接打开会话
    expect(selectedIndex(container)).toBe(1);
    await pressKey('ArrowUp');
    expect(selectedIndex(container)).toBe(0);
    await pressKey('Enter');

    expect(selectSession).toHaveBeenCalledWith('s-1');
    expect(onClose).toHaveBeenCalledTimes(1);
    // 恒展开：头部未被折叠，标题命中行仍在
    expect(header.hasAttribute('aria-expanded')).toBe(false);
    expect(headerAt(container, 1).textContent).toContain('标题匹配');
    selectSession.mockRestore();
  });

  it('opens a title-only group from its header instead of collapsing (click)', async () => {
    const { container, onClose } = await setupSearch('标题');
    const selectSession = vi.spyOn(useChatStore.getState(), 'selectSession');

    await act(async () => {
      headerAt(container, 0).click();
    });

    expect(selectSession).toHaveBeenCalledWith('s-1');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(headerAt(container, 0).hasAttribute('aria-expanded')).toBe(false);
    expect(headerAt(container, 1).textContent).toContain('标题匹配');
    selectSession.mockRestore();
  });

  it('marks every group non-foldable under the titles-only filter', async () => {
    const { container, pressKey } = await setupSearch();

    await pressKey('Tab');

    // 仅标题过滤下为单层平铺行：每个命中会话仅 1 项，无标题匹配子行、无处匹配角标、无头部操作提示字样
    expect(container.querySelectorAll('[data-hit-index]')).toHaveLength(1);
    expect(selectedIndex(container)).toBe(0);
    const row = headerAt(container, 0);
    expect(row.hasAttribute('aria-expanded')).toBe(false);
    expect(row.getAttribute('aria-label')).toContain('打开对话');
    expect(row.textContent).not.toContain('↵');
    expect(row.textContent).not.toContain('展开此会话的匹配');
    expect(row.textContent).not.toContain('折叠此会话的匹配');
    expect(row.textContent).not.toContain('打开对话');
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('处匹配');
    expect(container.textContent).toContain('找到 1 个对话');
  });

  it('navigates 1-to-1 per session with arrows and opens directly on Enter in titles-only mode', async () => {
    const { container, pressKey, onClose } = await setupSearch('多标题');
    const selectSession = vi.spyOn(useChatStore.getState(), 'selectSession');

    await pressKey('Tab');

    expect(container.querySelectorAll('[data-hit-index]')).toHaveLength(2);
    expect(selectedIndex(container)).toBe(0);
    expect(container.textContent).toContain('找到 2 个对话');
    expect(container.textContent).not.toContain('标题匹配');
    expect(container.textContent).not.toContain('处匹配');

    await pressKey('ArrowDown');
    expect(selectedIndex(container)).toBe(1);
    await pressKey('ArrowUp');
    expect(selectedIndex(container)).toBe(0);
    await pressKey('ArrowDown');
    expect(selectedIndex(container)).toBe(1);

    await pressKey('Enter');
    expect(selectSession).toHaveBeenCalledWith('s-2');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().searchHighlight).toBeNull();
    selectSession.mockRestore();
  });

  it('drives loading, empty, and stale phases cleanly and hides tab counts during loading', async () => {
    const { container, input } = await setupSearch();

    // 脏态（结果阶段输入新词）：提示按 Enter 检索且结果区微暗
    await act(async () => {
      typeInput(input, '快捷键');
    });
    expect(container.textContent).toContain('按 Enter 检索');
    expect(container.querySelector('.opacity-55')).not.toBeNull();

    // 提交后进入 loading 态：隐藏旧结果、隐藏 tab 计数字标与脏态提示，仅展示居中加载状态
    let resolveSearch!: (hits: SearchHit[]) => void;
    (window.cyberslots.sessionSearch as unknown as Mock).mockImplementationOnce(
      () => new Promise<SearchHit[]>((resolve) => { resolveSearch = resolve; }),
    );
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('正在全量检索');
    expect(container.textContent).not.toContain('按 Enter 检索');
    expect(container.textContent).not.toContain('搜索结果需要按会话聚合呈现');
    expect(container.textContent).not.toContain('找到 2 个对话');
    const allTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('全部'),
    )!;
    expect(allTab.textContent).toBe('全部');

    // 返回空结果 -> empty 态
    await act(async () => {
      resolveSearch([]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain('未找到相关对话或消息');
    expect(container.textContent).toContain('找到 0 个对话，共 0 处匹配');
  });
});
