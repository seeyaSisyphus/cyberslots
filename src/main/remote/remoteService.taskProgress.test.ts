/**
 * RemoteService — 子代理 / 工作流 `session.taskProgress` 300ms 增量推送回归：
 *  1) 300ms 合批窗口内多次 `tool.upsert` 合并为一条增量包，且不重复发送未变化旧条目；
 *  2) 就地更新同一 seq（如 streaming -> ok: true）能准确进入 delta，普通工具卡不触发；
 *  3) 终态（completed/failed/canceled）立即冲刷、不滞留 300ms；
 *  4) `runEpoch` 递增（拆卡重试）携带 `transcriptReset: true` 並清空基线；
 *  5) WorkflowCard（`toolKind='workflow'`）走同管道推送 `toRemoteWorkflowView`（剥除 `transcriptDir`）；
 *  6) `turn.ended` 与 `dropSession` 正确收口/清理定时器。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import type { RemoteTaskProgressEvent } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function makeService(getMessages?: (sid: string) => UnifiedMessage[] | undefined) {
  const pushed: Array<{ method: string; params: unknown }> = [];
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
      }),
      set: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
      }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [{ id: 's1', archived: false, sidechat: false }],
      getMessages: getMessages ?? (() => []),
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushed.push({ method, params });
  };
  const taskPushes = () => pushed.filter((m) => m.method === 'session.taskProgress').map((m) => m.params as RemoteTaskProgressEvent);
  const invalidatePushes = () => pushed.filter((m) => m.method === 'session.invalidate');
  return { svc, pushed, taskPushes, invalidatePushes };
}

function makeTaskMsg(opts: {
  id?: string;
  toolCallId?: string;
  status?: Extract<UnifiedMessage, { kind: 'tool_call' }>['status'];
  line?: string;
  runEpoch?: number;
  wave?: number;
  transcript?: SubagentTranscriptEntry[];
}): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: opts.id ?? 'msg-task-1',
    turnId: 1,
    toolCallId: opts.toolCallId ?? 'tc-task-1',
    toolName: 'Agent',
    toolKind: 'task',
    title: 'Explore codebase',
    status: opts.status ?? 'in_progress',
    createdAt: 100,
    content: {
      progress: {
        line: opts.line ?? 'Step running',
        transcript: opts.transcript,
      },
      subagent: {
        transcriptIds: ['sub-1'],
        ...(opts.runEpoch !== undefined ? { runEpoch: opts.runEpoch } : {}),
        ...(opts.wave !== undefined ? { wave: opts.wave } : {}),
      },
    },
  };
}

function envFor(msg: Extract<UnifiedMessage, { kind: 'tool_call' }>): EngineEventEnvelope {
  return {
    sessionId: 's1',
    ts: Date.now(),
    event: {
      type: 'tool.upsert',
      turnId: msg.turnId,
      toolCallId: msg.toolCallId,
      status: msg.status,
    },
    ops: [{ op: 'put', id: msg.id, afterId: null, msg }],
  };
}

describe('RemoteService session.taskProgress 增量推送', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('300ms 窗口合批并只下发增量条目；就地变更的 seq 同步刷新', () => {
    vi.useFakeTimers();
    const { svc, taskPushes } = makeService();

    const initial: SubagentTranscriptEntry[] = Array.from({ length: 26 }, (_, i) => ({
      seq: i + 1,
      kind: 'tool_call',
      text: `Step ${i + 1}`,
      toolName: 'Read',
      toolCallId: `c${i + 1}`,
      ts: i + 1,
    }));

    // 同一 300ms 窗内连发两次 upsert，应合批并输出第 1..26 条
    svc.ingestEngineEvents([envFor(makeTaskMsg({ transcript: initial.slice(0, 25), line: 'Step 25' }))]);
    vi.advanceTimersByTime(100);
    svc.ingestEngineEvents([envFor(makeTaskMsg({ transcript: initial, line: 'Step 26' }))]);
    expect(taskPushes()).toHaveLength(0);

    vi.advanceTimersByTime(220);
    expect(taskPushes()).toHaveLength(1);
    expect(taskPushes()[0]?.transcript?.map((e) => e.seq)).toHaveLength(26);
    expect(taskPushes()[0]?.line).toBe('Step 26');

    // 下一个步进：第 26 条就地从 streaming -> ok: true，且新增第 27 条
    const nextBatch: SubagentTranscriptEntry[] = [
      ...initial.slice(0, 25),
      { ...initial[25]!, streaming: undefined, ok: true, output: 'done-26' },
      { seq: 27, kind: 'tool_call', text: 'Step 27', toolName: 'Grep', toolCallId: 'c27', streaming: true, ts: 27 },
    ];
    svc.ingestEngineEvents([envFor(makeTaskMsg({ transcript: nextBatch, line: 'Step 27' }))]);
    vi.advanceTimersByTime(310);

    expect(taskPushes()).toHaveLength(2);
    // 绝不重复发送第 1..25 条
    expect(taskPushes()[1]?.transcript?.map((e) => e.seq)).toEqual([26, 27]);
    expect(taskPushes()[1]?.transcript?.[0]?.output).toBe('done-26');
  });

  it('终态立即冲刷，普通 execute 工具（即使带 progress.line）不推 taskProgress', () => {
    vi.useFakeTimers();
    const { svc, taskPushes } = makeService();

    const bashMsg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      kind: 'tool_call',
      id: 'msg-bash',
      turnId: 1,
      toolCallId: 'tc-bash',
      toolName: 'Bash',
      toolKind: 'execute',
      title: 'npm test',
      status: 'in_progress',
      createdAt: 1,
      content: { progress: { line: 'running bash...' } },
    };
    svc.ingestEngineEvents([envFor(bashMsg)]);
    vi.advanceTimersByTime(400);
    expect(taskPushes()).toHaveLength(0);

    svc.ingestEngineEvents([
      envFor(makeTaskMsg({
        status: 'in_progress',
        transcript: [{ seq: 1, kind: 'tool_call', text: 'Read', toolCallId: 'c1', ts: 1 }],
      })),
    ]);
    vi.advanceTimersByTime(310);
    expect(taskPushes()).toHaveLength(1);

    // 终态立即冲刷，不需要等 300ms
    svc.ingestEngineEvents([
      envFor(makeTaskMsg({
        status: 'completed',
        transcript: [
          { seq: 1, kind: 'tool_call', text: 'Read', toolCallId: 'c1', ts: 1 },
          { seq: 2, kind: 'text', text: 'all done', ts: 2 },
        ],
      })),
    ]);
    expect(taskPushes()).toHaveLength(2);
    expect(taskPushes()[1]?.status).toBe('completed');
    expect(taskPushes()[1]?.transcript?.map((e) => e.seq)).toEqual([2]);
  });

  it('runEpoch 递增（拆卡重试）发 transcriptReset=true；dropSession 清理未冲刷定时器', () => {
    vi.useFakeTimers();
    const { svc, taskPushes } = makeService();

    svc.ingestEngineEvents([
      envFor(makeTaskMsg({
        runEpoch: 1,
        transcript: [{ seq: 1, kind: 'tool_call', text: 'Old step', toolCallId: 'old', ts: 1 }],
      })),
    ]);
    vi.advanceTimersByTime(310);
    expect(taskPushes()).toHaveLength(1);

    svc.ingestEngineEvents([
      envFor(makeTaskMsg({
        runEpoch: 2,
        transcript: [{ seq: 1, kind: 'tool_call', text: 'Retry step 1', toolCallId: 'new1', ts: 2 }],
      })),
    ]);
    vi.advanceTimersByTime(310);
    expect(taskPushes()).toHaveLength(2);
    expect(taskPushes()[1]?.transcriptReset).toBe(true);
    expect(taskPushes()[1]?.runEpoch).toBe(2);
    expect(taskPushes()[1]?.transcript?.[0]?.text).toBe('Retry step 1');

    // 待冲刷进度在 dropSession 后不得再发出
    svc.ingestEngineEvents([
      envFor(makeTaskMsg({
        runEpoch: 2,
        transcript: [
          { seq: 1, kind: 'tool_call', text: 'Retry step 1', toolCallId: 'new1', ts: 2 },
          { seq: 2, kind: 'tool_call', text: 'Retry step 2', toolCallId: 'new2', ts: 3 },
        ],
      })),
    ]);
    svc.dropSession('s1');
    vi.advanceTimersByTime(400);
    expect(taskPushes()).toHaveLength(2);
  });

  it('WorkflowCard 增量走同管道推送并剥除主机 transcriptDir', () => {
    vi.useFakeTimers();
    const { svc, taskPushes } = makeService();

    const wfMsg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      kind: 'tool_call',
      id: 'msg-wf-1',
      turnId: 1,
      toolCallId: 'tc-wf-1',
      toolName: 'Workflow',
      toolKind: 'workflow',
      title: 'deep-research',
      status: 'in_progress',
      createdAt: 100,
      content: {
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          transcriptDir: '/Users/secret/host-path',
          phases: [
            {
              title: 'Phase 1',
              agents: [{ id: 'a1', label: 'Worker 1', state: 'running', toolCalls: 5 }],
            },
          ],
          agentsTotal: 1,
          agentsDone: 0,
        },
      },
    };
    svc.ingestEngineEvents([envFor(wfMsg)]);
    vi.advanceTimersByTime(310);
    expect(taskPushes()).toHaveLength(1);
    const sentWf = taskPushes()[0]?.workflow as Record<string, unknown> | undefined;
    expect(sentWf?.transcriptDir).toBeUndefined();
    expect(taskPushes()[0]?.workflow?.phases[0]?.agents[0]?.toolCalls).toBe(5);
  });

  it('原卡多波次续跑：wave >= 2 增量下发 wave 与 user 条目且不置 transcriptReset', () => {
    vi.useFakeTimers();
    let current = makeTaskMsg({
      status: 'completed',
      line: 'done',
      transcript: [{ seq: 1, kind: 'text', text: 'Wave 1 report', ts: 1 }],
    });
    const { svc, taskPushes } = makeService(() => [current]);
    svc.ingestEngineEvents([envFor(current)]);

    current = makeTaskMsg({
      status: 'in_progress',
      line: '',
      wave: 2,
      transcript: [
        { seq: 1, kind: 'text', text: 'Wave 1 report', ts: 1 },
        { seq: 2, kind: 'user', text: 'Wave 2 instruction', ts: 2 },
      ],
    });
    svc.ingestEngineEvents([envFor(current)]);
    vi.advanceTimersByTime(310);

    const lastPush = taskPushes().at(-1);
    expect(lastPush?.status).toBe('in_progress');
    expect(lastPush?.wave).toBe(2);
    expect(lastPush?.transcriptReset).toBeUndefined();
    expect(lastPush?.transcript).toEqual([
      { seq: 2, kind: 'user', text: 'Wave 2 instruction', ts: 2 },
    ]);
  });

  it('同 seq 编辑条目补齐 diff / additions / deletions 后签名变化并触发推送', () => {
    vi.useFakeTimers();
    let current = makeTaskMsg({
      status: 'in_progress',
      line: 'editing',
      transcript: [
        {
          seq: 1,
          kind: 'tool_call',
          toolCallId: 'tc-e',
          toolName: 'edit_file',
          toolKind: 'edit',
          text: 'Edit src/a.ts',
          ts: 1,
        },
      ],
    });
    const { svc, taskPushes } = makeService(() => [current]);
    svc.ingestEngineEvents([envFor(current)]);
    vi.advanceTimersByTime(310);
    const firstLen = taskPushes().length;

    current = makeTaskMsg({
      status: 'in_progress',
      line: 'editing',
      transcript: [
        {
          seq: 1,
          kind: 'tool_call',
          toolCallId: 'tc-e',
          toolName: 'edit_file',
          toolKind: 'edit',
          text: 'Edit src/a.ts',
          locations: ['src/a.ts'],
          diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
          additions: 1,
          deletions: 1,
          ts: 1,
        },
      ],
    });
    svc.ingestEngineEvents([envFor(current)]);
    vi.advanceTimersByTime(310);
    expect(taskPushes().length).toBeGreaterThan(firstLen);
    expect(taskPushes().at(-1)?.transcript?.[0]).toMatchObject({
      diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
      additions: 1,
      deletions: 1,
    });
  });

  it('终态 taskProgress 立即携带 durationMs / stats / 权威模型 / name（并剥除 sessionFile），且支持 bgFallbackSettled 置位与擦除', () => {
    vi.useFakeTimers();
    const { svc, taskPushes } = makeService();

    const startMsg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      kind: 'tool_call',
      id: 'msg-meta-1',
      turnId: 1,
      toolCallId: 'tc-meta-1',
      toolName: 'Agent',
      toolKind: 'task',
      title: 'Audit',
      status: 'in_progress',
      createdAt: 100,
      content: {
        subagent: {
          name: 'OS Auditor',
          model: 'haiku',
          modelSource: 'inherited',
          sessionFile: '/tmp/secret-session.jsonl',
          transcriptIds: ['sub-1'],
        },
        progress: { line: 'Running' },
      },
    };
    svc.ingestEngineEvents([envFor(startMsg)]);
    vi.advanceTimersByTime(300);
    expect(taskPushes()).toHaveLength(1);
    expect(taskPushes()[0]?.subagent).toEqual({
      name: 'OS Auditor',
      model: 'haiku',
      modelSource: 'inherited',
    });
    expect((taskPushes()[0]?.subagent as Record<string, unknown> | undefined)?.sessionFile).toBeUndefined();

    // 兜底收尾置位 -> 下发 bgFallbackSettled: true
    svc.ingestEngineEvents([
      envFor({
        ...startMsg,
        content: { ...startMsg.content, bgFallbackSettled: true },
      }),
    ]);
    vi.advanceTimersByTime(300);
    expect(taskPushes().at(-1)?.bgFallbackSettled).toBe(true);

    // 真实终态引擎帧到来 -> 擦除 bgFallbackSettled (false) 并补齐 durationMs + stats + engine model
    svc.ingestEngineEvents([
      envFor({
        ...startMsg,
        status: 'completed',
        durationMs: 438_000,
        content: {
          subagent: {
            name: 'OS Auditor',
            model: 'deepseek-flash',
            modelSource: 'engine',
            sessionFile: '/tmp/secret-session.jsonl',
            stats: { totalTokens: 13_420_000, totalDurationMs: 438_000, totalToolUseCount: 80 },
            resultSource: 'output',
            transcriptIds: ['sub-1'],
          },
          progress: { line: '' },
        },
      }),
    ]);
    const termPush = taskPushes().at(-1);
    expect(termPush?.status).toBe('completed');
    expect(termPush?.durationMs).toBe(438_000);
    expect(termPush?.bgFallbackSettled).toBe(false);
    expect(termPush?.subagent).toEqual({
      name: 'OS Auditor',
      model: 'deepseek-flash',
      modelSource: 'engine',
      stats: { totalTokens: 13_420_000, totalDurationMs: 438_000, totalToolUseCount: 80 },
      resultSource: 'output',
    });
  });
});
