/**
 * OmpAdapter 子代理 / 用量 / 后台账本 / steer / goal / 命令面 单测。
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

import type { EngineEvent, SubagentTranscriptEntry } from '@shared/types';
import { buildTranscriptMessages } from '@shared/subagentTranscript';
import { OmpAdapter, OMP_GOAL_OVERLAY_YAML, buildOmpArgs, parseTaskResultEnvelopes } from './OmpAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：帧入口与内部台账。 */
type AdapterInternals = {
  handleFrame(frame: Json): void;
  bgLedger: { alive: number; pending: number };
  subagents: Map<string, unknown>;
};

function makeAdapter(): { adapter: OmpAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');
const cardsFor = (events: EngineEvent[], id: string) =>
  upserts(events).filter((e) => e.toolCallId === id);

/** 所有卡帧里的转录条目按 seq 合并（同 seq 取最新 = 渲染层整体替换口径）。 */
type TranscriptProbeEntry = SubagentTranscriptEntry;
function transcriptBySeq(events: EngineEvent[]): Map<number, TranscriptProbeEntry> {
  const merged = new Map<number, TranscriptProbeEntry>();
  for (const card of cardsFor(events, 'call_1')) {
    for (const entry of card.content?.progress?.transcript ?? []) merged.set(entry.seq, entry);
  }
  return merged;
}

const SUB_FILE = '/tmp/omp-nonexistent/SubOk.jsonl';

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

describe('OmpAdapter 子代理卡', () => {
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

  it('★ lastIntent 与正文/思考 delta 交替：进度行锁定引擎 intent，不翻转', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame({ lastIntent: 'Waiting for reviewer output' }));
    const subEvent = (assistantMessageEvent: Json) => ({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'message_update', assistantMessageEvent } },
    });
    as.handleFrame(subEvent({ type: 'text_delta', delta: 'Reading MessageUser template and hydration refs' }));
    as.handleFrame(subEvent({ type: 'thinking_delta', delta: 'still reading' }));
    // 结构事件强制冲刷尾条，确保正文尾行有机会抢行。
    as.handleFrame({
      type: 'subagent_event',
      payload: {
        id: 'SubOk',
        event: { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } },
      },
    });
    const lines = cardsFor(events, 'call_1')
      .map((c) => c.content?.progress?.line)
      .filter((line): line is string => line !== undefined);
    expect(lines.length).toBeGreaterThan(0);
    expect(new Set(lines)).toEqual(new Set(['Waiting for reviewer output']));
    void adapter.dispose();
  });

  it('★ 长 intent 卡面按 160 字截断，完整/截断不产生两帧翻转', () => {
    const { adapter, as, events } = makeAdapter();
    const long = 'x'.repeat(200);
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame({ lastIntent: long }));
    const lines = cardsFor(events, 'call_1')
      .map((c) => c.content?.progress?.line)
      .filter((line): line is string => line !== undefined);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.length <= 160)).toBe(true);
    expect(new Set(lines)).toEqual(new Set([long.slice(0, 160)]));
    void adapter.dispose();
  });

  it('★ 工具调用打断正文后，新正文行不从旧段推导', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    const subEvent = (assistantMessageEvent: Json) => ({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'message_update', assistantMessageEvent } },
    });
    as.handleFrame(subEvent({ type: 'text_delta', delta: 'old line' }));
    as.handleFrame({
      type: 'subagent_event',
      payload: { id: 'SubOk', event: { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } } },
    });
    as.handleFrame(subEvent({ type: 'text_delta', delta: 'new line' }));
    expect(cardsFor(events, 'call_1').at(-1)?.content?.progress?.line).toBe('new line');
    void adapter.dispose();
  });

  it('★ lastIntent 缺失：recentTools.intent 兜底；再无则正文尾行兜底', () => {
    const current = makeAdapter();
    current.as.handleFrame(lifecycle('started'));
    current.as.handleFrame(
      progressFrame({ lastIntent: undefined, recentTools: [{ tool: 'bash', intent: 'Listing files' }] }),
    );
    expect(cardsFor(current.events, 'call_1').at(-1)?.content?.progress?.line).toBe('Listing files');
    void current.adapter.dispose();

    const body = makeAdapter();
    body.as.handleFrame(lifecycle('started'));
    body.as.handleFrame(progressFrame({ lastIntent: undefined, recentTools: [] }));
    body.as.handleFrame({
      type: 'subagent_event',
      payload: {
        id: 'SubOk',
        event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'alpha\nbody tail' } },
      },
    });
    expect(cardsFor(body.events, 'call_1').at(-1)?.content?.progress?.line).toBe('body tail');
    void body.adapter.dispose();
  });

  it('★ lastIntent 缺失时正文尾行优先于旧 recentTools，不被旧工具行顶掉', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame({
      type: 'subagent_event',
      payload: {
        id: 'SubOk',
        event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'body line' } },
      },
    });
    as.handleFrame(
      progressFrame({ lastIntent: undefined, recentTools: [{ tool: 'bash', intent: 'stale tool line' }] }),
    );
    expect(cardsFor(events, 'call_1').at(-1)?.content?.progress?.line).toBe('body line');
    void adapter.dispose();
  });

  it('★ 相同 progress 帧不重复发卡；仅 model 变化仍更新卡面', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame());
    const before = cardsFor(events, 'call_1').length;
    as.handleFrame(progressFrame());
    expect(cardsFor(events, 'call_1')).toHaveLength(before);
    as.handleFrame(progressFrame({ resolvedModel: 'wb/new-model:max' }));
    expect(cardsFor(events, 'call_1').at(-1)?.content?.subagent?.model).toBe('wb/new-model:max');
    void adapter.dispose();
  });

  it('★ durationMs 按秒去重：同一秒内不重复发卡，跨秒更新 stats', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame({ durationMs: 100 }));
    const before = cardsFor(events, 'call_1').length;
    as.handleFrame(progressFrame({ durationMs: 900 }));
    expect(cardsFor(events, 'call_1')).toHaveLength(before);
    as.handleFrame(progressFrame({ durationMs: 1100 }));
    expect(cardsFor(events, 'call_1').at(-1)?.content?.subagent?.stats?.totalDurationMs).toBe(1100);
    void adapter.dispose();
  });

  it('★ 行未变的 300ms 尾沿不得重复发卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycle('started'));
    as.handleFrame(progressFrame());
    const before = cardsFor(events, 'call_1').length;
    as.handleFrame(progressFrame());
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(cardsFor(events, 'call_1')).toHaveLength(before);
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
    const dir = mkdtempSync(join(tmpdir(), 'omp-usage-'));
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
      as.handleFrame({ type: 'agent_start' });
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

describe('OmpAdapter 后台账本', () => {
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

describe('OmpAdapter goal / 命令 / steer', () => {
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
    const args = buildOmpArgs({ cwd: '/x', configFiles: ['/tmp/overlay.yml'] });
    expect(args).toContain('--config');
    expect(args[args.indexOf('--config') + 1]).toBe('/tmp/overlay.yml');
    expect(OMP_GOAL_OVERLAY_YAML).toContain('continuationModes');
    expect(OMP_GOAL_OVERLAY_YAML).toContain('rpc');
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

// ---------------------------------------------------------------- 子代理体验修复

function lifecycleFor(
  id: string,
  status: string,
  opts: { parentToolCallId?: string; sessionFile?: string; index?: number } = {},
): Json {
  return {
    type: 'subagent_lifecycle',
    payload: {
      id,
      agent: 'task',
      parentToolCallId: opts.parentToolCallId ?? 'call_1',
      agentSource: 'bundled',
      status,
      ...(opts.sessionFile !== undefined ? { sessionFile: opts.sessionFile } : {}),
      index: opts.index ?? 0,
    },
  };
}

function subEvent(id: string, event: Json): Json {
  return { type: 'subagent_event', payload: { id, event } };
}

describe('OmpAdapter 子代理体验修复', () => {
  it('tool_execution_update 增量回填输出，且 streaming 保持 in_progress', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycleFor('SubOk', 'started', { sessionFile: SUB_FILE }));
    as.handleFrame(subEvent('SubOk', { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'npm test' } }));
    as.handleFrame(
      subEvent('SubOk', {
        type: 'tool_execution_update',
        toolCallId: 't1',
        toolName: 'bash',
        partialResult: { content: [{ type: 'text', text: 'PASS 1' }] },
      }),
    );
    const entries = [...transcriptBySeq(events).values()];
    const tool = entries.find((e) => e.kind === 'tool_call' && e.toolCallId === 't1')!;
    expect(tool.output).toBe('PASS 1');
    expect(tool.streaming).toBe(true);
    // 渲染层：执行中仍是 in_progress；转录关闭后按 output 判 completed。
    expect(buildTranscriptMessages([tool])[0]).toMatchObject({ status: 'in_progress' });
    expect(buildTranscriptMessages([tool], { closed: true })[0]).toMatchObject({ status: 'completed' });
    void adapter.dispose();
  });

  it('auto_compaction / notice → 可见 notice 条目（含级别）', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycleFor('SubOk', 'started', { sessionFile: SUB_FILE }));
    as.handleFrame(subEvent('SubOk', { type: 'auto_compaction_start', reason: 'threshold', action: 'context-full' }));
    as.handleFrame(subEvent('SubOk', { type: 'auto_compaction_end', action: 'context-full', aborted: false, willRetry: false }));
    as.handleFrame(subEvent('SubOk', { type: 'auto_compaction_end', action: 'context-full', aborted: false, willRetry: false, errorMessage: 'boom' }));
    as.handleFrame(subEvent('SubOk', { type: 'notice', level: 'warning', message: 'Careful' }));
    const notices = [...transcriptBySeq(events).values()].filter((e) => e.kind === 'notice');
    expect(notices.map((n) => n.text)).toEqual([
      'Compacting context…',
      'Context compacted',
      'Context compaction failed: boom',
      'Careful',
    ]);
    expect(notices[2]!.noticeLevel).toBe('warning');
    expect(notices[3]!.noticeLevel).toBe('warning');
    void adapter.dispose();
  });

  it('卡上 transcriptIds 与主成员 sessionFile 同源；主成员无 sessionFile 时不借用兄弟的', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycleFor('SubA', 'started', { sessionFile: '/tmp/a.jsonl', index: 0 }));
    as.handleFrame(lifecycleFor('SubB', 'started', { sessionFile: '/tmp/b.jsonl', index: 1 }));
    const card = cardsFor(events, 'call_1').at(-1)!;
    expect(card.content?.subagent?.transcriptIds).toEqual(['SubA', 'SubB']);
    expect(card.content?.subagent?.sessionFile).toBe('/tmp/a.jsonl');

    const second = makeAdapter();
    second.as.handleFrame(lifecycleFor('SubA', 'started', { index: 0 }));
    second.as.handleFrame(lifecycleFor('SubB', 'started', { sessionFile: '/tmp/b.jsonl', index: 1 }));
    const card2 = cardsFor(second.events, 'call_1').at(-1)!;
    expect(card2.content?.subagent?.transcriptIds).toEqual(['SubA', 'SubB']);
    expect(card2.content?.subagent?.sessionFile).toBeUndefined();
    void adapter.dispose();
    void second.adapter.dispose();
  });

  it('批量成员 seq 段隔离；同 id 终态复用后仍不与存活兄弟撞号', () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame(lifecycleFor('SubA', 'started', { sessionFile: '/tmp/a.jsonl', index: 0 }));
    as.handleFrame(subEvent('SubA', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'A1' } }));
    as.handleFrame(lifecycleFor('SubA', 'completed', { index: 0 }));
    as.handleFrame(lifecycleFor('SubB', 'started', { sessionFile: '/tmp/b.jsonl', index: 1 }));
    as.handleFrame(subEvent('SubB', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'B1' } }));
    // 同 id 复用：SubA 已终态 → 新 started 删除旧视图并按下一个 ordinal 重建。
    as.handleFrame(lifecycleFor('SubA', 'started', { sessionFile: '/tmp/a2.jsonl', index: 2 }));
    as.handleFrame(subEvent('SubA', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'A2' } }));
    const all = cardsFor(events, 'call_1').flatMap((c) => c.content?.progress?.transcript ?? []);
    const seqOf = (text: string): number | undefined => all.find((e) => e.text === text)?.seq;
    const a1 = seqOf('A1')!;
    const b1 = seqOf('B1')!;
    const a2 = seqOf('A2')!;
    expect(new Set([a1, b1, a2]).size).toBe(3);
    expect(a1).toBeLessThan(1_000_000);
    expect(b1).toBeGreaterThanOrEqual(1_000_000);
    expect(a2).toBeGreaterThanOrEqual(2_000_000);
    void adapter.dispose();
  });

  it('readSubagentTranscript 走 get_subagent_messages 并解析 entries', async () => {
    const { adapter } = makeAdapter();
    const requests: Json[] = [];
    const entry = {
      type: 'message',
      id: 'e1',
      parentId: null,
      timestamp: new Date(1000).toISOString(),
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls -la' } },
        ],
      },
    };
    (adapter as unknown as { transport: unknown }).transport = {
      request: async (req: Json) => {
        requests.push(req);
        return { success: true, data: { entries: [entry], nextByte: 42 } };
      },
      dispose: async () => undefined,
    };
    const r = await adapter.readSubagentTranscript({ subagentId: 'SubOk' });
    expect(requests[0]).toMatchObject({ type: 'get_subagent_messages', subagentId: 'SubOk' });
    expect(r.source).toBe('rpc-fallback');
    expect(r.entries.map((e) => e.kind)).toEqual(['text', 'tool_call']);
    expect(r.entries[1]).toMatchObject({ toolName: 'bash', toolKind: 'execute', text: 'ls -la' });
    expect(r.nextByte).toBe(42);
    expect(r.nextSeq).toBe(2);
    void adapter.dispose();
  });

  it('dispose：在途后台异步任务触发 bgLedger.rollback() 清零并广播 reset', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleFrame({ type: 'agent_start' });
    as.handleFrame({ type: 'agent_end', yielded: true, isTerminal: false, awaitingAsyncWork: true });
    expect(as.bgLedger.alive).toBe(1);

    await adapter.dispose();

    expect(as.bgLedger.alive).toBe(0);
    expect(as.bgLedger.pending).toBe(0);
    expect(
      events.some(
        (e) => e.type === 'background.status' && e.change === 'reset' && e.alive === 0 && e.pending === 0,
      ),
    ).toBe(true);
  });

  it('setSteerBoundaryListener：仅在活跃回合 turn_end 或 user/toolResult message_end 触发，assistant message_end 不早触发', async () => {
    const { adapter, as } = makeAdapter();
    let boundaries = 0;
    adapter.setSteerBoundaryListener(() => {
      boundaries += 1;
    });
    as.handleFrame({ type: 'agent_start' });

    as.handleFrame({ type: 'message_end', message: { role: 'assistant' } });
    expect(boundaries).toBe(0);

    as.handleFrame({ type: 'message_end', message: { role: 'user' } });
    expect(boundaries).toBe(1);

    as.handleFrame({ type: 'message_end', message: { role: 'toolResult', toolCallId: 't1', content: [] } });
    expect(boundaries).toBe(2);

    as.handleFrame({ type: 'turn_end', message: { role: 'assistant', duration: 12 } });
    expect(boundaries).toBe(3);

    as.handleFrame({ type: 'agent_end', yielded: false, isTerminal: true });
    await adapter.dispose();
  });
});
