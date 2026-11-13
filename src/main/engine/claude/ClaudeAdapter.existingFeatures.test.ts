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

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：直调行解析入口与回合状态。 */
type AdapterInternals = {
  handleLine(line: string): void;
  sendInterrupt(): void;
  dispose(): Promise<void>;
  child: unknown;
  disposed: boolean;
  sessionId: string;
  ownSessionId: boolean;
  resetPendingOldSessionId: string | undefined;
  promptActive: boolean;
  turnId: number;
  turnDone: (() => void) | undefined;
  turnHeld: boolean;
  heldDurationMs: number;
  watchdogPaused: boolean;
  engineCapabilities: Set<string>;
  pendingPermissions: Map<string, unknown>;
  questions: { flowCount: number; pendingCount(): number };
  pendingSteerUuids: Map<string, unknown>;
  pendingInterruptIds: Set<string>;
  taskEntries: Map<string, unknown>;
  toolCallSeen: Set<string>;
  consecutiveApiErrors: number;
  apiRetryNoticeSent: boolean;
  autoCompactFailureTurnId: number | undefined;
  preemptedTurn: boolean;
  compactStatusSeen: boolean;
  compactCardSettled: boolean;
  lastApiInputTokens: number;
  requestInFlight: boolean;
  opts: ClaudeAdapterOptions;
};

const adapters: ClaudeAdapter[] = [];
let recordSpy: ReturnType<typeof vi.spyOn>;

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): {
  adapter: ClaudeAdapter;
  as: AdapterInternals;
  events: EngineEvent[];
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  adapters.push(adapter);
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

const line = (ev: Json): string => JSON.stringify(ev);

/** 手动 arm 回合进行态（不经 prompt() 的真实 spawn）。 */
function armTurn(as: AdapterInternals): void {
  as.promptActive = true;
  if (as.turnId < 1) as.turnId = 1;
  as.turnDone = () => {
    as.turnDone = undefined;
    as.promptActive = false;
  };
}

const detailOf = (call: unknown[]): string => String(call[2]);

beforeEach(() => {
  recordSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    const as = adapter as unknown as AdapterInternals;
    as.child = undefined; // 测试里的假 child 不参与 dispose 的杀树
    await adapter.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('ClaudeAdapter 2.1.296 现有对接面适配', () => {
  it('init 面审计：未知工具/能力位/模式/cwd 各记一次，MCP 工具不误报', () => {
    const { as } = makeAdapter({ cwd: '/work' });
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
    const { as } = makeAdapter({ cwd: '.', permissionMode: 'auto' });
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

  it('control_cancel_request：收掉普通权限卡并恢复看门狗', () => {
    const { as, events } = makeAdapter();
    const writes: string[] = [];
    as.child = { stdin: { write: (s: string) => writes.push(s) } };
    as.handleLine(line({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
    }));
    const req = events.find((e) => e.type === 'permission.request');
    expect(req).toBeTruthy();
    expect(as.pendingPermissions.size).toBe(1);
    expect(as.watchdogPaused).toBe(true);

    as.handleLine(line({ type: 'control_cancel_request', request_id: 'req-1' }));
    expect(as.pendingPermissions.size).toBe(0);
    expect(as.watchdogPaused).toBe(false);
    // 被撤回的请求不应再回 control_response（引擎已不再等待）
    expect(writes).toHaveLength(0);
    expect(events.filter((e) => e.type === 'permission.resolved' && e.requestId === (req as Extract<EngineEvent, { type: 'permission.request' }>).requestId)).toHaveLength(1);
  });

  it('control_cancel_request：命中提问流的全部已出卡步骤', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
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
    expect(as.questions.flowCount).toBe(1);
    expect(as.questions.pendingCount()).toBe(1);

    as.handleLine(line({ type: 'control_cancel_request', request_id: 'req-q' }));
    expect(as.questions.flowCount).toBe(0);
    expect(as.questions.pendingCount()).toBe(0);
    expect(events.filter((e) => e.type === 'permission.resolved' && e.requestId === first!.requestId)).toHaveLength(1);
    expect(events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);
  });

  it('control_cancel_request：未知 id 只留稳定指纹，不误伤在途卡；缺 id 只记 parse-error', () => {
    const { as, events } = makeAdapter();
    as.handleLine(line({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} },
    }));
    const req = events.find((e) => e.type === 'permission.request');
    as.handleLine(line({ type: 'control_cancel_request', request_id: 'req-unknown' }));
    expect(as.pendingPermissions.size).toBe(1);
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(0);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'control_cancel_request:untracked')).toBe(true);
    expect(req).toBeTruthy();

    recordSpy.mockClear();
    as.handleLine(line({ type: 'control_cancel_request' }));
    expect(as.pendingPermissions.size).toBe(1);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'control_cancel_request:missing-request_id')).toBe(true);
  });

  it('interrupt 回执：still_queued 留痕并结清在途 id；旧版空 payload 不误报', () => {
    const { as } = makeAdapter();
    as.pendingInterruptIds.add('int-abc');
    as.handleLine(line({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'int-abc',
        response: { still_queued: ['u1', 'u2'], cancelled: ['u3'] },
      },
    }));
    expect(as.pendingInterruptIds.has('int-abc')).toBe(false);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'interrupt.still_queued:2')).toBe(true);

    recordSpy.mockClear();
    as.pendingInterruptIds.add('int-old');
    as.handleLine(line({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'int-old', response: {} },
    }));
    expect(as.pendingInterruptIds.has('int-old')).toBe(false);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c).includes('interrupt.still_queued'))).toBe(false);
  });

  it('sendInterrupt：request_id 入账且台账上界为 8', () => {
    const { as } = makeAdapter();
    const writes: string[] = [];
    as.child = { stdin: { write: (s: string) => writes.push(s) } };
    as.sendInterrupt();
    const first = JSON.parse(writes[0]!) as { type: string; request_id: string; request: { subtype: string } };
    expect(first.type).toBe('control_request');
    expect(first.request.subtype).toBe('interrupt');
    expect(first.request_id).toMatch(/^int-/);
    expect(as.pendingInterruptIds.has(first.request_id)).toBe(true);

    for (let i = 0; i < 10; i += 1) as.sendInterrupt();
    expect(as.pendingInterruptIds.size).toBe(8);
  });

  for (const reason of ['aborted_streaming', 'aborted_tools']) {
    it(`terminal_reason=${reason}：收尾为 interrupted`, () => {
      const { as, events } = makeAdapter();
      armTurn(as);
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

  it('terminal_reason：未知值只记账并按正常 end_turn 收尾', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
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

  it('turn_preempted：优先判定为「被取代」，即使 result 带 aborted_*', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    as.handleLine(line({
      type: 'system',
      subtype: 'turn_preempted',
      reason: 'rapid_followup',
      preempted_by_uuid: 'u1',
      preempted_message_uuids: ['u1'],
    }));
    expect(as.preemptedTurn).toBe(true);
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_streaming',
      usage: { input_tokens: 1, output_tokens: 1 },
      num_turns: 1,
    }));
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    expect(events.find((e) => e.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
    expect(as.preemptedTurn).toBe(false);
  });

  it('fork：子 id 回填后清掉 forkFromSessionId 并改走 resume；父 id 先到不误清', () => {
    const { as } = makeAdapter({ forkFromSessionId: 'parent-id' });
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'parent-id' }));
    expect(as.sessionId).toBe('parent-id');
    expect(as.opts.forkFromSessionId).toBe('parent-id');

    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'child-id' }));
    expect(as.sessionId).toBe('child-id');
    expect(as.opts.forkFromSessionId).toBeUndefined();
    expect(as.ownSessionId).toBe(false);
  });

  it('自动压缩失败：同回合重复帧只出一张 failed 卡，换回合重新出卡；success 负例不出卡', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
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

    as.turnId = 2;
    as.handleLine(frame);
    expect(events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact')).toHaveLength(2);

    // 成功状态（非 failed）不得出失败卡
    const success = makeAdapter();
    armTurn(success.as);
    success.as.handleLine(line({ type: 'system', subtype: 'status', compact_result: 'success' }));
    expect(success.events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact' && e.status === 'failed')).toHaveLength(0);
  });

  it('api_retry：1/2 条静默、第 3 条公告、同回合不重复；响应帧清零计数', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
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
    as.handleLine(retry(3));
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
    as.handleLine(retry(4));
    expect(events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
    expect(as.apiRetryNoticeSent).toBe(true);

    as.handleLine(line({ type: 'stream_event', event: { type: 'message_start' } }));
    expect(as.consecutiveApiErrors).toBe(0);

    // 旧版 api_error（error 为对象）同样收，且不把对象打成 [object Object]
    const legacy = makeAdapter();
    armTurn(legacy.as);
    for (let i = 0; i < 3; i += 1) {
      legacy.as.handleLine(line({ type: 'system', subtype: 'api_error', error: { message: 'overloaded' } }));
    }
    expect(legacy.events.filter((e) => e.type === 'system.notice')).toHaveLength(1);
  });

  it('conversation_reset：new_conversation_id 不作 resume 锚点，并清空本地回合态', () => {
    const { as, events } = makeAdapter();
    armTurn(as);
    // 先建立旧会话号，便于验证 reset 后旧 id 的迟到帧被忽略
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-old' }));
    expect(as.sessionId).toBe('s-old');
    as.ownSessionId = false;
    as.pendingSteerUuids.set('steer-1', { messageId: 'm1', confirmed: false });
    as.pendingInterruptIds.add('int-1');
    as.taskEntries.set('1', { content: 'task', status: 'pending' });
    as.toolCallSeen.add('tool-1');
    as.turnHeld = true;
    as.heldDurationMs = 123;
    as.autoCompactFailureTurnId = as.turnId;
    as.preemptedTurn = true;
    as.apiRetryNoticeSent = true;
    as.consecutiveApiErrors = 3;
    as.compactStatusSeen = true;
    as.compactCardSettled = false;
    as.lastApiInputTokens = 123;
    as.requestInFlight = true;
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

    // 关键：new_conversation_id 不是 CLI session id，不能写进 sessionId/engineSessionId
    expect(as.sessionId).not.toBe('new-conv');
    expect(as.sessionId).not.toBe('s-old');
    expect(as.ownSessionId).toBe(true);
    expect(as.resetPendingOldSessionId).toBe('s-old');
    expect(events.some((e) => e.type === 'session.meta' && (e as Extract<EngineEvent, { type: 'session.meta' }>).patch.engineSessionId === 'new-conv')).toBe(false);
    // 旧 engineSessionId 必须被显式清掉（B 到达前不要 resume 旧会话）
    expect(events.some((e) => e.type === 'session.meta' && 'engineSessionId' in (e as Extract<EngineEvent, { type: 'session.meta' }>).patch && (e as Extract<EngineEvent, { type: 'session.meta' }>).patch.engineSessionId === undefined)).toBe(true);

    expect(as.pendingPermissions.size).toBe(0);
    expect(as.questions.flowCount).toBe(0);
    expect(as.questions.pendingCount()).toBe(0);
    expect(as.pendingSteerUuids.size).toBe(0);
    expect(as.pendingInterruptIds.size).toBe(0);
    expect(as.taskEntries.size).toBe(0);
    expect(as.toolCallSeen.size).toBe(0);
    expect(as.turnHeld).toBe(false);
    expect(as.watchdogPaused).toBe(false);
    expect(as.autoCompactFailureTurnId).toBeUndefined();
    expect(as.preemptedTurn).toBe(false);
    expect(as.apiRetryNoticeSent).toBe(false);
    expect(as.consecutiveApiErrors).toBe(0);
    expect(as.compactStatusSeen).toBe(false);
    expect(as.compactCardSettled).toBe(true);
    expect(as.lastApiInputTokens).toBe(0);
    expect(as.requestInFlight).toBe(false);

    expect(events.filter((e) => e.type === 'permission.resolved' && (e.requestId === permUi || e.requestId === qUi))).toHaveLength(2);
    expect(events.filter((e) => e.type === 'goal.update' && (e as Extract<EngineEvent, { type: 'goal.update' }>).goal === null)).toHaveLength(1);
    expect(events.filter((e) => e.type === 'usage.update' && (e as Extract<EngineEvent, { type: 'usage.update' }>).used === 0 && (e as Extract<EngineEvent, { type: 'usage.update' }>).size === 0)).toHaveLength(1);
    expect(events.filter((e) => e.type === 'plan.update')).toHaveLength(1);
    expect((events.find((e) => e.type === 'plan.update') as Extract<EngineEvent, { type: 'plan.update' }>).entries).toEqual([]);
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolKind === 'compact' && e.status === 'canceled')).toBe(true);
    expect(events.some((e) => e.type === 'system.notice' && e.turnId === -1)).toBe(true);

    // reset 后旧会话的迟到 result 必须被吞掉，不能回滚会话号/产生幽灵回合
    const endedBefore = events.filter((e) => e.type === 'turn.ended').length;
    as.handleLine(line({ type: 'result', subtype: 'success', session_id: 's-old', usage: { input_tokens: 1, output_tokens: 1 } }));
    expect(as.sessionId).not.toBe('s-old');
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(endedBefore);

    // 新 id B 到达后接管
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-new' }));
    expect(as.sessionId).toBe('s-new');
    expect(as.ownSessionId).toBe(false);
  });

  it('conversation_reset：缺 new_conversation_id 只记 parse-error，不改会话号', () => {
    const { as } = makeAdapter();
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's1' }));
    const before = as.sessionId;
    as.handleLine(line({ type: 'conversation_reset', trigger: 'clear' }));
    expect(as.sessionId).toBe(before);
    expect(recordSpy.mock.calls.some((c: unknown[]) => detailOf(c) === 'conversation_reset:missing-new-conversation-id')).toBe(true);
  });
});
