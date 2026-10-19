/**
 * OmpRpcAdapter 子代理 / 用量 / 后台账本 / steer / goal / 命令面 单测。
 *
 * 框架：**不经真实子进程** —— 直调私有 `handleFrame` 驱动帧流（与 CodexAdapter 测试
 * 同一手法）。帧样本取自真机 raw（`.dev/omp-protocol-research/probes/raw/23`、
 * `raw/26`、`raw/2a`），字段名逐字保真。
 *
 * 钉住的契约：
 *   · 子代理卡 8 字段（taskPrompt / transcript / 结果落点 / stats / background /
 *     bgTracking 缺省 live / agentType / model）与「归并到父 task 工具卡」；
 *   · `<task-result>` 的**匹配键 = id**（omp 已知坑）；
 *   · `progress.tokens` 不含 cacheRead → 用量走子代理转写文件；
 *   · 后台账本由引擎自报信号驱动，且 `session_settled` 必然清账（红线 2）；
 *   · goal 的 pause/drop「前置 flush」帧不得让 UI 回弹；
 *   · 命令目录黑名单与 `command_output` 侧信道分流。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OmpRpcAdapter, OMP_RPC_GOAL_OVERLAY_YAML, buildOmpRpcArgs, parseTaskResultEnvelopes } from './OmpRpcAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：帧入口与内部台账。 */
type AdapterInternals = {
  handleFrame(frame: Json): void;
  bgLedger: { alive: number; pending: number };
  subagents: Map<string, unknown>;
};

function makeAdapter(): { adapter: OmpRpcAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new OmpRpcAdapter({ cwd: '.' }, (e) => events.push(e));
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');
const cardsFor = (events: EngineEvent[], id: string) =>
  upserts(events).filter((e) => e.toolCallId === id);

/** 所有卡帧里的转录条目按 seq 合并（同 seq 取最新 = 渲染层整体替换口径）。 */
type TranscriptProbeEntry = { seq: number; kind: string; text?: string; toolName?: string; toolKind?: string };
function transcriptBySeq(events: EngineEvent[]): Map<number, TranscriptProbeEntry> {
  const merged = new Map<number, TranscriptProbeEntry>();
  for (const card of cardsFor(events, 'call_1')) {
    for (const entry of card.content?.progress?.transcript ?? []) merged.set(entry.seq, entry);
  }
  return merged;
}

const SUB_FILE = '/tmp/omp-rpc-nonexistent/SubOk.jsonl';

function lifecycle(status: string): Json {
  return {
    type: 'subagent_lifecycle',
    payload: {
      id: 'SubOk',
      agent: 'task',
      parentToolCallId: 'call_1',
      detached: true,
      agentSource: 'bundled',
      status,
      sessionFile: SUB_FILE,
      index: 0,
    },
  };
}

function progressFrame(over: Json = {}): Json {
  return {
    type: 'subagent_progress',
    payload: {
      index: 0,
      agent: 'task',
      agentSource: 'bundled',
      task: 'Complete assignment thoroughly:\n\nReply with SUB_OK',
      parentToolCallId: 'call_1',
      detached: true,
      assignment: 'Reply with SUB_OK',
      progress: {
        index: 0,
        id: 'SubOk',
        agent: 'task',
        agentSource: 'bundled',
        status: 'running',
        lastIntent: 'Thinking about the answer',
        recentTools: [],
        recentOutput: [],
        toolCount: 0,
        requests: 0,
        tokens: 5384,
        cost: 0,
        durationMs: 12,
        resolvedModel: 'wb/deepseek-v4.1-flash:max',
        resolvedModelIdentity: 'wb/deepseek-v4.1-flash',
        modelOverride: ['wb/deepseek-v4.1-flash:max'],
        ...over,
      },
      sessionFile: SUB_FILE,
    },
  };
}

describe('OmpRpcAdapter 子代理卡', () => {
  it('lifecycle + progress 归并到父 task 工具卡，8 字段逐格落位', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame());

    const cards = cardsFor(events, 'call_1');
    expect(cards.length).toBeGreaterThanOrEqual(2);
    const open = cards[0]!;
    expect(open.toolName).toBe('task');
    expect(open.toolKind).toBe('task');
    expect(open.status).toBe('in_progress');
    // ① 任务书（原始 assignment，非模板包装 task；lifecycle 帧不带，随 progress 帧到）
    const withPrompt = cards.find((c) => c.content?.taskPrompt !== undefined);
    expect(withPrompt?.content?.taskPrompt).toBe('Reply with SUB_OK');
    expect(withPrompt?.content?.taskPromptTruncated).toBe(false);
    // ② 后台标（RPC 有真终态事件 → background:true，由 lifecycle 终态收卡）
    expect(cards.some((c) => c.content?.background === true)).toBe(true);
    // 进度行随帧携带当前真值
    const withLine = cards.find((c) => c.content?.progress?.line === 'Thinking about the answer');
    expect(withLine).toBeTruthy();
    // 模型徽标 + 来源（引擎自报）+ stats（引擎实测：tokens/durationMs/toolCount）
    const withStats = cards.find((c) => c.content?.subagent?.stats !== undefined);
    expect(withStats?.content?.subagent?.model).toBe('wb/deepseek-v4.1-flash:max');
    expect(withStats?.content?.subagent?.modelSource).toBe('engine');
    expect(withStats?.content?.subagent?.agentType).toBe('task');
    expect(withStats?.content?.subagent?.stats?.totalTokens).toBe(5384);
    expect(withStats?.content?.subagent?.stats?.totalToolUseCount).toBe(0);
    void adapter.dispose();
  });

  it('subagent_event 的 delta 进 transcript（不进父正文流）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello' } } },
    });
    // 过程流绝不进父会话正文
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    const withTranscript = cardsFor(events, 'call_1').find((c) => (c.content?.progress?.transcript?.length ?? 0) > 0);
    expect(withTranscript?.content?.progress?.transcript?.[0]?.text).toBe('Hello');
    void adapter.dispose();
  });

  it('subagent_event 的 toolcall_delta（工具入参 JSON）不得当正文进 transcript', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    const subEvent = (assistantMessageEvent: Json) => ({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'message_update', assistantMessageEvent } },
    });
    as.handleFrame(subEvent({ type: 'text_delta', delta: 'Hello' }));
    as.handleFrame(subEvent({ type: 'toolcall_delta', delta: '{"command":"ls -la"}' }));
    // 工具开跑是结构事件，会先冲刷在途正文尾条 —— 泄漏的 JSON 正是在这一刻落进
    // 转录的（用户截图里每两个工具行之间那段原始入参），故必须让 flush 真的发生。
    as.handleFrame({
      type: 'subagent_event',
      payload: {
        id: 'SubOk',
        event: { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls -la' } },
      },
    });
    const merged = transcriptBySeq(events);
    const body = [...merged.values()]
      .filter((e) => e.kind === 'text' || e.kind === 'think')
      .map((e) => e.text ?? '')
      .join('');
    expect(body).toBe('Hello');
    expect([...merged.values()].some((e) => e.kind === 'tool_call')).toBe(true);
    void adapter.dispose();
  });

  it('subagent_event 的工具调用：展示目标 / 原始工具名 / toolKind 分离（主对话同款卡面）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    const toolStart = (toolCallId: string, toolName: string, args: Json) => ({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'tool_execution_start', toolCallId, toolName, args } },
    });
    as.handleFrame(toolStart('t1', 'bash', { command: 'ls -la', cwd: '/repo' }));
    as.handleFrame(toolStart('t2', 'read', { i: 'Reading a', path: 'src/a.ts' }));
    as.handleFrame(
      toolStart('t3', 'grep', { i: 'Finding TODO', path: 'src', pattern: 'TODO', case: false, gitignore: false, skip: 0 }),
    );
    const calls = [...transcriptBySeq(events).values()].filter((e) => e.kind === 'tool_call');
    expect(calls).toHaveLength(3);
    // 命令 → ShellCard（execute）；路径/pattern 作展示目标，工具名另行保留，渲染层
    // 才能按 `bash`/`read`/`grep` 选对动词与卡片，而不是显示成一坨入参 JSON。
    expect(calls[0]).toMatchObject({ text: 'ls -la', toolName: 'bash', toolKind: 'execute' });
    expect(calls[1]).toMatchObject({ text: 'src/a.ts', toolName: 'read', toolKind: 'read' });
    expect(calls[2]).toMatchObject({ text: 'TODO', toolName: 'grep', toolKind: 'search' });
    void adapter.dispose();
  });

  it('终态收卡：lifecycle completed → background/receipt 显式翻回', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(lifecycle('completed'));
    const last = cardsFor(events, 'call_1').at(-1)!;
    expect(last.status).toBe('completed');
    expect(last.content?.background).toBe(false);
    expect(last.content?.receipt).toBe(false);
    void adapter.dispose();
  });

  it('aborted → canceled（停止/取消的终态）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(lifecycle('aborted'));
    expect(cardsFor(events, 'call_1').at(-1)?.status).toBe('canceled');
    void adapter.dispose();
  });

  it('异步投递信封：<task-result> 以 id 为匹配键，结果正文落 content.text', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'async-result',
        content:
          '<system-notice>\nBackground job SubOk has completed.\n<task-result id="SubOk" agent="task" status="completed" duration="15.6s">\n' +
          '<meta lines="3" size="25B" />\n<output>\nSLOW_OK\n</output>\n</task-result>\n</system-notice>',
        details: { jobs: [{ jobId: 'SubOk', type: 'task', label: 'SubOk', durationMs: 15626 }] },
      },
    });
    const card = cardsFor(events, 'call_1').at(-1)!;
    expect(card.content?.text).toBe('SLOW_OK');
    expect(card.status).toBe('completed');
    void adapter.dispose();
  });

  it('未知 id 的信封不静默吞：记账 protocol-mismatch', () => {
    const { adapter, as } = makeAdapter();
    as.handleFrame({
      type: 'message_end',
      message: { role: 'custom', customType: 'async-result', content: '<task-result id="Nope" status="completed"><output>x</output></task-result>' },
    });
    // 无卡可挂 → 走审计（不抛、也不建错卡）
    expect(as.subagents.size).toBe(0);
    void adapter.dispose();
  });

  it('子代理用量经转写文件并入在途快照（含 cacheRead）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-rpc-usage-'));
    try {
      const file = join(dir, 'SubOk.jsonl');
      writeFileSync(
        file,
        JSON.stringify({
          type: 'message',
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            model: 'deepseek-v4.1-flash',
            usage: { input: 100, output: 20, cacheRead: 7552, cacheWrite: 0 },
          },
        }) + '\n',
      );
      const { adapter, as } = makeAdapter();
      as.handleFrame({
        type: 'subagent_lifecycle',
        payload: { id: 'SubOk', agent: 'task', parentToolCallId: 'call_1', detached: true, status: 'started', sessionFile: file, index: 0 },
      });
      const snap = adapter.snapshotInFlightUsage();
      expect(snap).not.toBeNull();
      expect(snap!.inputTokens).toBe(100 + 7552);
      expect(snap!.cachedInputTokens).toBe(7552);
      expect(snap!.outputTokens).toBe(20);
      void adapter.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('OmpRpcAdapter 后台账本', () => {
  it('agent_end{awaitingAsyncWork} 登记、session_settled 清账（只向少计容错）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame({ type: 'agent_end', yielded: true, isTerminal: false, awaitingAsyncWork: true });
    expect(as.bgLedger.alive).toBe(1);

    const statuses = events.filter((e) => e.type === 'background.status');
    expect(statuses.some((e) => e.change === 'started' && e.alive === 1)).toBe(true);

    as.handleFrame({ type: 'session_settled' });
    expect(as.bgLedger.alive).toBe(0);
    expect(events.filter((e) => e.type === 'background.status').some((e) => e.change === 'terminated')).toBe(true);
    void adapter.dispose();
  });

  it('工具结果 details.async 驱动账（running 登记 / completed 出账）', () => {
    const { adapter, as } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [], details: { async: { state: 'running', jobId: 'bg_1', type: 'bash' } } } });
    expect(as.bgLedger.alive).toBe(1);
    as.handleFrame({ type: 'tool_execution_update', toolCallId: 'c1', toolName: 'bash', partialResult: { content: [], details: { async: { state: 'completed', jobId: 'bg_1', type: 'bash' } } } });
    expect(as.bgLedger.alive).toBe(0);
    void adapter.dispose();
  });
});

describe('OmpRpcAdapter goal / 命令 / steer', () => {
  it('goal_updated：完全相同的快照不重复发，dropped 发 null（清空）', () => {
    const { adapter, as, events } = makeAdapter();
    const goal = (status: string, time: number, tokens = 0) => ({
      type: 'goal_updated',
      goal: { id: 'g1', objective: 'OBJ', status, tokensUsed: tokens, timeUsedSeconds: time, createdAt: 1, updatedAt: time },
      state: { enabled: status === 'active', mode: 'active' },
    });
    as.handleFrame(goal('active', 0));
    as.handleFrame(goal('active', 0)); // 完全同键（真重复帧）→ 不发
    as.handleFrame(goal('active', 2)); // 时间账推进 → 发（GoalBar 计时刷新）
    as.handleFrame(goal('paused', 2));
    as.handleFrame(goal('dropped', 2)); // dropped 是瞬时态 → goal.update null
    as.handleFrame({ type: 'goal_updated', goal: null, state: null });
    const goals = events.filter((e) => e.type === 'goal.update');
    const seq = goals.map((g) => (g.goal ? g.goal.status : null));
    expect(seq).toEqual(['active', 'active', 'paused', null]);
    void adapter.dispose();
  });

  it('available_commands_update → commands.update（黑名单过滤 + hint 归一）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({
      type: 'available_commands_update',
      commands: [
        { name: 'model', aliases: ['models'], description: 'Switch model for this session', input: { hint: '[model]' }, source: 'builtin' },
        { name: 'share', description: 'public link', source: 'builtin' },
        { name: 'skill:probe2a-hello', description: 'Probe skill', input: { hint: 'arguments' }, source: 'skill' },
      ],
    });
    const upd = events.find((e) => e.type === 'commands.update');
    expect(upd).toBeTruthy();
    const names = upd!.type === 'commands.update' ? upd!.commands.map((c) => c.name) : [];
    expect(names).toEqual(['model', 'skill:probe2a-hello']);
    const model = upd!.type === 'commands.update' ? upd!.commands[0] : undefined;
    expect(model?.hint).toBe('[model]');
    void adapter.dispose();
  });

  it('command_output 走系统公告侧信道（不进模型正文）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'command_output', text: 'Workspace directories:\n  /tmp/work (working directory)' });
    const notice = events.find((e) => e.type === 'system.notice');
    expect(notice?.type === 'system.notice' ? notice.text : '').toContain('Workspace directories');
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    void adapter.dispose();
  });

  it('无传输层时 steer 返回 false（引擎未启动/已销毁），不抛', async () => {
    const { adapter } = makeAdapter();
    await expect(adapter.steer('hello')).resolves.toBe(false);
    void adapter.dispose();
  });

  it('goal 续跑 overlay 经 --config 下发（内容是单一真源）', () => {
    const args = buildOmpRpcArgs({ cwd: '/x', configFiles: ['/tmp/overlay.yml'] });
    expect(args).toContain('--config');
    expect(args[args.indexOf('--config') + 1]).toBe('/tmp/overlay.yml');
    expect(OMP_RPC_GOAL_OVERLAY_YAML).toContain('continuationModes');
    expect(OMP_RPC_GOAL_OVERLAY_YAML).toContain('rpc');
  });

  it('<task-result> 解析以 id 为匹配键，含 abort-reason 与缺失 id 丢弃', () => {
    const out = parseTaskResultEnvelopes(
      '<task-result id="A" agent="task" status="completed"><output>OK</output></task-result>\n' +
        '<task-result agent="task" status="completed"><output>NO_ID</output></task-result>\n' +
        '<task-result id="B" status="cancelled"><abort-reason>Cancelled by caller</abort-reason></task-result>',
    );
    expect(out.map((r) => r.id)).toEqual(['A', 'B']);
    expect(out[0]!.output).toBe('OK');
    expect(out[1]!.status).toBe('cancelled');
    expect(out[1]!.abortReason).toBe('Cancelled by caller');
  });
});
