import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SWARM_WORKER_PROFILE } from '@shared/swarmRail';
import type { EngineEvent, ToolCallStatus } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import type { CanonicalFrame } from '../ir';
import type { ToolCardContentInput } from '../toolCard';
import {
  acpSubagentTitle,
  acpSwarmAuxiliaryAction,
  acpSwarmPromptText,
  acpSwarmWorkerAction,
  acpToolContent,
  acpToolKind,
} from './antigravityAcp';
import {
  AntigravitySubagentController,
  type AntigravitySubagentControllerHost,
} from './antigravitySubagentController';
import { AntigravitySubagentLifecycle, sameSwarmAddInput } from './antigravitySubagentLifecycle';
import { AntigravityTranscriptWatcher, buildTranscriptToolCallUpdate } from './antigravityTranscriptWatch';
import { FAKE_AGENT_SESSION_ID, createAntigravityHarness, waitFor } from './fixtures/fakeAgent';

const harnessCleanups: Array<() => Promise<void>> = [];

describe('Antigravity native Swarm adapter integration', () => {
  let root = '';
  const SESSION_ID = '13f5a28c-8011-4d08-9854-27ecaa0cd39a';
  const WORKER_A = 'ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4';
  const MONITOR_ID = 'f492abac-1953-4ae5-a02b-0368221e4503';
  const HELPER_ID = 'cccccccc-dddd-4eee-8fff-111111111111';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cs-agy-swarm-'));
  });

  afterEach(async () => {
    await Promise.all(harnessCleanups.splice(0).map((c) => c()));
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function swarmDirOf(): string {
    const dir = join(root, '.gemini', 'antigravity-cli', 'brain', SESSION_ID, '.system_generated', 'swarm');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeSwarmState(input: {
    members: Record<string, Record<string, unknown>>;
    posts: Array<Record<string, unknown>>;
  }): void {
    const dir = swarmDirOf();
    writeFileSync(
      join(dir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: SESSION_ID }),
    );
    writeFileSync(
      join(dir, 'members.json'),
      JSON.stringify({ title: 'Swarm Test', members: input.members }),
    );
    writeFileSync(
      join(dir, 'board.jsonl'),
      `${input.posts.map((p) => JSON.stringify(p)).join('\n')}\n`,
    );
  }

  function createTestController(dispatches: Array<{
    resultStepIndex: number;
    rawInput: Record<string, unknown>;
    childIds: readonly string[];
  }> = []) {
    const registered: Array<{ key: string; title?: string }> = [];
    const revoked: string[] = [];
    const settled: Array<{ key: string; expectContinuation?: boolean }> = [];
    const upserts: Array<{
      update: Record<string, unknown>;
      extraContent: ToolCardContentInput | undefined;
      forcedStatus: ToolCallStatus | undefined;
    }> = [];
    const ingested: CanonicalFrame[] = [];

    const host: AntigravitySubagentControllerHost = {
      background: {
        register: (key = '', opts) => {
          registered.push({ key, title: opts?.title });
          return true;
        },
        revoke: (key) => {
          revoked.push(key);
          return true;
        },
        settle: (opts) => {
          settled.push({ key: opts.key ?? '', expectContinuation: opts.expectContinuation });
          return true;
        },
      },
      transcript: {
        turnEndSubagentDispatches: () => dispatches,
        collectTurnEndRunningTaskIds: vi.fn(),
        startWatching: vi.fn(),
      },
      upsertTool: (update, _isUpdate, extraContent, forcedStatus) => {
        upserts.push({ update, extraContent, forcedStatus });
      },
      emitIntent: (frame) => {
        ingested.push(frame);
      },
      canWatch: () => true,
      isDisposed: () => false,
      sessionId: () => SESSION_ID,
      cwd: () => root,
      acpArgs: () => ['acp'],
      env: () => ({ HOME: root }),
      pollMs: 20,
      bindTimeoutMs: 500,
    };

    const controller = new AntigravitySubagentController(() => host);
    return { controller, host, registered, revoked, settled, upserts, ingested };
  }

  it('支持批量 tasks:[...] 的 swarm{action:"add"} 分类、标题、任务书与生命周期绑定', () => {
    const batchInput = {
      toolName: 'swarm',
      action: 'add',
      name: 'shard',
      brief: 'Audit assigned module',
      tasks: ['src/main/ipc.ts', 'src/shared/remote.ts'],
    };
    expect(acpSwarmWorkerAction({ name: 'swarm' }, batchInput)).toBe(true);
    expect(acpToolKind('other', batchInput, 'swarm', 'swarm')).toBe('task');
    expect(acpSubagentTitle(batchInput, 'swarm', 'task')).toBe('shard (×2)');
    expect(acpSwarmPromptText(batchInput)).toContain('Audit assigned module');
    expect(acpSwarmPromptText(batchInput)).toContain('1. src/main/ipc.ts');
    expect(acpToolContent({ name: 'swarm' }, batchInput, 'swarm').taskPrompt).toContain('2. src/shared/remote.ts');

    const noBriefTasksOnly = {
      action: 'add',
      tasks: [{ name: 'mod-a', brief: 'Check A' }, { name: 'mod-b', brief: 'Check B' }],
    };
    expect(sameSwarmAddInput(noBriefTasksOnly, { ...noBriefTasksOnly })).toBe(true);
    expect(sameSwarmAddInput(noBriefTasksOnly, { action: 'add', tasks: ['different'] })).toBe(false);

    const lifecycle = new AntigravitySubagentLifecycle();
    lifecycle.track({ callId: 'call-batch', title: 'mod-a (×2)', rawInput: noBriefTasksOnly }, []);
    const bound = lifecycle.bind({
      resultStepIndex: 5,
      rawInput: noBriefTasksOnly,
      childIds: [WORKER_A, HELPER_ID],
    });
    expect(bound?.callId).toBe('call-batch');
    expect(bound?.childIds).toEqual([WORKER_A, HELPER_ID]);
  });

  it('格式化转录工具帧（swarm / read_board / post_message / swarm_wait）并将只读动作标为 read', () => {
    expect(acpToolKind('other', { action: 'status' }, 'swarm', 'swarm')).toBe('read');
    expect(acpToolKind('other', { action: 'models' }, 'swarm', 'swarm')).toBe('read');
    expect(acpToolKind('other', { name: 'read_board' }, 'read_board')).toBe('read');

    const titleCall = buildTranscriptToolCallUpdate(
      { resultStepIndex: 2, name: 'swarm', args: { action: 'title', title: 'Magic Chips' } },
      root,
    );
    expect(titleCall).toMatchObject({ name: 'swarm', kind: 'other', title: 'Swarm: Magic Chips' });

    const statusCall = buildTranscriptToolCallUpdate(
      { resultStepIndex: 3, name: 'swarm', args: { action: 'status' } },
      root,
    );
    expect(statusCall).toMatchObject({ name: 'swarm', kind: 'read', title: 'Swarm status' });

    const killCall = buildTranscriptToolCallUpdate(
      { resultStepIndex: 4, name: 'swarm', args: { action: 'kill', name: 'monitor' } },
      root,
    );
    expect(killCall.title).toBe('Stop swarm worker monitor');

    const readCall = buildTranscriptToolCallUpdate(
      { resultStepIndex: 5, name: 'read_board', args: { since: '3' } },
      root,
    );
    expect(readCall).toMatchObject({ name: 'read_board', kind: 'read', title: 'Read swarm board #3+' });

    const postCall = buildTranscriptToolCallUpdate(
      { resultStepIndex: 6, name: 'post_message', args: { message: '@w1 go' } },
      root,
    );
    expect(postCall).toMatchObject({ name: 'post_message', title: 'Post to swarm board' });

    const waitCall = buildTranscriptToolCallUpdate(
      { resultStepIndex: 7, name: 'swarm_wait', args: { since: '4' } },
      root,
    );
    expect(waitCall).toMatchObject({ name: 'swarm_wait', title: 'Wait on swarm board #4+' });
  });

  it('按 childId#swarm:seq 精确去重：非结项消息不误关卡片、快照暂不可读不泄漏短通知、支持第二波 [done] 复醒', () => {
    const { controller, settled, upserts, ingested } = createTestController();
    const rawInput = { toolName: 'swarm', action: 'add', name: 'worker-a', brief: 'Implement RPC' };

    controller.dispatch(
      {
        toolCallId: 'call-w1',
        name: 'swarm',
        status: 'completed',
        rawInput,
        rawOutput: { conversationId: WORKER_A },
      },
      rawInput,
      'in_progress',
      'worker-a',
    );

    // 验证同步镜像 BackgroundTaskRegistry（detail.agentType = 'swarm-worker'）
    expect(ingested.some((f) => f.kind === 'background.task.upsert' && f.task.detail?.agentType === SWARM_WORKER_PROFILE)).toBe(true);

    // 验证普通非 swarm invoke_subagent 同样镜像进 BackgroundTaskRegistry（带稳定 subagent:<callId> 键），
    // 且 detail.agentType !== SWARM_WORKER_PROFILE，不会被 countRunningSwarmTasks 误计入 Swarm 成员数。
    const plainCheck = createTestController();
    plainCheck.controller.dispatch(
      { toolCallId: 'call-plain-sub', name: 'invoke_subagent', status: 'completed', rawInput: { TypeName: 'self', Prompt: 'hi' } },
      { TypeName: 'self', Prompt: 'hi' },
      'completed',
      'invoke_subagent',
    );
    const plainUpserts = plainCheck.ingested.filter((f) => f.kind === 'background.task.upsert');
    expect(plainUpserts).toHaveLength(1);
    expect(plainUpserts[0]).toMatchObject({
      kind: 'background.task.upsert',
      task: {
        id: 'subagent:call-plain-sub',
        kind: 'subagent',
        status: 'running',
        link: { toolCallId: 'call-plain-sub' },
      },
    });
    expect(plainUpserts[0]?.kind === 'background.task.upsert' && plainUpserts[0].task.detail?.agentType).not.toBe(
      SWARM_WORKER_PROFILE,
    );
    plainCheck.controller.dispose();
    expect(plainCheck.ingested.some((f) => f.kind === 'background.task.reset')).toBe(true);

    // 1. 快照尚未初始化时收到唤醒：放行接续但绝不用裸 "[swarm] new board message #2" 误结项卡片
    const wakeBeforeInit = { childId: WORKER_A, text: '[swarm] new board message #2' };
    expect(controller.complete(wakeBeforeInit)).toBe(true);
    expect(controller.isCompletionHandled(WORKER_A, wakeBeforeInit)).toBe(true);
    expect(settled).toHaveLength(0);
    expect(upserts).toHaveLength(0);

    // 2. 落盘普通进度帖 #3（无 [done]）：放行一次接续、记录 handled(#3)、保持成员在跑
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
        'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'mentions', last_read_seq: 3 },
      },
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Implement RPC' },
        { seq: 3, agent: 'worker-a', text: '@coordinator Question: should we keep legacy alias?' },
      ],
    });
    const wakeSeq3 = { childId: WORKER_A, text: '[swarm] new board message #3' };
    expect(controller.complete(wakeSeq3)).toBe(true);
    expect(controller.isCompletionHandled(WORKER_A, wakeSeq3)).toBe(true);
    expect(controller.complete(wakeSeq3)).toBe(false);
    expect(settled).toHaveLength(0);

    // 3. 第一波 [done] 结项帖 #4：回填真实板消息正文并结算卡片与 BackgroundTaskRegistry
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 3 },
        'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'mentions', last_read_seq: 4 },
      },
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Implement RPC' },
        { seq: 4, agent: 'worker-a', text: '@coordinator [done] Wave 1 RPC complete.' },
      ],
    });
    const wakeSeq4 = { childId: WORKER_A, text: '[swarm] new board message #4' };
    expect(controller.complete(wakeSeq4)).toBe(true);
    expect(settled).toEqual([{ key: WORKER_A, expectContinuation: true }]);
    expect(upserts.at(-1)?.extraContent?.text).toBe('@coordinator [done] Wave 1 RPC complete.');
    expect(ingested.some((f) => f.kind === 'background.task.settled' && f.taskId === WORKER_A && f.status === 'completed')).toBe(true);

    // 4. 第二波 Coordinator 再次 @worker-a 复醒并发出 #6 [done]：不被 #4 的 handled 吞掉！
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 5 },
        'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'mentions', last_read_seq: 6 },
      },
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Implement RPC' },
        { seq: 4, agent: 'worker-a', text: '@coordinator [done] Wave 1 RPC complete.' },
        { seq: 5, agent: 'coordinator', text: '@worker-a Fix edge case in Wave 2' },
        { seq: 6, agent: 'worker-a', text: '@coordinator [done] Wave 2 edge case fixed.' },
      ],
    });
    const wakeSeq6 = { childId: WORKER_A, text: '[swarm] new board message #6' };
    expect(controller.isCompletionHandled(WORKER_A, wakeSeq6)).toBe(false);
    expect(controller.complete(wakeSeq6)).toBe(true);
    expect(controller.isCompletionHandled(WORKER_A, wakeSeq6)).toBe(true);

    controller.dispose();
  });

  it('守护成员（monitor）延迟绑定回执会话路径且不占后台账，对账支持 extra working / post_message 防早收 / kill 退役', () => {
    const auxInput = { toolName: 'swarm', action: 'add', name: 'monitor', brief: 'Monitor stalls' };
    const dispatches = [{ resultStepIndex: 2, rawInput: auxInput, childIds: [MONITOR_ID] }];
    const { controller, registered, revoked, settled, upserts, ingested } = createTestController(dispatches);

    // monitor 空回执派发 → 不占后台活性账，回合末绑定回填 transcriptIds 并维持 completed detached 回执
    controller.dispatch(
      { toolCallId: 'call-mon', name: 'swarm', status: 'completed', rawInput: auxInput },
      auxInput,
      'completed',
      'monitor',
    );
    expect(registered).toHaveLength(0);

    // 同时登记一个业务成员 worker-a + 磁盘上存在自建 helper 正在 working
    const workerInput = { toolName: 'swarm', action: 'add', name: 'worker-a', brief: 'Build UI' };
    controller.dispatch(
      {
        toolCallId: 'call-w1',
        name: 'swarm',
        status: 'completed',
        rawInput: workerInput,
        rawOutput: { conversationId: WORKER_A },
      },
      workerInput,
      'in_progress',
      'worker-a',
    );
    expect(registered.map((r) => r.key)).toEqual([WORKER_A]);

    // 本轮 Coordinator 发了 post_message 但没调 swarm_wait：不得把尚未跑起的成员当成 allParkedAfterReply 误收口
    controller.dispatch(
      { toolCallId: 'call-post', name: 'post_message', status: 'completed', rawInput: { message: '@worker-a check style' } },
      { message: '@worker-a check style' },
      'completed',
      'Post to swarm board',
    );

    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
        monitor: { conversation_id: MONITOR_ID, role: 'worker', wake_mode: 'mentions', last_read_seq: 2 },
        'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'mentions', last_read_seq: 1 },
        'helper-1': { conversation_id: HELPER_ID, role: 'worker', wake_mode: 'working', last_read_seq: 2 },
      },
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Build UI' },
        { seq: 2, agent: 'coordinator', text: '@worker-a check style' },
      ],
    });

    controller.bindFromTranscript();

    // monitor 已回填 transcriptIds 且不产生额外注册；helper-1 作为单调 wave key 纳入后台保活；worker-a 未被误收口
    const monUpsert = upserts.find((u) => u.update.toolCallId === 'call-mon');
    expect(monUpsert?.extraContent?.subagent?.transcriptIds).toEqual([MONITOR_ID]);
    expect(monUpsert?.extraContent?.receipt).toBe(true);
    expect(registered.map((r) => r.key)).toContain(`swarm:live:${HELPER_ID}:1`);
    expect(settled).toHaveLength(0);

    // Coordinator 调用 swarm{action:"kill"} 退役 worker-a，helper-1 也回到 waiting → 对账自动结算两者
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
        monitor: { conversation_id: MONITOR_ID, role: 'worker', wake_mode: 'mentions', last_read_seq: 2 },
        'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'mentions', killed: true, last_read_seq: 2 },
        'helper-1': { conversation_id: HELPER_ID, role: 'worker', wake_mode: 'mentions', last_read_seq: 2 },
      },
      posts: [{ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Build UI' }],
    });
    controller.dispatch(
      { toolCallId: 'call-kill', name: 'swarm', status: 'completed', rawInput: { action: 'kill', name: 'worker-a' } },
      { action: 'kill', name: 'worker-a' },
      'completed',
      'Stop swarm worker worker-a',
    );
    expect(settled.map((s) => s.key)).toEqual([WORKER_A, `swarm:live:${HELPER_ID}:1`]);
    const workerSettledUpsert = upserts.filter((u) => u.update.toolCallId === 'call-w1').at(-1);
    expect(workerSettledUpsert?.extraContent?.text).toBe('Retired');

    // 验证 Wave 3 复醒 helper-1 分配新单调键 :2（且不被真实 BackgroundLedger tombstone 吞掉），interrupt 清之
    const realLedger = new BackgroundLedger({ emit: () => {} });
    const ledgerController = new AntigravitySubagentController(() => ({
      background: realLedger,
      transcript: {
        turnEndSubagentDispatches: () => [],
        collectTurnEndRunningTaskIds: vi.fn(),
        startWatching: vi.fn(),
      },
      upsertTool: () => {},
      canWatch: () => true,
      isDisposed: () => false,
      sessionId: () => SESSION_ID,
      cwd: () => root,
      acpArgs: () => ['acp'],
      env: () => ({ HOME: root }),
      pollMs: 20,
      bindTimeoutMs: 500,
    }));
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
        'helper-1': { conversation_id: HELPER_ID, role: 'worker', wake_mode: 'working', last_read_seq: 2 },
      },
      posts: [],
    });
    ledgerController.dispatch({ toolCallId: 'call-st-1', name: 'swarm', status: 'completed' }, { action: 'status' }, 'completed', 'Swarm status');
    expect(realLedger.hasPending()).toBe(true);
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
        'helper-1': { conversation_id: HELPER_ID, role: 'worker', wake_mode: 'waiting', last_read_seq: 2 },
      },
      posts: [],
    });
    ledgerController.dispatch({ toolCallId: 'call-st-2', name: 'swarm', status: 'completed' }, { action: 'status' }, 'completed', 'Swarm status');
    expect(realLedger.hasPending()).toBe(false);
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
        'helper-1': { conversation_id: HELPER_ID, role: 'worker', wake_mode: 'working', last_read_seq: 2 },
      },
      posts: [],
    });
    ledgerController.dispatch({ toolCallId: 'call-st-3', name: 'swarm', status: 'completed' }, { action: 'status' }, 'completed', 'Swarm status');
    expect(realLedger.hasPending()).toBe(true);
    ledgerController.dispose();

    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
        'helper-1': { conversation_id: HELPER_ID, role: 'worker', wake_mode: 'working', last_read_seq: 2 },
      },
      posts: [],
    });
    controller.dispatch(
      { toolCallId: 'call-st', name: 'swarm', status: 'completed', rawInput: { action: 'status' } },
      { action: 'status' },
      'completed',
      'Swarm status',
    );
    controller.interrupt();
    expect(revoked).toContain(`swarm:live:${HELPER_ID}:2`);

    // 登记一条未完成占位后 dispose → 触发 background.task.reset
    controller.dispatch(
      { toolCallId: 'call-pending', name: 'swarm', status: 'completed', rawInput: workerInput },
      workerInput,
      'in_progress',
      'worker-a',
    );
    controller.dispose();
    expect(ingested.at(-1)).toEqual({ kind: 'background.task.reset' });
  });

  it('混合分片任务不误判 auxiliary，allParkedAfterReply 对未完成 blocker 工人仅收 detached 回执且不伪造 completed', () => {
    expect(
      acpSwarmAuxiliaryAction(
        { name: 'swarm' },
        {
          action: 'add',
          tasks: [
            { name: 'monitor', brief: 'Watch stalls' },
            { name: 'coder', brief: 'Implement feature' },
          ],
        },
      ),
    ).toBe(false);

    const { controller, settled, upserts } = createTestController();
    const rawInput = { action: 'add', name: 'worker-blocker', brief: 'Check ambiguity' };
    controller.dispatch(
      {
        toolCallId: 'call-blk',
        name: 'swarm',
        status: 'in_progress',
        rawInput,
        rawOutput: { conversationId: WORKER_A },
      },
      rawInput,
      'in_progress',
      'worker-blocker',
    );
    // 重置本轮 dispatch 标记以模拟次轮仅回复并全部等待（worker 未发 [done] 而是停在 blocker 提问）
    controller.onTurnFinished(false);
    writeSwarmState({
      members: {
        coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'waiting', last_read_seq: 2 },
        'worker-blocker': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'waiting', last_read_seq: 2 },
      },
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-blocker Check ambiguity' },
        { seq: 2, agent: 'worker-blocker', text: 'Blocked: need schema clarification from user.' },
      ],
    });
    controller.bindFromTranscript();
    expect(settled).toEqual([{ key: WORKER_A, expectContinuation: false }]);
    const detachedUpsert = upserts.filter((u) => u.update.toolCallId === 'call-blk').at(-1);
    expect(detachedUpsert?.extraContent).toMatchObject({
      background: false,
      receipt: true,
      bgTracking: 'detached',
    });
    expect(detachedUpsert?.extraContent?.text).toBeUndefined();
    controller.dispose();
  });

  it('非 yolo 模式下 swarm_wait 挂起等待板消息时不触发 stalledPlanner Continue 注入', () => {
    const geminiDir = join(root, '.gemini');
    const logsDir = join(geminiDir, 'antigravity-cli', 'brain', SESSION_ID, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript_full.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'swarm_wait', args: { since: '2' } }],
      })}\n`,
      'utf8',
    );
    const stalled = vi.fn();
    const tools: Record<string, unknown>[] = [];
    const watcher = new AntigravityTranscriptWatcher(
      {
        sessionId: () => SESSION_ID,
        cwd: root,
        acpArgs: () => ['acp', '--gemini-dir', geminiDir],
        skipPermissions: () => false,
        isBusyOnAcp: () => false,
        hasBackgroundPending: () => true,
        isSubagentMessageConsumed: () => false,
        onTaskCompletion: () => {},
        onSubagentMessage: () => {},
        onOpenTurn: () => {},
        onThinking: () => {},
        onText: () => {},
        onToolCall: (upd) => tools.push(upd),
        onTurnComplete: () => {},
        onInteractionStall: stalled,
      },
      { pollMs: 10, stallMs: 20 },
    );
    watcher.pollOnce(0);
    watcher.pollOnce(1_000);
    expect(stalled).not.toHaveBeenCalled();
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: 'swarm_wait', title: 'Wait on swarm board #2+' });
  });

  it('真实 createAntigravityHarness 端到端：入站经 ACP SDK 剥离 update.name 且无 rawInput.toolName 时仍正常派发、保活与结项', async () => {
    const geminiDir = join(root, '.gemini');
    const swDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'swarm');
    const WORKER_E2E = 'e2e00000-0000-4000-8000-000000000001';
    const h = createAntigravityHarness({
      adapter: {
        selfResumedQuietMs: 120,
        acpArgs: ['acp', '--gemini-dir', geminiDir],
        env: { HOME: root },
      },
      promptHandler: `
        const fs = require('node:fs');
        const path = require('node:path');
        const swDir = ${JSON.stringify(swDir)};
        const goDonePath = path.join(swDir, 'go-done');
        fs.mkdirSync(swDir, { recursive: true });
        fs.writeFileSync(path.join(swDir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: ${JSON.stringify(FAKE_AGENT_SESSION_ID)} }));
        fs.writeFileSync(path.join(swDir, 'members.json'), JSON.stringify({
          title: 'E2E Swarm',
          members: {
            coordinator: { conversation_id: ${JSON.stringify(FAKE_AGENT_SESSION_ID)}, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
            'worker-e2e': { conversation_id: ${JSON.stringify(WORKER_E2E)}, role: 'worker', wake_mode: 'working', last_read_seq: 1 },
          },
        }));
        fs.writeFileSync(path.join(swDir, 'board.jsonl'), JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-e2e Ship feature' }) + '\\n');
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'sw-add-1',
          name: 'swarm',
          title: 'Run swarm',
          status: 'in_progress',
          rawInput: { action: 'add', name: 'worker-e2e', brief: 'Ship feature' },
        });
        update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'sw-add-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: '{"conversation_id":"${WORKER_E2E}"}' } }],
        });
        result(message.id, { stopReason: 'end_turn' });
        // 等父进程确认首轮 turn.ended(backgroundPending=true) 后再写结项态，消除 15ms 竞态导致 backgroundPending 丢失。
        const poll = setInterval(() => {
          if (!fs.existsSync(goDonePath)) return;
          clearInterval(poll);
          fs.writeFileSync(path.join(swDir, 'members.json'), JSON.stringify({
            title: 'E2E Swarm',
            members: {
              coordinator: { conversation_id: ${JSON.stringify(FAKE_AGENT_SESSION_ID)}, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 2 },
              'worker-e2e': { conversation_id: ${JSON.stringify(WORKER_E2E)}, role: 'worker', wake_mode: 'waiting', last_read_seq: 2 },
            },
          }));
          fs.appendFileSync(path.join(swDir, 'board.jsonl'), JSON.stringify({ seq: 2, agent: 'worker-e2e', text: '@coordinator [done] E2E shipped.' }) + '\\n');
          update({
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-18T00:00:00Z sender=${WORKER_E2E} priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #2\\n</SYSTEM_MESSAGE>',
            },
          });
          setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'SWARM_DONE_SUMMARY' } }), 20);
        }, 10);
        poll.unref();
      `,
    });
    harnessCleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('启动 swarm');

    const upserts = h.events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
    const opens = upserts.filter((e) => e.toolCallId === 'sw-add-1');
    expect(
      opens.some((e) => e.toolName === 'swarm' && e.toolKind === 'task' && e.title === 'worker-e2e'),
      `opens=${JSON.stringify(opens)}`,
    ).toBe(true);
    const ended1 = h.events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended')[0];
    expect(ended1?.backgroundPending).toBe(true);

    writeFileSync(join(swDir, 'go-done'), '');
    await waitFor(() => h.events.filter((e) => e.type === 'turn.ended').length === 2);
    const settledCard = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'sw-add-1')
      .at(-1);
    expect(settledCard).toMatchObject({
      status: 'completed',
      content: { background: false, receipt: false, bgTracking: 'live', text: '@coordinator [done] E2E shipped.' },
    });
    expect(
      h.events.some((e) => e.type === 'text.delta' && e.text === 'SWARM_DONE_SUMMARY'),
    ).toBe(true);
  });

  it('复数 conversation_ids 分片批派注册并结算全部 worker', () => {
    const W1 = 'a1000000-0000-4000-8000-000000000001';
    const W2 = 'a2000000-0000-4000-8000-000000000002';
    const { controller, registered, settled } = createTestController();
    try {
      const batchInput = { action: 'add', name: 'shard', brief: 'Audit slices', tasks: ['one', 'two'] };
      controller.dispatch(
        {
          toolCallId: 'call-shard',
          name: 'swarm',
          status: 'completed',
          rawInput: batchInput,
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ conversation_ids: [W1, W2] }) } }],
        },
        batchInput,
        'completed',
        'shard (×2)',
      );
      expect(registered.map((r) => r.key)).toEqual([W1, W2]);

      writeSwarmState({
        members: {
          coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 3 },
          'shard-1': { conversation_id: W1, role: 'worker', wake_mode: 'waiting', last_read_seq: 2 },
          'shard-2': { conversation_id: W2, role: 'worker', wake_mode: 'waiting', last_read_seq: 3 },
        },
        posts: [
          { seq: 1, agent: 'coordinator', kind: 'brief', text: '@shard-1 Audit one' },
          { seq: 2, agent: 'shard-1', text: '@coordinator [done] slice 1 ok' },
          { seq: 3, agent: 'shard-2', text: '@coordinator [done] slice 2 ok' },
        ],
      });

      expect(
        controller.complete({ childId: W1, text: '[swarm] new board message #2' }),
      ).toBe(true);
      expect(
        controller.complete({ childId: W2, text: '[swarm] new board message #3' }),
      ).toBe(true);
      expect(settled.map((s) => s.key)).toEqual([W1, W2]);
    } finally {
      controller.dispose();
    }
  });

  it('混合 [monitor, coder] 批派不泄漏守望成员到账本，且识别 sender=coordinatorSessionId 与范围 #2...#3 唤醒头', () => {
    const CODER_ID = 'c0de0000-0000-4000-8000-000000000001';
    const statuses: Array<{ change: string; alive: number; pending: number }> = [];
    const intents: CanonicalFrame[] = [];
    const realLedger = new BackgroundLedger({
      emit: (s) => statuses.push({ change: s.change, alive: s.alive, pending: s.pending }),
    });
    const controller = new AntigravitySubagentController(() => ({
      background: realLedger,
      transcript: {
        turnEndSubagentDispatches: () => [],
        collectTurnEndRunningTaskIds: vi.fn(),
        startWatching: vi.fn(),
      },
      upsertTool: () => {},
      emitIntent: (f) => intents.push(f),
      canWatch: () => true,
      isDisposed: () => false,
      sessionId: () => SESSION_ID,
      cwd: () => root,
      acpArgs: () => ['acp'],
      env: () => ({ HOME: root }),
      pollMs: 20,
      bindTimeoutMs: 500,
    }));
    try {
      writeSwarmState({
        members: {
          coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
          monitor: { conversation_id: MONITOR_ID, role: 'monitor', wake_mode: 'timer', last_read_seq: 1 },
          coder: { conversation_id: CODER_ID, role: 'worker', wake_mode: 'working', last_read_seq: 1 },
        },
        posts: [{ seq: 1, agent: 'coordinator', kind: 'brief', text: '@coder Implement fix' }],
      });

      const mixedInput = { action: 'add', name: 'team', brief: 'Monitor + Code', tasks: ['monitor', 'coder'] };
      controller.dispatch(
        {
          toolCallId: 'call-mixed',
          name: 'swarm',
          status: 'completed',
          rawInput: mixedInput,
          rawOutput: { conversation_ids: [MONITOR_ID, CODER_ID] },
        },
        mixedInput,
        'completed',
        'team (×2)',
      );
      controller.bindFromTranscript();
      expect(realLedger.hasPending()).toBe(true);
      expect(statuses.at(-1)?.alive).toBe(1);
      expect(intents).toContainEqual(
        expect.objectContaining({ kind: 'background.task.settled', taskId: MONITOR_ID, status: 'completed' }),
      );

      writeSwarmState({
        members: {
          coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 3 },
          monitor: { conversation_id: MONITOR_ID, role: 'monitor', wake_mode: 'timer', last_read_seq: 1 },
          coder: { conversation_id: CODER_ID, role: 'worker', wake_mode: 'waiting', last_read_seq: 3 },
        },
        posts: [
          { seq: 1, agent: 'coordinator', kind: 'brief', text: '@coder Implement fix' },
          { seq: 2, agent: 'coder', text: '@coordinator [done] Mixed batch worker done.' },
          { seq: 3, agent: 'coder', text: 'extra note after done' },
        ],
      });

      const handled = controller.complete({
        childId: SESSION_ID,
        text: '[swarm] new board message #2...#3',
      });
      expect(handled).toBe(true);
      expect(realLedger.hasPending()).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it('turnActive=false 空闲期调用 cancel() 回滚后台任务台账且不把 postCancel 锁存到下一回合', async () => {
    const geminiDir = join(root, '.gemini');
    const swDir = join(geminiDir, 'antigravity-cli', 'brain', FAKE_AGENT_SESSION_ID, '.system_generated', 'swarm');
    const WORKER_IDLE_CANCEL = 'e3e00000-0000-4000-8000-000000000001';
    const h = createAntigravityHarness({
      adapter: {
        acpArgs: ['acp', '--gemini-dir', geminiDir],
        env: { HOME: root },
      },
      promptHandler: `
        const fs = require('node:fs');
        const path = require('node:path');
        const swDir = ${JSON.stringify(swDir)};
        if (promptCount === 1) {
          fs.mkdirSync(swDir, { recursive: true });
          fs.writeFileSync(path.join(swDir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: ${JSON.stringify(FAKE_AGENT_SESSION_ID)} }));
          fs.writeFileSync(path.join(swDir, 'members.json'), JSON.stringify({
            title: 'Idle Cancel Swarm',
            members: {
              coordinator: { conversation_id: ${JSON.stringify(FAKE_AGENT_SESSION_ID)}, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
              'worker-c': { conversation_id: ${JSON.stringify(WORKER_IDLE_CANCEL)}, role: 'worker', wake_mode: 'working', last_read_seq: 1 },
            },
          }));
          fs.writeFileSync(path.join(swDir, 'board.jsonl'), JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-c Stay live' }) + '\\n');
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 'sw-idle-cancel',
            name: 'swarm',
            title: 'Run swarm',
            status: 'in_progress',
            rawInput: { action: 'add', name: 'worker-c', brief: 'Stay live' },
          });
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'sw-idle-cancel',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: '{"conversation_id":"${WORKER_IDLE_CANCEL}"}' } }],
          });
          result(message.id, { stopReason: 'end_turn' });
        } else {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AFTER_IDLE_CANCEL_OK' } });
          result(message.id, { stopReason: 'end_turn' });
        }
      `,
    });
    harnessCleanups.push(h.cleanup);
    await h.adapter.start();
    await h.adapter.prompt('Turn 1 spawn');
    expect(h.events.some((e) => e.type === 'turn.ended' && e.backgroundPending === true)).toBe(true);

    // turnActive=false 空闲期 cancel() 必须清空台账并放行后续新回合
    await h.adapter.cancel();
    const latestBgStatus = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status')
      .at(-1);
    expect(latestBgStatus).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    const settledCancel = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'background.task.settled' }> => e.type === 'background.task.settled')
      .at(-1);
    expect(settledCancel).toMatchObject({ taskId: WORKER_IDLE_CANCEL, status: 'canceled' });

    await h.adapter.prompt('Turn 2 normal');
    expect(h.events.some((e) => e.type === 'text.delta' && e.text === 'AFTER_IDLE_CANCEL_OK')).toBe(true);
  });

  it('2s 空闲和解器与 armSelfResumedQuiet 收尾在 worker 停跑且无 @coordinator 发帖时自动落账', async () => {
    vi.useFakeTimers();
    const realLedger = new BackgroundLedger({ emit: () => {} });
    const controller = new AntigravitySubagentController(() => ({
      background: realLedger,
      transcript: {
        turnEndSubagentDispatches: () => [],
        collectTurnEndRunningTaskIds: vi.fn(),
        startWatching: vi.fn(),
      },
      upsertTool: () => {},
      canWatch: () => true,
      isDisposed: () => false,
      sessionId: () => SESSION_ID,
      cwd: () => root,
      acpArgs: () => ['acp'],
      env: () => ({ HOME: root }),
      pollMs: 20,
      bindTimeoutMs: 500,
    }));
    try {
      writeSwarmState({
        members: {
          coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
          'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'working', last_read_seq: 1 },
        },
        posts: [{ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Run task' }],
      });

      const workerInput = { action: 'add', name: 'worker-a', brief: 'Run task' };
      controller.dispatch(
        {
          toolCallId: 'call-reconcile',
          name: 'swarm',
          status: 'completed',
          rawInput: workerInput,
          rawOutput: { conversationId: WORKER_A },
        },
        workerInput,
        'completed',
        'worker-a',
      );
      controller.onTurnFinished(false);
      expect(realLedger.hasPending()).toBe(true);

      // 磁盘成员已停转 waiting，但没有发 @coordinator 帖子：2s 空闲和解器在 2 次采样后自动结算/清理
      writeSwarmState({
        members: {
          coordinator: { conversation_id: SESSION_ID, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 1 },
          'worker-a': { conversation_id: WORKER_A, role: 'worker', wake_mode: 'waiting', last_read_seq: 1 },
        },
        posts: [{ seq: 1, agent: 'coordinator', kind: 'brief', text: '@worker-a Run task' }],
      });
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(realLedger.hasPending()).toBe(false);
      expect(controller.hasPendingWork).toBe(false);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });
});
