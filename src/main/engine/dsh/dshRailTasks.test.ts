/**
 * DSH 后台 rail 台账镜像单测（契约 199 / 502 / 506）。
 *
 * 覆盖两层：
 *  ① `DshRailTasks` 纯镜像（id 命名空间、去重、只结算自己造过的、reset/clear 语义）；
 *  ② `DshSubagentBackground` 与共享计数账本的同批接线（register/settle/rollback/dispose
 *     与 `background.status` 逐帧对齐 —— 明细与计数不得分叉）。
 *
 * 可失败性自检：让 `subagentEnd` 不看 `live`（凭空补终态）、或让 `reset()` 无条件发帧、
 * 或让 dispose 期发出 reset，本文件必须精准转红。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { BackgroundLedger } from '../backgroundLedger';
import { TurnLifecycleKernel } from '../ir';
import { DshSubagentBackground } from './DshSubagentBackground';
import { DshRailTasks } from './dshRailTasks';

function makeRail(): { rail: DshRailTasks; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'dsh-rail-test',
    engine: 'dsh',
    emit: (e) => events.push(e),
  });
  return { rail: new DshRailTasks((f) => kernel.ingest(f)), events };
}

const upserts = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> => e.type === 'background.task.upsert',
  );
const settles = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.settled' }> => e.type === 'background.task.settled',
  );
const resets = (events: EngineEvent[]) => events.filter((e) => e.type === 'background.task.reset');
const statuses = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status',
  );

describe('DshRailTasks 纯镜像', () => {
  it('workflow run：start 出 upsert（kind workflow、标题取 run.name），end 出 settled', () => {
    const { rail, events } = makeRail();
    rail.workflowStart('R1', 'mock-net-hardening-critique');
    expect(upserts(events).map((e) => e.task)).toMatchObject([
      {
        id: 'dsh:run:R1',
        engine: 'dsh',
        kind: 'workflow',
        status: 'running',
        title: 'mock-net-hardening-critique',
        cancellable: false,
        tracking: 'live',
        source: 'engine',
      },
    ]);

    // 重复 run-start 不重复上报（重连补投不得造第二条）
    rail.workflowStart('R1', 'mock-net-hardening-critique');
    expect(upserts(events)).toHaveLength(1);

    rail.workflowEnd('R1', 'completed');
    expect(settles(events).map((e) => [e.taskId, e.status])).toEqual([['dsh:run:R1', 'completed']]);
  });

  it('后台子代理/作业：kind subagent；未知 id 的结算不凭空补一条', () => {
    const { rail, events } = makeRail();
    rail.subagentStart('child-1', '审核改动');
    rail.subagentEnd('child-1');
    expect(upserts(events)[0]?.task).toMatchObject({ id: 'dsh:agent:child-1', kind: 'subagent', title: '审核改动' });
    expect(settles(events).map((e) => e.taskId)).toEqual(['dsh:agent:child-1']);

    // 从未入账的 job 终态：计数侧由账本空转，明细侧同样不得出帧。
    rail.subagentEnd('job-ghost');
    expect(settles(events)).toHaveLength(1);
  });

  it('标题缺失时回落 id（绝不空标题）；reset 只在有在途明细时发帧', () => {
    const { rail, events } = makeRail();
    rail.reset();
    expect(resets(events)).toHaveLength(0);

    rail.workflowStart('R2', '   ');
    expect(upserts(events)[0]?.task.title).toBe('R2');

    rail.reset();
    expect(resets(events)).toHaveLength(1);
    // reset 后迟到的终态不再结算
    rail.workflowEnd('R2', 'completed');
    expect(settles(events)).toHaveLength(0);
  });

  it('clear 静默（dispose 期不广播）', () => {
    const { rail, events } = makeRail();
    rail.subagentStart('child-2', 't');
    const before = events.length;
    rail.clear();
    expect(events).toHaveLength(before);
  });
});

describe('DshSubagentBackground：明细与计数同批（契约 506）', () => {
  function makeSubagentBackground(): { sub: DshSubagentBackground; rail: DshRailTasks; events: EngineEvent[] } {
    const events: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'dsh-sub-bg-test',
      engine: 'dsh',
      emit: (e) => events.push(e),
    });
    const bg = new BackgroundLedger(
      { emit: (s) => kernel.ingest({ kind: 'background.status', ...s }) },
      { pendingChannel: false },
    );
    const rail = new DshRailTasks((f) => kernel.ingest(f));
    return { sub: new DshSubagentBackground(bg, rail), rail, events };
  }

  it('register/settle：计数与明细逐帧对齐', () => {
    const { sub, events } = makeSubagentBackground();
    sub.register('child-9', '后台子代理');
    expect(statuses(events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    expect(upserts(events)[0]?.task).toMatchObject({ id: 'dsh:agent:child-9', kind: 'subagent' });

    sub.settle('child-9');
    expect(statuses(events).map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
    ]);
    expect(settles(events).map((e) => e.taskId)).toEqual(['dsh:agent:child-9']);
  });

  it('job 通知结算同样出明细终态；rollback 同批清空（reset 两侧都有）', () => {
    const { sub, events } = makeSubagentBackground();
    sub.register('child-job', '作业');
    sub.settleJobNotice('background job child-job (pid 1)');
    expect(settles(events).map((e) => e.taskId)).toEqual(['dsh:agent:child-job']);

    sub.register('child-rollback', '回滚');
    sub.rollback();
    expect(statuses(events).at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(resets(events)).toHaveLength(1);
  });

  it('dispose：明细静默清空，不补发 reset（不污染下一代会话）', () => {
    const { sub, events } = makeSubagentBackground();
    sub.register('child-dispose', '退出');
    const before = events.length;
    sub.dispose();
    expect(events).toHaveLength(before);
  });
});
