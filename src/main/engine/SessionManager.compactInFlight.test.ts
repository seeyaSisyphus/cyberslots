/**
 * `SessionManager.compact` 的**在途互斥**（主进程权威守卫）。
 *
 * 事故（2026-10-01 用户实测）：桌面端点「压缩」后界面零反馈，用户以为没反应又点一次，
 * 第二次被 dsh 引擎拒绝："Compaction is unavailable because this process has an active
 * compaction, or the agent is not idle."（日志 `main-2026-10-01.jsonl` 1178205-1178207）。
 *
 * 为什么必须在**主进程**守卫（而不只靠 UI 的在途闩）：
 *   · dsh 的 `compact()` 走 `commands/execute` 的阻塞式 `/compact`，**不起回合** →
 *     渲染层 `busy`（status running/awaiting）恒 false，挡不住连点；
 *   · UI 闩是组件局部 state，**切会话即随 ChatView 重挂载而丢**（`App.tsx` 用
 *     `key={activeSessionId}` 重建整树）—— 压缩在途切走再切回，按钮又变可点。
 *   · 远端路径 `rpcHandler.sessionCompact` 早有 `compactingSessions` 守卫，桌面 IPC
 *     路径此前漏配 —— 本用例锁住「两条路径同口径」。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId } from '@shared/types';
import { SessionManager } from './SessionManager';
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
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.disposeAll();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-compact-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

/** 注入一个**已带 adapter** 的会话（绕过 ensureRuntime，聚焦守卫本身）。 */
function inject(sm: SessionManager, id: string, engine: EngineId, compactImpl: () => Promise<void>): void {
  const adapter = makeFakeEngineAdapter({ compact: compactImpl, dispose: async () => undefined });
  sessionManagerSeam(sm).sessions.set(
    id,
    createTestLiveSession(makeTestSessionMeta(id, engine, { modelId: 'deepseek-chat' }), { adapter }),
  );
}

describe('SessionManager.compact 在途互斥（主进程权威）', () => {
  it('★ 压缩在途时二次调用被拒（同远端 4009 口径），且不得再触达 adapter', async () => {
    const sm = makeSM();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    inject(sm, 's1', 'dsh', async () => {
      calls += 1;
      await gate;
    });

    const first = sm.compact('s1');
    // 第一次已进入 adapter.compact()（在途）。
    await Promise.resolve();
    expect(calls).toBe(1);

    // 第二次：必须被守卫拒绝，且**不得**再调 adapter（事故里它一路走到引擎被拒）。
    await expect(sm.compact('s1')).rejects.toThrow(/已在进行中|already in progress/);
    expect(calls, '在途期间的二次调用不得触达 adapter').toBe(1);

    release();
    await first;

    // 结算后闩释放：可再次压缩（否则会永久锁死会话）。
    let second = 0;
    inject(sm, 's1', 'dsh', async () => {
      second += 1;
    });
    await expect(sm.compact('s1')).resolves.toBeUndefined();
    expect(second).toBe(1);
  });

  it('★ 失败也释放闩（finally）—— 引擎报错不得把会话永久锁死', async () => {
    const sm = makeSM();
    inject(sm, 's2', 'dsh', async () => {
      throw new Error('engine said no');
    });
    await expect(sm.compact('s2')).rejects.toThrow('engine said no');
    // 闩已释放：换一个能成功的实现，必须能再压。
    let ok = 0;
    inject(sm, 's2', 'dsh', async () => {
      ok += 1;
    });
    await expect(sm.compact('s2')).resolves.toBeUndefined();
    expect(ok).toBe(1);
  });

  it('★ 不同会话互不影响（闩按 sessionId 粒度）', async () => {
    const sm = makeSM();
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    inject(sm, 'a', 'dsh', async () => {
      await gateA;
    });
    let b = 0;
    inject(sm, 'b', 'dsh', async () => {
      b += 1;
    });

    const pa = sm.compact('a');
    await Promise.resolve();
    await expect(sm.compact('b')).resolves.toBeUndefined();
    expect(b).toBe(1);
    releaseA();
    await pa;
  });

  it('★ 会话处于 running 状态时 compact 被 HostControlKernel 拒绝，不触达 adapter', async () => {
    const sm = makeSM();
    let calls = 0;
    const adapter = makeFakeEngineAdapter({
      compact: async () => {
        calls += 1;
      },
      dispose: async () => undefined,
    });
    sessionManagerSeam(sm).sessions.set(
      's-busy',
      createTestLiveSession(makeTestSessionMeta('s-busy', 'dsh', { modelId: 'deepseek-chat', status: 'running' }), {
        adapter,
      }),
    );

    await expect(sm.compact('s-busy')).rejects.toThrow(/忙碌|busy/);
    expect(calls).toBe(0);
  });
});
