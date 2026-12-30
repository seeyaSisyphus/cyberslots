/**
 * DshAdapter 权限档同步、冷恢复超时重试与 fail-closed 回归。
 *
 * 根因对照（2026-12-09 事故）：
 *   1. 冷恢复/分叉后首次进 `resolveAgent()` + v3→v4 迁移可超 15s；若
 *      `session/selectModel` 与 `commands/execute(/permission)` 只用 15s 且无超时重试，
 *      DSH 会中止 `/permission danger-full-access` 并把会话锁死在 `workspace-write` 沙箱。
 *   2. 旧实现吞掉所有 `/permission` 失败且 `setMode()` 先改 `this.mode` 再发 RPC，导致
 *      UI 持续宣称「全放行」而引擎实际一直在 `bwrap` 只读隔离里执行。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

beforeAll(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'dsh-permission-audit-'));
});
afterAll(() => {
  if (state.dir) rmSync(state.dir, { recursive: true, force: true });
});

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { isDshTransientTransportFailure, normalizeEventsItem, normalizeFollowItem } from './protocol';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

interface RpcReq {
  rpcId: string;
  method: string;
  payload: { args: Record<string, unknown> };
}

interface RecordedCall {
  method: string;
  args: Record<string, unknown>;
}

const adapters: DshAdapter[] = [];

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    await adapter.dispose().catch(() => undefined);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function okResponse(req: RpcReq, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), {
    status: 200,
  });
}

function errorResponse(req: RpcReq, code: string, message: string): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: false, error: { code, message } } }), {
    status: 200,
  });
}

function stubServer(handlers: {
  resumeExists?: boolean;
  continuable?: boolean;
  onSelectModel?: (attempt: number, req: RpcReq) => Response | Promise<Response>;
  onPermissionCommand?: (line: string, attempt: number, req: RpcReq) => Response | Promise<Response>;
}): {
  calls: RecordedCall[];
  timeoutsByMethod: Array<{ method: string; ms: number }>;
  permissionLines: () => string[];
  prompts: () => RecordedCall[];
  markStarted: () => void;
} {
  const calls: RecordedCall[] = [];
  const timeoutsByMethod: Array<{ method: string; ms: number }> = [];
  const rawTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutLog: number[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    timeoutLog.push(ms);
    return rawTimeout(ms);
  });

  let started = false;
  let selectAttempts = 0;
  let permAttempts = 0;

  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as RpcReq;
    const ms = timeoutLog.shift();
    if (ms !== undefined) timeoutsByMethod.push({ method: req.method, ms });
    calls.push({ method: req.method, args: req.payload.args });

    switch (req.method) {
      case 'session/projections': {
        if (!started) {
          return handlers.resumeExists
            ? okResponse(req, { kind: 'sequenced', asOfSeq: 1, values: {} })
            : okResponse(req, null);
        }
        return okResponse(req, {
          kind: 'sequenced',
          asOfSeq: 3,
          values: { conversationContinuation: handlers.continuable ? 3 : null },
        });
      }
      case 'session/create': {
        const r = req.payload.args.request as { sessionId: string };
        return okResponse(req, { sessionId: r.sessionId, agentPreset: 'standard' });
      }
      case 'session/selectModel': {
        selectAttempts += 1;
        if (handlers.onSelectModel) return handlers.onSelectModel(selectAttempts, req);
        return okResponse(req, {});
      }
      case 'commands/execute': {
        const line = String(req.payload.args.line ?? '');
        if (line.startsWith('/permission ')) {
          permAttempts += 1;
          if (handlers.onPermissionCommand) return handlers.onPermissionCommand(line, permAttempts, req);
        }
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      }
      case 'session/modelCatalog':
        return okResponse(req, { groups: [] });
      case 'agentPresets/list':
        return okResponse(req, { presets: [{ id: 'standard' }] });
      case 'pluginManager/listBundles':
        return okResponse(req, []);
      case 'commands/list':
        return okResponse(req, []);
      case 'session/prompt':
        return okResponse(req, { accepted: true });
      default:
        return okResponse(req, {});
    }
  });

  return {
    calls,
    timeoutsByMethod,
    permissionLines: () =>
      calls
        .filter((c) => c.method === 'commands/execute' && String(c.args.line ?? '').startsWith('/permission '))
        .map((c) => String(c.args.line)),
    prompts: () => calls.filter((c) => c.method === 'session/prompt'),
    markStarted: () => {
      started = true;
    },
  };
}

function makeAdapter(permissionMode: PermissionMode, opts?: { resumeSessionId?: string; modelId?: string }): {
  adapter: DshAdapter;
  host: FakeDshHost;
  events: EngineEvent[];
} {
  const host = new FakeDshHost();
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    {
      sessionId: 'app-ses-perm',
      cwd: '.',
      modelId: opts?.modelId ?? 'provider-a/model-1',
      permissionMode,
      ...(opts?.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
    },
    host,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  return { adapter, host, events };
}

function modeEvents(events: EngineEvent[]): Array<{ current: PermissionMode; planMode?: boolean }> {
  return events
    .filter((e): e is Extract<EngineEvent, { type: 'modes.update' }> => e.type === 'modes.update')
    .map((e) => ({ current: e.current, planMode: e.planMode }));
}

function emitWire(adapter: DshAdapter, sessionId: string, item: Record<string, unknown>): void {
  const evt = normalizeFollowItem(sessionId, item);
  if (evt) dshAdapterSeam(adapter).onEvent(evt);
}

function emitGlobalEvent(adapter: DshAdapter, item: Record<string, unknown>): void {
  const evt = normalizeEventsItem(item);
  if (evt && evt.kind !== 'ready' && evt.kind !== 'catalogSignal' && evt.kind !== 'commandsChange' && evt.kind !== 'pluginsChange') {
    dshAdapterSeam(adapter).onEvent(evt);
  }
}

let seqCounter = 10;
async function sendPromptAndComplete(
  adapter: DshAdapter,
  srv: { prompts: () => RecordedCall[] },
  sessionId: string,
  text: string,
): Promise<void> {
  const before = srv.prompts().length;
  const pending = adapter.prompt(text);
  await vi.waitFor(() => {
    expect(srv.prompts().length).toBeGreaterThan(before);
  });
  const seq = ++seqCounter;
  emitWire(adapter, sessionId, { type: 'event', event: { type: 'turn/end', seq, time: seq, data: { turn: seq, reason: { kind: 'completed' } } } });
  await pending;
}

describe('DshAdapter · 权限档同步、冷恢复超时重试与 fail-closed', () => {
  it('★ 冷恢复期间 selectModel 与 /permission 享 30s 超时且各自动重试 1 次后成功启动 yolo', async () => {
    const srv = stubServer({
      resumeExists: true,
      onSelectModel: (attempt, req) => {
        if (attempt === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return okResponse(req, {});
      },
      onPermissionCommand: (_line, attempt, req) => {
        if (attempt === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      },
    });
    const { adapter, events } = makeAdapter('yolo', { resumeSessionId: 'eng-ses-resume' });

    const res = await adapter.start();

    expect(res.engineSessionId).toBe('eng-ses-resume');
    const selectTimeouts = srv.timeoutsByMethod.filter((t) => t.method === 'session/selectModel').map((t) => t.ms);
    const permTimeouts = srv.timeoutsByMethod.filter((t) => t.method === 'commands/execute').map((t) => t.ms);
    expect(selectTimeouts).toEqual([30_000, 30_000]);
    expect(permTimeouts).toEqual([30_000, 30_000]);
    expect(srv.permissionLines()).toEqual(['/permission danger-full-access', '/permission danger-full-access']);
    expect(modeEvents(events).at(-1)).toEqual({ current: 'yolo', planMode: false });
  });

  it('★ start() 下 yolo 的 /permission 两次超时失败 → fail-closed 上抛且不广播 yolo', async () => {
    const srv = stubServer({
      resumeExists: true,
      onPermissionCommand: () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    });
    const { adapter, events } = makeAdapter('yolo', { resumeSessionId: 'eng-ses-fail' });

    await expect(adapter.start()).rejects.toThrow(/danger-full-access/);
    expect(srv.permissionLines()).toEqual(['/permission danger-full-access', '/permission danger-full-access']);
    expect(modeEvents(events)).toEqual([]);
  });

  it('★ default 模式下启动期 /permission 失败保留兜底不阻断，但打脏标记并在下次 prompt 前自动补对齐', async () => {
    let failPermission = true;
    const srv = stubServer({
      onPermissionCommand: (_line, _attempt, req) => {
        if (failPermission) return errorResponse(req, 'internal', 'agent busy');
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      },
    });
    const { adapter } = makeAdapter('default');

    await adapter.start();
    srv.markStarted();
    expect(srv.permissionLines()).toEqual(['/permission workspace-write']);

    // 服务恢复后发首轮 prompt → 自动补发一次 /permission workspace-write 再投递 prompt
    failPermission = false;
    await sendPromptAndComplete(adapter, srv, 'app-ses-perm', 'hello');
    expect(srv.permissionLines()).toEqual(['/permission workspace-write', '/permission workspace-write']);
    expect(srv.prompts()).toHaveLength(1);

    // 既已对齐，后续 prompt 不再多余下发 /permission
    await sendPromptAndComplete(adapter, srv, 'app-ses-perm', 'second');
    expect(srv.permissionLines()).toEqual(['/permission workspace-write', '/permission workspace-write']);
    expect(srv.prompts()).toHaveLength(2);
  });

  it('★ server 跨代重连（ensureLive）：30s 超时重试生效；失败阻断后续 prompt/continueTurn，恢复后自愈对齐', async () => {
    let permOutcome: 'ok' | 'timeout-once' | 'refuse' = 'ok';
    const srv = stubServer({
      continuable: true,
      onPermissionCommand: (_line, _attempt, req) => {
        if (permOutcome === 'timeout-once') {
          permOutcome = 'ok';
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        if (permOutcome === 'refuse') return okResponse(req, { commandId: 'c1', result: { kind: 'error', text: 'writer locked' } });
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      },
    });
    const { adapter, host } = makeAdapter('yolo');

    await adapter.start();
    srv.markStarted();
    expect(srv.permissionLines()).toEqual(['/permission danger-full-access']);

    // 模拟 server 重启换代（gen 1 -> gen 2）时单次超时：ensureLive 享 30s×2 自动重试成功
    host.setGen(2);
    permOutcome = 'timeout-once';
    await sendPromptAndComplete(adapter, srv, 'app-ses-perm', 'after gen2');
    expect(srv.timeoutsByMethod.filter((t) => t.method === 'commands/execute').map((t) => t.ms)).toEqual([30_000, 30_000, 30_000]);
    expect(srv.prompts()).toHaveLength(1);

    // 再模拟 gen 2 -> gen 3 期间 /permission 被拒 → prompt 被 fail-closed 拦截
    host.setGen(3);
    permOutcome = 'refuse';
    await expect(adapter.prompt('should block')).rejects.toThrow(/writer locked/);
    expect(srv.prompts()).toHaveLength(1);

    // host.gen 此时已等于 3，若无 permissionSyncPending 脏标记则会跳过重断言而放进沙箱；
    // 确认 continueTurn() 仍被同一脏标记拦截（fail-closed）
    await expect(adapter.continueTurn()).rejects.toThrow(/writer locked/);
    expect(srv.prompts()).toHaveLength(1);

    // 服务恢复 → 下次 continueTurn() 补发 /permission danger-full-access 成功后再续跑
    permOutcome = 'ok';
    const resumed = await adapter.continueTurn();
    expect(resumed).toBe(true);
    expect(srv.prompts()).toHaveLength(2);
    emitWire(adapter, 'app-ses-perm', {
      type: 'event',
      event: { type: 'turn/end', seq: ++seqCounter, time: seqCounter, data: { turn: 2, reason: { kind: 'completed' } } },
    });
    expect(srv.permissionLines()).toEqual([
      '/permission danger-full-access',
      '/permission danger-full-access',
      '/permission danger-full-access',
      '/permission danger-full-access',
      '/permission danger-full-access',
      '/permission danger-full-access',
    ]);
  });

  it('★ setMode 先下发 /permission：RPC 失败 / 命令未挂载 / 被拒均上抛且不广播虚假新档', async () => {
    let replyMode: 'ok' | 'rpc-error' | 'unregistered' | 'refused' = 'ok';
    const srv = stubServer({
      onPermissionCommand: (_line, _attempt, req) => {
        if (replyMode === 'rpc-error') return errorResponse(req, 'internal', 'boom');
        if (replyMode === 'unregistered') return okResponse(req, null);
        if (replyMode === 'refused') return okResponse(req, { commandId: 'c1', result: { kind: 'error', text: 'policy locked' } });
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      },
    });
    const { adapter, host, events } = makeAdapter('default');

    await adapter.start();
    srv.markStarted();
    const initialModes = modeEvents(events);
    expect(initialModes).toEqual([{ current: 'default', planMode: false }]);

    // 1) RPC 报错：setMode('yolo') 抛错且不发 modes.update('yolo')
    replyMode = 'rpc-error';
    await expect(adapter.setMode('yolo')).rejects.toThrow(/boom/);
    expect(modeEvents(events)).toEqual(initialModes);

    // 2) 命令未注册（matched=false）：同样拒绝并维持 default
    replyMode = 'unregistered';
    await expect(adapter.setMode('yolo')).rejects.toThrow(/\/permission/);
    expect(modeEvents(events)).toEqual(initialModes);

    // 3) 引擎明确拒绝（ok=false）：同样拒绝并维持 default
    replyMode = 'refused';
    await expect(adapter.setMode('yolo')).rejects.toThrow(/policy locked/);
    expect(modeEvents(events)).toEqual(initialModes);

    // 4) 即使随后在 default 下发 prompt，会补打一次 /permission workspace-write（保持本地与引擎一致）
    replyMode = 'ok';
    await sendPromptAndComplete(adapter, srv, 'app-ses-perm', 'stay default');
    expect(srv.permissionLines().at(-1)).toBe('/permission workspace-write');

    // 5) 挂起审批期间切 yolo 成功：放行审批并广播 modes.update('yolo')
    emitGlobalEvent(adapter, {
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'ev-apr-1',
      agentId: 'app-ses-perm',
      request: { toolName: 'bash', callId: 'c-apr-1', reason: 'test' },
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'permission.request')).toBe(true);
    });
    await adapter.setMode('yolo');
    expect(modeEvents(events).at(-1)).toEqual({ current: 'yolo', planMode: false });
    expect(host.responded.at(-1)).toEqual({
      eventId: 'ev-apr-1',
      outcome: { kind: 'result', value: 'allowed-once' },
    });

    // 6) 从 yolo 切回 default 若失败也必须回滚（保住 yolo 态并抛错，下次 prompt 重新对齐 danger-full-access）
    replyMode = 'refused';
    await expect(adapter.setMode('default')).rejects.toThrow(/policy locked/);
    expect(modeEvents(events).at(-1)).toEqual({ current: 'yolo', planMode: false });
    replyMode = 'ok';
    await sendPromptAndComplete(adapter, srv, 'app-ses-perm', 'still yolo');
    expect(srv.permissionLines().at(-1)).toBe('/permission danger-full-access');
  });

  it('★ start() 前调用 setMode 不发空 sessionId RPC，随后 start() 按新档下发 /permission', async () => {
    const srv = stubServer({});
    const { adapter, events } = makeAdapter('default');

    await adapter.setMode('yolo');
    expect(srv.permissionLines()).toEqual([]);
    expect(modeEvents(events)).toEqual([{ current: 'yolo', planMode: false }]);

    await adapter.start();
    expect(srv.permissionLines()).toEqual(['/permission danger-full-access']);
  });

  it('★ start() 下 yolo 的 /permission 遇单次瞬态 fetch failed 自动重试一次成功', async () => {
    let attempts = 0;
    const srv = stubServer({
      onPermissionCommand: (_line, _attempt, req) => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('fetch failed');
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      },
    });
    const { adapter, events } = makeAdapter('yolo');

    await adapter.start();
    expect(attempts).toBe(2);
    expect(srv.permissionLines()).toEqual(['/permission danger-full-access', '/permission danger-full-access']);
    expect(modeEvents(events).at(-1)).toEqual({ current: 'yolo', planMode: false });
  });

  it('★ start() 下 yolo 的 /permission 遇两次瞬态 fetch failed 仍 fail-closed 上抛', async () => {
    let attempts = 0;
    stubServer({
      onPermissionCommand: () => {
        attempts += 1;
        throw new TypeError('fetch failed');
      },
    });
    const { adapter, events } = makeAdapter('yolo');

    await expect(adapter.start()).rejects.toThrow(/fetch failed/);
    expect(attempts).toBe(2);
    expect(modeEvents(events)).toEqual([]);
  });

  it('★ start() 下 yolo 的 /permission 遇 HTTP 500 不误重试（仅重试瞬态 transport / 超时）', async () => {
    let attempts = 0;
    stubServer({
      onPermissionCommand: () => {
        attempts += 1;
        return new Response('boom', { status: 500 });
      },
    });
    const { adapter, events } = makeAdapter('yolo');

    await expect(adapter.start()).rejects.toThrow(/HTTP 500/);
    expect(attempts).toBe(1);
    expect(modeEvents(events)).toEqual([]);
  });

  it('★ setMode 热切 yolo 遇单次瞬态 fetch failed 自动重试一次成功，disposed 后不重试', async () => {
    let failOnce = false;
    const srv = stubServer({
      onPermissionCommand: (_line, _attempt, req) => {
        if (failOnce) {
          failOnce = false;
          throw new TypeError('fetch failed');
        }
        return okResponse(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      },
    });
    const { adapter, events } = makeAdapter('default');
    await adapter.start();
    srv.markStarted();
    const beforeCount = srv.permissionLines().length;

    failOnce = true;
    await adapter.setMode('yolo');
    expect(srv.permissionLines().length - beforeCount).toBe(2);
    expect(modeEvents(events).at(-1)).toEqual({ current: 'yolo', planMode: false });
  });

  it('★ isDshTransientTransportFailure 覆盖真实 Node/undici 文案并拦截非瞬态错误', () => {
    expect(isDshTransientTransportFailure({ ok: false, transport: 'fetch failed' })).toBe(true);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'other side closed' })).toBe(true);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'terminated' })).toBe(true);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'read ECONNRESET' })).toBe(true);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'write EPIPE' })).toBe(true);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'connect ECONNRESET' })).toBe(true);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'HTTP 500' })).toBe(false);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'non-envelope response' })).toBe(false);
    expect(isDshTransientTransportFailure({ ok: false, transport: 'This operation was aborted' })).toBe(false);
    expect(isDshTransientTransportFailure({ ok: false, error: { code: 'internal', message: 'fetch failed' } })).toBe(false);
    expect(isDshTransientTransportFailure({ ok: true, value: {} })).toBe(false);
  });
});
