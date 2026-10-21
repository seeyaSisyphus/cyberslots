/**
 * planDoc utils 单测：collapsePlanDocsPerTurn —— 同回合只保留最新一张
 * 计划文档卡（Plan 模式下草案与正式方案并存时，旧草案降级为普通正文）。
 */

import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { collapsePlanDocsPerTurn, planStreamsAsText } from '@shared/messageFold';

let seq = 0;
function textMsg(turnId: number, text: string, planDoc = false): UnifiedMessage {
  seq += 1;
  return { kind: 'text', id: `t${seq}`, turnId, text, streaming: false, createdAt: seq, planDoc };
}

describe('collapsePlanDocsPerTurn', () => {
  it('同回合草案 + 新正式方案：旧 planDoc 降级，只保留最新一张', () => {
    const draft = textMsg(1, '# Draft plan\nEnglish draft', true);
    const tool = { kind: 'tool_call', id: 'tc1', turnId: 1, toolCallId: 'c1', title: 'read', toolKind: 'read', toolName: 'read', status: 'completed', createdAt: 1 } as const;
    const finalPlan = textMsg(1, '# 正式方案\n中文计划', true);
    const { messages, demotedIds } = collapsePlanDocsPerTurn([draft, tool, finalPlan], 1);
    expect(demotedIds).toEqual([draft.id]);
    const first = messages.find((m) => m.id === draft.id);
    expect(first?.kind === 'text' && first.planDoc).toBe(false);
    const last = messages[messages.length - 1];
    expect(last?.kind === 'text' && last.planDoc).toBe(true);
    expect(messages.filter((m) => m.kind === 'text' && m.planDoc)).toHaveLength(1);
  });

  it('只有一张 planDoc：不动', () => {
    const plan = textMsg(1, '# 计划', true);
    const { messages, demotedIds } = collapsePlanDocsPerTurn([plan], 1);
    expect(demotedIds).toEqual([]);
    expect(messages).toEqual([plan]);
  });

  it('最后一条不是 planDoc：不动', () => {
    const draft = textMsg(1, '# Draft', true);
    const note = textMsg(1, '普通陈述');
    const { messages, demotedIds } = collapsePlanDocsPerTurn([draft, note], 1);
    expect(demotedIds).toEqual([]);
    expect(messages).toEqual([draft, note]);
  });

  it('其它回合的旧 planDoc 不受影响', () => {
    const prevPlan = textMsg(0, '# 旧计划', true);
    const plan = textMsg(1, '# 新计划', true);
    const { messages, demotedIds } = collapsePlanDocsPerTurn([prevPlan, plan], 1);
    expect(demotedIds).toEqual([]);
    expect(messages).toEqual([prevPlan, plan]);
  });

  it('同回合多条旧 planDoc 全部降级', () => {
    const a = textMsg(1, '# A', true);
    const b = textMsg(1, '# B', true);
    const c = textMsg(1, '# C', true);
    const { messages, demotedIds } = collapsePlanDocsPerTurn([a, b, c], 1);
    expect(demotedIds).toEqual([a.id, b.id]);
    expect(messages.filter((m) => m.kind === 'text' && m.planDoc)).toHaveLength(1);
  });
});

describe('planStreamsAsText', () => {
  it('kimi / claude / omp-rpc / codex 有专属计划通道（计划文件+评审或原生 Plan item），正文流不做 planDoc 提升', () => {
    expect(planStreamsAsText('kimi')).toBe(false);
    expect(planStreamsAsText('claude')).toBe(false);
    expect(planStreamsAsText('omp-rpc')).toBe(false);
    // codex 已接原生协作 Plan 模式（collaborationMode → <proposed_plan> → Plan item → plan.document），
    // 普通长正文（无 <proposed_plan>）不得再被启发式提升为计划卡。
    expect(planStreamsAsText('codex')).toBe(false);
  });

  it('★ opencode 无专属通道（v2 移除待办面）→ 必须靠正文兜底才有计划卡', () => {
    // 2026-10-01 修正：本表曾把 opencode 记为 false（沿 v1 印象「有专属计划通道」），
    // 而 v2 移除了待办面（todowrite 进 REMOVED_TOOLS、无 todo.updated 事件族），
    // 适配器既不发 plan.update 也不发 plan.document。若此处为 false，计划模式就同时
    // 失去「专属通道」与「正文兜底」——真机实测（2088 字方案流式产出）确认过：
    // 提升为 true 后折叠出 1 张计划卡，为 false 时 0 张。
    expect(planStreamsAsText('opencode')).toBe(true);
  });

  it('antigravity（冻结未核查）与未知引擎保持原行为，仍需提升', () => {
    expect(planStreamsAsText('antigravity')).toBe(true); // 未核查，保持原行为
    expect(planStreamsAsText(undefined)).toBe(true);
  });
});
