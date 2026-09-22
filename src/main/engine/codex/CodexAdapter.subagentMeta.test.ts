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
import { CodexAdapter } from './CodexAdapter';

beforeEach(() => audit.record.mockClear());

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：父线程 id、回合号与通知入口。 */
type AdapterInternals = {
  threadId: string;
  turnId: number;
  onNotification(method: string, params: Json): void;
};

function makeAdapter(
  modelId = 'deepseek-flash',
  subagentRoleModels?: Record<string, string>,
): { adapter: CodexAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new CodexAdapter({ cwd: '.', modelId, subagentRoleModels }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.threadId = 'thread-parent';
  internals.turnId = 1;
  return { adapter, as: internals, events };
}

type Upsert = Extract<EngineEvent, { type: 'tool.upsert' }>;

const CARD = 'subagent:sub-1';
const cardUpserts = (events: EngineEvent[]): Upsert[] =>
  events.filter((e): e is Upsert => e.type === 'tool.upsert' && e.toolCallId === CARD);

/** 父线程收到 spawn_agent 的 collab item（子代理卡的开卡来源）。 */
const spawn = (as: AdapterInternals, item: Json = {}): void =>
  as.onNotification('item/completed', {
    threadId: 'thread-parent',
    turnId: 't1',
    item: { type: 'collabAgentToolCall', id: 'item-1', tool: 'spawn_agent', receiverThreadIds: ['sub-1'], prompt: '盘点出口', ...item },
  });

/** 子线程上线通知（agentNickname / agentRole 只在这里）。 */
const threadStarted = (as: AdapterInternals, thread: Json = {}): void =>
  as.onNotification('thread/started', { threadId: 'sub-1', thread });

const lastMeta = (events: EngineEvent[]): Upsert['content'] | undefined => cardUpserts(events).at(-1)?.content;

describe('CodexAdapter 子代理元数据：模型来源诚实标记 + 角色徽标', () => {
  it('spawn item 自报 model → 权威值原样透出（modelSource=engine）', async () => {
    const { adapter, as, events } = makeAdapter();
    spawn(as, { model: 'gpt-5.2-codex' });
    expect(lastMeta(events)?.subagent).toEqual({ model: 'gpt-5.2-codex', modelSource: 'engine' });
    await adapter.dispose();
  });

  it('spawn item 未报 model → 父模型兜底 + modelSource=inherited（不再空白）', async () => {
    const { adapter, as, events } = makeAdapter('deepseek-flash');
    spawn(as);
    expect(lastMeta(events)?.subagent).toEqual({ model: 'deepseek-flash', modelSource: 'inherited' });
    await adapter.dispose();
  });

  it('父模型未知时不编造模型键（宁缺勿假）', async () => {
    const { adapter, as, events } = makeAdapter('');
    spawn(as);
    expect(lastMeta(events)?.subagent).toBeUndefined();
    expect(lastMeta(events)?.background).toBe(true);
    await adapter.dispose();
  });

  it('子线程 thread/started 的 agentRole 补类别徽标，且随帧带上已有模型元数据', async () => {
    const { adapter, as, events } = makeAdapter('deepseek-flash');
    spawn(as);
    threadStarted(as, { agentRole: 'explorer', agentNickname: 'Bacon' });
    expect(lastMeta(events)?.subagent).toEqual({ model: 'deepseek-flash', modelSource: 'inherited', agentType: 'explorer' });
    await adapter.dispose();
  });

  it('无角色 / 重复同角色时不发多余元数据帧（幂等）', async () => {
    const { adapter, as, events } = makeAdapter('deepseek-flash');
    spawn(as);
    const baseline = cardUpserts(events).length;
    threadStarted(as, { agentNickname: 'Bacon' });
    expect(cardUpserts(events).length).toBe(baseline);
    threadStarted(as, { agentRole: 'explorer' });
    const afterRole = cardUpserts(events).length;
    threadStarted(as, { agentRole: 'explorer' });
    expect(cardUpserts(events).length).toBe(afterRole);
    await adapter.dispose();
  });

  it('角色后到时引擎自报模型不被继承兜底顶掉（自报优先）', async () => {
    const { adapter, as, events } = makeAdapter('deepseek-flash');
    spawn(as);
    // SubAgentActivity 先开卡、spawn 后到时补自报模型：继承值必须让位给权威值。
    as.onNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'sa-1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/probe' },
    });
    spawn(as, { model: 'gpt-5.2-codex' });
    expect(lastMeta(events)?.subagent).toEqual({ model: 'gpt-5.2-codex', modelSource: 'engine' });
    await adapter.dispose();
  });
});

describe('CodexAdapter 角色绑定模型收敛与漂移审计', () => {
  it('引擎未自报模型 + 角色有配置模型 → 收敛为 configured（不再显示继承主模型）', () => {
    const { adapter, as, events } = makeAdapter('deepseek-flash', { explorer: 'gpt-5.2-codex' });
    spawn(as); // 未带 model → 先落 inherited 兜底
    threadStarted(as, { agentRole: 'explorer', agentNickname: 'Bacon' });
    expect(lastMeta(events)?.subagent).toEqual({
      model: 'gpt-5.2-codex',
      modelSource: 'configured',
      agentType: 'explorer',
      configured: 'gpt-5.2-codex',
    });
    void adapter.dispose();
  });

  it('引擎自报模型压过角色收敛（推断不得覆盖权威值）', () => {
    const { adapter, as, events } = makeAdapter('deepseek-flash', { explorer: 'gpt-5.2-codex' });
    spawn(as, { model: 'gpt-5.3-codex' });
    threadStarted(as, { agentRole: 'explorer' });
    const sub = lastMeta(events)?.subagent;
    expect(sub).toMatchObject({ model: 'gpt-5.3-codex', modelSource: 'engine', agentType: 'explorer' });
    // 自报值与角色配置不一致 → 记一条漂移（诊断卡可见），但不改卡面值。
    expect(audit.record).toHaveBeenCalledWith(
      'codex',
      'model-drift',
      expect.stringContaining('explorer'),
      expect.objectContaining({ slug: 'explorer', configured: 'gpt-5.2-codex', actual: 'gpt-5.3-codex' }),
    );
    void adapter.dispose();
  });

  it('自报值与角色配置一致 → 不记漂移（零噪声）', () => {
    const { adapter, as } = makeAdapter('deepseek-flash', { explorer: 'gpt-5.2-codex' });
    spawn(as, { model: 'gpt-5.2-codex' });
    threadStarted(as, { agentRole: 'explorer' });
    expect(audit.record).not.toHaveBeenCalled();
    void adapter.dispose();
  });
});
