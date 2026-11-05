/**
 * DshAdapter 原生「继续生成」回归（0.2.2-rc.1 的 `conversationContinuation`）。
 *
 * 协议事实（上游 `packages/api/session-controller/src/continuation.ts`）：
 *   · `session/projections` 的 `values.conversationContinuation` = 可续跑失败回合的
 *     `turn/end` seq（number）或 null；
 *   · 续跑 = `session/prompt` 带 **空 content 数组**（source.kind='retry'）；
 *   · 引擎还要求会话空闲、无待消费输入，且失败码属于可续集合 —— 这些由服务端在
 *     准入时再校验，本端预检只做「投影值在场」。
 *
 * 本文件钉死三件事：① 资格成立才发空 prompt；② 资格不成立**不起回合**；③ 发出去
 * 的 content 必须是 `[]`（不是文本「继续」——那是调用方的回落路径）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'dsh-continue-audit-'));
});
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true });
});

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import type { DshServerHost } from './DshServerHost';
import { normalizeFollowItem } from './protocol';

function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

function okResponse(req: { rpcId: string }, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), {
    status: 200,
  });
}

interface Calls {
  methods: string[];
  prompts: Array<{ content: unknown; mode?: string }>;
}

/**
 * 启动桩 + 续跑资格开关：`continuable` 为 true 时，`start()` 之后的
 * `session/projections` 返回带 `conversationContinuation` 的投影；否则返回 null。
 */
function stubFetch(continuable: boolean): { calls: Calls; markStarted: () => void } {
  const calls: Calls = { methods: [], prompts: [] };
  let started = false;
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as {
      rpcId: string;
      method: string;
      payload: { args: Record<string, unknown> };
    };
    calls.methods.push(req.method);
    switch (req.method) {
      case 'session/projections': {
        // 启动期存在性探针：明确「不存在」→ 走 create。start() 之后 = 续跑资格读取。
        if (!started) return okResponse(req, null);
        return okResponse(req, {
          kind: 'sequenced',
          asOfSeq: 3,
          values: { conversationContinuation: continuable ? 3 : null },
        });
      }
      case 'session/create': {
        const r = req.payload.args.request as { sessionId: string };
        return okResponse(req, { sessionId: r.sessionId, agentPreset: 'standard' });
      }
      case 'session/modelCatalog':
        return okResponse(req, { groups: [] });
      case 'agentPresets/list':
        return okResponse(req, { presets: [{ id: 'standard' }] });
      case 'pluginManager/listBundles':
        return okResponse(req, []);
      case 'commands/list':
        return okResponse(req, []);
      case 'commands/execute':
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      case 'session/prompt': {
        const r = req.payload.args.request as { content: unknown; mode?: string };
        calls.prompts.push({ content: r.content, mode: r.mode });
        return okResponse(req, { accepted: true });
      }
      default:
        return okResponse(req, {});
    }
  });
  return { calls, markStarted: () => { started = true; } };
}

interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  calls: Calls;
}

const adapters: DshAdapter[] = [];

async function makeAdapter(continuable: boolean): Promise<Harness> {
  const { calls, markStarted } = stubFetch(continuable);
  const events: EngineEvent[] = [];
  const host = {
    ensure: async () => undefined,
    gen: 1,
    stop: () => undefined,
    conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
    onExit: () => () => undefined,
    onCatalogSignal: () => () => undefined,
    onCommandsChanged: () => () => undefined,
    onPluginsChanged: () => () => undefined,
    subscribeSession: () => () => undefined,
    subscribeSubagent: () => () => undefined,
  } as unknown as DshServerHost;
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    host,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  await adapter.start();
  // 启动完成后再让 `session/projections` 返回续跑资格投影（启动期探针必须看到 null，
  // 否则会走 resume 分支而不是 create）。
  markStarted();
  return { adapter, events, calls };
}

/** 收尾当前回合（`runTurn` 的 done 由 `turn/end` 解析）。 */
function endTurn(adapter: DshAdapter): void {
  const evt = normalizeFollowItem('app-ses1', wire('turn/end', 9, { turn: 1, reason: 'completed' }));
  if (evt) (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(evt);
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  vi.unstubAllGlobals();
});

describe('DshAdapter · 原生继续生成（空 prompt 续跑）', () => {
  it('★ 资格成立：发空 content 的 prompt 并起回合，返回 true', async () => {
    const h = await makeAdapter(true);
    const ok = await h.adapter.continueTurn();
    expect(ok).toBe(true);
    expect(h.calls.prompts).toHaveLength(1);
    // 关键：续跑必须发空数组（不是文本「继续」——那是调用方回落路径）。
    expect(h.calls.prompts[0]!.content).toEqual([]);
    expect(h.calls.prompts[0]!.mode).toBe('queue');
    // 回合已起跑：turn.started + status running。
    expect(h.events.some((e) => e.type === 'turn.started')).toBe(true);
    expect(h.events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);
    endTurn(h.adapter);
  });

  it('★ 资格不成立：不发 prompt、不起回合，返回 false（调用方回落文本「继续」）', async () => {
    const h = await makeAdapter(false);
    const ok = await h.adapter.continueTurn();
    expect(ok).toBe(false);
    expect(h.calls.prompts).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'turn.started')).toBe(false);
  });

  it('★ 回合在途时拒绝续跑（不叠第二个空 prompt）', async () => {
    const h = await makeAdapter(true);
    expect(await h.adapter.continueTurn()).toBe(true);
    expect(await h.adapter.continueTurn()).toBe(false);
    expect(h.calls.prompts).toHaveLength(1);
    endTurn(h.adapter);
  });
});
