/**
 * 工作目录缺失（spawn 前置预检）回归测试 —— 会话 cwd 被删除/被文件顶替时：
 *  1. spawn 前给出准确的类型化错误（人话 + 路径），绝不把「目录没了」误导成
 *     「CLI 没装」（旧行为：libuv uv_cwd ENOENT → `spawn ... ENOENT` +
 *     「ACP connection closed」两张红卡）。
 *  2. buildAdapter 不被调用（不 spawn、不产生误导性的下游错误）。
 *  3. 错误卡原文直出（含路径、无「会话启动失败：」前缀噪音、无 ENOENT）。
 *  4. 自管 scratch 目录（纯聊天会话）：缺失直接重建自愈，且不进信任门
 *     （workspaceAutoTrust=false 也不拦 —— 它不是用户工作区）。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineEventEnvelope, EngineId, SessionMeta } from '@shared/types';
import { IPC } from '@shared/ipc';
import type { Mock } from 'vitest';
import { SessionManager, WorkspaceMissingError } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-wsmissing-'));
  dirs.push(state.dir);
});

let seq = 0;

function makeSM(settingsExtra: Record<string, unknown> = {}): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
    notifications: {},
    ...settingsExtra,
  };
  return new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'closed',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

interface Internals {
  sessions: Map<string, Live>;
  startRuntime: (s: Live) => Promise<void>;
  buildAdapter: (...args: unknown[]) => unknown;
}

function internals(sm: SessionManager): Internals {
  return sm as unknown as Internals;
}

function injectSession(sm: SessionManager, meta: SessionMeta): Live {
  const live: Live = { meta, adapter: undefined, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  internals(sm).sessions.set(meta.id, live);
  return live;
}

/** mock buildAdapter：捕获调用并返回只实现 start/dispose 的假 adapter。 */
function stubBuildAdapter(sm: SessionManager, nextId: string): Mock {
  const spy = vi.fn(async () => ({
    start: vi.fn(async () => ({ engineSessionId: nextId })),
    dispose: vi.fn(async () => undefined),
  }));
  internals(sm).buildAdapter = spy;
  return spy;
}

/** 挂载渲染层目标并收集本会话事件（flushBatch 由 fake timers 驱动）。 */
function attachCollector(sm: SessionManager, sessionId: string): EngineEvent[] {
  const events: EngineEvent[] = [];
  const send = vi.fn((channel: string, batch: EngineEventEnvelope[]) => {
    if (channel !== IPC.engineEvent) return;
    for (const env of batch) if (env.sessionId === sessionId) events.push(env.event);
  });
  sm.attach({ isDestroyed: () => false, send } as never);
  return events;
}

const missingDir = (): string => join(state.dir, `gone-${++seq}`, 'nested');

describe('工作目录缺失：spawn 前置预检', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('目录不存在 → 类型化错误 + 不 spawn + 错误卡带路径且无 ENOENT 误导', async () => {
    const sm = makeSM();
    const events = attachCollector(sm, 'a');
    const build = stubBuildAdapter(sm, 'never');
    const cwd = missingDir();
    const live = injectSession(sm, metaOf('a', 'omp', { cwd }));

    await expect(internals(sm).startRuntime(live)).rejects.toBeInstanceOf(WorkspaceMissingError);
    vi.advanceTimersByTime(20); // 只放行 16ms 合批窗口（runAllTimers 会空转扫描定时器）

    // 不 spawn：buildAdapter（= 各适配器 spawn 的唯一入口）零调用。
    expect(build).not.toHaveBeenCalled();
    // 状态落 error（侧栏/总控台可感知），事件两条：status error + error 卡。
    expect(live.meta.status).toBe('error');
    const errorCard = events.find((e) => e.type === 'error');
    expect(errorCard).toBeDefined();
    const message = errorCard?.type === 'error' ? errorCard.message : '';
    expect(message).toContain(cwd); // 路径可达（用户知道是哪个目录）
    expect(message).toContain('工作目录不存在');
    expect(message).not.toContain('ENOENT');
    expect(message).not.toContain('无法启动'); // 「CLI 缺失」误导彻底消失
    expect(message).not.toContain('会话启动失败：'); // 前缀噪音：类型化错误原文直出
    expect(message).not.toMatch(/请|建议|重试/); // 事实卡只写事实，不写修复建议
    expect(errorCard?.type === 'error' ? errorCard.detail : undefined).toMatchObject({
      source: 'client',
      cause: 'app',
      impact: 'blocking',
      phase: 'config',
      code: 'workspace.missing',
    });
    expect(events.some((e) => e.type === 'session.status' && e.status === 'error')).toBe(true);
  });

  it('路径被文件顶替 → 同样类型化拦截（不是文件夹）', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'occupied-file');
    writeFileSync(cwd, 'x');
    const live = injectSession(sm, metaOf('b', 'codex', { cwd }));
    const build = stubBuildAdapter(sm, 'never');

    const err = await internals(sm)
      .startRuntime(live)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(WorkspaceMissingError);
    expect((err as WorkspaceMissingError).reason).toBe('file');
    expect(build).not.toHaveBeenCalled();
    expect(live.meta.status).toBe('error');
  });

  it('目录存在 → 预检零副作用，照常 spawn', async () => {
    const sm = makeSM();
    const cwd = join(state.dir, 'real-project');
    mkdirSync(cwd, { recursive: true });
    const live = injectSession(sm, metaOf('c', 'omp', { cwd }));
    const build = stubBuildAdapter(sm, 'eng-1');

    await internals(sm).startRuntime(live);
    expect(build).toHaveBeenCalledTimes(1);
    expect(live.meta.status).toBe('idle');
  });

  it('纯聊天 scratch 目录缺失（autoTrust=false）→ 重建自愈且不进信任门', async () => {
    const sm = makeSM({ workspaceAutoTrust: false });
    const scratch = join(state.dir, 'scratch', 'chat-1');
    const live = injectSession(sm, metaOf('chat-1', 'omp', { cwd: scratch, chatMode: 'chat' }));
    const build = stubBuildAdapter(sm, 'eng-2');

    await internals(sm).startRuntime(live);
    expect(build).toHaveBeenCalledTimes(1);
    expect(live.meta.status).toBe('idle');
    expect(live.meta.cwd).toBe(scratch);
  });

  it('纯聊天 scratch 目录存在（autoTrust=false）→ 同样不进信任门（原缺陷：被拦）', async () => {
    const sm = makeSM({ workspaceAutoTrust: false });
    const scratch = join(state.dir, 'scratch', 'chat-2');
    mkdirSync(scratch, { recursive: true });
    const live = injectSession(sm, metaOf('chat-2', 'omp', { cwd: scratch, chatMode: 'chat' }));
    const build = stubBuildAdapter(sm, 'eng-3');

    await internals(sm).startRuntime(live);
    expect(build).toHaveBeenCalledTimes(1);
    expect(live.meta.status).toBe('idle');
  });

  it('work 会话仍走信任门（autoTrust=false 且未信任 → UNTRUSTED_WORKSPACE）', async () => {
    const sm = makeSM({ workspaceAutoTrust: false });
    const cwd = join(state.dir, `untrusted-${++seq}`);
    mkdirSync(cwd, { recursive: true });
    const live = injectSession(sm, metaOf('w5', 'omp', { cwd }));
    const build = stubBuildAdapter(sm, 'never');

    await expect(internals(sm).startRuntime(live)).rejects.toThrow(/UNTRUSTED_WORKSPACE/);
    expect(build).not.toHaveBeenCalled();
  });

  it('回退事务中的启动失败不落 error 红卡（防污染已回退干净的会话）', async () => {
    const sm = makeSM();
    const events = attachCollector(sm, 'u1');
    stubBuildAdapter(sm, 'never');
    const cwd = missingDir();
    const live = injectSession(sm, metaOf('u1', 'omp', { cwd }));
    (sm as unknown as { undoingSessions: Set<string> }).undoingSessions.add('u1');

    await expect(internals(sm).startRuntime(live)).rejects.toBeInstanceOf(WorkspaceMissingError);
    vi.advanceTimersByTime(20);

    expect(events).toHaveLength(0); // 无 error 卡、无 status 事件
    expect(live.meta.status).not.toBe('error');
  });

  it('scratch 路径被文件顶替（重建 EEXIST）→ 类型化「不是文件夹」错误', async () => {
    const sm = makeSM();
    const scratch = join(state.dir, 'scratch', 'chat-3');
    mkdirSync(join(state.dir, 'scratch'), { recursive: true });
    writeFileSync(scratch, 'x');
    const live = injectSession(sm, metaOf('chat-3', 'omp', { cwd: scratch, chatMode: 'chat' }));

    const err = await internals(sm)
      .startRuntime(live)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(WorkspaceMissingError);
    expect((err as WorkspaceMissingError).reason).toBe('file');
  });

  it('用户路径（选中会话 warmUp）：错误卡带路径直达渲染层，warmUp 不抛', async () => {
    const sm = makeSM();
    const events = attachCollector(sm, 'warm');
    stubBuildAdapter(sm, 'never');
    const cwd = missingDir();
    injectSession(sm, metaOf('warm', 'omp', { cwd }));

    // 用户路径：会话选中 → warmUp（内部吞掉 rejection，错误经事件卡呈现）。
    await expect(sm.warmUp('warm')).resolves.toBeUndefined();
    vi.advanceTimersByTime(20);

    const errorCard = events.find((e) => e.type === 'error');
    expect(errorCard).toBeDefined();
    const message = errorCard?.type === 'error' ? errorCard.message : '';
    expect(message).toContain(cwd);
    expect(message).toContain('工作目录不存在');
    expect(message).not.toContain('ENOENT');
    expect(message).not.toContain('ACP');
  });
});
