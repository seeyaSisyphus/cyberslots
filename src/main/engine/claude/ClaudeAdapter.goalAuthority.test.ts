/**
 * ClaudeAdapter 权威 goal 面（`active_goal`）与目标审批流（`ProposeGoal`）单测。
 *
 * 协议事实（本机 2.1.296 二进制 schema 原文）：
 *   · `active_goal` 是顶层帧：
 *     `{type:'active_goal', value:{condition, iterations, set_at, tokens_at_start,
 *       last_reason?}|null, uuid, session_id}`；value 非空 = 引擎侧 goal 仍活跃，
 *     null = 达成/清除。首帧到达后本端关闭「30s 无续跑推断完成」。
 *   · `ProposeGoal` 是模型侧工具（condition ≤500 字，ask_user 默认 true），
 *     审批走 `can_use_tool`；它决定会话收敛条件，**不得**随 auto/yolo 自动放行。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, GoalInfo } from '@shared/types';
import {
  createFakeClaudeSession,
  type FakeClaudeSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { compatAudit } from '../compatAudit';

vi.mock('../compatAudit', () => ({ compatAudit: { record: vi.fn() } }));

type Json = Record<string, unknown>;

const sessions: FakeClaudeSession[] = [];

async function makeAdapter(opts: Parameters<typeof createFakeClaudeSession>[0] = {}) {
  const session = createFakeClaudeSession({ autoAckControl: false, ...opts });
  sessions.push(session);
  await session.start();
  session.events.length = 0;
  return {
    session,
    adapter: session.adapter,
    as: { handleLine: (raw: string) => session.adapter.ingestStreamLine(raw) },
    events: session.events,
    frames: () => session.requests(),
  };
}

async function startTurn(session: FakeClaudeSession, text = 'run'): Promise<{ promise: Promise<void> }> {
  const promise = session.adapter.prompt(text);
  await Promise.resolve();
  await Promise.resolve();
  return { promise };
}

const line = (ev: Json): string => JSON.stringify(ev);

const activeGoal = (value: Json | null, extra: Json = {}): string =>
  line({ type: 'active_goal', session_id: 'sess-1', value, ...extra });

const goalUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'goal.update' }> => e.type === 'goal.update');

const lastGoal = (events: EngineEvent[]): GoalInfo | null => goalUpdates(events).at(-1)?.goal ?? null;

const permissionRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(compatAudit.record).mockClear();
  for (const s of sessions.splice(0)) await s.dispose();
});

describe('ClaudeAdapter · active_goal 权威状态', () => {
  it('非空 value：建立 goal 快照（condition/iterations/last_reason），并置 authority', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '所有测试通过', iterations: 3, set_at: 1, tokens_at_start: 10, last_reason: '仍有 2 个失败' }));

    const [update] = goalUpdates(events);
    expect(update?.goal).toMatchObject({
      objective: '所有测试通过',
      status: 'active',
      roundsStarted: 3,
      lastReason: '仍有 2 个失败',
    });
  });

  it('后续帧缺 last_reason：旧原因被清掉（不是永久残留）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1, last_reason: '第一次未过' }));
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));

    const last = goalUpdates(events).at(-1);
    expect(last?.goal?.roundsStarted).toBe(2);
    expect(last?.goal?.lastReason).toBeUndefined();
  });

  it('value=null（非本端 clear）：发 complete 快照，由上层统一公告', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2, last_reason: '还有 2 个失败' }));
    as.handleLine(activeGoal(null));

    const last = goalUpdates(events).at(-1);
    expect(last?.goal?.status).toBe('complete');
    expect(last?.goal?.objective).toBe('目标A');
    expect(last?.goal?.lastReason).toBeUndefined();
  });

  it('本端 clear：本地同步发 null；引擎随后的 null 不重复发，也不误报「已达成」', async () => {
    const { session, adapter, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    const p = adapter.controlGoal!('clear');
    // 本地清除不等引擎回执：GoalBar 立刻消失（此刻已广播 null）。
    expect(goalUpdates(events).at(-1)?.goal).toBeNull();
    const afterLocalClear = goalUpdates(events).length;

    as.handleLine(activeGoal(null));
    expect(goalUpdates(events)).toHaveLength(afterLocalClear);
    expect(goalUpdates(events).some((e) => e.goal?.status === 'complete')).toBe(false);
    await session.dispose();
    await p;
  });

  it('null 帧重复到达：complete 只发一次（幂等，不重复弹达成）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(activeGoal(null));
    as.handleLine(activeGoal(null));
    expect(goalUpdates(events).filter((e) => e.goal?.status === 'complete')).toHaveLength(1);
  });

  it('无本地 goal 时收到 null：不发任何 goal.update（不造幽灵完成）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal(null));
    expect(goalUpdates(events)).toHaveLength(0);
  });

  it('system/active_goal 信封兼容：同一处理点', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(line({ type: 'system', subtype: 'active_goal', session_id: 'sess-1', value: { condition: '信封目标', iterations: 0 } }));
    expect(lastGoal(events)).toMatchObject({ objective: '信封目标', status: 'active' });
    expect(goalUpdates(events)).toHaveLength(1);
  });

  it('缺 value 键 ≠ null：只记 parse-error，不把活跃 goal 误判成达成', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(line({ type: 'active_goal', session_id: 'sess-1' }));

    expect(lastGoal(events)?.status).toBe('active');
    expect(goalUpdates(events).some((e) => e.goal?.status === 'complete')).toBe(false);
    expect(vi.mocked(compatAudit.record)).toHaveBeenCalledWith(
      'claude',
      'parse-error',
      'active_goal:missing-value',
      expect.anything(),
    );
  });

  it('缺 condition：只记 parse-error，不建立幽灵 goal', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ iterations: 1 }));
    expect(goalUpdates(events)).toHaveLength(0);
    expect(vi.mocked(compatAudit.record)).toHaveBeenCalledWith(
      'claude',
      'parse-error',
      'active_goal:missing-condition',
      expect.anything(),
    );
  });

  it('★ /clear 后旧会话的迟到 active_goal 被吞掉（不把 GoalBar 重新点亮）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'old' }));
    as.handleLine(line({
      type: 'conversation_reset',
      session_id: 'old',
      new_conversation_id: 'conv-A',
      trigger: 'clear',
    }));
    const afterReset = goalUpdates(events).length;

    as.handleLine(activeGoal({ condition: '旧会话目标', iterations: 3 }, { session_id: 'old' }));
    expect(goalUpdates(events)).toHaveLength(afterReset);
    expect(lastGoal(events)).toBeNull();

    // 新会话（B）的 goal 帧照常接管。
    as.handleLine(activeGoal({ condition: '新会话目标', iterations: 1 }, { session_id: 'new-B' }));
    expect(lastGoal(events)?.objective).toBe('新会话目标');
  });

  it('新 goal 覆盖旧 goal：pause 标记随新目标复位', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 1 }));
    await adapter.controlGoal!('pause');
    expect(lastGoal(events)?.status).toBe('paused');

    as.handleLine(activeGoal({ condition: '新目标', iterations: 0 }));
    expect(lastGoal(events)).toMatchObject({ objective: '新目标', status: 'active' });
  });

  it('★ 换目标不继承旧 goal 的轮次（旧 7 轮 + 新目标无 iterations → 不是第 7 轮）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 7 }));
    as.handleLine(activeGoal({ condition: '新目标' }));

    expect(lastGoal(events)).toMatchObject({ objective: '新目标', status: 'active' });
    expect(lastGoal(events)?.roundsStarted).toBeUndefined();
  });

  it('同目标续跑帧缺 iterations：沿用上一帧轮次（不是清零）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 3 }));
    as.handleLine(activeGoal({ condition: '目标A' }));
    expect(lastGoal(events)?.roundsStarted).toBe(3);
  });

  it('★ 暂停期间引擎续跑帧：状态保持 paused，计时基线不重启（暂停时长不计入）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { adapter, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    vi.advanceTimersByTime(2_000);
    await adapter.controlGoal!('pause');
    expect(lastGoal(events)?.timeUsedSeconds).toBe(2);

    vi.advanceTimersByTime(10_000);
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(lastGoal(events)?.status).toBe('paused');
    expect(lastGoal(events)?.roundsStarted).toBe(2);
    expect(lastGoal(events)?.timeUsedSeconds).toBe(2);
  });

  it('★ 换目标重置计时与 token 累计（长跑旧目标不把耗时带进新目标）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { session, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 1 }));
    const t = await startTurn(session);
    vi.advanceTimersByTime(5_000);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 600, output_tokens: 400 } }));
    await t.promise;
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 2 }));
    expect(lastGoal(events)?.tokensUsed).toBe(1000);
    expect(lastGoal(events)?.timeUsedSeconds).toBe(5);

    as.handleLine(activeGoal({ condition: '新目标', iterations: 0 }));
    expect(lastGoal(events)?.timeUsedSeconds).toBe(0);
    expect(lastGoal(events)?.tokensUsed).toBe(0);
  });

  it('★ blocked 目标收到续跑 init（非暂停）：回到 active 并重启计时', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { session, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error' }));
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));
    await t.promise;
    vi.advanceTimersByTime(30_000);
    expect(lastGoal(events)?.status).toBe('blocked');
    expect(lastGoal(events)?.timeUsedSeconds).toBe(30);

    vi.advanceTimersByTime(60_000);
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    expect(lastGoal(events)?.status).toBe('active');
    expect(lastGoal(events)?.timeUsedSeconds).toBe(30);

    vi.advanceTimersByTime(5_000);
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(lastGoal(events)?.timeUsedSeconds).toBe(35);
  });

  it('★ blocked 被引擎续跑帧救回：计时基线重启（不永久冻结在阻塞时刻）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { session, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error' }));
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));
    await t.promise;
    vi.advanceTimersByTime(30_000);
    expect(lastGoal(events)?.status).toBe('blocked');

    vi.advanceTimersByTime(60_000);
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(lastGoal(events)?.status).toBe('active');
    expect(lastGoal(events)?.timeUsedSeconds).toBe(30);

    vi.advanceTimersByTime(5_000);
    as.handleLine(activeGoal({ condition: '目标A', iterations: 3 }));
    expect(lastGoal(events)?.timeUsedSeconds).toBe(35);
  });

  it('★ 暂停第 3 次续跑升级 clear（真实路径）：记录目标，同目标残响被拦，新目标接管', async () => {
    const { session, adapter, as, events, frames } = await makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } }));
    await t.promise;

    as.handleLine(activeGoal({ condition: '旧目标', iterations: 1 }));
    await adapter.controlGoal!('pause');
    for (let i = 0; i < 2; i += 1) {
      as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
      as.handleLine(line({ type: 'result', subtype: 'success', usage: {} }));
    }
    // 第 3 次续跑 → 升级 clear
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    as.handleLine(line({ type: 'result', subtype: 'success', usage: {} }));
    expect(lastGoal(events)).toBeNull();
    const interrupts = frames().filter(
      (f) => f.type === 'control_request' && (f.request as Json | undefined)?.subtype === 'interrupt',
    );
    expect(interrupts).toHaveLength(3);

    const before = goalUpdates(events).length;
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 2 }));
    expect(goalUpdates(events)).toHaveLength(before);
    expect(lastGoal(events)).toBeNull();

    as.handleLine(activeGoal({ condition: '新目标', iterations: 0 }));
    expect(lastGoal(events)?.objective).toBe('新目标');
  });

  it('★ 暂停后的续跑 init（真实 init 路径）：发 interrupt 掐断，而不是只改 UI 标签', async () => {
    const { session, adapter, as, events, frames } = await makeAdapter();
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } }));
    await t.promise;

    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    await adapter.controlGoal!('pause');
    expect(lastGoal(events)?.status).toBe('paused');

    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    const interrupts = frames().filter(
      (f) => f.type === 'control_request' && (f.request as Json | undefined)?.subtype === 'interrupt',
    );
    expect(interrupts).toHaveLength(1);
  });

  it('★ 手动清除后：引擎确认前的同目标续跑帧不得复活（防假「已达成」）', async () => {
    const { session, adapter, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    const clr = adapter.controlGoal!('clear');
    for (let i = 0; i < 10 && !session.requests().some((f) => f.type === 'user'); i += 1) await Promise.resolve();
    as.handleLine(line({ type: 'result', subtype: 'success', usage: {} }));
    await clr;
    expect(lastGoal(events)).toBeNull();

    const before = goalUpdates(events).length;
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(goalUpdates(events)).toHaveLength(before);
    expect(lastGoal(events)).toBeNull();

    // 引擎确认清除：不产生任何 goal.update（更不是「达成」）。
    as.handleLine(activeGoal(null));
    expect(goalUpdates(events)).toHaveLength(before);

    // 清除意图已消费：同文本目标可以重新建立。
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    expect(lastGoal(events)?.objective).toBe('目标A');
  });

  it('★ setGoal 重设同文本目标：清掉旧轮次/原因（渲染层按 objective 合并不串台）', async () => {
    const { session, adapter, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 7, last_reason: '上次失败' }));
    const p = adapter.setGoal!('目标A');
    // 已有旧 goal 时 setGoal 先发 `/goal clear` 内部命令，回执后再发 `/goal 目标A`。
    for (let i = 0; i < 10 && !session.requests().some((f) => f.type === 'user'); i += 1) await Promise.resolve();
    as.handleLine(line({ type: 'result', subtype: 'success', usage: {} }));
    for (let i = 0; i < 10 && session.requests().filter((f) => f.type === 'user').length < 2; i += 1) {
      await Promise.resolve();
    }
    expect(session.requests().filter((f) => f.type === 'user')).toHaveLength(2);
    // 认领 /goal 首回合（真实链路：init 到达）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    await p;

    expect(lastGoal(events)).toMatchObject({ objective: '目标A', status: 'active' });
    expect(lastGoal(events)?.roundsStarted).toBeUndefined();
    expect(lastGoal(events)?.lastReason).toBeUndefined();
  });

  it('authority 在场：干净收尾不再武装 30s 完成推断（引擎 null 才收条）', async () => {
    vi.useFakeTimers();
    const { session, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));
    await t.promise;

    vi.advanceTimersByTime(30_000);
    expect(lastGoal(events)?.status).toBe('active');
  });

  it('★ 首次 active_goal 到达：作废此前武装的本地完成推断定时器', async () => {
    vi.useFakeTimers();
    const { session, adapter, as, events } = await makeAdapter();
    const p = adapter.setGoal!('目标A');
    for (let i = 0; i < 10 && !session.requests().some((f) => f.type === 'user'); i += 1) await Promise.resolve();
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    await p;
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));

    // 引擎权威帧在 30s 窗口内到达 → 作废本地完成推断。
    vi.advanceTimersByTime(10_000);
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    vi.advanceTimersByTime(30_000);
    expect(lastGoal(events)?.status).toBe('active');
  });

  it('authority + Stop hook 报错：仍保留推断，超时落 blocked（不永久钉在 active）', async () => {
    vi.useFakeTimers();
    const { session, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error' }));
    const t = await startTurn(session);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));
    await t.promise;

    vi.advanceTimersByTime(30_000);
    expect(lastGoal(events)?.status).toBe('blocked');
  });
});

describe('ClaudeAdapter · ProposeGoal 审批流', () => {
  const propose = (input: Json = { condition: '所有测试通过' }): string =>
    line({
      type: 'control_request',
      request_id: 'req-goal',
      request: { subtype: 'can_use_tool', tool_name: 'ProposeGoal', input },
    });

  it('default 档：出专用审批卡，正文是 condition 原文', async () => {
    const { adapter, as, events, frames } = await makeAdapter();
    as.handleLine(propose());

    const cards = permissionRequests(events);
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card).toMatchObject({ isQuestion: false, title: expect.stringContaining('目标') });
    expect(card?.body).toBe('所有测试通过');
    // 未作答前不写回执
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(0);

    // 作答能写出回执，证明审批项真实在 pending 队列里。
    adapter.answerPermission(card!.requestId, 'allow_once');
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(1);
  });

  it('yolo 档：仍然弹卡（工作流决策门不随权限档自动放行）', async () => {
    const { as, events, frames } = await makeAdapter({ permissionMode: 'yolo' });
    as.handleLine(propose());

    expect(permissionRequests(events)).toHaveLength(1);
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(0);
  });

  it('无人值守：直接拒绝，不弹卡', async () => {
    const { as, events, frames } = await makeAdapter({ unattended: true });
    as.handleLine(propose());

    expect(permissionRequests(events)).toHaveLength(0);
    const response = frames().find((f) => f.type === 'control_response');
    expect(response).toMatchObject({ response: { subtype: 'success', request_id: 'req-goal', response: { behavior: 'deny' } } });
  });

  it('用户批准：回 allow + 原入参（目标随后由 active_goal 回填）', async () => {
    const { adapter, as, events, frames } = await makeAdapter();
    as.handleLine(propose());
    const card = permissionRequests(events)[0]!;
    adapter.answerPermission(card.requestId, 'allow_once');

    const response = frames().find((f) => f.type === 'control_response');
    expect(response).toMatchObject({
      response: { subtype: 'success', request_id: 'req-goal', response: { behavior: 'allow', updatedInput: { condition: '所有测试通过' } } },
    });
  });

  it('ProposeGoal 工具卡：标题与正文都取 condition（不显示裸工具名/JSON）', async () => {
    const { as, events } = await makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'pg-1', name: 'ProposeGoal', input: { condition: '重构完成且测试全绿' } }] },
    }));

    const card = events.find((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'pg-1');
    expect(card?.title).toBe('重构完成且测试全绿');
    expect(card?.content?.text).toBe('重构完成且测试全绿');
  });
});

describe('ClaudeAdapter · request_user_dialog（ProposeGoal 的真实审批通路）', () => {
  const dialog = (payload: Json | undefined = { condition: '所有测试通过' }, kind = 'goal_proposal'): string =>
    line({
      type: 'control_request',
      request_id: 'req-dlg',
      request: {
        subtype: 'request_user_dialog',
        dialog_kind: kind,
        ...(payload ? { payload } : {}),
        tool_use_id: 'tu-goal',
      },
    });

  it('goal_proposal：出审批卡（正文 condition），未作答前不回包', async () => {
    const { adapter, as, events, frames } = await makeAdapter();
    as.handleLine(dialog());

    const cards = permissionRequests(events);
    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card).toMatchObject({ isQuestion: false, title: expect.stringContaining('目标') });
    expect(card?.body).toBe('所有测试通过');
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(0);

    adapter.answerPermission(card!.requestId, 'allow_once');
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(1);
  });

  it('批准：回 {approved:true}（不是 can_use_tool 的 behavior 形状）', async () => {
    const { adapter, as, events, frames } = await makeAdapter();
    as.handleLine(dialog());
    const card = permissionRequests(events)[0]!;
    adapter.answerPermission(card.requestId, 'allow_once');

    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { subtype: 'success', request_id: 'req-dlg', response: { approved: true } },
    });
  });

  it('拒绝：回 {approved:false, explicit:true}', async () => {
    const { adapter, as, events, frames } = await makeAdapter();
    as.handleLine(dialog());
    const card = permissionRequests(events)[0]!;
    adapter.answerPermission(card.requestId, 'reject_once');

    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { subtype: 'success', request_id: 'req-dlg', response: { approved: false, explicit: true } },
    });
  });

  it('无人值守：立即拒绝，不弹卡', async () => {
    const { as, events, frames } = await makeAdapter({ unattended: true });
    as.handleLine(dialog());

    expect(permissionRequests(events)).toHaveLength(0);
    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { request_id: 'req-dlg', response: { approved: false, explicit: true } },
    });
  });

  it('缺 condition：回拒绝 + parse-error（不把工具挂到 park deadline）', async () => {
    const { as, events, frames } = await makeAdapter();
    as.handleLine(dialog({}));

    expect(permissionRequests(events)).toHaveLength(0);
    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { request_id: 'req-dlg', response: { approved: false, explicit: true } },
    });
    expect(vi.mocked(compatAudit.record)).toHaveBeenCalledWith(
      'claude',
      'parse-error',
      'request_user_dialog:goal_proposal:missing-condition',
      expect.anything(),
    );
  });

  it('未知 dialog_kind：记稳定指纹并回安全拒绝（不能只审计后挂死回合）', async () => {
    const { as, events, frames } = await makeAdapter();
    as.handleLine(dialog({ url: 'https://x' }, 'elicitation_url_dialog'));

    expect(permissionRequests(events)).toHaveLength(0);
    // 各 kind 的结果 schema 不同，不能猜「批准」形状；但明确拒绝是安全默认，
    // 且必须回 control_response —— 否则 CLI 会一直等，回合永久挂起。
    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { subtype: 'success', request_id: 'req-dlg', response: { approved: false, explicit: true } },
    });
    expect(vi.mocked(compatAudit.record)).toHaveBeenCalledWith(
      'claude',
      'unknown-event',
      'control_request:dialog:elicitation_url_dialog',
      expect.anything(),
    );
  });

  it('★ 清除后批准同文本提议：tombstone 作废，引擎 active_goal 能建立新目标', async () => {
    const { session, adapter, as, events } = await makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    const clr = adapter.controlGoal!('clear');
    for (let i = 0; i < 10 && !session.requests().some((f) => f.type === 'user'); i += 1) await Promise.resolve();
    as.handleLine(line({ type: 'result', subtype: 'success', usage: {} }));
    await clr;

    // 批准前，tombstone 拦住同文本 active_goal。
    const beforeApprove = goalUpdates(events).length;
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(goalUpdates(events)).toHaveLength(beforeApprove);

    as.handleLine(dialog({ condition: '目标A' }));
    const card = permissionRequests(events).at(-1)!;
    adapter.answerPermission(card.requestId, 'allow_once');

    // 引擎接受提议后推权威帧：不得再被 tombstone 吞掉。
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    expect(lastGoal(events)?.objective).toBe('目标A');
  });
});
