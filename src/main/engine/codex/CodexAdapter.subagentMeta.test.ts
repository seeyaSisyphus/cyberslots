/**
 * CodexAdapter 子代理元数据回归单测（卡面「模型 / 类别」徽标的数据源）：
 *  ① spawn item 自报 model → modelSource='engine'（权威值原样透出）；
 *  ② spawn item 未报 model（fork / 新线程按语义继承父模型）→ 用父模型兜底并标
 *     'inherited' —— 卡面据此渲染 ≈ 前缀，绝不与自报值同形（2026-09-22 实证：
 *     codex 卡片模型徽标整片空白，因为 collabAgentToolCall.model 为 null）；
 *  ③ 子线程 thread/started 的 agentRole → 补类别徽标，且**整组下发**元数据
 *     （渲染层 subagent 是整对象覆盖语义，只发 agentType 会把模型徽标擦掉）；
 *  ④ 无角色 / 无模型时零编造（不发多余的 subagent 帧、不建无来源的模型键）。
 * 不经真实子进程：直调私有 onNotification 驱动通知流。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const audit = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('../compatAudit', () => ({
  compatAudit: { record: audit.record, snapshot: () => ({ engines: {}, logFile: '' }) },
}));

import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { foldMessages } from '@shared/messageFold';
import { createFakeCodexSession, type FakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

beforeEach(() => audit.record.mockClear());

type Json = Record<string, unknown>;

async function makeAdapter(
  modelId = 'deepseek-flash',
  subagentRoleModels?: Record<string, string>,
): Promise<{ session: FakeCodexSession; events: EngineEvent[] }> {
  const session = createFakeCodexSession({ threadId: 'thread-parent', modelId, subagentRoleModels });
  await session.start();
  return { session, events: session.events };
}

type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const CARD = 'subagent:sub-1';
const cardUpserts = (events: EngineEvent[]): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === CARD);

/** 父线程收到 spawn_agent 的 collab item（子代理卡的开卡来源）。 */
const spawn = (session: FakeCodexSession, item: Json = {}): Promise<void> =>
  session.pushNotification('item/completed', {
    threadId: 'thread-parent',
    turnId: 't1',
    item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '盘点出口', ...item },
  });

/** 子线程上线通知（agentNickname / agentRole 只在这里）。 */
const threadStarted = (session: FakeCodexSession, thread: Json = {}): Promise<void> =>
  session.pushNotification('thread/started', { threadId: 'sub-1', thread });

const lastMeta = (events: EngineEvent[]): Upsert['content'] | undefined => cardUpserts(events).at(-1)?.content;

describe('CodexAdapter 子代理元数据：模型来源诚实标记 + 角色徽标', () => {
  it('spawn item 自报 model → 权威值原样透出（modelSource=engine）', async () => {
    const { session, events } = await makeAdapter();
    await spawn(session, { model: 'gpt-5.2-codex' });
    expect(lastMeta(events)?.subagent).toEqual({ model: 'gpt-5.2-codex', modelSource: 'engine' });
    await session.dispose();
  });

  it('spawn item 未报 model → 父模型兜底 + modelSource=inherited（不再空白）', async () => {
    const { session, events } = await makeAdapter('deepseek-flash');
    await spawn(session);
    expect(lastMeta(events)?.subagent).toEqual({ model: 'deepseek-flash', modelSource: 'inherited' });
    await session.dispose();
  });

  it('父模型未知时不编造模型键（宁缺勿假）', async () => {
    const { session, events } = await makeAdapter('');
    await spawn(session);
    expect(lastMeta(events)?.subagent).toBeUndefined();
    expect(lastMeta(events)?.background).toBe(true);
    await session.dispose();
  });

  it('子线程 thread/started 的 agentRole 补类别徽标，且随帧带上已有模型元数据', async () => {
    const { session, events } = await makeAdapter('deepseek-flash');
    await spawn(session);
    await threadStarted(session, { agentRole: 'explorer', agentNickname: 'Bacon' });
    expect(lastMeta(events)?.subagent).toEqual({ model: 'deepseek-flash', modelSource: 'inherited', agentType: 'explorer' });
    await session.dispose();
  });

  it('无角色 / 重复同角色时不发多余元数据帧（幂等）', async () => {
    const { session, events } = await makeAdapter('deepseek-flash');
    await spawn(session);
    const baseline = cardUpserts(events).length;
    await threadStarted(session, { agentNickname: 'Bacon' });
    expect(cardUpserts(events).length).toBe(baseline);
    await threadStarted(session, { agentRole: 'explorer' });
    const afterRole = cardUpserts(events).length;
    await threadStarted(session, { agentRole: 'explorer' });
    expect(cardUpserts(events).length).toBe(afterRole);
    await session.dispose();
  });

  it('角色后到时引擎自报模型不被继承兜底顶掉（自报优先）', async () => {
    const { session, events } = await makeAdapter('deepseek-flash');
    await spawn(session);
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/probe' },
    });
    await spawn(session, { model: 'gpt-5.2-codex' });
    expect(lastMeta(events)?.subagent).toEqual({ model: 'gpt-5.2-codex', modelSource: 'engine' });
    await session.dispose();
  });
});

describe('CodexAdapter 角色绑定模型收敛与漂移审计', () => {
  it('引擎未自报模型 + 角色有配置模型 → 收敛为 configured（不再显示继承主模型）', async () => {
    const { session, events } = await makeAdapter('deepseek-flash', { explorer: 'gpt-5.2-codex' });
    await spawn(session);
    await threadStarted(session, { agentRole: 'explorer', agentNickname: 'Bacon' });
    expect(lastMeta(events)?.subagent).toEqual({
      model: 'gpt-5.2-codex',
      modelSource: 'configured',
      agentType: 'explorer',
      configured: 'gpt-5.2-codex',
    });
    await session.dispose();
  });

  it('引擎自报模型压过角色收敛（推断不得覆盖权威值）', async () => {
    const { session, events } = await makeAdapter('deepseek-flash', { explorer: 'gpt-5.2-codex' });
    await spawn(session, { model: 'gpt-5.3-codex' });
    await threadStarted(session, { agentRole: 'explorer' });
    const sub = lastMeta(events)?.subagent;
    expect(sub).toMatchObject({ model: 'gpt-5.3-codex', modelSource: 'engine', agentType: 'explorer' });
    expect(audit.record).toHaveBeenCalledWith(
      'codex',
      'model-drift',
      expect.stringContaining('explorer'),
      expect.objectContaining({ slug: 'explorer', configured: 'gpt-5.2-codex', actual: 'gpt-5.3-codex' }),
    );
    await session.dispose();
  });

  it('自报值与角色配置一致 → 不记漂移（零噪声）', async () => {
    const { session } = await makeAdapter('deepseek-flash', { explorer: 'gpt-5.2-codex' });
    await spawn(session, { model: 'gpt-5.2-codex' });
    await threadStarted(session, { agentRole: 'explorer' });
    expect(audit.record).not.toHaveBeenCalled();
    await session.dispose();
  });

  it('子代理累计 tokenUsage 在 turn/completed 收卡时写回 subagent.stats.totalTokens（不造 totalToolUseCount）', async () => {
    const { session, events } = await makeAdapter('deepseek-flash');
    await spawn(session, { model: 'gpt-5.2-codex' });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-1',
      turnId: 'sub-t1',
      tokenUsage: {
        total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30 },
        last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 30 },
      },
    });
    await session.pushNotification('turn/completed', {
      threadId: 'sub-1',
      turn: { id: 'sub-t1', status: 'completed' },
    });
    const settled = cardUpserts(events).find((u) => u.status === 'completed');
    expect(settled?.content?.subagent?.stats).toEqual({ totalTokens: 150 });
    expect(settled?.content?.subagent?.stats).not.toHaveProperty('totalToolUseCount');
    await session.dispose();
  });

  it('同子线程多轮续跑重开收卡时累加后续轮次 stats.totalTokens 并透传 wave 清理旧正文与耗时', async () => {
    const { session, events } = await makeAdapter('deepseek-flash');
    await spawn(session, { model: 'gpt-5.2-codex' });
    await session.pushNotification('item/agentMessage/delta', {
      threadId: 'sub-1',
      turnId: 'sub-t1',
      itemId: 'msg-w1',
      delta: 'wave1 done',
    });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-1',
      turnId: 'sub-t1',
      tokenUsage: {
        total: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
        last: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
      },
    });
    await session.pushNotification('turn/completed', {
      threadId: 'sub-1',
      turn: { id: 'sub-t1', status: 'completed' },
    });
    // Wave 2 on the same sub-1 thread
    await session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-t2' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-1',
      turnId: 'sub-t2',
      tokenUsage: {
        total: { inputTokens: 180, cachedInputTokens: 0, outputTokens: 40 },
        last: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 20 },
      },
    });
    await session.pushNotification('turn/completed', {
      threadId: 'sub-1',
      turn: { id: 'sub-t2', status: 'completed' },
    });
    const upserts = cardUpserts(events);
    const wave2Open = upserts.find((u) => u.status === 'in_progress' && u.content?.subagent?.wave === 2);
    expect(wave2Open).toBeDefined();
    const completedUpserts = upserts.filter((u) => u.status === 'completed');
    expect(completedUpserts.map((u) => u.content?.subagent)).toEqual([
      { stats: { totalTokens: 120 } },
      { stats: { totalTokens: 220 }, wave: 2 },
    ]);

    // 验证真实折叠流：Wave 2 开卡清掉 Wave 1 正文与耗时，Wave 2 收卡重算耗时并更新为 cumulative tokens
    let msgs: UnifiedMessage[] = [];
    let tick = 1_000;
    const wave2OpenIdx = events.indexOf(wave2Open!);
    for (let i = 0; i < events.length; i += 1) {
      tick += 500;
      msgs = foldMessages(msgs, events[i]!, { now: () => tick, uuid: () => `id-${i}` });
      if (i === wave2OpenIdx) {
        const reopened = msgs.find((m) => m.kind === 'tool_call' && m.toolCallId === 'subagent:sub-1');
        expect(reopened?.kind === 'tool_call' ? reopened.content?.text : undefined).toBeUndefined();
        expect(reopened?.kind === 'tool_call' ? reopened.durationMs : undefined).toBeUndefined();
      }
    }
    const finalCard = msgs.find((m) => m.kind === 'tool_call' && m.toolCallId === 'subagent:sub-1');
    expect(finalCard?.kind === 'tool_call' ? finalCard.content?.subagent?.stats : undefined).toEqual({
      totalTokens: 220,
    });
    expect(finalCard?.kind === 'tool_call' ? finalCard.content?.subagent?.wave : undefined).toBe(2);
    expect(finalCard?.kind === 'tool_call' ? finalCard.durationMs : undefined).toBeGreaterThan(0);
    await session.dispose();
  });
});
