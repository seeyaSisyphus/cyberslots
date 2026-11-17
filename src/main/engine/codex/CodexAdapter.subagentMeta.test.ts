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

import type { EngineEvent } from '@shared/types';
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
});
