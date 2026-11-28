/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';


const scrollIntoViewSpy = vi.fn();
Element.prototype.scrollIntoView = scrollIntoViewSpy;

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';
import type { RemoteMessage, SessionRuntimeView } from '../rpc/protocol';

const callMock = vi.spyOn(client, 'call');

const sampleMessages: RemoteMessage[] = [
  { id: 'm-target-1', turnId: 1, kind: 'user', text: '搜索定位第一问', createdAt: 1000 },
  { id: 'm-ans-1', turnId: 1, kind: 'text', text: '这是回答内容', streaming: false, createdAt: 1010 },
  { id: 'm-target-2', turnId: 2, kind: 'user', text: '这是第二问', createdAt: 2000 },
];

describe('SessionPage search highlight & scroll positioning', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);

    useRemoteStore.setState({
      sessions: [
        {
          id: 'sess-highlight-1',
          engine: 'kimi',
          title: '搜索测试会话',
          cwd: '/test',
          status: 'idle',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: Date.now(),
        },
      ],
      runtimeBySession: {
        'sess-highlight-1': {
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        } as unknown as SessionRuntimeView,
      },
      sessionsLoaded: true,
      connState: 'ready',
    });

    callMock.mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return { total: sampleMessages.length, items: sampleMessages };
      }
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        };
      }
      if (method === 'session.getUserImages') return {};
      if (method === 'session.getMeta') {
        return {
          id: 'sess-highlight-1',
          engine: 'kimi',
          title: '搜索测试会话',
          cwd: '/test',
          status: 'idle',
        };
      }
      return {};
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('点击搜索结果携带 messageId 进入会话：由定位事务接管落位并闪烁高亮', async () => {
    // 设置搜索高亮信号
    useRemoteStore.getState().setSearchHighlight({
      sessionId: 'sess-highlight-1',
      messageId: 'm-target-1',
      nonce: 12345,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-highlight-1" />);
    });

    // 触发消息渲染与定位定时器
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    // 目标节点存在，且由定位事务挂上 search-flash 脉冲高亮（落点 + 高亮原子完成）
    const targetEl = host.querySelector('[data-msg-id="m-target-1"]');
    expect(targetEl).not.toBeNull();
    expect(targetEl?.classList.contains('search-flash')).toBe(true);

    // 定位事务不再走 scrollIntoView 老路径（同会话第二套定位循环已消灭）：
    // 本用例的 jsdom 无布局引擎，目标坐标与视口重合（距离 < 48px）→ 事务直接瞬移收口。
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    const scroller = host.querySelector('.session-scroll') as HTMLElement | null;
    expect(scroller).not.toBeNull();

    // 验证高亮信号已被成功消费清空
    expect(useRemoteStore.getState().searchHighlight).toBeNull();

    // 2 秒后事务自己的定时器摘掉高亮（观感与旧实现一致）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(targetEl?.classList.contains('search-flash')).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('点击后台任务行条中已折进 Worked for（含超窗口裁剪条目）的续跑子代理：自动展开并精确闪亮子卡本体', async () => {
    const now = Date.now();
    const earlyThinking: RemoteMessage[] = Array.from({ length: 125 }, (_, i) => ({
      id: `th-pad-${i}`,
      turnId: 1,
      kind: 'thinking',
      text: `过程思考 ${i}`,
      streaming: false,
      createdAt: 100 + i,
    })) as RemoteMessage[];
    const foldedMessages: RemoteMessage[] = [
      { id: 'u-w', turnId: 1, kind: 'user', text: '派发并在结束后查看', createdAt: 1 },
      {
        id: 'm-sub-folded',
        turnId: 1,
        toolCallId: 'call-sub-w2',
        toolName: 'invoke_subagent',
        toolKind: 'task',
        kind: 'tool_call',
        title: 'Folded Auditor',
        status: 'completed',
        detail: 'Wave 2 审计报告',
        task: { subagent: { transcriptIds: ['c-folded'], wave: 2 } },
        createdAt: 10,
      } as RemoteMessage,
      ...earlyThinking,
      { id: 't-final-1', turnId: 1, kind: 'text', text: '最终总结已交付。', streaming: false, createdAt: 1000 },
      { id: 'te-w', turnId: 1, kind: 'turn_end', durationMs: 2500, createdAt: 1010 } as RemoteMessage,
    ];
    const runtimeWithTask = {
      models: { current: 'gpt-5', available: ['gpt-5'] },
      modes: { current: 'default', available: ['default'], planMode: false },
      hasEngineBackgroundLedger: true,
      backgroundTasks: [
        {
          id: 'subagent:call-sub-w2#wave:2',
          engine: 'antigravity',
          kind: 'subagent',
          status: 'completed',
          title: 'Folded Auditor',
          toolCallId: 'call-sub-w2',
          elapsedMs: 1200,
          settledAgoMs: 500,
          eventCount: 3,
          cancellable: false,
          source: 'engine',
        },
      ],
    };

    callMock.mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return { total: foldedMessages.length, items: foldedMessages };
      }
      if (method === 'session.getRuntime') return runtimeWithTask;
      if (method === 'session.getUserImages') return {};
      if (method === 'session.getMeta') {
        return {
          id: 'sess-highlight-1',
          engine: 'antigravity',
          title: 'Worked 折叠定位测试',
          cwd: '/test',
          status: 'idle',
        };
      }
      return {};
    });

    useRemoteStore.setState({
      sessions: [
        {
          id: 'sess-highlight-1',
          engine: 'antigravity',
          title: 'Worked 折叠定位测试',
          cwd: '/test',
          status: 'idle',
          chatMode: 'work',
          modelId: 'default',
          permissionMode: 'default',
          planMode: false,
          pinned: false,
          updatedAt: now,
        },
      ],
      runtimeBySession: {
        'sess-highlight-1': runtimeWithTask as unknown as SessionRuntimeView,
      },
      searchHighlight: null,
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-highlight-1" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // 初始折叠态：只有一个外层 worked 容器带着 data-msg-id="m-sub-folded"（无独立内层子卡），且内含 125+ 条过程
    expect(host.querySelectorAll('[data-msg-id="m-sub-folded"]')).toHaveLength(1);
    const outerWrapper = host.querySelector('[data-msg-id="m-sub-folded"]') as HTMLElement;
    expect(outerWrapper.textContent).toContain('Worked for');

    // 展开后台任务行条并点击 Folded Auditor（即使它处于 Worked for 内层 TailWindow 120 条之外的下标 0）
    const railToggle = host.querySelector('button[aria-label="展开后台任务"]') as HTMLButtonElement | null;
    expect(railToggle).not.toBeNull();
    await act(async () => {
      railToggle!.click();
    });
    const taskBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Folded Auditor'),
    ) as HTMLButtonElement | undefined;
    expect(taskBtn).toBeTruthy();

    await act(async () => {
      taskBtn!.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });

    // WorkedForRow 自动展开且 TailWindow 自动前放下标 0，精确内层子卡挂载并独占 search-flash
    const matches = Array.from(host.querySelectorAll('[data-msg-id="m-sub-folded"]')) as HTMLElement[];
    expect(matches.length).toBe(2);
    const innerCard = matches[matches.length - 1]!;
    expect(innerCard.textContent).toContain('Folded Auditor');
    expect(innerCard.classList.contains('search-flash')).toBe(true);
    expect(outerWrapper.classList.contains('search-flash')).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
