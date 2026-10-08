/**
 * SessionManager 侧惰性分叉接线回归（2026-10-07 真机事故的编排层锁）。
 *
 * 钉死三件事：
 *   ① 父进程只调 `forkSource()` 采集源，**绝不**执行 `fork()`（writer 归属事故根因）；
 *   ② 分支 meta 落 `forkPendingFromId` / `forkPendingLastTurnId`，且**不写 contextSeed**
 *      （原生分叉无需重放历史；写了就会双份灌）；
 *   ③ 两个待就标记**不进广播**（纯主进程与适配器之间的状态，渲染层不消费）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EngineAdapter } from './EngineAdapter';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { projectMetasForBroadcast, SessionManager } from './SessionManager';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-codex-fork-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    {
      get: () => ({
        cnyRate: 7.2,
        workspaceAutoTrust: true,
        workspaces: [],
        engineDefaults: {},
        browserUse: { enabled: false },
        computerUse: undefined,
        vision: { enabled: false, targets: [] },
        mcpManager: false,
        mcpServers: [],
        errorRetry: { enabled: false },
        notifications: { taskComplete: false, error: false },
      }),
    } as never,
    {} as never, {} as never, {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never, { entries: () => [], record: () => undefined } as never,
  );
}

interface Internals {
  sessions: Map<string, { meta: SessionMeta; adapter?: unknown }>;
  messageStore: { append: (s: string, m: UnifiedMessage) => void; get: (s: string) => UnifiedMessage[] };
}

/** 注入父会话：已就绪的适配器（桩）—— fork 采集只走它的 forkSource。 */
function injectParent(sm: SessionManager, adapter: Partial<EngineAdapter>): Internals {
  const it = sm as unknown as Internals;
  const meta = {
    id: 'p1', engine: 'codex', title: '父', cwd: 'D:/x', chatMode: 'work', modelId: 'gpt-x',
    permissionMode: 'default', planMode: false, status: 'idle', createdAt: 1, updatedAt: 1, pinned: false,
    engineSessionId: 'thread-parent',
  } as SessionMeta;
  it.sessions.set('p1', { meta, adapter });
  it.messageStore.append('p1', { kind: 'user', id: 'u1', turnId: 1, text: '问', createdAt: 1 });
  it.messageStore.append('p1', { kind: 'text', id: 'a1', turnId: 1, text: '答', streaming: false, createdAt: 1 });
  return it;
}

describe('SessionManager.fork · codex 惰性分叉', () => {
  it('★ 父进程只采集源（forkSource），绝不执行 fork()', async () => {
    const sm = makeSM();
    const forkCalls: string[] = [];
    // 真实 CodexAdapter 只实现 forkSource（fork 已删）——桩必须同形，
    // 否则会走到 native 分支，测的就不是这条通路。
    const adapter: Partial<EngineAdapter> = {
      forkSource: async () => {
        forkCalls.push('forkSource');
        return { threadId: 'thread-parent', lastTurnId: 'turn-done' };
      },
      dispose: async () => undefined,
    };
    injectParent(sm, adapter);
    const branch = await sm.fork('p1', { sidechat: true });
    expect(forkCalls).toEqual(['forkSource']);
    expect(branch.forkPendingFromId).toBe('thread-parent');
    expect(branch.forkPendingLastTurnId).toBe('turn-done');
    // 原生分叉无需重放历史：写了种子 = 双份灌 + 469KB 文本噪声（事故形态之一）。
    expect(branch.contextSeed).toBeUndefined();
    expect(branch.engineSessionId).toBeUndefined(); // 分支首启才拿到线程 id
  });

  it('★ 锚点缺失时只落源线程（全量分叉），不留 undefined 键', async () => {
    const sm = makeSM();
    injectParent(sm, {
      forkSource: async () => ({ threadId: 'thread-parent' }),
      dispose: async () => undefined,
    });
    const branch = await sm.fork('p1', { sidechat: true });
    expect(branch.forkPendingFromId).toBe('thread-parent');
    expect(branch.forkPendingLastTurnId).toBeUndefined();
    expect(branch.contextSeed).toBeUndefined();
  });

  it('★ 采集失败（forkSource 返回 null）→ 回落历史种子重放（分支仍可用）', async () => {
    const sm = makeSM();
    injectParent(sm, {
      forkSource: async () => null,
      dispose: async () => undefined,
    });
    const branch = await sm.fork('p1', { sidechat: true });
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy(); // 降级档必须带种子，否则分支是白纸
    expect(branch.engineSessionId).toBeUndefined();
  });
});

describe('projectMetasForBroadcast · 惰性分叉标记不外泄', () => {
  it('★ forkPendingFromId / forkPendingLastTurnId 不进广播（落盘保留）', () => {
    const meta = {
      id: 'b1', engine: 'codex', title: '分支', cwd: 'D:/x', chatMode: 'work', modelId: 'gpt-x',
      permissionMode: 'default', planMode: false, status: 'closed', createdAt: 1, updatedAt: 1, pinned: false,
      forkPendingFromId: 'thread-parent', forkPendingLastTurnId: 'turn-done',
    } as SessionMeta;
    const projected = projectMetasForBroadcast([meta])[0]!;
    expect(projected.forkPendingFromId).toBeUndefined();
    expect(projected.forkPendingLastTurnId).toBeUndefined();
    // 原对象不被改写（落盘那份必须保留标记，重启后仍要分叉）。
    expect(meta.forkPendingFromId).toBe('thread-parent');
  });
});
