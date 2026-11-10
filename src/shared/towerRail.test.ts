/**
 * towerRail 行条纯逻辑回归锚点（双端共用同一份实现，故此处覆盖即双端覆盖）。
 *
 * 钉住三件**用户能看见**的事：
 *   ① 可见性与**签名**语义 —— 关闭记忆必须「同状态保持隐藏、真进展自动复活」，
 *      且 `readAt` / inbox / findings 之类**每次读盘都变**的字段绝不能进签名
 *      （否则行条永远复活、关闭记忆形同虚设）。
 *   ② 签名与视图**同源**（`view.signature`）—— 组件层若另算一遍就是判据分叉。
 *   ③ 降级文案 key 与 `TowerSnapshot.status` 的 5 个非 ok 值**一一对应**（漏配 = 空串）。
 *
 * 「能红」自检：
 *   · 把 `towerRailSignature` 里的 `readAt` 加回签名 → 用例③ 必红；
 *   · 把 `buildTowerRailView` 的 `signature` 改成独立计算 → 用例⑥ 必红；
 *   · 从 `TowerDegradeReason` 删一个值而不删词条 → 类型检查红（这是刻意的）。
 */

import { describe, expect, it } from 'vitest';

import {
  buildTowerRailView,
  countMissions,
  formatTowerSummaryItem,
  missionTerminal,
  reviewGateClean,
  rosterUnexpectedDeath,
  towerDegradeKey,
  towerDegradeReason,
  towerRailSignature,
  towerRailSummary,
  towerRailVisible,
  towerMissionStatusKey,
  towerReviewMergeKey,
  towerReviewStatusKey,
  towerRosterKindKey,
  towerStatusEmoji,
  type TowerDegradeReason,
} from './towerRail';
import type { TowerSnapshot } from './types';

function snap(over: Partial<TowerSnapshot> = {}): TowerSnapshot {
  return {
    status: 'ok',
    base: 'main',
    mode: 'branch',
    createdAt: '2026-10-04T00:00:00.000Z',
    missions: [],
    roster: [],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: 1_000_000,
    ...over,
  };
}

function mission(id: string, status: string): TowerSnapshot['missions'][number] {
  return {
    id,
    title: `任务 ${id}`,
    kind: 'build',
    status,
    branch: `feat/${id}`,
    worktree: `wt-${id}`,
    deps: [],
    tasksDone: 0,
    tasksTotal: 0,
    tasksDropped: 0,
    blockerCount: 0,
  };
}

describe('towerRail · 可见性', () => {
  it('① 未开塔恒不可见（与快照有无无关）', () => {
    expect(towerRailVisible({ active: false, runningMembers: 0 })).toBe(false);
    expect(towerRailVisible({ active: false, snapshot: snap(), runningMembers: 5 })).toBe(false);
  });

  it('② 开塔即可见 —— 哪怕快照还没读回来（行条不能等到读盘完成才出现）', () => {
    expect(towerRailVisible({ active: true, runningMembers: 0 })).toBe(true);
    expect(buildTowerRailView({ active: true, runningMembers: 0 })?.hasBoard).toBe(false);
  });
});

describe('towerRail · 签名（关闭记忆的判据）', () => {
  const m1 = mission('M1', 'active');

  it('③ readAt / inbox / findings 变化**不得**改签名（否则每次读盘都复活行条）', () => {
    const a = towerRailSignature({ active: true, snapshot: snap({ missions: [m1], readAt: 1 }), runningMembers: 0 });
    const b = towerRailSignature({
      active: true,
      snapshot: snap({ missions: [m1], readAt: 999_999, inboxCount: 7, findingsCount: 3 }),
      runningMembers: 0,
    });
    expect(b).toBe(a);
  });

  it('④ mission 状态跃迁 / 任务进度 / 评审轮次 / 在跑数 **必须**改签名（进展要能复活行条）', () => {
    const base = { active: true, snapshot: snap({ missions: [m1] }), runningMembers: 0 };
    const sig = towerRailSignature(base);
    // 状态跃迁
    expect(towerRailSignature({ ...base, snapshot: snap({ missions: [mission('M1', 'merged')] }) })).not.toBe(sig);
    // 任务进度
    expect(
      towerRailSignature({
        ...base,
        snapshot: snap({ missions: [{ ...m1, tasksDone: 1, tasksTotal: 2 }] }),
      }),
    ).not.toBe(sig);
    // 评审轮次
    expect(
      towerRailSignature({
        ...base,
        snapshot: snap({ missions: [m1], reviewGate: [{ target: 'feat/x', round: 2, status: 'clean', merge: 'merge' }] }),
      }),
    ).not.toBe(sig);
    // 在跑成员数
    expect(towerRailSignature({ ...base, runningMembers: 1 })).not.toBe(sig);
  });

  it('④b 签名**刻意不含** `active` —— 故「关塔→再开塔」必须靠 store 清关闭记忆（否则行条永久消失）', () => {
    const input = { active: true as const, snapshot: snap({ missions: [m1] }), runningMembers: 0 };
    // 同快照下开关状态不进签名（这是**有意的**：塔关着时行条本就不可见，签名里
    // 再编码 active 没有信息量）。代价是「关塔→再开塔」签名不变 —— 若不清关闭记忆，
    // 用户明明刚点了「开塔」，行条却永远不再出现。故 `chatStore` 的 `tower.update`
    // 收到 active:false 时必须清掉该会话的关闭记忆（见 chatStore 同分支注释）。
    expect(towerRailSignature({ ...input, active: false })).toBe(towerRailSignature(input));
  });

  it('⑤ 视图签名与纯签名函数**同源**（组件层禁止另算一遍）', () => {
    const input = { active: true as const, snapshot: snap({ missions: [m1] }), runningMembers: 2 };
    expect(buildTowerRailView(input)?.signature).toBe(towerRailSignature(input));
  });
});

describe('towerRail · 计数与分段', () => {
  it('⑥ 未知 status 计入 other 而非丢弃（红线：不假设枚举闭合）', () => {
    const counts = countMissions(
      snap({ missions: [mission('M1', 'active'), mission('M2', 'brand-new'), mission('M3', 'brand-new')] }),
    );
    expect(counts.total).toBe(3);
    expect(counts.active).toBe(1);
    expect(counts.other).toBe(2);
  });

  it('⑦ 展开面板任务行 emoji：other 以 `?` 标注，真未知给中性点 ⚪', () => {
    expect(towerStatusEmoji('other')).toBe('?');
    expect(towerStatusEmoji('merged')).toBe('✅');
    expect(towerStatusEmoji('never-seen')).toBe('⚪');
  });

  it('⑦b 收起态态势段（方案 A）：剔除 abandoned 算有效分母，按「阻塞 · 在跑 · 合并进度」分流', () => {
    // 真实截图场景：11 任务 = 7 已合并 + 1 进行中 + 1 已规划 + 1 已完成 + 1 已放弃
    const mixed = snap({
      missions: [
        ...Array.from({ length: 7 }, (_, i) => mission(`M${i + 1}`, 'merged')),
        mission('M8', 'active'),
        mission('M9', 'planned'),
        mission('M10', 'completed'),
        mission('M11', 'abandoned'),
      ],
    });
    const v1 = buildTowerRailView({ active: true, snapshot: mixed, runningMembers: 0 })!;
    expect(v1.summary).toEqual([{ kind: 'mergedProgress', merged: 7, total: 10, tone: 'soft' }]);

    // 叠加阻塞与实时在跑：阻塞置首（err），在跑次之（accent），进度殿后（soft）
    const withBlocked = countMissions(
      snap({ missions: [...mixed.missions, mission('M12', 'blocked')] }),
    );
    expect(towerRailSummary({ counts: withBlocked, runningMembers: 2, hasBoard: true })).toEqual([
      { kind: 'blocked', n: 1, tone: 'err' },
      { kind: 'running', n: 2, tone: 'accent' },
      { kind: 'mergedProgress', merged: 7, total: 11, tone: 'soft' },
    ]);

    // 有效任务全部合并（含已放弃）：收敛为 ✓ 已合并 N（不再停在 10/11）
    const allDone = countMissions(
      snap({
        missions: [
          ...Array.from({ length: 10 }, (_, i) => mission(`M${i + 1}`, 'merged')),
          mission('M11', 'abandoned'),
        ],
      }),
    );
    expect(towerRailSummary({ counts: allDone, runningMembers: 0, hasBoard: true })).toEqual([
      { kind: 'allMerged', n: 10, tone: 'ok' },
    ]);

    // 全部已放弃兜底：如实报 allAbandoned，不编造 0/0
    const allAband = countMissions(snap({ missions: [mission('M1', 'abandoned'), mission('M2', 'abandoned')] }));
    expect(towerRailSummary({ counts: allAband, runningMembers: 0, hasBoard: true })).toEqual([
      { kind: 'allAbandoned', n: 2, tone: 'faint' },
    ]);

    // 未知新状态（other）计入有效分母，绝不误判为「全部已合并」
    const withOther = countMissions(snap({ missions: [mission('M1', 'merged'), mission('M2', 'future_state')] }));
    expect(towerRailSummary({ counts: withOther, runningMembers: 0, hasBoard: true })).toEqual([
      { kind: 'mergedProgress', merged: 1, total: 2, tone: 'soft' },
    ]);

    // 尚无看板：有在跑只出 running，无在跑出 idle
    const empty = countMissions(undefined);
    expect(towerRailSummary({ counts: empty, runningMembers: 3, hasBoard: false })).toEqual([
      { kind: 'running', n: 3, tone: 'accent' },
    ]);
    expect(towerRailSummary({ counts: empty, runningMembers: 0, hasBoard: false })).toEqual([
      { kind: 'idle', tone: 'faint' },
    ]);

    // 文案格式化映射全覆盖
    const fakeT = (k: string, p?: Record<string, string | number>): string =>
      `${k}:${JSON.stringify(p ?? {})}`;
    expect(formatTowerSummaryItem({ kind: 'mergedProgress', merged: 7, total: 10, tone: 'soft' }, fakeT)).toBe(
      'towerRailMergedProgress:{"merged":7,"total":10}',
    );
    expect(formatTowerSummaryItem({ kind: 'allMerged', n: 10, tone: 'ok' }, fakeT)).toBe(
      'towerRailAllMerged:{"n":10}',
    );
  });

  it('⑧ 无快照时计数全 0（绝不因缺数据而抛错）', () => {
    const counts = countMissions(undefined);
    expect(counts.total).toBe(0);
    expect(counts.other).toBe(0);
  });
});

describe('towerRail · 降级文案', () => {
  it('⑨ key 与 6 个非 ok status 一一对应（漏配即类型错误，运行期不得空串）', () => {
    const reasons: TowerDegradeReason[] = [
      'not-initialized',
      'unowned-legacy',
      'owned-by-other-session',
      'version-mismatch',
      'malformed',
      'unreadable',
    ];
    for (const r of reasons) {
      expect(towerDegradeKey(r)).toBe(`towerDegrade_${r}`);
      expect(towerDegradeReason(snap({ status: r }))).toBe(r);
    }
    // ok 与「无快照」都不降级（无快照 ≠ 出错）。
    expect(towerDegradeReason(snap())).toBeNull();
    expect(towerDegradeReason(undefined)).toBeNull();
  });
});

describe('towerRail · 状态判据（单一真源，UI 不得内联）', () => {
  it('⑪ 终态只有 merged / abandoned —— completed **不是**终态', () => {
    expect(missionTerminal('merged')).toBe(true);
    expect(missionTerminal('abandoned')).toBe(true);
    // 关键：非 clean 评审会把 completed 翻回 active（引擎语义），故它不是终态。
    expect(missionTerminal('completed')).toBe(false);
    expect(missionTerminal('active')).toBe(false);
  });

  it('⑫ 评审绿灯只认 clean；意外死亡只认「死了但不是用户停的」', () => {
    expect(reviewGateClean('clean')).toBe(true);
    expect(reviewGateClean('p1-1items')).toBe(false);
    expect(rosterUnexpectedDeath({ died: true, stoppedByUser: false })).toBe(true);
    expect(rosterUnexpectedDeath({ died: true, stoppedByUser: true })).toBe(false);
    expect(rosterUnexpectedDeath({ died: false, stoppedByUser: false })).toBe(false);
  });

  it('⑬ hasBoard 只在「ok 且有任务」时为真（降级态不得假装有看板）', () => {
    expect(buildTowerRailView({ active: true, snapshot: snap(), runningMembers: 0 })?.hasBoard).toBe(false);
    expect(
      buildTowerRailView({ active: true, snapshot: snap({ missions: [mission('M1', 'active')] }), runningMembers: 0 })
        ?.hasBoard,
    ).toBe(true);
    expect(
      buildTowerRailView({ active: true, snapshot: snap({ status: 'malformed', missions: [mission('M1', 'active')] }), runningMembers: 0 })
        ?.hasBoard,
    ).toBe(false);
  });
});

describe('towerRail · 状态与角色 i18n key 映射（契约 24 单一真源）', () => {
  it('⑭ 任务 7 个已知状态均有对应 key，未知状态返回 null', () => {
    const known = ['planned', 'active', 'completed', 'blocked', 'paused', 'merged', 'abandoned'] as const;
    for (const st of known) {
      expect(towerMissionStatusKey(st)).toBe(`towerMissionStatus_${st}`);
    }
    expect(towerMissionStatusKey('unknown_status')).toBeNull();
    expect(towerMissionStatusKey('')).toBeNull();
  });

  it('⑮ 成员角色 worker 与 reviewer 有对应 key，未知角色返回 null', () => {
    expect(towerRosterKindKey('worker')).toBe('towerRosterKind_worker');
    expect(towerRosterKindKey('reviewer')).toBe('towerRosterKind_reviewer');
    expect(towerRosterKindKey('lead')).toBeNull();
  });

  it('⑯ 评审闸门 merge 建议与 clean 状态映射准确，未知返回 null', () => {
    expect(towerReviewMergeKey('merge')).toBe('towerReviewMerge_merge');
    expect(towerReviewMergeKey('fix-then-merge')).toBe('towerReviewMerge_fix_then_merge');
    expect(towerReviewMergeKey('hold')).toBe('towerReviewMerge_hold');
    expect(towerReviewMergeKey('other')).toBeNull();

    expect(towerReviewStatusKey('clean')).toBe('towerReviewStatus_clean');
    expect(towerReviewStatusKey('p1-1items')).toBeNull();
  });
});
