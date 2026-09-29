/**
 * CodexAdapter 子代理任务书捕获。
 *
 * 背景（本机实测，2026-09-22）：异步 `spawn_agent` 的 `collabAgentToolCall` **不带 prompt**
 * （最近 120 个会话里 52 张 `subagent` 卡 0 张有任务书；同步 `Agent` 调用则有，因为走
 * 普通工具调用入参）。引擎把派发书作为**子线程的 user 消息**投递，故这里锁两条兜底：
 *  ① 子线程 user 消息 = 派发书原文 → 挂到卡片（**开工前最后一条**为准）；
 *  ② fork 型派发会重放父会话历史 → 开工后到达的 user 消息**不得**覆写（冻结）；
 *  ③ `thread/started.preview` 兜底（必然不完整 → 标「已截断」），真任务书到达后覆盖；
 *  ④ 未知形态 → 不挂空文本（宁缺勿造）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { CodexAdapter } from './CodexAdapter';

type Json = Record<string, unknown>;

type AdapterInternals = {
  threadId: string;
  turnId: number;
  onNotification(method: string, params: Json): void;
};

function makeAdapter(): { adapter: CodexAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new CodexAdapter({ cwd: '.', modelId: 'deepseek-flash' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.threadId = 'thread-parent';
  internals.turnId = 1;
  return { adapter, as: internals, events };
}

type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;
const CARD = 'subagent:sub-1';
const cardUpserts = (events: EngineEvent[]): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === CARD);
const lastPrompt = (events: EngineEvent[]): { taskPrompt?: string; taskPromptTruncated?: boolean } | undefined => {
  const hit = cardUpserts(events).filter((e) => e.content?.taskPrompt !== undefined).at(-1);
  return hit ? { taskPrompt: hit.content?.taskPrompt, taskPromptTruncated: hit.content?.taskPromptTruncated } : undefined;
};

/** 异步 spawn：collab item 不带 prompt（真机形态）。 */
const spawn = (as: AdapterInternals): void =>
  as.onNotification('item/completed', {
    threadId: 'thread-parent',
    turnId: 't1',
    item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '' },
  });

const childUserMessage = (as: AdapterInternals, item: Json): void =>
  as.onNotification('item/started', { threadId: 'sub-1', turnId: 't1', item: { type: 'userMessage', id: 'u1', ...item } });

describe('CodexAdapter 子代理任务书捕获', () => {
  it('>64KB 派发书全文随行且 taskPromptTruncated 为假（不计大小保留）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    // 不计大小全文保留（2026-09-23 用户要求：任务书是下游 AI 的行动依据，截断即无据
    // 可依）—— 哨兵跨过旧上限（64KB）落在头/中/尾，200KB+ 正文逐字对账。
    const long = `HEAD哨兵${'x'.repeat(64 * 1024)}MID哨兵${'y'.repeat(140 * 1024)}TAIL哨兵`;
    childUserMessage(as, { content: [{ type: 'text', text: long }] });
    const got = lastPrompt(events);
    expect(got?.taskPromptTruncated).toBe(false);
    expect(got?.taskPrompt).toBe(long);
    expect(got!.taskPrompt!.length).toBeGreaterThan(200 * 1024);
    expect(got?.taskPrompt).toContain('HEAD哨兵');
    expect(got?.taskPrompt).toContain('MID哨兵');
    expect(got?.taskPrompt).toContain('TAIL哨兵');
    expect(got?.taskPrompt).not.toContain('已截断');
    await adapter.dispose();
  });

  it('collab item 不带 prompt → 子线程 user 消息兜底挂上派发书（不标截断）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    childUserMessage(as, { content: [{ type: 'text', text: '在仓库里枚举所有外站出口，附 file:line' }] });
    expect(lastPrompt(events)).toEqual({ taskPrompt: '在仓库里枚举所有外站出口，附 file:line', taskPromptTruncated: false });
    await adapter.dispose();
  });

  it('开工后到达的 user 消息不得覆写（fork 重放父历史的安全线）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    childUserMessage(as, { content: [{ type: 'text', text: '第一份（本次派发书）' }] });
    as.onNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: '开工正文' });
    childUserMessage(as, { content: [{ type: 'text', text: '父历史里的一条旧消息' }] });
    expect(lastPrompt(events)?.taskPrompt).toBe('第一份（本次派发书）');
    await adapter.dispose();
  });

  it('thread/started 的 preview 兜底：先挂并标「已截断」，真任务书到达后覆盖且清截断', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    as.onNotification('thread/started', { threadId: 'sub-1', thread: { preview: '在仓库里枚举所有外站出口…' } });
    expect(lastPrompt(events)).toEqual({ taskPrompt: '在仓库里枚举所有外站出口…', taskPromptTruncated: true });
    childUserMessage(as, { content: [{ type: 'text', text: '在仓库里枚举所有外站出口，逐条附证据' }] });
    expect(lastPrompt(events)).toEqual({ taskPrompt: '在仓库里枚举所有外站出口，逐条附证据', taskPromptTruncated: false });
    await adapter.dispose();
  });

  it('未知形态的 user 消息 → 不挂空文本（宁缺勿造）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    childUserMessage(as, { weird: { nested: true } });
    expect(lastPrompt(events)).toBeUndefined();
    await adapter.dispose();
  });

  it('collab item 自带 prompt 时仍以它为准（零回归）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '来自 collab item 的派发书' },
    });
    expect(lastPrompt(events)).toEqual({ taskPrompt: '来自 collab item 的派发书', taskPromptTruncated: false });
    await adapter.dispose();
  });
});

describe('CodexAdapter 无任务书的中性占位', () => {
  it('收卡时仍没拿到任务书 → 终态帧带 taskPromptMissing（如实说明，不留白）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    as.onNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    const closed = cardUpserts(events).filter((e) => e.status === 'completed').at(-1);
    expect(closed?.content?.taskPromptMissing).toBe(true);
    expect(closed?.content?.taskPrompt).toBeUndefined();
    await adapter.dispose();
  });

  it('拿到任务书 → 终态帧不带占位（零误报）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as);
    childUserMessage(as, { content: [{ type: 'text', text: '派发书' }] });
    as.onNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    const closed = cardUpserts(events).filter((e) => e.status === 'completed').at(-1);
    expect(closed?.content?.taskPromptMissing).toBeUndefined();
    await adapter.dispose();
  });
});
