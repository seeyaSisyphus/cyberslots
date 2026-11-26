/**
 * SessionManager.fork · sidechat 初始化回归。
 *
 * 钉死四件事：
 *   ① sidechat 取消只读限制：codex 分支不再强切 plan 模式（planMode=false），直接继承父会话权限档；
 *   ② 父会话处于 planMode=true 时，sidechat 仍以 planMode=false 启动（分支输入框无 Plan 开关，避免锁死在 plan 态）且继承父权限档；
 *   ③ settings.engineDefaults[engine].effort 存在时，分支思考档取该默认值；
 *   ④ 普通 fork（无 sidechat）不套用上述初始化，planMode / permissionMode / effort 原样继承父会话。
 *
 * 不依赖真实引擎进程：父会话注入已就绪的适配器桩，fork 只走 forkSource 采集
 * （与 SessionManager.codexFork.test.ts 同款轻量构造）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import { sidechatIsolation } from '@shared/sidechat';
import type { EngineDefaults, PartialEngineMap, SessionMeta } from '@shared/types';
import type { FacetedEngineAdapter } from './EngineAdapter';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-sidechat-defaults-'));
  dirs.push(state.dir);
});

/**
 * 构造被测对象：本路径只用到 settings 与 messageStore；其余构造依赖空桩即可。
 * `workspaces` 必须存在 —— 构造函数会跑 sweepWorktreeWorkspaceEntities。
 */
function makeSM(engineDefaults: PartialEngineMap<EngineDefaults> = {}): SessionManager {
  const { sm } = createTestSessionManager(state.dir, { engineDefaults });
  return sm;
}

/** 注入父会话：已就绪的适配器（桩）—— fork 采集只走它的 forkSource。 */
function injectParent(
  sm: SessionManager,
  adapter: Partial<FacetedEngineAdapter>,
  overrides: Partial<SessionMeta> = {},
) {
  const seam = sessionManagerSeam(sm);
  const meta = makeTestSessionMeta('p1', 'codex', {
    title: '父',
    cwd: '',
    chatMode: 'work',
    modelId: 'gpt-x',
    engineSessionId: 'thread-parent',
    ...overrides,
  });
  seam.sessions.set('p1', createTestLiveSession(meta, { adapter: makeFakeEngineAdapter(adapter) }));
  seam.messageStore.append('p1', { kind: 'user', id: 'u1', turnId: 1, text: '问', createdAt: 1 });
  seam.messageStore.append('p1', { kind: 'text', id: 'a1', turnId: 1, text: '答', streaming: false, createdAt: 1 });
  return seam;
}

/** codex 的真实形态只有 forkSource（fork 已删）—— 桩必须同形，避免走到 native 分支。 */
function codexAdapter(): Partial<FacetedEngineAdapter> {
  return {
    forkSource: async () => ({ threadId: 'thread-parent' }),
    dispose: async () => undefined,
  };
}

describe('SessionManager.fork · sidechat 初始化', () => {
  it('codex 父会话的 sidechat 分支不再强制进 plan 模式，直接继承父会话权限档', async () => {
    const sm = makeSM();
    injectParent(sm, codexAdapter(), { permissionMode: 'auto', planMode: false });
    expect(sidechatIsolation('codex')).toBe('none');

    const branch = await sm.fork('p1', { sidechat: true });

    expect(branch.sidechat).toBe(true);
    expect(branch.planMode).toBe(false);
    expect(branch.permissionMode).toBe('auto');
  });

  it('父会话处于 planMode=true 时，sidechat 不继承 planMode（避免困在无 Plan 开关的分支）但继承权限档', async () => {
    const sm = makeSM();
    injectParent(sm, codexAdapter(), { permissionMode: 'yolo', planMode: true });

    const branch = await sm.fork('p1', { sidechat: true });

    expect(branch.sidechat).toBe(true);
    expect(branch.planMode).toBe(false);
    expect(branch.permissionMode).toBe('yolo');
  });

  it('settings.engineDefaults[engine].effort 存在时覆盖分支思考档', async () => {
    const sm = makeSM({ codex: { effort: 'high' } });
    injectParent(sm, codexAdapter(), { effort: 'low' });

    const branch = await sm.fork('p1', { sidechat: true });

    expect(branch.sidechat).toBe(true);
    expect(branch.effort).toBe('high');
  });

  it('普通 fork（无 sidechat）不改变 planMode / permissionMode / effort', async () => {
    // 引擎默认档刻意与父会话不同：普通 fork 若误走 sidechat 初始化会立刻露馅。
    const sm = makeSM({ codex: { effort: 'high' } });
    const internals = injectParent(sm, codexAdapter(), { permissionMode: 'auto', planMode: true, effort: 'low' });

    const branch = await sm.fork('p1');

    expect(branch.sidechat).toBeUndefined();
    expect(branch.planMode).toBe(true);
    expect(branch.permissionMode).toBe('auto');
    expect(branch.effort).toBe('low');
    // 父会话自身也不被改写。
    const parent = internals.sessions.get('p1')!.meta;
    expect(parent.planMode).toBe(true);
    expect(parent.permissionMode).toBe('auto');
    expect(parent.effort).toBe('low');
  });
});
