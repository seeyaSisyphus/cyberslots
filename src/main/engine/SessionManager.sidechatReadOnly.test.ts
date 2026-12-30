/**
 * SessionManager 只读 sidechat 主进程总闸 / MCP 单点切断 / 共享 worktree / 瞬态约束 / 漂移守卫回归。
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { BuiltinMcpProvider } from './builtinMcp';
import { asReadOnlyAttestable } from './EngineAdapter';
import { READONLY_SYSTEM_INSTRUCTION } from './readOnlyPolicy';
import { KimiKapAdapter, type KapServerHostLike } from './kimi/KimiKapAdapter';
import type { KimiWireSocket } from './kimi/wireSocket';
import { SessionManager } from './SessionManager';
import { worktreeService } from '../worktree/WorktreeService';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-sidechat-ro-'));
  dirs.push(state.dir);
});
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.disposeAll().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir, { mcpManager: true, mcpServers: [] });
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: SessionMeta['engine'], extra: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestSessionMeta(id, engine, {
    cwd: state.dir,
    modelId: 'm1',
    permissionMode: 'yolo',
    planMode: false,
    ...extra,
  });
}

function injectSidechat(
  sm: SessionManager,
  extra: Partial<SessionMeta> = {},
  adapterOverrides: Parameters<typeof makeFakeEngineAdapter>[0] = {},
) {
  const meta = metaOf('sc-1', 'claude', { sidechat: true, parentId: 'p1', effort: 'high', ...extra });
  const adapter = makeFakeEngineAdapter({
    assertReadOnlyEnforced: async () => ({ enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' }),
    ...adapterOverrides,
  });
  const seam = sessionManagerSeam(sm);
  const live = createTestLiveSession(meta, { adapter });
  seam.sessions.set('sc-1', live);
  return { seam, live, adapter, meta };
}

async function expectGuard(fn: () => Promise<unknown> | unknown): Promise<void> {
  try {
    await fn();
    throw new Error('expected sidechat-guard');
  } catch (err) {
    expect(err).toMatchObject({ code: 'sidechat-guard' });
  }
}

describe('只读 sidechat 主进程写控制面统一拒止', () => {
  it('setMode/setPlanMode/setGoal/setSwarm/setTower/worktree*/文件回退一律 sidechat-guard', async () => {
    const sm = makeSM();
    const { seam } = injectSidechat(sm);
    await expectGuard(() => sm.setMode('sc-1', 'auto'));
    await expectGuard(() => sm.setPlanMode('sc-1', true));
    await expectGuard(() => sm.setGoal('sc-1', 'do it'));
    await expectGuard(() => sm.setSwarm('sc-1', true));
    await expectGuard(() => sm.setTower('sc-1', true));
    await expectGuard(() => sm.changesRevert('sc-1'));
    await expectGuard(() => sm.changesAccept('sc-1'));
    await expectGuard(() => sm.changesUndoRevert('sc-1'));
    await expectGuard(() => sm.markPlanImplemented('sc-1', 'm-plan-1'));
    await expectGuard(() => sm.fork('sc-1'));
    await expectGuard(() => sm.forkToEngine('sc-1', 'codex'));
    await expectGuard(() => sm.worktreeQuickCommit({ sessionId: 'sc-1', title: 'x' }));
    await expectGuard(() => sm.worktreeMigrate({ sessionId: 'sc-1', carryChanges: false }));
    await expectGuard(() => sm.worktreeBranchToWorktree({ sessionId: 'sc-1' }));
    await expectGuard(() => sm.worktreeImplementPlanInWorktree({ sessionId: 'sc-1' }));
    await expectGuard(() => sm.worktreeMergeFinalize({ sessionId: 'sc-1', cleanup: false, returnToSource: false }));
    await expectGuard(() => sm.sessionWorkspaceUpdate({ sessionId: 'sc-1' }));
    // 普通会话不套用只读闸门（走原本业务校验）
    seam.sessions.set('n-1', createTestLiveSession(metaOf('n-1', 'claude', { sidechat: false })));
    await expect(sm.setMode('n-1', 'auto')).resolves.toBe('auto');
  });

  it('纯消息回退仍可用：不调用磁盘文件级 undoRevert，仅截断消息', async () => {
    const sm = makeSM();
    const { seam } = injectSidechat(sm);
    const messages: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'q1', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'a1', streaming: false, createdAt: 2 },
      { kind: 'user', id: 'u2', turnId: 2, text: 'q2', createdAt: 3 },
    ];
    await sm.saveMessages('sc-1', messages);
    const undoRevert = vi.spyOn(seam.changes, 'undoRevert');
    await sm.undoToMessage('sc-1', 'u2');
    expect(undoRevert).not.toHaveBeenCalled();
    expect(sm.getMessages('sc-1').map((m) => m.id)).toEqual(['u1', 'a1']);
    undoRevert.mockRestore();
  });
});

describe('buildAdapter 单点 MCP 切断与只读注入', () => {
  it('sidechat：跳过内置 MCP 收集/外部 mcpEntries，适配器构造期冻结 readOnly；普通会话照常收集', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const mcpFile = join(state.dir, 'browser-mcp.json');
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: { browser: { command: 'node' } } }), 'utf8');
    const isEnabled = vi.fn(() => true);
    const provider: BuiltinMcpProvider = {
      id: 'browser',
      hintFlag: 'browser',
      isEnabled,
      acpMcpServers: () => [],
      ompHostMcpServers: () => [],
      claudeMcpConfigPath: () => mcpFile,
      codexConfigArgs: () => ['-c', 'mcp_servers.browser.command="node"'],
      logDegraded: () => undefined,
      prewarm: () => undefined,
    };
    const disposeProvider = sm.registerBuiltinMcpProvider(provider);
    try {
      const sideMeta = metaOf('sc-adapter', 'claude', { sidechat: true });
      seam.sessions.set('sc-adapter', createTestLiveSession(sideMeta));
      const sideAdapter = await seam.buildAdapter(sideMeta);
      expect(isEnabled).not.toHaveBeenCalled();
      expect(asReadOnlyAttestable(sideAdapter)).toBeDefined();
      await expect(sideAdapter.setMode('auto')).rejects.toThrow(/只读|Read-only/);

      const normalMeta = metaOf('n-adapter', 'claude', { sidechat: false });
      seam.sessions.set('n-adapter', createTestLiveSession(normalMeta));
      await seam.buildAdapter(normalMeta);
      // 不钉次数：普通会话有两条求值路径（启动期 collectBuiltinMcp + 网关租约 resolveLiveMcpAccess），
      // claude 两条都会走；钉死 1 次会把合法新增路径打成假红。「sidechat 一次都不许调」由上一条钉住。
      expect(isEnabled).toHaveBeenCalled();
    } finally {
      disposeProvider();
    }
  });
});

describe('共享父 worktree / 瞬态约束 / 断言与漂移守卫', () => {
  it('sidechat fork 共享父 worktree 且不调用 worktree.forkFrom / markOwnership', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const parentMeta = metaOf('p1', 'codex', {
      chatMode: 'work',
      engineSessionId: 'thread-parent',
      worktree: { branch: 'cs/source', entries: [{ path: state.dir, repoRoot: state.dir, sourceRepo: state.dir, branch: 'cs/source', baseCommit: 'abc', managed: true }] },
    });
    seam.sessions.set(
      'p1',
      createTestLiveSession(parentMeta, {
        adapter: makeFakeEngineAdapter({
          forkSource: async () => ({ threadId: 'thread-parent' }),
        }),
      }),
    );
    seam.messageStore.append('p1', { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: 1 });
    seam.messageStore.append('p1', { kind: 'text', id: 'a1', turnId: 1, text: 'a', streaming: false, createdAt: 1 });
    const forkFrom = vi.spyOn(worktreeService, 'forkFrom');
    const markOwnership = vi.spyOn(worktreeService, 'markOwnership');
    try {
      const branch = await sm.fork('p1', { sidechat: true });
      expect(forkFrom).not.toHaveBeenCalled();
      expect(markOwnership).not.toHaveBeenCalled();
      expect(branch.cwd).toBe(parentMeta.cwd);
      expect(branch.worktree?.branch).toBe('cs/source');
      expect(branch.permissionMode).toBe('default');
      expect(branch.planMode).toBe(false);
    } finally {
      forkFrom.mockRestore();
      markOwnership.mockRestore();
    }
  });

  it('promptInner 瞬态只读约束仅进 engineText，不写 MessageStore / displayText', async () => {
    const sm = makeSM();
    const captured: string[] = [];
    const { seam, live } = injectSidechat(sm, { engine: 'opencode' }, {
      prompt: async (text: string) => {
        captured.push(text);
      },
    });
    // adapter 需与 meta.engine 保持一致（injectSidechat 默认 claude；此处改 opencode）
    live.meta.engine = 'opencode';
    const result = await sm.prompt('sc-1', '解释这个函数', undefined, undefined, 'u-1', 'user', { displayText: '解释这个函数' });
    expect(result.delivered).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.startsWith(READONLY_SYSTEM_INSTRUCTION)).toBe(true);
    expect(captured[0]!).toContain('解释这个函数');
    const saved = sm.getMessages('sc-1').find((m) => m.kind === 'user' && m.id === 'u-1');
    expect(saved && saved.kind === 'user' ? saved.text : '').toBe('解释这个函数');
    expect(saved && saved.kind === 'user' ? saved.text : '').not.toContain(READONLY_SYSTEM_INSTRUCTION);
    expect(seam.sessions.get('sc-1')?.readOnlyToolMode).toBe('read-only-tools');
  });

  it('断言后模式漂移：取消当前回合并阻断后续 prompt；断言前滞后/乱序回声不误杀', async () => {
    const sm = makeSM();
    const cancel = vi.fn(async () => undefined);
    const { seam, live, adapter } = injectSidechat(sm, { sidechat: true }, {
      cancel,
    });
    // 断言前滞后回声：不应触发漂移
    live.readOnlyAttested = false;
    seam.onEngineEvent('sc-1', { type: 'modes.update', current: 'auto', available: ['default', 'auto', 'yolo'], planMode: false });
    expect(live.readOnlyDrift).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();

    // 断言后确认漂移：立即阻断 + 取消当前回合 + 阻断后续 prompt
    live.meta.status = 'running';
    live.readOnlyAttested = true;
    seam.onEngineEvent('sc-1', { type: 'modes.update', current: 'auto', available: ['default', 'auto', 'yolo'], planMode: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(live.readOnlyDrift).toContain('modes:auto');
    expect(live.readOnlyAttested).toBe(false);
    expect(cancel).toHaveBeenCalled();
    await expect(sm.prompt('sc-1', '再问一次')).rejects.toMatchObject({ code: 'sidechat-guard' });
    expect(adapter).toBeDefined();
  });
});


describe('运行期漂移（DSH/OMP/OpenCode）在 SessionManager 投递前阻断', () => {
  it('三引擎运行期只读断言失效后 prompt 被 sidechat-guard 阻断且不调用 adapter.prompt', async () => {
    for (const engine of ['dsh', 'omp', 'opencode'] as const) {
      const sm = makeSM();
      let promptCalls = 0;
      const { live } = injectSidechat(
        sm,
        { engine, engineSessionId: `${engine}-live` },
        {
          prompt: async () => {
            promptCalls += 1;
          },
          assertReadOnlyEnforced: async () => ({
            enforcement: engine === 'omp' ? 'native-tool-fence' : engine === 'opencode' ? 'permission-ruleset' : 'os-sandbox',
            active: false,
            detail: 'runtime-drift',
          }),
        },
      );
      expect(live.meta.engine).toBe(engine);
      await expect(sm.prompt('sc-1', '读取这个文件')).rejects.toMatchObject({ code: 'sidechat-guard' });
      expect(promptCalls, engine).toBe(0);
      expect(live.readOnlyAttested, engine).toBe(false);
    }
  });
});

describe('只读 sidechat 生命周期矩阵（首启/原生 fork 接管/懒唤醒/恢复/热重启/重连）', () => {
  function lifecycleLive(
    sm: SessionManager,
    id: string,
    extra: Partial<SessionMeta> = {},
  ) {
    const meta = metaOf(id, 'codex', {
      sidechat: true,
      chatMode: 'work',
      cwd: state.dir,
      status: 'closed',
      permissionMode: 'default',
      planMode: false,
      ...extra,
    });
    const live = createTestLiveSession(meta, { adapter: undefined, adapterLastUsedAt: Date.now() });
    sessionManagerSeam(sm).sessions.set(id, live);
    return live;
  }

  it('首启：fresh start 完成原生只读断言后才 ready 并记录实际 toolMode', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const live = lifecycleLive(sm, 'sc-first');
    const assertCalls: string[] = [];
    seam.setBuildAdapter(async () =>
      makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: 'eng-first' }),
        assertReadOnlyEnforced: async () => {
          assertCalls.push('attest');
          return { enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' };
        },
      }),
    );
    await seam.startRuntime(live);
    expect(live.meta.engineSessionId).toBe('eng-first');
    expect(live.readOnlyAttested).toBe(true);
    expect(live.readOnlyToolMode).toBe('read-only-tools');
    expect(assertCalls).toEqual(['attest']);
  });

  it('原生 fork 继承写权限：父会话 yolo/plan 派生 sidechat 冻结只读；接管断言失败即拒绝启动', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const parentMeta = metaOf('p-write', 'codex', {
      chatMode: 'work',
      cwd: state.dir,
      permissionMode: 'yolo',
      planMode: true,
      engineSessionId: 'thread-parent',
    });
    seam.sessions.set(
      'p-write',
      createTestLiveSession(parentMeta, {
        adapter: makeFakeEngineAdapter({
          forkSource: async () => ({ threadId: 'thread-parent', lastTurnId: 'turn-1' }),
        }),
      }),
    );
    const branch = await sm.fork('p-write', { sidechat: true });
    expect(branch.permissionMode).toBe('default');
    expect(branch.planMode).toBe(false);
    expect(branch.forkPendingFromId).toBe('thread-parent');
    const branchLive = seam.sessions.get(branch.id)!;

    let attestCalls = 0;
    seam.setBuildAdapter(async () =>
      makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: 'eng-fork-child' }),
        assertReadOnlyEnforced: async () => {
          attestCalls += 1;
          // 首次 start 通过；fork 接管时仍继承写权限（断言失败）必须阻断
          return attestCalls === 1
            ? { enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' }
            : { enforcement: 'native-tool-fence', active: false, detail: 'inherited-write' };
        },
      }),
    );
    await expect(seam.startRuntime(branchLive)).rejects.toMatchObject({ code: 'sidechat-guard' });
    expect(attestCalls).toBe(2);
    expect(branchLive.readOnlyAttested).toBe(false);
  });

  it('懒唤醒：持久化待唤醒会话无 adapter，ensureRuntime 首启即完成只读断言', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const live = lifecycleLive(sm, 'sc-lazy', { engineSessionId: 'eng-lazy' });
    const seenResume: Array<string | undefined> = [];
    let attestCalls = 0;
    seam.setBuildAdapter(async (_meta, resumeSessionId) => {
      seenResume.push(resumeSessionId);
      return makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: resumeSessionId ?? 'eng-lazy-new' }),
        assertReadOnlyEnforced: async () => {
          attestCalls += 1;
          return { enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' };
        },
      });
    });
    await seam.ensureRuntime(live);
    expect(live.adapter).toBeDefined();
    expect(live.readOnlyAttested).toBe(true);
    expect(attestCalls).toBe(1);
    expect(seenResume).toEqual(['eng-lazy']);
    expect(live.meta.engineSessionId).toBe('eng-lazy');
  });

  it('恢复：恢复会话回显缺失（断言失败）时拒绝启动且不留下半启动 adapter', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const live = lifecycleLive(sm, 'sc-restore', { engineSessionId: 'eng-restore' });
    let disposeCalls = 0;
    seam.setBuildAdapter(async () =>
      makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: 'eng-restore' }),
        dispose: async () => {
          disposeCalls += 1;
        },
        assertReadOnlyEnforced: async () => ({
          enforcement: 'native-tool-fence',
          active: false,
          detail: 'restore-echo-missing',
        }),
      }),
    );
    await expect(seam.startRuntime(live)).rejects.toMatchObject({ code: 'sidechat-guard' });
    expect(live.readOnlyAttested).toBe(false);
    expect(live.adapter).toBeUndefined();
    expect(disposeCalls).toBe(1);
  });

  it('热重启：suspend 后新 adapter 必须重新断言；缺失围栏的新回合启动被阻断', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const live = lifecycleLive(sm, 'sc-hot');
    let generation = 0;
    let failAttest = false;
    seam.setBuildAdapter(async () => {
      generation += 1;
      const gen = generation;
      return makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: 'eng-hot' }),
        assertReadOnlyEnforced: async () => {
          expect(gen).toBeGreaterThan(0);
          return failAttest
            ? { enforcement: 'native-tool-fence', active: false, detail: 'runtime-fence-missing' }
            : { enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' };
        },
      });
    });
    await seam.startRuntime(live);
    expect(live.readOnlyAttested).toBe(true);
    expect(generation).toBe(1);

    seam.suspendAdapter(live, 'test-hot-restart');
    expect(live.adapter).toBeUndefined();
    await seam.startRuntime(live);
    expect(generation).toBe(2);
    expect(live.readOnlyAttested).toBe(true);

    seam.suspendAdapter(live, 'test-hot-restart-fail');
    failAttest = true;
    await expect(seam.startRuntime(live)).rejects.toMatchObject({ code: 'sidechat-guard' });
    expect(generation).toBe(3);
    expect(live.readOnlyAttested).toBe(false);
    expect(live.adapter).toBeUndefined();
  });

  it('重连：生命周期恢复断言前不残留旧断言状态；每次 start/ensure 都重新绑定 adapter', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const live = lifecycleLive(sm, 'sc-reconnect', { engineSessionId: 'eng-reconnect' });
    const assertions: number[] = [];
    seam.setBuildAdapter(async () =>
      makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: 'eng-reconnect' }),
        assertReadOnlyEnforced: async () => {
          assertions.push(Date.now());
          return { enforcement: 'native-tool-fence', active: true, toolMode: 'read-only-tools' };
        },
      }),
    );
    await seam.ensureRuntime(live);
    live.readOnlyAttested = false; // 模拟重连前旧断言状态失效
    seam.suspendAdapter(live, 'reconnect');
    await seam.ensureRuntime(live);
    expect(assertions.length).toBe(2);
    expect(live.readOnlyAttested).toBe(true);
    expect(live.readOnlyToolMode).toBe('read-only-tools');
  });

  it('Kimi 原生 fork yolo 父会话开 sidechat：断言后滞后低版本回声不阻断 prompt；真漂移仍 sidechat-guard 阻断', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const parentMeta = metaOf('p-kimi', 'kimi', {
      permissionMode: 'yolo',
      planMode: false,
      engineSessionId: 'parent-kimi-1',
      modelId: 'kimi-k2',
    });
    seam.sessions.set(
      'p-kimi',
      createTestLiveSession(parentMeta, {
        adapter: makeFakeEngineAdapter({
          fork: async () => ({ engineSessionId: 'forked-kimi-1' }),
        }),
      }),
    );
    seam.messageStore.append('p-kimi', { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 1 });
    seam.messageStore.append('p-kimi', { kind: 'text', id: 'a1', turnId: 1, text: 'hi', streaming: false, createdAt: 1 });

    const branch = await sm.fork('p-kimi', { sidechat: true });
    expect(branch.sidechat).toBe(true);
    expect(branch.permissionMode).toBe('default');
    expect(branch.planMode).toBe(false);
    expect(branch.engineSessionId).toBe('forked-kimi-1');

    type Json = Record<string, unknown>;
    class LocalKimiSocket extends EventEmitter implements KimiWireSocket {
      readyState = 1;
      send(data: string): void {
        const parsed = JSON.parse(data) as Json;
        if (parsed.type === 'subscribe') {
          queueMicrotask(() => {
            this.push({ type: 'response', request_id: String(parsed.request_id ?? ''), code: 0, msg: 'ok' });
            // 启动期间 subscribe 后也推一条更早的 yolo 快照（profile_revision: 90 < 200）
            this.pushAgent({ permission_mode: 'yolo', plan_mode: true, profile_revision: 90 });
          });
        }
      }
      close(): void {
        this.readyState = 3;
        this.emit('close');
      }
      push(frame: unknown): void {
        this.emit('message', JSON.stringify(frame));
      }
      pushAgent(over: Json): void {
        this.push({
          type: 'agent',
          session_id: 'forked-kimi-1',
          agent_id: 'main',
          event_created_at: new Date().toISOString(),
          status: 'idle',
          compacting: false,
          swarm_mode: false,
          tower_mode: false,
          permission_mode: 'manual',
          plan_mode: false,
          ...over,
        });
      }
    }

    let socket: LocalKimiSocket | undefined;
    let profileRev = 199;
    const host: KapServerHostLike = {
      ensure: async () => ({ origin: 'http://127.0.0.1:1', token: 'fake-token', gen: 1 }),
      fetchServerMeta: async () => ({ serverVersion: '2.7.2', capabilities: {}, fetchedAt: Date.now() }),
      fetchModelCatalog: async () => [{ model: 'kimi-k2', provider: 'fake', displayName: 'Kimi K2', maxContextSize: 200_000 }],
      stop: () => undefined,
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(rawUrl).pathname.replace(/^\/api\/v1/, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : undefined;
      let data: unknown = {};
      if (method === 'GET' && path === '/sessions/forked-kimi-1') {
        data = { id: 'forked-kimi-1', agent_config: { model: 'kimi-old', permission_mode: 'yolo', plan_mode: true } };
      } else if (method === 'POST' && path === '/sessions/forked-kimi-1/profile') {
        profileRev += 1;
        const cfg = (body?.agent_config as Json | undefined) ?? {};
        data = {
          session: { id: 'forked-kimi-1' },
          agent: {
            ...(cfg.permission_mode === 'manual' ? { permission_mode: 'manual', plan_mode: false } : {}),
            profile_revision: profileRev,
          },
        };
      } else if (method === 'GET' && path === '/sessions/forked-kimi-1/skills') {
        data = { skills: [] };
      } else if (method === 'GET' && path.endsWith('/turns')) {
        data = { turns: [], has_more: false };
      } else if (method === 'GET' && path === '/sessions/forked-kimi-1/goal') {
        data = null;
      } else if (method === 'POST' && path === '/sessions/forked-kimi-1/prompts') {
        data = { prompt_id: 'prompt-1' };
        // ready/readOnlyAttested=true 之后迟到到达的锁定前旧档回声（revision 100 < 200）
        setImmediate(() => {
          socket?.pushAgent({ permission_mode: 'yolo', plan_mode: true, profile_revision: 100 });
          setImmediate(() => {
            const now = new Date().toISOString();
            socket?.push({
              type: 'turn.started',
              session_id: 'forked-kimi-1',
              agent_id: 'main',
              event_created_at: now,
              turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] },
            });
            socket?.push({
              type: 'turn.ended',
              session_id: 'forked-kimi-1',
              agent_id: 'main',
              event_created_at: now,
              turn: {
                turn_id: 't1',
                ordinal: 1,
                kind: 'agent',
                status: 'ended',
                outcome: 'completed',
                started_at: now,
                ended_at: now,
                steps: [],
              },
            });
          });
        });
      }
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    seam.setBuildAdapter(async (meta, resumeSessionId, _startupFacts, adapterEpoch) =>
      new KimiKapAdapter(
        {
          host,
          cwd: meta.cwd,
          turnTimeoutMin: 0,
          readOnly: true,
          resumeSessionId,
          modelId: meta.modelId,
          fetchImpl,
          createWebSocket: () => {
            const ws = new LocalKimiSocket();
            socket = ws;
            queueMicrotask(() => ws.emit('open'));
            return ws;
          },
        },
        seam.adapterEventSink(meta.id, adapterEpoch ?? 0),
      ),
    );

    const firstPrompt = await sm.prompt(branch.id, '帮我总结这里发生了什么');
    expect(firstPrompt.delivered).toBe(true);
    const branchLive = seam.sessions.get(branch.id)!;
    expect(branchLive.readOnlyAttested).toBe(true);
    expect(branchLive.readOnlyDrift).toBeUndefined();

    // 真实运行期再次切回 yolo（profile_revision: 300 >= 200）：主进程总闸 fail-closed 永久阻断
    socket?.pushAgent({ permission_mode: 'yolo', plan_mode: false, profile_revision: 300 });
    await new Promise((r) => setTimeout(r, 20));
    expect(branchLive.readOnlyDrift).toContain('modes:yolo');
    expect(branchLive.readOnlyAttested).toBe(false);
    await expect(sm.prompt(branch.id, '真漂移后再提问')).rejects.toMatchObject({ code: 'sidechat-guard' });
  });
});

describe('共享父 worktree 保护（父会话未提交改动不被 sidechat 删除波及）', () => {
  it('删除共享 worktree 的 sidechat：不 precheck/不 cleanup 检出，父会话与未提交文件原样保留', async () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const worktree = {
      branch: 'cs/source',
      entries: [
        {
          path: state.dir,
          repoRoot: state.dir,
          sourceRepo: state.dir,
          branch: 'cs/source',
          baseCommit: 'abc',
          managed: true,
        },
      ],
    };
    seam.sessions.set(
      'p-protect',
      createTestLiveSession(metaOf('p-protect', 'codex', { chatMode: 'work', cwd: state.dir, worktree })),
    );
    seam.sessions.set(
      'sc-shared-wt',
      createTestLiveSession(
        metaOf('sc-shared-wt', 'codex', {
          sidechat: true,
          parentId: 'p-protect',
          chatMode: 'work',
          cwd: state.dir,
          worktree,
        }),
      ),
    );
    const dirtyFile = join(state.dir, 'parent-uncommitted.txt');
    writeFileSync(dirtyFile, 'parent uncommitted change\n', 'utf8');
    const precheck = vi.spyOn(worktreeService, 'precheckDelete');
    const cleanup = vi.spyOn(worktreeService, 'cleanup');
    try {
      await sm.delete('sc-shared-wt');
      expect(precheck).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(seam.sessions.has('p-protect')).toBe(true);
      expect(existsSync(dirtyFile)).toBe(true);
    } finally {
      precheck.mockRestore();
      cleanup.mockRestore();
    }
  });
});
