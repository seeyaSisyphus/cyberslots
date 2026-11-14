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
 *
 * 直调私有 `handleLine` 驱动，不起真实子进程（与仓内既有 claude 单测同手法）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, GoalInfo } from '@shared/types';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './ClaudeAdapter';
import { compatAudit } from '../compatAudit';

vi.mock('../compatAudit', () => ({ compatAudit: { record: vi.fn() } }));

type Json = Record<string, unknown>;

type Internals = {
  handleLine(line: string): void;
  goal: GoalInfo | null;
  goalAuthority: boolean;
  goalCompletionTimer?: NodeJS.Timeout;
  goalEscalationClear: boolean;
  goalEscalationObjective?: string;
  clearedGoalObjective?: string;
  goalResumedAt: number;
  goalCommandPending: boolean;
  goalTokensAccum: number;
  goalInterruptCount: number;
  handleGoalContinuationInit(): void;
  promptActive: boolean;
  injectedTurnActive: boolean;
  turnId: number;
  turnDone?: () => void;
  pendingPermissions: Map<string, unknown>;
  sendInternalCommand: () => Promise<void>;
  child: unknown;
};

const adapters: ClaudeAdapter[] = [];

function makeAdapter(opts: Partial<ClaudeAdapterOptions> = {}): {
  adapter: ClaudeAdapter;
  as: Internals;
  events: EngineEvent[];
  writes: string[];
  frames: () => Json[];
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.', ...opts }, (e) => events.push(e));
  adapters.push(adapter);
  const writes: string[] = [];
  const as = adapter as unknown as Internals;
  as.child = { stdin: { write: (s: string) => (writes.push(s), true) } };
  const frames = (): Json[] =>
    writes
      .map((w) => {
        try {
          return JSON.parse(w) as Json;
        } catch {
          return {} as Json;
        }
      })
      .filter((f) => Object.keys(f).length > 0);
  return { adapter, as, events, writes, frames };
}

const line = (ev: Json): string => JSON.stringify(ev);

const activeGoal = (value: Json | null, extra: Json = {}): string =>
  line({ type: 'active_goal', session_id: 'sess-1', value, ...extra });

const goalUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'goal.update' }> => e.type === 'goal.update');

const permissionRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

/** 进入「有在途回合」状态（finishTurn 的收尾路径需要 turnDone）。 */
function armTurn(as: Internals): void {
  as.promptActive = true;
  if (as.turnId < 1) as.turnId = 1;
  as.turnDone = () => {
    as.turnDone = undefined;
    as.promptActive = false;
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(compatAudit.record).mockClear();
  for (const a of adapters.splice(0)) await a.dispose();
});

describe('ClaudeAdapter · active_goal 权威状态', () => {
  it('非空 value：建立 goal 快照（condition/iterations/last_reason），并置 authority', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '所有测试通过', iterations: 3, set_at: 1, tokens_at_start: 10, last_reason: '仍有 2 个失败' }));

    expect(as.goalAuthority).toBe(true);
    const [update] = goalUpdates(events);
    expect(update?.goal).toMatchObject({
      objective: '所有测试通过',
      status: 'active',
      roundsStarted: 3,
      lastReason: '仍有 2 个失败',
    });
  });

  it('后续帧缺 last_reason：旧原因被清掉（不是永久残留）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1, last_reason: '第一次未过' }));
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));

    const last = goalUpdates(events).at(-1);
    expect(last?.goal?.roundsStarted).toBe(2);
    expect(last?.goal?.lastReason).toBeUndefined();
  });

  it('value=null（非本端 clear）：发 complete 快照，由上层统一公告', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2, last_reason: '还有 2 个失败' }));
    as.handleLine(activeGoal(null));

    const last = goalUpdates(events).at(-1);
    expect(last?.goal?.status).toBe('complete');
    expect(last?.goal?.objective).toBe('目标A');
    expect(last?.goal?.lastReason).toBeUndefined();
  });

  it('本端 clear：本地同步发 null；引擎随后的 null 不重复发，也不误报「已达成」', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    const p = adapter.controlGoal!('clear');
    // 本地清除不等引擎回执：GoalBar 立刻消失（此刻已广播 null）。
    expect(goalUpdates(events).at(-1)?.goal).toBeNull();
    const afterLocalClear = goalUpdates(events).length;

    as.handleLine(activeGoal(null));
    expect(goalUpdates(events)).toHaveLength(afterLocalClear);
    expect(goalUpdates(events).some((e) => e.goal?.status === 'complete')).toBe(false);
    await adapter.dispose();
    await p;
  });

  it('null 帧重复到达：complete 只发一次（幂等，不重复弹达成）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(activeGoal(null));
    as.handleLine(activeGoal(null));
    expect(goalUpdates(events).filter((e) => e.goal?.status === 'complete')).toHaveLength(1);
  });

  it('无本地 goal 时收到 null：不发任何 goal.update（不造幽灵完成）', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal(null));
    expect(goalUpdates(events)).toHaveLength(0);
  });

  it('system/active_goal 信封兼容：同一处理点', () => {
    const { as, events } = makeAdapter();
    as.handleLine(line({ type: 'system', subtype: 'active_goal', session_id: 'sess-1', value: { condition: '信封目标', iterations: 0 } }));
    expect(as.goal).toMatchObject({ objective: '信封目标', status: 'active' });
    expect(goalUpdates(events)).toHaveLength(1);
  });

  it('缺 value 键 ≠ null：只记 parse-error，不把活跃 goal 误判成达成', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(line({ type: 'active_goal', session_id: 'sess-1' }));

    expect(as.goal?.status).toBe('active');
    expect(goalUpdates(events).some((e) => e.goal?.status === 'complete')).toBe(false);
    expect(vi.mocked(compatAudit.record)).toHaveBeenCalledWith(
      'claude',
      'parse-error',
      'active_goal:missing-value',
      expect.anything(),
    );
  });

  it('缺 condition：只记 parse-error，不建立幽灵 goal', () => {
    const { as, events } = makeAdapter();
    as.handleLine(activeGoal({ iterations: 1 }));
    expect(goalUpdates(events)).toHaveLength(0);
    expect(vi.mocked(compatAudit.record)).toHaveBeenCalledWith(
      'claude',
      'parse-error',
      'active_goal:missing-condition',
      expect.anything(),
    );
  });

  it('★ /clear 后旧会话的迟到 active_goal 被吞掉（不把 GoalBar 重新点亮）', () => {
    const { as, events } = makeAdapter();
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
    expect(as.goal).toBeNull();

    // 新会话（B）的 goal 帧照常接管。
    as.handleLine(activeGoal({ condition: '新会话目标', iterations: 1 }, { session_id: 'new-B' }));
    expect(as.goal?.objective).toBe('新会话目标');
  });

  it('新 goal 覆盖旧 goal：pause 标记随新目标复位', () => {
    const { adapter, as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 1 }));
    void adapter.controlGoal!('pause');
    expect(as.goal?.status).toBe('paused');

    as.handleLine(activeGoal({ condition: '新目标', iterations: 0 }));
    expect(as.goal).toMatchObject({ objective: '新目标', status: 'active' });
  });

  it('★ 换目标不继承旧 goal 的轮次（旧 7 轮 + 新目标无 iterations → 不是第 7 轮）', () => {
    const { as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 7 }));
    as.handleLine(activeGoal({ condition: '新目标' }));

    expect(as.goal).toMatchObject({ objective: '新目标', status: 'active' });
    expect(as.goal?.roundsStarted).toBeUndefined();
  });

  it('同目标续跑帧缺 iterations：沿用上一帧轮次（不是清零）', () => {
    const { as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 3 }));
    as.handleLine(activeGoal({ condition: '目标A' }));
    expect(as.goal?.roundsStarted).toBe(3);
  });

  it('★ 暂停期间引擎续跑帧：状态保持 paused，计时基线不重启（暂停时长不计入）', async () => {
    const { adapter, as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    await adapter.controlGoal!('pause');
    expect(as.goalResumedAt).toBe(0);

    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(as.goal?.status).toBe('paused');
    expect(as.goal?.roundsStarted).toBe(2);
    expect(as.goalResumedAt).toBe(0);
  });

  it('★ 换目标重置计时与 token 累计（长跑旧目标不把耗时带进新目标）', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 1 }));
    as.goalTokensAccum = 999;
    vi.setSystemTime(1_005_000);
    as.handleLine(activeGoal({ condition: '新目标', iterations: 0 }));

    expect(as.goal?.timeUsedSeconds).toBe(0);
    expect(as.goal?.tokensUsed).toBe(0);
  });

  it('★ blocked 目标收到续跑 init（非暂停）：回到 active 并重启计时', () => {
    const { as } = makeAdapter();
    as.turnId = 2;
    as.goal = { objective: '目标A', status: 'blocked', tokensUsed: 1, timeUsedSeconds: 1 };
    as.goalResumedAt = 0;

    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));

    expect(as.goal?.status).toBe('active');
    expect(as.goalResumedAt).toBeGreaterThan(0);
  });

  it('★ blocked 被引擎续跑帧救回：计时基线重启（不永久冻结在阻塞时刻）', () => {
    const { as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    expect(as.goalResumedAt).toBeGreaterThan(0);
    // 模拟 stop-hook 故障推断出的 blocked：停表（resumedAt=0）。
    as.goal = { ...as.goal!, status: 'blocked' };
    as.goalResumedAt = 0;
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));

    expect(as.goal?.status).toBe('active');
    expect(as.goalResumedAt).toBeGreaterThan(0);
  });

  it('★ 暂停第 3 次续跑升级 clear（真实路径）：记录目标，同目标残响被拦，新目标接管', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 1 }));
    await adapter.controlGoal!('pause');
    as.goalInterruptCount = 2;
    as.handleGoalContinuationInit(); // 第 3 次 → 升级 clear

    expect(as.goal).toBeNull();
    expect(as.goalEscalationClear).toBe(true);
    expect(as.goalEscalationObjective).toBe('旧目标');
    expect(as.clearedGoalObjective).toBe('旧目标');

    const before = goalUpdates(events).length;
    as.handleLine(activeGoal({ condition: '旧目标', iterations: 2 }));
    expect(goalUpdates(events)).toHaveLength(before);
    expect(as.goal).toBeNull();

    as.handleLine(activeGoal({ condition: '新目标', iterations: 0 }));
    expect(as.goalEscalationClear).toBe(false);
    expect((as.goal as GoalInfo | null)?.objective).toBe('新目标');
  });

  it('★ 暂停后的续跑 init（真实 init 路径）：发 interrupt 掐断，而不是只改 UI 标签', async () => {
    const { adapter, as, frames } = makeAdapter();
    as.turnId = 2;
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    await adapter.controlGoal!('pause');
    expect(as.goal?.status).toBe('paused');

    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    const interrupts = frames().filter(
      (f) => f.type === 'control_request' && (f.request as Json | undefined)?.subtype === 'interrupt',
    );
    expect(interrupts).toHaveLength(1);
  });

  it('★ 手动清除后：引擎确认前的同目标续跑帧不得复活（防假「已达成」）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.sendInternalCommand = async () => {};
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    await adapter.controlGoal!('clear');
    expect(as.goal).toBeNull();

    const before = goalUpdates(events).length;
    as.handleLine(activeGoal({ condition: '目标A', iterations: 2 }));
    expect(goalUpdates(events)).toHaveLength(before);
    expect(as.goal).toBeNull();

    // 引擎确认清除：不产生任何 goal.update（更不是「达成」）。
    as.handleLine(activeGoal(null));
    expect(goalUpdates(events)).toHaveLength(before);

    // 清除意图已消费：同文本目标可以重新建立。
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    expect((as.goal as GoalInfo | null)?.objective).toBe('目标A');
  });

  it('★ setGoal 重设同文本目标：清掉旧轮次/原因（渲染层按 objective 合并不串台）', async () => {
    const { adapter, as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 7, last_reason: '上次失败' }));
    as.sendInternalCommand = async () => {};
    const p = adapter.setGoal!('目标A');
    // 等 setGoal 走完 stdin 互斥与 /goal 下发、进入等待认领（确定性微任务屏障，
    // 不用墙钟计时）：否则 init 先到，goalCommandPending 还没置位。
    for (let i = 0; i < 10 && !as.goalCommandPending; i += 1) await Promise.resolve();
    expect(as.goalCommandPending).toBe(true);
    // 认领 /goal 首回合（真实链路：init 到达）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 'sess-1' }));
    await p;

    expect(as.goal).toMatchObject({ objective: '目标A', status: 'active' });
    expect(as.goal?.roundsStarted).toBeUndefined();
    expect(as.goal?.lastReason).toBeUndefined();
  });

  it('authority 在场：干净收尾不再武装 30s 完成推断（引擎 null 才收条）', () => {
    vi.useFakeTimers();
    const { as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    armTurn(as);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));

    expect(as.goalCompletionTimer).toBeUndefined();
    vi.advanceTimersByTime(30_000);
    expect(as.goal?.status).toBe('active');
  });

  it('★ 首次 active_goal 到达：作废此前武装的本地完成推断定时器', () => {
    vi.useFakeTimers();
    const { as } = makeAdapter();
    // 本地 goal（setGoal 快照形态）+ 干净回合收尾 → 武装 30s 推断。
    as.goal = { objective: '目标A', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 };
    armTurn(as);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(as.goalCompletionTimer).toBeDefined();

    // 引擎权威帧到达 = goal 仍活跃：旧推断窗口必须作废，否则 30s 后误判完成。
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    expect(as.goalCompletionTimer).toBeUndefined();
    vi.advanceTimersByTime(30_000);
    expect(as.goal?.status).toBe('active');
  });

  it('authority + Stop hook 报错：仍保留推断，超时落 blocked（不永久钉在 active）', () => {
    vi.useFakeTimers();
    const { as } = makeAdapter();
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    as.handleLine(line({ type: 'system', subtype: 'notification', key: 'stop-hook-error' }));
    armTurn(as);
    as.handleLine(line({ type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } }));

    expect(as.goalCompletionTimer).toBeDefined();
    vi.advanceTimersByTime(30_000);
    expect(as.goal?.status).toBe('blocked');
  });
});

describe('ClaudeAdapter · ProposeGoal 审批流', () => {
  const propose = (input: Json = { condition: '所有测试通过' }): string =>
    line({
      type: 'control_request',
      request_id: 'req-goal',
      request: { subtype: 'can_use_tool', tool_name: 'ProposeGoal', input },
    });

  it('default 档：出专用审批卡，正文是 condition 原文', () => {
    const { as, events, frames } = makeAdapter();
    as.handleLine(propose());

    const [card] = permissionRequests(events);
    expect(card).toMatchObject({ isQuestion: false, title: expect.stringContaining('目标') });
    expect(card?.body).toBe('所有测试通过');
    expect(as.pendingPermissions.size).toBe(1);
    // 未作答前不写回执
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(0);
  });

  it('yolo 档：仍然弹卡（工作流决策门不随权限档自动放行）', () => {
    const { as, events, frames } = makeAdapter({ permissionMode: 'yolo' });
    as.handleLine(propose());

    expect(permissionRequests(events)).toHaveLength(1);
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(0);
  });

  it('无人值守：直接拒绝，不弹卡', () => {
    const { as, events, frames } = makeAdapter({ unattended: true });
    as.handleLine(propose());

    expect(permissionRequests(events)).toHaveLength(0);
    const response = frames().find((f) => f.type === 'control_response');
    expect(response).toMatchObject({ response: { subtype: 'success', request_id: 'req-goal', response: { behavior: 'deny' } } });
  });

  it('用户批准：回 allow + 原入参（目标随后由 active_goal 回填）', () => {
    const { adapter, as, events, frames } = makeAdapter();
    as.handleLine(propose());
    const card = permissionRequests(events)[0]!;
    adapter.answerPermission(card.requestId, 'allow_once');

    const response = frames().find((f) => f.type === 'control_response');
    expect(response).toMatchObject({
      response: { subtype: 'success', request_id: 'req-goal', response: { behavior: 'allow', updatedInput: { condition: '所有测试通过' } } },
    });
  });

  it('ProposeGoal 工具卡：标题与正文都取 condition（不显示裸工具名/JSON）', () => {
    const { as, events } = makeAdapter();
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

  it('goal_proposal：出审批卡（正文 condition），未作答前不回包', () => {
    const { as, events, frames } = makeAdapter();
    as.handleLine(dialog());

    const [card] = permissionRequests(events);
    expect(card).toMatchObject({ isQuestion: false, title: expect.stringContaining('目标') });
    expect(card?.body).toBe('所有测试通过');
    expect(as.pendingPermissions.size).toBe(1);
    expect(frames().filter((f) => f.type === 'control_response')).toHaveLength(0);
  });

  it('批准：回 {approved:true}（不是 can_use_tool 的 behavior 形状）', () => {
    const { adapter, as, events, frames } = makeAdapter();
    as.handleLine(dialog());
    const card = permissionRequests(events)[0]!;
    adapter.answerPermission(card.requestId, 'allow_once');

    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { subtype: 'success', request_id: 'req-dlg', response: { approved: true } },
    });
  });

  it('拒绝：回 {approved:false, explicit:true}', () => {
    const { adapter, as, events, frames } = makeAdapter();
    as.handleLine(dialog());
    const card = permissionRequests(events)[0]!;
    adapter.answerPermission(card.requestId, 'reject_once');

    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { subtype: 'success', request_id: 'req-dlg', response: { approved: false, explicit: true } },
    });
  });

  it('无人值守：立即拒绝，不弹卡', () => {
    const { as, events, frames } = makeAdapter({ unattended: true });
    as.handleLine(dialog());

    expect(permissionRequests(events)).toHaveLength(0);
    expect(frames().find((f) => f.type === 'control_response')).toMatchObject({
      response: { request_id: 'req-dlg', response: { approved: false, explicit: true } },
    });
  });

  it('缺 condition：回拒绝 + parse-error（不把工具挂到 park deadline）', () => {
    const { as, events, frames } = makeAdapter();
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

  it('未知 dialog_kind：记稳定指纹并回安全拒绝（不能只审计后挂死回合）', () => {
    const { as, events, frames } = makeAdapter();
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
    const { adapter, as, events } = makeAdapter();
    as.sendInternalCommand = async () => {};
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    await adapter.controlGoal!('clear');
    expect(as.clearedGoalObjective).toBe('目标A');

    as.handleLine(dialog({ condition: '目标A' }));
    const card = permissionRequests(events).at(-1)!;
    adapter.answerPermission(card.requestId, 'allow_once');
    expect(as.clearedGoalObjective).toBeUndefined();

    // 引擎接受提议后推权威帧：不得再被 tombstone 吞掉。
    as.handleLine(activeGoal({ condition: '目标A', iterations: 1 }));
    expect((as.goal as GoalInfo | null)?.objective).toBe('目标A');
  });
});
