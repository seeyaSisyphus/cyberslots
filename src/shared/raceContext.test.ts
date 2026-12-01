import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from './types';
import {
  buildRaceContextRecipe,
  buildRaceContextSnapshot,
  parseRaceContextRecipe,
  rebindRaceContextSnapshot,
  sliceInheritedHistory,
} from './raceContext';
import type { RaceSeedItem } from './raceSeed';

const user = (id: string, text: string, turnId: number): UnifiedMessage => ({ kind: 'user', id, text, turnId, createdAt: turnId });
const text = (id: string, body: string, turnId: number): UnifiedMessage => ({ kind: 'text', id, text: body, turnId, streaming: false, createdAt: turnId + 0.1 });

describe('raceContext · 配方与冻结快照', () => {
  it('从编辑器状态保留勾选、编辑与单轮助手排除，拒绝不可信配方', () => {
    const items: RaceSeedItem[] = [
      { id: 'u1', text: 'edited', kind: 'normal', checked: true, textEdited: true, assistantText: 'analysis', includeAssistant: false },
      { id: 'u2', text: 'skip', kind: 'normal', checked: false, textEdited: true },
    ];
    const recipe = buildRaceContextRecipe(items, true, 'conversation');
    expect(recipe).toEqual({ version: 1, mode: 'conversation', includedIds: ['u1'], stripAssistantIds: ['u1'], editedTexts: { u1: 'edited' } });
    expect(parseRaceContextRecipe(JSON.parse(JSON.stringify(recipe)))).toEqual(recipe);
    expect(parseRaceContextRecipe({ ...recipe, includedIds: [''] })).toBeUndefined();
    expect(parseRaceContextRecipe({ ...recipe, editedTexts: { u1: 1 } })).toBeUndefined();
    expect(buildRaceContextRecipe(items, false, 'conversation').mode).toBe('none');
    const many = { version: 1 as const, mode: 'user-only' as const, includedIds: Array.from({ length: 600 }, (_, i) => `u${i}`) };
    expect(parseRaceContextRecipe(many)).toEqual(many);
  });

  it('只保留选择轮次的真实消息，剥离助手时连同工具轨迹与回合边界排除，且过滤内部记账', () => {
    const host: UnifiedMessage[] = [
      user('u1', 'original', 1),
      text('a1', 'analysis', 1),
      { kind: 'tool_call', id: 't1', turnId: 1, toolCallId: 'c1', title: 'Read a.ts', toolKind: 'read', status: 'completed', createdAt: 1.2 },
      { kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end_turn', createdAt: 1.3 },
      user('u2', 'second', 2),
      text('a2', '<analysis>internal</analysis><summary>compact</summary>', 2),
      text('a3', 'second analysis', 2),
    ];
    const snapshot = buildRaceContextSnapshot(host, {
      version: 1, mode: 'conversation', includedIds: ['u1', 'u2'], stripAssistantIds: ['u1'], editedTexts: { u1: 'edited' },
    }, 'race-1', 100);
    expect(snapshot?.turns).toBe(2);
    expect(snapshot?.messages.map((m) => m.id)).toEqual(['u1', 'u2', 'a3']);
    expect(snapshot?.messages[0]).toMatchObject({ text: 'edited' });
    expect(snapshot?.seedCount).toBe(snapshot?.messages.length);
    expect(buildRaceContextSnapshot(host, { version: 1, mode: 'conversation', includedIds: [] }, 'r')).toBeNull();
  });

  it('保留工具、计划、提问回答、权限与系统事实及正常 idle 边界，排除 thinking / 失败 turn_end', () => {
    const host: UnifiedMessage[] = [
      user('u1', 'q', 1),
      { kind: 'thinking', id: 'th', turnId: 1, text: 'private', streaming: false, createdAt: 1.1 },
      { kind: 'text', id: 'compact-text', turnId: 1, text: '已压缩上下文：1k → 0.5k tokens · 释放 0.5k', streaming: false, createdAt: 1.15 },
      { kind: 'tool_call', id: 'tool', turnId: 1, toolCallId: 'call', title: 'Read a.ts', toolKind: 'read', status: 'completed', createdAt: 1.2 },
      { kind: 'plan', id: 'old-plan', turnId: 1, entries: [], createdAt: 1.25 },
      { kind: 'plan', id: 'plan', turnId: 1, entries: [], createdAt: 1.3 },
      { kind: 'plan', id: 'session-plan', turnId: 0, entries: [], sessionLevel: true, createdAt: 1.31 },
      { kind: 'ask_user', id: 'ask', turnId: 1, requestId: 'ask', question: '选哪个？', options: [], answeredNote: '保留约束', createdAt: 1.35 },
      { kind: 'permission', id: 'perm', turnId: 1, requestId: 'perm', title: '读取文件', options: [], answeredOptionId: 'allow', createdAt: 1.36 },
      { kind: 'error', id: 'err', turnId: 1, message: '一次真实错误', createdAt: 1.37 },
      { kind: 'system', id: 'sys', turnId: 1, text: '⇄ 已切换引擎', createdAt: 1.38 },
      { kind: 'turn_end', id: 'end', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 999, outputTokens: 888 }, modelId: 'host-model', createdAt: 1.4 },
      { kind: 'turn_end', id: 'bad-end', turnId: 1, stopReason: 'error', createdAt: 1.5 },
    ];
    const snapshot = buildRaceContextSnapshot(host, { version: 1, mode: 'conversation', includedIds: ['u1'] }, 'r')!;
    expect(snapshot.messages.map((m) => m.id)).toEqual(['u1', 'tool', 'plan', 'ask', 'perm', 'err', 'sys', 'end']);
    expect(snapshot.messages.at(-1)).not.toHaveProperty('usage');
    expect(snapshot.messages.at(-1)).not.toHaveProperty('modelId');
  });

  it('计划按选中轮次保留，不被未选轮次的更新计划顶掉', () => {
    const host: UnifiedMessage[] = [
      user('u1', 'first', 1),
      { kind: 'plan', id: 'p1', turnId: 1, entries: [], createdAt: 1.1 },
      text('a1', 'first answer', 1),
      user('u2', 'second', 2),
      { kind: 'plan', id: 'p2', turnId: 2, entries: [], createdAt: 2.1 },
    ];
    const snapshot = buildRaceContextSnapshot(host, { version: 1, mode: 'conversation', includedIds: ['u1'] }, 'r')!;
    expect(snapshot.messages.map((m) => m.id)).toEqual(['u1', 'p1', 'a1']);
  });

  it('历史赛马卡转为助手上下文并如实标注人工放行', () => {
    const raceMessage = user('u1', 'full host report', 1) as Extract<UnifiedMessage, { kind: 'user' }>;
    raceMessage.raceResult = { raceId: 'old', prompt: 'old task', finalPlan: 'PLAN', version: 2, delivered: true, overridden: true, auditPassed: false, repairRound: 1 };
    const host: UnifiedMessage[] = [raceMessage];
    const snapshot = buildRaceContextSnapshot(host, { version: 1, mode: 'conversation', includedIds: ['u1'] }, 'r')!;
    expect(snapshot.messages[0]).toMatchObject({ kind: 'user', text: 'old task' });
    expect(snapshot.messages[1]).toMatchObject({ kind: 'text', text: expect.stringContaining('审计未通过 · 人工放行') });
    expect(snapshot.messages[0]).not.toHaveProperty('raceResult');
  });

  it('历史赛马卡区分已交付与未交付', () => {
    for (const delivered of [true, false]) {
      const message = user(`u-${delivered}`, 'report', 1) as Extract<UnifiedMessage, { kind: 'user' }>;
      message.raceResult = { raceId: 'old', prompt: 'task', finalPlan: 'PLAN', version: 1, delivered, auditPassed: delivered, repairRound: 0 };
      const snapshot = buildRaceContextSnapshot([message], { version: 1, mode: 'conversation', includedIds: [message.id] }, 'r')!;
      const assistant = snapshot.messages[1]!;
      expect(assistant.kind).toBe('text');
      if (assistant.kind === 'text') expect(assistant.text).toContain(delivered ? '已交付' : '未交付，仅作历史见');
    }
  });

  it('纯图片用户轮次不丢失，且保留正 turnId 供用量归属', () => {
    const image = { ...user('img', '', 7), attachments: ['shot.png'] };
    const snapshot = buildRaceContextSnapshot([image], { version: 1, mode: 'conversation', includedIds: ['img'] }, 'r')!;
    expect(snapshot.messages).toHaveLength(1);
    expect(snapshot.messages[0]).toMatchObject({ kind: 'user', attachments: ['shot.png'], turnId: 7 });
    expect(rebindRaceContextSnapshot(snapshot, 'new').messages[0]?.turnId).toBe(7);
  });

  it('重绑角色保留宿主正 turnId，继承切片覆盖空、部分与越界', () => {
    const snapshot = buildRaceContextSnapshot([user('u', 'q', 1), text('a', 'a', 1)], { version: 1, mode: 'conversation', includedIds: ['u'] }, 'r')!;
    const rebound = rebindRaceContextSnapshot(snapshot, 'new-race');
    expect(rebound.raceId).toBe('new-race');
    expect(rebound.messages.every((m) => m.turnId === 1)).toBe(true);
    expect(snapshot.messages.every((m) => m.turnId === 1)).toBe(true);
    expect(sliceInheritedHistory([1, 2, 3], 2)).toEqual([3]);
    expect(sliceInheritedHistory([1, 2], 9)).toEqual([]);
    expect(sliceInheritedHistory([1, 2])).toEqual([1, 2]);
  });

  it('历史赛马卡在 lang=en 下输出纯英文标题与状态描述', () => {
    const delivered = user('u-en-1', 'report', 1) as Extract<UnifiedMessage, { kind: 'user' }>;
    delivered.raceResult = { raceId: 'old', prompt: 'Fix auth timeout', finalPlan: 'PLAN BODY', version: 2, delivered: true, auditPassed: true, repairRound: 0 };
    const snapDelivered = buildRaceContextSnapshot([delivered], { version: 1, mode: 'conversation', includedIds: [delivered.id] }, 'r', 1, 'en')!;
    expect(snapDelivered.messages[1]).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('[Historical Race Plan v2 · Delivered]\nTask: Fix auth timeout'),
    });
    if (snapDelivered.messages[1]?.kind === 'text') {
      expect(snapDelivered.messages[1].text).not.toMatch(/[\u4e00-\u9fff]/);
    }

    const overridden = user('u-en-2', 'report', 2) as Extract<UnifiedMessage, { kind: 'user' }>;
    overridden.raceResult = { raceId: 'old2', prompt: 'Fix crash', finalPlan: 'PLAN 2', version: 3, delivered: true, overridden: true, auditPassed: false, repairRound: 1 };
    const snapOver = buildRaceContextSnapshot([overridden], { version: 1, mode: 'conversation', includedIds: [overridden.id] }, 'r', 2, 'en')!;
    expect(snapOver.messages[1]).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Audit failed · manually approved, historical reference only'),
    });
  });
});
