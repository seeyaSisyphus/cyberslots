// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// sendRaceResult —— 交付态翻案必须走**主进程权威**（2026-09-30 用户报障
// 「人工放行后顶部赛马卡还显示未交付」）。
//
// 旧实现在渲染层视图里找同 raceId 的卡就地替换：视图对了、落库仍是旧态，
// 渲染层一重启就水合回「未交付」。本用例锚定三条红线：
//  1. 判据不看视图水合与否 —— 主进程说有卡就翻案、没有才首次落库；
//  2. 宿主忙碌守卫只守「首次交付」（真会向引擎注入 prompt 的那条路）；
//  3. 视图内绝不自行改写 text（那会让 digest 与磁盘分叉，下一轮对账把卡翻回旧态）。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { messagesDigest } from '@shared/messageOps';
import { buildRaceResultReport } from '@shared/raceResultReport';
import type { UnifiedMessage } from '@shared/types';

import { useChatStore, applyRaceResultPatched } from './chatStore';

const SID = 'host-1';

const RESULT = {
  raceId: 'race-1',
  prompt: '把闪烁修掉',
  finalPlan: '# 方案\n步骤一',
  version: 1,
  delivered: true,
  overridden: true,
  auditPassed: false,
  repairRound: 3,
};

/** 宿主忙碌态（守卫判据）。 */
function setHostStatus(status: 'idle' | 'running' | 'awaiting'): void {
  useChatStore.setState({ sessions: [{ id: SID, status } as never] });
}

let patchCalls: { sessionId: string; raceId: string }[];
let promptCalls: unknown[];
let appendNoteCalls: string[];
let patchReturns: boolean;

beforeEach(() => {
  patchCalls = [];
  promptCalls = [];
  appendNoteCalls = [];
  patchReturns = false;
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionRaceResultPatch: vi.fn(async (req: { sessionId: string; raceId: string }) => {
      patchCalls.push({ sessionId: req.sessionId, raceId: req.raceId });
      return patchReturns;
    }),
    sessionPrompt: vi.fn(async (req: unknown) => {
      promptCalls.push(req);
    }),
    sessionAppendNote: vi.fn(async (_s: string, text: string) => {
      appendNoteCalls.push(text);
    }),
    sessionMessagesGet: async () => [],
  };
  useChatStore.setState({
    ui: { [SID]: { messages: [], hydrated: true } as never },
    sessions: [{ id: SID, status: 'idle' } as never],
    sending: {},
    settings: { language: 'zh' } as never,
  });
});

describe('sendRaceResult：主进程权威翻案', () => {
  it('★ 主进程有卡（patched=true）⇒ 不改视图、不发 prompt、恰好一条公告', async () => {
    patchReturns = true;
    await useChatStore.getState().sendRaceResult(SID, RESULT);
    expect(patchCalls).toEqual([{ sessionId: SID, raceId: 'race-1' }]);
    expect(promptCalls).toHaveLength(0);
    // 视图未被自行改写（翻案由回声 handler 落，此处不该凭空插卡）。
    expect(useChatStore.getState().ui[SID]?.messages ?? []).toHaveLength(0);
    expect(appendNoteCalls).toHaveLength(1);
    expect(appendNoteCalls[0]).toContain('人工放行');
  });

  it('★ 视图冷（未水合）也走同一判据 —— 主进程有卡即翻案，不再落第二张', async () => {
    patchReturns = true;
    // 视图冷：hydrated=false 且没有消息（旧实现正是据此误走 append 路径）。
    useChatStore.setState({ ui: { [SID]: { messages: [], hydrated: false } as never } });
    await useChatStore.getState().sendRaceResult(SID, RESULT);
    expect(promptCalls).toHaveLength(0);
    expect(useChatStore.getState().ui[SID]?.messages ?? []).toHaveLength(0);
  });

  it('主进程无卡（patched=false）⇒ 首次交付：append 乐观气泡 + 发一次 prompt', async () => {
    patchReturns = false;
    await useChatStore.getState().sendRaceResult(SID, RESULT);
    expect(promptCalls).toHaveLength(1);
    const msgs = useChatStore.getState().ui[SID]?.messages ?? [];
    expect(msgs).toHaveLength(1);
    const card = msgs[0] as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(card.raceResult?.raceId).toBe('race-1');
    // 首次交付的正文由共享真源构造（与落库同源）。
    expect(card.text).toBe(buildRaceResultReport({ ...RESULT }, 'zh'));
  });

  it('★ 宿主 running + 首次交付 ⇒ 仍抛 AUTOMATED_PROMPT_BLOCKED（守卫守的是真会注入 prompt 的路）', async () => {
    patchReturns = false;
    setHostStatus('running');
    await expect(useChatStore.getState().sendRaceResult(SID, RESULT)).rejects.toThrow(/AUTOMATED_PROMPT_BLOCKED/);
    expect(promptCalls).toHaveLength(0);
  });

  it('★ 宿主 running + 已有卡 ⇒ 翻案成功且不抛（元数据直写不需要会话空闲）', async () => {
    patchReturns = true;
    setHostStatus('running');
    await expect(useChatStore.getState().sendRaceResult(SID, RESULT)).resolves.toBeUndefined();
    expect(patchCalls).toHaveLength(1);
    expect(appendNoteCalls).toHaveLength(1);
  });

  it('★ digest 稳定性：翻案后视图的 text 长度不得与落库分叉', async () => {
    // 翻案路径（patched=true）根本不碰视图 text —— 视图若自己重写 text，
    // messagesDigest（含 text.length）会与磁盘不一致，下一轮 turn.ended
    // 对账即强制重水合、把卡片翻回旧态。
    const staleCard: UnifiedMessage = {
      kind: 'user',
      id: 'card-1',
      turnId: 1,
      createdAt: 1,
      text: '【执行结果】审计未通过 · 修复 3 轮 · 未交付',
      raceResult: { ...RESULT, delivered: false, overridden: undefined },
    };
    useChatStore.setState({ ui: { [SID]: { messages: [staleCard], hydrated: true } as never } });
    const digestBefore = messagesDigest(useChatStore.getState().ui[SID]!.messages);
    patchReturns = true;
    await useChatStore.getState().sendRaceResult(SID, RESULT);
    expect(messagesDigest(useChatStore.getState().ui[SID]!.messages)).toBe(digestBefore);
  });

  it('翻案 IPC 抛错 ⇒ 退化为首次交付路径（不阻断交付）', async () => {
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...(window as unknown as { cyberslots: Record<string, unknown> }).cyberslots,
      sessionRaceResultPatch: vi.fn(async () => {
        throw new Error('ipc down');
      }),
    };
    patchReturns = false;
    await expect(useChatStore.getState().sendRaceResult(SID, RESULT)).resolves.toBeUndefined();
    expect(promptCalls).toHaveLength(1);
  });
});

describe('applyRaceResultPatched（主进程翻案回声）', () => {
  const card = (id: string, text: string): UnifiedMessage => ({
    kind: 'user',
    id,
    turnId: 1,
    createdAt: 1,
    text,
    raceResult: { ...RESULT, delivered: false, overridden: undefined },
  });
  const patched = (id: string): UnifiedMessage => ({
    kind: 'user',
    id,
    turnId: 1,
    createdAt: 1,
    text: '【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）',
    raceResult: { ...RESULT },
  });
  const set = useChatStore.setState.bind(useChatStore) as unknown as Parameters<typeof applyRaceResultPatched>[0];
  const get = useChatStore.getState as unknown as Parameters<typeof applyRaceResultPatched>[1];

  it('★ 按 id 原位替换为权威版本（视图不再停留在旧交付态）', () => {
    useChatStore.setState({ ui: { [SID]: { messages: [card('c1', '旧正文')], hydrated: true } as never } });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('c1') });
    const msgs = get().ui[SID]!.messages as Extract<UnifiedMessage, { kind: 'user' }>[];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toContain('已交付（人工放行）');
    expect(msgs[0]!.raceResult?.delivered).toBe(true);
  });

  it('★ 按 removedIds 删除被去重的旧卡', () => {
    useChatStore.setState({
      ui: { [SID]: { messages: [card('old-1', '旧卡'), patched('new-1')], hydrated: true } as never },
    });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('new-1'), removedIds: ['old-1'] });
    const ids = (get().ui[SID]!.messages as UnifiedMessage[]).map((m) => m.id);
    expect(ids).toEqual(['new-1']);
  });

  it('★ 未水合视图是 no-op（交给后续水合带上权威版本）', () => {
    useChatStore.setState({ ui: { [SID]: { messages: [], hydrated: false } as never } });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('c1') });
    expect(get().ui[SID]!.messages).toHaveLength(0);
  });

  it('视图里既无目标卡也无待删卡 ⇒ 不动（不凭空插卡）', () => {
    useChatStore.setState({ ui: { [SID]: { messages: [], hydrated: true } as never } });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('c1') });
    expect(get().ui[SID]!.messages).toHaveLength(0);
  });
});
