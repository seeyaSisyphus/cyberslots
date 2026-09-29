// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链模块级访问 window。

/**
 * chatStore 的 goal.update 归约 —— 重点回归**合并语义**。
 *
 * 背景：dsh 的续跑轮次只从 `user/message` 推进（goal/change 只在 mutation 时提交），
 * 故适配器发轮次更新时是「整份快照 + 新轮次」。渲染层为兜住「只带部分字段」的形态
 * 改为与在屏快照合并，但**同目标才合并**（`sameGoal` 守卫，见 chatStore.ts 的
 * goal.update 分支）—— objective 变了就是另一个 goal，不得继承旧值。
 *
 * 本测试盯的是合并带来的**串值风险**：换目标（replace 语义）时旧 goal 的
 * roundsStarted/tokenBudget 不得跟到新 goal 上；且 codex/kimi 等无轮次字段的
 * 引擎行为必须与改动前完全一致（零回归）。
 */

import { beforeEach, describe, expect, it } from 'vitest';

import type { EngineEvent, GoalInfo, SessionMeta } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';

const SID = 'ses-goal-merge';

const goalEvent = (goal: GoalInfo | null): EngineEvent => ({ type: 'goal.update', goal });

/** 直喂一条引擎事件（跳过合批，测归约本身）。 */
function fire(goal: GoalInfo | null): void {
  applyEnvelope(useChatStore.setState, useChatStore.getState, {
    sessionId: SID,
    event: goalEvent(goal),
  } as never);
}

const current = (): GoalInfo | undefined => useChatStore.getState().goals[SID];

const base = (over: Partial<GoalInfo> = {}): GoalInfo => ({
  objective: '目标A',
  status: 'active',
  tokensUsed: 0,
  timeUsedSeconds: 0,
  ...over,
});

describe('chatStore goal.update 合并语义', () => {
  beforeEach(() => {
    useChatStore.setState({ goals: {} });
  });

  it('★ 轮次推进：部分字段更新不抹掉 objective/status（dsh 续跑轮形态）', () => {
    fire(base({ roundsStarted: 0, maxGoalRounds: 256 }));
    // 模拟「只带轮次」的形态（适配器已整份发，这里兜住部分字段）
    fire(base({ objective: '目标A', roundsStarted: 1, maxGoalRounds: 256 }));
    expect(current()).toMatchObject({ objective: '目标A', status: 'active', roundsStarted: 1, maxGoalRounds: 256 });
    fire(base({ roundsStarted: 4, maxGoalRounds: 256 }));
    expect(current()).toMatchObject({ roundsStarted: 4, status: 'active' });
  });

  it('★ 换目标（replace 语义）：新目标不继承旧 goal 的轮次与预算', () => {
    // 旧 goal：跑了 7 轮、有预算
    fire(base({ objective: '旧目标', roundsStarted: 7, maxGoalRounds: 256, tokenBudget: 100000 }));
    // 新 goal（codex 换目标：整份新 GoalInfo，不带轮次/预算字段）
    fire(base({ objective: '新目标', tokenBudget: undefined }));
    expect(current()).toMatchObject({ objective: '新目标', status: 'active' });
    // 旧值不得串过来
    expect(current()?.roundsStarted).toBeUndefined();
    expect(current()?.tokenBudget).toBeUndefined();
  });

  it('codex 形态（无轮次字段）：状态/预算照旧（零回归）', () => {
    fire(base({ objective: 'codex 目标', tokensUsed: 120, timeUsedSeconds: 65, tokenBudget: 5000 }));
    expect(current()).toMatchObject({
      objective: 'codex 目标', status: 'active', tokensUsed: 120, timeUsedSeconds: 65, tokenBudget: 5000,
    });
    expect(current()?.roundsStarted).toBeUndefined();
    expect(current()?.maxGoalRounds).toBeUndefined();
  });

  it('goal: null（clear tombstone）清空状态条', () => {
    fire(base({ roundsStarted: 3, maxGoalRounds: 256 }));
    fire(null);
    expect(current()).toBeUndefined();
  });

  it('complete：状态条收起（完成公告由主进程统一投递）', () => {
    fire(base({ roundsStarted: 4, maxGoalRounds: 256 }));
    fire(base({ status: 'complete', roundsStarted: 4, maxGoalRounds: 256 }));
    expect(current()).toBeUndefined();
  });

  it('paused/blocked 保留轮次（暂停后仍能看出跑到第几轮）', () => {
    fire(base({ roundsStarted: 2, maxGoalRounds: 256 }));
    fire(base({ status: 'paused', roundsStarted: 2, maxGoalRounds: 256 }));
    expect(current()).toMatchObject({ status: 'paused', roundsStarted: 2, maxGoalRounds: 256 });
  });
});
