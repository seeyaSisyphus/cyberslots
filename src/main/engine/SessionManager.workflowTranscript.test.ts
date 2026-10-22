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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 1_000_000 }));

import type { SessionMeta, UnifiedMessage, WorkflowAgentTranscript } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

async function quiesce(sm: SessionManager): Promise<void> {
  const priv = sm as unknown as {
    persistMetasTimer: ReturnType<typeof setTimeout> | null;
    persistUsageCacheTimer: ReturnType<typeof setTimeout> | null;
    warmupUsageRowCacheTimer: ReturnType<typeof setTimeout> | null;
    metaWriteChain: Promise<void>;
    persistUsageCacheChain: Promise<void>;
  };
  for (const key of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer'] as const) {
    if (priv[key]) {
      clearTimeout(priv[key]!);
      priv[key] = null;
    }
  }
  await priv.metaWriteChain.catch(() => undefined);
  await priv.persistUsageCacheChain.catch(() => undefined);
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
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
  };
  const sm = new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, parentSessionFile: string): SessionMeta {
  return {
    id,
    engine: 'omp',
    title: id,
    cwd: state.dir,
    chatMode: 'chat',
    modelId: 'wb/g:deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    engineSessionId: parentSessionFile,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

function injectSession(sm: SessionManager, meta: SessionMeta, adapter?: unknown): Live {
  const live: Live = { meta, adapter, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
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

function taskCard(sessionFile: string, extra: Record<string, unknown> = {}): UnifiedMessage {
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
  } as UnifiedMessage;
}

function appendCard(sm: SessionManager, card: UnifiedMessage): void {
  (sm as unknown as { messageStore: { append(sessionId: string, msg: UnifiedMessage): void } }).messageStore.append(
    's1',
    card,
  );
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
    appendCard(sm, taskCard(outside));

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
    } as UnifiedMessage);

    const r = await sm.workflowAgentTranscript('s1', 'm1', 'SubA');
    expect(r.source).toBe('file');
    expect(r.entries.map((e) => e.kind)).toEqual(['text', 'tool_call']);
  });
});
