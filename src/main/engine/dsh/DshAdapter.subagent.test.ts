/**
 * dsh 子代理任务卡回归 —— 真实链路：原始 wire 帧经 `normalizeFollowItem` 归一化后
 * 直灌适配器，不打桩协议面。
 *
 * 事故：DSH 父流**自带**子代理事实（`subagent/catalog` 创建 + `subagent-settled`
 * 结算），但适配器只把 `subagent` 工具当普通工具卡（`mapToolKind` 返回值域无 `task`），
 * 于是「模型确实派了两个子代理、还跑完了一个」在双端界面上只剩一条标题为 `subagent`
 * 的工具行 —— 用户看着卡面问「这个对话里有 subagent？但没显示 subagent 卡？」。
 *
 * 关键协议事实（实测 `~/.dsh/sessions/--D-ai-agent-cyberslots--/fea0fa99…`）：
 *   · 帧序 `tool/call`(217) → `subagent/catalog`(219) → `tool/result`(220)；
 *   · 父流**没有** callId ↔ childId 的显式关联，只有 `label === description` 与
 *     结果文本 `started subagent <childId>` 两条线索；
 *   · 结算通知 `user/message{source:{kind:'subagent-settled'}}` 是唯一可靠终态。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem, subagentSettlementStatus, type DshNormalizedEvent, type DshSubagentAddressMode } from './protocol';
import type { DshMuxListener } from './DshServerHost';
import type { ToolUpsertEvent } from '../toolCard';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

/** 原始 SessionWireEvent 帧（{type, seq, time, data}）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

interface Harness {
  events: EngineEvent[];
  feed: (frame: Record<string, unknown>) => void;
}

const adapters: DshAdapter[] = [];

/** 子会话实时流桩：childId → 监听器（宿主 `subscribeSubagent` 的测试替身）。 */
const childListeners = new Map<string, (evt: DshNormalizedEvent) => void>();

/** 喂一帧子会话**原始 wire 帧** —— 走生产同路径 `normalizeFollowItem` 后投监听器。 */
function feedChild(childId: string, frame: Record<string, unknown>): void {
  const fn = childListeners.get(childId);
  if (!fn) throw new Error(`child ${childId} 无监听器 —— 子流未开`);
  const evt = normalizeFollowItem(childId, frame);
  if (evt) fn(evt);
}

class SubagentTestHost extends FakeDshHost {
  override subscribeSubagent(
    _parentSessionId: string,
    childId: string,
    _mode: DshSubagentAddressMode,
    listener: DshMuxListener,
  ): () => void {
    childListeners.set(childId, listener);
    return () => childListeners.delete(childId);
  }
}

function makeAdapter(): Harness {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new SubagentTestHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
  };
}

function upserts(events: EngineEvent[]): ToolUpsertEvent[] {
  return events.filter((e): e is ToolUpsertEvent => e.type === 'tool.upsert');
}

/** 真实抓取的派发帧形（description + prompt 是全部入参）。 */
function dispatchFrame(seq: number, callId: string, description: string, prompt: string): Record<string, unknown> {
  return wire('tool/call', seq, {
    turn: 1, step: 31, callId, name: 'subagent', arguments: JSON.stringify({ description, prompt }),
  });
}

/** `subagent/catalog` 创建事实（载荷无 callId —— 这正是要缝合的缺口）。 */
function catalogFrame(seq: number, childId: string, label: string, mode = 'continuable', name?: string): Record<string, unknown> {
  return wire('subagent/catalog', seq, {
    version: name === undefined ? 0 : 3,
    childId,
    childCreatedAt: 1790752580562,
    mode,
    label,
    ...(name === undefined ? {} : { name }),
  });
}

/** `tool/result`（v4 一等工具消息）。 */
function resultFrame(seq: number, callId: string, text: string, isError = false): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1,
    step: 31,
    message: {
      id: `res-${seq}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError,
    },
  });
}

/** 结算通知 `user/message`（宿主的 `createSettlementMessage` 形态）。 */
function settledFrame(seq: number, childId: string, summary: string, closing?: string): Record<string, unknown> {
  return wire('user/message', seq, {
    id: `msg-${seq}`,
    role: 'user',
    content: closing === undefined
      ? [{ type: 'text', text: summary }, { type: 'text', text: 'It left no closing message.' }]
      : [{ type: 'text', text: summary }, { type: 'text', text: 'Its closing message:' }, { type: 'text', text: closing }],
    source: { kind: 'subagent-settled', form: 'notice', summary, senderSessionId: childId },
  });
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  childListeners.clear();
});

const CHILD_A = 'f200d790-af06-4bf0-9b67-5b968b903f79';
const CHILD_B = '2e0e994f-70e9-4d69-8d3d-ecf1598276a5';

describe('dsh 子代理任务卡', () => {
  it('★ 派发即出子代理卡：toolKind=task + 任务书 + 派发回执，且保持 in_progress', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Map v2 event system', 'You are doing protocol reconnaissance.'));
    h.feed(catalogFrame(3, CHILD_A, 'Map v2 event system'));
    h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));

    const cards = upserts(h.events);
    // 判据锚点：渲染层三处（桌面 MessageItem / 手机 TurnParts / 远端 toRemoteTaskView）
    // 都靠它分派到 TaskCard —— 丢了就掉回普通工具行（本事故的根因）。
    expect(cards[0]?.toolKind).toBe('task');
    expect(cards[0]?.toolName).toBe('subagent');
    expect(cards[0]?.title).toBe('Map v2 event system');
    expect(cards[0]?.content?.taskPrompt).toBe('You are doing protocol reconnaissance.');
    expect(cards[0]?.content?.taskPromptTruncated).toBe(false);
    expect(cards[0]?.content?.background).toBe(true);
    // 派发回执 ≠ 结果：卡不得被回执收成 completed（真实终态由结算通知驱动）。
    expect(cards.map((c) => c.status)).toEqual(['in_progress', undefined]);
    expect(cards[1]?.content?.receipt).toBe(true);
    expect(cards.every((c) => c.status !== 'completed')).toBe(true);
  });

  const bgStatus = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

  it('★ continuable 回执入后台账本：主回合挂起，权威结算按 childId 出账且幂等', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Map v2 event system', 'recon'));
    h.feed(catalogFrame(3, CHILD_A, 'Map v2 event system'));
    h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));

    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending, e.title])).toEqual([
      ['started', 1, 0, 'Map v2 event system'],
    ]);
    h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));
    const ended = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended?.backgroundPending).toBe(true);

    const summary = `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`;
    h.feed(settledFrame(6, CHILD_A, summary, 'done'));
    h.feed(settledFrame(7, CHILD_A, summary, 'done'));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 0],
    ]);
  });

  it('★ 0.2.2-alpha.3：回执是名字不是 childId —— 账本按 catalog childId 登记/结算，卡面带 name', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Map v2 event system', 'recon'));
    // v3 catalog：childId 仍是权威寻址键，name 是同级唯一展示名。
    h.feed(catalogFrame(3, CHILD_A, 'Map v2 event system', 'continuable', 'agent-1'));
    // 新版回执 = `started subagent <name>`（不是 UUID）。旧实现会把 `agent-1`
    // 当 childId 登记 → 结算按真 childId 永远结不掉（backgroundPending 恒真）。
    h.feed(resultFrame(4, 'call-a', 'started subagent agent-1'));

    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending, e.title])).toEqual([
      ['started', 1, 0, 'Map v2 event system'],
    ]);
    // 认领帧把 name 落到卡面（折叠层保活，后续 model/stats 帧不擦）。
    expect(upserts(h.events).some((c) => c.content?.subagent?.name === 'agent-1')).toBe(true);
    h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));
    const ended = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended?.backgroundPending).toBe(true);

    // 结算通知的 senderSessionId 仍是 childId（宿主只把 subject 换成了名字）。
    const summary = 'Background subagent agent-1 finished and will do no further work unless you send it more.';
    h.feed(settledFrame(6, CHILD_A, summary, 'done'));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 0],
    ]);
  });

  it('★ 结算通知丢失：子会话 turn/end 宽限后只结清后台计数，不伪造卡片完成', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter();
      h.feed(wire('turn/start', 1, { turn: 1 }));
      h.feed(dispatchFrame(2, 'call-a', 'Long review', 'recon'));
      h.feed(catalogFrame(3, CHILD_A, 'Long review'));
      h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));
      h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));

      feedChild(CHILD_A, wire('turn/end', 6, { turn: 1, reason: 'completed' }));
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
        ['started', 1, 0],
        ['terminated', 0, 0],
      ]);
      expect(upserts(h.events).some((c) => c.status === 'completed')).toBe(false);

      h.feed(settledFrame(7, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`, 'done'));
      expect(bgStatus(h.events)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 权威结算在宽限内到达：不被子会话 turn/end 抢先清账，兜底定时器取消', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter();
      h.feed(wire('turn/start', 1, { turn: 1 }));
      h.feed(dispatchFrame(2, 'call-a', 'Ordered review', 'recon'));
      h.feed(catalogFrame(3, CHILD_A, 'Ordered review'));
      h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));
      h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));
      const timerCount = vi.getTimerCount();

      feedChild(CHILD_A, wire('turn/end', 6, { turn: 1, reason: 'completed' }));
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);
      h.feed(settledFrame(7, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`, 'done'));
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
        ['started', 1, 0],
        ['terminated', 0, 0],
      ]);
      expect(vi.getTimerCount()).toBe(timerCount);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bgStatus(h.events)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ catalog 未认领：权威结算仍按 childId 清账，且不凭空完成卡片', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Unclaimed review', 'recon'));
    h.feed(resultFrame(3, 'call-a', `started subagent ${CHILD_A}`));
    h.feed(settledFrame(4, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`, 'done'));

    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 0],
    ]);
    expect(upserts(h.events).some((c) => c.status === 'completed')).toBe(false);
  });

  it('★ 回执先到（旧 UUID 形态）后 catalog 迟到：账本只登记一次（不重复 upsert/刷日志）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Late catalog', 'recon'));
    // 旧版回执先到：catalog 未认领 → UUID 形态兼容兜底登记。
    h.feed(resultFrame(3, 'call-a', `started subagent ${CHILD_A}`));
    // catalog 迟到：认领点再次登记同一 childId → 必须被「已在册」守卫吞掉。
    h.feed(catalogFrame(4, CHILD_A, 'Late catalog'));
    expect(bgStatus(h.events).filter((e) => e.change === 'started')).toHaveLength(1);
  });

  it('★ 宽限内子会话续跑：turn/start 撤销兜底，下一回合终态重新武装', async () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter();
      h.feed(wire('turn/start', 1, { turn: 1 }));
      h.feed(dispatchFrame(2, 'call-a', 'Continued review', 'recon'));
      h.feed(catalogFrame(3, CHILD_A, 'Continued review'));
      h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));
      h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));
      const timerCount = vi.getTimerCount();

      feedChild(CHILD_A, wire('turn/end', 6, { turn: 1, reason: 'completed' }));
      feedChild(CHILD_A, wire('turn/start', 7, { turn: 2 }));
      expect(vi.getTimerCount()).toBe(timerCount);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);

      feedChild(CHILD_A, wire('turn/end', 8, { turn: 2, reason: 'completed' }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
        ['started', 1, 0],
        ['terminated', 0, 0],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 普通子流活动不是 turn 边界：不得武装结算兜底定时器', () => {
    vi.useFakeTimers();
    try {
      const h = makeAdapter();
      h.feed(wire('turn/start', 1, { turn: 1 }));
      h.feed(dispatchFrame(2, 'call-a', 'Streaming review', 'recon'));
      h.feed(catalogFrame(3, CHILD_A, 'Streaming review'));
      h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));
      h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));
      const timerCount = vi.getTimerCount();

      feedChild(CHILD_A, childChunk('still running'));
      expect(vi.getTimerCount()).toBe(timerCount);
      expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ 子会话先于派发回执收尾：迟到回执不得重新挂一笔永久存活账', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Fast review', 'recon'));
    h.feed(catalogFrame(3, CHILD_A, 'Fast review'));
    // 账本在 catalog 认领点登记（权威 childId）—— 子会话先收尾时进入 5s 宽限。
    feedChild(CHILD_A, wire('turn/end', 4, { turn: 1, reason: 'completed' }));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    // 迟到回执（token = UUID）不得再登记第二笔：账本已认领（view 在场）→ 兜底分支跳过。
    h.feed(resultFrame(5, 'call-a', `started subagent ${CHILD_A}`));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
  });

  it('★ 结算通知收卡：终态 + 子代理正文落入 content.text（剥掉宿主信封）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Inventory coupling', 'Audit the adapter.'));
    h.feed(catalogFrame(3, CHILD_B, 'Inventory coupling'));
    h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_B}`));
    const summary = `Background subagent ${CHILD_B} finished and will do no further work unless you send it more.`;
    h.feed(settledFrame(5, CHILD_B, summary, '# Coupling inventory\n\nOpencodeAdapter.ts is 2391 lines.'));

    const settled = upserts(h.events).find((c) => c.status === 'completed');
    expect(settled?.toolCallId).toBe('call-a');
    // 结果正文是**子代理自己写的那段**，不是宿主 summary / 引导行。
    expect(settled?.content?.text).toBe('# Coupling inventory\n\nOpencodeAdapter.ts is 2391 lines.');
    // 浅合并语义：不显式翻回，卡会永远挂着「后台」/「派发回执」徽标（契约 199）。
    expect(settled?.content?.background).toBe(false);
    expect(settled?.content?.receipt).toBe(false);
  });

  it('★ 失败的子代理如实收 failed（不得谎报完成）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Map v2 event system', 'recon'));
    h.feed(catalogFrame(3, CHILD_A, 'Map v2 event system'));
    h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));
    h.feed(settledFrame(5, CHILD_A, `Background subagent ${CHILD_A} failed before it finished.`));

    const failed = upserts(h.events).find((c) => c.status === 'failed');
    expect(failed?.toolCallId).toBe('call-a');
    // 无收尾正文时落**引擎自己的结算陈述**兜底 —— 关键作用是覆盖屏幕上那份**派发回执**：
    // 不覆盖就会让「结果摘要」栏把 `started subagent <id>` 当成结论（真机回放实测到的假结果）。
    expect(failed?.content?.text).toBe(`Background subagent ${CHILD_A} failed before it finished.`);
  });

  it('并发派发各认各的卡：label 精确匹配（不串到兄弟卡上）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Map v2 event system', 'A'));
    h.feed(dispatchFrame(3, 'call-b', 'Inventory coupling', 'B'));
    // 乱序 catalog：先认领后者。
    h.feed(catalogFrame(4, CHILD_B, 'Inventory coupling'));
    h.feed(catalogFrame(5, CHILD_A, 'Map v2 event system'));
    h.feed(settledFrame(6, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`, 'result A'));

    const settled = upserts(h.events).find((c) => c.status === 'completed');
    expect(settled?.toolCallId).toBe('call-a');
    expect(settled?.content?.text).toBe('result A');
  });

  it('未知 mode 的子代理如实标 detached（无终态通道，不得让卡看起来会等到结果）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Legacy child', 'x'));
    h.feed(catalogFrame(3, CHILD_A, 'Legacy child', 'unknown'));

    expect(upserts(h.events).some((c) => c.content?.bgTracking === 'detached')).toBe(true);
  });

  it('★ 外部 provider（mode external，无本地子会话）：不开子会话流，也不标 detached', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-ext', 'External delegation', 'x'));
    h.feed(wire('subagent/catalog', 3, {
      version: 2, childId: CHILD_A, childCreatedAt: 1790752580562, mode: 'external', label: 'External delegation',
    }));

    // catalog v2 的 external = 没有本地 Session 的执行：按子代理地址 follow 必被
    // 服务端拒绝（subagent/catalog-diagnostic: unsupported），开流只会造审计噪音。
    expect(childListeners.has(CHILD_A)).toBe(false);
    // 终态仍由完成通知（subagent-settled）收口，不得提前标 detached 谎称放弃跟踪。
    expect(upserts(h.events).some((c) => c.content?.bgTracking === 'detached')).toBe(false);
  });

  it('控制面工具（send_message / list_agents / interrupt_agent）不铸造成任务卡', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    // 0.2.2-alpha.3 起 send_message / interrupt_agent 的寻址参数是 `agent`（不再是 `agent_id`）。
    h.feed(wire('tool/call', 2, { turn: 1, step: 1, callId: 'call-s', name: 'send_message', arguments: '{"agent":"x","message":"hi"}' }));
    h.feed(wire('tool/call', 3, { turn: 1, step: 1, callId: 'call-l', name: 'list_agents', arguments: '{}' }));

    expect(upserts(h.events).every((c) => c.toolKind !== 'task')).toBe(true);
  });

  it('结算通知的正文剥壳：summary 回声与引导行都不落进结果', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'D', 'p'));
    h.feed(catalogFrame(3, CHILD_A, 'D'));
    h.feed(resultFrame(4, 'call-a', `started subagent ${CHILD_A}`));
    // 宿主把 summary 也放进 content（实测 content[0] 与 source.summary 逐字节相等）。
    h.feed(settledFrame(5, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`, 'the answer'));

    const settled = upserts(h.events).find((c) => c.status === 'completed');
    expect(settled?.content?.text).toBe('the answer');
    expect(settled?.content?.text).not.toContain('Background subagent');
    expect(settled?.content?.text).not.toContain('Its closing message');
  });

  it('★ 结算文案逐条映射终态（命中不了不默认完成）', () => {
    const id = 'child';
    const s = (tail: string): string => `Background subagent ${id} ${tail}`;
    expect(subagentSettlementStatus(s('finished and will do no further work unless you send it more.'))).toBe('completed');
    expect(subagentSettlementStatus(s('finished. It cannot receive follow-up messages.'))).toBe('completed');
    expect(subagentSettlementStatus(s('was stopped before it finished.'))).toBe('canceled');
    expect(subagentSettlementStatus(s('ran out of room before it finished.'))).toBe('failed');
    expect(subagentSettlementStatus(s('failed before it finished.'))).toBe('failed');
    expect(subagentSettlementStatus(s('declined the task.'))).toBe('failed');
    expect(subagentSettlementStatus(s('ended abnormally (weird) before it finished.'))).toBe('failed');
    expect(subagentSettlementStatus('something nobody has seen before')).toBe('unknown');
  });

  it('后台作业结算通知（one-shot 子代理）按 label 收卡', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'One shot task', 'p'));
    h.feed(catalogFrame(3, CHILD_A, 'One shot task', 'one-shot'));
    h.feed(resultFrame(4, 'call-a', 'started background subagent job subagent-1'));
    h.feed(wire('user/message', 5, {
      id: 'msg-5',
      role: 'user',
      content: [{ type: 'text', text: 'background job subagent-1 (subagent: One shot task) finished [status: completed]. Read its output with job_output.' }],
      source: { kind: 'tool-jobs', form: 'notice', summary: 'subagent One shot task [status: completed]' },
    }));

    const settled = upserts(h.events).find((c) => c.status === 'completed');
    expect(settled?.toolCallId).toBe('call-a');
    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 0],
    ]);
  });

  it('未认领的结算/目录事件如实记账，不凭空建卡', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(settledFrame(2, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`));
    h.feed(catalogFrame(3, CHILD_B, 'orphan'));

    expect(upserts(h.events)).toEqual([]);
  });

  it('★ 前台派发就地收卡时，同回合其它待认领派发不受影响（各认各的卡）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    // 两条派发都在等 catalog；前一条是**前台**（结果即产物，不等 catalog 直接收）。
    h.feed(dispatchFrame(2, 'call-fore', '前台任务', 'p1'));
    h.feed(dispatchFrame(3, 'call-bg', '后台任务', 'p2'));
    h.feed(resultFrame(4, 'call-fore', '前台子代理的产出'));

    // 后一条的 catalog 随后到达，仍须认领到自己的卡。
    h.feed(catalogFrame(5, CHILD_B, '后台任务'));
    h.feed(settledFrame(6, CHILD_B, `Background subagent ${CHILD_B} finished and will do no further work unless you send it more.`, '后台产出'));

    const settled = upserts(h.events).filter((c) => c.status === 'completed');
    expect(settled.map((c) => c.toolCallId).sort()).toEqual(['call-bg', 'call-fore']);
    // 两条各自拿到自己的结果，绝不串台。
    const byId = new Map(settled.map((c) => [c.toolCallId, c.content?.text]));
    expect(byId.get('call-fore')).toBe('前台子代理的产出');
    expect(byId.get('call-bg')).toBe('后台产出');
  });

  it('两帧结果都到齐后才认领：catalog 仍按 label 精确对上（不吞掉兄弟卡）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'A 任务', 'pa'));
    h.feed(dispatchFrame(3, 'call-b', 'B 任务', 'pb'));
    h.feed(resultFrame(4, 'call-a', 'started subagent A-CHILD'));
    h.feed(resultFrame(5, 'call-b', 'started subagent B-CHILD'));
    // 乱序认领：两张卡都必须还在待认领队列里。
    h.feed(catalogFrame(6, 'B-CHILD', 'B 任务'));
    h.feed(catalogFrame(7, 'A-CHILD', 'A 任务'));
    h.feed(settledFrame(8, 'A-CHILD', 'Background subagent A-CHILD finished and will do no further work unless you send it more.', 'A 的产出'));

    const settled = upserts(h.events).find((c) => c.status === 'completed');
    expect(settled?.toolCallId).toBe('call-a');
    expect(settled?.content?.text).toBe('A 的产出');
  });

  /**
   * 误认领护栏（契约 212 的独立真实缺陷）。
   *
   * 「能红」自检：把 `attachSubagentCatalog` 的
   * `const pending = at >= 0 ? this.pendingSubagents[at] : undefined;`
   * 改回旧兜底 `const pending = this.pendingSubagents[at >= 0 ? at : 0];`，本用例必红 ——
   * 无 label 的 catalog 会取走索引 0 那张卡：`childListeners.has(CHILD_A)` 转 true
   * （子流错接），且 CHILD_A 的结算通知会把这张卡收成 completed。
   */
  it('★ 无 label 的 catalog（workflow 成员）不认领在途派发卡：宁可记账，绝不串绑 childId', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-a', 'Map v2 event system', 'recon'));
    // workflow 成员的 catalog 载荷**恒无 label**（实测 90/90），且恒早于
    // `tool-workflow/agent-start`（92/92）—— 它到达时队列里那张卡是**别人的**。
    // 旧代码在这里兜底取「最早未认领」（索引 0），把该成员的 childId 绑到了无关卡上。
    h.feed(wire('subagent/catalog', 3, { version: 0, childId: CHILD_A, childCreatedAt: 1790752580562, mode: 'one-shot' }));

    // 可观测量一：子会话实时流**不得**为这个 childId 打开（错流 = 别人的过程流进这张卡）。
    expect(childListeners.has(CHILD_A)).toBe(false);
    // 可观测量二：它**不得**进认领台账 —— 于是它自己的结算通知回找不到卡，
    // 收不了这张卡的终态（错结算 = 卡被别人的结局收走）。
    h.feed(settledFrame(4, CHILD_A, `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`, 'workflow 成员的产出'));
    expect(upserts(h.events).some((c) => c.status === 'completed')).toBe(false);

    // 降级安全：该卡仍走**自己的**正路 —— 未命中**不摘队列**，带 label 的 catalog 照旧精确认领。
    h.feed(catalogFrame(5, CHILD_B, 'Map v2 event system'));
    expect(childListeners.has(CHILD_B)).toBe(true);
    h.feed(settledFrame(6, CHILD_B, `Background subagent ${CHILD_B} finished and will do no further work unless you send it more.`, '这张卡自己的产出'));

    const settled = upserts(h.events).find((c) => c.status === 'completed');
    expect(settled?.toolCallId).toBe('call-a');
    expect(settled?.content?.text).toBe('这张卡自己的产出');
  });
});

/**
 * 结算后**按需读子会话**补明细（模型 + 逐回合过程 + 自耗用量）。
 *
 * 设计依据（用户 2026-09-30 裁定）：dsh 的哲学是「子代理 = 一个独立新对话，要看就
 * 打开它」—— 父侧 `subagentCatalog` 投影**刻意只给** `{id,createdAt,mode,label}`，
 * 模型、过程与用量都不上父流，官方 UI 也只渲染 label+status（另有 openChild）。
 * **上游不会为我们的卡片改这个哲学**，故主动读子会话：结算后**一次**
 * `session/projections(childId)`（不开流，避免事件数随子代理数线性膨胀）。
 * 真机探针已证该调用可读回 `modelSelection.lastUsed` 与 `turnOutline`
 * （见 `.dev/probe-dsh-subagent-session.mjs`）；`tokenUsage` 与 `contextPressure` 同源
 * 注册于 `packages/llm/token-meter`（本程序已在父会话消费 contextPressure，同插件必挂）。
 */
function makeHydratingAdapter(reply: unknown | 'fail'): {
  events: EngineEvent[];
  feed: (frame: Record<string, unknown>) => void;
  urls: string[];
  bodies: string[];
} {
  const events: EngineEvent[] = [];
  const urls: string[] = [];
  const bodies: string[] = [];
  vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
    urls.push(String(url));
    bodies.push(String(init?.body ?? ''));
    const result = reply === 'fail'
      ? { ok: false, error: { code: 'internal', message: 'boom' } }
      : { ok: true, value: reply };
    return new Response(JSON.stringify({ type: 'server-response', rpcId: 'x', result }), { status: 200 });
  });
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new SubagentTestHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    urls,
    bodies,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
  };
}

/** 轮询等待条件成立（补明细是异步的）。 */
async function until(cond: () => boolean, ms = 500): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

const CHILD_PROJ = {
  asOfSeq: 9,
  values: {
    modelSelection: {
      lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
      next: { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    // **两回合**（continuable 子代理被续跑）：逐回合条目必须保住回合边界（见用例注释）。
    turnOutline: [
      { turn: 1, seq: 4, prompt: '只回复 OK', response: 'OK' },
      { turn: 2, seq: 7, prompt: '再核对一遍', response: '复核：无遗漏' },
    ],
    // tokenUsage 投影的 wire 形态 = 四桶 totals（`packages/llm/token-meter` 对本会话
    // assistant/message 用量样本的折叠）。
    tokenUsage: { uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23 },
  },
};

describe('dsh 子代理卡 · 结算后补明细（读子会话）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 结算后补「实际模型（engine 权威）」「逐回合过程」「自耗用量」，且只发一次 RPC', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-h1', '探针子代理', '只回复 OK'));
    h.feed(catalogFrame(3, CHILD_A, '探针子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));

    await until(() => upserts(h.events).some((f) => f.content?.subagent?.model !== undefined));
    const patch = upserts(h.events).filter((f) => f.content?.subagent?.model).at(-1);
    expect(patch?.content?.subagent).toMatchObject({
      model: 'deepseek-official/deepseek-flash',
      modelSource: 'engine', // 权威值，卡面不带「≈ 推断」前缀
      // 用量 = 四桶求和（含缓存上行；引擎自己折叠的总量，卡面按 totalTokens 渲染）
      stats: { totalTokens: 623 },
    });
    // 逐回合过程：每回合的**产出**（response）；seq = 回合号（渲染层按 seq 幂等替换）。
    // 第 2 回合起前置空行 —— 渲染层对相邻同类条目按 delta 语义**直接拼接**，不隔开
    // 回合边界就会消失（`buildTranscriptMessages`）。
    expect(patch?.content?.progress?.transcript).toEqual([
      { seq: 1, kind: 'text', text: 'OK', ts: 0 },
      { seq: 2, kind: 'text', text: '\n\n复核：无遗漏', ts: 0 },
    ]);
    // 进度行取**原始** response 的首行（不经空行装饰，否则末回合行首为空串）。
    expect(patch?.content?.progress?.line).toBe('复核：无遗漏');
    // 只读**子会话**一次，且不开流
    expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(1);
    expect(h.urls.filter((u) => u.includes('remote.mux'))).toHaveLength(0);
    // 请求体必须钉死 **childId**（防把父 sessionId / jobId 误传，那会读到错误的会话）。
    const sent = JSON.parse(h.bodies[0] ?? '{}') as { payload?: { args?: { request?: { sessionId?: string } } } };
    expect(sent.payload?.args?.request?.sessionId).toBe(CHILD_A);
  });

  it('读子会话失败 → 静默（卡维持「引擎未回报」，绝不因此报错或造值）', async () => {
    const h = makeHydratingAdapter('fail');
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-h2', '探针子代理', '只回复 OK'));
    h.feed(catalogFrame(3, CHILD_B, '探针子代理'));
    h.feed(settledFrame(4, CHILD_B, 'subagent finished', 'done'));
    await until(() => h.urls.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(upserts(h.events).some((f) => f.content?.subagent?.model !== undefined)).toBe(false);
    expect(upserts(h.events).some((f) => f.content?.subagent?.stats !== undefined)).toBe(false);
    expect(upserts(h.events).some((f) => f.content?.progress?.transcript !== undefined)).toBe(false);
  });

  it('子代理还没发过请求（只有 next、无 lastUsed）→ 不报模型，也不造过程', async () => {
    const h = makeHydratingAdapter({ values: { modelSelection: { next: { provider: 'p', model: 'm' } } } });
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-h3', '空子代理', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '空子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));
    await until(() => h.urls.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(upserts(h.events).some((f) => f.content?.subagent?.model !== undefined)).toBe(false);
    expect(upserts(h.events).some((f) => f.content?.subagent?.stats !== undefined)).toBe(false);
  });

  it('用量四桶全零 → 只补模型，不产 stats（绝不填 0 冒充「测到了」）', async () => {
    const h = makeHydratingAdapter({
      values: {
        modelSelection: { lastUsed: { provider: 'p', model: 'm' } },
        tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      },
    });
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-h4', '零用量子代理', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '零用量子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));
    await until(() => upserts(h.events).some((f) => f.content?.subagent?.model !== undefined));
    const patch = upserts(h.events).filter((f) => f.content?.subagent?.model).at(-1);
    expect(patch?.content?.subagent).toMatchObject({ model: 'p/m' });
    expect(patch?.content?.subagent).not.toHaveProperty('stats');
  });

  it('前台就地收卡（结果即产物）：同一收卡漏斗触发补明细', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-fg', '前台子代理', '帮我查'));
    h.feed(catalogFrame(3, CHILD_A, '前台子代理'));
    // 非回执形态的工具结果 → `settleSubagentDispatch` 第二分支（前台就地收卡）
    h.feed(resultFrame(4, 'call-fg', '前台子代理的最终产出'));
    await until(() => upserts(h.events).some((f) => f.content?.subagent?.model !== undefined));
    const patch = upserts(h.events).filter((f) => f.content?.subagent?.model).at(-1);
    expect(patch?.content?.subagent).toMatchObject({ model: 'deepseek-official/deepseek-flash' });
    expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(1);
  });

  it('★ 子代理自耗用量并入父回合统计（此前只写卡面 stats、用量面板整笔漏计）', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-book', '计量子代理', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '计量子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));
    await until(() => h.urls.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    // 父回合仍在途 → 子代理自耗并入同一 `turn.ended` 行（不是只挂卡面）。
    h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));
    const ended = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    // 四桶互斥归一：input 500 + cacheRead 100 = 600 总上行，output 23（reasoning 已折叠）。
    expect(ended?.usage).toMatchObject({ inputTokens: 600, cachedInputTokens: 100, outputTokens: 23 });
    // 已并入本回合 → 携带池必须为空，绝不双计。
    expect(adapters.at(-1)?.takeBackgroundUsage?.()).toBeUndefined();
  });

  it('★ 父回合已收尾后才结算的子代理 → 自耗用量进携带池，不丢也不污染上一回合', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-bg-book', '后台计量子代理', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '后台计量子代理'));
    h.feed(wire('turn/end', 4, { turn: 1, reason: 'completed' }));
    h.feed(settledFrame(5, CHILD_A, 'subagent finished', 'done'));
    await until(() => h.urls.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    const ended = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended?.usage).toBeUndefined();
    const carried = adapters.at(-1)?.takeBackgroundUsage?.();
    expect(carried).toMatchObject({ inputTokens: 600, cachedInputTokens: 100, outputTokens: 23 });
    expect(adapters.at(-1)?.takeBackgroundUsage?.()).toBeUndefined();
  });

  it('★ continuable 子代理二次结算：按累计差补新增量，绝不整份重计/漏计', async () => {
    const proj = JSON.parse(JSON.stringify(CHILD_PROJ)) as typeof CHILD_PROJ;
    const h = makeHydratingAdapter(proj);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-cont', '续跑子代理', 'first'));
    h.feed(catalogFrame(3, CHILD_A, '续跑子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));
    await until(() => h.urls.filter((u) => u.includes('session/projections')).length >= 1);
    await new Promise((r) => setTimeout(r, 30));

    // 子会话续跑后累计值增长：首轮 500/100/0/23，次轮 1000/200/50/77。
    proj.values.tokenUsage = {
      uncachedInputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: 50,
      outputTokens: 77,
    };
    h.feed(settledFrame(5, CHILD_A, 'subagent finished again', 'done2'));
    await until(() => h.urls.filter((u) => u.includes('session/projections')).length >= 2);
    await new Promise((r) => setTimeout(r, 30));

    h.feed(wire('turn/end', 6, { turn: 1, reason: 'completed' }));
    const ended = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    // 只应有第二轮累计值 1250 上行 / 77 下行；不能是 623 + 1327（整份重计），
    // 也不能只留首轮 623（漏掉续跑新增量）。
    expect(ended?.usage).toMatchObject({ inputTokens: 1250, cachedInputTokens: 200, outputTokens: 77 });
    expect(adapters.at(-1)?.takeBackgroundUsage?.()).toBeUndefined();
  });

  it('★ workflow 成员即使被误认领，也只入账一次（普通/工作流两路共用累计表）', () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    const rawAdapter = adapters.at(-1)!;
    const seam = dshAdapterSeam(rawAdapter);
    seam.workflowChildIds.add(CHILD_A);
    const detail = { usage: { input: 500, cacheRead: 100, cacheWrite: 0, output: 23 } };
    // 误认领先走普通子代理通道（本用例无在途回合 → 携带池）—— 入账一次。
    seam.bookChildUsage(CHILD_A, detail, 'turn-or-background');
    // workflow 通道再喂**同一份累计快照** → 增量为 0，绝不双计（契约 213 防双计优先）。
    seam.bookChildUsage(CHILD_A, detail, 'background');
    expect(rawAdapter.takeBackgroundUsage?.()).toMatchObject({ inputTokens: 600, outputTokens: 23 });
    expect(rawAdapter.takeBackgroundUsage?.()).toBeUndefined();
    // 建一个 adapter 只为复用清理；不消费 h。
    expect(h.urls).toHaveLength(0);
  });

  it('重复结算：不重发卡面，但补读累计用量；同一快照差为 0 不双计', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-dup', '重复结算', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '重复结算'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));
    await until(() => h.urls.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    const cardCount = upserts(h.events).length;
    // 第二次结算必须再读一次累计投影（continuable 可能已增长），但不重发卡面。
    h.feed(settledFrame(5, CHILD_A, 'subagent finished again', 'done2'));
    await until(() => h.urls.filter((u) => u.includes('session/projections')).length >= 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(upserts(h.events)).toHaveLength(cardCount);
    h.feed(wire('turn/end', 6, { turn: 1, reason: 'completed' }));
    const ended = h.events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended?.usage).toMatchObject({ inputTokens: 600, cachedInputTokens: 100, outputTokens: 23 });
  });
});

// ---------------------------------------------------------------- 子会话实时流

/** 子会话打开快照（`session/follow` 的 subagent 地址首帧；投影携生效路由）。 */
function childSnapshot(next: { provider: string; model: string }, cursor = 3): Record<string, unknown> {
  return { type: 'snapshot', cursor, records: [], projections: { values: { modelSelection: { next, lastUsed: null } } } };
}

/** 子会话 assistant 增量帧（进程内实时面；`chunk.type='text-delta'`）。 */
function childChunk(text: string, index = 0): Record<string, unknown> {
  return { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 1, index, time: 1, chunk: { type: 'text-delta', text } } };
}

describe('dsh 子代理卡 · 子会话实时流（运行中可见）', () => {
  it('★ 认领即开流：模型早出；正文增量与工具调用**收卡前**进过程流', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ); // 带 urls 台账（断「运行中不发 projections」）
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-s1', '实时子代理', '查一下'));
    h.feed(catalogFrame(3, CHILD_A, '实时子代理'));
    // 认领即开子流（官方 openChild 同款通道）。
    expect(childListeners.has(CHILD_A)).toBe(true);

    // 打开快照 → 模型徽标早出（生效路由，engine 权威口径）。
    feedChild(CHILD_A, childSnapshot({ provider: 'workbuddy', model: 'global:deepseek-v4.1-flash' }));
    expect(upserts(h.events).some((f) => f.content?.subagent?.model === 'workbuddy/global:deepseek-v4.1-flash')).toBe(true);

    // 正文增量 ×2 → 工具调用（结构事件冲刷在途尾条）。
    feedChild(CHILD_A, childChunk('正在读源码', 0));
    feedChild(CHILD_A, childChunk('…并核对', 1));
    feedChild(CHILD_A, wire('tool/call', 31, { turn: 1, step: 1, callId: 'ct-1', name: 'read', arguments: '{"path":"a.ts"}' }));

    const frames = upserts(h.events).filter((f) => f.content?.progress?.transcript);
    const texts = frames.flatMap((f) => f.content!.progress!.transcript ?? []).filter((e) => e.kind === 'text');
    /** 收敛帧里的正文条目给的是**当前全文**（消息表按 seq 整体替换 —— 发增量会丢前面）。 */
    expect(texts.at(-1)?.text).toBe('正在读源码…并核对');
    expect(
      upserts(h.events).some((f) => (f.content?.progress?.transcript ?? []).some((e) => e.kind === 'tool_call' && e.toolCallId === 'ct-1')),
    ).toBe(true);
    // 收卡前（未 feed settledFrame）就有进度行 —— 这就是「运行中可见」。
    expect(frames.at(-1)?.content?.progress?.line).toBe('正在读源码…并核对');
    // 全程**没有**读过一次 projections（运行中走流，不走轮询/一次性读）。
    expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(0);
  });

  it('★ 收卡：流先收（退订 + 尾条冲刷）；补明细不覆盖流式过程（只补模型/用量）', async () => {
    const h = makeHydratingAdapter(CHILD_PROJ);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-s2', '实时收尾', '查'));
    h.feed(catalogFrame(3, CHILD_A, '实时收尾'));
    feedChild(CHILD_A, childChunk('流式正文一'));
    feedChild(CHILD_A, childChunk('二'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));

    // 流已收：监听器退订（宿主台账摘除）。
    expect(childListeners.has(CHILD_A)).toBe(false);
    await until(() => upserts(h.events).some((f) => f.content?.subagent?.stats !== undefined));
    const last = upserts(h.events).at(-1);
    // 补明细帧：模型（权威 lastUsed）+ 用量在；**progress 不在** —— 流式全文（seq 体系
    // 与 turnOutline 不同）绝不被预览反向覆盖。
    expect(last?.content?.subagent).toMatchObject({
      model: 'deepseek-official/deepseek-flash',
      stats: { totalTokens: 623 },
    });
    expect(last?.content?.progress).toBeUndefined();
  });

  it('双通道防双显：本段已有增量流 → assistant 结算文本不再重复补一遍', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-s3', '防双显', '查'));
    h.feed(catalogFrame(3, CHILD_A, '防双显'));
    feedChild(CHILD_A, childChunk('同一段正文'));
    // 结算文本与增量同源（生产常态）：不得再 push 一遍（否则条目里出现两遍）。
    feedChild(CHILD_A, wire('assistant/message', 7, {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '同一段正文' }] },
    }));
    // 结构事件强制冲刷在途尾条（尾沿节流窗口内不会自己发）—— 收敛帧给出**当前全文**，
    // 这才是防双显的观测点（只看首帧会被节流掩盖）。
    feedChild(CHILD_A, wire('tool/call', 8, { turn: 1, step: 1, callId: 'ct-x', name: 'read', arguments: '{}' }));
    const texts = upserts(h.events)
      .flatMap((f) => f.content?.progress?.transcript ?? [])
      .filter((e) => e.kind === 'text');
    expect(texts.at(-1)?.text).toBe('同一段正文');
  });

  it('本段无增量（非流式 provider）→ 结算文本兜底补上，绝不漏内容', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-s4', '兜底', '查'));
    h.feed(catalogFrame(3, CHILD_A, '兜底'));
    feedChild(CHILD_A, wire('assistant/message', 5, {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '无增量的结算正文' }] },
    }));
    // 同上：结构事件冲刷收敛帧（观测当前全文）。
    feedChild(CHILD_A, wire('tool/call', 6, { turn: 1, step: 1, callId: 'ct-y', name: 'read', arguments: '{}' }));
    const texts = upserts(h.events)
      .flatMap((f) => f.content?.progress?.transcript ?? [])
      .filter((e) => e.kind === 'text');
    expect(texts.at(-1)?.text).toBe('无增量的结算正文');
  });

  it('子流被服务端拒绝（streamError）→ 收流退订，卡面如实不补；不误伤父流', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-s5', '被拒', '查'));
    h.feed(catalogFrame(3, CHILD_A, '被拒'));
    const fn = childListeners.get(CHILD_A);
    expect(fn).toBeTruthy();
    fn!({ kind: 'streamError', sessionId: CHILD_A, message: 'subagent-address-mismatch' });
    expect(childListeners.has(CHILD_A)).toBe(false);
    // 广播型错误（无 sessionId）不属于本流：不得收流。
    const h2 = makeAdapter();
    h2.feed(wire('turn/start', 1, { turn: 1 }));
    h2.feed(dispatchFrame(2, 'call-s6', '广播', '查'));
    h2.feed(catalogFrame(3, CHILD_B, '广播'));
    childListeners.get(CHILD_B)!({ kind: 'streamError', message: 'events stream down' });
    expect(childListeners.has(CHILD_B)).toBe(true);
  });

  it('★ m4 拒流**不再补帧**：被拒时在途尾条也不冲刷（被拒的流不配再上卡）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-m4', '拒流', '查'));
    h.feed(catalogFrame(3, CHILD_A, '拒流'));
    feedChild(CHILD_A, childChunk('已落卡正文', 0)); // 首推即刻落帧
    feedChild(CHILD_A, childChunk('在途未落', 1)); // 尾沿窗口内挂起
    const before = upserts(h.events).length;
    childListeners.get(CHILD_A)!({ kind: 'streamError', sessionId: CHILD_A, message: 'denied' });
    // 关闭闸先于 close() 冲刷生效 → 计数不动（无「被拒还补一帧」）。
    expect(upserts(h.events).length).toBe(before);
    expect(childListeners.has(CHILD_A)).toBe(false);
  });

  it('★ m1 断线重连基线：只补缺口（startsWith 才补尾段，绝不重发已显内容）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-m1', '重连', '查'));
    h.feed(catalogFrame(3, CHILD_A, '重连'));
    feedChild(CHILD_A, childChunk('前半段', 0));
    // 重连：第二次快照（有 seq 台账 → 回放事件），基线 = 同 attempt 的累积全文。
    feedChild(CHILD_A, {
      type: 'snapshot',
      cursor: 9,
      records: [],
      projections: { values: {} },
      assistantStream: {
        revision: 3,
        activeAttempt: {
          attemptId: 'att-1',
          startedAfterSeq: 3,
          turn: 1,
          step: 1,
          nextIndex: 2,
          stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['前半段', '后半段填补'] }],
        },
      },
    });
    feedChild(CHILD_A, wire('tool/call', 10, { turn: 1, step: 1, callId: 'ct-b', name: 'read', arguments: '{}' }));
    const texts = upserts(h.events)
      .flatMap((f) => f.content?.progress?.transcript ?? [])
      .filter((e) => e.kind === 'text');
    // 缺口补齐且无重复（'前半段' 只出现一次）。
    expect(texts.at(-1)?.text).toBe('前半段后半段填补');
  });

  it('★ m2 结构边界复位：旧段结算帧丢失后，新段无增量仍走结算兜底', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-m2', '跨段', '查'));
    h.feed(catalogFrame(3, CHILD_A, '跨段'));
    feedChild(CHILD_A, childChunk('步骤一有增量')); // deltaSeen=true，结算帧「丢失」
    feedChild(CHILD_A, wire('tool/call', 10, { turn: 1, step: 1, callId: 'ct-a', name: 'read', arguments: '{}' }));
    // 新段（无增量）直接结算 —— 若不随结构边界复位，这里会被旧段的 deltaSeen 吞掉。
    feedChild(CHILD_A, wire('assistant/message', 11, {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: '步骤二结算兜底' }] },
    }));
    feedChild(CHILD_A, wire('tool/call', 12, { turn: 1, step: 2, callId: 'ct-b', name: 'read', arguments: '{}' }));
    const texts = upserts(h.events)
      .flatMap((f) => f.content?.progress?.transcript ?? [])
      .filter((e) => e.kind === 'text');
    expect(texts.at(-1)?.text).toBe('步骤二结算兜底');
  });

  it('★ dispose：子流全退订（宿主台账摘除）', async () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-d1', 'dispose', '查'));
    h.feed(catalogFrame(3, CHILD_A, 'dispose'));
    expect(childListeners.has(CHILD_A)).toBe(true);
    await adapters.at(-1)!.dispose();
    expect(childListeners.has(CHILD_A)).toBe(false);
  });

  it('★ 认领帧经 ToolCardController 进账：unknown + name 在 completed 终态帧全量保留', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-u1', '未知模式', '查'));
    h.feed(catalogFrame(3, CHILD_A, '未知模式', 'unknown', 'reviewer'));
    h.feed(resultFrame(4, 'call-u1', 'started subagent reviewer'));

    const summary = `Background subagent ${CHILD_A} finished and will do no further work unless you send it more.`;
    h.feed(settledFrame(5, CHILD_A, summary, 'done'));

    const completedCard = upserts(h.events).find(
      (c) => c.toolCallId === 'call-u1' && c.status === 'completed',
    );
    expect(completedCard?.content?.subagent?.name).toBe('reviewer');
    expect(completedCard?.content?.bgTracking).toBe('detached');
  });

  it('★ 结算后补明细把 sessionStats.toolCalls 透传为 subagent.stats.totalToolUseCount（含显式 0）', async () => {
    const withTools = JSON.parse(JSON.stringify(CHILD_PROJ)) as typeof CHILD_PROJ & {
      values: { sessionStats?: { toolCalls?: number } };
    };
    withTools.values.sessionStats = { toolCalls: 6 };
    const h = makeHydratingAdapter(withTools);
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-tools', '带工具子代理', '查'));
    h.feed(catalogFrame(3, CHILD_A, '带工具子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));

    await until(() => upserts(h.events).some((f) => f.content?.subagent?.stats !== undefined));
    const patch = upserts(h.events).filter((f) => f.content?.subagent?.stats !== undefined).at(-1);
    expect(patch?.content?.subagent?.stats).toEqual({ totalTokens: 623, totalToolUseCount: 6 });

    const zeroToolsOnly = {
      values: {
        modelSelection: { lastUsed: { provider: 'p', model: 'm' } },
        tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        sessionStats: { toolCalls: 0 },
      },
    };
    const hZero = makeHydratingAdapter(zeroToolsOnly);
    hZero.feed(wire('turn/start', 1, { turn: 1 }));
    hZero.feed(dispatchFrame(2, 'call-zero-tools', '零工具子代理', '查'));
    hZero.feed(catalogFrame(3, CHILD_A, '零工具子代理'));
    hZero.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));

    await until(() => upserts(hZero.events).some((f) => f.content?.subagent?.stats !== undefined));
    const patchZero = upserts(hZero.events).filter((f) => f.content?.subagent?.stats !== undefined).at(-1);
    expect(patchZero?.content?.subagent?.stats).toEqual({ totalToolUseCount: 0 });
  });

  it('★ 首次补读失败后重复结算可补回 stats；continuable 续跑增量更新 stats（同值重复仍静默）', async () => {
    let callCount = 0;
    const h = makeHydratingAdapter({} as unknown as Record<string, unknown>);
    vi.stubGlobal('fetch', async (url: string) => {
      h.urls.push(url);
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({ type: 'server-response', rpcId: 'x', result: { ok: false, error: { code: 'e', message: 'tmp' } } }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          type: 'server-response',
          rpcId: 'x',
          result: {
            ok: true,
            value: {
              asOfSeq: 9,
              values: {
                modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } },
                tokenUsage:
                  callCount === 2
                    ? { uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23 }
                    : { uncachedInputTokens: 900, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 50 },
                sessionStats: { toolCalls: callCount === 2 ? 2 : 5 },
              },
            },
          },
        }),
        { status: 200 },
      );
    });
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-retry', '重试子代理', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '重试子代理'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done'));
    await until(() => callCount >= 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(upserts(h.events).some((f) => f.content?.subagent?.stats !== undefined)).toBe(false);

    // 重复结算 #1：恢复 stats
    h.feed(settledFrame(5, CHILD_A, 'subagent finished again', 'done2'));
    await until(() => upserts(h.events).some((f) => f.content?.subagent?.stats?.totalTokens === 623));
    expect(upserts(h.events).at(-1)?.content?.subagent?.stats).toEqual({ totalTokens: 623, totalToolUseCount: 2 });

    // 重复结算 #2：续跑增量更新 stats
    h.feed(settledFrame(6, CHILD_A, 'subagent finished wave2', 'done3'));
    await until(() => upserts(h.events).some((f) => f.content?.subagent?.stats?.totalTokens === 1050));
    expect(upserts(h.events).at(-1)?.content?.subagent?.stats).toEqual({ totalTokens: 1050, totalToolUseCount: 5 });
  });

  it('★ 并发乱序补读：较早发起但晚返回的旧响应不得回退卡面 stats', async () => {
    const deferred: Array<(res: Response) => void> = [];
    const h = makeHydratingAdapter({} as unknown as Record<string, unknown>);
    vi.stubGlobal('fetch', (url: string) => {
      h.urls.push(url);
      return new Promise<Response>((resolve) => {
        deferred.push(resolve);
      });
    });
    const makeProjRes = (input: number, toolCalls: number) =>
      new Response(
        JSON.stringify({
          type: 'server-response',
          rpcId: 'x',
          result: {
            ok: true,
            value: {
              asOfSeq: 9,
              values: {
                modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } },
                tokenUsage: { uncachedInputTokens: input, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23 },
                sessionStats: { toolCalls },
              },
            },
          },
        }),
        { status: 200 },
      );
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(dispatchFrame(2, 'call-race', '并发补读', 'x'));
    h.feed(catalogFrame(3, CHILD_A, '并发补读'));
    h.feed(settledFrame(4, CHILD_A, 'subagent finished', 'done-1'));
    await until(() => deferred.length === 1);
    h.feed(settledFrame(5, CHILD_A, 'subagent finished wave2', 'done-2'));
    await until(() => deferred.length === 2);

    // 请求 B（后发起）先返回较新 stats：1050 / 5
    deferred[1]!(makeProjRes(927, 5));
    await until(() => upserts(h.events).some((f) => f.content?.subagent?.stats?.totalTokens === 1050));
    const countAfterNewer = upserts(h.events).filter((f) => f.content?.subagent?.stats !== undefined).length;

    // 请求 A（先发起但慢）后返回较旧 stats：623 / 2 —— 不得把 stats 写回 623 / 2
    deferred[0]!(makeProjRes(500, 2));
    await new Promise((r) => setTimeout(r, 20));
    expect(upserts(h.events).filter((f) => f.content?.subagent?.stats !== undefined)).toHaveLength(countAfterNewer);
    expect(upserts(h.events).filter((f) => f.content?.subagent?.stats !== undefined).at(-1)?.content?.subagent?.stats).toEqual({
      totalTokens: 1050,
      totalToolUseCount: 5,
    });
  });
});
