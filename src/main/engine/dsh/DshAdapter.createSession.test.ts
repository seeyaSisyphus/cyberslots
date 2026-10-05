/**
 * DshAdapter.createSession 单测 —— session/create 幂等契约的客户端侧兜底：
 *  - session/conflict（id 被绑到别的 cwd：worktree 合流回源/迁移后热重启的必然
 *    结果，服务端无释放端点）→ 换全新 UUID 重建并返回新 id，调用方以返回值为
 *    新 engineSessionId（历史由 SessionManager contextSeed 重播）；
 *  - 其余错误不触发换新（原样返回空串，上层走既有降级链）；
 *  - 同 id 同 cwd 幂等返回原 id；agent-preset/conflict 去 preset 重试行为不变。
 * fetch 全程打桩（dshRpc 的 wire 面 = {type:'server-response'} 信封），不起进程。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { DshAdapter } from './DshAdapter';

interface CreateCall {
  sessionId: string;
  cwd: string;
  agentPreset?: string;
}

/** 按 sessionId 路由应答的 fetch 桩：boundIds 报 session/conflict，presetConflictIds
 *  仅在带 preset 时报 agent-preset/conflict，其余幂等回显。 */
function stubFetch(opts: { boundIds?: Set<string>; presetConflictIds?: Set<string>; presetNotFoundIds?: Set<string>; brokenIds?: Set<string>; echoPresetOnBareRetry?: boolean; bareRetryPreset?: string }): { calls: CreateCall[] } {
  const calls: CreateCall[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String((init as { body: string }).body)) as {
      payload: { args: { request: { sessionId: string; cwd: string; agentPreset?: string } } };
    };
    const r = req.payload.args.request;
    calls.push({ sessionId: r.sessionId, cwd: r.cwd, agentPreset: r.agentPreset });
    const error =
      opts.boundIds?.has(r.sessionId)
        ? { code: 'session/conflict', message: `session "${r.sessionId}" belongs to elsewhere` }
        : opts.brokenIds?.has(r.sessionId)
          ? { code: 'internal', message: 'boom' }
          : opts.presetConflictIds?.has(r.sessionId) && r.agentPreset
            ? { code: 'agent-preset/conflict', message: 'preset mismatch' }
            : opts.presetNotFoundIds?.has(r.sessionId) && r.agentPreset
              ? { code: 'agent-preset/not-found', message: 'unknown agent preset' }
              : undefined;
    // 响应回显 agentPreset（**服务端真实行为**）：roster 在场时 `session/create`
    // 恒回显解析后的实跑值 —— 即使请求**不带** preset（降级重试路径），服务端也会
    // 把 roster 默认解析进 header 并回显（dsh 侧 commands.ts 的
    // `presetForSession(adopted.session)`）。桩必须同口径，否则「降级后 meta 是否
    // 翻正」这一核心场景在测试里恒不成立（假绿）。
    const echoedPreset = opts.echoPresetOnBareRetry ? (r.agentPreset ?? opts.bareRetryPreset) : r.agentPreset;
    const result = error
      ? { ok: false, error }
      : { ok: true, value: { sessionId: r.sessionId, ...(echoedPreset ? { agentPreset: echoedPreset } : {}) } };
    return new Response(JSON.stringify({ type: 'server-response', rpcId: 'x', result }), { status: 200 });
  });
  return { calls };
}

function makeAdapter(opts?: { agentPreset?: string }): { adapter: DshAdapter; events: EngineEvent[]; create: (id: string, preset: boolean) => Promise<string> } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: 'D:\\src', modelId: 'deepseek-chat', ...opts },
    {
      conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
      onCatalogSignal: () => () => {},
      subscribeSubagent: () => () => undefined,
    } as never,
    (e) => events.push(e),
  );
  const create = (id: string, preset: boolean) =>
    (adapter as unknown as { createSession: (id: string, preset: boolean) => Promise<string> }).createSession(id, preset);
  return { adapter, events, create };
}

afterEach(() => vi.unstubAllGlobals());

describe('DshAdapter.createSession（session/conflict 兜底）', () => {
  it('同 id 同 cwd 幂等：直接返回原 id，仅一次调用且带 minimal preset', async () => {
    const { calls } = stubFetch({});
    const { create } = makeAdapter({ agentPreset: 'minimal' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ sessionId: 'app-ses1', cwd: 'D:\\src', agentPreset: 'minimal' });
  });

  it('opts 无 agentPreset：请求不带该字段（由 dsh 侧默认兜底）', async () => {
    const { calls } = stubFetch({});
    const { create } = makeAdapter();

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ sessionId: 'app-ses1', cwd: 'D:\\src', agentPreset: undefined });
  });

  it('session/conflict：换全新 UUID 重建（preset 保留），返回新 id', async () => {
    const { calls } = stubFetch({ boundIds: new Set(['app-ses1']) });
    const { create } = makeAdapter({ agentPreset: 'minimal' });

    const sid = await create('app-ses1', true);
    expect(sid).not.toBe('');
    expect(sid).not.toBe('app-ses1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sessionId).toBe('app-ses1');
    expect(calls[1]!.sessionId).toBe(sid);
    expect(calls[1]!.agentPreset).toBe('minimal');
  });

  it('resume 路径（resumeSessionId 撞 conflict）同样换新 id，不再触发上层「建会话失败」', async () => {
    const { calls } = stubFetch({ boundIds: new Set(['old-engine-id']) });
    const { create } = makeAdapter();

    const sid = await create('old-engine-id', true);
    expect(sid).not.toBe('old-engine-id');
    expect(calls.map((c) => c.sessionId)).toEqual(['old-engine-id', sid]);
  });

  it('非 conflict 错误：不换新 id（返回空串走既有降级），调用不增殖', async () => {
    const { calls } = stubFetch({ brokenIds: new Set(['app-ses1']) });
    const { create } = makeAdapter();

    await expect(create('app-ses1', false)).resolves.toBe('');
    expect(calls).toHaveLength(1);
  });

  it('agent-preset/conflict 既有行为不变：去 preset 重试一次后幂等返回', async () => {
    const { calls } = stubFetch({ presetConflictIds: new Set(['app-ses1']) });
    const { create } = makeAdapter({ agentPreset: 'minimal' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.agentPreset).toBe('minimal');
    expect(calls[1]!.agentPreset).toBeUndefined();
  });

  it('agent-preset/not-found 也降级重建（preset 值失效时不卡住建会话）', async () => {
    const { calls } = stubFetch({ presetNotFoundIds: new Set(['app-ses1']) });
    const { create } = makeAdapter({ agentPreset: 'ghost-preset' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.agentPreset).toBe('ghost-preset');
    expect(calls[1]!.agentPreset).toBeUndefined();
  });
});

/**
 * 响应实值回写 meta —— 本任务「UI 显示 = 实跑值」的唯一保证点。
 * 三例分别钉住：同值不回写、异值回写、降级后按服务端实值翻正。
 * 删掉 DshAdapter.createSessionOnce 里的回写分支，本组必红。
 */
describe('DshAdapter.createSession（响应 preset 回写 meta）', () => {
  it('请求值与服务端实值相同：不回写（不产生多余 meta 事件）', async () => {
    stubFetch({});
    const { events, create } = makeAdapter({ agentPreset: 'standard' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(events.filter((e) => e.type === 'session.meta')).toHaveLength(0);
  });

  it('服务端实值异于请求值：回写 meta（UI 跟随实跑值，不撒谎）', async () => {
    // 请求 standard，降级收养后服务端回显 minimal（引擎侧 roster 默认被改的情形）。
    stubFetch({ presetConflictIds: new Set(['app-ses1']), echoPresetOnBareRetry: true, bareRetryPreset: 'minimal' });
    const { events, create } = makeAdapter({ agentPreset: 'standard' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    const patches = events.filter((e) => e.type === 'session.meta');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ type: 'session.meta', patch: { agentPreset: 'minimal' } });
  });

  it('conflict 降级后：按服务端实值回写 meta（不残留用户所选值）', async () => {
    // 用户选 minimal，但既有会话实跑 standard → 降级收养后服务端回显 standard。
    stubFetch({
      presetConflictIds: new Set(['app-ses1']),
      echoPresetOnBareRetry: true,
      bareRetryPreset: 'standard',
    });
    const { events, create } = makeAdapter({ agentPreset: 'minimal' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    const patches = events.filter((e) => e.type === 'session.meta');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ type: 'session.meta', patch: { agentPreset: 'standard' } });
  });
});
