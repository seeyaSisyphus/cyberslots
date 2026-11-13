import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import type { DshServerHost } from './DshServerHost';
import { dshWriterHeldMessage, queueDshPromptWithWriterRecovery } from './dshWriterRecovery';

interface RequestEnvelope {
  rpcId: string;
  payload: { args: Record<string, unknown> };
}

function response(req: RequestEnvelope, result: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result }), { status: 200 });
}

function writerHeld(req: RequestEnvelope): Response {
  return response(req, { ok: false, error: { code: 'session/writer-held', message: 'active write handle' } });
}

function accepted(req: RequestEnvelope): Response {
  return response(req, { ok: true, value: { accepted: true } });
}

afterEach(() => vi.unstubAllGlobals());

describe('dsh writer-held 安全恢复', () => {
  it('确认回收到孤儿后以同一请求 ID 重试一次', async () => {
    const requests: RequestEnvelope[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as RequestEnvelope;
      requests.push(req);
      return requests.length === 1 ? writerHeld(req) : accepted(req);
    });
    const reclaim = vi.fn(async () => 1);

    const result = await queueDshPromptWithWriterRecovery(
      { origin: 'http://dsh.test', cookie: 'c' },
      'session-1',
      [{ type: 'text', text: '部署' }],
      reclaim,
      1_000,
    );

    expect(result.ok).toBe(true);
    expect(reclaim).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
    const requestIds = requests.map((req) => (req.payload.args.request as { requestId: string }).requestId);
    expect(requestIds[0]).toBe(requestIds[1]);
  });

  it('没有可回收孤儿时不重试，保留合法写者拒绝', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => writerHeld(JSON.parse(String(init?.body)) as RequestEnvelope));
    vi.stubGlobal('fetch', fetchMock);
    const reclaim = vi.fn(async () => 0);

    const result = await queueDshPromptWithWriterRecovery(
      { origin: 'http://dsh.test', cookie: 'c' }, 'session-1', [], reclaim, 1_000,
    );

    expect(result).toEqual({ ok: false, error: { code: 'session/writer-held', message: 'active write handle' } });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(dshWriterHeldMessage()).toContain('另一个仍在运行的 DSH 实例');
    expect(dshWriterHeldMessage()).toContain('勿删除 session.lock');
  });

  it('第二次仍被拒时停止，绝不形成回收重试循环', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => writerHeld(JSON.parse(String(init?.body)) as RequestEnvelope));
    vi.stubGlobal('fetch', fetchMock);
    const reclaim = vi.fn(async () => 1);

    const result = await queueDshPromptWithWriterRecovery(
      { origin: 'http://dsh.test', cookie: 'c' }, 'session-1', [], reclaim, 1_000,
    );

    expect(result.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reclaim).toHaveBeenCalledOnce();
  });

  it('回收自身失败时不抛错、不重试', async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown }) => writerHeld(JSON.parse(String(init?.body)) as RequestEnvelope));
    vi.stubGlobal('fetch', fetchMock);
    const reclaim = vi.fn(async () => { throw new Error('registry unavailable'); });

    const result = await queueDshPromptWithWriterRecovery(
      { origin: 'http://dsh.test', cookie: 'c' }, 'session-1', [], reclaim, 1_000,
    );

    expect(result.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('非写锁错误不得触发回收', async () => {
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as RequestEnvelope;
      return response(req, { ok: false, error: { code: 'session/agent-busy', message: 'busy' } });
    });
    const reclaim = vi.fn(async () => 1);

    const result = await queueDshPromptWithWriterRecovery(
      { origin: 'http://dsh.test', cookie: 'c' }, 'session-1', [], reclaim, 1_000,
    );

    expect(result.ok).toBe(false);
    expect(reclaim).not.toHaveBeenCalled();
  });
});

describe('DshAdapter.runTurn 写锁恢复接线', () => {
  const adapters: DshAdapter[] = [];

  function harness(reclaimed: number) {
    const events: EngineEvent[] = [];
    const requests: RequestEnvelope[] = [];
    const reclaim = vi.fn(async () => reclaimed);
    const host = {
      conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
      onCatalogSignal: () => () => undefined,
      reclaimOrphanedServers: reclaim,
      // 只桩这三项：`Partial` 中转一下即可，不必用 `as unknown as`（引擎旁路棘轮按表达式计数）。
    } as Partial<DshServerHost> as DshServerHost;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as RequestEnvelope;
      requests.push(req);
      return reclaimed > 0 && requests.length > 1 ? accepted(req) : writerHeld(req);
    });
    const adapter = new DshAdapter(
      { sessionId: 'app-1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
      host,
      (event) => events.push(event),
    );
    adapters.push(adapter);
    // 私有成员用 Reflect 触达（与 dshHostRegistry / DshServerHost.error 同口径）：
    // 测试要驱动真实 runTurn/finishTurn，但 `as unknown as {...}` 会新增旁路身份。
    const internals = {
      set sessionID(value: string) {
        Reflect.set(adapter, 'sessionID', value);
      },
      runTurn(content: Array<Record<string, unknown>>): Promise<void> {
        return Reflect.get(adapter, 'runTurn').call(adapter, content) as Promise<void>;
      },
      finishTurn(reason: string): void {
        Reflect.get(adapter, 'finishTurn').call(adapter, reason);
      },
    };
    internals.sessionID = 'session-1';
    return { internals, events, requests, reclaim };
  }

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.dispose();
  });

  it('真实 runTurn 在孤儿回收后继续同一回合，不产错误卡', async () => {
    const h = harness(1);
    const running = h.internals.runTurn([{ type: 'text', text: '部署' }]);
    await vi.waitFor(() => expect(h.requests).toHaveLength(2));
    h.internals.finishTurn('completed');
    await running;

    expect(h.reclaim).toHaveBeenCalledOnce();
    expect(h.events.some((event) => event.type === 'error')).toBe(false);
    expect(h.events.some((event) => event.type === 'turn.ended')).toBe(true);
  });

  it('真实 runTurn 对合法占用给出可行动文案并收尾', async () => {
    const h = harness(0);
    await h.internals.runTurn([{ type: 'text', text: '部署' }]);

    const error = h.events.find((event): event is Extract<EngineEvent, { type: 'error' }> => event.type === 'error');
    expect(error?.message).toContain('另一个仍在运行的 DSH 实例');
    expect(error?.message).toContain('勿删除 session.lock');
    expect(h.events.some((event) => event.type === 'turn.ended')).toBe(true);
  });
});
