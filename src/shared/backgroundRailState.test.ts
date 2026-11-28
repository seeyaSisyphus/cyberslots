import { describe, expect, it } from 'vitest';

import { computeBackgroundRailState, deriveBackgroundTasks } from './backgroundRailState';

const monitor = {
  kind: 'command' as const,
  target: 'npm run dev',
  timeoutMs: 300_000,
  eventCount: 2,
  lastEvent: 'VITE ready',
};

describe('computeBackgroundRailState', () => {
  it('桌面 Monitor 形状：content.monitor + content.elapsedMs', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'm1',
        title: '等待 dev server',
        status: 'in_progress',
        createdAt: 100,
        content: { monitor, elapsedMs: 1200 },
      },
    ]);
    expect(state).toMatchObject({
      selectedMessageId: 'm1',
      selectedIndex: 0,
      runningCount: 1,
      tasks: [
        {
          messageId: 'm1',
          kind: 'monitor',
          title: '等待 dev server',
          status: 'in_progress',
          elapsedTimeMs: 1200,
          detail: 'VITE ready',
          eventCount: 2,
        },
      ],
    });
  });

  it('移动端 Monitor 形状：顶层 monitor / elapsedMs', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'm2',
        title: '监听 WS',
        status: 'in_progress',
        createdAt: 200,
        monitor: { ...monitor, kind: 'ws', target: 'wss://example.test', lastEvent: 'frame-1' },
        elapsedMs: 2500,
      },
    ]);
    expect(state?.tasks[0]).toMatchObject({
      kind: 'monitor',
      title: '监听 WS',
      detail: 'frame-1',
      elapsedTimeMs: 2500,
    });
  });

  it('后台 Bash / 异步子代理：按 background 标记分类', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'b1',
        title: 'npm run build',
        toolKind: 'execute',
        status: 'in_progress',
        createdAt: 1,
        content: { background: true, command: 'npm run build' },
      },
      {
        kind: 'tool_call',
        id: 's1',
        title: '审计代码',
        toolKind: 'task',
        status: 'pending',
        createdAt: 2,
        content: { background: true, subagent: {} },
      },
    ]);
    expect(state?.tasks.map((t) => t.kind)).toEqual(['command', 'subagent']);
    expect(state?.runningCount).toBe(2);
    expect(state?.selectedMessageId).toBe('s1');
  });

  it('排除 Workflow（由 WorkflowRail 专门承载）', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'w1',
        title: 'Workflow',
        toolKind: 'workflow',
        status: 'in_progress',
        createdAt: 1,
        content: { workflow: { name: 'wf', status: 'in_progress' } },
      },
    ]);
    expect(state).toBeNull();
  });

  it('排除 Tower 专属 rail 任务（双端结构），普通子代理仍保留', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'tower-desktop',
        title: 'Tower task · M12 review',
        toolKind: 'task',
        status: 'in_progress',
        content: { background: true, subagent: { agentType: 'tower-worker' } },
      },
      {
        kind: 'tool_call',
        id: 'tower-mobile',
        title: '塔任务 · M13 review',
        toolKind: 'task',
        status: 'in_progress',
        background: true,
        task: { subagent: { agentType: 'tower-worker' } },
      },
      {
        kind: 'tool_call',
        id: 'swarm-desktop',
        title: 'backend-rpc',
        toolKind: 'task',
        status: 'in_progress',
        content: { background: true, subagent: { agentType: 'swarm-worker' } },
      },
      {
        kind: 'tool_call',
        id: 'swarm-mobile',
        title: 'i18n-dict',
        toolKind: 'task',
        status: 'in_progress',
        background: true,
        task: { subagent: { agentType: 'swarm-worker' } },
      },
      {
        kind: 'tool_call',
        id: 'ordinary',
        title: '普通子代理',
        toolKind: 'task',
        status: 'in_progress',
        content: { background: true, subagent: { agentType: 'explore' } },
      },
    ]);
    expect(state?.tasks.map((task) => task.messageId)).toEqual(['ordinary']);
  });

  it('终态不进入 rail；无活跃任务返回 null', () => {
    expect(
      computeBackgroundRailState([
        {
          kind: 'tool_call',
          id: 'm1',
          title: 'done',
          status: 'completed',
          createdAt: 1,
          content: { monitor },
        },
      ]),
    ).toBeNull();
    expect(computeBackgroundRailState([])).toBeNull();
  });

  it('重启兜底收尾的后台卡不再进入 rail，真实在途卡仍保留', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'desktop-settled',
        toolKind: 'execute',
        status: 'in_progress',
        content: { background: true, bgFallbackSettled: true },
      },
      {
        kind: 'tool_call',
        id: 'mobile-settled',
        toolKind: 'execute',
        status: 'in_progress',
        background: true,
        bgFallbackSettled: true,
      },
      {
        kind: 'tool_call',
        id: 'live',
        toolKind: 'execute',
        status: 'in_progress',
        content: { background: true },
      },
    ]);
    expect(state?.tasks.map((task) => task.messageId)).toEqual(['live']);
  });

  it('多任务按创建时间排序，默认选最新', () => {
    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'old',
        title: 'old',
        status: 'in_progress',
        createdAt: 10,
        content: { monitor },
      },
      {
        kind: 'tool_call',
        id: 'new',
        title: 'new',
        status: 'in_progress',
        createdAt: 20,
        content: { monitor },
      },
    ]);
    expect(state?.tasks.map((t) => t.messageId)).toEqual(['old', 'new']);
    expect(state?.selectedMessageId).toBe('new');
    expect(state?.selectedIndex).toBe(1);
  });

  it('排除 bgWait 等待卡；title 兜底取 monitor.target / content.command', () => {
    expect(
      computeBackgroundRailState([
        { kind: 'tool_call', id: 'wait', status: 'in_progress', content: { background: true, bgWait: true } },
      ]),
    ).toBeNull();

    const state = computeBackgroundRailState([
      {
        kind: 'tool_call',
        id: 'm',
        status: 'in_progress',
        createdAt: 1,
        content: { monitor: { kind: 'ws', target: 'wss://x', timeoutMs: 1 } },
      },
      {
        kind: 'tool_call',
        id: 'b',
        toolKind: 'execute',
        status: 'in_progress',
        createdAt: 2,
        content: { background: true, command: 'npm run build' },
      },
    ]);
    expect(state?.tasks.map((t) => t.title)).toEqual(['wss://x', 'npm run build']);
  });
});

describe('deriveBackgroundTasks', () => {
  it('Monitor 卡 → 统一任务（source derived / link.messageId / progressText / eventCount）', () => {
    const tasks = deriveBackgroundTasks(
      [
        {
          kind: 'tool_call',
          id: 'm1',
          title: '等待 dev server',
          status: 'in_progress',
          createdAt: 100,
          content: { monitor, elapsedMs: 1200 },
        },
      ],
      5000,
      'claude',
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'm1',
      engine: 'claude',
      kind: 'monitor',
      status: 'running',
      title: '等待 dev server',
      startedAt: 100,
      elapsedMs: 1200,
      progressText: 'VITE ready',
      eventCount: 2,
      cancellable: false,
      tracking: 'detached',
      link: { messageId: 'm1' },
      source: 'derived',
    });
  });

  it('后台 Bash → shell；异步子代理 → subagent；其余 background 卡 → other', () => {
    const tasks = deriveBackgroundTasks([
      {
        kind: 'tool_call',
        id: 'b1',
        title: 'npm run build',
        toolKind: 'execute',
        status: 'in_progress',
        createdAt: 1,
        content: { background: true, command: 'npm run build' },
      },
      {
        kind: 'tool_call',
        id: 's1',
        title: '审计代码',
        toolKind: 'task',
        status: 'pending',
        createdAt: 2,
        content: { background: true, subagent: {} },
      },
      {
        kind: 'tool_call',
        id: 'o1',
        title: '后台工作',
        status: 'in_progress',
        createdAt: 3,
        content: { background: true },
      },
    ]);
    expect(tasks.map((t) => [t.id, t.kind, t.status])).toEqual([
      ['b1', 'shell', 'running'],
      ['s1', 'subagent', 'running'],
      ['o1', 'other', 'running'],
    ]);
    expect(tasks.map((t) => t.link?.messageId)).toEqual(['b1', 's1', 'o1']);
  });

  it('无活跃任务 / 排除 Workflow 与 bgWait 卡 → 空数组', () => {
    expect(deriveBackgroundTasks([])).toEqual([]);
    expect(
      deriveBackgroundTasks([
        {
          kind: 'tool_call',
          id: 'w1',
          toolKind: 'workflow',
          status: 'in_progress',
          content: { workflow: {} },
        },
        { kind: 'tool_call', id: 'wait', status: 'in_progress', content: { background: true, bgWait: true } },
        { kind: 'tool_call', id: 'done', status: 'completed', content: { monitor } },
      ]),
    ).toEqual([]);
  });

  it('createdAt 缺省时不伪造 startedAt；elapsedMs 缺省时省略', () => {
    const [task] = deriveBackgroundTasks(
      [{ kind: 'tool_call', id: 'm', status: 'in_progress', content: { monitor } }],
      9000,
    );
    expect(task).toBeDefined();
    expect(task!.startedAt).toBeUndefined();
    expect(task!.elapsedMs).toBeUndefined();
    expect(task!.updatedAt).toBe(9000);
  });

  it('排除 xagent 宿主子代理卡（始终由 BackgroundTaskRegistry owner:host 投影，避免合并派生时双份展示）', () => {
    const tasks = deriveBackgroundTasks([
      {
        kind: 'tool_call',
        id: 'x1',
        toolName: 'xagent',
        toolKind: 'task',
        title: 'cross-engine audit',
        status: 'in_progress',
        content: { background: true, subagent: { agentType: 'Claude' } },
      },
      {
        kind: 'tool_call',
        id: 'm1',
        toolName: 'Monitor',
        title: 'watch dev',
        status: 'in_progress',
        content: { monitor },
      },
    ]);
    expect(tasks.map((t) => t.id)).toEqual(['m1']);
  });
});
