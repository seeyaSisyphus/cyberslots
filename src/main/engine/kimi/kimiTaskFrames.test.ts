/**
 * Kimi 2.5 扁平任务帧（`task` / `task.list`）行为锚点 —— G1 / G2 / G3。
 *
 * 协议事实（kimi-code 2.5 KAP，实测 wire）：
 *  - `type:'task'` 是**全量状态**（status running|ended，ended 带 outcome），
 *    **所有任务都发（前台也发）**，`detached` 才是唯一后台判据；
 *  - `type:'task.list'` 是某 agent 当前**未终态任务全量**，语义 replaces the client
 *    list，且恒在 `transcript.reset` 之前（reset 快照**没有** tasks 键）；
 *  - transcript 线没有 `task.upsert`，扁平帧是 2.5 上后台账本 / 子代理卡的唯一来源。
 *
 * 这一组刻意喂**原始帧**（公开 `onWsMessage` / `onEvent`）而不是合成 ingress 事件：
 * 缺口全在「帧 → 实体 → 账本」的转换层，合成事件会把该层短路掉（R3-08 门禁半瞎）。
 *
 * 每个用例都标注了「改坏点」——删掉对应实现该用例必须红（spec §10）。
 */
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { compatAudit } from '../compatAudit';
import { KimiKapAdapter } from './KimiKapAdapter';
import { FakeKapHost } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
type Json = Record<string, unknown>;

/** 私有面访问（仅测试；与 KimiKapAdapter.test.ts 同风格，不用 any）。 */
type ProjectionProbe = {
  tasks: Map<string, { state: string; registered: boolean; kind: string }>;
  lostTasks: Map<string, unknown>;
};

type Internals = {
  sessionId: string;
  api(method: string, path: string, body?: Json): Promise<unknown>;
  onWsMessage(msg: Json): void;
  onEvent(type: string, p: Json): void;
  transcriptIngress: { projection(agentId: string): ProjectionProbe };
  pendingTaskFrames: Map<string, unknown>;
  bg: { alive: number; hasPending(): boolean };
  turnWatchdog: { feed(): void };
  /** 派发回执登记（spawned 时写入）——T3-a 需要用它在不重发 tool.call.started 的
   *  toolClosed 重放形状下构造「回执先到」。 */
  bgReceiptToolCalls: Set<string>;
  drainLedgerForGeneration(): void;
};

function makeHarness(cwd = '/repo'): {
  adapter: KimiKapAdapter;
  as: Internals;
  events: EngineEvent[];
} {
  const events: EngineEvent[] = [];
  const adapter = new KimiKapAdapter({ host: new FakeKapHost(), cwd }, (e) => events.push(e));
  Reflect.set(adapter, 'sessionId', 'sess-1');
  Reflect.set(adapter, 'api', async () => ({}));
  const as: Internals = {
    get sessionId() {
      return Reflect.get(adapter, 'sessionId') as string;
    },
    set sessionId(v: string) {
      Reflect.set(adapter, 'sessionId', v);
    },
    api: (method, path, body) => (Reflect.get(adapter, 'api') as Internals['api']).call(adapter, method, path, body),
    onWsMessage: (msg) => (Reflect.get(adapter, 'onWsMessage') as Internals['onWsMessage']).call(adapter, msg),
    onEvent: (type, p) => (Reflect.get(adapter, 'onEvent') as Internals['onEvent']).call(adapter, type, p),
    get transcriptIngress() {
      return Reflect.get(adapter, 'transcriptIngress') as Internals['transcriptIngress'];
    },
    get pendingTaskFrames() {
      return Reflect.get(adapter, 'pendingTaskFrames') as Internals['pendingTaskFrames'];
    },
    get bg() {
      return Reflect.get(adapter, 'bg') as Internals['bg'];
    },
    get turnWatchdog() {
      return Reflect.get(adapter, 'turnWatchdog') as Internals['turnWatchdog'];
    },
    get bgReceiptToolCalls() {
      return Reflect.get(adapter, 'bgReceiptToolCalls') as Internals['bgReceiptToolCalls'];
    },
    drainLedgerForGeneration: () =>
      (Reflect.get(adapter, 'drainLedgerForGeneration') as Internals['drainLedgerForGeneration']).call(adapter),
  };
  return { adapter, as, events };
}

const taskFrame = (over: Json = {}): Json => ({
  type: 'task',
  session_id: 'sess-1',
  agent_id: 'main',
  status: 'running',
  detached: true,
  ...over,
});

const taskListFrame = (over: Json = {}): Json => ({
  type: 'task.list',
  session_id: 'sess-1',
  agent_id: 'main',
  tasks: [],
  ...over,
});

/** 2.6 Conversation v1 `turns` 快照帧（只承载对话回合与 items，无 tasks 键）。 */
const turnsFrame = (turns: Json[] = []): Json => ({
  type: 'turns',
  session_id: 'sess-1',
  agent_id: 'main',
  event_created_at: '2026-11-16T00:00:00.000Z',
  turns,
  has_more: false,
});

const bgStatuses = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');
const detailUpserts = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> => e.type === 'background.task.upsert',
  );
const detailSettles = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.settled' }> => e.type === 'background.task.settled',
  );
const detailResets = (events: EngineEvent[]) => events.filter((e) => e.type === 'background.task.reset');
const upserts = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
const backgroundEvents = (events: EngineEvent[]) => events.filter((e) => e.type.startsWith('background.'));

// ------------------------------------------------------------------ G1 后台 shell / other

describe('G1：扁平 task 帧（shell / other 入账 / 标题 / 后台闸门）', () => {
  it('T1-a detached shell 帧 → 账本 started + rail 明细（标题/kind/link）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(
      taskFrame({
        task_id: 'bash-1',
        kind: 'shell',
        detached: true,
        description: '跑全量测试',
        command: 'npm test',
        parent_tool_call_id: 'call-bash-1',
      }),
    );
    // 改坏点：恢复 onTaskFrame 的 kind==='subagent' 门 → 这里 0 事件。
    expect(bgStatuses(events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    const ups = detailUpserts(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.task).toMatchObject({
      id: 'kimi:bash-1',
      kind: 'shell',
      title: '跑全量测试',
      link: { toolCallId: 'call-bash-1' },
    });
    await adapter.dispose();
  });

  it('T1-b description 缺失：标题回退 shellCommandLabel（单行、剥 cd/壳）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(
      taskFrame({
        task_id: 'bash-2',
        kind: 'shell',
        detached: true,
        command: 'cd /repo && npm run build\nrm -rf x',
        parent_tool_call_id: 'call-bash-2',
      }),
    );
    const title = detailUpserts(events)[0]?.task.title;
    // 改坏点：用 shellCommandTitle（不切首行）或直接塞 command → 断言红。
    expect(title).toBe('npm run build');
    expect(title).not.toContain('\n');
    expect(title).not.toContain('rm -rf x');
    await adapter.dispose();
  });

  it('T1-c kind=other 无父调用：入账为 job、无 link', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(
      taskFrame({ task_id: 'other-1', kind: 'other', detached: true, description: '是否继续？' }),
    );
    expect(bgStatuses(events).map((e) => e.change)).toEqual(['started']);
    const task = detailUpserts(events)[0]?.task;
    expect(task).toMatchObject({ id: 'kimi:other-1', kind: 'job', title: '是否继续？' });
    expect(task?.link).toBeUndefined();
    await adapter.dispose();
  });

  it('T1-g 超长单行命令：标题按契约 199 压到 60 字内且无换行', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(
      taskFrame({
        task_id: 'bash-long',
        kind: 'shell',
        detached: true,
        command: 'x'.repeat(200),
      }),
    );
    const title = detailUpserts(events)[0]?.task.title ?? '';
    // 改坏点：删掉 buildKapTask 的 truncateOneLine(…, 60) → 200 字标题，红。
    // 共享件口径是「60 字正文 + 尾随省略号」，故总长上限 61（与 claude 占位卡同源）。
    expect(title).toHaveLength(61);
    expect((title.endsWith('…') ? title.slice(0, -1) : title).length).toBeLessThanOrEqual(60);
    expect(title).not.toContain('\n');
    await adapter.dispose();
  });

  it('T1-d shell ended/completed：alive 归零，但 pending+1（引擎自起接续回合）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(taskFrame({ task_id: 'bash-1', kind: 'shell', description: '跑全量测试' }));
    as.onWsMessage(
      taskFrame({ task_id: 'bash-1', kind: 'shell', status: 'ended', outcome: 'completed' }),
    );
    // 改坏点：按 info.kind 收窄 expectContinuation（shell 不进 pending）→ pending 0，红。
    // 引擎事实：fireTerminalEffects → notifyAgentTask 对所有 detached kind 都自起接续回合。
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    expect(detailSettles(events).map((e) => [e.taskId, e.status])).toEqual([['kimi:bash-1', 'completed']]);
    expect(as.bg.hasPending()).toBe(true);
    await adapter.dispose();
  });

  it('T1-h 已登记任务收到不带 detached 的 ended 帧 → 仍 emit terminated、alive 归 0', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(
      taskFrame({ task_id: 'bash-nodet', kind: 'shell', detached: true, description: '终态帧缺 detached' }),
    );
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1 });
    // 2.5 真帧样本里 task 帧没有 detached 字段（spec F3）：缺省时 buildKapTask 对
    // shell 判 false，若早退只看 detached，已登记任务会被前台早退吃掉 → 账本永久卡死。
    as.onWsMessage({
      type: 'task',
      session_id: 'sess-1',
      agent_id: 'main',
      task_id: 'bash-nodet',
      kind: 'shell',
      status: 'ended',
      outcome: 'completed',
    });
    // 改坏点：早退条件去掉 `prev?.registered !== true` / 终态分支改回 `detached && registered`
    // → 无 terminated、alive 留在 1，红。
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0 });
    expect(as.transcriptIngress.projection('main').tasks.get('bash-nodet')?.state).toBe('completed');
    expect(as.transcriptIngress.projection('main').tasks.get('bash-nodet')?.registered).toBe(false);
    await adapter.dispose();
  });

  it('T1-e 前台 shell 无任何事件/无投影条目；同 task_id 转后台后恰好一次 started', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(taskFrame({ task_id: 'bash-fg', kind: 'shell', detached: false, description: '前台' }));
    // 改坏点：删掉 processTask 的 `!detached && kind!=='subagent'` 早退 → 会长出条目。
    expect(events).toHaveLength(0);
    expect(as.transcriptIngress.projection('main').tasks.has('bash-fg')).toBe(false);

    // detached 可在生命周期内 false→true（Ctrl+B / 超时转后台补发新帧）。
    // 改坏点：在适配器侧按 detached 过滤 → 这一帧被丢，下面 0 started，红。
    as.onWsMessage(taskFrame({ task_id: 'bash-fg', kind: 'shell', detached: true, description: '转后台' }));
    expect(bgStatuses(events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    expect(as.transcriptIngress.projection('main').tasks.get('bash-fg')?.state).toBe('running');
    await adapter.dispose();
  });

  it('T1-f 引擎侧归档：账本 rollback + rail 明细 reset（alive/pending 归零）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(taskFrame({ task_id: 'bash-arch', kind: 'shell', description: '归档时还在跑' }));
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1 });
    as.onWsMessage({
      type: 'event.session.archived',
      session_id: '__global__',
      payload: { sessionId: 'sess-1' },
    });
    // 改坏点：删掉 onSessionTerminatedByEngine 里的 bg.rollback()/resetBackgroundTaskDetails()
    // → alive 永久 1、rail 明细滞留。
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(detailResets(events)).toHaveLength(1);
    await adapter.dispose();
  });
});

// ------------------------------------------------------------------ G2 task.list 对账

describe('G2：task.list 对账（冷启动补种 / 缺席 lost / per-agent 隔离）', () => {
  it('T2-a 冷启动 task.list 含 running shell → 补种入账，不进 pending 门', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(
      taskListFrame({
        tasks: [
          {
            task_id: 'bash-list',
            kind: 'shell',
            status: 'running',
            detached: true,
            description: '列表种子',
            parent_tool_call_id: 'call-list',
          },
        ],
      }),
    );
    // 改坏点：让 list 条目走 pending 门（冷启动无 tool.call.started 重放 → 永久滞留）。
    expect(bgStatuses(events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    expect(detailUpserts(events)[0]?.task).toMatchObject({
      id: 'kimi:bash-list',
      title: '列表种子',
      link: { toolCallId: 'call-list' },
    });
    expect(as.pendingTaskFrames.size).toBe(0);
    await adapter.dispose();
  });

  it('T2-b 已登记任务从后续 list 缺席 → 2s 后 lost（不是 completed）', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(
        taskListFrame({
          tasks: [{ task_id: 'bash-gone', kind: 'shell', status: 'running', detached: true, description: '断线期间结束' }],
        }),
      );
      as.onWsMessage(taskListFrame({ tasks: [] }));
      await vi.advanceTimersByTimeAsync(2_100);
      // 改坏点：不实现缺席清扫 → 无 terminated。
      expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0 });
      expect(detailSettles(events).map((e) => [e.taskId, e.status])).toEqual([['kimi:bash-gone', 'lost']]);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2-c 未登记（前台归并子代理）不在 list 里 → 不得被判 failed', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onEvent('tool.call.started', {
        toolCallId: 'tc-front',
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: '前台子代理' },
      });
      as.onWsMessage(
        taskFrame({
          task_id: 'agent-front',
          kind: 'subagent',
          child_agent_id: 'agent-front',
          parent_tool_call_id: 'tc-front',
          detached: false,
          description: '前台子代理',
        }),
      );
      expect(as.transcriptIngress.projection('main').tasks.get('agent-front')?.registered).toBe(false);
      as.onWsMessage(taskListFrame({ tasks: [] }));
      await vi.advanceTimersByTimeAsync(2_100);
      // 改坏点：去掉 registered !== true 的过滤 → 重放出来的卡被翻成 failed。
      expect(upserts(events).some((e) => e.status === 'failed')).toBe(false);
      expect(backgroundEvents(events)).toHaveLength(0);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2-d list 里的 subagent 条目按 parent_tool_call_id 归并父卡（无孤儿卡）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-list',
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'coder', prompt: '列表子代理' },
    });
    as.onWsMessage(
      taskListFrame({
        tasks: [
          {
            task_id: 'agent-list',
            kind: 'subagent',
            status: 'running',
            detached: false,
            child_agent_id: 'agent-list',
            parent_tool_call_id: 'tc-list',
            description: '列表子代理',
          },
        ],
      }),
    );
    const cards = upserts(events);
    // 改坏点：不把 parentToolCallId 传进实体 → 只开 subagent:<id> 孤儿卡。
    expect(cards.some((e) => e.toolCallId === 'tc-list' && e.status === 'in_progress')).toBe(true);
    expect(cards.some((e) => e.toolCallId.startsWith('subagent:'))).toBe(false);
    await adapter.dispose();
  });

  it('T2-e 2.6 真形状 turns 快照（无 tasks）不清扫在跑任务', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(taskFrame({ task_id: 'bash-reset', kind: 'shell', description: '重连时仍在跑' }));
      expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1 });
      events.length = 0;
      // 2.6 Conversation v1：turns 只推送对话历史，task 生命周期完全由扁平 task/task.list 承载，
      // turns 快照绝不得误清仍在跑的 detached 任务。
      as.onWsMessage(turnsFrame([]));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      expect(detailSettles(events)).toHaveLength(0);
      expect(as.bg.alive).toBe(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2-f 实时 task 入账后，权威空集 task.list 仍清扫缺席的 running detached 任务', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(taskFrame({ task_id: 'bash-old', kind: 'shell', description: '实时入账后缺席清扫' }));
      events.length = 0;
      as.onWsMessage(taskListFrame({ tasks: [] }));
      await vi.advanceTimersByTimeAsync(2_100);
      expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0 });
      expect(detailSettles(events).map((e) => [e.taskId, e.status])).toEqual([['kimi:bash-old', 'lost']]);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2-g list 缺 tasks 字段 → 只审计，绝不当权威空集清账', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(taskFrame({ task_id: 'bash-keep', kind: 'shell', description: '在跑' }));
      as.onWsMessage(taskListFrame({ tasks: undefined }));
      await vi.advanceTimersByTimeAsync(2_100);
      // 改坏点：把缺键当空集 → 会发 terminated，红。
      expect(
        spy.mock.calls.some(
          (c) => c[1] === 'protocol-mismatch' && (c[3] as Json | undefined)?.kind === 'task.list',
        ),
      ).toBe(true);
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      expect(detailSettles(events)).toHaveLength(0);
      expect(as.bg.alive).toBe(1);
      await adapter.dispose();
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('T2-h list 只对 owner 切片：main 的空 list 不动 agent-0 的任务', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(
        taskFrame({
          agent_id: 'agent-0',
          task_id: 'task-nested',
          child_agent_id: 'agent-0',
          parent_tool_call_id: 'tc-0',
          detached: true,
          description: '嵌套任务',
        }),
      );
      expect(as.transcriptIngress.projection('agent-0').tasks.get('task-nested')?.state).toBe('running');
      as.onWsMessage(taskListFrame({ tasks: [] }));
      await vi.advanceTimersByTimeAsync(2_100);
      // 改坏点：用「会话级并集」对账 → agent-0 的任务被 main 的 list 误杀。
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      expect(as.transcriptIngress.projection('agent-0').tasks.get('task-nested')?.state).toBe('running');
      expect(as.bg.alive).toBe(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T2-i list 条目带 task_id 但解析失败 → 视为 present，不误杀在跑任务并落审计', async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(taskFrame({ task_id: 'bash-drift', kind: 'shell', description: '在跑' }));
      expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1 });
      as.onWsMessage(
        taskListFrame({ tasks: [{ task_id: 'bash-drift', kind: 'shell', status: 'bogus' }] }),
      );
      await vi.advanceTimersByTimeAsync(2_100);
      // 改坏点：把 rejected 当缺席（buildKapTaskListEntries 不回传 / applyTaskList 不收 keep）
      // → 条目级形态漂移把在跑任务判 lost，红。
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      expect(as.bg.alive).toBe(1);
      expect(
        spy.mock.calls.some(
          (c) =>
            c[1] === 'protocol-mismatch' &&
            (c[3] as Json | undefined)?.kind === 'task.list' &&
            (c[3] as Json | undefined)?.id === 'bash-drift',
        ),
      ).toBe(true);
      await adapter.dispose();
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('T2-j task.list 缺席清扫只排已登记任务：未登记前台子代理不排 lost', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onEvent('tool.call.started', {
        toolCallId: 'tc-fg-reset',
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: '前台子代理' },
      });
      as.onWsMessage(
        taskFrame({
          task_id: 'agent-fg-reset',
          kind: 'subagent',
          child_agent_id: 'agent-fg-reset',
          parent_tool_call_id: 'tc-fg-reset',
          detached: false,
          description: '前台子代理',
        }),
      );
      expect(as.transcriptIngress.projection('main').tasks.get('agent-fg-reset')?.registered).toBe(
        false,
      );
      as.onWsMessage(taskListFrame({ tasks: [] }));
      await vi.advanceTimersByTimeAsync(2_100);
      expect(upserts(events).some((e) => e.status === 'failed')).toBe(false);
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ------------------------------------------------------------------ G3 派发回执补挂

describe('G3：派发回执 / 迟到帧（只做两行兜底，不引入延迟收卡状态机）', () => {
  it('T3-a 回执到达时先补挂已 park 的 task 帧 → 同一张父卡 in_progress + background', async () => {
    const { adapter, as, events } = makeHarness();
    // 重连 / toolClosed 重放形状：父工具卡不重发 tool.call.started，task 帧先到被 park。
    as.onWsMessage(
      taskFrame({
        task_id: 'agent-receipt',
        kind: 'subagent',
        child_agent_id: 'agent-receipt',
        parent_tool_call_id: 'tc-receipt',
        description: '后台子代理',
      }),
    );
    expect(as.pendingTaskFrames.size).toBe(1);
    // 派发回执的登记在 spawned 时写入；此刻视图已被清理（toolClosed 重放不重开卡），
    // 只剩回执登记 —— 正是 flush 必须兜住的窗口。
    as.bgReceiptToolCalls.add('tc-receipt');
    as.onEvent('tool.result', {
      toolCallId: 'tc-receipt',
      output: 'task_id: agent-receipt\nstatus: running\ndescription: 后台子代理',
    });
    // 改坏点：删掉 if (isReceipt) 第一行的 flushPendingTaskFrames → 帧仍 park、merged=false
    // → 卡片 completed（灰），红。
    expect(as.pendingTaskFrames.size).toBe(0);
    const cards = upserts(events).filter((e) => e.toolCallId === 'tc-receipt');
    expect(cards.at(-1)?.status).toBe('in_progress');
    expect(cards.at(-1)?.content?.background).toBe(true);
    await adapter.dispose();
  });

  it('T3-b 回执先到、task 帧后到 → 迟到帧复活同一张卡（不第二张）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-revive',
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'coder', prompt: '先回执后帧' },
    });
    as.onEvent('tool.result', {
      toolCallId: 'tc-revive',
      output: 'task_id: agent-revive\nstatus: running',
    });
    expect(upserts(events).filter((e) => e.toolCallId === 'tc-revive').at(-1)?.status).toBe('completed');
    as.onWsMessage(
      taskFrame({
        task_id: 'agent-revive',
        kind: 'subagent',
        child_agent_id: 'agent-revive',
        parent_tool_call_id: 'tc-revive',
        description: '复活',
      }),
    );
    const cards = upserts(events).filter((e) => e.toolCallId === 'tc-revive');
    expect(cards.at(-1)?.status).toBe('in_progress');
    expect(cards.at(-1)?.content?.background).toBe(true);
    // 改坏点：回执分支删 agentToolCalls → 迟到 spawned 判不出 adopt → 两张卡。
    expect(upserts(events).some((e) => e.toolCallId.startsWith('subagent:'))).toBe(false);
    await adapter.dispose();
  });

  it('T3-c 前台 shell + tool.result 携 task_id：命令卡仍 completed、无 background', async () => {
    const { adapter, as, events } = makeHarness();
    as.onEvent('tool.call.started', {
      toolCallId: 'tc-cmd',
      name: 'Bash',
      display: { kind: 'command', command: 'sleep 5' },
    });
    as.onWsMessage(
      taskFrame({ task_id: 'bash-fg2', kind: 'shell', detached: false, parent_tool_call_id: 'tc-cmd' }),
    );
    as.onEvent('tool.result', { toolCallId: 'tc-cmd', output: 'done\ntask_id: bash-fg2' });
    // 本批刻意不做的事：后台 Bash 的命令卡保持「回执即终态」，不补 background
    //（补了会改折叠/耗时口径，且 ended 缺失时永久转圈）。
    const last = upserts(events).filter((e) => e.toolCallId === 'tc-cmd').at(-1);
    expect(last?.status).toBe('completed');
    expect(last?.content?.background).toBeUndefined();
    expect(backgroundEvents(events)).toHaveLength(0);
    await adapter.dispose();
  });
});

// ------------------------------------------------------------------ G4 看门狗 / 鬼影帧

describe('G4：看门狗刷新 + task.list 作废陈旧 park 帧', () => {
  it('T4-e 只喂扁平 task 帧即可刷新看门狗（feed 先于所有 kind 门）', async () => {
    const { adapter, as } = makeHarness();
    const feed = vi.spyOn(as.turnWatchdog, 'feed');
    as.onWsMessage(taskFrame({ task_id: 'bash-wd', kind: 'shell' }));
    // 改坏点：删掉 onTaskFrame 开头的 turnWatchdog.feed() → 0 次，红。
    expect(feed).toHaveBeenCalledTimes(1);
    await adapter.dispose();
  });

  it('T4-f task.list 作废同 agent 的陈旧 park 帧：不 flush、2s 后也不产生 terminated', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      // 已登记的在跑后台子代理（无父帧 → 直接进账本）。
      as.onWsMessage(
        taskFrame({
          task_id: 'agent-ghost',
          kind: 'subagent',
          child_agent_id: 'agent-ghost',
          detached: true,
          description: '陈旧帧',
        }),
      );
      expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'started', alive: 1 });
      // 同 task 的 ended 帧先到、父卡未知 → park；若被 flush 会立刻 terminated。
      as.onWsMessage(
        taskFrame({
          task_id: 'agent-ghost',
          kind: 'subagent',
          child_agent_id: 'agent-ghost',
          parent_tool_call_id: 'tc-ghost',
          status: 'ended',
          outcome: 'completed',
          detached: true,
        }),
      );
      expect(as.pendingTaskFrames.size).toBe(1);
      // 全量 task.list 仍声明它 running（权威 present）→ 必须作废该 agent 的 park 帧。
      as.onWsMessage(
        taskListFrame({
          tasks: [
            {
              task_id: 'agent-ghost',
              kind: 'subagent',
              child_agent_id: 'agent-ghost',
              parent_tool_call_id: 'tc-ghost',
              status: 'running',
              detached: true,
              description: '陈旧帧',
            },
          ],
        }),
      );
      // 改坏点：删掉 onTaskListFrame 的 dropKapPendingTaskFrames → 下行 flush 复活陈旧帧，红。
      expect(as.pendingTaskFrames.size).toBe(0);
      as.onEvent('tool.call.started', {
        toolCallId: 'tc-ghost',
        name: 'Agent',
        display: { kind: 'agent_call', agent_name: 'coder', prompt: 'ghost' },
      });
      await vi.advanceTimersByTimeAsync(2_100);
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      expect(as.bg.alive).toBe(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ------------------------------------------------------------------ 出口 / 幂等

describe('出口：终态幂等 / 换代清 tombstone / 宽限可取消', () => {
  it('T4-a 重复 ended 只结算一次（账本 keyed）', async () => {
    const { adapter, as, events } = makeHarness();
    as.onWsMessage(taskFrame({ task_id: 'bash-dup', kind: 'shell', description: '重复终态' }));
    const ended = taskFrame({ task_id: 'bash-dup', kind: 'shell', status: 'ended', outcome: 'completed' });
    as.onWsMessage(ended);
    as.onWsMessage(ended);
    // 终态只结算一次由**两层**冗余保证：ingress 的 registered 门（第二次 ended 时
    // 已 registered=false → 不再 emit）与 settleKapTask 的 terminalTaskTombstones。
    // 单删任一层本用例恒绿；只把两层同时改坏才会红（tombstone 单独生效由 T4-d 钉住）。
    expect(bgStatuses(events).filter((e) => e.change === 'terminated')).toHaveLength(1);
    expect(detailSettles(events)).toHaveLength(1);
    await adapter.dispose();
  });

  it('T4-d 重复 terminated 直喂 adapter（绕开 ingress）：tombstone 单独兜住第二次结算', async () => {
    const { adapter, as, events } = makeHarness();
    const info = {
      taskId: 'bash-dup-direct',
      kind: 'shell',
      description: '直喂重复终态',
      status: 'running',
    };
    as.onEvent('background.task.started', { info });
    const terminated = { info: { ...info, status: 'completed' } };
    as.onEvent('background.task.terminated', terminated);
    // 同一终态的迟到重放：ingress 的 registered 门在这里被绕开，幂等只剩
    // adapter 的 terminalTaskTombstones 一道（真实重连 / 重放会走这条形状）。
    as.onEvent('background.task.terminated', terminated);
    // 改坏点：删掉 settleKapTask 的 terminalTaskTombstones.has/add → 这里 2 次 terminated。
    expect(bgStatuses(events).filter((e) => e.change === 'terminated')).toHaveLength(1);
    expect(detailSettles(events)).toHaveLength(1);
    expect(as.bg.alive).toBe(0);
    await adapter.dispose();
  });

  it('T4-b 换代 rollback 清 tombstone：同 taskId 可重新入账', async () => {
    const { adapter, as, events } = makeHarness();
    const info = { taskId: 't-gen', kind: 'shell', description: '换代' };
    as.onEvent('background.task.started', { info });
    as.onEvent('background.task.terminated', { info: { ...info, status: 'completed' } });
    // 代内 tombstone：同 key 迟到 started 被拒（防假账）。
    as.onEvent('background.task.started', { info });
    expect(bgStatuses(events).filter((e) => e.change === 'started')).toHaveLength(1);

    as.drainLedgerForGeneration();
    expect(bgStatuses(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    as.onEvent('background.task.started', { info });
    // 改坏点：用 drain 代替 rollback / 不清 tombstone → 这里没有第二次 started。
    expect(bgStatuses(events).filter((e) => e.change === 'started')).toHaveLength(2);
    await adapter.dispose();
  });

  it('T4-c list 排程 lost 后 2s 内同 taskId 的 running 帧 → 宽限被取消', async () => {
    vi.useFakeTimers();
    try {
      const { adapter, as, events } = makeHarness();
      as.onWsMessage(taskFrame({ task_id: 'bash-live', kind: 'shell', description: '仍在跑' }));
      as.onWsMessage(taskListFrame({ tasks: [] }));
      expect(as.transcriptIngress.projection('main').lostTasks.has('bash-live')).toBe(true);
      // 单 socket 保序：更新的 running 帧证明任务还活着。
      as.onWsMessage(taskFrame({ task_id: 'bash-live', kind: 'shell', status: 'running' }));
      await vi.advanceTimersByTimeAsync(2_100);
      // 改坏点：删掉 processTask 的 lostTasks.delete → 2s 后把活任务收成 lost。
      expect(bgStatuses(events).some((e) => e.change === 'terminated')).toBe(false);
      expect(as.bg.alive).toBe(1);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
