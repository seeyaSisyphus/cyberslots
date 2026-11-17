/**
 * ClaudeAdapter 2.1.296 现有对接面适配回归锚点。
 *
 * 覆盖本轮新增/收紧的协议面（均为**直调 handleLine**，不 spawn 子进程）：
 *  ① `system/init` 运行时面审计（未知工具/能力位/permissionMode/cwd，MCP 工具不误报）
 *  ② `control_cancel_request` 收掉在途权限卡/提问流（引擎撤回，不回 control_response）
 *  ③ interrupt 回执（`interrupt_receipt_v1` 的 still_queued）与 `sendInterrupt` 登记
 *  ④ `result.terminal_reason=aborted_*` 收尾为 interrupted；未知值只记账
 *  ⑤ `system/turn_preempted` 优先判定（被后续消息取代 ≠ 用户中止）
 *  ⑥ fork 新 id 回填后清掉 `forkFromSessionId`；父 id 先到不误清
 *  ⑦ 自动压缩失败（普通回合内）出 failed 卡并回灌真实占用；同回合只一张
 *  ⑧ 连续 `system/api_retry` 达阈值给一条可见公告
 *  ⑨ `conversation_reset` 不把 `new_conversation_id` 当 CLI session id，并清本地回合态
 *
 * 纪律：删掉对应实现必须让本文件转红；断言尽量钉数量/精确字段，避免 `some/find` 假绿。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';
import { compatAudit } from '../compatAudit';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

interface Harness {
  session: FakeClaudeSession;
  adapter: ClaudeAdapter;
  events: EngineEvent[];
  handleLine(line: string): void;
  startTurn(text?: string): Promise<{ promise: Promise<void> }>;
  dispose(): Promise<void>;
}

const sessions: FakeClaudeSession[] = [];
let recordSpy: ReturnType<typeof vi.spyOn>;

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): Harness {
  const session = createFakeClaudeSession(opts);
  sessions.push(session);
  return {
    session,
    adapter: session.adapter,
    events: session.events,
    handleLine: (raw) => session.adapter.ingestStreamLine(raw),
    startTurn: async (text = 'go') => {
      const promise = session.adapter.prompt(text);
      await Promise.resolve();
      await Promise.resolve();
      return { promise };
    },
    dispose: () => session.dispose(),
  };
}

const line = (ev: Json): string => JSON.stringify(ev);

const detailOf = (call: unknown[]): string => String(call[2]);

beforeEach(() => {
  recordSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const s of sessions.splice(0)) {
    await s.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter 2.1.296 现有对接面适配', () => {
  it('init 面审计：未知工具/能力位/模式/cwd 各记一次，MCP 工具不误报', () => {
    const as = makeAdapter({ cwd: '/work' });
    const init = line({
      type: 'system',
      subtype: 'init',
      session_id: 's1',
      tools: ['Bash', 'FutureToolX', 'mcp__cyberslots-browser__click'],
      capabilities: ['msg_lifecycle_v1', 'future_cap_v9'],
      permissionMode: 'acceptEdits',
      cwd: '/other',
    });
    as.handleLine(init);
    as.handleLine(init);
    const details = recordSpy.mock.calls.map(detailOf).filter((d: string) => d.startsWith('surface:'));
    expect(new Set(details)).toEqual(new Set([
      'surface:init.tools:+FutureToolX',
      'surface:init.capabilities:+future_cap_v9',
      'surface:init.permissionMode:acceptEdits!=default',
      'surface:init.cwd:/other',
    ]));
    expect(details).toHaveLength(4); // 重复 init 去重

    recordSpy.mockClear();
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's1',
      tools: ['Bash', 'mcp__cyberslots-browser__click'],
      capabilities: ['msg_lifecycle_v1'],
      permissionMode: 'default',
      cwd: '/work',
    }));
    expect(recordSpy.mock.calls.map(detailOf).filter((d: string) => d.startsWith('surface:'))).toEqual([]);
  });

  it('init 面审计：软链/相对 cwd 与别名映射不误报', () => {
    const as = makeAdapter({ cwd: '.', permissionMode: 'auto' });
    as.handleLine(line({
      type: 'system',
      subtype: 'init',
      session_id: 's1',
      tools: ['Bash'],
      capabilities: ['msg_lifecycle_v1'],
      permissionMode: 'acceptEdits',
      cwd: process.cwd(),
    }));
    expect(recordSpy.mock.calls.map(detailOf).filter((d: string) => d.startsWith('surface:'))).toEqual([]);
  });

  it('control_cancel_request：收掉普通权限卡并恢复看门狗', async () => {
    vi.useFakeTimers();
    try {
      const as = makeAdapter({ turnTimeoutMin: 0.01 });
      const { session, adapter, events } = as;
      await as.startTurn();
      as.handleLine(line({
        type: 'control_request',
        request_id: 'req-1',
        request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
      }));
      const req = events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }> | undefined;
      expect(req).toBeTruthy();

      // 待应答权限卡期间暂停看门狗（推进 16s 不触发 watchdog）。
      vi.advanceTimersByTime(16_000);
      expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-idle-timeout')).toBe(false);

      as.handleLine(line({ type: 'control_cancel_request', request_id: 'req-1' }));
      // 被撤回的请求不应再回 control_response（引擎已不再等待）
      expect(session.requests().some((r) => r.type === 'control_response')).toBe(false);
      expect(events.filter((e) => e.type === 'permission.resolved' && e.requestId === req!.requestId)).toHaveLength(1);
      // 再作答已撤回的卡也不能写出任何 control_response。
      adapter.answerPermission(req!.requestId, 'allow_once');
      expect(session.requests().some((r) => r.type === 'control_response')).toBe(false);

      // 看门狗已恢复：继续推进即触发 watchdog-idle-timeout。
      vi.advanceTimersByTime(1_000);
      expect(events.some((e) => e.type === 'error' && e.code === 'watchdog-idle-timeout')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('control_cancel_request：命中提问流的全部已出卡步骤', async () => {
    const as = makeAdapter();
    const { session, adapter, events } = as;
    await as.startTurn();
    as.handleLine(line({
      type: 'control_request',
      request_id: 'req-q',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: {
          questions: [
            { question: 'Q1', header: 'H1', options: [{ label: 'A' }, { label: 'B' }] },
            { question: 'Q2', header: 'H2', options: [{ label: 'C' }, { label: 'D' }] },
          ],
        },
      },
    }));
    const first = events.find((e) => e.type === 'permission.request' && e.isQuestion) as Extract<EngineEvent, { type: 'permission.request' }> | undefined;
    expect(first).toBeTruthy();

    as.handleLine(line({ type: 'control_cancel_request', request_id: 'req-q' }));
    expect(events.filter((e) => e.type === 'permission.resolved' && e.requestId === first!.requestId)).toHaveLength(1);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);
    // 整个提问流已从台账清掉：再作答不会推进 Q2 也不回 control_response。
    adapter.answerPermission(first!.requestId, 'A');
    expect(events.filter((e) => e.type === 'permission.request')).toHaveLength(1);
    expect(session.requests().some((r) => r.type === 'control_response')).toBe(false);
  });

  it('control_cancel_request：未知 id 只留稳定指纹，不误伤在途卡；缺 id 只记 parse-error', async () => {
    const as = makeAdapter();
    const { session, adapter, events } = as;
    await session.start();
    as.handleLine(line({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} },
    }));
    const req = events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>;
    as.handleLine(line({ type: 'control_cancel_request', request_id: 'req-unknown' }));
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(0);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'control_cancel_request:untracked')).toBe(true);

    recordSpy.mockClear();
    as.handleLine(line({ type: 'control_cancel_request' }));
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(0);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'control_cancel_request:missing-request_id')).toBe(true);

    // req-1 仍在台账：作答能正常回 control_response。
    adapter.answerPermission(req.requestId, 'allow_once');
    expect(session.requests().some((r) => r.type === 'control_response')).toBe(true);
  });

  it('interrupt 回执：still_queued 留痕并结清在途 id；旧版空 payload 不误报', async () => {
    const as = makeAdapter();
    await as.startTurn();
    await as.adapter.cancel();
    const intReq = as.session.requests().find((r) => (r.request as Json | undefined)?.subtype === 'interrupt');
    const reqId = String(intReq!.request_id);
    as.handleLine(line({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: reqId,
        response: { still_queued: ['u1', 'u2'], cancelled: ['u3'] },
      },
    }));
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'interrupt.still_queued:2')).toBe(true);

    // 旧版空 payload：发新 interrupt，回空 response 不误报。
    await as.adapter.cancel();
    const reqs = as.session.requests().filter((r) => (r.request as Json | undefined)?.subtype === 'interrupt');
    const reqId2 = String(reqs[reqs.length - 1]!.request_id);
    recordSpy.mockClear();
    as.handleLine(line({
      type: 'control_response',
      response: { subtype: 'success', request_id: reqId2, response: {} },
    }));
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c).includes('interrupt.still_queued'))).toBe(false);
  });

  it('sendInterrupt：request_id 以 int- 入账写出（连续多次发送均正常受理）', async () => {
    const as = makeAdapter();
    await as.startTurn();
    await as.adapter.cancel();
    const first = as.session.requests().find((r) => (r.request as Json | undefined)?.subtype === 'interrupt') as {
      type: string; request_id: string; request: { subtype: string };
    };
    expect(first.type).toBe('control_request');
    expect(first.request.subtype).toBe('interrupt');
    expect(first.request_id).toMatch(/^int-/);

    for (let i = 0; i < 10; i += 1) await as.adapter.cancel();
    const all = as.session.requests().filter((r) => (r.request as Json | undefined)?.subtype === 'interrupt');
    expect(all).toHaveLength(11);
    expect(all.every((r) => String(r.request_id).startsWith('int-'))).toBe(true);
  });

  for (const reason of ['aborted_streaming', 'aborted_tools']) {
    it(`terminal_reason=${reason}：收尾为 interrupted`, async () => {
      const as = makeAdapter();
      const { events } = as;
      await as.startTurn();
      as.handleLine(line({
        type: 'result',
        subtype: 'success',
        terminal_reason: reason,
        usage: { input_tokens: 1, output_tokens: 1 },
        num_turns: 1,
      }));
      const ended = events.filter((e) => e.type === 'turn.ended');
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ stopReason: 'interrupted' });
    });
  }

  it('terminal_reason：未知值只记账并按正常 end_turn 收尾', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn();
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_future_mode',
      usage: { input_tokens: 1, output_tokens: 1 },
      num_turns: 1,
    }));
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'terminal_reason:aborted_future_mode')).toBe(true);
  });

  it('turn_preempted：优先判定为「被取代」，即使 result 带 aborted_*', async () => {
    const as = makeAdapter();
    const { events } = as;
    const t1 = await as.startTurn('turn 1');
    as.handleLine(line({
      type: 'system',
      subtype: 'turn_preempted',
      reason: 'rapid_followup',
      preempted_by_uuid: 'u1',
      preempted_message_uuids: ['u1'],
    }));
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_streaming',
      usage: { input_tokens: 1, output_tokens: 1 },
      num_turns: 1,
    }));
    await t1.promise;
    const ended1 = events.filter((e) => e.type === 'turn.ended');
    expect(ended1).toHaveLength(1);
    expect(ended1[0]).toMatchObject({ stopReason: 'end_turn' });

    // 标记已在上一回合结束时复位：下一轮正常 aborted_streaming 必须按 interrupted 收尾。
    const t2 = await as.startTurn('turn 2');
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_streaming',
      usage: { input_tokens: 1, output_tokens: 1 },
      num_turns: 1,
    }));
    await t2.promise;
    const ended2 = events.filter((e) => e.type === 'turn.ended');
    expect(ended2).toHaveLength(2);
    expect(ended2[1]).toMatchObject({ stopReason: 'interrupted' });
  });

  it('fork：子 id 回填后清掉 forkFromSessionId 并改走 resume；父 id 先到不误清', async () => {
    const as = makeAdapter({ forkFromSessionId: 'parent-id' });
    const t1 = await as.startTurn();
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'parent-id' }));
    // 父 id 不应落成新会话 id，意外退出后重连仍带 --resume parent-id --fork-session。
    as.session.process()!.emitExit(1, null);
    await t1.promise;
    const t2 = await as.startTurn('after parent');
    expect(as.session.spawnCalls[1]!.args).toEqual(expect.arrayContaining(['--resume', 'parent-id', '--fork-session']));

    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'child-id' }));
    expect(as.events.some((e) => e.type === 'session.meta' && e.patch.engineSessionId === 'child-id')).toBe(true);
    as.session.process()!.emitExit(1, null);
    await t2.promise;
    await as.startTurn('after child');
    const spawnArgs = as.session.spawnCalls[2]!.args;
    expect(spawnArgs).toEqual(expect.arrayContaining(['--resume', 'child-id']));
    expect(spawnArgs).not.toContain('--fork-session');
  });

  it('自动压缩失败：同回合重复帧只出一张 failed 卡，换回合重新出卡；success 负例不出卡', async () => {
    const as = makeAdapter();
    const { events } = as;
    const t1 = await as.startTurn('turn 1');
    const frame = line({
      type: 'system',
      subtype: 'status',
      compact_result: 'failed',
      compact_error: 'prompt is too long: 250000 tokens > 200000 maximum',
    });
    as.handleLine(frame);
    as.handleLine(frame);
    const cards = events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: 'failed' });
    const usage = events.filter((e) => e.type === 'usage.update') as Array<Extract<EngineEvent, { type: 'usage.update' }>>;
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ used: 250000, size: 0 });
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await t1.promise;

    await as.startTurn('turn 2');
    as.handleLine(frame);
    expect(events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact')).toHaveLength(2);

    // 成功状态（非 failed）不得出失败卡
    const success = makeAdapter();
    await success.startTurn();
    success.handleLine(line({ type: 'system', subtype: 'status', compact_result: 'success' }));
    expect(success.events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact' && e.status === 'failed')).toHaveLength(0);
  });

  it('api_retry：1/2 条静默、第 3 条公告、同回合不重复；响应帧清零计数', async () => {
    const as = makeAdapter();
    const { events } = as;
    await as.startTurn();
    const retry = (attempt: number) => line({
      type: 'system',
      subtype: 'api_retry',
      attempt,
      max_retries: 10,
      retry_delay_ms: 1000,
      error_status: 529,
      error: 'overloaded',
    });
    as.handleLine(retry(1));
    as.handleLine(retry(2));
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
    // 响应帧到达清零连续计数：再收 2 条无 attempt 的重试仍不到 threshold=3。
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_start' } }));
    const retryNoAttempt = line({ type: 'system', subtype: 'api_retry', error: 'overloaded' });
    as.handleLine(retryNoAttempt);
    as.handleLine(retryNoAttempt);
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(0);
    // 第 3 条达标触发公告，第 4 条同回合不重复。
    as.handleLine(retryNoAttempt);
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
    as.handleLine(retry(4));
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(1);

    // 旧版 api_error（error 为对象）同样收，且不把对象打成 [object Object]
    const legacy = makeAdapter();
    await legacy.startTurn();
    for (let i = 0; i < 3; i += 1) {
      legacy.handleLine(line({ type: 'system', subtype: 'api_error', error: { message: 'overloaded' } }));
    }
    expect(legacy.events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
  });

  it('conversation_reset：new_conversation_id 不作 resume 锚点，并清空本地回合态', async () => {
    const as = makeAdapter();
    const { session, adapter, events } = as;
    await as.startTurn('initial');
    // 先建立旧会话号与活跃状态（权限卡 / 提问流 / 任务 / 上下文读数 / turn_preempted）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-old' }));
    expect(events.some((e) => e.type === 'session.meta' && e.patch.engineSessionId === 's-old')).toBe(true);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc-1', name: 'TaskCreate', input: { subject: '待清理任务' } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'Task #1 created' }] } }));
    as.handleLine(line({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 123 } } } }));
    as.handleLine(line({ type: 'system', subtype: 'turn_preempted', reason: 'rapid_followup' }));
    // 普通权限卡 + 提问流各一
    as.handleLine(line({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} },
    }));
    const permUi = (events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>).requestId;
    as.handleLine(line({
      type: 'control_request',
      request_id: 'req-q',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] }] } },
    }));
    const qUi = (events.find((e) => e.type === 'permission.request' && e.isQuestion) as Extract<EngineEvent, { type: 'permission.request' }>).requestId;

    as.handleLine(line({ type: 'conversation_reset', new_conversation_id: 'new-conv', trigger: 'clear' }));

    // 关键：new_conversation_id 不是 CLI session id，且旧 engineSessionId 必须被显式清掉。
    expect(events.some((e) => e.type === 'session.meta' && (e as Extract<EngineEvent, { type: 'session.meta' }>).patch.engineSessionId === 'new-conv')).toBe(false);
    expect(events.some((e) => e.type === 'session.meta' && 'engineSessionId' in (e as Extract<EngineEvent, { type: 'session.meta' }>).patch && (e as Extract<EngineEvent, { type: 'session.meta' }>).patch.engineSessionId === undefined)).toBe(true);

    // 权限/提问卡已清空，不再回写 control_response。
    adapter.answerPermission(permUi, 'allow_once');
    adapter.answerPermission(qUi, 'A');
    expect(session.requests().some((r) => r.type === 'control_response')).toBe(false);

    expect(events.filter((e) => e.type === 'permission.resolved' && (e.requestId === permUi || e.requestId === qUi))).toHaveLength(2);
    expect(events.filter((e) => e.type === 'goal.update' && (e as Extract<EngineEvent, { type: 'goal.update' }>).goal === null).length).toBeGreaterThanOrEqual(1);
    expect(events.filter((e) => e.type === 'usage.update' && (e as Extract<EngineEvent, { type: 'usage.update' }>).used === 0 && (e as Extract<EngineEvent, { type: 'usage.update' }>).size === 0)).toHaveLength(1);
    expect(events.filter((e) => e.type === 'plan.update').at(-1)?.entries).toEqual([]);
    expect(events.some((e) => e.type === 'system.notice' && e.turnId === -1)).toBe(true);

    // reset 后旧会话的迟到 result 必须被吞掉，不能产生幽灵回合。
    const endedBefore = events.filter((e) => e.type === 'turn.ended').length;
    as.handleLine(line({ type: 'result', subtype: 'success', session_id: 's-old', usage: { input_tokens: 1, output_tokens: 1 } }));
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(endedBefore);

    // lastApiInputTokens 已清零，preemptedTurn 已清零：当前回合 aborted_streaming 正常收 interrupted 且不冒出 123 的 usage。
    const usageBefore = events.filter((e) => e.type === 'usage.update').length;
    as.handleLine(line({ type: 'result', subtype: 'success', terminal_reason: 'aborted_streaming', usage: {} }));
    expect(events.filter((e) => e.type === 'usage.update')).toHaveLength(usageBefore);
    expect(events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'interrupted' });

    // 若未等新 init 就重连：使用本地新 UUID --session-id，而非 'new-conv' 或 's-old'。
    session.process()!.emitExit(1, null);
    await as.startTurn('after reset');
    const respawnArgs = session.spawnCalls[1]!.args;
    expect(respawnArgs).toContain('--session-id');
    expect(respawnArgs).not.toContain('new-conv');
    expect(respawnArgs).not.toContain('s-old');

    // 新 id B 到达后接管（重连转走 --resume s-new）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-new' }));
    expect(events.some((e) => e.type === 'session.meta' && e.patch.engineSessionId === 's-new')).toBe(true);
    session.process()!.emitExit(1, null);
    await as.startTurn('after s-new');
    expect(session.spawnCalls[2]!.args).toEqual(expect.arrayContaining(['--resume', 's-new']));
  });

  it('conversation_reset：缺 new_conversation_id 只记 parse-error，不改会话号', async () => {
    const as = makeAdapter();
    await as.session.start();
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's1' }));
    as.handleLine(line({ type: 'conversation_reset', trigger: 'clear' }));
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'conversation_reset:missing-new-conversation-id')).toBe(true);
    // 原会话号 s1 仍被保留（未发出清零 session.meta，且重连仍走 --resume s1）。
    as.session.process()!.emitExit(1, null);
    await as.startTurn();
    expect(as.session.spawnCalls[1]!.args).toEqual(expect.arrayContaining(['--resume', 's1']));
  });
});
