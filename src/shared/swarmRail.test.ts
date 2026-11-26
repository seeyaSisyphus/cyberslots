import { describe, expect, it } from 'vitest';

import {
  SWARM_WORKER_PROFILE,
  buildSwarmRailView,
  countSwarmWorkers,
  fmtSwarmTime,
  formatSwarmMemberInspectLabel,
  formatSwarmSummaryItem,
  hasSwarmPlan,
  isSwarmAuxiliaryMember,
  isSwarmBoardView,
  isSwarmCoordinator,
  isSwarmDonePost,
  isSwarmSnapshot,
  parseSwarmWakeupMessage,
  swarmBoardFailureKey,
  swarmDegradeKey,
  swarmDegradeReason,
  swarmMemberDisplayState,
  swarmMemberRoleLabel,
  swarmMemberStateKey,
  swarmMemberSymbol,
  swarmMemberTone,
  swarmMemberWorkflowState,
  swarmPlanEntryCount,
  swarmPostPreview,
  swarmRailSignature,
  swarmRailSummary,
  swarmRailVisible,
  type SwarmSnapshot,
} from './swarmRail';

function makeSnapshot(overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return {
    status: 'ok',
    title: '移动端魔法贴全量同构实现',
    swarmId: '13f5a28c-8011-4d08-9854-27ecaa0cd39a',
    headSeq: 4,
    postCount: 4,
    swarmDone: false,
    members: [
      {
        name: 'coordinator',
        role: 'coordinator',
        state: 'waiting',
        auxiliary: false,
        completed: false,
        killed: false,
        lastReadSeq: 4,
      },
      {
        name: 'monitor',
        role: 'worker',
        state: 'waiting',
        auxiliary: true,
        completed: false,
        killed: false,
        lastReadSeq: 4,
      },
      {
        name: 'backend-rpc',
        conversationId: 'ab0020e6-1c0f-4a17-b55a-8a3acbdc59a4',
        role: 'worker',
        model: 'gemini-flash-worker-agy',
        state: 'working',
        auxiliary: false,
        completed: false,
        killed: false,
        lastReadSeq: 3,
      },
      {
        name: 'i18n-dict',
        conversationId: 'c1eb27f3-215e-4774-89dc-f228b467b37a',
        role: 'worker',
        model: 'gemini-flash-worker-agy',
        state: 'waiting',
        auxiliary: false,
        completed: true,
        killed: false,
        lastReadSeq: 4,
        lastPostSeq: 4,
      },
    ],
    recentPosts: [
      { seq: 4, agent: 'i18n-dict', text: '@coordinator [done] 已完成 36 个 i18n 键' },
    ],
    readAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('swarmRail 纯逻辑（双端共享真源）', () => {
  it('识别守护成员（monitor / narrator 及替补编号）与 [done] 消息与唤醒短通知', () => {
    expect(SWARM_WORKER_PROFILE).toBe('swarm-worker');
    expect(isSwarmAuxiliaryMember('monitor')).toBe(true);
    expect(isSwarmAuxiliaryMember('monitor-2')).toBe(true);
    expect(isSwarmAuxiliaryMember('narrator')).toBe(true);
    expect(isSwarmAuxiliaryMember('narrator-3')).toBe(true);
    expect(isSwarmAuxiliaryMember('backend-rpc')).toBe(false);

    expect(isSwarmDonePost('@coordinator [done] 全部测试通过')).toBe(true);
    expect(isSwarmDonePost('[done] 交付完毕')).toBe(true);
    expect(isSwarmDonePost('@coordinator **[done]**: ok')).toBe(true);
    expect(isSwarmDonePost('@coordinator `[done]`，已完成')).toBe(true);
    expect(isSwarmDonePost('@coordinator 正在处理 done 逻辑')).toBe(false);
    expect(isSwarmDonePost('@worker-1 implement X and post [done] when finished')).toBe(false);

    expect(parseSwarmWakeupMessage('[swarm] new board message #4')).toEqual({ seq: 4 });
    expect(parseSwarmWakeupMessage('[swarm] new board messages #7')).toEqual({ seq: 7 });
    expect(parseSwarmWakeupMessage('[swarm] new board message #12\n')).toEqual({ seq: 12 });
    expect(parseSwarmWakeupMessage('normal subagent output')).toBeUndefined();
  });

  it('countSwarmWorkers 排除 coordinator 与守护成员，准确归类在跑/完成/等待/停止/退役', () => {
    const counts = countSwarmWorkers(makeSnapshot());
    expect(counts).toEqual({
      total: 2,
      working: 1,
      completed: 1,
      waiting: 0,
      stopped: 0,
      killed: 0,
      auxiliary: 1,
    });
  });

  it('buildSwarmRailView 生成主行态势与同源 Snooze 签名（readAt 变化不影响签名，新消息或状态跃迁更新签名）', () => {
    expect(swarmRailVisible({ snapshot: undefined, runningMembers: 0 })).toBe(false);
    expect(
      swarmRailVisible({
        snapshot: { status: 'not-initialized', headSeq: 0, postCount: 0, swarmDone: false, members: [], recentPosts: [], readAt: 1 },
      }),
    ).toBe(false);

    const snap1 = makeSnapshot({ readAt: 1000 });
    const snap2 = makeSnapshot({ readAt: 9999 });
    const v1 = buildSwarmRailView({ snapshot: snap1 });
    const v2 = buildSwarmRailView({ snapshot: snap2 });
    expect(v1).not.toBeNull();
    expect(v1!.signature).toBe(v2!.signature);
    expect(v1!.summary).toEqual([
      { kind: 'running', n: 1, tone: 'accent' },
      { kind: 'progress', done: 1, total: 2, tone: 'soft' },
    ]);

    const formatted = v1!.summary.map((item) =>
      formatSwarmSummaryItem(item, (k, p) => `${k}:${JSON.stringify(p ?? {})}`),
    );
    expect(formatted).toEqual([
      'swarmRailRunning:{"n":1}',
      'swarmRailProgress:{"done":1,"total":2}',
    ]);

    // 新消息上板 → 签名改变，触发已隐藏行条自动重现
    const snapNewPost = makeSnapshot({ headSeq: 5, postCount: 5 });
    expect(swarmRailSignature({ snapshot: snapNewPost })).not.toBe(v1!.signature);
  });

  it('全部完成与进程已停止（stopped）分支展示准确态势与成员徽标语义', () => {
    const stoppedSnap = makeSnapshot({
      members: [
        {
          name: 'backend-rpc',
          role: 'worker',
          state: 'stopped',
          auxiliary: false,
          completed: false,
          killed: false,
        },
      ],
    });
    const stoppedView = buildSwarmRailView({ snapshot: stoppedSnap })!;
    expect(stoppedView.summary[0]).toEqual({ kind: 'stopped', n: 1, tone: 'warn' });
    const disp = swarmMemberDisplayState(stoppedSnap.members[0]!);
    expect(disp).toBe('stopped');
    expect(swarmMemberStateKey(disp)).toBe('swarmMemberState_stopped');
    expect(swarmMemberTone(disp)).toBe('warn');

    const doneSnap = makeSnapshot({
      swarmDone: true,
      members: [
        {
          name: 'backend-rpc',
          role: 'worker',
          state: 'killed',
          auxiliary: false,
          completed: true,
          killed: true,
        },
      ],
    });
    const doneView = buildSwarmRailView({ snapshot: doneSnap })!;
    expect(doneView.summary[0]).toEqual({ kind: 'allDone', n: 1, tone: 'ok' });
    expect(swarmMemberDisplayState(doneSnap.members[0]!)).toBe('done');

    expect(swarmDegradeReason(doneSnap)).toBeNull();
    const badSnap = makeSnapshot({ status: 'malformed' });
    expect(swarmDegradeReason(badSnap)).toBe('malformed');
    expect(swarmDegradeKey('malformed')).toBe('swarmDegrade_malformed');
  });

  it('覆盖全分支纯辅助函数：协调者判定、符号/角色/工作流徽标、计划计数、时间与错误映射', () => {
    expect(isSwarmCoordinator({ name: 'coordinator', role: 'worker' })).toBe(true);
    expect(isSwarmCoordinator({ name: 'lead', role: 'coordinator' })).toBe(true);
    expect(isSwarmCoordinator({ name: 'worker-1', role: 'worker' })).toBe(false);

    expect(parseSwarmWakeupMessage('[swarm] new board message #0')).toBeUndefined();
    expect(parseSwarmWakeupMessage('[swarm] new board messages #2...#4')).toEqual({ seq: 2, endSeq: 4 });
    expect(parseSwarmWakeupMessage('[swarm] new board messages #3-#5')).toEqual({ seq: 3, endSeq: 5 });
    expect(isSwarmDonePost('@coordinator: [done] All 36 keys added')).toBe(true);
    expect(isSwarmDonePost('@coordinator, [done] finished')).toBe(true);
    expect(isSwarmDonePost('@coordinator，[done] 已完成')).toBe(true);
    expect(isSwarmDonePost('post [done] when finished')).toBe(false);

    // countSwarmWorkers 覆盖 undefined、waiting、killed-without-completed 与 retired completed 互斥分桶
    expect(countSwarmWorkers(undefined).total).toBe(0);
    const mixedCounts = countSwarmWorkers(
      makeSnapshot({
        members: [
          { name: 'w-wait', role: 'worker', state: 'waiting', auxiliary: false, completed: false, killed: false },
          { name: 'w-kill', role: 'worker', state: 'killed', auxiliary: false, completed: false, killed: true },
          { name: 'w-ret', role: 'worker', state: 'killed', auxiliary: false, completed: true, killed: true },
        ],
      }),
    );
    expect(mixedCounts).toEqual({
      total: 3,
      working: 0,
      completed: 1,
      waiting: 1,
      stopped: 0,
      killed: 1,
      auxiliary: 0,
    });

    // swarmRailVisible / buildSwarmRailView / swarmRailSummary 全分支
    expect(buildSwarmRailView({ snapshot: undefined, runningMembers: 0 })).toBeNull();
    const liveWithoutSnap = buildSwarmRailView({ snapshot: undefined, runningMembers: 2 });
    expect(liveWithoutSnap?.runningMembers).toBe(2);
    expect(swarmRailVisible({ snapshot: makeSnapshot({ status: 'unreadable', members: [], postCount: 0, title: undefined }) })).toBe(true);
    expect(
      swarmRailVisible({
        snapshot: makeSnapshot({ status: 'ok', members: [], postCount: 0, title: undefined }),
      }),
    ).toBe(false);

    const readySummary = swarmRailSummary({
      counts: countSwarmWorkers(undefined),
      runningMembers: 0,
      swarmDone: false,
    });
    expect(readySummary).toEqual([{ kind: 'ready', tone: 'faint' }]);
    // 0 个业务成员且已有消息板消息时仍回落为 ready（「待命」），标题栏不再附带消息计数
    const emptyWorkersWithPostsView = buildSwarmRailView({
      snapshot: makeSnapshot({ members: [], headSeq: 3, postCount: 3 }),
    });
    expect(emptyWorkersWithPostsView?.summary).toEqual([{ kind: 'ready', tone: 'faint' }]);
    const mixedRunningStopped = swarmRailSummary({
      counts: { total: 3, working: 1, completed: 0, waiting: 0, stopped: 2, killed: 0, auxiliary: 0 },
      runningMembers: 1,
      swarmDone: false,
    });
    expect(mixedRunningStopped.map((s) => s.kind)).toEqual(['running', 'stopped', 'progress']);
    // 含 killed 或 stopped 成员即使 swarmDone=true 也不得报绿色「已完成」
    const killedNotAllDone = swarmRailSummary({
      counts: { total: 2, working: 0, completed: 0, waiting: 0, stopped: 0, killed: 2, auxiliary: 0 },
      runningMembers: 0,
      swarmDone: true,
    });
    expect(killedNotAllDone[0]).toEqual({ kind: 'progress', done: 0, total: 2, tone: 'soft' });
    const stoppedSurf = swarmRailSummary({
      counts: { total: 2, working: 0, completed: 1, waiting: 0, stopped: 1, killed: 0, auxiliary: 0 },
      runningMembers: 0,
      swarmDone: true,
    });
    expect(stoppedSurf.map((s) => s.kind)).toEqual(['stopped', 'progress']);
    const cleanDone = swarmRailSummary({
      counts: { total: 3, working: 0, completed: 2, waiting: 1, stopped: 0, killed: 0, auxiliary: 0 },
      runningMembers: 0,
      swarmDone: true,
    });
    expect(cleanDone[0]).toEqual({ kind: 'allDone', n: 3, tone: 'ok' });

    // 运行时形状守卫（坏包降级容错）
    expect(isSwarmSnapshot(makeSnapshot())).toBe(true);
    expect(isSwarmSnapshot({})).toBe(false);
    expect(isSwarmSnapshot(null)).toBe(false);
    expect(isSwarmBoardView({ ok: true, headSeq: 1, posts: [], omitted: 0 })).toBe(true);
    expect(isSwarmBoardView({ ok: true })).toBe(false);
    expect(isSwarmBoardView(null)).toBe(false);
    const fmt = (item: Parameters<typeof formatSwarmSummaryItem>[0]): string =>
      formatSwarmSummaryItem(item, (k, p) => `${k}:${JSON.stringify(p ?? {})}`);
    expect(fmt({ kind: 'stopped', n: 2, tone: 'warn' })).toBe('swarmRailStopped:{"n":2}');
    expect(fmt({ kind: 'allDone', n: 3, tone: 'ok' })).toBe('swarmRailAllDone:{"n":3}');
    expect(fmt({ kind: 'ready', tone: 'faint' })).toBe('swarmRailReady:{}');

    // 成员状态、色调、符号、角色清洗、转录标题与顶栏契约 343 状态
    const waitingDisp = swarmMemberDisplayState({ role: 'worker', state: 'waiting', completed: false, killed: false });
    const killedDisp = swarmMemberDisplayState({ role: 'worker', state: 'killed', completed: false, killed: true });
    expect(waitingDisp).toBe('waiting');
    expect(killedDisp).toBe('killed');
    expect(swarmMemberTone('working')).toBe('accent');
    expect(swarmMemberTone('done')).toBe('ok');
    expect(swarmMemberTone('waiting')).toBe('soft');
    expect(swarmMemberTone('killed')).toBe('faint');
    expect(swarmMemberSymbol('working')).toBe('●');
    expect(swarmMemberSymbol('done')).toBe('✓');
    expect(swarmMemberSymbol('waiting')).toBe('○');
    expect(swarmMemberSymbol('stopped')).toBe('■');
    expect(swarmMemberSymbol('killed')).toBe('✕');

    const labels = { coordinator: '协调者', auxiliary: '守护' };
    expect(swarmMemberRoleLabel({ name: 'coordinator', role: 'coordinator', auxiliary: false }, labels)).toBe('协调者');
    expect(swarmMemberRoleLabel({ name: 'monitor', role: 'worker', auxiliary: true }, labels)).toBe('守护');
    expect(swarmMemberRoleLabel({ name: 'w1', role: 'worker', auxiliary: false }, labels)).toBe('');
    expect(swarmMemberRoleLabel({ name: 'w2', role: 'Frontend Author', auxiliary: false }, labels)).toBe('Frontend Author');

    expect(formatSwarmMemberInspectLabel({ name: 'w1', role: 'worker' })).toBe('w1');
    expect(formatSwarmMemberInspectLabel({ name: 'coordinator', role: 'coordinator' })).toBe('coordinator');
    expect(formatSwarmMemberInspectLabel({ name: 'w2', role: 'RPC Verifier' })).toBe('w2 — RPC Verifier');

    expect(swarmMemberWorkflowState(undefined)).toBeUndefined();
    expect(swarmMemberWorkflowState({ state: 'working', completed: false, killed: false })).toBe('running');
    expect(swarmMemberWorkflowState({ state: 'waiting', completed: true, killed: false })).toBe('done');
    expect(swarmMemberWorkflowState({ state: 'killed', completed: false, killed: true })).toBe('cancelled');
    expect(swarmMemberWorkflowState({ state: 'waiting', completed: false, killed: false })).toBeUndefined();
    expect(swarmMemberWorkflowState({ state: 'stopped', completed: false, killed: false })).toBeUndefined();

    // 计划、时间、预览与错误映射
    expect(hasSwarmPlan(undefined)).toBe(false);
    expect(hasSwarmPlan({ threads: [] })).toBe(false);
    expect(hasSwarmPlan({ goalTitle: 'Goal', threads: [] })).toBe(true);
    expect(hasSwarmPlan({ tasks: { a: '1' }, threads: [] })).toBe(true);
    expect(swarmPlanEntryCount({ threads: [{ id: 't1', title: 'T1', tasks: [] }] })).toBe(1);
    expect(swarmPlanEntryCount({ tasks: { a: '1', b: '2' }, threads: [] })).toBe(2);
    expect(swarmPlanEntryCount({ goalTitle: 'Only Goal', threads: [] })).toBe(1);

    expect(fmtSwarmTime(undefined)).toBe('');
    expect(fmtSwarmTime('not-a-date')).toBe('not-a-date');
    expect(fmtSwarmTime('2026-11-18T09:42:00Z')).not.toBe('');

    expect(swarmPostPreview('  hello\n\n  swarm\tboard  ')).toBe('hello swarm board');
    expect(swarmBoardFailureKey('malformed')).toBe('swarmDegrade_malformed');
    expect(swarmBoardFailureKey('not-initialized')).toBe('swarmRailNoBoard');
    expect(swarmBoardFailureKey('unreadable')).toBe('swarmDegrade_unreadable');
    expect(swarmBoardFailureKey(undefined)).toBe('swarmDegrade_unreadable');
  });
});
