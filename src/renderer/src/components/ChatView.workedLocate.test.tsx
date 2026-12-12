// @vitest-environment jsdom
/**
 * 桌面端后台任务 Rail 点击定位到已被折进 `Worked for`（含多阶段嵌套外层 `Worked for`）
 * 里的子代理卡：自动展开多层折叠组、居中滚动到精确卡片、触发 `search-flash` 并消费 `searchHighlight`。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BackgroundTaskView } from '@shared/backgroundTask';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetInteractionStateForTest } from '../store/interactionStateStore';
import ChatView from './ChatView';

const SID = 'sess-desktop-worked-locate';
const roots: Root[] = [];

describe('ChatView + BackgroundRail 点击已折叠进 Worked for 的子代理卡定位', () => {
  let origScrollIntoView: typeof HTMLElement.prototype.scrollIntoView | undefined;
  let scrolledElements: HTMLElement[] = [];

  beforeEach(() => {
    // Rail 开合已迁到 interactionStateStore（物理 key 持久化）：不清会把上一用例
    // 展开的 rail 状态带进下一用例，导致「展开后台任务」按钮不存在。
    resetInteractionStateForTest();
    vi.useFakeTimers();
    scrolledElements = [];
    origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledElements.push(this);
    };
    window.cyberslots = {
      ...window.cyberslots,
      turnUsageCosts: vi.fn().mockResolvedValue([]),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionSetRightPanel: vi.fn().mockResolvedValue(undefined),
      sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;
  });

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
    if (origScrollIntoView) HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    useChatStore.setState({ searchHighlight: null });
    vi.useRealTimers();
  });

  it('子代理卡作为首项被收进多层嵌套 Worked for 后，点击 Rail 自动逐层展开并精确闪亮子卡本体', async () => {
    const now = Date.now();
    // 构造两阶段已完成任务链（外层 Worked for → 内层 Worked for），且子代理卡 m-sub-w2 正好位于首项：
    // 若外层容器未标记 data-worked-group，exact 选择器会误命中外层 Worked for 而停留在折叠态。
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: '审计代码', createdAt: now - 5000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'm-sub-w2',
        turnId: 1,
        toolCallId: 'call-sub-w2',
        toolName: 'invoke_subagent',
        toolKind: 'task',
        title: 'Backend Auditor',
        status: 'completed',
        content: {
          text: 'Wave 2 审计结论',
          subagent: { transcriptIds: ['child-w2'], wave: 2 },
        },
        createdAt: now - 4500,
      } as UnifiedMessage,
      { kind: 'text', id: 't-1', turnId: 1, text: '阶段一完成', streaming: false, createdAt: now - 4000 } as UnifiedMessage,
      {
        kind: 'turn_end',
        id: 'te-1',
        turnId: 1,
        stopReason: 'background',
        backgroundKind: 'task',
        backgroundPending: true,
        durationMs: 1200,
        createdAt: now - 3500,
      } as UnifiedMessage,
      { kind: 'thinking', id: 'th-2', turnId: 2, text: '汇总结果', streaming: false, createdAt: now - 3000 } as UnifiedMessage,
      { kind: 'text', id: 't-2', turnId: 2, text: '全部审计完成。', streaming: false, createdAt: now - 2500 } as UnifiedMessage,
      {
        kind: 'turn_end',
        id: 'te-2',
        turnId: 2,
        stopReason: 'end_turn',
        backgroundKind: 'task',
        backgroundPending: false,
        durationMs: 800,
        createdAt: now - 2000,
      } as UnifiedMessage,
    ];

    const tasks: BackgroundTaskView[] = [
      {
        id: 'subagent:call-sub-w2#wave:2',
        engine: 'antigravity',
        kind: 'subagent',
        status: 'completed',
        title: 'Backend Auditor',
        startedAt: now - 4500,
        updatedAt: now - 1000,
        endedAt: now - 1000,
        elapsedMs: 1500,
        eventCount: 2,
        cancellable: false,
        tracking: 'live',
        source: 'engine',
        link: { toolCallId: 'call-sub-w2' },
      },
    ];

    const prevSettings = useChatStore.getState().settings;
    useChatStore.setState({
      settings: {
        ...(prevSettings ?? {}),
        workspaces: prevSettings?.workspaces ?? [],
        browserUse: prevSettings?.browserUse ?? { enabled: false },
        language: 'zh',
      } as never,
      sessions: [
        {
          id: SID,
          title: 'Worked Locate Test',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'idle',
          createdAt: now - 5000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
          backgroundTasks: { generation: 2, engineStructuralRevision: 2, tasks },
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    // 初始状态：m-sub-w2 被折进外层 Worked for，内层卡本体尚未挂入 DOM
    expect(host.querySelector('[data-msg-id="m-sub-w2"]:not([data-worked-group])')).toBeNull();

    // 打开后台任务 Rail 并点击 Backend Auditor
    const expandRailBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    expect(expandRailBtn).not.toBeNull();
    await act(async () => {
      expandRailBtn.click();
    });
    const taskRow = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Backend Auditor'),
    ) as HTMLButtonElement;
    expect(taskRow).not.toBeNull();

    await act(async () => {
      taskRow.click();
    });

    // 推进 ChatView 检索定时器（允许外层 → 内层两级 Worked for 逐级展开）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    const innerCard = host.querySelector('[data-msg-id="m-sub-w2"]:not([data-worked-group])') as HTMLElement | null;
    expect(innerCard).not.toBeNull();
    expect(innerCard?.classList.contains('search-flash')).toBe(true);
    expect(host.querySelector('[data-worked-group]')?.classList.contains('search-flash')).toBe(false);
    // 仅由 ChatView 唯一平滑滚动定位至精确子节点（不因全局同步兜底产生双滚动）
    expect(scrolledElements).toEqual([innerCard]);
    expect(useChatStore.getState().searchHighlight).toBeNull();
  });

  it('存在同 data-msg-id 的外部视图（如 SideChat / 其余分屏）时，点击 Rail 绝不滚动到外部节点', async () => {
    const now = Date.now();
    const decoy = document.createElement('div');
    decoy.setAttribute('data-msg-id', 'm-sub-iso');
    document.body.appendChild(decoy);

    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-iso', turnId: 1, text: '隔离验证', createdAt: now - 3000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'm-sub-iso',
        turnId: 1,
        toolCallId: 'call-sub-iso',
        toolName: 'invoke_subagent',
        toolKind: 'task',
        title: 'Isolated Subagent',
        status: 'completed',
        content: {
          text: 'Done',
          subagent: { transcriptIds: ['child-iso'], wave: 2 },
        },
        createdAt: now - 2500,
      } as UnifiedMessage,
      { kind: 'text', id: 't-iso', turnId: 1, text: '结束', streaming: false, createdAt: now - 2000 } as UnifiedMessage,
      {
        kind: 'turn_end',
        id: 'te-iso',
        turnId: 1,
        stopReason: 'end_turn',
        durationMs: 500,
        createdAt: now - 1500,
      } as UnifiedMessage,
    ];
    const tasks: BackgroundTaskView[] = [
      {
        id: 'subagent:call-sub-iso#wave:2',
        engine: 'antigravity',
        kind: 'subagent',
        status: 'completed',
        title: 'Isolated Subagent',
        startedAt: now - 2500,
        updatedAt: now - 1500,
        endedAt: now - 1500,
        elapsedMs: 1000,
        eventCount: 2,
        cancellable: false,
        tracking: 'live',
        source: 'engine',
        link: { toolCallId: 'call-sub-iso' },
      },
    ];

    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'Worked Locate Isolated',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'idle',
          createdAt: now - 3000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
          backgroundTasks: { generation: 2, engineStructuralRevision: 2, tasks },
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    const expandRailBtn = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement;
    await act(async () => {
      expandRailBtn.click();
    });
    const taskRow = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Isolated Subagent'),
    ) as HTMLButtonElement;
    await act(async () => {
      taskRow.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    const innerCard = host.querySelector('[data-msg-id="m-sub-iso"]:not([data-worked-group])') as HTMLElement | null;
    expect(innerCard).not.toBeNull();
    expect(scrolledElements).toEqual([innerCard]);
    expect(scrolledElements).not.toContain(decoy);
    expect(decoy.classList.contains('search-flash')).toBe(false);
  });

  it('定位 ToolGroup 内第 2 条思考/工具时只声明式展开 1 次并精确落位闪亮子项（无 4 次开关振荡）', async () => {
    const now = Date.now();
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-tg', turnId: 1, text: '查文件', createdAt: now - 4000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'tc-10',
        turnId: 1,
        toolCallId: 'call-tg-1',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read a.ts',
        status: 'completed',
        content: { filePath: '/repo/a.ts' },
        createdAt: now - 3500,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'tc-2',
        turnId: 1,
        toolCallId: 'call-tg-2',
        toolName: 'grep_search',
        toolKind: 'search',
        title: 'Search target_needle',
        status: 'completed',
        content: { text: 'found' },
        createdAt: now - 3000,
      } as UnifiedMessage,
      { kind: 'text', id: 't-tg', turnId: 1, text: '完毕', streaming: false, createdAt: now - 2000 } as UnifiedMessage,
      {
        kind: 'turn_end',
        id: 'te-tg',
        turnId: 1,
        stopReason: 'end_turn',
        durationMs: 400,
        createdAt: now - 1000,
      } as UnifiedMessage,
    ];

    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'ToolGroup Locate Test',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'idle',
          createdAt: now - 4000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    // 初始收起：ToolSummary 内子节点未挂载
    expect(host.querySelector('[data-msg-id="tc-2"]:not([data-tool-group])')).toBeNull();

    // 触发 searchHighlight 定位到第 2 条 tc-2
    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'tc-2', query: 'target_needle', nonce: 99 },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    const childNode = host.querySelector('[data-msg-id="tc-2"]:not([data-tool-group])') as HTMLElement | null;
    expect(childNode).not.toBeNull();
    expect(childNode?.classList.contains('search-flash')).toBe(true);
    expect(host.querySelector('[data-tool-group]')?.classList.contains('search-flash')).toBe(false);
    expect(scrolledElements).toEqual([childNode]);
    expect(useChatStore.getState().searchHighlight).toBeNull();

    // 用户手动收起 ToolSummary 后再次以新 nonce 定位同一条 tc-2，必须再次自动展开并闪烁
    const summaryBtn = Array.from(host.querySelectorAll('[data-tool-group] button')).find((b) =>
      b.textContent?.includes('Used 2 tools'),
    ) as HTMLButtonElement | undefined;
    expect(summaryBtn).toBeDefined();
    await act(async () => {
      summaryBtn?.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(host.querySelector('[data-msg-id="tc-2"]:not([data-tool-group])')).toBeNull();

    scrolledElements = [];
    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'tc-2', query: 'target_needle', nonce: 100 },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    const reopenedChild = host.querySelector('[data-msg-id="tc-2"]:not([data-tool-group])') as HTMLElement | null;
    expect(reopenedChild).not.toBeNull();
    expect(reopenedChild?.classList.contains('search-flash')).toBe(true);
    expect(scrolledElements).toEqual([reopenedChild]);
  });

  it('长水合延迟后挂载嵌套 WorkedFor -> ToolGroup 时，独立展开预算仍能等到底层子节点而非误闪外层', async () => {
    const now = Date.now();
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'Delayed Hydrate Locate Test',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'idle',
          createdAt: now - 5000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages: [],
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'tc-delayed-2', query: '', nonce: 201 },
      });
    });
    // 消耗前 4 轮水合退避（200 + 300 + 500 + 800 = 1800ms）后消息才水合落盘
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1700);
    });
    const hydratedMsgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u-del', turnId: 1, text: '先派子代理', createdAt: now - 4000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'tc-delayed-1',
        turnId: 1,
        toolCallId: 'call-del-1',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read first.ts',
        status: 'completed',
        content: { filePath: '/repo/first.ts' },
        createdAt: now - 3500,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'tc-delayed-2',
        turnId: 1,
        toolCallId: 'call-del-2',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read second.ts',
        status: 'completed',
        content: { filePath: '/repo/second.ts' },
        createdAt: now - 3200,
      } as UnifiedMessage,
      { kind: 'text', id: 't-del', turnId: 1, text: '已完成。', streaming: false, createdAt: now - 2000 } as UnifiedMessage,
      { kind: 'turn_end', id: 'te-del', turnId: 1, stopReason: 'end_turn', durationMs: 300, createdAt: now - 1000 } as UnifiedMessage,
    ];
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          [SID]: { ...s.ui[SID]!, messages: hydratedMsgs },
        },
      }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });

    const target = host.querySelector('[data-msg-id="tc-delayed-2"]:not([data-tool-group])') as HTMLElement | null;
    expect(target).not.toBeNull();
    expect(target?.classList.contains('search-flash')).toBe(true);
    expect(host.querySelector('[data-worked-group]')?.classList.contains('search-flash')).toBe(false);
    expect(host.querySelector('[data-tool-group]')?.classList.contains('search-flash')).toBe(false);
  });

  it('定位 WorkedFor -> ToolSummary -> SnapshotRun（×2）内第 2 条快照时自动三层展开、精确闪亮并在 240ms 动画落定后二次居中', async () => {
    const now = Date.now();
    const roster =
      'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
      'Subagents (1):\n' +
      '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago';
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-snap', turnId: 1, text: '查同签名快照', createdAt: now - 5000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'r-snap-0',
        turnId: 1,
        toolCallId: 'call-r-snap-0',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read index.ts',
        status: 'completed',
        content: { filePath: '/repo/index.ts' },
        createdAt: now - 4500,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'snap-1',
        turnId: 1,
        toolCallId: 'call-snap-1',
        toolName: 'ListAgents',
        toolKind: 'other',
        title: 'ListAgents',
        status: 'completed',
        content: { text: roster },
        createdAt: now - 4000,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'snap-2',
        turnId: 1,
        toolCallId: 'call-snap-2',
        toolName: 'ListAgents',
        toolKind: 'other',
        title: 'ListAgents',
        status: 'completed',
        content: { text: roster },
        createdAt: now - 3500,
      } as UnifiedMessage,
      { kind: 'text', id: 't-snap', turnId: 1, text: '核查完毕。', streaming: false, createdAt: now - 2000 } as UnifiedMessage,
      { kind: 'turn_end', id: 'te-snap', turnId: 1, stopReason: 'end_turn', durationMs: 600, createdAt: now - 1000 } as UnifiedMessage,
    ];

    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'SnapshotRun Locate Test',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'idle',
          createdAt: now - 5000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    // 模拟 0fr -> 1fr 展开过渡导致的 40px 位置偏移（验证 settleTimer 在 searchHighlight 消费清空后仍能触达二次居中）
    let rectCalls = 0;
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute('data-msg-id') === 'snap-2') {
        rectCalls += 1;
        const y = rectCalls === 1 ? 100 : 148;
        return { x: 0, y, top: y, left: 0, bottom: y + 20, right: 200, width: 200, height: 20, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    };

    try {
      await act(async () => {
        useChatStore.setState({
          searchHighlight: { sessionId: SID, messageId: 'snap-2', query: '', nonce: 301 },
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(380);
      });

      const snapTarget = host.querySelector('[data-msg-id="snap-2"]') as HTMLElement | null;
      expect(snapTarget).not.toBeNull();
      expect(snapTarget?.classList.contains('search-flash')).toBe(true);
      expect(host.querySelector('[data-worked-group]')?.classList.contains('search-flash')).toBe(false);
      expect(host.querySelector('[data-tool-group]')?.classList.contains('search-flash')).toBe(false);
      expect(host.querySelector('[data-snapshot-group]')?.classList.contains('search-flash')).toBe(false);
      expect(useChatStore.getState().searchHighlight).toBeNull();
      expect(scrolledElements).toEqual([snapTarget]);

      // 再推进 150ms（跨过 200ms 命中 + 240ms = 440ms）：Collapsible 动画结束后，settleTimer 必须未被清理并补齐二次居中
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(scrolledElements).toEqual([snapTarget, snapTarget]);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  it('定位进行中 ActivityWindow 内的普通行与 ×N 快照行时精确闪亮窗口内行（不误闪外层 data-tool-group）', async () => {
    const now = Date.now();
    const roster =
      'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
      'Subagents (1):\n' +
      '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago';
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u-aw', turnId: 1, text: '实时运行中', createdAt: now - 3000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'aw-snap-1',
        turnId: 1,
        toolCallId: 'call-aw-1',
        toolName: 'ListAgents',
        toolKind: 'other',
        title: 'ListAgents',
        status: 'completed',
        content: { text: roster },
        createdAt: now - 2500,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'aw-snap-2',
        turnId: 1,
        toolCallId: 'call-aw-2',
        toolName: 'ListAgents',
        toolKind: 'other',
        title: 'ListAgents',
        status: 'completed',
        content: { text: roster },
        createdAt: now - 2400,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'aw-run-3',
        turnId: 1,
        toolCallId: 'call-aw-3',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read live.ts',
        status: 'in_progress',
        content: { filePath: '/repo/live.ts' },
        createdAt: now - 2000,
      } as UnifiedMessage,
    ];

    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'ActivityWindow Locate Test',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'running',
          createdAt: now - 3000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages,
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    // ① 定位进行中条目 aw-run-3：命中 ActivityWindow 内层 data-msg-id，不命中外层 data-tool-group
    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'aw-run-3', query: '', nonce: 401 },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const liveRow = host.querySelector('[data-msg-id="aw-run-3"]:not([data-tool-group])') as HTMLElement | null;
    expect(liveRow).not.toBeNull();
    expect(liveRow?.classList.contains('search-flash')).toBe(true);
    expect(host.querySelector('[data-tool-group]')?.classList.contains('search-flash')).toBe(false);

    // ② 定位 ActivityWindow 内 ×2 合并快照行 aw-snap-2：命中窗口内 data-message-ids 行，不命中外层 data-tool-group
    scrolledElements = [];
    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'aw-snap-2', query: '', nonce: 402 },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const innerSnapRow = Array.from(host.querySelectorAll('[data-tool-group] [data-message-ids~="aw-snap-2"]')).pop() as HTMLElement | undefined;
    expect(innerSnapRow).toBeDefined();
    expect(innerSnapRow?.classList.contains('search-flash')).toBe(true);
    expect(host.querySelector('[data-tool-group]')?.classList.contains('search-flash')).toBe(false);
    expect(scrolledElements).toEqual([innerSnapRow]);

    // ③ 1000ms 后同目标再次定位：per-node 定时器重置为完整 2000ms，在 2100ms 仍保持闪烁、3100ms 后才摘除
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'aw-snap-2', query: '', nonce: 403 },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(innerSnapRow?.classList.contains('search-flash')).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(innerSnapRow?.classList.contains('search-flash')).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(innerSnapRow?.classList.contains('search-flash')).toBe(false);
  });

  it('220ms collapsing 过渡期内定位组内工具：立即取消收拢遮罩并精确闪亮 ToolSummary 子项', async () => {
    const now = Date.now();
    const runningMsgs: UnifiedMessage[] = [
      { kind: 'user', id: 'u-col', turnId: 1, text: '收拢窗口期定位', createdAt: now - 3000 } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'col-1',
        turnId: 1,
        toolCallId: 'call-col-1',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read c1.ts',
        status: 'completed',
        content: { filePath: '/repo/c1.ts' },
        createdAt: now - 2500,
      } as UnifiedMessage,
      {
        kind: 'tool_call',
        id: 'col-2',
        turnId: 1,
        toolCallId: 'call-col-2',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'Read c2.ts',
        status: 'in_progress',
        content: { filePath: '/repo/c2.ts' },
        createdAt: now - 2000,
      } as UnifiedMessage,
    ];

    useChatStore.setState({
      sessions: [
        {
          id: SID,
          title: 'Collapsing Locate Test',
          cwd: '/repo',
          chatMode: 'work',
          engine: 'antigravity',
          status: 'running',
          createdAt: now - 3000,
          updatedAt: now,
        } as unknown as SessionMeta,
      ],
      rightPanels: { [SID]: { open: false, activeTab: 'files' } },
      ui: {
        [SID]: {
          hydrated: true,
          messages: runningMsgs,
          models: { current: 'default', available: ['default'] },
          modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
          commands: [],
        },
      } as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<ChatView sessionId={SID} />);
    });

    // 组结束并紧跟正文 → 进入 220ms collapsing 过渡期（存在 [data-tool-divider]）
    const settledMsgs: UnifiedMessage[] = [
      runningMsgs[0]!,
      runningMsgs[1]!,
      { ...runningMsgs[2]!, status: 'completed' } as UnifiedMessage,
      { kind: 'text', id: 't-col-end', turnId: 1, text: '结束了。', streaming: false, createdAt: now - 1000 } as UnifiedMessage,
    ];
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === SID ? { ...m, status: 'idle' } : m)),
        ui: { ...s.ui, [SID]: { ...s.ui[SID]!, messages: settledMsgs } },
      }));
    });
    expect(host.querySelector('[data-tool-divider]')).not.toBeNull();

    // 在 220ms 内触发定位到 col-2：必须立刻清除 collapsing 并在 ToolSummary 子节点挂稳 search-flash
    await act(async () => {
      useChatStore.setState({
        searchHighlight: { sessionId: SID, messageId: 'col-2', query: '', nonce: 501 },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(220);
    });

    expect(host.querySelector('[data-tool-divider]')).toBeNull();
    const matches = Array.from(host.querySelectorAll('[data-msg-id="col-2"]:not([data-tool-group])')) as HTMLElement[];
    expect(matches).toHaveLength(1);
    expect(matches[0]!.classList.contains('search-flash')).toBe(true);
    // 跨过 220ms collapsing 计时器后，节点仍然在 DOM 中且保持闪烁
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(matches[0]!.isConnected).toBe(true);
    expect(matches[0]!.classList.contains('search-flash')).toBe(true);
  });
});
