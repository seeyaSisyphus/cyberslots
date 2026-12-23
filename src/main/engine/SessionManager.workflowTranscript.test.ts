/**
 * SessionManager.task 卡子代理完整历史（2026-10-19 OMP 子代理体验修复）。
 *
 * 钉住的契约：
 *  · 直接读文件为主：返回完整条目、任务书、nextByte；
 *  · 同一 key 的并发调用串行化，缓存不重复追加（桌面 IPC + 手机 RPC 可同时打开）；
 *  · 文件不可读时 RPC 兜底只打一次（source='rpc-fallback'），后续轮询命中缓存；
 *  · 锚外路径（../ 逃逸）一律 unavailable，绝不读任意 .jsonl；
 *  · 卡上没有 transcriptIds 时用 get_subagents 解析运行中成员。
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 1_000_000 }));

import type {
  SessionMeta,
  ToolCallContent,
  UnifiedMessage,
  WorkflowAgentTranscript,
  WorkflowAgentView,
} from '@shared/types';

import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { FacetedEngineAdapter } from './EngineAdapter';
import type { SessionManager } from './SessionManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-sub-transcript-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map(quiesce));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir, {
    workspaceAutoTrust: true,
    engineDefaults: {},
    mcpServers: [],
  });
  managers.push(sm);
  return sm;
}

/** 换一个 dsh 宿主桩：Reflect.set 直接覆盖私有字段，不引入类型断言。 */
function withDshHost(sm: SessionManager, host: unknown): void {
  Reflect.set(sm, 'dshHost', host);
}

function metaOf(id: string, parentSessionFile: string): SessionMeta {
  return makeTestSessionMeta(id, 'omp', {
    cwd: state.dir,
    modelId: 'wb/g:deepseek-flash',
    engineSessionId: parentSessionFile,
  });
}

function injectSession(
  sm: SessionManager,
  meta: SessionMeta,
  adapter?: Partial<FacetedEngineAdapter>,
): void {
  sessionManagerSeam(sm).sessions.set(
    meta.id,
    createTestLiveSession(meta, { adapter: makeFakeEngineAdapter(adapter), adapterLastUsedAt: 0 }),
  );
}

function sessionEntry(message: Record<string, unknown>, ts: number): Record<string, unknown> {
  return { type: 'message', id: `e${ts}`, parentId: null, timestamp: new Date(ts).toISOString(), message };
}

const USER = sessionEntry({ role: 'user', content: 'TASK_PROMPT', timestamp: 1000 }, 1000);
const ASSISTANT = sessionEntry(
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'step 1' },
      { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'npm test' } },
    ],
    timestamp: 2000,
  },
  2000,
);
const TOOL_RESULT = sessionEntry(
  {
    role: 'toolResult',
    toolCallId: 't1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'PASS' }],
    isError: false,
    timestamp: 3000,
  },
  3000,
);

function writeSession(file: string, entries: readonly unknown[]): void {
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

type TaskCardMessage = Extract<UnifiedMessage, { kind: 'tool_call' }>;

function taskCard(
  sessionFile: string,
  extra: Partial<NonNullable<ToolCallContent['subagent']>> = {},
): TaskCardMessage {
  return {
    kind: 'tool_call',
    id: 'm1',
    turnId: 1,
    toolCallId: 'call_1',
    title: 'task',
    toolKind: 'task',
    status: 'in_progress',
    createdAt: 1,
    content: {
      taskPrompt: 'CARD_PROMPT',
      subagent: { transcriptIds: ['SubA'], sessionFile, ...extra },
    },
  };
}

function appendCard(sm: SessionManager, card: UnifiedMessage): void {
  sessionManagerSeam(sm).messageStore.append('s1', card);
}

const AGY_CHILD_A = '28ac66ae-8915-4b31-92b6-6aff9b963309';
const AGY_PARENT = '21306894-cc15-4b61-b9ec-e81d8d4ba426';

function agyMeta(slot = 7): SessionMeta {
  return makeTestSessionMeta('s1', 'antigravity', {
    cwd: state.dir,
    modelId: 'gemini-3.8-flash-low',
    engineSessionId: AGY_PARENT,
    antigravityAccountSlot: slot,
  });
}

/** 账号槽位隔离的真实 brain 布局：`<userData>/antigravity/accounts/slot-N/home/.gemini/...`。 */
function writeBrainTranscript(slot: number, childId: string, rows: readonly unknown[]): string {
  const logs = join(
    state.dir,
    'antigravity',
    'accounts',
    `slot-${slot}`,
    'home',
    '.gemini',
    'antigravity-cli',
    'brain',
    childId,
    '.system_generated',
    'logs',
  );
  mkdirSync(logs, { recursive: true });
  const file = join(logs, 'transcript_full.jsonl');
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

/** AGY 子转录首行是派发 USER_INPUT（读盘条目会跳过它），过程从 planner 开始。 */
const AGY_CHILD_ROWS = [
  {
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: '<USER_REQUEST>\nMEMBER_TASK_BOOK\n</USER_REQUEST>',
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    model: 'gemini-3.8-flash-low',
    thinking: 'MEMBER_THINK',
    content: 'MEMBER_PLAN',
    tool_calls: [{ name: 'read_file', args: { Path: 'notes.md' } }],
  },
  {
    step_index: 2,
    source: 'MODEL',
    type: 'GENERIC',
    status: 'DONE',
    content: 'MEMBER_TOOL_OUTPUT',
  },
];

function workflowCard(agents: WorkflowAgentView[]): TaskCardMessage {
  return {
    kind: 'tool_call',
    id: 'm1',
    turnId: 1,
    toolCallId: 'call_wf_1',
    title: 'run_workflow',
    toolName: 'run_workflow',
    toolKind: 'workflow',
    status: 'completed',
    createdAt: 1,
    content: {
      workflow: {
        name: 'Background Probe',
        status: 'completed',
        phases: [{ title: 'Background Probe', agents }],
        agentsTotal: agents.length,
        agentsDone: agents.length,
      },
    },
  };
}

describe('SessionManager.workflowAgentTranscript（task 卡）', () => {
  it('直接读文件为主：返回完整条目、卡上任务书与 nextByte', async () => {
    const sm = makeSM();
    const parent = join(state.dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const sub = join(state.dir, 'SubA.jsonl');
    writeSession(sub, [USER, ASSISTANT, TOOL_RESULT]);
    injectSession(sm, metaOf('s1', parent), {});
    appendCard(sm, taskCard(sub));

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(r.source).toBe('file');
    expect(r.taskPrompt).toBe('CARD_PROMPT');
    expect(r.entries.map((e) => e.kind)).toEqual(['text', 'tool_call', 'tool_result']);
    expect(r.entries[1]).toMatchObject({ toolName: 'bash', toolKind: 'execute', text: 'npm test' });
    expect(r.nextByte).toBeGreaterThan(0);
  });

  it('旧批量卡非主成员：从主成员 sessionFile 同目录派生 <agentId>.jsonl', async () => {
    const sm = makeSM();
    const parent = join(state.dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const subA = join(state.dir, 'SubA.jsonl');
    const subB = join(state.dir, 'SubB.jsonl');
    writeSession(subA, [USER, ASSISTANT]);
    writeSession(subB, [USER, ASSISTANT, TOOL_RESULT]);
    injectSession(sm, metaOf('s1', parent), {});
    // 旧版批量卡：只存主成员 sessionFile；请求非主成员 SubB。
    appendCard(sm, taskCard(subA, { transcriptIds: ['SubA', 'SubB'] }));

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'SubB');
    expect(r.source).toBe('file');
    expect(r.entries.map((e) => e.kind)).toEqual(['text', 'tool_call', 'tool_result']);
    // 非主成员的任务书必须来自其自己的转写文件，而不是卡级 last-writer（CARD_PROMPT）。
    expect(r.taskPrompt).toBe('TASK_PROMPT');
  });

  it('同一 key 并发调用串行化：缓存不重复追加', async () => {
    const sm = makeSM();
    const parent = join(state.dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const sub = join(state.dir, 'SubA.jsonl');
    writeSession(sub, [USER, ASSISTANT, TOOL_RESULT]);
    injectSession(sm, metaOf('s1', parent), {});
    appendCard(sm, taskCard(sub));

    const [a, b] = await Promise.all([
      sm.workflowAgentTranscript('s1', 'm1', 'SubA'),
      sm.workflowAgentTranscript('s1', 'm1', 'SubA'),
    ]);
    expect(a.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(b.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
  });

  it('文件不可读时 RPC 兜底只打一次，后续轮询命中缓存', async () => {
    const sm = makeSM();
    const parent = join(state.dir, 'nested', 'parent.jsonl');
    mkdirSync(join(state.dir, 'nested'), { recursive: true });
    writeFileSync(parent, '');
    const outside = join(state.dir, 'outside.jsonl');
    writeSession(outside, [USER, ASSISTANT]);
    let calls = 0;
    const adapter = {
      readSubagentTranscript: async (): Promise<WorkflowAgentTranscript> => {
        calls += 1;
        return {
          entries: [{ seq: 0, kind: 'text', text: 'RPC', ts: 1 }],
          nextSeq: 1,
          source: 'rpc-fallback',
        };
      },
    };
    injectSession(sm, metaOf('s1', parent), adapter);
    appendCard(sm, { ...taskCard(outside), status: 'completed' });

    const first = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(first.source).toBe('rpc-fallback');
    expect(first.entries[0]).toMatchObject({ text: 'RPC' });
    const second = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(second.entries[0]).toMatchObject({ text: 'RPC' });
    expect(calls).toBe(1);
  });

  it('锚外 sessionFile 且无 RPC 通道 → unavailable，绝不读任意 .jsonl', async () => {
    const sm = makeSM();
    const parent = join(state.dir, 'nested', 'parent.jsonl');
    mkdirSync(join(state.dir, 'nested'), { recursive: true });
    writeFileSync(parent, '');
    const outside = join(state.dir, 'outside.jsonl');
    writeSession(outside, [ASSISTANT]);
    injectSession(sm, metaOf('s1', parent), {});
    appendCard(sm, taskCard(outside));

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(r.unavailable).toBe(true);
    expect(r.entries).toEqual([]);
  });

  it('卡上没有 transcriptIds 时用 get_subagents 解析运行中成员', async () => {
    const sm = makeSM();
    const parent = join(state.dir, 'parent.jsonl');
    writeFileSync(parent, '');
    const sub = join(state.dir, 'SubA.jsonl');
    writeSession(sub, [USER, ASSISTANT]);
    const adapter = {
      listSubagents: async () => [{ id: 'SubA', parentToolCallId: 'call_1', sessionFile: sub }],
    };
    injectSession(sm, metaOf('s1', parent), adapter);
    appendCard(sm, {
      ...taskCard(sub),
      content: { taskPrompt: 'CARD_PROMPT', subagent: {} },
    });

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(r.source).toBe('file');
    expect(r.entries.map((e) => e.kind)).toEqual(['text', 'tool_call']);
  });

  it('无本地转写文件布局且无 RPC 通道的单成员 task 卡（如 kimi）→ 返回 live-only（不标 unavailable）', async () => {
    const sm = makeSM();
    injectSession(
      sm,
      makeTestSessionMeta('s1', 'kimi', { cwd: state.dir, modelId: 'kimi-for-coding' }),
      {},
    );
    appendCard(sm, {
      ...taskCard(''),
      content: { taskPrompt: 'CARD_PROMPT', subagent: { transcriptIds: ['agent-0'] } },
    });

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'agent-0');
    expect(r).toEqual({ entries: [], source: 'live-only' });
    expect(r.unavailable).toBeUndefined();
    expect(r.missing).toBeUndefined();
  });

  it('对照：具备文件布局的引擎（omp）缺 sessionFile 且无 RPC，以及旧批量卡 → 仍报 unavailable', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1', join(state.dir, 'parent.jsonl')), {});
    appendCard(sm, {
      ...taskCard(''),
      content: { taskPrompt: 'CARD_PROMPT', subagent: { transcriptIds: ['SubA'] } },
    });
    const ompMissing = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(ompMissing).toEqual({ entries: [], unavailable: true, source: 'file' });

    const smBatch = makeSM();
    injectSession(
      smBatch,
      makeTestSessionMeta('s1', 'kimi', { cwd: state.dir, modelId: 'kimi-for-coding' }),
      {},
    );
    appendCard(smBatch, {
      ...taskCard(''),
      content: { taskPrompt: 'CARD_PROMPT', subagent: { transcriptIds: ['agent-0', 'agent-1'] } },
    });
    const batch = await smBatch.workflowAgentTranscript('s1', 'm1', 'agent-0');
    expect(batch).toEqual({ entries: [], unavailable: true, source: 'file' });
  });
});

/**
 * AGY `run_workflow` 卡：没有 Claude 的 `transcriptDir`，也不是 task 卡的批量成员形态。
 * 成员就是账号槽位 `brain/<childId>` 下的官方子会话，必须复用 task 卡的读盘 + live 兜底，
 * 不得落进 DSH host（那会让 ⤢ 恒「暂不可用」）。
 */
describe('SessionManager.workflowAgentTranscript（Antigravity run_workflow 卡）', () => {
  function dshSpy(): ReturnType<typeof vi.fn> {
    return vi.fn(async () => ({ cursor: 0, events: [], hasMore: false }));
  }

  it('★ 按 childId 读账号槽位官方 brain 转录：成员任务书 + 过程，source=file，不走 DSH host', async () => {
    const sm = makeSM();
    const transcriptFile = writeBrainTranscript(7, AGY_CHILD_A, AGY_CHILD_ROWS);
    const readSubagentSnapshot = dshSpy();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, agyMeta(), {});
    appendCard(sm, workflowCard([
      { id: AGY_CHILD_A, label: 'Fast Agent', state: 'done', promptPreview: 'MEMBER_TASK_BOOK' },
    ]));

    const r = await sm.workflowAgentTranscript('s1', 'm1', AGY_CHILD_A);
    expect(r.source).toBe('file');
    expect(r.taskPrompt).toBe('MEMBER_TASK_BOOK');
    expect(r.entries.map((e) => e.kind)).toEqual(['think', 'tool_call', 'text', 'tool_result']);
    expect(r.entries.find((e) => e.kind === 'tool_call')).toMatchObject({
      toolName: 'read_file',
      text: 'notes.md',
    });
    expect(r.entries.at(-1)).toMatchObject({ kind: 'tool_result', output: 'MEMBER_TOOL_OUTPUT' });
    expect(r.nextByte).toBeGreaterThan(0);
    expect(readSubagentSnapshot, 'AGY workflow 卡不得落到 DSH host').not.toHaveBeenCalled();

    // 缓存/增量语义与 task 卡同源：文件追加后再读只补新条目（seq 连续），不重复追加。
    appendFileSync(
      transcriptFile,
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'MEMBER_TOOL_OUTPUT_2' }) + '\n',
    );
    const again = await sm.workflowAgentTranscript('s1', 'm1', AGY_CHILD_A);
    expect(again.entries.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(again.entries.at(-1)).toMatchObject({ output: 'MEMBER_TOOL_OUTPUT_2' });
    expect(readSubagentSnapshot).not.toHaveBeenCalled();
  });

  it('拒绝读取不属于该 workflow 卡的成员，不能凭任意 UUID 越权读 brain', async () => {
    const sm = makeSM();
    const readSubagentSnapshot = dshSpy();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, agyMeta(), {});
    appendCard(sm, workflowCard([
      { id: AGY_CHILD_A, label: 'Fast Agent', state: 'done', promptPreview: 'MEMBER_TASK_BOOK' },
    ]));

    const result = await sm.workflowAgentTranscript('s1', 'm1', '256a2713-f54e-449b-82ef-1fdeef32c298');
    expect(result).toEqual({ entries: [], unavailable: true, source: 'file' });
    expect(readSubagentSnapshot).not.toHaveBeenCalled();
  });

  it('官方 brain 转录缺失 → live adapter 兜底一次（source=rpc-fallback）', async () => {
    const sm = makeSM();
    const calls: Array<{ subagentId?: string }> = [];
    const readSubagentSnapshot = dshSpy();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, agyMeta(), {
      readSubagentTranscript: async (ref): Promise<WorkflowAgentTranscript> => {
        calls.push(ref);
        return {
          entries: [{ seq: 0, kind: 'text', text: 'ADAPTER_FALLBACK', ts: 1 }],
          nextSeq: 1,
          source: 'rpc-fallback',
        };
      },
    });
    appendCard(sm, workflowCard([
      { id: AGY_CHILD_A, label: 'Fast Agent', state: 'done', promptPreview: 'MEMBER_TASK_BOOK' },
    ]));

    const r = await sm.workflowAgentTranscript('s1', 'm1', AGY_CHILD_A);
    expect(r.source).toBe('rpc-fallback');
    expect(r.taskPrompt).toBe('MEMBER_TASK_BOOK');
    expect(r.entries[0]).toMatchObject({ text: 'ADAPTER_FALLBACK' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.subagentId).toBe(AGY_CHILD_A);

    const again = await sm.workflowAgentTranscript('s1', 'm1', AGY_CHILD_A);
    expect(again.entries[0]).toMatchObject({ text: 'ADAPTER_FALLBACK' });
    expect(calls, 'rpc-fallback 只打一次，后续命中缓存').toHaveLength(1);
    expect(readSubagentSnapshot, 'AGY workflow 卡不得落到 DSH host').not.toHaveBeenCalled();
  });
});

/**
 * 引擎分流：`transcriptDir` 是 Claude Code 专有字段，dsh 从不下发 ——
 * **缺席不等于数据不存在**，必须按引擎走官方 `session/follow` subagent 地址，
 * 且显式抬窗（服务端缺省 maxMessages=50，实测派发任务书在首条会丢）、
 * 把服务端 `hasMore` 如实翻成 `tooLarge` 一路透传给 UI（契约 345）。
 */
describe('SessionManager.workflowAgentTranscript（引擎分流 / 抬窗 / 截断标注）', () => {
  const DSH_EVENTS = [
    { kind: 'userMessage', sessionId: 'child-1', messageId: 'm1', seq: 0, text: '子代理任务书' },
    { kind: 'assistantSettled', sessionId: 'child-1', turn: 1, step: 1, text: '做完了', thinking: '', seq: 1 },
  ];

  const dshMeta = (engineSessionId = 'sess-1'): SessionMeta =>
    makeTestSessionMeta('s1', 'dsh', {
      cwd: state.dir,
      modelId: 'wb/g:deepseek-flash',
      engineSessionId,
    });

  it('★ dsh 无 transcriptDir：走官方 session/follow 子代理地址，并显式抬窗到 500 条', async () => {
    const readSubagentSnapshot = vi.fn(
      async (_parent: string, _child: string, _mode: string, _timeoutMs: number, _maxMessages?: number) => ({
        cursor: 9,
        events: DSH_EVENTS,
        hasMore: false,
      }),
    );
    const sm = makeSM();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, dshMeta());

    const r = await sm.workflowAgentTranscript('s1', 'no-such-card', 'agent-1');

    expect(readSubagentSnapshot).toHaveBeenCalledTimes(1);
    // 第 3 参是地址模式（无路径线索 → unknown），第 5 参是**抬窗后的**条数（缺省 50 会丢任务书）。
    expect(readSubagentSnapshot.mock.calls[0]!.slice(0, 2)).toEqual(['sess-1', 'agent-1']);
    expect(readSubagentSnapshot.mock.calls[0]![4]).toBe(500);
    expect(r.unavailable).toBeUndefined();
    expect(r.taskPrompt).toBe('子代理任务书');
    expect(r.entries.length).toBeGreaterThan(0);
    expect(r.tooLarge).toBeUndefined();
  });

  it('★ 服务端 hasMore=true → tooLarge 如实标注且不把截断窗口内的消息冒充 taskPrompt', async () => {
    const readSubagentSnapshot = vi.fn(async () => ({
      cursor: 3,
      events: [
        {
          kind: 'userMessage' as const,
          sessionId: 'child-1',
          messageId: 'm-follow',
          sourceKind: 'agent-message',
          senderSessionId: 'sess-1',
          text: '后续续跑消息',
          seq: 1,
        },
        ...DSH_EVENTS.slice(1),
      ],
      hasMore: true,
    }));
    const sm = makeSM();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, dshMeta());

    const r = await sm.workflowAgentTranscript('s1', 'no-such-card', 'agent-1');

    expect(r.tooLarge, '服务端声明还有更多时必须如实标注截断').toBe(true);
    expect(r.taskPrompt, '截断快照不得将窗口内后续父会话消息冒充初始任务书').toBeUndefined();
    expect(r.entries.length).toBeGreaterThan(0);
  });

  it('★ dsh 插件透传 parentSessionId：peer 发来的 agent-message 不得冒充任务书', async () => {
    const readSubagentSnapshot = vi.fn(async () => ({
      cursor: 3,
      events: [
        {
          kind: 'userMessage' as const,
          sessionId: 'child-1',
          messageId: 'm-peer',
          sourceKind: 'agent-message',
          senderSessionId: 'other-peer',
          text: '非父会话消息',
          seq: 1,
        },
        ...DSH_EVENTS.slice(1),
      ],
      hasMore: false,
    }));
    const sm = makeSM();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, dshMeta());

    const r = await sm.workflowAgentTranscript('s1', 'no-such-card', 'agent-1');

    expect(r.taskPrompt).toBeUndefined();
    expect(r.entries.length).toBeGreaterThan(0);
  });

  it('非 antigravity 的 workflow 卡仍走原 DSH host（分流靠能力谓词，不按 content.workflow 一刀切）', async () => {
    const readSubagentSnapshot = vi.fn(async () => ({ cursor: 1, events: DSH_EVENTS, hasMore: false }));
    const sm = makeSM();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, dshMeta());
    appendCard(sm, workflowCard([{ id: 'agent-1', label: 'Agent', state: 'done' }]));

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'agent-1');

    expect(readSubagentSnapshot).toHaveBeenCalledTimes(1);
    expect(r.taskPrompt).toBe('子代理任务书');
  });

  it('非 dsh 引擎且无 transcriptDir → unavailable（按引擎分流，绝不把专有字段当唯一判据）', async () => {
    const readSubagentSnapshot = vi.fn(async () => ({ cursor: 3, events: DSH_EVENTS, hasMore: false }));
    const sm = makeSM();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, makeTestSessionMeta('s1', 'codex', { cwd: state.dir, modelId: 'wb/g:deepseek-flash' }));

    const r = await sm.workflowAgentTranscript('s1', 'no-such-card', 'agent-1');

    expect(r.unavailable).toBe(true);
    expect(readSubagentSnapshot, '非 dsh 会话不得去打 dsh 的 follow 通道').not.toHaveBeenCalled();
  });

  it('dsh 会话缺 engineSessionId → unavailable（没有父会话 id 就无从开子代理流）', async () => {
    const readSubagentSnapshot = vi.fn(async () => ({ cursor: 0, events: [], hasMore: false }));
    const sm = makeSM();
    withDshHost(sm, { readSubagentSnapshot });
    injectSession(sm, dshMeta(''));

    const r = await sm.workflowAgentTranscript('s1', 'no-such-card', 'agent-1');
    expect(r.unavailable).toBe(true);
    expect(readSubagentSnapshot).not.toHaveBeenCalled();
  });
});
