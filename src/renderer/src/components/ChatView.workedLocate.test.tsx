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
import ChatView from './ChatView';

const SID = 'sess-desktop-worked-locate';
const roots: Root[] = [];

describe('ChatView + BackgroundRail 点击已折叠进 Worked for 的子代理卡定位', () => {
  let origScrollIntoView: typeof HTMLElement.prototype.scrollIntoView | undefined;
  let scrolledElements: HTMLElement[] = [];

  beforeEach(() => {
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
});
