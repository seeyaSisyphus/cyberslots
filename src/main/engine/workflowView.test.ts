/**
 * 动态工作流聚合视图共享原语单测。
 *
 * 这套原语被 Claude 与 DSH 两家适配器共用（此前只长在 ClaudeAdapter 私有方法里）。
 * 测试锁住三件事：① 分组「首次出现顺序」；② upsert 同 id 合并（保底旧值）；
 * ③ 终态计数口径 `done|failed|cancelled`（与渲染层卡头兜底算法逐字一致）。
 */

import { describe, expect, it } from 'vitest';

import {
  isWorkflowToolName,
  mapWorkflowAgentState,
  workflowPhaseOf,
  workflowRunStatusFromTerminal,
  workflowViewAddUsage,
  workflowViewClone,
  workflowViewRecount,
  workflowViewStart,
  workflowViewUpsertAgent,
} from './workflowView';

describe('workflowView（引擎无关聚合原语）', () => {
  it('start：空视图（in_progress、零成员）', () => {
    expect(workflowViewStart('audit', 'desc')).toMatchObject({
      name: 'audit', description: 'desc', status: 'in_progress', phases: [], agentsTotal: 0, agentsDone: 0,
    });
    expect(workflowViewStart('').name).toBe('workflow');
  });

  it('phase 分组按首次出现顺序（不排序）', () => {
    const v = workflowViewStart('r');
    workflowPhaseOf(v, 'B');
    workflowPhaseOf(v, 'A');
    workflowPhaseOf(v, 'B');
    expect(v.phases.map((p) => p.title)).toEqual(['B', 'A']);
  });

  it('upsert：同 id 合并（保底旧值），新 id 追加', () => {
    const v = workflowViewStart('r');
    const phase = workflowPhaseOf(v, 'P');
    workflowViewUpsertAgent(phase, { id: 'c1', label: 'a', state: 'running' });
    workflowViewUpsertAgent(phase, { id: 'c1', label: 'a', state: 'done' });
    workflowViewUpsertAgent(phase, { id: 'c2', label: 'b', state: 'running' });
    expect(phase.agents).toHaveLength(2);
    expect(phase.agents[0]!.state).toBe('done');
  });

  it('upsert 合并跳过显式 undefined（Claude 补丁缺省写法），不抹掉已积累字段', () => {
    const v = workflowViewStart('r');
    const phase = workflowPhaseOf(v, 'P');
    workflowViewUpsertAgent(phase, {
      id: 'c1',
      label: 'a',
      state: 'running',
      model: 'm-1',
      tokens: 1200,
      resultPreview: 'R',
    });
    // Claude 侧补丁每个键都在场、缺省显式 undefined：裸 Object.assign 会把
    // tokens/model/resultPreview 抹成 undefined（本用例在该实现下必红）。
    workflowViewUpsertAgent(phase, {
      id: 'c1',
      label: 'a',
      state: 'done',
      model: undefined,
      tokens: undefined,
      resultPreview: undefined,
    });
    const a = phase.agents[0]!;
    expect(a.state).toBe('done');
    expect(a.model).toBe('m-1');
    expect(a.tokens).toBe(1200);
    expect(a.resultPreview).toBe('R');
  });

  it('recount：终态口径 done|failed|cancelled（running 不计）', () => {
    const v = workflowViewStart('r');
    const p = workflowPhaseOf(v, 'P');
    workflowViewUpsertAgent(p, { id: '1', label: '', state: 'running' });
    workflowViewUpsertAgent(p, { id: '2', label: '', state: 'done' });
    workflowViewUpsertAgent(p, { id: '3', label: '', state: 'failed' });
    workflowViewUpsertAgent(p, { id: '4', label: '', state: 'cancelled' });
    workflowViewRecount(v);
    expect(v.agentsTotal).toBe(4);
    expect(v.agentsDone).toBe(3);
  });

  it('clone：深复制（改副本不影响原件）', () => {
    const v = workflowViewStart('r');
    workflowViewUpsertAgent(workflowPhaseOf(v, 'P'), { id: 'c1', label: 'a', state: 'running' });
    const c = workflowViewClone(v);
    c.phases[0]!.agents[0]!.state = 'done';
    c.phases[0]!.title = 'X';
    expect(v.phases[0]!.agents[0]!.state).toBe('running');
    expect(v.phases[0]!.title).toBe('P');
  });

  it('clone：usage 也复制（已 emit/已落库的帧不被后续合并追溯改写）', () => {
    // 聚合行是**整体赋新对象**合并的（copy-on-write）；克隆若共享 usage 引用，一旦将来
    // 有人把合并改成原地写，旧帧读数会自己变。这条把不变式固化在克隆侧。
    const v = workflowViewStart('r');
    workflowViewAddUsage(v, { totalTokens: 700 });
    const c = workflowViewClone(v);
    workflowViewAddUsage(v, { totalTokens: 900 });
    expect(c.usage?.totalTokens).toBe(700);
    expect(v.usage?.totalTokens).toBe(900);
    // 无 usage 的视图克隆后仍不产该键（不凭空造一行「用量 0」）。
    expect('usage' in workflowViewClone(workflowViewStart('r'))).toBe(false);
  });

  it('用量合并：totalTokens 是累计快照（只增不减），不是逐拍累加', () => {
    // 反例锚点（2026-10-23 用户报障「卡头 101.55M，成员合计 44.09M」）：调用方每拍传的
    // 都是「此刻已知的全部成员累计和」，累加语义会把它按结算顺序重复加权。
    const v = workflowViewStart('r');
    workflowViewAddUsage(v, { totalTokens: 100 });
    expect(v.usage?.totalTokens).toBe(100);
    expect(workflowViewAddUsage(v, { totalTokens: 300 })).toBe(true);
    expect(v.usage?.totalTokens).toBe(300); // 累加语义会读到 400
    // 更小的快照（上游投影回退 / 只读到部分成员）不得让卡头倒退。
    workflowViewAddUsage(v, { totalTokens: 200 });
    expect(v.usage?.totalTokens).toBe(300);
  });

  it('用量合并：durationMs 仍是增量，零观测不产 usage，纯时长拍不清零 tokens', () => {
    const v = workflowViewStart('r');
    expect(workflowViewAddUsage(v, { totalTokens: 0 })).toBe(false);
    expect(v.usage).toBeUndefined();
    workflowViewAddUsage(v, { totalTokens: 700 });
    // run 墙钟只在 run-end 入账一拍（增量语义）→ 与快照 token 分开累加。
    workflowViewAddUsage(v, { durationMs: 400 });
    expect(v.usage).toEqual({ totalTokens: 700, toolUses: 0, durationMs: 400 });
    // 纯时长拍（tokens 缺省）：保留已有读数，只加时长（整体覆盖实现会归零）。
    workflowViewAddUsage(v, { durationMs: 250 });
    expect(v.usage).toEqual({ totalTokens: 700, toolUses: 0, durationMs: 650 });
  });

  it('用量合并：memberTokens 只覆盖命中成员（未命中/零值不抹已有读数）', () => {
    const v = workflowViewStart('r');
    const phase = workflowPhaseOf(v, 'P');
    workflowViewUpsertAgent(phase, { id: 'a', label: 'a', state: 'done' });
    workflowViewUpsertAgent(phase, { id: 'b', label: 'b', state: 'done' });
    workflowViewAddUsage(v, { totalTokens: 300, memberTokens: new Map([['a', 100], ['b', 200]]) });
    expect(phase.agents.map((x) => x.tokens)).toEqual([100, 200]);
    // 只带 a 的下一拍：a 更新、b 保持（整表覆盖会抹掉 b）。
    workflowViewAddUsage(v, { totalTokens: 300, memberTokens: new Map([['a', 120]]) });
    expect(phase.agents.map((x) => x.tokens)).toEqual([120, 200]);
    // 零值不写：无样本 ≠ 测到 0。
    workflowViewAddUsage(v, { totalTokens: 300, memberTokens: new Map([['a', 0]]) });
    expect(phase.agents[0]?.tokens).toBe(120);
  });

  it('状态映射：两家词汇收敛（含 DSH cancelled 双 l / CyberSlots canceled 单 l）', () => {
    expect(mapWorkflowAgentState('completed')).toBe('done');
    expect(mapWorkflowAgentState('failed')).toBe('failed');
    expect(mapWorkflowAgentState('cancelled')).toBe('cancelled');
    expect(mapWorkflowAgentState('canceled')).toBe('cancelled');
    expect(mapWorkflowAgentState('progress')).toBe('running');
    expect(mapWorkflowAgentState('start')).toBe('running');
    expect(mapWorkflowAgentState(undefined)).toBe('queued');
    expect(mapWorkflowAgentState('garbage')).toBe('queued');
  });

  it('run 终态映射：cancelled（双 l）→ CyberSlots canceled（单 l）', () => {
    expect(workflowRunStatusFromTerminal('completed')).toBe('completed');
    expect(workflowRunStatusFromTerminal('cancelled')).toBe('canceled');
    expect(workflowRunStatusFromTerminal('error')).toBe('failed');
  });

  it('工具名判据：Claude Workflow 与 DSH workflow 都命中', () => {
    expect(isWorkflowToolName('Workflow')).toBe(true);
    expect(isWorkflowToolName('workflow')).toBe(true);
    expect(isWorkflowToolName('workflows')).toBe(false);
  });
});
