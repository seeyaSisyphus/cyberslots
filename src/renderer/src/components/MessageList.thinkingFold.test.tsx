// @vitest-environment jsdom
/**
 * MessageList 思考展开状态跨越活动窗 ↔ 完成摘要边界的回归测试：
 * 用户手动展开一条已结束的 thinking 后，迟到的 thinking 流式开始→结束
 * 不应把用户展开的正文折回单行摘要。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { foldDefaults } from '@shared/transcriptFold';

import MessageList from './MessageList';
import { StreamFoldContext } from './stream/StreamFoldContext';
import { SubagentTranscriptBody } from './SubagentTranscript';
import { useStickToBottom } from '../hooks/useStickToBottom';

const mockChat = vi.hoisted(() => ({
  // 默认 idle：这些用例钉的是**完成态**摘要/折叠呈现，不能让「流尾驻留」把
  // 组永久展开。需要真实在途的用例在 describe 内切换成 running。
  sessions: [{ id: 's1', status: 'idle' as 'idle' | 'running' | 'awaiting' }],
  sending: {},
  dispatching: {},
  settings: {},
  // TurnStats（过程块展开后会真渲染）读取的目录快照：缺省给空表而不是 Proxy 的 {}。
  codexCatalog: [] as unknown[],
  ompCatalog: null,
  dshCatalog: null,
  opencodeCatalog: null,
  kimiModels: [] as unknown[],
  claudeModelLabels: null,
  efforts: {} as Record<string, string | undefined>,
  undoing: {},
  ui: {} as Record<
    string,
    { bgPending?: { alive: number; pending: number }; backgroundTasks?: { tasks: { id: string; status: string }[] } }
  >,
}));

const mockChatState = new Proxy(mockChat, {
  get(target, prop) {
    if (prop in target) return Reflect.get(target, prop);
    return {};
  },
});

vi.mock('../store/chatStore', () => {
  const useChatStore = (selector: (s: typeof mockChatState) => unknown): unknown => selector(mockChatState);
  useChatStore.getState = (): typeof mockChatState => mockChatState;
  return { useChatStore };
});

vi.mock('../store/raceStore', () => ({
  useRaceStore: (selector: (s: { races: Record<string, never>; raceRoleSessionIds: ReadonlySet<string> }) => unknown): unknown =>
    selector({ races: {}, raceRoleSessionIds: new Set() }),
}));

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

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers();
});

function user(id: string, turnId: number): UnifiedMessage {
  return { kind: 'user', id, turnId, text: 'go', createdAt: 1000 } as UnifiedMessage;
}

function thinking(id: string, turnId: number, streaming: boolean, text: string, createdAt: number): UnifiedMessage {
  return {
    kind: 'thinking',
    id,
    turnId,
    text,
    streaming,
    createdAt,
    durationMs: streaming ? undefined : 1000,
  } as UnifiedMessage;
}

function readTool(id: string, turnId: number, status: 'completed' | 'in_progress', createdAt: number): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: id,
    title: id,
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt,
  } as UnifiedMessage;
}

/** 真实花名册样本（2026-10-03 本机会话落盘；同 @shared/turnFold 的 parseAgentRoster）。 */
const ROSTER =
  'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
  'Subagents (1):\n' +
  '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
  'Peer sessions (3):\n' +
  '  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
  '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
  '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';

/** ListAgents 工具调用（claude 纯文本花名册结果）。 */
function listAgentsTool(id: string, turnId: number, createdAt: number, text = ROSTER): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: id,
    title: 'ListAgents',
    toolKind: 'other',
    toolName: 'ListAgents',
    status: 'completed',
    createdAt,
    content: { text },
  } as UnifiedMessage;
}

function bashTool(
  id: string,
  turnId: number,
  opts: { status?: 'in_progress' | 'completed'; background?: boolean; title?: string },
): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: id,
    title: opts.title ?? 'npm test',
    toolKind: 'execute',
    toolName: 'Bash',
    status: opts.status ?? 'completed',
    createdAt: 1000,
    content: { text: '', background: opts.background === true },
  } as UnifiedMessage;
}

function turnEnd(id: string, turnId: number, createdAt: number): UnifiedMessage {
  return { kind: 'turn_end', id, turnId, durationMs: 5000, createdAt } as UnifiedMessage;
}

/** 文本出现次数（断言折叠行 / 展开条目数用）。 */
function countText(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function clickButtonWithText(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('thinking expand survives activity collapse', () => {
  beforeEach(() => {
    mockChat.sessions[0]!.status = 'running';
  });
  afterEach(() => {
    mockChat.sessions[0]!.status = 'idle';
  });

  it('keeps a user-expanded finished thought open when a later thinking ends', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const runningTool = readTool('t2', 1, 'in_progress', 1200);
    const initial: UnifiedMessage[] = [user('u1', 1), doneTool, oldThought, runningTool];

    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);

    // 活动窗内手动展开已结束的思考。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新的 thinking 正在流式写入同一工具组：不应覆盖用户展开的旧思考。
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, streamingThought]} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新 thinking 结束、工具组仍驻留在流尾：不切回摘要，顶栏平滑收敛到 Working 且旧思考正文保持连续可见。
    const finishedTool = readTool('t2', 1, 'completed', 1200);
    const finishedThought = thinking('th2', 1, false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), doneTool, oldThought, finishedTool, finishedThought]} />);
    });
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).toContain('2 steps ·');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('keeps a manual thought open across a late thinking round-trip while the group holds', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const initial: UnifiedMessage[] = [user('u1', 1), doneTool, oldThought];

    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);

    // 流尾驻留：组保持活动窗，手动展开已结束的思考。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到的 thinking 流式进入同一组：用户展开不能丢。
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, streamingThought]} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到 thinking 结束：组仍驻留（不切摘要），顶栏显示 Working，旧思考正文保持展开。
    const finishedThought = thinking('th2', 1, false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, finishedThought]} />);
    });
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).toContain('1 step ·');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('封口时若用户正展开思考：直接落定到打开摘要，不收起阅读现场', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const initial: UnifiedMessage[] = [user('u1', 1), doneTool, oldThought];

    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 正文首字到达 → 永久封口；用户展开的思考必须继续可见（摘要自动展开）。
    const finalText: UnifiedMessage = { kind: 'text', id: 'tx', turnId: 1, text: '最终结论', createdAt: 3000 } as UnifiedMessage;
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, finalText]} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('流式思考默认单行预览（不自动展开正文）；历史与流式思考均可手动同时展开', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const runningTool = readTool('t2', 1, 'in_progress', 1200);
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);

    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), doneTool, oldThought, runningTool, streamingThought]} />,
    );

    // 新行为：流式思考不再自动展开正文，同行单行预览取而代之（ΔH = 0）。
    // 能红：恢复 autoOpenId 自动展开 → `.whitespace-pre-wrap` 正文出现，第一条断言红。
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    const previews = (): string[] => [...container.querySelectorAll('[data-thinking-preview]')].map((el) => el.textContent ?? '');
    expect(previews()).toContain('NEW REASONING BODY');
    const previewEl = container.querySelector('[data-thinking-preview]') as HTMLElement;
    expect(previewEl.style.maskImage || previewEl.style.webkitMaskImage).toBe('');
    expect(previewEl.className).toContain('truncate');

    // 点击历史已结束思考：旧正文展开，流式思考仍保持单行预览，互不挤占。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(previews()).toContain('NEW REASONING BODY');

    // 再点击流式思考行：两条正文同时可见，预览让位给正文。
    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('NEW REASONING BODY');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(2);
  });
});

/** 活动组流尾驻留（holdOpen）与封口：工具间隙不折叠、永久后继只收拢一次。 */
describe('activity tail hold', () => {
  beforeEach(() => {
    mockChat.sessions[0]!.status = 'running';
    // turn_end 会触发单条回答费用查询（与本次被测行为无关）。
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { turnUsageCosts: async () => [] },
    });
  });
  afterEach(() => {
    mockChat.sessions[0]!.status = 'idle';
  });

  const editTool = (id: string, turnId: number, createdAt: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: `edit ${id}`,
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt,
    }) as UnifiedMessage;

  it('连续工具间隙：组保持活动窗，Working 原位并入顶栏且停扫描停表（时间保留不动），下一工具续写切回 Exploring', async () => {
    vi.setSystemTime(1000);
    const initial: UnifiedMessage[] = [user('u1', 1), readTool('t1', 1, 'completed', 1000)];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.querySelectorAll('.activity-text')).toHaveLength(1);
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).not.toContain('Read 1 file');
    expect(container.textContent).not.toContain('Exploring');

    // 等待响应期间推进 5s：时间仍保留显示且冻结在 0s 不走表
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.textContent).not.toContain('1 step · 5s');

    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, readTool('t2', 1, 'in_progress', 1200)]} />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('exploring');
    expect(countText(container.textContent ?? '', 'Exploring')).toBe(1);
    expect(container.textContent).not.toContain('Working');
    expect(container.querySelector('.tool-scan')).toBeTruthy();
    expect(container.textContent).toContain('2 steps ·');
    expect(container.textContent).toContain('t2');
  });

  it('正文首字封口：摘要立即接顶栏，预览窗 220ms 收拢（静线分隔）；后续滴漏帧不再重开', async () => {
    const initial: UnifiedMessage[] = [user('u1', 1), readTool('t1', 1, 'completed', 1000)];
    const firstText: UnifiedMessage = { kind: 'text', id: 'tx', turnId: 1, text: '答', streaming: true, createdAt: 2000 } as UnifiedMessage;
    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);
    expect(container.textContent).toContain('Working');

    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, firstText]} />);
    });
    // 同帧：顶栏已是可交互摘要，活动窗顶栏不再存在，阻尼收拢态用静线不用扫光。
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain('Read 1 file');

    // 后续滴漏帧（同 id、更长正文）不得再次展开活动组。
    await act(async () => {
      root.render(
        <MessageList
          sessionId="s1"
          messages={[...initial, { ...firstText, text: '答'.repeat(40) } as UnifiedMessage]}
        />,
      );
    });
    expect(countText(container.textContent ?? '', 'Read 1 file')).toBe(1);
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('直接结束于工具尾部：turn_end 收口为 Worked for，不留活动窗', async () => {
    const msgs: UnifiedMessage[] = [user('u1', 1), readTool('t1', 1, 'completed', 1000), turnEnd('e1', 1, 2000)];
    const { container } = await mount(<MessageList sessionId="s1" messages={msgs} />);
    expect(container.textContent).toContain('Worked for');
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('已封口后 turn_end 不二次收拢：最终形态稳定且不重开', async () => {
    const sealed: UnifiedMessage[] = [
      user('u1', 1),
      readTool('t1', 1, 'completed', 1000),
      { kind: 'text', id: 'tx', turnId: 1, text: '结论', createdAt: 2000 } as UnifiedMessage,
      turnEnd('e1', 1, 3000),
    ];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={sealed} />);
    expect(container.textContent).toContain('Worked for');
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...sealed]} />);
    });
    expect(countText(container.textContent ?? '', 'Worked for')).toBe(1);
    expect(container.textContent).not.toContain('Working');
    expect(container.textContent).not.toContain('Exploring');
  });

  it('独立产物卡在流尾且回合在途：Working 正常补位，不产生状态真空', async () => {
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), editTool('edit1', 1, 1000)]} />,
    );
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
  });

  it('标准活动窗固定三行高且保留完整历史，展开思考也不丢弃旧行（issue #49）', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => readTool(`row-${i}`, 1, 'completed', 1000 + i));
    const live = thinking('th-live', 1, true, '**第一段标题**\n内文\n\n**第二段标题**\nLIVE REASONING', 2000);
    const { container, root } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), ...rows, live]} />);
    const windowBox = (): HTMLElement | null => container.querySelector<HTMLElement>('[data-activity-scroll]');
    expect(windowBox()?.style.height).toBe('60px');
    expect(windowBox()?.className).toContain('overflow-y-auto');
    expect(windowBox()?.className).not.toContain('overscroll-contain');
    expect(windowBox()?.className).toContain('scroll-quiet');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.querySelector('[data-thinking-preview]')?.textContent).toBe('第二段标题');
    expect(container.textContent).toContain('row-5');
    expect(container.textContent).toContain('row-0');
    expect(container.textContent).toContain('row-3');

    const finished = thinking('th-live', 1, false, '**第一段标题**\n内文\n\n**第二段标题**\nLIVE REASONING', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), ...rows, finished]} />);
    });
    expect(windowBox()?.style.height).toBe('60px');
    expect(container.querySelector('[data-thinking-preview]')).toBeNull();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);

    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(container.textContent).toContain('row-0');
    expect(windowBox()?.style.height).toBe('60px');
  });

  it('真实 MessageList 嵌套在外层 useStickToBottom 内：活动窗推到顶那一次不误断，再次上滚才透传打断', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => readTool(`chain-${i}`, 1, 'completed', 1000 + i));
    const msgs: UnifiedMessage[] = [user('u1', 1), ...rows, readTool('chain-live', 1, 'in_progress', 2000)];
    let outer: ReturnType<typeof useStickToBottom> | null = null;
    function OuterChat(): JSX.Element {
      outer = useStickToBottom(msgs, 's1');
      return (
        <div ref={outer.scrollRef} onScroll={outer.onScroll} style={{ overflowY: 'auto' }}>
          <div ref={outer.contentRef}>
            <MessageList sessionId="s1" messages={msgs} />
          </div>
        </div>
      );
    }
    const { container } = await mount(<OuterChat />);
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const outerEl = outer!.scrollRef.current!;
    const innerEl = container.querySelector<HTMLElement>('[data-activity-scroll]')!;
    let outerTop = 800;
    let innerTop = 50;
    Object.defineProperties(outerEl, {
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, get: () => outerTop, set: (v: number) => { outerTop = v; } },
    });
    Object.defineProperties(innerEl, {
      scrollHeight: { configurable: true, value: 140 },
      clientHeight: { configurable: true, value: 60 },
      scrollTop: { configurable: true, get: () => innerTop, set: (v: number) => { innerTop = v; } },
    });
    innerEl.style.overflowY = 'auto';

    // 先由 scroll 记录内层 50px 基线；合成器先把内层推到 0 再派发 wheel(-120) → 外层保持贴底。
    await act(async () => {
      innerEl.dispatchEvent(new Event('scroll', { bubbles: false }));
    });
    innerTop = 0;
    await act(async () => {
      innerEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    });
    expect(outer!.atBottom).toBe(true);

    // 内层已在顶部 0，下一次上滚必须链式透传并打断外层。
    await act(async () => {
      innerEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    });
    expect(outer!.atBottom).toBe(false);
  });

  it('活动窗默认跟随新工具；非滚轮上翻后保留位置且历史完整（issue #49）', async () => {
    const initial = Array.from({ length: 6 }, (_, i) => readTool(`scroll-${i}`, 1, 'completed', 1000 + i));
    const { container, root } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), ...initial, readTool('scroll-live', 1, 'in_progress', 2000)]} />,
    );
    const scroller = container.querySelector<HTMLElement>('[data-activity-scroll]')!;
    expect(scroller).toBeTruthy();
    let height = 160;
    let top = 0;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, value: 60 },
      scrollTop: {
        configurable: true,
        get: () => top,
        set: (value: number) => {
          top = Math.max(0, Math.min(value, height - 60));
        },
      },
    });
    scroller.scrollTop = 100;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    height = 180;
    await act(async () => {
      root.render(
        <MessageList
          sessionId="s1"
          messages={[
            user('u1', 1),
            ...initial,
            readTool('scroll-live', 1, 'completed', 2000),
            readTool('scroll-follow', 1, 'in_progress', 2050),
          ]}
        />,
      );
    });
    expect(scroller.scrollTop).toBe(120);

    // 不经过 wheel：模拟滚动条/键盘改变位置，覆盖小视口 near 阈值与位置打断。
    scroller.scrollTop = 20;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    height = 200;
    await act(async () => {
      root.render(
        <MessageList
          sessionId="s1"
          messages={[
            user('u1', 1),
            ...initial,
            readTool('scroll-live', 1, 'completed', 2000),
            readTool('scroll-follow', 1, 'completed', 2050),
            readTool('scroll-new', 1, 'in_progress', 2100),
          ]}
        />,
      );
    });
    expect(scroller.scrollTop).toBe(20);
    expect(scroller.textContent).toContain('scroll-0');
    expect(scroller.textContent).toContain('scroll-new');
  });

  it('顶栏箭头可在三行滚动与全部展开之间往返，两种历史入口并存', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => readTool(`click-${i}`, 1, 'completed', 1000 + i));
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), ...rows, readTool('click-live', 1, 'in_progress', 2000)]} />,
    );
    const showAll = container.querySelector<HTMLButtonElement>('[data-activity-show-all]')!;
    const viewport = (): HTMLElement | null => container.querySelector<HTMLElement>('div[class*="transition-[height]"]');
    expect(showAll.closest('[data-activity-mode]')).toBeTruthy();
    expect(showAll.textContent).toContain('7 steps');
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-activity-scroll]')).toBeTruthy();
    expect(viewport()?.style.height).toBe('60px');

    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-activity-scroll]')).toBeNull();
    expect(viewport()?.style.height).toBe('');
    expect(viewport()?.style.maskImage || (viewport()?.style as (CSSStyleDeclaration & { webkitMaskImage?: string }) | undefined)?.webkitMaskImage).toBeFalsy();
    expect(container.textContent).toContain('click-0');
    expect(container.textContent).toContain('click-live');

    await act(async () => {
      showAll.click();
    });
    expect(showAll.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-activity-scroll]')).toBeTruthy();
    expect(viewport()?.style.height).toBe('60px');
  });

  it('已展开思考滚出三行活动窗后仍显示标题并可折叠（issue #46）', async () => {
    const oldThought = thinking('th-revealed', 1, false, 'REVEALED REASONING BODY', 1100);
    const initial: UnifiedMessage[] = [user('u1', 1), oldThought, readTool('t0', 1, 'in_progress', 1200)];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);

    await act(async () => {
      root.render(
        <MessageList
          sessionId="s1"
          messages={[
            user('u1', 1),
            oldThought,
            readTool('t0', 1, 'completed', 1200),
            readTool('t1', 1, 'completed', 1300),
            readTool('t2', 1, 'completed', 1400),
            readTool('t3', 1, 'in_progress', 1500),
          ]}
        />,
      );
    });
    expect(container.querySelector('[data-activity-mode]')).toBeTruthy();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    expect(container.querySelector('[data-msg-id="th-revealed"]:not([data-tool-group]) [data-thinking-body]')).toBeTruthy();

    // 能红：revealed 只渲染正文时，这里找不到 Thought 标题按钮，正文永远无法折叠。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.textContent).not.toContain('REVEALED REASONING BODY');
  });

  it('独立思考：流式单行预览 → 点击展开正文 → 流式结束不收起用户阅读现场', async () => {
    const live = thinking('th-solo', 1, true, '**排查思路**\n正文细节', 2000);
    const { container, root } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), live]} />);
    // 独立 ThinkingBlock 同样默认单行：预览 = 已完成段落首行，正文不自动展开。
    expect(container.querySelector('[data-thinking-preview]')?.textContent).toBe('排查思路');
    const previewEl = container.querySelector('[data-thinking-preview]') as HTMLElement;
    expect(previewEl.style.maskImage || previewEl.style.webkitMaskImage).toBe('');
    expect(previewEl.className).toContain('truncate');
    // 行宽与左对齐约束回归：button 必须 w-full + min-w-0 + text-left（button 默认 fit-content 且
    // UA 样式 text-align: center，缺 text-left 时 flex-1 的短预览会被继承居中）。
    const row = container.querySelector('[data-thinking-preview]')!.closest('button')!;
    expect(row.className).toContain('w-full');
    expect(row.className).toContain('min-w-0');
    expect(row.className).toContain('text-left');
    expect(row.parentElement?.className).toContain('min-w-0');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);

    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('正文细节');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);

    // 流式结束：用户展开的正文保持可见（旧行为复位 userOpen 自动折叠 → 本断言红）。
    const finished = thinking('th-solo', 1, false, '**排查思路**\n正文细节', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), finished]} />);
    });
    // 推进超过 Collapsible 离场动画（~240ms）：若被自动折叠，正文此刻已卸载。
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain('正文细节');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
  });

  it('独立已结束思考：折叠态同行不再展示外部预览，点击展开全文', async () => {
    const done = thinking('th-done', 1, false, '第一行\n\n内文', 2000);
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), done]} />);
    expect(container.querySelector('[data-thinking-preview]')).toBeNull();
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('内文');
  });

  it('亚 50ms 已结束思考：保留小数秒，不再四舍五入显示 Thought for 0s', async () => {
    const t40 = { ...thinking('th-40', 1, false, '快速思考\n\n细节', 2000), durationMs: 40 } as UnifiedMessage;
    const t12 = { ...thinking('th-12', 1, false, '极快思考\n\n细节', 2001), durationMs: 12 } as UnifiedMessage;
    const t2 = { ...thinking('th-2', 1, false, '瞬间思考\n\n细节', 2002), durationMs: 2 } as UnifiedMessage;
    const t0 = { ...thinking('th-0', 1, false, '零耗时\n\n细节', 2003), durationMs: 0 } as UnifiedMessage;
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), t40, t12, t2, t0]} />);
    expect(container.textContent).toContain('Thought for 0.04s');
    expect(container.textContent).toContain('Thought for 0.01s');
    expect(container.textContent).toContain('Thought for 0.002s');
    expect(container.textContent).not.toContain('Thought for 0s');
  });
});

describe('ActivityWindow sub-50ms duration formatting', () => {
  beforeEach(() => {
    mockChat.sessions[0]!.status = 'running';
  });
  afterEach(() => {
    mockChat.sessions[0]!.status = 'idle';
  });

  it('活动窗 CompactRow：亚 50ms 显示小数秒，0ms/负值退回单 Thought', async () => {
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const fastThought = { ...thinking('th-fast', 1, false, 'FAST', 1100), durationMs: 40 } as UnifiedMessage;
    const runningTool = readTool('t2', 1, 'in_progress', 1200);
    const { container, root } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), doneTool, fastThought, runningTool]} />,
    );
    expect(container.textContent).toContain('Thought for 0.04s');
    expect(container.textContent).not.toContain('Thought for 0s');

    const zeroThought = { ...thinking('th-zero', 1, false, 'ZERO', 1100), durationMs: 0 } as UnifiedMessage;
    const negThought = { ...thinking('th-neg', 2, false, 'NEG', 1100), durationMs: -5 } as UnifiedMessage;
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), doneTool, zeroThought, runningTool]} />);
    });
    expect(container.textContent).not.toContain('Thought for');
    expect(container.textContent).toContain('Thought');

    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 2), readTool('t3', 2, 'completed', 1000), negThought, readTool('t4', 2, 'in_progress', 1200)]} />);
    });
    expect(container.textContent).not.toContain('Thought for');
  });
});

/**
 * ListAgents 归位为「活动组内的工具行」+ 连续同签名快照 `×N`（验收 #1/#2/#3/#4）。
 *
 * 每条用例都写明「还原哪一行会红」（契约 203）：
 *  · 把 `CollapsedRow` 的 `ToolLine` 换成花名册卡（或在 `ToolGroup` 单条 line 分支
 *    提前 return 卡片）→ 单条用例不再有 `Listed …` 行（红）。注意：走活动组的
 *    ListAgents 不经过 `ToolCallItem`，所以「删卡片分派」的单元锚点在
 *    `MessageItem.listAgents.test.tsx`，不在这条流级用例里；
 *  · 删掉 `ToolGroup` 的「单条 line 工具」分支 → 紧邻思考的用例出现 `1 agent query`（红）；
 *  · 删掉 `rows = collapseSnapshotRuns(entries)`（改回逐条）→ `×2` 用例红；
 *  · ActivityWindow 不用 rows 开窗（改回 entries slice）→ 活动窗 `×N` 用例红；
 *  · 删掉 `joinsActivityGroup` 的 background 否决 → 后台折叠用例红；
 *  · 把 `ToolImages` 挪出 `ToolLine` 的行级折叠 → 带图工具折叠态用例红。
 */
describe('ListAgents 工具行（不是卡片，也不被组摘要吞掉）', () => {
  it('单条 ListAgents：可见行是 `Listed 1 agent · 3 peers`（不是 `1 agent query` 摘要）', async () => {
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), listAgentsTool('la1', 1, 1100)]} />,
    );
    const text = container.textContent ?? '';
    // 动词与计数是两个 span（视觉 gap 分隔，textContent 直接相连）。
    expect(text).toContain('Listed');
    expect(text).toContain('1 agent · 3 peers');
    expect(text).not.toContain('1 agent query');
    expect(text).not.toContain('暂无成员');
    expect(text).not.toContain('No members');
    // 组件级：展开工具行看到引擎原文（不是花名册卡）。
    clickButtonWithText(container, 'Listed');
    expect(container.textContent).toContain('This session is cyberslots-f9');
  });

  it('紧邻 thinking 的单条 ListAgents：思考行照常可见，ListAgents 仍是带计数的行', async () => {
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[user('u1', 1), thinking('th1', 1, false, 'REASONING', 1050), listAgentsTool('la1', 1, 1100)]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Thought');
    expect(text).toContain('Listed');
    expect(text).toContain('1 agent · 3 peers');
    // 「单条 line 工具的行组」不得退化成 `1 agent query` 组摘要（验收 #1）。
    expect(text).not.toContain('1 agent query');
  });

  it('连续两次相同快照：组行直接 `Listed … ×2`，展开后逐条可见两条详情', async () => {
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), listAgentsTool('la1', 1, 1100), listAgentsTool('la2', 1, 1200)]} />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Listed');
    expect(text).toContain('1 agent · 3 peers');
    expect(text).toContain('×2');
    expect(text).not.toContain('2 agent queries');
    expect(countText(text, 'Listed')).toBe(1); // 折叠态只有一行
    clickButtonWithText(container, 'Listed');
    // 折叠行 + 展开的两条 ToolLine = 3 个动词位；证明 entries 全量保留。
    expect(countText(container.textContent ?? '', 'Listed')).toBe(3);
  });

  it('紧邻 thinking 的两次相同快照：thinking 行 + `×2`，不出现 `2 agent queries` 摘要', async () => {
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1', 1),
          thinking('th1', 1, false, 'REASONING', 1050),
          listAgentsTool('la1', 1, 1100),
          listAgentsTool('la2', 1, 1200),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Thought');
    expect(text).toContain('×2');
    expect(text).not.toContain('2 agent queries');
  });

  it('与 read / execute 混组：折叠报 Used 3 tools，展开出分类明细并见 ListAgents 行', async () => {
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[user('u1', 1), readTool('r1', 1, 'completed', 1000), listAgentsTool('la1', 1, 1100), bashTool('b1', 1, {})]}
      />,
    );
    const text = container.textContent ?? '';
    // 共享真源：多类别折叠只报真实调用数，分类留给展开态（端内不拼接）。
    expect(text).toContain('Used 3 tools');
    expect(text).not.toContain('Ran 1 command');
    clickButtonWithText(container, 'Used 3 tools');
    expect(container.textContent).toContain('1 command · 1 file read · 1 agent query');
    expect(container.querySelector('[data-activity-breakdown]')).toBeTruthy();
    expect(container.textContent).toContain('Listed');
    expect(container.textContent).toContain('1 agent · 3 peers');
  });

  it('与 read 混组的两条相同快照：展开组后看到一行 `×2`（不再逐条摊开）', async () => {
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1', 1),
          readTool('r1', 1, 'completed', 1000),
          listAgentsTool('la1', 1, 1100),
          listAgentsTool('la2', 1, 1200),
        ]}
      />,
    );
    // 摘要按工具调用条数计（summarizeActivity）：read + 两个 ListAgents = 3 次调用；
    // 展开态按唯一文件 + agent 调用数出分类。
    expect(container.textContent).toContain('Used 3 tools');
    clickButtonWithText(container, 'Used 3 tools');
    expect(container.textContent).toContain('1 file read · 2 agent queries');
    expect(container.querySelectorAll('[data-snapshot-run]').length).toBe(1);
    expect(container.textContent).toContain('×2');
  });

  it('无 header 空查询：行 `Listed` + 展开看原因，绝不渲染空花名册', async () => {
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[user('u1', 1), listAgentsTool('la1', 1, 1100, 'No reachable agents or peer sessions.')]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Listed');
    expect(text).not.toContain('0 agents');
    expect(text).not.toContain('暂无成员');
    clickButtonWithText(container, 'Listed');
    expect(container.textContent).toContain('No reachable agents or peer sessions.');
  });

  it('活动窗：先折叠后开窗，尾部行带 `×N`（CompactRow 的 repeat 已下沉）', async () => {
    const reads = Array.from({ length: 10 }, (_, i) => readTool(`r${i}`, 1, 'completed', 1000 + i));
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1', 1),
          ...reads,
          listAgentsTool('la1', 1, 1100),
          listAgentsTool('la2', 1, 1200),
          readTool('r-running', 1, 'in_progress', 1300),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Exploring');
    const repeats = [...container.querySelectorAll('[data-tool-repeat]')].map((el) => el.textContent);
    // 窗口只放最后 3 行：末尾 in_progress read + 快照行（×2）恰好留在视窗内，
    // 且快照没有被窗口边界切成两行（否则会看到两个 repeat 元素 / 或没有）。
    expect(repeats).toEqual(['×2']);
  });

  it('已收口回合：ListAgents 折进 Worked for，展开后仍能到这条工具行与原文', async () => {
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { turnUsageCosts: async () => [] },
    });
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[user('u1', 1), listAgentsTool('la1', 1, 1100), turnEnd('e1', 1, 2000)]}
      />,
    );
    expect(container.textContent).toContain('Worked');
    clickButtonWithText(container, 'Worked');
    expect(container.textContent).toContain('Listed');
    expect(container.textContent).toContain('1 agent · 3 peers');
    clickButtonWithText(container, 'Listed');
    expect(container.textContent).toContain('This session is cyberslots-f9');
  });

  it('后台 Bash + read + turn_end：read 组折进 Worked for，后台行仍顶层可见', async () => {
    // turn_end 会让 MessageList 请求单条回答费用；本用例只关心折叠，给最小 IPC 替身。
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { turnUsageCosts: async () => [] },
    });
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1', 1),
          bashTool('bg1', 1, { status: 'in_progress', background: true, title: 'npm run dev' }),
          readTool('r1', 1, 'completed', 1000),
          turnEnd('e1', 1, 2000),
        ]}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('Worked'); // 同回合其余过程块照常折叠
    expect(container.querySelector('[data-badge="shell-bg"]')).toBeTruthy(); // 后台行没有被藏进组/Worked for
  });

  it('带图工具入组并随行折叠：折叠态不露缩略图，展开组 + 展开该行才渲染', async () => {
    // 真实形态：dsh `read_image`（toolKind=read，结果 content 带 text 信封 + 图片块）。
    const imageTool = {
      kind: 'tool_call',
      id: 'img1',
      turnId: 1,
      toolCallId: 'img1',
      title: 'read_image',
      toolKind: 'read',
      toolName: 'read_image',
      status: 'completed',
      createdAt: 1000,
      content: { text: 'Read image 1400x1174', images: ['data:image/png;base64,AAAA'] },
    } as UnifiedMessage;
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), imageTool, readTool('r1', 1, 'completed', 1000)]} />,
    );
    // 图片工具与 read 合并成同一个活动组：折叠态只报真实调用数，展开后才出分类明细。
    expect(container.textContent).toContain('Used 2 tools');
    // 折叠态不得露出缩略图（这正是 2026-11-03 用户截图报障的「图片单独放到外面」）。
    expect(container.querySelector('img')).toBeNull();
    // 展开组：分类明细单独计数（图片不冒充 file）+ 行内常驻图片标识。
    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelector('[data-activity-breakdown]')?.textContent).toBe('1 file read · 1 image');
    // 工具行标签已按动宾去重（0022625d）：图片 read 行显示 'Read' + 对象（图片张数），
    // 原始工具名 read_image 不再出现在行内。
    expect(container.textContent).toContain('Read1 image');
    expect(container.querySelector('[data-tool-images]')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    // 展开该工具行：图才出现（图片随工具行折叠，不是正文兄弟块）。
    clickButtonWithText(container, 'Read1 image');
    expect(container.querySelector('img')).toBeTruthy();
  });

  it('单条带图工具也折成摘要行：图片不常驻', async () => {
    const imageTool = {
      kind: 'tool_call',
      id: 'img1',
      turnId: 1,
      toolCallId: 'img1',
      title: 'read_image',
      toolKind: 'read',
      toolName: 'read_image',
      status: 'completed',
      createdAt: 1000,
      content: { text: 'Read image 1400x1174', images: ['data:image/png;base64,AAAA'] },
    } as UnifiedMessage;
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), imageTool]} />);
    expect(container.textContent).toContain('Explored 1 image');
    expect(container.querySelector('img')).toBeNull();
    clickButtonWithText(container, 'Explored 1 image');
    clickButtonWithText(container, 'Read1 image');
    expect(container.querySelector('img')).toBeTruthy();
  });

  it('有图无文本：行本身即可展开，展开前不渲染图片', async () => {
    // 覆盖 `expandable = !!detail || hasToolImages(msg)` 的**图片分支**：MCP 截图等
    // 结果只有图片块、没有 text 信封。若只留 `!!detail`，本用例点不开行 → 红。
    const imageOnly = {
      kind: 'tool_call',
      id: 'img2',
      turnId: 1,
      toolCallId: 'img2',
      title: 'mcp_screenshot',
      toolKind: 'other',
      toolName: 'mcp_screenshot',
      status: 'completed',
      createdAt: 1000,
      content: { images: ['data:image/png;base64,BBBB'] },
    } as UnifiedMessage;
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), imageOnly]} />);
    // 单条 other 类 line 工具直接出行（CollapsedRows，不套组摘要）。
    expect(container.textContent).toContain('mcp_screenshot');
    expect(container.querySelector('img')).toBeNull(); // 折叠态不常驻
    clickButtonWithText(container, 'mcp_screenshot');
    expect(container.querySelector('img')).toBeTruthy(); // 行可展开是图片唯一入口
  });

  it('进行中的活动组：带图工具缩略图仍就地可见（不被活动窗吞掉）', async () => {
    // 红队 F1：改前运行中图可见；若活动窗期间完全不渲染图片，属净回归。
    // 能红：删掉 ActivityWindow 的 `imageEntries` 渲染块 → 第一条断言红。
    const imageTool = {
      kind: 'tool_call',
      id: 'img3',
      turnId: 1,
      toolCallId: 'img3',
      title: 'read_image',
      toolKind: 'read',
      toolName: 'read_image',
      status: 'completed',
      createdAt: 1000,
      content: { images: ['data:image/png;base64,CCCC'] },
    } as UnifiedMessage;
    const running = bashTool('b1', 1, { status: 'in_progress', title: 'npm test' });
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), imageTool, running]} />,
    );
    // 组还在活动态（有命令在跑）→ 图片就地可见。
    expect(container.querySelector('img')).toBeTruthy();
  });

  it('回合收口后：图随组折叠，经 Worked for → 摘要 → 行三跳可达', async () => {
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { turnUsageCosts: async () => [] },
    });
    const imageTool = {
      kind: 'tool_call',
      id: 'img4',
      turnId: 1,
      toolCallId: 'img4',
      title: 'read_image',
      toolKind: 'read',
      toolName: 'read_image',
      status: 'completed',
      createdAt: 1000,
      content: { images: ['data:image/png;base64,DDDD'] },
    } as UnifiedMessage;
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[
          user('u1', 1),
          imageTool,
          bashTool('b2', 1, { status: 'completed', title: 'npm test' }),
          turnEnd('e1', 1, 2000),
        ]}
      />,
    );
    expect(container.textContent).toContain('Worked');
    expect(container.querySelector('img')).toBeNull();
    clickButtonWithText(container, 'Worked');
    // 折叠态只报真实调用数；展开分类按「命令 + 图片」计数，不再把图片冒充 file。
    expect(container.textContent).toContain('Used 2 tools');
    expect(container.querySelector('img')).toBeNull();
    clickButtonWithText(container, 'Used 2 tools');
    expect(container.querySelector('[data-activity-breakdown]')?.textContent).toBe('1 command · 1 image');
    expect(container.querySelector('[data-tool-images]')).toBeTruthy();
    clickButtonWithText(container, 'Read1 image');
    expect(container.querySelector('img')).toBeTruthy();
  });
});


/** 终态任务链外层 Worked for（多阶段自动任务）桌面渲染回归。 */
describe('MessageList 终态任务链外层折叠', () => {
  const raw = (id: string, kind: string, turnId: number, extra: Record<string, unknown> = {}): UnifiedMessage =>
    ({ id, kind, turnId, createdAt: 1000, ...extra }) as UnifiedMessage;
  const stage = (turnId: number, pending: boolean): UnifiedMessage[] => [
    raw(`h${turnId}`, 'thinking', turnId, { text: `想${turnId}`, streaming: false }),
    raw(`k${turnId}`, 'tool_call', turnId, { toolCallId: `k${turnId}`, title: 'read /p/a.ts', toolKind: 'read', toolName: 'read', status: 'completed' }),
    raw(`t${turnId}`, 'text', turnId, { text: `阶段 ${turnId} 汇报` }),
    raw(`e${turnId}`, 'turn_end', turnId, { stopReason: 'background', backgroundKind: 'task', backgroundPending: pending, durationMs: turnId * 1000 }),
  ];

  it('终态后只留一条外层 Worked for；展开后各阶段内层 Worked for 均可见', async () => {
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        turnUsageCosts: async () => [{ messageId: 'e1', cost: 0.12, currency: 'usd' }],
      },
    });
    const messages: UnifiedMessage[] = [
      user('u1', 1),
      ...stage(1, true),
      ...stage(2, false),
    ];
    const { container } = await mount(<MessageList sessionId="s1" messages={messages} />);
    await act(async () => {});
    expect(countText(container.textContent ?? '', 'Worked for')).toBe(1);
    clickButtonWithText(container, 'Worked for');
    expect(countText(container.textContent ?? '', 'Worked for')).toBe(3); // 外层 + 两个阶段
    // 最终交付正文在外层之外恒定可见；中间阶段统计行仍保留费用（P1 回归）。
    expect(container.textContent).toContain('阶段 2 汇报');
    expect(container.textContent).toContain('$0.12');
  });
});

describe('ActivityWindow 4 态头部与选项 A 计时收敛', () => {
  beforeEach(() => {
    mockChat.sessions[0]!.status = 'running';
    mockChat.ui = {};
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { turnUsageCosts: async () => [] },
    });
  });

  afterEach(() => {
    mockChat.sessions[0]!.status = 'idle';
    mockChat.ui = {};
  });

  const waitTool = (id: string, status: 'in_progress' | 'completed' = 'in_progress'): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId: 1,
      toolCallId: id,
      title: 'Waiting for background tasks',
      toolKind: 'other',
      toolName: 'wait_agent',
      status,
      createdAt: 1000,
    }) as UnifiedMessage;

  it('Running 只跟当前在途命令走：bash 结束后紧跟在途 read 切回 Exploring 并走表', async () => {
    vi.setSystemTime(1000);
    const msgs: UnifiedMessage[] = [
      user('u1', 1),
      bashTool('b1', 1, { status: 'completed' }),
      readTool('r1', 1, 'in_progress', 1100),
    ];
    const { container } = await mount(<MessageList sessionId="s1" messages={msgs} />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('exploring');
    expect(container.textContent).toContain('Exploring');
    expect(container.textContent).not.toContain('Running');
    expect(container.querySelector('.tool-scan')).toBeTruthy();
    expect(container.textContent).toContain('2 steps · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('2 steps · 5s');
  });

  it('在途 blocking wait 工具（无流式思考）：顶栏切 Waiting、静线分隔，时间保留显示且停表不动', async () => {
    vi.setSystemTime(1000);
    const msgs: UnifiedMessage[] = [user('u1', 1), bashTool('b1', 1, { status: 'completed' }), waitTool('w1', 'in_progress')];
    const { container } = await mount(<MessageList sessionId="s1" messages={msgs} />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');
    expect(container.textContent).not.toContain('Waiting…');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('2 steps · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('2 steps · 0s');
    expect(container.textContent).not.toContain('5s');
  });

  it('工具全完但 bgPending / backgroundTasks 仍活跃：切 Waiting 停表保留时间；后台清零后原位切回 Working', async () => {
    vi.setSystemTime(1000);
    mockChat.ui = { s1: { bgPending: { alive: 1, pending: 0 } } };
    const msgs: UnifiedMessage[] = [user('u1', 1), bashTool('b1', 1, { status: 'completed' })];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={msgs} />);
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');
    expect(container.textContent).not.toContain('Waiting…');
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('1 step · 0s');

    // bgPending 清零后，改由 ui.s1.backgroundTasks running 兜住同一 Waiting 语义
    mockChat.ui = { s1: { backgroundTasks: { tasks: [{ id: 'bg-1', status: 'running' }] } } };
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...msgs]} />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('waiting');
    expect(container.textContent).toContain('Waiting');

    // 后台任务结案后，无需增删卡片即原位切为 Working
    mockChat.ui = { s1: { backgroundTasks: { tasks: [{ id: 'bg-1', status: 'completed' }] } } };
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...msgs]} />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('Working');
    expect(container.textContent).not.toContain('Working…');
    expect(container.textContent).not.toContain('Waiting');
    expect(container.textContent).toContain('1 step · 0s');
  });

  it('回合处于 awaiting 审批阻塞：静点 + 无流光 Waiting for approval + 静线 + 停表保留时间', async () => {
    vi.setSystemTime(1000);
    mockChat.sessions[0]!.status = 'awaiting';
    const pendingBash = { ...bashTool('b-wait', 1, {}), status: 'pending' } as UnifiedMessage;
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), pendingBash]} />);
    const header = container.querySelector('[data-activity-mode]');
    expect(header?.getAttribute('data-activity-mode')).toBe('awaiting');
    expect(container.querySelector('[data-activity-awaiting-dot]')).toBeTruthy();
    expect(header?.querySelector('.activity-text')).toBeNull();
    expect(header?.textContent).toContain('Waiting for approval');
    expect(header?.textContent).not.toContain('Running');
    expect(container.querySelector('.tool-scan')).toBeNull();
    expect(container.querySelector('[data-tool-divider]')).toBeTruthy();
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 0s');
    expect(container.textContent).not.toContain('5s');
  });

  it('进行中走表到 5s 后切入 Working 等待响应：右侧仍显示 5s 且时间冻结不动', async () => {
    vi.setSystemTime(1000);
    const active: UnifiedMessage[] = [user('u1', 1), readTool('r1', 1, 'in_progress', 1000)];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={active} />);
    expect(container.textContent).toContain('1 step · 0s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 5s');

    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), readTool('r1', 1, 'completed', 1000)]} />);
    });
    expect(container.querySelector('[data-activity-mode]')?.getAttribute('data-activity-mode')).toBe('working');
    expect(container.textContent).toContain('1 step · 5s');

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.textContent).toContain('1 step · 5s');
    expect(container.textContent).not.toContain('10s');
  });
});

/** 「详细过程（CLI 风格）」：只改各层默认值，用户点过即听用户的。 */
describe('verbose transcript（CLI 风格）· 桌面默认展开', () => {
  interface MutableChat {
    sessions: Array<{ id: string; status: string; engine?: string }>;
    settings: unknown;
    foldProfileOverride: Record<string, string>;
  }
  const chat = mockChat as unknown as MutableChat;

  /** 档位来源：desktop 设置（verboseTranscript）或 Ctrl+O 会话覆盖（foldProfileOverride）。 */
  const setProfile = (on: boolean, override?: 'standard' | 'verbose'): void => {
    chat.settings = on ? { verboseTranscript: { codex: true } } : {};
    chat.sessions[0]!.engine = 'codex';
    chat.foldProfileOverride = override ? { s1: override } : {};
  };

  const shellTool = (id: string, turnId: number, createdAt: number): UnifiedMessage =>
    ({
      kind: 'tool_call',
      id,
      turnId,
      toolCallId: id,
      title: 'npm test',
      toolKind: 'execute',
      toolName: 'Bash',
      status: 'completed',
      createdAt,
      content: { command: 'npm test -- auth', text: '12 passed', exitCode: 0 },
    }) as UnifiedMessage;

  afterEach(() => {
    chat.settings = {};
    chat.foldProfileOverride = {};
    delete chat.sessions[0]!.engine;
  });

  it('已收口回合：Worked for / 思考正文 / 工具摘要 / 命令卡默认展开；各行点一下仍可收起', async () => {
    setProfile(true);
    const msgs: UnifiedMessage[] = [
      user('u1', 1),
      thinking('th1', 1, false, 'THINK PREVIEW LINE\nTHINK BODY DETAIL', 1100),
      shellTool('sh1', 1, 1200),
      turnEnd('e1', 1, 3000),
    ];
    const { container } = await mount(<MessageList sessionId="s1" messages={msgs} />);

    // 标准档要三条点击才能看到这三样；详细档一次性铺开（像 CLI）。
    expect(container.textContent).toContain('Worked for');
    expect(container.textContent).toContain('THINK BODY DETAIL');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(1);
    // 详细档思考正文限高 20 行（桌面）：`1lh` 由正文元素自身解析，不写死 px。
    const body = container.querySelector('[data-thinking-body] > div') as HTMLDivElement;
    expect(body.style.maxHeight).toMatch(/^calc\(20\s*\*?\s*1?lh\)$/);
    expect(container.textContent).toContain('Ran 1 command');
    expect(container.textContent).toContain('npm test -- auth');
    expect(container.textContent).toContain('12 passed');

    // 用户手动收起思考：正文立即消失（默认值不再生效）。
    clickButtonWithText(container, 'Thought for 1s');
    // Collapsible 关闭后仍保留 DOM 约 240ms（过渡期），推进计时器等它卸载。
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    // 正文不再挂载（终态思考不显示单行预览，只能靠 data-thinking-body 与正文断言）。
    expect(container.textContent).not.toContain('THINK BODY DETAIL');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.textContent).toContain('12 passed');

    // 用户手动收起命令卡：Command / Output 收起（同样等 Collapsible 过渡期结束）。
    clickButtonWithText(container, 'npm test');
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(container.textContent).not.toContain('12 passed');
  });

  it('长会话懒挂载：详细档默认展开的 Worked for 先放占位，接近可视区才挂明细；手动展开/标准档立即挂载', async () => {
    const observers: Array<{ cb: IntersectionObserverCallback; el?: Element; off: boolean }> = [];
    class FakeIO {
      private rec: { cb: IntersectionObserverCallback; el?: Element; off: boolean };
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { cb, off: false };
        observers.push(this.rec);
      }
      observe(el: Element): void {
        this.rec.el = el;
      }
      disconnect(): void {
        this.rec.off = true;
      }
      unobserve(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeIO);
    try {
      setProfile(true);
      const msgs: UnifiedMessage[] = [
        user('u1', 1),
        thinking('th1', 1, false, 'THINK PREVIEW LINE\nTHINK BODY DETAIL', 1100),
        shellTool('sh1', 1, 1200),
        turnEnd('e1', 1, 3000),
      ];
      const { container } = await mount(<MessageList sessionId="s1" messages={msgs} />);
      // 远离可视区：只挂占位，明细（思考正文 / 命令卡）未挂载。
      expect(container.textContent).toContain('Worked for');
      expect(container.querySelector('[data-worked-placeholder]')).toBeTruthy();
      expect(container.textContent).not.toContain('12 passed');
      const live = observers.filter((o) => !o.off && o.el?.hasAttribute('data-worked-placeholder'));
      expect(live).toHaveLength(1);

      // 进入可视区 ± 边距：挂载真实明细，占位消失，观察器断开（锁存）。
      await act(async () => {
        live[0]!.cb([{ isIntersecting: true, target: live[0]!.el! } as IntersectionObserverEntry], {} as IntersectionObserver);
      });
      expect(container.querySelector('[data-worked-placeholder]')).toBeNull();
      expect(container.textContent).toContain('THINK BODY DETAIL');
      expect(container.textContent).toContain('12 passed');
      expect(live[0]!.off).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('长会话懒挂载：用户手动收起再展开 → 立即挂载（不等可视区）；标准档点开同样立即挂载', async () => {
    class SilentIO {
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', SilentIO);
    try {
      const msgs: UnifiedMessage[] = [user('u1', 1), shellTool('sh1', 1, 1200), turnEnd('e1', 1, 3000)];
      setProfile(true);
      const verbose = await mount(<MessageList sessionId="s1" messages={msgs} />);
      expect(verbose.container.querySelector('[data-worked-placeholder]')).toBeTruthy();
      clickButtonWithText(verbose.container, 'Worked for'); // 收起
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      clickButtonWithText(verbose.container, 'Worked for'); // 用户显式展开
      expect(verbose.container.querySelector('[data-worked-placeholder]')).toBeNull();
      expect(verbose.container.textContent).toContain('Ran 1 command');

      setProfile(false);
      const standard = await mount(<MessageList sessionId="s1" messages={msgs} />);
      clickButtonWithText(standard.container, 'Worked for');
      expect(standard.container.querySelector('[data-worked-placeholder]')).toBeNull();
      expect(standard.container.textContent).toContain('Ran 1 command');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('活动窗详细档全量逐行（超过标准 3 行），不封顶也不挂顶部渐隐；标准档仍是 3 行定高', async () => {
    mockChat.sessions[0]!.status = 'running';
    try {
      const msgs: UnifiedMessage[] = [
        user('u1', 1),
        ...Array.from({ length: 5 }, (_, i) => readTool(`t${i}`, 1, 'completed', 1000 + i)),
      ];

      setProfile(false);
      const standard = await mount(<MessageList sessionId="s1" messages={msgs} />);
      const stdViewport = standard.container.querySelector('div[class*="transition-[height]"]') as HTMLDivElement;
      expect(stdViewport).toBeTruthy();
      expect(stdViewport.style.height).toBe('60px');
      expect(
        stdViewport.style.maskImage ||
          (stdViewport.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage,
      ).toBeTruthy();

      setProfile(true);
      const verbose = await mount(<MessageList sessionId="s1" messages={msgs} />);
      const viewport = verbose.container.querySelector('div[class*="transition-[height]"]') as HTMLDivElement;
      expect(viewport).toBeTruthy();
      // 5 行全部挂载（标准档这里只有 3 行）。
      expect(viewport.querySelectorAll('[data-msg-id]')).toHaveLength(5);
      expect(verbose.container.querySelector('[data-activity-show-all]')).toBeNull();
      expect(viewport.style.height).toBe('');
      expect(
        viewport.style.maskImage ||
          (viewport.style as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage,
      ).toBeFalsy();
      // 顶栏四态 / 扫描线照旧（契约 560 的顶栏部分不变）。
      expect(verbose.container.querySelector('[data-activity-mode]')).toBeTruthy();
    } finally {
      mockChat.sessions[0]!.status = 'idle';
    }
  });

  it('完成封口时不渲染 DampedCollapse（不播 220ms 收拢动画），摘要按默认落定展开', async () => {
    mockChat.sessions[0]!.status = 'running';
    try {
      const running: UnifiedMessage[] = [user('u1', 1), readTool('t1', 1, 'completed', 1000), readTool('t2', 1, 'in_progress', 1200)];
      setProfile(true);
      const { container, root } = await mount(<MessageList sessionId="s1" messages={running} />);
      expect(container.querySelector('[data-activity-mode]')).toBeTruthy();

      const settled: UnifiedMessage[] = [
        user('u1', 1),
        readTool('t1', 1, 'completed', 1000),
        readTool('t2', 1, 'completed', 1200),
        { kind: 'text', id: 'tx', turnId: 1, text: '结论', createdAt: 3000 } as UnifiedMessage,
      ];
      await act(async () => {
        root.render(<MessageList sessionId="s1" messages={settled} />);
      });
      expect(container.textContent).toContain('Read 2 files');
      expect(container.querySelector('[data-damped-collapse]')).toBeNull();
    } finally {
      mockChat.sessions[0]!.status = 'idle';
    }
  });

  it('标准档完成封口仍播阻尼收拢（同用例的对照组，证明断言不是恒空）', async () => {
    mockChat.sessions[0]!.status = 'running';
    try {
      const running: UnifiedMessage[] = [user('u1', 1), readTool('t1', 1, 'completed', 1000), readTool('t2', 1, 'in_progress', 1200)];
      setProfile(false);
      const { container, root } = await mount(<MessageList sessionId="s1" messages={running} />);
      const settled: UnifiedMessage[] = [
        user('u1', 1),
        readTool('t1', 1, 'completed', 1000),
        readTool('t2', 1, 'completed', 1200),
        { kind: 'text', id: 'tx', turnId: 1, text: '结论', createdAt: 3000 } as UnifiedMessage,
      ];
      await act(async () => {
        root.render(<MessageList sessionId="s1" messages={settled} />);
      });
      expect(container.querySelector('[data-damped-collapse]')).toBeTruthy();
    } finally {
      mockChat.sessions[0]!.status = 'idle';
    }
  });

  it('Ctrl+O 档位切换：没点过的节点跟随新默认值，用户点过的节点不被覆盖', async () => {
    mockChat.sessions[0]!.status = 'running';
    try {
      // running 回合不折进 Worked for：组内思考的组件实例在档位切换间保持挂载，
      // 「用户覆盖 vs 默认值」的差异才可观测。
      const msgs: UnifiedMessage[] = [
        user('u1', 1),
        thinking('th1', 1, false, 'FIRST PREVIEW\nFIRST BODY DETAIL', 1100),
        thinking('th2', 1, false, 'SECOND PREVIEW\nSECOND BODY DETAIL', 1200),
        readTool('t1', 1, 'in_progress', 1300),
      ];
      setProfile(true);
      const { container, root } = await mount(<MessageList sessionId="s1" messages={msgs} />);
      expect(container.textContent).toContain('FIRST BODY DETAIL');
      expect(container.textContent).toContain('SECOND BODY DETAIL');

      // 用户手动收起第一条思考。
      clickButtonWithText(container, 'Thought for 1s');
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      expect(container.textContent).not.toContain('FIRST BODY DETAIL');
      expect(container.textContent).toContain('SECOND BODY DETAIL');

      // Ctrl+O → 标准：两条都按标准档折叠。
      chat.foldProfileOverride = { s1: 'standard' };
      await act(async () => {
        root.render(<MessageList sessionId="s1" messages={[...msgs]} />);
      });
      expect(container.textContent).not.toContain('FIRST BODY DETAIL');
      expect(container.textContent).not.toContain('SECOND BODY DETAIL');

      // Ctrl+O → 详细：用户点过的那条仍收起，没点过的跟随新默认重新展开。
      chat.foldProfileOverride = {};
      await act(async () => {
        root.render(<MessageList sessionId="s1" messages={[...msgs]} />);
      });
      expect(container.textContent).not.toContain('FIRST BODY DETAIL');
      expect(container.textContent).toContain('SECOND BODY DETAIL');
    } finally {
      mockChat.sessions[0]!.status = 'idle';
    }
  });

  it('子代理转录固定标准档：外层是详细档 Provider 时，转录内思考仍默认折叠（契约 670）', async () => {
    const entries: SubagentTranscriptEntry[] = [
      { seq: 1, ts: 1000, kind: 'think', text: 'SUB THINK PREVIEW\nSUB THINK BODY DETAIL' },
      { seq: 2, ts: 1100, kind: 'text', text: 'sub answer' },
    ];
    const { container } = await mount(
      <StreamFoldContext.Provider value={foldDefaults('verbose', 'desktop')}>
        <SubagentTranscriptBody entries={entries} closed={false} />
      </StreamFoldContext.Provider>,
    );
    expect(container.textContent).toContain('sub answer');
    expect(container.querySelectorAll('[data-thinking-body]')).toHaveLength(0);
    expect(container.textContent).not.toContain('SUB THINK BODY DETAIL');
  });
});
