// @vitest-environment jsdom
/**
 * MessageList 思考展开状态跨越活动窗 ↔ 完成摘要边界的回归测试：
 * 用户手动展开一条已结束的 thinking 后，迟到的 thinking 流式开始→结束
 * 不应把用户展开的正文折回单行摘要。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import MessageList from './MessageList';

const mockChat = vi.hoisted(() => ({
  sessions: [{ id: 's1', status: 'running' as const }],
  sending: {},
  dispatching: {},
  visionProgress: {},
  settings: {},
  undoing: {},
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
  useRaceStore: (selector: (s: { races: Record<string, never> }) => unknown): unknown => selector({ races: {} }),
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

    // 新 thinking 结束、工具组收拢为摘要：旧思考正文保持连续可见。
    const finishedTool = readTool('t2', 1, 'completed', 1200);
    const finishedThought = thinking('th2', 1, false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), doneTool, oldThought, finishedTool, finishedThought]} />);
    });
    expect(container.textContent).toContain('Read 2 files');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('keeps summary and thought expanded across a late streaming round-trip', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const initial: UnifiedMessage[] = [user('u1', 1), doneTool, oldThought];

    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);

    // 完成态摘要：先展开摘要，再展开其中已结束的思考。
    clickButtonWithText(container, 'Read 1 file');
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到的 thinking 流式进入同一组：组重新切回活动窗，用户展开不能丢。
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, streamingThought]} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到 thinking 结束、组再次收拢为摘要：摘要与旧思考正文都保持展开。
    const finishedThought = thinking('th2', 1, false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, finishedThought]} />);
    });
    expect(container.textContent).toContain('Read 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('shows a user-expanded historical thought and the auto-opened streaming thought at the same time', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const runningTool = readTool('t2', 1, 'in_progress', 1200);
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);

    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), doneTool, oldThought, runningTool, streamingThought]} />,
    );

    // 最新流式思考默认自动展开。
    expect(container.textContent).toContain('NEW REASONING BODY');

    // 点击历史已结束思考：两条正文应同时可见，而不是互相挤占。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');
    expect(container.textContent).toContain('NEW REASONING BODY');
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
 *  · 删掉 `joinsActivityGroup` 的 background / images 否决 → 后台折叠 / 图片可见用例红。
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

  it('与 read / execute 混组：折叠只报 3 tool calls，展开出分类明细并见 ListAgents 行', async () => {
    const { container } = await mount(
      <MessageList
        sessionId="s1"
        messages={[user('u1', 1), readTool('r1', 1, 'completed', 1000), listAgentsTool('la1', 1, 1100), bashTool('b1', 1, {})]}
      />,
    );
    const text = container.textContent ?? '';
    // 共享真源：多类别折叠只报真实调用数，分类留给展开态（端内不拼接）。
    expect(text).toContain('3 tool calls');
    expect(text).not.toContain('Ran 1 command');
    clickButtonWithText(container, '3 tool calls');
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
    expect(container.textContent).toContain('3 tool calls');
    clickButtonWithText(container, '3 tool calls');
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
    expect(text).toContain('in background'); // 后台行没有被藏进组/Worked for
  });

  it('带图工具不入组：图片缩略图不展开组摘要即可见', async () => {
    const imageTool = {
      kind: 'tool_call',
      id: 'img1',
      turnId: 1,
      toolCallId: 'img1',
      title: 'generate_image',
      toolKind: 'other',
      toolName: 'generate_image',
      status: 'completed',
      createdAt: 1000,
      content: { text: 'ok', images: ['data:image/png;base64,AAAA'] },
    } as UnifiedMessage;
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), imageTool, readTool('r1', 1, 'completed', 1000)]} />,
    );
    // 图片行独立渲染（ToolLine 内 ToolImages），不依赖任何组展开。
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
