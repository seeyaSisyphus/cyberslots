/**
 * messageFold parity 锚点 —— 折叠是「事件 → 消息列表」的唯一真源
 *（主进程 messageStore 据此落盘），这里的每个分支都是行为契约。
 *
 * 确定性：ctx 注入 now/uuid，断言不依赖真实时钟与随机数。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent, PlanEntry, UnifiedMessage } from './types';
import { PLAN_MODE_SUPPORT } from './types';
import { ENGINE_CAPABILITIES } from './engineCapabilities';
import { collapsePlanDocsPerTurn, foldMessages, looksLikePlanDoc, planStreamsAsText, type FoldCtx } from './messageFold';
import { isKimiDuplicateEmptyTurnEnd } from './messageFoldHelpers';
import { applyOps, diffMessages } from './messageOps';

let seq = 0;
const uuid = () => `id-${++seq}`;
const NOW = 1_000_000;
const ctx = { now: () => NOW, uuid };

const text = (id: string, turnId: number, t: string, streaming = false): Extract<UnifiedMessage, { kind: 'text' }> =>
  ({ kind: 'text', id, turnId, text: t, streaming, createdAt: NOW });
const user = (id: string, turnId: number, t: string): UnifiedMessage =>
  ({ kind: 'user', id, turnId, text: t, createdAt: NOW }) as UnifiedMessage;
const plan = (id: string, turnId: number, entries: PlanEntry[]): UnifiedMessage =>
  ({ kind: 'plan', id, turnId, entries, createdAt: NOW }) as UnifiedMessage;
const tool = (id: string, turnId: number, toolCallId: string, status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'canceled', extra?: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>>): UnifiedMessage =>
  ({ kind: 'tool_call', id, turnId, toolCallId, title: toolCallId, toolKind: 'other', status, createdAt: NOW, ...extra }) as UnifiedMessage;
const err = (id: string, turnId: number, message: string): UnifiedMessage =>
  ({ kind: 'error', id, turnId, message, createdAt: NOW }) as UnifiedMessage;

const fold = (msgs: UnifiedMessage[], ev: EngineEvent, c?: Parameters<typeof foldMessages>[2]) => foldMessages(msgs, ev, c);

beforeEach(() => {
  seq = 0;
});

import { beforeEach } from 'vitest';

describe('foldMessages · 旧 foldMessage 分支', () => {
  it('turn.started：只回填当前 dispatchOwner 的气泡，自起/回放不得按末尾位置抢占', () => {
    const bubble = user('u1', -1, '你好');
    const unclaimed = fold([bubble], { type: 'turn.started', turnId: 7 }, ctx);
    expect((unclaimed[0] as { turnId: number }).turnId).toBe(-1);
    const owned = fold([bubble], { type: 'turn.started', turnId: 7 }, {
      ...ctx,
      dispatchOwner: { messageId: 'u1', origin: 'user' },
    });
    expect((owned[0] as { turnId: number }).turnId).toBe(7);
    const otherOwner = fold([bubble], { type: 'turn.started', turnId: 7 }, {
      ...ctx,
      dispatchOwner: { messageId: 'someone-else', origin: 'user' },
    });
    expect((otherOwner[0] as { turnId: number }).turnId).toBe(-1);

    const echo = user('u2', 0, '远程');
    const ownedEcho = fold([echo], { type: 'turn.started', turnId: 9 }, {
      ...ctx,
      dispatchOwner: { messageId: 'u2', origin: 'user' },
    });
    expect((ownedEcho[0] as { turnId: number }).turnId).toBe(9);
    const tail = text('t1', 3, '已有回答');
    const same = fold([user('u3', -1, '旧'), tail], { type: 'turn.started', turnId: 5 }, ctx);
    expect((same[0] as { turnId: number }).turnId).toBe(-1);
    const keep = fold([tail], { type: 'turn.started', turnId: 5 }, ctx);
    expect(keep[0]).toBe(tail);
  });

  it('turn.started：dispatchOwnerIds 一次认领多条边界气泡，不碰其它 turnId', () => {
    const messages = [user('u1', 0, '一'), user('u2', 0, '二'), user('u3', -1, '三'), user('u4', 4, '旧')];
    const out = fold(messages, { type: 'turn.started', turnId: 2 }, {
      ...ctx,
      dispatchOwnerIds: ['u1', 'u2', 'u3', 'missing'],
    });
    expect(out.map((message) => message.turnId)).toEqual([2, 2, 2, 4]);
    expect(messages.map((message) => message.turnId)).toEqual([0, 0, -1, 4]);
  });

  it('user.echo：追加用户气泡，messageId 优先于生成 id', () => {
    const out = fold([], { type: 'user.echo', turnId: 1, text: 'hi', messageId: 'mid-1' }, ctx);
    expect(out[0]).toMatchObject({ kind: 'user', id: 'mid-1', turnId: 1, text: 'hi' });
    const out2 = fold([], { type: 'user.echo', turnId: 1, text: 'hi', sentAsGoal: true }, ctx);
    expect(out2[0]).toMatchObject({ kind: 'user', id: 'id-1', sentAsGoal: true });
  });

  it('user.echo：同 id 幂等 —— 与 append 通道双到不落两条（幽灵双气泡根因）', () => {
    // 形态：announceUser（远程直发/cron/赛马，携带 messageId）先落，随后 prompt
    // 通道的 appendUserMessageFromPrompt 以**同一 id** 再落一次 —— 合法双通道。
    // 旧实现无条件追加 → 内存/磁盘真落两条同 id（视图侧被 tolerant put 按 id
    // 原位替换而看不出，快照写盘后下次水合即显形为「同一提问两个气泡」，
    // 且 undo 按 id 只截断到第一条、第二条永远清不掉）。
    const first = fold([], { type: 'user.echo', turnId: 1, text: '提问', messageId: 'dup-1' }, ctx);
    const again = fold(first, { type: 'user.echo', turnId: 1, text: '提问', messageId: 'dup-1' }, ctx);
    // 内容一致 → 引用原样返回（幂等零开销，不产出无意义 ops）。
    expect(again).toBe(first);
    expect(again.filter((m) => m.id === 'dup-1')).toHaveLength(1);
  });

  it('user.echo：同 id 但内容不同 → 原位替换（后到者为权威）', () => {
    const first = fold([], { type: 'user.echo', turnId: 1, text: '旧文本', messageId: 'dup-2' }, ctx);
    const second = fold(first, { type: 'user.echo', turnId: 1, text: '新文本', messageId: 'dup-2' }, ctx);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ id: 'dup-2', text: '新文本' });
    // 原位（不是追加）——前序引用不变，位置稳定。
    expect(second[0] === first[0]).toBe(false);
  });

  it('user.echo：透传 selections 且缺失时不覆盖已有 selections', () => {
    const sel = {
      id: 'rs-echo',
      kind: 'race_artifact' as const,
      raceId: 'r1',
      artifactKind: 'finalPlan' as const,
      title: '最终方案 v1',
      roleLabel: '裁判',
      text: '# ok',
    };
    const withSel = fold([], { type: 'user.echo', turnId: 1, text: '最终方案 v1 (裁判)(race:r1:finalPlan)', selections: [sel], messageId: 'm-sel' }, ctx);
    expect(withSel[0]).toMatchObject({ id: 'm-sel', selections: [sel] });
    const partialEcho = fold(withSel, { type: 'user.echo', turnId: 2, text: '最终方案 v1 (裁判)(race:r1:finalPlan)', messageId: 'm-sel' }, ctx);
    expect(partialEcho[0]).toMatchObject({ id: 'm-sel', turnId: 2, selections: [sel] });
    const dbg = { kind: 'console' as const, n: 2, url: 'http://localhost:5173' };
    const withDbg = fold([], { type: 'user.echo', turnId: 1, text: '', webDebugCard: dbg, messageId: 'm-dbg' }, ctx);
    expect(withDbg[0]).toMatchObject({ id: 'm-dbg', webDebugCard: dbg });
    const partialDbg = fold(withDbg, { type: 'user.echo', turnId: 2, text: '', messageId: 'm-dbg' }, ctx);
    expect(partialDbg[0]).toMatchObject({ id: 'm-dbg', turnId: 2, webDebugCard: dbg });
  });

  it('text.delta：同段续写（尾替换，前序引用不变）', () => {
    const head = text('h', 1, '前文');
    const s1 = fold([head], { type: 'text.delta', turnId: 1, text: '你' }, ctx);
    const s2 = fold(s1, { type: 'text.delta', turnId: 1, text: '好' }, ctx);
    expect(s2).toHaveLength(2);
    expect(s2[0]).toBe(head);
    expect((s2[1] as { text: string }).text).toBe('你好');
    expect((s2[1] as { streaming: boolean }).streaming).toBe(true);
  });

  it('text.delta：新段前给上一段流式收尾（streaming 归 false）', () => {
    const s1 = fold([], { type: 'thinking.delta', turnId: 1, text: '想' }, ctx);
    const s2 = fold(s1, { type: 'text.delta', turnId: 1, text: '答' }, ctx);
    expect(s2[0]).toMatchObject({ kind: 'thinking', streaming: false, durationMs: 0 });
    expect(s2[1]).toMatchObject({ kind: 'text', streaming: true, text: '答' });
  });

  it('text.delta：引擎 messageId 变化 → 强制切段（自动重试的半截正文不粘连）', () => {
    // omp 自动重试会换新 messageId：上一段必须收尾、新段另起，
    // 否则失败尝试的半截文本会和重试正文粘在同一段气泡里。
    let msgs = fold([], { type: 'text.delta', turnId: 1, text: '失败尝试', messageId: 'm1' }, ctx);
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '重试正文', messageId: 'm2' }, ctx);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ kind: 'text', text: '失败尝试', streaming: false, messageId: 'm1' });
    expect(msgs[1]).toMatchObject({ kind: 'text', text: '重试正文', streaming: true, messageId: 'm2' });

    // 同一 messageId 内继续追加仍是同一段（不产生碎块）。
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '续', messageId: 'm2' }, ctx);
    expect(msgs).toHaveLength(2);
    expect((msgs[1] as { text: string }).text).toBe('重试正文续');
    expect((msgs[1] as { messageId?: string }).messageId).toBe('m2');
  });

  it('thinking.delta：messageId 变化同样切段', () => {
    let msgs = fold([], { type: 'thinking.delta', turnId: 1, text: '旧思考', messageId: 't1' }, ctx);
    msgs = fold(msgs, { type: 'thinking.delta', turnId: 1, text: '新思考', messageId: 't2' }, ctx);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ kind: 'thinking', text: '旧思考', streaming: false });
    expect(msgs[1]).toMatchObject({ kind: 'thinking', text: '新思考', streaming: true, messageId: 't2' });
  });

  it('thinking.delta：空 delta 纯时长回填到本回合最近思考段', () => {
    let msgs = fold([], { type: 'thinking.delta', turnId: 1, text: '想' }, ctx);
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '答' }, ctx); // 思考段被收尾
    const out = fold(msgs, { type: 'thinking.delta', turnId: 1, text: '', durationMs: 3210 }, ctx);
    expect((out[0] as { durationMs?: number }).durationMs).toBe(3210);
    expect(out).toHaveLength(2); // 不新增段
  });

  it('text.delta：未应答提问卡前的迟到正文插到卡前（opencode 形态）', () => {
    let msgs = fold([], { type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true, title: '选哪个？', options: [] }, ctx);
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '提问前的正文' }, ctx);
    expect(msgs.map((m) => m.kind)).toEqual(['text', 'ask_user']);
    // 续写并入卡前同段（不生成碎块）
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '续' }, ctx);
    expect(msgs.map((m) => m.kind)).toEqual(['text', 'ask_user']);
    expect((msgs[0] as { text: string }).text).toBe('提问前的正文续');
  });

  it('tool.upsert：同 id 就地刷新不收尾流式段；新工具才 endStreaming', () => {
    let msgs = fold([], { type: 'text.delta', turnId: 1, text: '探索中' }, ctx);
    msgs = fold(msgs, { type: 'tool.upsert', turnId: 1, toolCallId: 'c1', title: 'Read', status: 'in_progress' }, ctx);
    expect((msgs[0] as { streaming: boolean }).streaming).toBe(false); // 新工具收尾上文
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '继续' }, ctx);
    const before = msgs[1];
    msgs = fold(msgs, { type: 'tool.upsert', turnId: 1, toolCallId: 'c1', status: 'completed' }, ctx);
    expect(msgs).toHaveLength(3);
    expect((msgs[2] as { streaming: boolean }).streaming).toBe(true); // 就地刷新不动尾部流式段
    expect(msgs[1]).not.toBe(before);
    expect(msgs[1]).toMatchObject({ status: 'completed', durationMs: 0 }); // 终态定格耗时
  });

  it('tool.upsert：taskPrompt 与 subagent.agentType 保活（增量帧不顶掉派发帧）', () => {
    let msgs = fold([], {
      type: 'tool.upsert', turnId: 1, toolCallId: 't1', toolName: 'task', status: 'in_progress',
      content: { taskPrompt: '任务书', subagent: { agentType: 'explore', model: 'm1' } },
    }, ctx);
    msgs = fold(msgs, {
      type: 'tool.upsert', turnId: 1, toolCallId: 't1',
      content: { progress: { line: 'doing', tail: ['a'], events: undefined, transcript: undefined } as never },
    }, ctx);
    const content = (msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content!;
    expect(content.taskPrompt).toBe('任务书');
    expect(content.subagent).toMatchObject({ agentType: 'explore', model: 'm1' });
    expect(content.progress?.line).toBe('doing');
  });

  it('tool.upsert：拆卡 runEpoch 变化时重置旧 run 的 transcript/text/进度/用量', () => {
    let msgs = fold([], {
      type: 'tool.upsert', turnId: 1, toolCallId: 'sc', toolName: 'task', status: 'in_progress',
      content: {
        taskPrompt: '任务书',
        subagent: { agentType: 'scout', runEpoch: 1, stats: { totalTokens: 10 }, model: 'm1' },
        progress: {
          line: 'old-line',
          tail: ['old'],
          transcript: [{ seq: 1, kind: 'text', text: 'old', ts: 1 }],
        },
      },
    }, ctx);
    msgs = fold(msgs, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'sc', status: 'in_progress',
      content: {
        text: 'new',
        subagent: { agentType: 'scout', runEpoch: 2 },
        progress: { line: 'new-line' },
      },
    }, ctx);
    const content = (msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content!;
    expect(content.subagent?.runEpoch).toBe(2);
    // 旧 run 的用量/模型不得保活到新 run。
    expect(content.subagent?.stats).toBeUndefined();
    expect(content.subagent?.model).toBeUndefined();
    expect(content.progress?.line).toBe('new-line');
    expect(content.progress?.transcript).toEqual([]);
    expect(content.progress?.tail).toEqual([]);
    // 新帧自带 text → 保留新正文（不被 epoch 清理误擦）。
    expect(content.text).toBe('new');
    expect(content.taskPrompt).toBe('任务书');
  });

  it('tool.upsert：runEpoch 变化但本帧无 progress 也强制 reset 旧转录', () => {
    let msgs = fold([], {
      type: 'tool.upsert', turnId: 1, toolCallId: 'sc2', toolName: 'task', status: 'in_progress',
      content: {
        subagent: { agentType: 'scout', runEpoch: 1 },
        progress: { line: 'old', transcript: [{ seq: 1, kind: 'text', text: 'old', ts: 1 }] },
      },
    }, ctx);
    msgs = fold(msgs, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'sc2', status: 'in_progress',
      content: { subagent: { agentType: 'scout', runEpoch: 2 } },
    }, ctx);
    const content = (msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content!;
    expect(content.progress?.transcript).toEqual([]);
    expect(content.progress?.line).toBeUndefined();
  });

  it('tool.upsert：task 卡无 title 时不回落 toolCallId（渲染层用 subagentTask 兜底）', () => {
    const msgs = fold([], {
      type: 'tool.upsert', turnId: 1, toolCallId: 'subagent-card:call:0',
      toolKind: 'task', toolName: 'task', status: 'in_progress',
    }, ctx);
    expect((msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).title).toBe('');
  });

  it('tool.upsert：普通路径（无 runEpoch）继续合并 transcript，不 reset', () => {
    let msgs = fold([], {
      type: 'tool.upsert', turnId: 1, toolCallId: 'n1', toolName: 'task', status: 'in_progress',
      content: { subagent: { agentType: 'task' }, progress: { transcript: [{ seq: 1, kind: 'text', text: 'a', ts: 1 }] } },
    }, ctx);
    msgs = fold(msgs, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'n1', status: 'in_progress',
      content: { progress: { transcript: [{ seq: 2, kind: 'text', text: 'b', ts: 2 }] } },
    }, ctx);
    const content = (msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content!;
    expect(content.progress?.transcript?.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('tool.upsert：tailReset 且无新进度行时清除陈旧 line/tail/events 并剥除瞬态控制键', () => {
    let msgs = fold([], {
      type: 'tool.upsert', turnId: 1, toolCallId: 'tr-1', toolName: 'Agent', toolKind: 'task', status: 'in_progress',
      content: {
        subagent: { agentType: 'task' },
        progress: {
          line: 'OLD_STALE',
          tail: ['OLD_STALE'],
          tailMode: 'snapshot',
          events: [{ kind: 'text', title: 'OLD_STALE', ts: 1 }],
        },
      },
    }, ctx);
    msgs = fold(msgs, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'tr-1', status: 'in_progress',
      content: {
        progress: {
          tail: [],
          tailMode: 'snapshot',
          tailReset: true,
          events: [],
        },
      },
    }, ctx);
    const progress = (msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress;
    expect(progress?.tail).toEqual([]);
    expect(progress?.events).toEqual([]);
    expect(progress?.line).toBeUndefined();
    expect(progress && 'line' in progress).toBe(false);
    expect(progress && 'tailReset' in progress).toBe(false);
    expect(progress && 'tailMode' in progress).toBe(false);
  });

  it('tool.upsert：相同内容帧零开销跳过（保持 messages 数组与条目同引用）', () => {
    let msgs = fold([], {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'noop-1',
      toolName: 'task',
      toolKind: 'task',
      title: 'Explore',
      status: 'in_progress',
      locations: ['a.ts'],
      content: {
        taskPrompt: 'prompt',
        subagent: { agentType: 'explore', stats: { totalTokens: 10, totalDurationMs: 20, totalToolUseCount: 1 } },
        progress: {
          line: 'working',
          tail: ['l1'],
          activity: { at: 100 },
          transcript: [{ seq: 1, kind: 'text', text: 'hello', ts: 100 }],
        },
      },
    }, ctx);
    const repeat = fold(msgs, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'noop-1',
      toolName: 'task',
      toolKind: 'task',
      title: 'Explore',
      status: 'in_progress',
      locations: ['a.ts'],
      content: {
        subagent: { agentType: 'explore', stats: { totalTokens: 10, totalDurationMs: 20, totalToolUseCount: 1 } },
        progress: {
          line: 'working',
          tail: ['l1'],
          activity: { at: 100 },
          transcript: [{ seq: 1, kind: 'text', text: 'hello', ts: 100 }],
        },
      },
    }, ctx);
    expect(repeat).toBe(msgs);
  });

  it('tool.upsert：20 行滑动快照增量合并不产生重复膨胀，相同尾切片保持同引用且剥除 tailMode', () => {
    let msgs: UnifiedMessage[] = [];
    for (let i = 1; i <= 25; i++) {
      const start = Math.max(1, i - 19);
      const snapshot = Array.from({ length: i - start + 1 }, (_, k) => `L${start + k}`);
      msgs = fold(msgs, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sliding-tail-1',
        toolName: 'Agent',
        status: 'in_progress',
        content: { progress: { line: `L${i}`, tail: snapshot, tailMode: 'snapshot' } },
      }, ctx);
    }
    const content = (msgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content!;
    expect(content.progress?.tail).toEqual(Array.from({ length: 25 }, (_, i) => `L${i + 1}`));
    expect('tailMode' in (content.progress ?? {})).toBe(false);

    // 重发当前末尾 20 行窗口：最长前后缀重叠命中全部 20 行，零变化同引用跳过
    const sameTailSnapshot = Array.from({ length: 20 }, (_, i) => `L${i + 6}`);
    const repeat = fold(msgs, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'sliding-tail-1',
      status: 'in_progress',
      content: { progress: { line: 'L25', tail: sameTailSnapshot, tailMode: 'snapshot' } },
    }, ctx);
    expect(repeat).toBe(msgs);

    // 非 snapshot 模式（未标明 / explicit append）不得吞掉重复多行增量
    let appendMsgs = fold([], {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'append-dup-1',
      toolName: 'Agent',
      status: 'in_progress',
      content: { progress: { line: 'B', tail: ['A', 'B'] } },
    }, ctx);
    appendMsgs = fold(appendMsgs, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'append-dup-1',
      status: 'in_progress',
      content: { progress: { line: 'B', tail: ['A', 'B'] } },
    }, ctx);
    expect((appendMsgs[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.tail).toEqual(['A', 'B', 'A', 'B']);

    // explicit append 对相邻相同单行也不吞重
    let explicitAppend = fold([], {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'append-dup-2',
      toolName: 'Agent',
      status: 'in_progress',
      content: { progress: { line: 'A', tail: ['A'], tailMode: 'append' } },
    }, ctx);
    explicitAppend = fold(explicitAppend, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'append-dup-2',
      status: 'in_progress',
      content: { progress: { line: 'A', tail: ['A'], tailMode: 'append' } },
    }, ctx);
    expect((explicitAppend[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.tail).toEqual(['A', 'A']);

    // 首帧及无 progress 终态帧也必须确保 tailMode 被彻底剥除
    const firstSnap = fold([], {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'strip-single-1',
      toolName: 'Agent',
      status: 'in_progress',
      content: { progress: { line: 'L1', tail: ['L1'], tailMode: 'snapshot' } },
    }, ctx);
    const firstProgress = (firstSnap[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress;
    expect(firstProgress).toEqual({ line: 'L1', tail: ['L1'] });
    expect('tailMode' in (firstProgress ?? {})).toBe(false);

    const terminalNoProgress = fold(firstSnap, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'strip-single-1',
      status: 'completed',
      content: { text: 'done' },
    }, ctx);
    const termProgress = (terminalNoProgress[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress;
    expect('tailMode' in (termProgress ?? {})).toBe(false);
  });

  it('plan.update：sessionLevel 已在尾原位刷新、非尾挂尾换新 id 不触发重排；同回合就地刷新；否则追加', () => {
    const entries: PlanEntry[] = [{ content: 'x', status: 'pending' }];
    let msgs = fold([], { type: 'plan.update', turnId: 1, entries, sessionLevel: true }, ctx);
    expect(msgs[0]).toMatchObject({ kind: 'plan', sessionLevel: true });
    // 旧卡已在尾部：原位刷新保持 id，内容一致时直接返回同引用
    const id0 = msgs[0]!.id;
    msgs = [text('x', 9, '间隔'), ...msgs];
    const sameTail = fold(msgs, { type: 'plan.update', turnId: 1, entries, sessionLevel: true }, ctx);
    expect(sameTail).toBe(msgs);
    const updatedTail = fold(msgs, { type: 'plan.update', turnId: 1, entries: [{ content: 'x2', status: 'in_progress' }], sessionLevel: true }, ctx);
    expect(updatedTail[updatedTail.length - 1]).toMatchObject({ kind: 'plan', id: id0 });
    expect(() => diffMessages(msgs, updatedTail)).not.toThrow();

    // 旧卡不在尾部（后面已有后续消息/回合）：摘旧挂尾并换新 id，严禁触发 diffMessages 重排抛错
    const withAfter = [...updatedTail, text('after', 10, '后续回合回复')];
    const moved = fold(withAfter, { type: 'plan.update', turnId: 1, entries: [{ content: 'x3', status: 'completed' }], sessionLevel: true }, ctx);
    const tailPlan = moved[moved.length - 1]!;
    expect(tailPlan).toMatchObject({ kind: 'plan', turnId: 1, sessionLevel: true, createdAt: updatedTail[updatedTail.length - 1]!.createdAt });
    expect(tailPlan.id).not.toBe(id0);
    const ops = diffMessages(withAfter, moved);
    expect(ops.map((o) => o.op)).toEqual(['remove', 'put']);
    expect(applyOps(withAfter, ops)).toEqual(moved);

    // 非 sessionLevel：同回合就地刷新
    let m2 = fold([], { type: 'plan.update', turnId: 2, entries }, ctx);
    m2 = fold(m2, { type: 'plan.update', turnId: 2, entries: [{ content: 'y', status: 'completed' }] }, ctx);
    expect(m2).toHaveLength(1);
    expect((m2[0] as { entries: PlanEntry[] }).entries[0]).toMatchObject({ content: 'y', status: 'completed' });
  });

  it('plan.document：同文去重 + 同回合单卡', () => {
    const doc = { type: 'plan.document', turnId: 1, text: '# 计划\n\n正文', questionRequestId: 'q' } as const;
    let msgs = fold([], doc, ctx);
    expect(msgs[0]).toMatchObject({ kind: 'text', planDoc: true, planExitRequestId: 'q' });
    const again = fold(msgs, doc, ctx);
    expect(again).toHaveLength(1);
  });

  it('permission.request：reopen 省略/false 的已答重放都保留答案，reopen=true 才复位旧卡', () => {
    let msgs = fold([], { type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true, title: '题1', options: [] }, ctx);
    msgs = fold(msgs, { type: 'permission.resolved', requestId: 'q1', optionId: 'a' }, ctx);
    expect((msgs[0] as { answeredOptionId?: string }).answeredOptionId).toBe('a');

    // 普通 requested 省略 reopen：不重开、不改写答案。
    msgs = fold(msgs, { type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true, title: '题1-改', options: [] }, ctx);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ question: '题1', answeredOptionId: 'a' });

    // 显式 false 同为普通重放语义。
    msgs = fold(msgs, { type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true, title: '题1-改2', options: [], reopen: false }, ctx);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ question: '题1', answeredOptionId: 'a' });

    // 显式 reopen（多问返回上一题）：复位作答痕迹，允许重答。
    msgs = fold(msgs, {
      type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true,
      title: '题1-再答', options: [], reopen: true,
    }, ctx);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ question: '题1-再答', answeredOptionId: undefined, resolvedAt: undefined });
  });

  it('permission.request planReview：计划全文落 planDoc 卡 + 降级同回合旧卡', () => {
    // 先有一张流式提升的草案卡
    let msgs: UnifiedMessage[] = [{ ...text('draft', 1, '# 草案', false), planDoc: true }];
    msgs = fold(msgs, {
      type: 'permission.request', turnId: 1, requestId: 'r1', isQuestion: false,
      title: '批准计划', body: '# 正式方案', planReview: true, options: [],
    }, ctx);
    const docs = msgs.filter((m) => m.kind === 'text' && m.planDoc);
    expect(docs).toHaveLength(1);
    expect((docs[0] as { text: string }).text).toBe('# 正式方案');
    expect((msgs[0] as { planDoc?: boolean }).planDoc).toBe(false); // 草案被降级
    expect(msgs[msgs.length - 1]).toMatchObject({ kind: 'permission', planReview: true });
  });

  it('permission.resolved：单选/多选/自定义 note/哨兵', () => {
    const mkQ = () => fold([], { type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true, title: 't', options: [] }, ctx);
    // 多选
    let msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1', optionId: ['a', 'b'] }, ctx);
    expect(msgs[0]).toMatchObject({ answeredOptionIds: ['a', 'b'], answeredOptionId: 'a' });
    // 自定义回答 → __note__（原值留档：首尾空白不裁，与引擎收到的 value 同源）
    msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1', note: '  自己写  ' }, ctx);
    expect(msgs[0]).toMatchObject({ answeredOptionId: '__note__', answeredNote: '  自己写  ' });
    // editor 多行正文：换行/行内缩进逐字节保真（fold 不再做第二次 trim）
    const multiline = 'Line 1\n  缩进行\n\nLine 4\n';
    msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1', note: multiline }, ctx);
    expect(msgs[0]).toMatchObject({ answeredOptionId: '__note__', answeredNote: multiline });
    // 无选项无 note → __cancelled__
    msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1' }, ctx);
    expect((msgs[0] as { answeredOptionId?: string }).answeredOptionId).toBe('__cancelled__');
  });

  it('permission.resolved：已作答卡再收裸事件不回退为「已跳过」（单题成功收卡不带载荷）', () => {
    // 契约 521：成功收卡必须回带作答载荷；裸事件只对从未作答的卡表示取消。
    const mkQ = () => fold([], { type: 'permission.request', turnId: 1, requestId: 'q1', isQuestion: true, title: 't', options: [] }, ctx);
    // 预设选项作答后，适配器只发裸 requestId 收卡 → 必须保留原选项
    let msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1', optionId: 'a' }, ctx);
    msgs = fold(msgs, { type: 'permission.resolved', requestId: 'q1' }, ctx);
    expect(msgs[0]).toMatchObject({ answeredOptionId: 'a' });
    // 自定义回答同理：answeredNote 与 __note__ 哨兵都不得被抹掉
    msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1', note: '自己写' }, ctx);
    msgs = fold(msgs, { type: 'permission.resolved', requestId: 'q1' }, ctx);
    expect(msgs[0]).toMatchObject({ answeredOptionId: '__note__', answeredNote: '自己写' });
    // 多选作答：id 集同样保留
    msgs = fold(mkQ(), { type: 'permission.resolved', requestId: 'q1', optionId: ['a', 'b'] }, ctx);
    msgs = fold(msgs, { type: 'permission.resolved', requestId: 'q1' }, ctx);
    expect(msgs[0]).toMatchObject({ answeredOptionIds: ['a', 'b'], answeredOptionId: 'a' });
  });

  it('turn.ended：中断回合未终态工具卡标取消；正常收尾 task 卡收敛完成；background 卡豁免', () => {
    const cards = [
      tool('a', 1, 'c-normal', 'in_progress'),
      tool('b', 1, 'c-task', 'in_progress', { toolName: 'task' }),
      tool('c', 1, 'c-bg', 'in_progress', { content: { background: true } }),
    ];
    // 中断
    let out = fold(cards, { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    expect(out[0]).toMatchObject({ status: 'canceled' });
    expect(out[1]).toMatchObject({ status: 'canceled' });
    expect(out[2]).toMatchObject({ status: 'canceled' }); // aborted 优先于 background 豁免
    // 正常收尾
    out = fold(cards, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, aborted: false, engine: 'claude', modelId: 'm' });
    expect(out[0]).toMatchObject({ status: 'in_progress' }); // 普通卡保留等终态
    expect(out[1]).toMatchObject({ status: 'completed' }); // task 卡收敛完成
    expect(out[2]).toMatchObject({ status: 'in_progress' }); // background 豁免
    // turn_end 盖章 engine/modelId
    expect(out[out.length - 1]).toMatchObject({ kind: 'turn_end', engine: 'claude', modelId: 'm' });
  });

  it('★ turn.ended 中断：workflow 卡的消息状态与聚合视图一起收口（Rail 不再永久转圈）', () => {
    // 能红点：只改 msg.status（旧实现）→ 视图仍是 in_progress，Rail 读视图状态，
    // 于是失败卡永久显示「运行中」并以 running 优先级抢占选举。
    const wfCard = tool('w', 1, 'c-wf', 'in_progress', {
      toolKind: 'workflow',
      toolName: 'workflow',
      content: {
        workflow: {
          name: 'ctxmenu-review-v2',
          status: 'in_progress',
          phases: [{
            title: 'Review',
            agents: [
              { id: 'a1', label: 'review-wiring', state: 'done' },
              { id: 'a2', label: 'review-logic', state: 'done' },
              { id: 'a3', label: 'review-compliance', state: 'failed' },
              { id: 'a4', label: 'review-tests', state: 'running' },
              { id: 'a5', label: 'review-compliance', state: 'running' },
            ],
          }],
          agentsTotal: 5,
          agentsDone: 3,
        },
      },
    });

    const out = fold([wfCard], { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    const card = out[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.status).toBe('canceled');
    expect(card.content?.workflow?.status, 'Rail 读的是视图状态，必须一起收口').toBe('canceled');
    expect(card.content?.workflow?.agentsDone).toBe(5);
    expect(card.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual([
      'done', 'done', 'failed', 'cancelled', 'cancelled',
    ]);

    // 正常收尾不动视图：后台工作流可能仍在跑，真实终态由引擎帧驱动。
    const keep = fold([wfCard], { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, aborted: false });
    expect(keep[0]).toBe(wfCard);
    expect((keep[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.workflow?.status).toBe('in_progress');
    expect((keep[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.bgFallbackSettled).toBeUndefined();

    // 迟到的引擎帧整对象覆盖视图 → 状态自愈（中止收口不是终局断言）。
    const wfCardContent = (wfCard as Extract<UnifiedMessage, { kind: 'tool_call' }>).content;
    const revived = fold(out, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'c-wf',
      status: 'in_progress',
      content: { workflow: { ...wfCardContent!.workflow!, status: 'in_progress' } },
    }, ctx);
    const back = revived[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(back.status).toBe('in_progress');
    expect(back.content?.workflow?.status).toBe('in_progress');
  });

  it('★ turn.ended 中断：视图已终态但成员仍在途（claude 通知历史缺口）也必须落定', () => {
    // 能红点：旧实现一看到 `wf.status` 已是终态就早退 → 存量卡的
    // `audit:core-failure` 永远 running（用户 2026-10-21 实拍：卡头「已取消」，
    // 成员行仍在转圈，会话重开也不自愈）。
    const wfCard = tool('w', 1, 'c-wf-stale', 'canceled', {
      toolKind: 'workflow',
      toolName: 'Workflow',
      content: {
        workflow: {
          name: 'p5-quality-gate-implementation',
          status: 'canceled',
          phases: [{
            title: 'Audit',
            agents: [
              { id: 'a1', label: 'audit:core-failure', state: 'running', model: 'k3-256k' },
              { id: 'a2', label: 'audit:done', state: 'done' },
            ],
          }],
          agentsTotal: 2,
          agentsDone: 1,
        },
      },
    });

    const out = fold([wfCard], { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    const card = out[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual(['cancelled', 'done']);
    expect(card.content?.workflow?.agentsDone).toBe(2);

    // 已干净的卡：再次中止保持同一结局（幂等 —— 收口判据不得把终态翻案）。
    const again = fold(out, { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    const againCard = again[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(againCard.content?.workflow?.status).toBe('canceled');
    expect(againCard.content?.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual(['cancelled', 'done']);

    // 已 completed 的卡：中止回合只落定残留成员，**不得把消息终态翻成 canceled**
    // （能红点：无条件 `status:'canceled'` 会把跑完的卡改写成「已取消」）。
    const doneCard = tool('w2', 1, 'c-wf-done', 'completed', {
      toolKind: 'workflow',
      toolName: 'Workflow',
      content: {
        workflow: {
          name: 'finished-run',
          status: 'completed',
          phases: [{ title: 'Final', agents: [{ id: 'b1', label: 'final', state: 'running' }] }],
          agentsTotal: 1,
          agentsDone: 0,
        },
      },
    });
    const doneOut = fold([doneCard], { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    const done = doneOut[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(done.status).toBe('completed');
    expect(done.content?.workflow?.status).toBe('completed');
    expect(done.content?.workflow?.phases[0]?.agents[0]?.state).toBe('done');

    // 消息 completed + 视图仍在途 + 成员 running：收口目标必须取**消息终态**，
    // 不得把视图收成 canceled（能红点：abort helper 硬编码 'canceled' 会制造
    // 「头 completed / 成员 cancelled」的新分叉）。
    const splitCard = tool('w3', 1, 'c-wf-split', 'completed', {
      toolKind: 'workflow',
      toolName: 'Workflow',
      content: {
        workflow: {
          name: 'finished-but-stale-view',
          status: 'in_progress',
          phases: [{ title: 'Final', agents: [{ id: 'c1', label: 'final', state: 'running' }] }],
          agentsTotal: 1,
          agentsDone: 0,
        },
      },
    });
    const splitOut = fold([splitCard], { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    const split = splitOut[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(split.status).toBe('completed');
    expect(split.content?.workflow?.status, '不得把已完成的 run 收成 canceled').toBe('completed');
    expect(split.content?.workflow?.phases[0]?.agents[0]?.state).toBe('done');

    const splitError = fold([splitCard], { type: 'turn.ended', turnId: 1, stopReason: 'error' }, { ...ctx, aborted: true });
    const errorCard = splitError[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(errorCard.status).toBe('completed');
    expect(errorCard.content?.workflow?.status).toBe('completed');
    expect(errorCard.content?.workflow?.phases[0]?.agents[0]?.state).toBe('done');
  });

  it('turn.ended 兜底收敛留痕：task 卡带兜底标；background 卡不带；后续引擎帧擦掉该标', () => {
    const content = (m: UnifiedMessage) => (m as Extract<UnifiedMessage, { kind: 'tool_call' }>).content;
    const cards = [
      tool('b', 1, 'c-task', 'in_progress', { toolName: 'task' }),
      tool('c', 1, 'c-bg', 'in_progress', { content: { background: true } }),
    ];
    const out = fold(cards, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, aborted: false });
    expect(out[0]).toMatchObject({ status: 'completed' });
    // 兜底收尾不是引擎事实 → 留痕（卡面据此如实说明"可能仍在引擎侧继续"）
    expect(content(out[0]!)?.bgFallbackSettled).toBe(true);
    // background 卡被豁免收敛，没有"本应用推的结论"需要留痕
    expect(content(out[1]!)?.bgFallbackSettled).toBeUndefined();
    // 迟到的真产物/真终态到达 → 兜底标作废（浅合并里必须显式擦键）
    const after = fold(out, { type: 'tool.upsert', turnId: 1, toolCallId: 'c-task', content: { text: '真产物', receipt: false } }, ctx);
    expect(content(after[0]!)?.bgFallbackSettled).toBeUndefined();
    expect(content(after[0]!)?.text).toBe('真产物');
    // 只有 status、没有 content 的终态帧同样是引擎证据（同样是擦键路径）
    const stamped = fold(out, { type: 'tool.upsert', turnId: 1, toolCallId: 'c-task', status: 'completed' }, ctx);
    expect(content(stamped[0]!)?.bgFallbackSettled).toBeUndefined();
  });

  it('turn.ended 兜底收敛留痕：普通工具卡（非 task-like）保留运行态但打兜底标（2026-11-10 事故根因）', () => {
    const content = (m: UnifiedMessage) => (m as Extract<UnifiedMessage, { kind: 'tool_call' }>).content;
    // 真实事故形态：kimi `TowerPlan` 卡 —— 引擎只发 started、从无 result 帧，
    // 回合照常 end_turn。修复前走 `return m` 原样保留：卡永远 in_progress 且无任何
    // 留痕 → `hasUnsettledToolCards` 恒真 → `canSuspendAdapter` 永久 false →
    // adapter 永不挂起 → 引擎忙闸恒 ≥1 → CLI 升级排队永不收口（14h+，重启才自愈）。
    const card = tool('d', 1, 'c-plain', 'in_progress', { toolName: 'TowerPlan' });
    const out = fold([card], { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, aborted: false });
    // 不冒充成功：引擎没给终态，本应用不得替它判定完成
    expect(out[0]).toMatchObject({ status: 'in_progress' });
    // 但必须留痕：与加载期收敛（historyRecovery 的 restart 语义）同一口径
    expect(content(out[0]!)?.bgFallbackSettled).toBe(true);
    // 迟到的真终态帧到达 → 兜底标作废，正常收卡
    const done = fold(out, { type: 'tool.upsert', turnId: 1, toolCallId: 'c-plain', status: 'completed' }, ctx);
    expect((done[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).status).toBe('completed');
    expect(content(done[0]!)?.bgFallbackSettled).toBeUndefined();
    // 中止回合仍走 canceled（不因本次改动退化成「可能仍在跑」）
    const aborted = fold([card], { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, { ...ctx, aborted: true });
    expect(aborted[0]).toMatchObject({ status: 'canceled' });
  });

  it('turn.ended：Monitor 首条事件前也按跨回合任务豁免，不误写兜底标', () => {
    const card = tool('m', 1, 'monitor-1', 'in_progress', {
      toolName: 'Monitor',
      content: { monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000 } },
    });
    const out = fold([card], { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, aborted: false });
    expect(out[0]).toBe(card);
    expect((out[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.bgFallbackSettled).toBeUndefined();
  });

  it('turn.ended(error)：真实 Monitor 不被父回合错误伪取消，后续事件仍可恢复', () => {
    const card = tool('m', 1, 'monitor-error', 'in_progress', {
      toolName: 'Monitor',
      content: { monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000 } },
    });
    const out = fold([card], { type: 'turn.ended', turnId: 1, stopReason: 'error' }, ctx);
    expect(out[0]).toBe(card);
    expect((out[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).status).toBe('in_progress');
    expect((out[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.bgFallbackSettled).toBeUndefined();
  });

  it('turn.ended(error)：真实后台卡不被父回合错误伪取消', () => {
    const card = tool('b', 1, 'background-error', 'in_progress', { content: { background: true } });
    const out = fold([card], { type: 'turn.ended', turnId: 1, stopReason: 'error' }, ctx);
    expect(out[0]).toBe(card);
    expect((out[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).status).toBe('in_progress');
  });

  it('turn.ended：未答授权/提问卡标取消；error/background 无 showStats 不产统计行', () => {
    let msgs = fold([], { type: 'permission.request', turnId: 1, requestId: 'p1', isQuestion: false, title: 't', options: [] }, ctx);
    msgs = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'error' }, ctx);
    expect((msgs[0] as { answeredOptionId?: string }).answeredOptionId).toBe('__cancelled__');
    expect(msgs.some((m) => m.kind === 'turn_end')).toBe(false); // error 不产统计行
    // showStats 例外（goal 续跑）
    const withStats = fold([], { type: 'turn.ended', turnId: 1, stopReason: 'background', showStats: true }, ctx);
    expect(withStats.some((m) => m.kind === 'turn_end')).toBe(true);
  });

  it('turn.ended：普通 permission 卡照旧取消，非阻塞 permission 卡按会话级策略存活', () => {
    let msgs = fold([], {
      type: 'permission.request',
      turnId: 1,
      requestId: 'p-fg',
      isQuestion: false,
      title: '前台审批',
      options: [],
    }, ctx);
    msgs = fold(msgs, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'p-session',
      isQuestion: false,
      blocking: false,
      title: '非阻塞审批',
      options: [],
    }, ctx);

    const out = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, ctx);
    const fg = out.find((m) => m.kind === 'permission' && m.requestId === 'p-fg') as Extract<UnifiedMessage, { kind: 'permission' }>;
    const session = out.find((m) => m.kind === 'permission' && m.requestId === 'p-session') as Extract<UnifiedMessage, { kind: 'permission' }>;
    expect(fg.answeredOptionId).toBe('__cancelled__');
    expect(session).toMatchObject({ blocking: false });
    expect(session.answeredOptionId).toBeUndefined();
  });

  it('turn.ended：后台非阻塞 ask_user 在正常/background 收尾时保持未答，中止收尾或显式停止时取消', () => {
    let msgs = fold([], {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-bg',
      isQuestion: true,
      background: true,
      title: '后台提问？',
      options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
    }, ctx);
    // 附带一条前景普通 ask_user 对比
    msgs = fold(msgs, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-fg',
      isQuestion: true,
      title: '前景提问？',
      options: [],
    }, ctx);

    const afterBgEnd = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'background', backgroundPending: true }, ctx);
    const bgCard = afterBgEnd.find((m) => m.kind === 'ask_user' && m.requestId === 'q-bg') as Extract<UnifiedMessage, { kind: 'ask_user' }>;
    const fgCard = afterBgEnd.find((m) => m.kind === 'ask_user' && m.requestId === 'q-fg') as Extract<UnifiedMessage, { kind: 'ask_user' }>;
    expect(bgCard.background).toBe(true);
    expect(bgCard.answeredOptionId).toBeUndefined();
    expect(fgCard.answeredOptionId).toBe('__cancelled__');

    // end_turn 同样是非中止收尾：后台提问跨回合存活。
    const afterNormalEnd = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, ctx);
    expect(
      (afterNormalEnd.find((m) => m.kind === 'ask_user' && m.requestId === 'q-bg') as Extract<UnifiedMessage, { kind: 'ask_user' }>)
        .answeredOptionId,
    ).toBeUndefined();

    // error 属中止口径（buildFoldCtx.aborted=true）：后台提问也必须诚实取消。
    const afterError = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'error' }, ctx);
    expect(
      (afterError.find((m) => m.kind === 'ask_user' && m.requestId === 'q-bg') as Extract<UnifiedMessage, { kind: 'ask_user' }>)
        .answeredOptionId,
    ).toBe('__cancelled__');

    // 显式用户中止（stopReason=cancelled + userStopped）仍取消后台提问
    const afterAbort = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'cancelled', userStopped: true }, { ...ctx, aborted: true });
    const bgAborted = afterAbort.find((m) => m.kind === 'ask_user' && m.requestId === 'q-bg') as Extract<UnifiedMessage, { kind: 'ask_user' }>;
    expect(bgAborted.answeredOptionId).toBe('__cancelled__');
  });

  it('turn.ended：显式 persistence 两维正交，non-abort 只让 session 级存活', () => {
    let msgs = fold([], {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-session',
      isQuestion: true,
      blocking: true,
      persistence: 'session',
      title: '显式会话级提问',
      options: [],
    }, ctx);
    msgs = fold(msgs, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-turn',
      isQuestion: true,
      background: true,
      persistence: 'turn',
      title: '显式回合级提问',
      options: [],
    }, ctx);

    const out = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, ctx);
    const sessionCard = out.find((m) => m.kind === 'ask_user' && m.requestId === 'q-session') as Extract<UnifiedMessage, { kind: 'ask_user' }>;
    const turnCard = out.find((m) => m.kind === 'ask_user' && m.requestId === 'q-turn') as Extract<UnifiedMessage, { kind: 'ask_user' }>;
    expect(sessionCard).toMatchObject({ blocking: true, persistence: 'session' });
    expect(sessionCard.answeredOptionId).toBeUndefined();
    expect(turnCard).toMatchObject({ background: true, persistence: 'turn', answeredOptionId: '__cancelled__' });
  });

  it('permission.request：已开 ask_user 原位升级 background/blocking/persistence 不新增重复卡且保持原 createdAt', () => {
    let msgs = fold([], {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-up',
      isQuestion: true,
      title: '原问题',
      options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
    }, { ...ctx, now: () => 12345 });
    msgs = fold(msgs, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-up',
      isQuestion: true,
      background: true,
      blocking: false,
      persistence: 'session',
      title: '原问题',
      options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
    }, { ...ctx, now: () => 99999 });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      kind: 'ask_user',
      requestId: 'q-up',
      background: true,
      blocking: false,
      persistence: 'session',
      createdAt: 12345,
    });
  });

  it('permission.request：显式陈旧重放不降级 background/blocking/persistence，turn.ended 仍保留会话卡', () => {
    let msgs = fold([], {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-monotonic',
      isQuestion: true,
      background: true,
      blocking: false,
      persistence: 'session',
      title: '后台提问',
      options: [],
    }, ctx);
    msgs = fold(msgs, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q-monotonic',
      isQuestion: true,
      background: false,
      blocking: true,
      persistence: 'turn',
      title: '旧重放',
      options: [],
    }, ctx);
    expect(msgs[0]).toMatchObject({ background: true, blocking: false, persistence: 'session' });
    const out = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, ctx);
    expect(out[0]).toMatchObject({ background: true, blocking: false, persistence: 'session' });
    expect(out[0] && 'answeredOptionId' in out[0] ? out[0].answeredOptionId : undefined).toBeUndefined();
  });

  it('turn.ended：Kimi 同一引擎回合被拆号后，空 active 不再追加同时长幽灵统计', () => {
    const real = {
      kind: 'turn_end',
      id: 'real-bg',
      turnId: 2,
      stopReason: 'background',
      engine: 'kimi',
      durationMs: 378_686,
      usage: { inputTokens: 100, outputTokens: 10 },
      createdAt: NOW - 15,
    } as UnifiedMessage;
    const base = [user('u1', 1, '提问'), text('a2', 2, '真实回答'), real];
    const out = fold(base, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 378_767 }, { ...ctx, engine: 'kimi' });
    expect(out.filter((m) => m.kind === 'turn_end').map((m) => m.id)).toEqual(['real-bg']);

    const withOutput = [...base, text('a1', 1, '本轮也有可见输出')];
    const kept = fold(withOutput, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 378_767 }, { ...ctx, engine: 'kimi' });
    expect(kept.filter((m) => m.kind === 'turn_end')).toHaveLength(2);
  });

  it('Kimi 幽灵统计判据：仅精确同形命中，逐条反例均保留', () => {
    const make = (): UnifiedMessage[] => [
      user('u1', 1, '提问'),
      text('a2', 2, '真实回答'),
      {
        kind: 'turn_end', id: 'real-bg', turnId: 2, stopReason: 'background', engine: 'kimi',
        durationMs: 378_686, usage: { inputTokens: 100, outputTokens: 10 }, createdAt: NOW - 15,
      } as UnifiedMessage,
      {
        kind: 'turn_end', id: 'ghost', turnId: 1, stopReason: 'end_turn', engine: 'kimi',
        durationMs: 378_767, createdAt: NOW,
      } as UnifiedMessage,
    ];
    expect(isKimiDuplicateEmptyTurnEnd(make(), 3)).toBe(true);

    const variants: Array<[string, (messages: UnifiedMessage[]) => void]> = [
      ['前条不是统计行', (m) => { m[2] = text('not-end', 2, 'x'); }],
      ['当前不是统计行', (m) => { m[3] = text('not-end', 1, 'x'); }],
      ['前条非 Kimi', (m) => { Object.assign(m[2]!, { engine: 'claude' }); }],
      ['当前非 Kimi', (m) => { Object.assign(m[3]!, { engine: 'claude' }); }],
      ['当前非普通收尾', (m) => { Object.assign(m[3]!, { stopReason: 'cancelled' }); }],
      ['前条非后台收尾', (m) => { Object.assign(m[2]!, { stopReason: 'end_turn' }); }],
      ['同回合号', (m) => { Object.assign(m[3]!, { turnId: 2 }); }],
      ['当前有用量', (m) => { Object.assign(m[3]!, { usage: { inputTokens: 1 } }); }],
      ['前条无用量', (m) => { Object.assign(m[2]!, { usage: undefined }); }],
      ['当前缺时长', (m) => { Object.assign(m[3]!, { durationMs: undefined }); }],
      ['前条缺时长', (m) => { Object.assign(m[2]!, { durationMs: undefined }); }],
      ['时长不同', (m) => { Object.assign(m[3]!, { durationMs: 379_767 }); }],
      ['收尾时刻不同', (m) => { Object.assign(m[3]!, { createdAt: NOW + 1_001 }); }],
      ['前条没有可见输出', (m) => { m.splice(1, 1); }],
      ['当前有可见输出', (m) => { m.push(text('a1', 1, '本轮也有输出')); }],
    ];
    for (const [name, mutate] of variants) {
      const messages = make();
      mutate(messages);
      expect(isKimiDuplicateEmptyTurnEnd(messages, 3), name).toBe(false);
    }
  });

  it('error：追加错误卡（无 turnId 落 -1）', () => {
    const out = fold([], { type: 'error', message: 'boom', source: 'engine' }, ctx);
    expect(out[0]).toMatchObject({ kind: 'error', turnId: -1, message: 'boom' });
  });

  it('BYOK 排队：30s 公告与超时错误合并为一条灰色提示，不产错误卡', () => {
    let out = fold([], { type: 'system.notice', turnId: 1, text: '上游模型排队中（已等待约 30 秒）' }, ctx);
    out = fold(
      out,
      {
        type: 'system.notice',
        turnId: 1,
        text: '上游排队超时，本轮未执行；正在自动重试',
      },
      ctx,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      kind: 'system',
      text: '上游排队超时，本轮未执行；正在自动重试',
    });

    out = fold(out, { type: 'system.notice', turnId: 2, text: '上游仍在排队，正在进行自动重试…' }, ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'system', text: '上游仍在排队，正在进行自动重试…' });

    // 用户重新发话后不再并入上一段排队状态。
    out = [...out, user('u-new', 3, '新问题')];
    out = fold(out, { type: 'system.notice', turnId: 3, text: '上游排队中（新的排队）' }, ctx);
    expect(out).toHaveLength(3);
    expect(out[2]).toMatchObject({ kind: 'system', text: '上游排队中（新的排队）' });
  });

  /**
   * 报错卡分层信息透传 —— 回归锚点。
   *
   * 旧实现在 fold 处**只取 message**，把适配层已经发出的 source/code 全丢了，
   * 导致卡面无法区分「你的 API key 错了」与「引擎崩了」。本组用例钉住四个字段
   * 的透传，以及「无诊断信息时不产出空 detail」这一防退化约束。
   */
  it('error：detail 透传 source/code/status/raw（旧实现只取 message 的回归锚点）', () => {
    const out = fold(
      [],
      {
        type: 'error',
        turnId: 3,
        message: 'invalid_request_error: temperature must be <= 2',
        source: 'provider',
        code: 'invalid_request_error',
        status: 400,
        raw: '{"error":{"message":"bad temperature"}}',
      },
      ctx,
    );
    const card = out[0] as Extract<UnifiedMessage, { kind: 'error' }>;
    expect(card.detail).toMatchObject({
      source: 'provider',
      code: 'invalid_request_error',
      status: 400,
    });
    expect(card.detail?.raw?.text).toContain('bad temperature');
  });

  it('error：标准 detail 的 cause/impact/phase/evidence 全量透传（新管线锚点）', () => {
    const out = fold(
      [],
      {
        type: 'error',
        turnId: 1,
        message: 'Claude Code 读取配置失败：/home/u/.claude.json JSON 解析错误',
        source: 'engine',
        detail: {
          source: 'engine',
          cause: 'engine-config',
          impact: 'blocking',
          phase: 'config',
          configStage: 'parse',
          evidence: { sourceId: 'claude.state', locator: 'file', displayPath: '~/.claude.json' },
          messageKey: 'errMsgConfigParse',
          code: 'claude.config.corrupt',
        },
      },
      ctx,
    );
    const detail = (out[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail;
    expect(detail).toMatchObject({
      source: 'engine',
      cause: 'engine-config',
      impact: 'blocking',
      phase: 'config',
      configStage: 'parse',
      messageKey: 'errMsgConfigParse',
      code: 'claude.config.corrupt',
      evidence: { sourceId: 'claude.state', locator: 'file', displayPath: '~/.claude.json' },
    });
  });

  it('error：完全无诊断信息时不产出 detail（卡面维持旧观感）', () => {
    // 只有 message（引擎未给任何分层字段）—— 例如旧适配器/无诊断信息的错误
    const bare = fold([], { type: 'error', message: 'boom', source: 'engine' }, ctx);
    expect((bare[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail).toEqual({ source: 'engine' });
    // 全是无效值时同样不产出（防「空 meta 行 + 空展开区」）
    const junk = fold(
      [],
      { type: 'error', message: 'boom', source: 'nope' as never, code: '   ', status: 0, raw: '  ' },
      ctx,
    );
    expect((junk[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail).toBeUndefined();
  });

  it('error：仅 source 也产出 detail（来源徽标是有效诊断信息）', () => {
    const out = fold([], { type: 'error', message: 'boom', source: 'engine' }, ctx);
    expect((out[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail).toEqual({ source: 'engine' });
  });

  it('error：raw 在 fold 处再次脱敏（纵深防御：绕过适配层直接喂原样 body 也不漏凭据）', () => {
    const out = fold(
      [],
      {
        type: 'error',
        message: 'boom',
        source: 'provider',
        raw: 'request failed: https://api.example.com/v1?api_key=sk-live-secret',
      },
      ctx,
    );
    const raw = (out[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail?.raw?.text ?? '';
    expect(raw).not.toContain('sk-live-secret');
    expect(raw).toContain('api.example.com');
  });

  it('error：结构化 raw 的截断标记穿过 fold 不被洗掉（幂等红线）', () => {
    const raw = { text: 'x'.repeat(20_000), chars: 25_000, truncated: true };
    const out = fold([], { type: 'error', message: 'boom', source: 'provider', raw }, ctx);
    const detail = (out[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail;
    // 若 fold 误用非幂等归一，这里会变成 { chars: 20000, truncated: false } —— 卡面谎报完整。
    expect(detail?.raw).toEqual(raw);
  });

  /**
   * ★ 端到端脱敏链（最坏情形）：模拟「适配层未脱敏、直接喂结构化 raw」。
   *
   * fold 是落盘与 RPC 之前的**最后一道**可拦截点 —— 此断言确保即使上游自律失效，
   * 凭据也不会进入消息文件与手机端（契约 36 红线）。审核实测确认：修复前该路径
   * 密钥原样穿透。
   */
  it('★ 端到端：结构化 raw 里的密钥与 URL 令牌在 fold 处被拦下', () => {
    const out = fold(
      [],
      {
        type: 'error',
        message: 'upstream 400',
        source: 'provider',
        status: 400,
        raw: {
          text: 'api_key=sk-live-E2ESECRET https://api.x.com/v1?token=tok_E2E',
          chars: 60,
          truncated: false,
        },
      },
      ctx,
    );
    const rawText = (out[0] as Extract<UnifiedMessage, { kind: 'error' }>).detail?.raw?.text ?? '';
    expect(rawText).not.toContain('sk-live-E2ESECRET');
    expect(rawText).not.toContain('tok_E2E');
    // 诊断信息本身保留（只打码凭据，不毁掉报错原文）
    expect(rawText).toContain('api_key=');
    expect(rawText).toContain('api.x.com');
  });
});

describe('foldMessages · 原 applyEnvelope 包裹层分支', () => {
  it('text.delta planDoc 提升：planMode + planStreamsAsText 引擎 + 像文档', () => {
    // dsh 是 planStreamsAsText=true 的引擎
    const long = '# 方案\n\n- 要点一\n- 要点二';
    const out = fold([], { type: 'text.delta', turnId: 1, text: long }, { ...ctx, planMode: true, engine: 'dsh' });
    expect((out[0] as { planDoc?: boolean }).planDoc).toBe(true);
    // codex 走原生计划通道，正文流不提升
    const no = fold([], { type: 'text.delta', turnId: 1, text: long }, { ...ctx, planMode: true, engine: 'codex' });
    expect((no[0] as { planDoc?: boolean }).planDoc).toBeFalsy();
    // 裸 JSON 不提升
    const json = fold([], { type: 'text.delta', turnId: 1, text: '{"tool":1}' }, { ...ctx, planMode: true, engine: 'dsh' });
    expect((json[0] as { planDoc?: boolean }).planDoc).toBeFalsy();
    // 非 planMode 不提升
    const off = fold([], { type: 'text.delta', turnId: 1, text: long }, { ...ctx, planMode: false, engine: 'dsh' });
    expect((off[0] as { planDoc?: boolean }).planDoc).toBeFalsy();
  });

  it('usage.update：回填末尾 turn_end 的 contextUsed/contextMax（只补空位）', () => {
    let msgs = fold([], { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, ctx);
    msgs = fold(msgs, { type: 'usage.update', used: 100, size: 200 }, ctx);
    expect((msgs[0] as Extract<UnifiedMessage, { kind: 'turn_end' }>).usage).toMatchObject({ contextUsed: 100, contextMax: 200 });
    // 末条不是 turn_end → 不动
    const other = fold([text('t', 1, 'x')], { type: 'usage.update', used: 1, size: 2 }, ctx);
    expect(other[0]).toMatchObject({ kind: 'text' });
  });

  it('session.status：idle/error/closed 收敛进行中待办为 pending；running 不动', () => {
    const msgs = [plan('p', 1, [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'completed' }])];
    const out = fold(msgs, { type: 'session.status', status: 'idle' }, ctx);
    expect((out[0] as Extract<UnifiedMessage, { kind: 'plan' }>).entries.map((e) => e.status)).toEqual(['pending', 'completed']);
    const same = fold(msgs, { type: 'session.status', status: 'running' }, ctx);
    expect(same[0]).toBe(msgs[0]);
  });

  it('system.notice：落 turnId=-1 的系统消息', () => {
    const out = fold([], { type: 'system.notice', turnId: 3, text: 'MCP 降级' }, ctx);
    expect(out[0]).toMatchObject({ kind: 'system', turnId: -1, text: 'MCP 降级' });
  });

  it('★ system.notice：引擎内部工具面状态回显（xd://: mounted）不落库 —— 跨引擎兜底', () => {
    const mounted =
      'xd://: mounted mcp__chrome_devtools_click, mcp__chrome_devtools_close_page, ' +
      'mcp__chrome_devtools_drag, mcp__chrome_devtools_emulate';
    const seed = [user('u1', 1, '你好')];
    // 同一会话反复恢复（idle-sweep 后每次重建都重发）→ 一条都不追加，返回原数组。
    expect(fold(seed, { type: 'system.notice', turnId: -1, text: mounted }, ctx)).toBe(seed);
    expect(fold(seed, { type: 'system.notice', turnId: -1, text: 'xd://: unmounted mcp__a' }, ctx)).toBe(seed);
    // 普通公告照旧追加（判据只认引擎回显前缀，不误伤会话公告）。
    const kept = fold(seed, { type: 'system.notice', turnId: -1, text: 'MCP 注入面降级' }, ctx);
    expect(kept).toHaveLength(2);
  });

  it('modes.update：plan→build 标记 planExitRequestId 卡已实施；build→plan 不动', () => {
    const docCard = { ...text('d', 1, '# 方案'), planDoc: true, planExitRequestId: 'q1' };
    const out = fold([docCard], { type: 'modes.update', current: 'auto', available: [], planMode: false }, { ...ctx, planMode: true, engine: 'claude' });
    expect((out[0] as { planImplemented?: boolean }).planImplemented).toBe(true);
    // 反向不动
    const back = fold([docCard], { type: 'modes.update', current: 'default', available: [], planMode: true }, { ...ctx, planMode: false, engine: 'claude' });
    expect((back[0] as { planImplemented?: boolean }).planImplemented).toBeFalsy();
    // dsh + minimal（未挂载 plan-mode）→ 新值夹 false：plan→build 成立
    const dsh = fold([docCard], { type: 'modes.update', current: 'default', available: [], planMode: true }, { ...ctx, planMode: true, engine: 'dsh', agentPreset: 'minimal' });
    expect((dsh[0] as { planImplemented?: boolean }).planImplemented).toBe(true);
    // dsh + standard（挂载 plan-mode）→ 尊重事件：plan→plan 不标记
    const dshStd = fold([docCard], { type: 'modes.update', current: 'default', available: [], planMode: true }, { ...ctx, planMode: true, engine: 'dsh', agentPreset: 'standard' });
    expect((dshStd[0] as { planImplemented?: boolean }).planImplemented).toBeFalsy();
  });

  it('turn.retry.*：脚注定位本回合错误卡并回填；recovered 幂等且按语言', () => {
    let msgs = [err('e1', 4, '网络错误')];
    msgs = fold(msgs, { type: 'turn.retry.scheduled', turnId: 4, retryId: 'r', attempt: 1, maxAttempts: 3, delayMs: 1000, nextAt: 123, message: '网络错误' }, ctx);
    expect((msgs[0] as Extract<UnifiedMessage, { kind: 'error' }>).retry).toMatchObject({ attempt: 1, maxAttempts: 3, nextAt: 123, exhausted: false });
    msgs = fold(msgs, { type: 'turn.retry.exhausted', turnId: 4, retryId: 'r', attempts: 3, message: '网络错误' }, ctx);
    expect((msgs[0] as Extract<UnifiedMessage, { kind: 'error' }>).retry).toMatchObject({ attempt: 3, maxAttempts: 3, exhausted: true });
    // recovered：中文后缀 + 幂等
    msgs = fold(msgs, { type: 'turn.retry.recovered', turnId: 4, retryId: 'r', attempts: 2 }, { ...ctx, lang: 'zh' });
    msgs = fold(msgs, { type: 'turn.retry.recovered', turnId: 4, retryId: 'r', attempts: 2 }, { ...ctx, lang: 'zh' });
    expect((msgs[0] as Extract<UnifiedMessage, { kind: 'error' }>).message).toBe('网络错误（已自动恢复）');
    expect((msgs[0] as Extract<UnifiedMessage, { kind: 'error' }>).retry?.recovered).toBe(true);
    // 英文
    const en = fold([err('e2', 1, 'boom')], { type: 'turn.retry.recovered', turnId: 1, retryId: 'r', attempts: 1 }, { ...ctx, lang: 'en' });
    expect((en[0] as Extract<UnifiedMessage, { kind: 'error' }>).message).toBe('boom (auto-recovered)');
    // cancelled
    const c = fold([err('e3', 1, 'x')], { type: 'turn.retry.cancelled', turnId: 1, retryId: 'r' }, ctx);
    expect((c[0] as Extract<UnifiedMessage, { kind: 'error' }>).retry?.cancelled).toBe(true);
    // 无卡可打 → 原样
    const none = fold([], { type: 'turn.retry.scheduled', turnId: 1, retryId: 'r', attempt: 1, maxAttempts: 3, delayMs: 1, nextAt: 1, message: 'm' }, ctx);
    expect(none).toHaveLength(0);
  });

  it('turn.retry.*：带真实回合号不跨回合改旧卡；-1 卡仍可被认领', () => {
    const ev = {
      type: 'turn.retry.scheduled' as const,
      turnId: 4,
      retryId: 'r',
      attempt: 2,
      maxAttempts: 11,
      delayMs: 1,
      nextAt: 1,
      message: 'm',
    };
    // 上一回合的旧错误卡：不得被本回合的重试事件「复活」成「重试中」
    const old = [err('e-old', 3, '旧错误')];
    expect(fold(old, ev, ctx)).toBe(old);
    // 适配器没给回合号（落 -1）的卡：维持历史口径，可被真实回合号认领
    const legacy = [err('e-legacy', -1, '旧适配器错误')];
    const adopted = fold(legacy, ev, ctx);
    expect((adopted[0] as Extract<UnifiedMessage, { kind: 'error' }>).retry).toMatchObject({ attempt: 2, maxAttempts: 11 });
    // 事件自身也没有回合号（-1）→ 仍取最近一张错误卡（旧行为）
    const noTurn = fold([err('e5', 5, 'x')], { ...ev, turnId: -1 }, ctx);
    expect((noTurn[0] as Extract<UnifiedMessage, { kind: 'error' }>).retry).toMatchObject({ attempt: 2 });
  });

  it('不处理的事件原样返回（同引用）', () => {
    const msgs = [text('t', 1, 'x')];
    const out = fold(msgs, { type: 'commands.update', commands: [] }, ctx);
    expect(out).toBe(msgs);
    const note = fold(msgs, { type: 'session.noteAppended', message: text('n', -1, '公告') }, ctx);
    expect(note).toBe(msgs); // 公告同步走渲染层专属通道，不进折叠（防主进程双写）
  });
});

describe('planDoc 工具件（从渲染层迁入）', () => {
  it('planStreamsAsText 逐引擎显式表态', () => {
    expect(planStreamsAsText('kimi')).toBe(false);
    expect(planStreamsAsText('claude')).toBe(false);
    expect(planStreamsAsText('omp')).toBe(false);
    expect(planStreamsAsText('codex')).toBe(false);
    expect(planStreamsAsText('dsh')).toBe(true);
    expect(planStreamsAsText(undefined)).toBe(true);
  });

  it('★ 与能力表同口径：planStream 声明 unsupported 的引擎必须开正文兜底（否则计划卡两头落空）', () => {
    // 2026-10-01 收口。能力表对 unsupported 的降级说明写的是「计划以普通正文卡呈现
    //（planStreamsAsText 兜底口径）」—— 即那张卡**只能**由本表的正文提升产出。
    // 若这里为 false，该引擎就同时失去「专属通道」与「正文兜底」，用户拿得到方案文本
    // 却永远看不到计划卡。
    for (const e of Object.keys(PLAN_MODE_SUPPORT) as (keyof typeof PLAN_MODE_SUPPORT)[]) {
      const face = ENGINE_CAPABILITIES[e]?.planStream;
      if (face?.state !== 'unsupported') continue;
      expect(planStreamsAsText(e), `${e}: planStream=unsupported 却未开正文兜底`).toBe(true);
    }
  });

  it('★ opencode：planStream 由 unsupported 改 native（plan.update），但无 plan.document → 正文仍须提升', () => {
    // 三处必须一致，缺一条就出不了正文计划卡。
    expect(PLAN_MODE_SUPPORT.opencode).toBe(true); // 计划开关对用户可见
    // 2.2.2 起：todowrite 成功帧归一为 plan.update（待办行条），故该面是 native；
    // 但它**不产 plan.document** —— 方案正文没有原生文档卡，planStreamsAsText
    // 必须保持 true，否则计划模式只剩待办行条、拿不到方案正文卡。
    expect(ENGINE_CAPABILITIES.opencode.planStream.state).toBe('native');
    expect(planStreamsAsText('opencode')).toBe(true);
    // 行为验证：planMode + 像文档的正文 → 仍提升为 planDoc（与 dsh 用例同形状）。
    const long = '# 方案\n\n- 先做 A\n- 再做 B';
    const out = fold([], { type: 'text.delta', turnId: 1, text: long }, { ...ctx, planMode: true, engine: 'opencode' });
    expect((out[0] as { planDoc?: boolean }).planDoc).toBe(true);
  });

  it('★ 流式文档在**段收尾**提升（段起点只见首个 delta，判据永不成立）', () => {
    // 真机实测形态：方案经 107 条 text.delta 流式产出 2088 字。段起点判据只能看到
    // 首个 delta（几个字符），`looksLikePlanDoc` 对它永远为假 —— 若只在段起点判，
    // opencode 的方案正文卡恒不出现（plan.update 是另一条待办行条轴，不产出正文卡）。
    const c = { ...ctx, planMode: true, engine: 'opencode' as const };
    // 逐字流式：首帧只有 "#"，后续逐段追加。
    let msgs = fold([], { type: 'text.delta', turnId: 1, text: '#' }, c);
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: ' 实施方案\n\n' }, c);
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '- 步骤一\n- 步骤二\n' }, c);
    // 收尾前：还没提升（判据只在段收尾跑）。
    expect(msgs.some((m) => m.kind === 'text' && m.planDoc)).toBe(false);
    // 回合收尾 → 文本已完整 → 提升。
    msgs = fold(msgs, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, c);
    const cards = msgs.filter((m) => m.kind === 'text' && m.planDoc);
    expect(cards).toHaveLength(1);
    // 反向对照：非计划模式不得提升（普通回复不该被误判成计划卡）。
    let plain = fold([], { type: 'text.delta', turnId: 1, text: '# 实施方案\n\n- 步骤一\n' }, { ...ctx, planMode: false, engine: 'opencode' });
    plain = fold(plain, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, planMode: false, engine: 'opencode' });
    expect(plain.some((m) => m.kind === 'text' && m.planDoc)).toBe(false);
    // 反向对照：走专属通道的引擎（codex）不得靠正文提升。
    let native = fold([], { type: 'text.delta', turnId: 1, text: '# 实施方案\n\n- 步骤一\n' }, { ...ctx, planMode: true, engine: 'codex' });
    native = fold(native, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, { ...ctx, planMode: true, engine: 'codex' });
    expect(native.some((m) => m.kind === 'text' && m.planDoc)).toBe(false);
  });

  it('collapsePlanDocsPerTurn：只留同回合最新一张', () => {
    const draft = { ...text('a', 1, 'x'), planDoc: true };
    const other = { ...text('b', 2, 'y'), planDoc: true }; // 跨回合不受影响
    const final = { ...text('c', 1, 'z'), planDoc: true };
    const { messages, demotedIds } = collapsePlanDocsPerTurn([draft, other, final], 1);
    expect(demotedIds).toEqual(['a']);
    expect((messages[0] as { planDoc?: boolean }).planDoc).toBe(false);
    expect((messages[1] as { planDoc?: boolean }).planDoc).toBe(true);
    expect((messages[2] as { planDoc?: boolean }).planDoc).toBe(true);
  });

  it('looksLikePlanDoc：裸 JSON/空文不提升', () => {
    expect(looksLikePlanDoc('')).toBe(false);
    expect(looksLikePlanDoc('{"a":1}')).toBe(false);
    expect(looksLikePlanDoc('# 标题')).toBe(true);
    expect(looksLikePlanDoc('- 列表')).toBe(true);
    expect(looksLikePlanDoc('x'.repeat(301))).toBe(true);
  });
});

describe('★ claude turn_end 打 usageRepaired 标（审核发现 P0 的写侧闭合）', () => {
  it('claude 回合产出的 turn_end 带 usageRepaired（读侧修复据此幂等，不再二次差分）', () => {
    const ev = { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } } as EngineEvent;
    const out = foldMessages([], ev, { engine: 'claude', modelId: 'sonnet' } as FoldCtx);
    const row = out.find((m) => m.kind === 'turn_end') as { usageRepaired?: true } | undefined;
    expect(row?.usageRepaired).toBe(true);
  });

  it('非 claude 引擎不打标（其它引擎的 byModel 本就是逐回合口径，误标会掩盖真问题）', () => {
    const ev = { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } } as EngineEvent;
    const out = foldMessages([], ev, { engine: 'omp', modelId: 'gemini-3.8-flash' } as FoldCtx);
    const row = out.find((m) => m.kind === 'turn_end') as { usageRepaired?: true } | undefined;
    expect(row?.usageRepaired).toBeUndefined();
  });
});

describe('★ turn_end 持久化后台任务链终态判据（多阶段 Worked for 折叠）', () => {
  it('backgroundPending / backgroundKind 原样落盘（false 也必须保留，不能当缺省丢弃）', () => {
    const ev = {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
      showStats: true,
    } as EngineEvent;
    const out = foldMessages([], ev, ctx);
    const row = out.find((m) => m.kind === 'turn_end') as { backgroundPending?: boolean; backgroundKind?: string } | undefined;
    expect(row?.backgroundPending).toBe(false);
    expect(row?.backgroundKind).toBe('task');
  });

  it('userStopped 权威盖章随 turn_end 落盘（注入回合 stopReason 退化也不丢）', () => {
    const ev = {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
      userStopped: true,
      showStats: true,
    } as EngineEvent;
    const out = foldMessages([], ev, ctx);
    const row = out.find((m) => m.kind === 'turn_end') as { userStopped?: boolean } | undefined;
    expect(row?.userStopped).toBe(true);
  });

  it('缺省字段不写键（旧引擎/旧消息对象形状不变）', () => {
    const ev = { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } as EngineEvent;
    const out = foldMessages([], ev, ctx);
    const row = out.find((m) => m.kind === 'turn_end') as Record<string, unknown> | undefined;
    expect(row).toBeDefined();
    expect('backgroundPending' in (row ?? {})).toBe(false);
    expect('backgroundKind' in (row ?? {})).toBe(false);
  });
});

describe('★ thinking.promote —— 引擎把「写给用户的正文」当思考块返回（omp narration）', () => {
  const think = (
    id: string,
    turnId: number,
    t: string,
    extra?: Partial<Extract<UnifiedMessage, { kind: 'thinking' }>>,
  ): UnifiedMessage =>
    ({ kind: 'thinking', id, turnId, text: t, streaming: true, createdAt: NOW, ...extra }) as UnifiedMessage;
  const promote = (turnId: number, t: string, messageId?: string): EngineEvent =>
    ({ type: 'thinking.promote', turnId, text: t, ...(messageId !== undefined ? { messageId } : {}) }) as EngineEvent;

  it('整段即正文：原位换 kind 并保住 id（journal 走 put 原位替换，不新增气泡）', () => {
    const seg = think('th1', 1, '这是答复', { messageId: 'm1' });
    const out = fold([seg], promote(1, '这是答复', 'm1'), ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'text', id: 'th1', text: '这是答复', messageId: 'm1' });
  });

  it('推理+正文拼接：按后缀切开，推理留在思考段、正文成段且顺序在后', () => {
    const seg = think('th1', 1, '先想想…这是答复', { messageId: 'm1' });
    const out = fold([seg], promote(1, '这是答复', 'm1'), ctx);
    expect(out.map((m) => m.kind)).toEqual(['thinking', 'text']);
    expect((out[0] as { text: string }).text).toBe('先想想…');
    expect((out[1] as { text: string }).text).toBe('这是答复');
    // 思考段已收尾（该块结束），正文段继承原段的流式态。
    expect((out[0] as { streaming: boolean }).streaming).toBe(false);
    expect((out[1] as { streaming: boolean }).streaming).toBe(true);
  });

  it('相邻两个 narration 块（适配器倒序下发）：两段正文仍按内容顺序落位', () => {
    const seg = think('th1', 1, '推理第一段答复第二段', { messageId: 'm1' });
    let out = fold([seg], promote(1, '答复第二段', 'm1'), ctx);
    out = fold(out, promote(1, '第一段', 'm1'), ctx);
    expect(out.map((m) => ((m.kind === 'text' || m.kind === 'thinking') ? m.text : ''))).toEqual([
      '推理',
      '第一段',
      '答复第二段',
    ]);
  });

  it('后缀命不中 → 原样返回同一引用（绝不把推理内容错当正文）', () => {
    const msgs = [think('th1', 1, '纯推理', { messageId: 'm1' })];
    expect(fold(msgs, promote(1, '答复', 'm1'), ctx)).toBe(msgs);
  });

  it('messageId 不同 → 不动（同回合另一条消息的思考段不得被改判）', () => {
    const msgs = [think('th1', 1, '答复', { messageId: 'm1' })];
    expect(fold(msgs, promote(1, '答复', 'm2'), ctx)).toBe(msgs);
  });

  it('turnId 不同 → 不动（跨回合不误改历史思考段）', () => {
    const msgs = [think('th1', 1, '答复', { messageId: 'm1' })];
    expect(fold(msgs, promote(2, '答复', 'm1'), ctx)).toBe(msgs);
  });

  it('幂等：同一块重复下发不重复切段（第二次已无思考段可命中）', () => {
    const seg = think('th1', 1, '这是答复', { messageId: 'm1' });
    const once = fold([seg], promote(1, '这是答复', 'm1'), ctx);
    expect(fold(once, promote(1, '这是答复', 'm1'), ctx)).toBe(once);
  });

  it('原卡多波次续跑（wave >= 2）：清旧波次 content.text 与 durationMs、保留转录且 wave 单调不倒退', () => {
    const settledWave1 = fold(
      [],
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        toolKind: 'task',
        toolName: 'invoke_subagent',
        status: 'completed',
        content: {
          text: 'Wave 1 完整报告',
          progress: {
            line: 'wave1 done line',
            activity: { at: 4200 },
            transcript: [{ seq: 1, kind: 'text', text: 'Wave 1 转录正文', ts: 10 }],
          },
          subagent: { transcriptIds: ['child-1'], model: 'gemini-4-neon', modelSource: 'engine' },
        },
      },
      { now: () => 5000, uuid },
    );

    // 若 Wave 2 重开帧未附带新 line / activity（甚至不带 progress 对象），也必须清掉 Wave 1 旧进度行与活动标签，同时保留转录
    const reopenedNoProgress = fold(
      settledWave1,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        toolKind: 'task',
        toolName: 'invoke_subagent',
        status: 'in_progress',
        content: {
          background: true,
          receipt: false,
          subagent: { transcriptIds: ['child-1'], wave: 2 },
        },
      },
      { now: () => 5500, uuid },
    );
    const noProgCard = reopenedNoProgress[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(noProgCard.content?.progress?.line).toBeUndefined();
    expect(noProgCard.content?.progress?.activity).toBeUndefined();
    expect(noProgCard.content?.progress?.transcript?.map((e) => e.seq)).toEqual([1]);

    // 再试直接从 completed Wave 1 跳转到 wave=2 且 progress 只含新 transcript（不传 line/activity）的分支
    const reopenedWave2 = fold(
      settledWave1,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        toolKind: 'task',
        toolName: 'invoke_subagent',
        status: 'in_progress',
        content: {
          background: true,
          receipt: false,
          progress: {
            transcript: [{ seq: 2, kind: 'user', text: 'Wave 2 追问', ts: 6000 }],
          },
          subagent: { transcriptIds: ['child-1'], wave: 2 },
        },
      },
      { now: () => 6000, uuid },
    );
    const wave2Card = reopenedWave2[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(wave2Card.status).toBe('in_progress');
    expect('text' in (wave2Card.content ?? {})).toBe(false);
    expect(wave2Card.content?.progress?.line).toBeUndefined();
    expect(wave2Card.content?.progress?.activity).toBeUndefined();
    expect(wave2Card.durationMs).toBeUndefined();
    expect(wave2Card.content?.subagent?.wave).toBe(2);
    expect(wave2Card.content?.progress?.transcript?.map((e) => e.seq)).toEqual([1, 2]);

    // 迟到/漏传 wave 的中间进度帧不得把 wave=2 倒退回 1
    const liveStep = fold(
      reopenedWave2,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        status: 'completed',
        content: {
          text: 'Wave 2 新报告',
          subagent: { transcriptIds: ['child-1'] },
        },
      },
      { now: () => 9000, uuid },
    );
    const settledWave2 = liveStep[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(settledWave2.content?.subagent?.wave).toBe(2);
    expect(settledWave2.content?.text).toBe('Wave 2 新报告');
    // 从 Wave 2 重开时刻（6000）而非 Wave 1 createdAt（5000）计算回退耗时
    expect(settledWave2.durationMs).toBe(3000);

    // 若从 Wave 2 completed (3000ms) 直跳 Wave 3 completed（未经过 in_progress 重开），亦不得沿用 Wave 2 陈旧 durationMs
    const jumpWave3 = fold(
      liveStep,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        status: 'completed',
        content: {
          text: 'Wave 3 直结报告',
          subagent: { transcriptIds: ['child-1'], wave: 3 },
        },
      },
      { now: () => 9500, uuid },
    );
    const settledWave3 = jumpWave3[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(settledWave3.content?.subagent?.wave).toBe(3);
    expect(settledWave3.durationMs).toBe(0);

    // 经 JSON 持久化序列化往返后（模拟重启/驱逐重载），reopenedAt 仍保留且 Wave 4 结算与 turn.ended 兜底不再退回 createdAt
    const reopenedWave4 = fold(
      liveStep,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        status: 'in_progress',
        content: {
          background: true,
          subagent: { transcriptIds: ['child-1'], wave: 4 },
        },
      },
      { now: () => 12_000, uuid },
    );
    const persisted = JSON.parse(JSON.stringify(reopenedWave4)) as UnifiedMessage[];
    const settledAfterReload = fold(
      persisted,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        status: 'completed',
        content: {
          text: 'Wave 4 重载后结清',
          subagent: { transcriptIds: ['child-1'], wave: 4 },
        },
      },
      { now: () => 13_500, uuid },
    );
    const settledW4Msg = settledAfterReload[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(settledW4Msg.durationMs).toBe(1500);
    expect('reopenedAt' in settledW4Msg).toBe(false);

    // 拆卡重试（runEpoch 1 → 2）重开时清旧 durationMs，并在 turn.ended 兜底按重开时刻起算
    const epochReopened = fold(
      settledAfterReload,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'sub-w1',
        status: 'in_progress',
        content: {
          subagent: { transcriptIds: ['child-1'], runEpoch: 2, wave: 4 },
        },
      },
      { now: () => 20_000, uuid },
    );
    expect((epochReopened[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).durationMs).toBeUndefined();
    const turnEndedAbort = fold(
      epochReopened,
      { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' },
      { now: () => 22_000, uuid, aborted: true },
    );
    const abortedMsg = turnEndedAbort[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(abortedMsg.status).toBe('canceled');
    expect(abortedMsg.durationMs).toBe(2000);
  });
});

describe('★ text.continued —— 已 stop 正文在 todo_reminder 续跑时原子落标', () => {
  const continued = (turnId: number, messageId: string): EngineEvent =>
    ({ type: 'text.continued', turnId, messageId, reason: 'todo_reminder' }) as EngineEvent;

  it('命中同 turnId + 同 messageId 非 planDoc 非空正文：置 continuedAfterStop 并同步关掉 streaming', () => {
    let msgs = fold([], { type: 'text.delta', turnId: 1, text: '完整方案', messageId: 'msg-324' }, ctx);
    msgs = fold(
      msgs,
      { type: 'text.delta', turnId: 1, text: '计划卡正文', messageId: 'msg-324' },
      ctx,
    );
    const withPlanDoc = [
      msgs[0]!,
      { ...msgs[1]!, id: 'plan-doc', planDoc: true } as UnifiedMessage,
      { kind: 'text', id: 'blank', turnId: 1, text: '   ', streaming: true, messageId: 'msg-324', createdAt: NOW } as UnifiedMessage,
      { kind: 'text', id: 'other-turn', turnId: 2, text: '其他回合', streaming: false, messageId: 'msg-324', createdAt: NOW } as UnifiedMessage,
      { kind: 'text', id: 'other-msg', turnId: 1, text: '其他消息', streaming: false, messageId: 'msg-999', createdAt: NOW } as UnifiedMessage,
    ];
    const out = fold(withPlanDoc, continued(1, 'msg-324'), ctx);
    expect(out[0]).toMatchObject({ kind: 'text', streaming: false, continuedAfterStop: 'todo_reminder' });
    // planDoc / 空白 / 异 turnId / 异 messageId 保持原引用不动
    expect(out[1]).toBe(withPlanDoc[1]);
    expect(out[2]).toBe(withPlanDoc[2]);
    expect(out[3]).toBe(withPlanDoc[3]);
    expect(out[4]).toBe(withPlanDoc[4]);

    // 幂等 + 未命中零拷贝（返回原数组引用）
    expect(fold(out, continued(1, 'msg-324'), ctx)).toBe(out);
    expect(fold(out, continued(1, 'missing-id'), ctx)).toBe(out);
  });

  it('先 text.continued 后 plan.update（含 entries 未变早退）仍保留落标，且 planEntriesEqual 时返回原数组引用', () => {
    const entries = [{ content: 't1', status: 'pending' as const }];
    let msgs = fold([], { type: 'plan.update', turnId: 1, entries }, ctx);
    msgs = fold(msgs, { type: 'text.delta', turnId: 1, text: '主方案', messageId: 'msg-324' }, ctx);
    msgs = fold(msgs, continued(1, 'msg-324'), ctx);
    expect(msgs[1]).toMatchObject({ kind: 'text', streaming: false, continuedAfterStop: 'todo_reminder' });

    const afterPlan = fold(msgs, { type: 'plan.update', turnId: 1, entries }, ctx);
    expect(afterPlan).toBe(msgs);
    expect(afterPlan[1]).toMatchObject({ continuedAfterStop: 'todo_reminder' });
  });

  it('mergeToolContent：隐式 runEpoch（未标 = 1）切到显式 runEpoch=2 时清除旧代次 transcriptRef/transcriptCount', () => {
    const prev: UnifiedMessage[] = [
      {
        kind: 'tool_call',
        id: 'tc-epoch',
        turnId: 1,
        toolCallId: 'call-epoch',
        title: 'subagent',
        toolKind: 'task',
        status: 'completed',
        content: {
          subagent: { name: 'worker' },
          progress: {
            line: 'done',
            transcriptRef: '0123456789abcdef0123456789abcdef.json',
            transcriptCount: 42,
          },
        },
        createdAt: NOW,
      },
    ];
    const next = fold(
      prev,
      {
        type: 'tool.upsert',
        turnId: 2,
        toolCallId: 'call-epoch',
        status: 'in_progress',
        content: {
          subagent: { name: 'worker', runEpoch: 2 },
          progress: { line: 'epoch 2 running' },
        },
      },
      ctx,
    );
    const card = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(card.content?.subagent?.runEpoch).toBe(2);
    expect(card.content?.progress?.transcriptRef).toBeUndefined();
    expect(card.content?.progress?.transcriptCount).toBeUndefined();
  });
});
