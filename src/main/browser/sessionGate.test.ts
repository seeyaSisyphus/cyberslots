import { afterEach, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';
import { SessionGate, type ExecutionContext } from './sessionGate';

describe('SessionGate 真实工作锁尾', () => {
  it('caller abort 可早退，但后一动作仍等真实 fn settle', async () => {
    const gate = new SessionGate();
    const ctl = new AbortController();
    let release!: () => void;
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstWork = vi.fn(() => work);
    const first = gate.withLock('s1', firstWork, ctl.signal);
    const firstResult = first.catch((err: unknown) => err);
    await vi.waitFor(() => expect(firstWork).toHaveBeenCalledTimes(1));

    ctl.abort();
    expect(await firstResult).toMatchObject({ name: 'AbortError' });

    const secondWork = vi.fn(async () => 'second');
    const second = gate.withLock('s1', secondWork);
    await Promise.resolve();
    await Promise.resolve();
    expect(secondWork).not.toHaveBeenCalled();

    release();
    await expect(second).resolves.toBe('second');
    expect(secondWork).toHaveBeenCalledTimes(1);
  });

  it('排队期间 abort：caller 立即失败，轮到它时也不执行 fn', async () => {
    const gate = new SessionGate();
    let release!: () => void;
    const first = gate.withLock(
      's1',
      () => new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const ctl = new AbortController();
    const queuedWork = vi.fn(async () => undefined);
    const queued = gate.withLock('s1', queuedWork, ctl.signal);
    const queuedResult = queued.catch((err: unknown) => err);

    ctl.abort();
    expect(await queuedResult).toMatchObject({ name: 'AbortError' });
    release();
    await first;
    await Promise.resolve();
    expect(queuedWork).not.toHaveBeenCalled();

    await gate.withLock('s1', async () => undefined);
    await vi.waitFor(() => expect(gate.locks.size).toBe(0));
  });

  it('work 已 settle 后 abort 不把既有结果改写成失败', async () => {
    const gate = new SessionGate();
    const ctl = new AbortController();
    const result = gate.withLock('s1', async () => 'done', ctl.signal);
    await expect(result).resolves.toBe('done');
    ctl.abort();
    await expect(result).resolves.toBe('done');
  });
});

describe('SessionGate ExecutionContext 与清理', () => {
  it('真实 actionSettled 后，afterAction 期间 abort 不覆盖 work 结果', async () => {
    // 变异点：withLock 不看 execution.actionSettled → caller race 先 reject，本用例红。
    const gate = new SessionGate();
    const ctl = new AbortController();
    const execution: ExecutionContext = { write: true };
    let releaseAfter!: () => void;
    let afterStarted = false;
    const work = gate.withLock('s1', async () => {
      execution.actionSettled = true;
      afterStarted = true;
      await new Promise<void>((resolve) => {
        releaseAfter = resolve;
      });
      return 'done';
    }, ctl.signal, execution);
    await vi.waitFor(() => expect(afterStarted).toBe(true));

    ctl.abort();
    releaseAfter();

    await expect(work).resolves.toBe('done');
  });

  it('clearSession/clearAll 清锁登记但不伪造底层 fn 已取消', async () => {
    const gate = new SessionGate();
    const releases = new Map<string, () => void>();
    const work = (sessionId: string) => gate.withLock(
      sessionId,
      () => new Promise<string>((resolve) => {
        releases.set(sessionId, () => resolve(sessionId));
      }),
    );
    const first = work('s1');
    const second = work('s2');
    await vi.waitFor(() => expect(releases.size).toBe(2));
    let settled = 0;
    void first.then(() => { settled++; });
    void second.then(() => { settled++; });

    gate.clearSession('s1');
    expect(gate.locks.has('s1')).toBe(false);
    expect(gate.locks.has('s2')).toBe(true);
    gate.clearAll();
    expect(gate.locks.size).toBe(0);
    expect(settled).toBe(0);

    releases.get('s1')!();
    releases.get('s2')!();
    await expect(first).resolves.toBe('s1');
    await expect(second).resolves.toBe('s2');
  });

  afterEach(() => {
    setMainLang('zh');
  });

  it('mainLang=en 时 abortError 与 assertWriteAllowed 报错返回英文文案', async () => {
    setMainLang('en');
    const gate = new SessionGate();
    const ctl = new AbortController();
    ctl.abort();

    await expect(gate.withLock('s1', async () => 'ok', ctl.signal)).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Action was aborted (turn ended, session recycled, or connection closed)',
    });

    const page = {} as never;
    const finishBarrier = gate.trackPageBarrier('s1', page);
    gate.abort('s1');
    expect(() => gate.assertWriteAllowed('s1')).toThrow(
      'Previous browser action is still settling; wait for it to finish and retry',
    );
    finishBarrier();
  });

  it('dialogHeld 与单调用/会话 abort 竞态不死锁 handle_dialog，abortAll 覆盖仅剩 barrier 的会话', () => {
    const gate = new SessionGate();
    const page = {} as never;
    const phase = gate.beginPhase('s-dlg', true);
    const fakeScope = {
      outcome: { dialogOpen: true, abortSource: undefined },
    } as never;
    phase.actionScope = fakeScope;
    const barrier = gate.beginBarrier('s-dlg', page);
    phase.barrier = barrier;

    // Single-call abort during 15ms dialogHeld window must arm dialogHeld without aborting barrier
    gate.markCallAborted(phase);
    expect(barrier.isDialogHeld).toBe(true);
    expect(barrier.isAborted).toBe(false);

    // Session abort also respects dialogHeld
    gate.abort('s-dlg');
    expect(barrier.isAborted).toBe(false);
    expect(() => gate.assertWriteAllowed('s-dlg', 'handle_dialog')).not.toThrow();

    // Once cleared, abortAll still bumps epoch & aborts unsettled non-dialog barrier even after clearSession
    const b2 = gate.beginBarrier('s-orphan', page);
    gate.clearSession('s-orphan');
    const epochBefore = gate.epochOf('s-orphan');
    gate.abortAll();
    expect(gate.epochOf('s-orphan')).toBe(epochBefore + 1);
    expect(b2.isAborted).toBe(true);
    expect(() => gate.assertWriteAllowed('s-orphan', 'click')).toThrow();
    expect(() => gate.assertWriteAllowed('s-orphan', 'list_pages')).not.toThrow();
    expect(() => gate.assertWriteAllowed('s-orphan', 'handle_dialog')).not.toThrow();
    b2.settle();
    barrier.settle();
  });

  it('isPageBlocked 支持 selfSessionId 仅放行同会话未 abort 的 managed 屏障', async () => {
    const gate = new SessionGate();
    const page = {} as never;
    await gate.withManagedBarrier('s-self', page, async (b) => {
      // Same session non-aborted managed barrier is allowed for self
      expect(gate.isPageBlocked(page, undefined, 's-self')).toBe(false);
      // Other session is blocked
      expect(gate.isPageBlocked(page, undefined, 's-other')).toBe(true);
      // Raw strict check without selfSessionId is blocked
      expect(gate.isPageBlocked(page)).toBe(true);
      // Once aborted, even selfSessionId is blocked
      b.abort();
      expect(gate.isPageBlocked(page, undefined, 's-self')).toBe(true);
    });
    expect(gate.isPageBlocked(page)).toBe(false);
  });

  it('trackWrite 经 setDispatchedListener 将 ActionScope dispatched 同步到 WriteBarrier', async () => {
    const { createActionScope } = await import('./actionScope');
    const gate = new SessionGate();
    const page = { on: () => undefined, off: () => undefined, mainFrame: () => ({}) } as never;
    const scope = createActionScope(
      page,
      { navGraceMs: 0, navLoadCapMs: 50, settleCapMs: 50, totalCapMs: 200, dialogCapMs: 50 },
      { waitNavigated: async () => undefined, settle: async () => undefined, claimPopup: () => undefined },
    );
    const phase = gate.beginPhase('s-disp', true);
    const barrier = gate.trackWrite('s-disp', scope, phase);
    expect(barrier.isDispatched).toBe(false);
    await scope.run(async () => {
      expect(barrier.isDispatched).toBe(true);
    });
    await scope.dispose();
  });
});
