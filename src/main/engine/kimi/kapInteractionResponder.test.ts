import { describe, expect, it, vi } from 'vitest';

import { readInteractionResolution } from '@shared/interactionResolution';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';

import {
  KapInteractionLifecycle,
  KapInteractionResponder,
  type KapInteractionLifecycleHost,
} from './kapInteractionResponder';

function makeLifecycle(overrides: Partial<KapInteractionLifecycleHost> = {}) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'kap-interaction-test',
    engine: 'kimi',
    emit: (e) => events.push(e),
  });
  const markResolved = vi.fn();
  const audit = vi.fn();
  const lifecycle = new KapInteractionLifecycle({
    pendingApprovals: new Set(['int-a1']),
    planOptionLabels: new Map(),
    questionFlows: new Map(),
    questionSteps: new Map(),
    emitFrame: (frame) => kernel.applyIntent(frame),
    markResolved,
    audit,
    resumeWatchdog: vi.fn(),
    busy: () => false,
    agentIds: () => ['main'],
    sessionId: () => 'sess-1',
    api: async () => ({}),
    ...overrides,
  });
  return { lifecycle, events, markResolved, audit };
}

describe('KapInteractionLifecycle approval answer echo', () => {
  it('审批成功收卡回带 optionId/note，折叠层不再当取消', () => {
    const { lifecycle, events } = makeLifecycle();
    lifecycle.resolve('int-a1', { optionId: 'once', note: '允许这次' });

    expect(events).toContainEqual({
      type: 'permission.resolved',
      requestId: 'int-a1',
      optionId: 'once',
      note: '允许这次',
    });
  });

  it('取消审批保持裸 resolved', () => {
    const { lifecycle, events } = makeLifecycle();
    lifecycle.resolve('int-a1');

    expect(events).toContainEqual({ type: 'permission.resolved', requestId: 'int-a1' });
  });
});

describe('KapInteractionResponder approval echo pass-through', () => {
  it('POST 成功后才收卡，并把本次作答原样交给 lifecycle', async () => {
    const resolve = vi.fn();
    const post = vi.fn(async () => ({}));
    const responder = new KapInteractionResponder({
      session: () => ({ sessionId: 'sess-1' }),
      post,
      notice: vi.fn(),
      audit: vi.fn(),
      resolve,
    });

    responder.respondApproval('int-a1', { optionId: 'once', note: 'ok', selectedLabel: 'Allow' });
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));

    expect(post.mock.invocationCallOrder[0]).toBeLessThan(resolve.mock.invocationCallOrder[0]!);
    expect(resolve).toHaveBeenCalledWith('int-a1', { optionId: 'once', note: 'ok' }, 'answered');
  });
});

describe('KapInteractionResponder 终态来源', () => {
  it('40404/40902/41001/41002 收卡标 authoritative-ended，且不回带本地 registry 答案', () => {
    for (const code of [40404, 40902, 41001, 41002]) {
      const resolve = vi.fn();
      const responder = new KapInteractionResponder({
        session: () => ({ sessionId: 'sess-1' }),
        post: vi.fn(async () => ({})),
        notice: vi.fn(),
        audit: vi.fn(),
        resolve,
      });
      responder.interactionError('int-gone', Object.assign(new Error('terminal'), { code }));
      expect(resolve, `code=${code}`).toHaveBeenCalledWith('int-gone', undefined, 'authoritative-ended');
    }
  });

  it('dismissed 提问 / cancelled 审批 POST 2xx 也只落 local-cancel，不回带 answer', async () => {
    {
      const resolve = vi.fn();
      const responder = new KapInteractionResponder({
        session: () => ({ sessionId: 'sess-1' }),
        post: vi.fn(async () => ({})),
        notice: vi.fn(),
        audit: vi.fn(),
        resolve,
      });
      responder.respondQuestion(
        'q-dismiss',
        { kind: 'question', dismissed: true },
        { optionId: 'opt_0_0', note: '不该回带' },
      );
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      expect(resolve).toHaveBeenCalledWith('q-dismiss', undefined, 'local-cancel');
    }
    {
      const resolve = vi.fn();
      const responder = new KapInteractionResponder({
        session: () => ({ sessionId: 'sess-1' }),
        post: vi.fn(async () => ({})),
        notice: vi.fn(),
        audit: vi.fn(),
        resolve,
      });
      responder.respondApproval('int-cancelled', { note: '关闭' });
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      expect(resolve).toHaveBeenCalledWith('int-cancelled', undefined, 'local-cancel');
    }
    {
      const resolve = vi.fn();
      const responder = new KapInteractionResponder({
        session: () => ({ sessionId: 'sess-1' }),
        post: vi.fn(async () => ({})),
        notice: vi.fn(),
        audit: vi.fn(),
        resolve,
      });
      responder.respondApproval('int-approved', { optionId: 'approve' });
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      expect(resolve).toHaveBeenCalledWith('int-approved', { optionId: 'approve' }, 'answered');
    }
  });

  it('40001/网络错误保留卡片，不发 resolve', () => {
    for (const err of [Object.assign(new Error('validation'), { code: 40001 }), new Error('network')]) {
      const resolve = vi.fn();
      const responder = new KapInteractionResponder({
        session: () => ({ sessionId: 'sess-1' }),
        post: vi.fn(async () => ({})),
        notice: vi.fn(),
        audit: vi.fn(),
        resolve,
      });
      responder.interactionError('int-keep', err);
      expect(resolve).not.toHaveBeenCalled();
    }
  });
});

describe('KapInteractionLifecycle reconcile 与非阻塞后台提问守卫', () => {
  it('reconcile 查 GET transcript：服务端仍 pending 的保留、缺席的收卡、飞行中新到达的不误收', async () => {
    const events: EngineEvent[] = [];
    const pendingApprovals = new Set(['int-keep', 'int-gone']);
    const questionFlows = new Map<string, unknown>([['q-bg', {}]]);
    const questionSteps = new Map<string, unknown>([['q-bg#0', {}]]);
    const kernel = new TurnLifecycleKernel({
      sessionId: 'kap-reconcile-test',
      engine: 'kimi',
      emit: (e) => events.push(e),
    });
    let resolveApi!: (val: Record<string, unknown>) => void;
    const api = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((r) => {
          resolveApi = r;
        }),
    );
    const lifecycle = new KapInteractionLifecycle({
      pendingApprovals,
      planOptionLabels: new Map(),
      questionFlows,
      questionSteps,
      hasBlockingQuestion: () => false,
      emitFrame: (frame) => kernel.applyIntent(frame),
      markResolved: vi.fn(),
      audit: vi.fn(),
      resumeWatchdog: vi.fn(),
      busy: () => false,
      agentIds: () => ['main'],
      sessionId: () => 'sess-1',
      api,
    });

    lifecycle.reconcile();
    expect(api).toHaveBeenCalledWith('GET', '/sessions/sess-1/transcript?agent_id=main&page_size=1');

    // 请求飞行期间新到达一条 interaction —— 即使不在当次返回中也不得被误收。
    pendingApprovals.add('int-inflight');
    resolveApi({ pending_interactions: ['int-keep', 'q-bg'] });
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-gone')).toBe(true),
    );
    expect(pendingApprovals.has('int-keep')).toBe(true);
    expect(pendingApprovals.has('int-inflight')).toBe(true);
    expect(pendingApprovals.has('int-gone')).toBe(false);
    expect(questionSteps.has('q-bg#0')).toBe(true);
  });

  it('存在另一条阻塞审批时不提前恢复看门狗/切态；只剩后台提问时正常恢复并切态', () => {
    const events: EngineEvent[] = [];
    const resumeWatchdog = vi.fn();
    const pendingApprovals = new Set(['int-a1', 'int-a2']);
    const questionFlows = new Map<string, unknown>([['q-bg', {}]]);
    const questionSteps = new Map<string, unknown>([['q-bg#0', {}]]);
    const kernel = new TurnLifecycleKernel({
      sessionId: 'kap-blocking-test',
      engine: 'kimi',
      emit: (e) => events.push(e),
    });
    const lifecycle = new KapInteractionLifecycle({
      pendingApprovals,
      planOptionLabels: new Map(),
      questionFlows,
      questionSteps,
      hasBlockingQuestion: () => false,
      emitFrame: (frame) => kernel.applyIntent(frame),
      markResolved: vi.fn(),
      audit: vi.fn(),
      resumeWatchdog,
      busy: () => true,
      agentIds: () => ['main'],
      sessionId: () => 'sess-1',
      api: async () => ({}),
    });

    lifecycle.resolve('int-a1', { optionId: 'approve' });
    expect(resumeWatchdog).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'session.status')).toBe(false);

    lifecycle.resolve('int-a2', { optionId: 'approve' });
    expect(resumeWatchdog).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: 'session.status', status: 'running' });
    const statusIndex = events.findIndex((event) => event.type === 'session.status' && event.status === 'running');
    const resolvedIndex = events.findIndex((event) => event.type === 'permission.resolved' && event.requestId === 'int-a2');
    expect(statusIndex).toBeGreaterThanOrEqual(0);
    expect(resolvedIndex).toBeGreaterThanOrEqual(0);
    expect(resolvedIndex, '必须先收卡再恢复状态，避免 idle/running 与未结清前台卡瞬间错配').toBeLessThan(statusIndex);
  });
});

describe('KapInteractionLifecycle reconcile 代次 / dispose / 错误形状守卫', () => {
  const baseHost = (overrides: Partial<KapInteractionLifecycleHost>) => {
    const pendingApprovals = new Set(['int-keep', 'int-gone']);
    const events: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'kap-reconcile-guard',
      engine: 'kimi',
      emit: (e) => events.push(e),
    });
    const markResolved = vi.fn();
    const audit = vi.fn();
    const host: KapInteractionLifecycleHost = {
      pendingApprovals,
      planOptionLabels: new Map(),
      questionFlows: new Map(),
      questionSteps: new Map(),
      emitFrame: (frame) => kernel.applyIntent(frame),
      markResolved,
      audit,
      resumeWatchdog: vi.fn(),
      busy: () => false,
      agentIds: () => ['main'],
      sessionId: () => 'sess-1',
      api: async () => ({ pending_interactions: [] }),
      ...overrides,
    };
    return { lifecycle: new KapInteractionLifecycle(host), events, markResolved, audit, pendingApprovals };
  };

  const deferredApi = () => {
    let resolveApi!: (value: Record<string, unknown>) => void;
    let rejectApi!: (err: unknown) => void;
    const api = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          resolveApi = resolve;
          rejectApi = reject;
        }),
    );
    return { api, resolveApi: (v: Record<string, unknown>) => resolveApi(v), rejectApi: (e: unknown) => rejectApi(e) };
  };

  it('请求前冻结代次：响应回来时代次已变 → 整批放弃，不收卡', async () => {
    const { api, resolveApi } = deferredApi();
    let generation = 0;
    const { lifecycle, events } = baseHost({ api, generation: () => generation });
    lifecycle.reconcile();
    generation = 1;
    resolveApi({ pending_interactions: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([]);
  });

  it('响应回来时已 dispose → 整批放弃，不收卡', async () => {
    const { api, resolveApi } = deferredApi();
    let disposed = false;
    const { lifecycle, events } = baseHost({ api, isDisposed: () => disposed });
    lifecycle.reconcile();
    disposed = true;
    resolveApi({ pending_interactions: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([]);
  });

  it('HTTP 错 → 放弃且不卡死单飞（下一次仍能发出请求）', async () => {
    const { api, rejectApi } = deferredApi();
    const { lifecycle, events, audit } = baseHost({ api });
    lifecycle.reconcile();
    rejectApi(new Error('network down'));
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([]);
    expect(audit).toHaveBeenCalledWith('interaction-reconcile-abandoned', { phase: 'http' });

    lifecycle.reconcile();
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('items 非数组 → 放弃，不收卡；单飞期间重入只记一次尾随重跑', async () => {
    const { api, resolveApi } = deferredApi();
    const { lifecycle, events, audit } = baseHost({ api });
    lifecycle.reconcile();
    lifecycle.reconcile(); // 在途重入：不重复发请求，只记一次尾随
    expect(api).toHaveBeenCalledTimes(1);
    resolveApi({ pending_interactions: 'not-an-array' });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([]);
    expect(audit).toHaveBeenCalledWith('interaction-reconcile-abandoned', { phase: 'shape' });
    // 尾随重跑发出第二次请求（不是递归风暴）。
    expect(api).toHaveBeenCalledTimes(2);
    expect(events).toEqual([]);
  });

  it('按 host.agentIds()（main 去重）逐个 GET transcript，聚合 pending_interactions', async () => {
    const calls: string[] = [];
    const api = vi.fn(async (_method: string, path: string) => {
      calls.push(path);
      return path.includes('agent_id=main')
        ? { pending_interactions: ['int-keep'] }
        : { pending_interactions: [] };
    });
    const { lifecycle, events } = baseHost({
      api,
      agentIds: () => ['main', 'agent-0', 'main'],
    });
    expect(lifecycle.reconcile()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      '/sessions/sess-1/transcript?agent_id=main&page_size=1',
      '/sessions/sess-1/transcript?agent_id=agent-0&page_size=1',
    ]);
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-gone')).toBe(true);
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-keep')).toBe(false);
  });

  it('任一 agent HTTP 失败 / 缺键 / 非数组 / 含非字符串 → 整批放弃，不收卡', async () => {
    {
      const { lifecycle, events, audit } = baseHost({
        agentIds: () => ['main', 'agent-0'],
        api: async (_m, path) => {
          if (path.includes('agent_id=agent-0')) throw new Error('agent down');
          return { pending_interactions: [] };
        },
      });
      lifecycle.reconcile();
      await new Promise((r) => setTimeout(r, 0));
      expect(events).toEqual([]);
      expect(audit).toHaveBeenCalledWith('interaction-reconcile-abandoned', { phase: 'http' });
    }
    for (const bad of [{}, { pending_interactions: 'x' }, { pending_interactions: ['ok', 7] }, { pending_interactions: [''] }]) {
      const { lifecycle, events, audit } = baseHost({ api: async () => bad });
      lifecycle.reconcile();
      await new Promise((r) => setTimeout(r, 0));
      expect(events, JSON.stringify(bad)).toEqual([]);
      expect(audit).toHaveBeenCalledWith('interaction-reconcile-abandoned', { phase: 'shape' });
    }
  });

  it('对账 10s 超时可注入更短值：超时后单飞解锁并可重试', async () => {
    let first = true;
    const api = vi.fn(async () => {
      if (first) {
        first = false;
        return new Promise<Record<string, unknown>>(() => {});
      }
      return { pending_interactions: [] };
    });
    const { lifecycle, events, audit } = baseHost({ api, reconcileTimeoutMs: () => 20 });
    let timedOutOk: boolean | undefined;
    expect(
      lifecycle.reconcile((ok) => {
        timedOutOk = ok;
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(audit).toHaveBeenCalledWith('interaction-reconcile-abandoned', { phase: 'timeout' });
    expect(timedOutOk).toBe(false);
    expect(events).toEqual([]);

    expect(lifecycle.reconcile()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(api).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === 'int-gone')).toBe(true);
  });

  it('子代理卡：查询域 = agentIds ∪ 卡片 agent；main 空列表 + child 含 id 时保留卡', async () => {
    const calls: string[] = [];
    const api = vi.fn(async (_method: string, path: string) => {
      calls.push(path);
      return path.includes('agent_id=agent-child')
        ? { pending_interactions: ['int-child'] }
        : { pending_interactions: [] };
    });
    const { lifecycle, events } = baseHost({
      pendingApprovals: new Set(['int-child']),
      agentIds: () => ['main'],
      interactionAgentId: (id) => (id === 'int-child' ? 'agent-child' : undefined),
      api,
    });
    expect(lifecycle.reconcile()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([
      '/sessions/sess-1/transcript?agent_id=main&page_size=1',
      '/sessions/sess-1/transcript?agent_id=agent-child&page_size=1',
    ]);
    expect(events).toEqual([]);
    expect(lifecycle.knows('int-child')).toBe(true);
  });

  it('未知 agent 的本地卡不得 resolve，只记摘要审计并让本次对账按失败返回', async () => {
    const audit = vi.fn();
    let settled: boolean | undefined;
    const { lifecycle, events } = baseHost({
      pendingApprovals: new Set(['int-unknown']),
      agentIds: () => ['main'],
      interactionAgentId: () => undefined,
      audit,
      api: async () => ({ pending_interactions: [] }),
    });
    expect(lifecycle.reconcile((ok) => { settled = ok; })).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([]);
    expect(audit).toHaveBeenCalledWith('interaction-reconcile-unscoped', {
      id: 'int-unknown',
      phase: 'unknown-agent',
    });
    expect(settled).toBe(false);
  });

  it('onSettled 只在成功完成时 true；HTTP 失败为 false', async () => {
    {
      let settled: boolean | undefined;
      const { lifecycle } = baseHost({ api: async () => ({ pending_interactions: [] }) });
      lifecycle.reconcile((ok) => {
        settled = ok;
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(settled).toBe(true);
    }
    {
      let settled: boolean | undefined;
      const { lifecycle } = baseHost({
        api: async () => {
          throw new Error('down');
        },
      });
      lifecycle.reconcile((ok) => {
        settled = ok;
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(settled).toBe(false);
    }
  });

  it('只有空 flow、没有 pending step 的项不参与对账，knows 同步为 false', () => {
    const api = vi.fn(async () => ({ pending_interactions: [] }));
    const { lifecycle } = baseHost({
      pendingApprovals: new Set(),
      questionFlows: new Map([['q-empty', {}]]),
      questionSteps: new Map(),
      api,
    });
    expect(lifecycle.knows('q-empty')).toBe(false);
    expect(lifecycle.reconcile()).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it('hit=false（取消/回合末已清理）不写 tombstone、不发 resolved，只审计 unknown', () => {
    const { lifecycle, markResolved, audit } = makeLifecycle({ pendingApprovals: new Set() });
    lifecycle.resolve('int-cancelled', { optionId: 'approve' }, 'answered');
    expect(markResolved).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith('interaction-resolve-unknown', { id: 'int-cancelled' });
  });

  it('来源随 canonicalFrame→EngineEvent 桥接保留：answered/authoritative/cancelAll/dismiss', async () => {
    {
      const { lifecycle, events } = makeLifecycle();
      lifecycle.resolve('int-a1', { optionId: 'once' });
      const frame = events.find((event) => event.type === 'permission.resolved');
      expect(readInteractionResolution(frame)).toBe('answered');
    }
    {
      const { lifecycle, events } = makeLifecycle();
      lifecycle.resolve('int-a1', undefined, 'authoritative-ended');
      const frame = events.find((event) => event.type === 'permission.resolved');
      expect(readInteractionResolution(frame)).toBe('authoritative-ended');
    }
    {
      const pendingApprovals = new Set(['int-a1']);
      const questionFlows = new Map<string, unknown>([['q-cancel', {}]]);
      const { lifecycle, events } = makeLifecycle({
        pendingApprovals,
        questionFlows,
        questionSteps: new Map([['q-cancel#0', {}]]),
      });
      lifecycle.cancelAll();
      const resolved = events.filter((event) => event.type === 'permission.resolved');
      expect(
        resolved.flatMap((event) =>
          event.type === 'permission.resolved' ? [event.requestId] : [],
        ),
      ).toEqual(['int-a1', 'q-cancel#0']);
      for (const event of resolved) expect(readInteractionResolution(event)).toBe('local-cancel');
    }
    {
      const pendingApprovals = new Set<string>();
      const questionFlows = new Map<string, unknown>([['q-dismiss', {}]]);
      const { lifecycle, events } = makeLifecycle({
        pendingApprovals,
        questionFlows,
        questionSteps: new Map([['q-dismiss#0', {}]]),
      });
      const responder = new KapInteractionResponder({
        session: () => ({ sessionId: 'sess-1' }),
        post: vi.fn(async () => ({})),
        notice: vi.fn(),
        audit: vi.fn(),
        resolve: (id, answer, source) => lifecycle.resolve(id, answer, source),
      });
      responder.respondQuestion('q-dismiss', { kind: 'question', dismissed: true });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === 'permission.resolved')).toBe(true),
      );
      const frame = events.find((event) => event.type === 'permission.resolved');
      expect(readInteractionResolution(frame)).toBe('local-cancel');
    }
  });

  it('收卡来源分别标记：success POST=answered、reconcile=reconcile-absent、cancelAll=local-cancel', async () => {
    {
      const { lifecycle, markResolved } = makeLifecycle();
      lifecycle.resolve('int-a1', { optionId: 'approve' });
      expect(markResolved).toHaveBeenLastCalledWith('int-a1', 'answered');
    }
    {
      const pendingApprovals = new Set(['int-gone']);
      const { lifecycle, markResolved } = makeLifecycle({
        pendingApprovals,
        api: async () => ({ pending_interactions: [] }),
      });
      lifecycle.reconcile();
      await new Promise((r) => setTimeout(r, 0));
      expect(markResolved).toHaveBeenLastCalledWith('int-gone', 'reconcile-absent');
    }
    {
      const pendingApprovals = new Set(['int-a1']);
      const questionFlows = new Map<string, unknown>([['q-cancel', {}]]);
      const { lifecycle, markResolved } = makeLifecycle({
        pendingApprovals,
        questionFlows,
        questionSteps: new Map([['q-cancel#0', {}]]),
      });
      lifecycle.cancelAll();
      expect(markResolved).toHaveBeenCalledWith('int-a1', 'local-cancel');
      expect(markResolved).toHaveBeenCalledWith('q-cancel', 'local-cancel');
    }
  });
});
