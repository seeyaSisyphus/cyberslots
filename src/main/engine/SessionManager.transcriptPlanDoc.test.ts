/**
 * `transcript()` 的计划文档通道回归锚点 —— 赛马产物交接取的是「本回合助手
 * 正文」，而 codex / claude / opencode 在计划模式下的**方案全文走 plan.document
 * 专属通道，不经 text.delta**（原生 Plan item / ExitPlanMode / plan_exit）。
 *
 * 2026-09-25 实测事故：codex 选手交出 3895 字方案、turn_end=end_turn、usage
 * 正常，但 trackTurnText 只认 text.delta，turnText 恒为空 → transcript 交付出
 * 空串 → 赛马报「选手 A 未产出内容（回合异常）」（点重试后复现第二次）。
 *
 * 不启动 Electron，直接驱动私有 trackTurnText（同 transcriptDebris 测试风格）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-plandoc-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ notifications: {}, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

/** 直灌引擎事件（trackTurnText 是私有方法，测试经 unknown 断言驱动真实路径）。 */
function feed(sm: SessionManager, id: string, ...events: EngineEvent[]): void {
  const priv = sm as unknown as { trackTurnText: (sessionId: string, event: EngineEvent) => void };
  for (const e of events) priv.trackTurnText(id, e);
}

const PLAN = '# 移动端定位修复方案\n\n## 结论（单一主张）\n引入「定位事务 / jump lock」。';

/** 本场事故的事件序列：turn.started → thinking → 工具 → 原生 Plan item。 */
function codexPlanTurn(id: string, plan = PLAN): EngineEvent[] {
  return [
    { type: 'turn.started', turnId: 1 } as EngineEvent,
    { type: 'thinking.delta', turnId: 1, text: '先读代码…' } as EngineEvent,
    {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't1',
      title: 'rg scrollIntoView',
      toolKind: 'other',
      status: 'in_progress',
    } as EngineEvent,
    { type: 'plan.document', turnId: 1, text: plan } as EngineEvent,
  ];
}

describe('SessionManager.transcript 计划文档通道', () => {
  it('回合只有 thinking+工具+plan.document（无 text.delta）→ 交出计划全文，不再空串', () => {
    const sm = makeSM();
    feed(sm, 's1', ...codexPlanTurn('s1'));
    expect(sm.transcript('s1')).toBe(PLAN);
  });

  it('计划后另有正文（提交计划后的一句寒暄/收尾）→ 仍以计划全文为准，不拼接', () => {
    const sm = makeSM();
    feed(
      sm,
      's2',
      ...codexPlanTurn('s2'),
      { type: 'text.delta', turnId: 1, text: '已完成。' } as EngineEvent,
    );
    // 计划是引擎声明的权威全文（item/plan/delta 拼接 ≠ 完成态）→ 整体采用；
    // 拼接会得到「…jump lock」。已完成。」这份不存在的文档。
    expect(sm.transcript('s2')).toBe(PLAN);

    const sm2 = makeSM();
    const long = '## 收尾长文\n' + '补充说明。'.repeat(30);
    feed(
      sm2,
      's2b',
      ...codexPlanTurn('s2b'),
      { type: 'text.delta', turnId: 1, text: long } as EngineEvent,
    );
    // 收尾段再长也不夺权：有计划文档就是计划文档。
    expect(sm2.transcript('s2b')).toBe(PLAN);
  });

  it('同回合重出计划 → 取最新全文（覆盖，与 collapsePlanDocsPerTurn 单卡口径一致）', () => {
    const sm = makeSM();
    const second = '# 第二版方案\n\n- 改走 rAF 校验';
    feed(
      sm,
      's3',
      ...codexPlanTurn('s3'),
      { type: 'plan.document', turnId: 1, text: second } as EngineEvent,
    );
    expect(sm.transcript('s3')).toBe(second);
  });

  it('上回合正文产物不被「只有 plan.document 的新回合」污染（懒重置仍生效）', () => {
    const sm = makeSM();
    feed(sm, 's4', { type: 'turn.started', turnId: 1 } as EngineEvent, {
      type: 'text.delta',
      turnId: 1,
      text: '上一回合的方案正文',
    } as EngineEvent);
    feed(sm, 's4', { type: 'turn.started', turnId: 2 } as EngineEvent);
    // 本回合尚无产出：transcript 仍应是上回合产物（未被空回合摧毁）。
    expect(sm.transcript('s4')).toBe('上一回合的方案正文');
    feed(sm, 's4', { type: 'plan.document', turnId: 2, text: PLAN } as EngineEvent);
    expect(sm.transcript('s4')).toBe(PLAN);
  });

  it('上回合的计划文档不被新回合继承（工具先行也一样清）', () => {
    const sm = makeSM();
    feed(sm, 's6', ...codexPlanTurn('s6'));
    expect(sm.transcript('s6')).toBe(PLAN);
    // 新回合工具先行 → 懒重置清掉上回合计划；本回合无产出时交付出空串
    // （宁可为空被赛马判「未产出」等重试，也不能把上回合方案冒充本回合产物）。
    feed(
      sm,
      's6',
      { type: 'turn.started', turnId: 2 } as EngineEvent,
      {
        type: 'tool.upsert',
        turnId: 2,
        toolCallId: 't2',
        title: 'rg foo',
        toolKind: 'other',
        status: 'in_progress',
      } as EngineEvent,
    );
    expect(sm.transcript('s6')).toBe('');
  });

  it('引擎记账信封形态的计划文档仍被 usable 过滤（不把记账当产物交出）', () => {
    const sm = makeSM();
    const envelope = '<analysis>\n记账\n</analysis>\n\n<summary>\n1. 摘要\n</summary>';
    feed(sm, 's5', ...codexPlanTurn('s5', envelope));
    expect(sm.transcript('s5')).toBe('');
  });

  it('计划之后工具启动：计划不被顶掉（fallback 只从正文流暂存）', () => {
    const sm = makeSM();
    feed(
      sm,
      's7',
      ...codexPlanTurn('s7'),
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 't2',
        title: 'rg verify',
        toolKind: 'other',
        status: 'in_progress',
      } as EngineEvent,
    );
    expect(sm.transcript('s7')).toBe(PLAN);
  });

  /**
   * 迟到 flush 边界（慢热引擎的收尾 flush 可能晚于交卷判定 —— 见
   * RaceOrchestrator 空产物宽限复读的注释）：回合已收尾后到达的正文**片段**
   * 不得把已交卷的计划清成空/残片，否则又回到「方案交卷了、赛马报未产出」。
   */
  it('回合收尾后迟到的正文片段：不摧毁已交卷的计划文档', () => {
    const sm = makeSM();
    feed(sm, 's8', ...codexPlanTurn('s8'), { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } as EngineEvent);
    expect(sm.transcript('s8')).toBe(PLAN);
    // 交卷判定后的迟到 flush（无 turn.started 的裸正文帧）。
    feed(sm, 's8', { type: 'text.delta', turnId: 1, text: '已完成。' } as EngineEvent);
    expect(sm.transcript('s8')).toBe(PLAN);
  });

  it('正常新回合（turn.started 先到）：上回合计划被全清，不冒充本回合产物', () => {
    const sm = makeSM();
    feed(sm, 's9', ...codexPlanTurn('s9'), { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } as EngineEvent);
    expect(sm.transcript('s9')).toBe(PLAN);
    // 新回合：turn.started → 正文（delta-first 变体，与 tool-first 的 s6 成对）。
    feed(
      sm,
      's9',
      { type: 'turn.started', turnId: 2 } as EngineEvent,
      { type: 'text.delta', turnId: 2, text: '本回合的新正文' } as EngineEvent,
    );
    expect(sm.transcript('s9')).toBe('本回合的新正文');
  });
});
