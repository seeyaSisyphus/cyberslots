/**
 * DshAdapter goal 轮次单测 —— 用**实测会话日志的真实事件序列**驱动 onEvent，
 * 断言「轮次推进」这条链在适配器层真的走通。
 *
 * 帧序列取自一次真实 4 轮 goal 会话（session-goalprobe-2217，session-format v4）：
 *   seq4  goal/change create   {goal{maxGoalRounds:256}, roundsStarted:0}
 *   seq11 user/message         {source:{kind:'goal', round:1}}
 *   seq25 user/message         {source:{kind:'goal', round:2}}
 *   seq35 user/message         {source:{kind:'goal', round:3}}
 *   seq45 user/message         {source:{kind:'goal', round:4}}
 *   seq56 goal/change complete {goal{phase:'complete'}, roundsStarted:4}
 *
 * 本测试存在的理由：`roundsStarted` 只在 create/complete 的 goal/change 里出现，
 * 续跑轮**不产生** goal/change —— 只读 goal/change 的实现会把计数整轮停在 0，
 * 且不报任何错。故必须断言「中间轮次确实推进了」。
 */

import { describe, expect, it } from 'vitest';

import type { DshNormalizedEvent } from './protocol';
import type { EngineEvent, GoalInfo, PermissionMode } from '@shared/types';
import { DshAdapter } from './DshAdapter';

function makeAdapter(): { adapter: DshAdapter; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  return { adapter, events };
}

/** 直灌一条归一化事件（绕开 wire 层，测适配器自身的状态机）。 */
function feed(adapter: DshAdapter, evt: DshNormalizedEvent): void {
  (adapter as unknown as { onEvent: (e: DshNormalizedEvent) => void }).onEvent.call(adapter, evt);
}

/** 收集 goal.update 序列（其余事件不关心）。 */
const goalsOf = (events: EngineEvent[]): Array<GoalInfo | null> =>
  events.filter((e) => e.type === 'goal.update').map((e) => (e as { goal: GoalInfo | null }).goal);

const OBJECTIVE = '依次只回复数字 1、2、3，每个数字单独一轮，回完 3 就 complete 目标';

describe('DshAdapter goal 轮次（实测 4 轮会话回放）', () => {
  it('★ 续跑轮由 user/message 推进：轮次一路到 4，且 status 不被抹掉', () => {
    const { adapter, events } = makeAdapter();

    // seq4：create
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'create',
      goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 },
    });
    // seq11/25/35/45：四个续跑轮（**没有** goal/change 伴随）
    for (const round of [1, 2, 3, 4]) {
      feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: `m${round}`, goalRound: round });
    }
    // seq56：complete
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'complete',
      goal: { objective: OBJECTIVE, status: 'complete', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 4, maxGoalRounds: 256 },
    });

    const goals = goalsOf(events);
    // create + 4 轮推进 + complete = 6 条
    expect(goals).toHaveLength(6);
    expect(goals.map((g) => g?.roundsStarted)).toEqual([0, 1, 2, 3, 4, 4]);
    // 轮次推进事件不得把 status/objective 抹掉（否则 GoalBar 会闪成空条）。
    for (const g of goals.slice(1, 5)) {
      expect(g?.status).toBe('active');
      expect(g?.objective).toBe(OBJECTIVE);
      expect(g?.maxGoalRounds).toBe(256);
    }
    expect(goals[5]?.status).toBe('complete');
  });

  it('无 goal 快照时忽略轮次信号（不凭空造 goal）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 1 });
    expect(goalsOf(events)).toEqual([]);
  });

  it('非 goal 的 userMessage（无 goalRound）不产生 goal.update', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'create',
      goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 },
    });
    events.length = 0;
    feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', rpcId: 'r1' });
    expect(goalsOf(events)).toEqual([]);
  });

  it('clear 后轮次信号失效（快照已清，不再推进）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'create',
      goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 },
    });
    feed(adapter, { kind: 'goalChange', sessionId: 'ses1', operation: 'clear', goal: null });
    events.length = 0;
    feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: 'm9', goalRound: 9 });
    expect(goalsOf(events)).toEqual([]);
  });

  it('pause 快照保留轮次（commitCurrent 沿用 state.roundsStarted）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'create',
      goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 },
    });
    feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 1 });
    feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: 'm2', goalRound: 2 });
    // pause 事件带的是 mutation 时刻的快照轮次（此处 2）
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'pause',
      goal: { objective: OBJECTIVE, status: 'paused', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 2, maxGoalRounds: 256 },
    });
    const goals = goalsOf(events);
    expect(goals.at(-1)).toMatchObject({ status: 'paused', roundsStarted: 2, maxGoalRounds: 256 });
  });

  // ★ 首订快照回放（应用重启 / 闲置重唤醒后新建适配器，lastSeq = -1）。
  // 若不回放 goal 事件：GoalBar 不出现、轮次停更、且 SessionManager 的 goalStatus
  // 无条目 → 按「停止」不再连带暂停 armed 的 goal（引擎继续自动续跑烧 API）。
  it('★ 首订快照：回放 goal 事件重建相位与轮次（重启后显示/暂停恢复）', () => {
    const { adapter, events } = makeAdapter();
    // lastSeq 初始为 -1 = 首订
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 60,
      events: [
        // 窗口内的历史：create(0) → round1..3 → 与 goal 无关的消息
        { kind: 'goalChange', sessionId: 'ses1', operation: 'create',
          goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 } },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 1 },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm2', goalRound: 2 },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm3', goalRound: 3 },
        { kind: 'textDelta', sessionId: 'ses1', text: '与 goal 无关' } as DshNormalizedEvent,
      ],
    });
    const goals = goalsOf(events);
    // create + 3 轮推进 = 4 条；且终态轮次 = 3（不是 create 时的 0）
    expect(goals).toHaveLength(4);
    expect(goals.at(-1)).toMatchObject({ status: 'active', roundsStarted: 3, maxGoalRounds: 256 });
    // 重建后轮次信号继续生效
    events.length = 0;
    feed(adapter, { kind: 'userMessage', sessionId: 'ses1', messageId: 'm4', goalRound: 4 });
    expect(goalsOf(events).at(-1)).toMatchObject({ roundsStarted: 4 });
  });

  it('首订快照：窗口内已完成 goal → 终态为 complete（不误报 active）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 60,
      events: [
        { kind: 'goalChange', sessionId: 'ses1', operation: 'create',
          goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 } },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 1 },
        { kind: 'goalChange', sessionId: 'ses1', operation: 'complete',
          goal: { objective: OBJECTIVE, status: 'complete', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 1, maxGoalRounds: 256 } },
      ],
    });
    // 最后一条 goal/change 即最新相位
    expect(goalsOf(events).at(-1)).toMatchObject({ status: 'complete', roundsStarted: 1 });
  });

  it('首订快照：无 goal 事件时不产生 goal.update（不凭空造）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 60,
      events: [{ kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', rpcId: 'r1' }],
    });
    expect(goalsOf(events)).toEqual([]);
  });

  it('重连（lastSeq≥0）仍按原样全量回放（首订例外不改变重连路径）', () => {
    const { adapter, events } = makeAdapter();
    // 先制造 lastSeq ≥ 0
    feed(adapter, { kind: 'turnStart', sessionId: 'ses1', turn: 1, seq: 5 });
    events.length = 0;
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 60,
      events: [
        { kind: 'goalChange', sessionId: 'ses1', operation: 'create',
          goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 } },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 1 },
      ],
    });
    // 重连路径回放全部事件（非 goal 的也走，去重靠 seq）
    expect(goalsOf(events).at(-1)).toMatchObject({ status: 'active', roundsStarted: 1 });
  });
});

/**
 * ★ goal **投影**恢复（跨「程序退出」的权威来源）。
 *
 * 为什么必须有这条：首订只回放 `records` 里的 `goal/change`，而 records 是**尾部窗口**
 * ——长跑 goal（实测数小时）重启后 `create` 早已滚出窗口，回放拿不到 → goal 状态丢失
 * （GoalBar 不出现、用时无从锚定、按「停止」不再连带暂停 armed 的 goal）。
 * 实测 follow 快照恒携 `projections.values.goal`（服务端按自身状态维护、含落盘
 * projcache），**不依赖窗口**，故改用投影。
 */
describe('DshAdapter goal 投影恢复（重启后不依赖 records 窗口）', () => {
  it('★ 首订快照 records 为空但携 goal 投影 → 仍恢复 goal 与耗时锚点', () => {
    const { adapter, events } = makeAdapter();
    const created = Date.now() - 600_000; // 10 分钟前创建
    // records 里**没有** goal/change（模拟 create 已滚出窗口）
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 9999, events: [],
      goalProjection: {
        objective: '长跑目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 0,
        roundsStarted: 7, maxGoalRounds: 40, createdAtMs: created, updatedAtMs: created,
      },
    });
    const goals = goalsOf(events);
    expect(goals).toHaveLength(1);
    // 关键：objective / 轮次 / 上限 / 耗时锚点全部恢复
    expect(goals[0]).toMatchObject({
      objective: '长跑目标', status: 'active', roundsStarted: 7, maxGoalRounds: 40, createdAtMs: created,
    });
  });

  it('★ 投影 null（引擎侧确无活跃 goal）→ 广播 null 清空，不被 records 的陈旧 create 复活', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 5, events: [
        { kind: 'goalChange', sessionId: 'ses1', operation: 'create',
          goal: { objective: '陈旧残留', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } },
      ],
      goalProjection: null, // 权威：当前无 goal
    });
    const goals = goalsOf(events);
    // 投影宣告无 goal → 只广播一条 null（供 UI 清空），**不得**出现陈旧 create 的目标。
    expect(goals).toEqual([null]);
    expect(goals.some((g) => g?.objective === '陈旧残留')).toBe(false);
  });

  it('投影 + records 里的轮次信号叠加：补上实时轮次（投影只到 mutation 时刻）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 9999,
      events: [
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 8 },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm2', goalRound: 9 },
      ],
      goalProjection: {
        objective: '长跑目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 0,
        roundsStarted: 7, maxGoalRounds: 40,
      },
    });
    // 投影给 7，records 的续跑轮把它推到 9
    expect(goalsOf(events).at(-1)).toMatchObject({ roundsStarted: 9 });
  });

  it('无投影键（服务端未给）→ 退回 records 回放（不更坏）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 9999,
      events: [
        { kind: 'goalChange', sessionId: 'ses1', operation: 'create',
          goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 } },
        { kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', goalRound: 1 },
      ],
      // goalProjection 缺省（undefined）→ 走旧回放路径
    });
    expect(goalsOf(events).at(-1)).toMatchObject({ status: 'active', roundsStarted: 1 });
  });
});

describe('DshAdapter goal 自发回合的 backgroundKind', () => {
  it('goal active 时自发回合不得标 task（否则多阶段折叠会在每轮之间误收口）', () => {
    const { adapter, events } = makeAdapter();
    feed(adapter, {
      kind: 'goalChange', sessionId: 'ses1', operation: 'create',
      goal: { objective: OBJECTIVE, status: 'active', tokensUsed: 0, timeUsedSeconds: 0, roundsStarted: 0, maxGoalRounds: 256 },
    });
    feed(adapter, { kind: 'turnStart', sessionId: 'ses1', turn: 1 } as never);
    feed(adapter, { kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' } as never);
    const ended = events.filter((e) => e.type === 'turn.ended').at(-1) as
      | { stopReason?: string; backgroundKind?: string; showStats?: boolean }
      | undefined;
    expect(ended?.stopReason).toBe('background');
    expect(ended?.backgroundKind).toBeUndefined();
    expect(ended?.showStats).toBe(true);
  });
});
