/**
 * SessionManager.fork · sidechat 初始化回归（评审缺口补齐）。
 *
 * 钉死三件事：
 *   ① codex 父会话的 sidechat 分支必须落 plan 模式（sidechatIsolation === 'plan'）；
 *   ② settings.engineDefaults[engine].effort 存在时，分支思考档取该默认值；
 *   ③ 普通 fork（无 sidechat）不套用上述初始化，planMode/effort 原样继承父会话。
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
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { EngineAdapter } from './EngineAdapter';
import { SessionManager } from './SessionManager';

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
function makeSM(engineDefaults: Record<string, { effort?: string }> = {}): SessionManager {
  return new SessionManager(
    {
      get: () => ({
        cnyRate: 7.2,
        workspaceAutoTrust: true,
        workspaces: [],
        engineDefaults,
        browserUse: { enabled: false },
        computerUse: undefined,
        vision: { enabled: false, targets: [] },
        mcpManager: false,
        mcpServers: [],
        errorRetry: { enabled: false },
        notifications: { taskComplete: false, error: false },
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

interface Internals {
  sessions: Map<string, { meta: SessionMeta; adapter?: Partial<EngineAdapter> }>;
  messageStore: { append: (s: string, m: UnifiedMessage) => void; get: (s: string) => UnifiedMessage[] };
}

/** 注入父会话：已就绪的适配器（桩）—— fork 采集只走它的 forkSource。 */
function injectParent(
  sm: SessionManager,
  adapter: Partial<EngineAdapter>,
  overrides: Partial<SessionMeta> = {},
): Internals {
  const internals = sm as unknown as Internals;
  const meta = {
    id: 'p1',
    engine: 'codex',
    title: '父',
    cwd: '',
    chatMode: 'work',
    modelId: 'gpt-x',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    engineSessionId: 'thread-parent',
    ...overrides,
  } as SessionMeta;
  internals.sessions.set('p1', { meta, adapter });
  internals.messageStore.append('p1', { kind: 'user', id: 'u1', turnId: 1, text: '问', createdAt: 1 });
  internals.messageStore.append('p1', { kind: 'text', id: 'a1', turnId: 1, text: '答', streaming: false, createdAt: 1 });
  return internals;
}

/** codex 的真实形态只有 forkSource（fork 已删）—— 桩必须同形，避免走到 native 分支。 */
function codexAdapter(): Partial<EngineAdapter> {
  return {
    forkSource: async () => ({ threadId: 'thread-parent' }),
    dispose: async () => undefined,
  };
}

describe('SessionManager.fork · sidechat 初始化', () => {
  it('codex 父会话的 sidechat 分支进入 plan 模式', async () => {
    const sm = makeSM();
    injectParent(sm, codexAdapter());
    // 前置：本用例覆盖的隔离形态就是 plan（其余引擎走 guard/none，见 @shared/sidechat）。
    expect(sidechatIsolation('codex')).toBe('plan');

    const branch = await sm.fork('p1', { sidechat: true });

    expect(branch.sidechat).toBe(true);
    expect(branch.planMode).toBe(true);
  });

  it('settings.engineDefaults[engine].effort 存在时覆盖分支思考档', async () => {
    const sm = makeSM({ codex: { effort: 'high' } });
    injectParent(sm, codexAdapter(), { effort: 'low' });

    const branch = await sm.fork('p1', { sidechat: true });

    expect(branch.sidechat).toBe(true);
    expect(branch.effort).toBe('high');
  });

  it('普通 fork（无 sidechat）不改变 planMode / effort', async () => {
    // 引擎默认档刻意与父会话不同：普通 fork 若误走 sidechat 初始化会立刻露馅。
    const sm = makeSM({ codex: { effort: 'high' } });
    const internals = injectParent(sm, codexAdapter(), { planMode: false, effort: 'low' });

    const branch = await sm.fork('p1');

    expect(branch.sidechat).toBeUndefined();
    expect(branch.planMode).toBe(false);
    expect(branch.effort).toBe('low');
    // 父会话自身也不被改写。
    const parent = internals.sessions.get('p1')!.meta;
    expect(parent.planMode).toBe(false);
    expect(parent.effort).toBe('low');
  });
});
