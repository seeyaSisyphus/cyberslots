/**
 * ActionScope 单测（spec §7.2 action.*）—— 纯事件 + 假时钟，不拉真实浏览器。
 *
 * 每个用例注释里写「变异点 + 预期红」：把实现改坏时对应用例必须真的失败
 * （契约 203），超时类一律假时钟推进，绝不靠「测试超时」当红。
 */

import type { Frame, Page } from 'playwright-core';

import { describe, expect, it, vi } from 'vitest';

import {
  actionConfirmationText,
  actionOutcomeSuffix,
  createActionScope,
  emulationTimeoutMultiplier,
  refreshActivePage,
  shouldWatchPopups,
  type ActionScope,
  type ActionScopeDeps,
  type ActionScopeOutcome,
  type ActionScopeTimings,
} from './actionScope';
import { FakeDialog, FakePage } from './__fixtures__/fakePage';

function makePage(url = 'https://a.example/'): FakePage {
  return new FakePage('p', { url });
}

function makeTimings(
  overrides: Partial<ActionScopeTimings> = {},
): ActionScopeTimings {
  return {
    navGraceMs: 500,
    navLoadCapMs: 10_000,
    settleCapMs: 600,
    totalCapMs: 4_000,
    dialogCapMs: 2_000,
    ...overrides,
  };
}

interface TestDeps extends ActionScopeDeps {
  waitNavigated: ReturnType<
    typeof vi.fn<(page: Page, signal: AbortSignal) => Promise<void>>
  >;
  settle: ReturnType<
    typeof vi.fn<(page: Page, capMs: number, signal: AbortSignal) => Promise<void>>
  >;
  claimPopup: ReturnType<typeof vi.fn<(popup: Page) => void>>;
}

function makeDeps(): TestDeps {
  return {
    waitNavigated: vi.fn<(page: Page, signal: AbortSignal) => Promise<void>>(
      async () => undefined,
    ),
    settle: vi.fn<
      (page: Page, capMs: number, signal: AbortSignal) => Promise<void>
    >(async () => undefined),
    claimPopup: vi.fn<(popup: Page) => void>(() => undefined),
  };
}

function scopeFor(
  page: FakePage,
  timings: ActionScopeTimings,
  deps: TestDeps,
) {
  return createActionScope(page as unknown as Page, timings, deps);
}

describe('ActionScope（P0-1）', () => {
  it('动作 resolve 前的主 frame 导航：afterAction 等文档就绪并给新 URL', async () => {
    // 变异点：把 on('framenavigated') 挪到动作之后 → waitNavigated 0 次、navigated=false。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings(), deps);

    await scope.run(async () => {
      page.emitNavigate('https://new.example/');
    });
    const outcome = await scope.afterAction();

    expect(outcome.navigated).toBe(true);
    expect(outcome.navUrl).toBe('https://new.example/');
    expect(deps.waitNavigated).toHaveBeenCalledTimes(1);
    expect(deps.waitNavigated.mock.calls[0]?.[0]).toBe(page);
    expect(deps.settle).toHaveBeenCalledTimes(1);
    await scope.dispose();
  });

  it('动作后 350ms 的延迟导航：500ms grace 内命中（grace 改 80ms 即红）', async () => {
    // 变异点：navGraceMs 改成 80（旧 NAV_WATCH_MS）→ 349ms 处 grace 已过，
    // afterAction 直接 settle 返回，navigated=false / waitNavigated 0 次。
    vi.useFakeTimers();
    try {
      const page = makePage();
      const deps = makeDeps();
      const scope = scopeFor(page, makeTimings(), deps);
      await scope.run(async () => undefined);

      const pending = scope.afterAction();
      await vi.advanceTimersByTimeAsync(349);
      expect(deps.waitNavigated).not.toHaveBeenCalled();

      page.emitNavigate('https://late.example/');
      await vi.advanceTimersByTimeAsync(0);
      const outcome = await pending;

      expect(outcome.navigated).toBe(true);
      expect(outcome.navUrl).toBe('https://late.example/');
      expect(deps.waitNavigated).toHaveBeenCalledTimes(1);
      await scope.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('grace=0 的动作（fill/scroll/hover）：不等延迟导航，只跑 settle', async () => {
    // 变异点：全 kind 都用 500ms grace → afterAction 挂 500ms 定时器；下面的
    // 0ms 哨兵先返回 'pending'，断言红（不靠测试超时）。
    vi.useFakeTimers();
    try {
      const page = makePage();
      const deps = makeDeps();
      const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);
      await scope.run(async () => undefined);

      let sentinel: ReturnType<typeof setTimeout> | undefined;
      const raced = Promise.race([
        scope.afterAction(),
        new Promise<'pending'>((resolve) => {
          sentinel = setTimeout(() => resolve('pending'), 1);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await raced;
      if (sentinel !== undefined) clearTimeout(sentinel);

      expect(outcome).not.toBe('pending');
      if (outcome === 'pending') throw new Error('unreachable');
      expect(outcome.navigated).toBe(false);
      expect(deps.waitNavigated).not.toHaveBeenCalled();
      expect(deps.settle).toHaveBeenCalledTimes(1);
      await scope.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('只认主 frame 导航：子 frame framenavigated 不计（判据写错即红）', async () => {
    // 变异点：删掉 frame === page.mainFrame() 判据 → 子 frame 导航被当成动作导航。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);
    const childFrame = { parentFrame: () => page.mainFrame() } as unknown as Frame;

    await scope.run(async () => {
      page.emitNavigate('https://child.example/', childFrame);
    });
    const outcome = await scope.afterAction();

    expect(outcome.navigated).toBe(false);
    expect(deps.waitNavigated).not.toHaveBeenCalled();
    await scope.dispose();
  });

  it('dialog：dismiss 恰一次、只记 type（message 0 次），dispose 后监听摘除', async () => {
    // 变异点：删 dialog 监听 → dismissCalls 0 / dialogTypes 空；读 message() → messageCalls>0。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);
    let dialog: FakeDialog | undefined;

    await scope.run(async () => {
      dialog = page.emitDialog('confirm', 'secret?');
    });
    await scope.afterAction();

    expect(dialog?.dismissCalls).toBe(1);
    expect(dialog?.messageCalls).toBe(0);
    expect(scope.outcome.dialogTypes).toEqual(['confirm']);
    expect(page.listenerCount('dialog')).toBe(1);
    await scope.dispose();
    expect(page.listenerCount('dialog')).toBe(0);
  });

  it('popup：每个都入账，只有第一个成为活动页（漏认领后续/绑最后一个即红）', async () => {
    // 变异点：只认领第一个（旧实现）→ 第二次 claim 缺失，后续 popup 不在 Ledger；
    // 绑最后一个 → activePage=p2。两处断言分别红。
    const page = makePage();
    const deps = makeDeps();
    const p1 = new FakePage('p1', { url: 'https://p1.example/' });
    const p2 = new FakePage('p2', { url: 'https://p2.example/' });
    const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);

    await scope.run(async () => {
      page.emitPopup(p1);
      page.emitPopup(p2);
    });

    expect(deps.claimPopup).toHaveBeenCalledTimes(2);
    expect(deps.claimPopup).toHaveBeenNthCalledWith(1, p1, true);
    expect(deps.claimPopup).toHaveBeenNthCalledWith(2, p2, false);
    expect(scope.outcome.popups).toEqual([p1, p2]);
    expect(scope.activePage).toBe(p1);

    await scope.afterAction();
    // popup 认领后等待/静默都作用在**新页**上（用入参页即红）。
    expect(deps.waitNavigated.mock.calls[0]?.[0]).toBe(p1);
    expect(deps.settle.mock.calls[0]?.[0]).toBe(p1);
    await scope.dispose();
  });

  it('动作期间别的新页（无 popup 事件）不认领：不做 context 差集', async () => {
    // 变异点：改成 context 级差集（on('page') / pages() 对比）→ claimPopup 被调用。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);

    await scope.run(async () => {
      // 另一会话 newPage：本页收不到任何 popup 事件。
      new FakePage('foreign', { url: 'https://foreign.example/' });
    });

    expect(deps.claimPopup).not.toHaveBeenCalled();
    expect(scope.outcome.popups).toHaveLength(0);
    await scope.dispose();
  });

  it('外部 abort：动作体悬挂也立即 reject（只中断 afterAction 即红）', async () => {
    // 变异点：run 只执行 action 不竞速 abort（旧实现）→ 本用例永久挂起/超时；
    // abort 后 listener 未摘 → listenerCount>0。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings(), deps);
    const pending = scope.run(() => new Promise<void>(() => undefined));
    scope.abort('turnEnded');
    await expect(pending).rejects.toThrow('动作已被中断');
    await scope.dispose();
    expect(scope.outcome.abortSource).toBe('turnEnded');
  });

  it('动作抛错：监听全摘、signal aborted、无挂起 timer（只在成功路径清理即红）', async () => {
    // 变异点：把 dispose 放进成功分支 → listenerCount > 0、getTimerCount() > 0。
    vi.useFakeTimers();
    try {
      const page = makePage();
      const deps = makeDeps();
      const scope = scopeFor(page, makeTimings(), deps);

      await expect(
        scope.run(async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      // 动作抛错后仍收敛已观察事件（这里无事件，只走 grace + settle）。
      const pending = scope.afterAction();
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      await scope.dispose();

      expect(scope.signal.aborted).toBe(true);
      for (const event of [
        'framenavigated',
        'popup',
        'dialog',
        'close',
        'crash',
      ]) {
        expect(page.listenerCount(event)).toBe(0);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('总预算到点：settle 永不 settle → 4s（假时钟）返回并记 timedOut', async () => {
    // 变异点：删掉 afterAction 里的总预算定时器 → 下面的 race 在 10s（假时钟）
    // 由哨兵返回 'pending'，断言红；不靠 vitest 60s 测试超时（契约 203）。
    vi.useFakeTimers();
    try {
      const page = makePage();
      const deps = makeDeps();
      deps.settle.mockImplementation(() => new Promise<void>(() => undefined));
      const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);
      const startedAt = Date.now();
      let resolvedAt = 0;
      const pending = scope.afterAction().then((o) => {
        resolvedAt = Date.now();
        return o;
      });
      let sentinel: ReturnType<typeof setTimeout> | undefined;
      const raced = Promise.race([
        pending,
        new Promise<'pending'>((resolve) => {
          sentinel = setTimeout(() => resolve('pending'), 10_000);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(3_999);
      await vi.advanceTimersByTimeAsync(1);
      // 正确实现下 raced 已在 4s 由 pending 兑现；变异实现下这里把 10s 哨兵推完，
      // 让失败落在下面的断言上，而不是靠 vitest 60s 测试超时（契约 203）。
      await vi.advanceTimersByTimeAsync(6_000);
      const outcome = await raced;
      if (sentinel !== undefined) clearTimeout(sentinel);

      expect(outcome).not.toBe('pending');
      if (outcome === 'pending') throw new Error('unreachable');
      expect(outcome.timedOut).toBe(true);
      expect(resolvedAt - startedAt).toBe(4_000); // 假时钟：总预算到点即返回
      await scope.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('popups:false（builtin）：不装 popup 监听，dispose 幂等', async () => {
    // 变异点：忽略 deps.popups → builtin 页也装 popup 监听（listenerCount=1）。
    const page = makePage();
    const deps = makeDeps();
    const scope = createActionScope(
      page as unknown as Page,
      makeTimings({ navGraceMs: 0 }),
      {
        ...deps,
        popups: false,
      },
    );
    expect(page.listenerCount('popup')).toBe(0);
    await scope.afterAction();
    await scope.dispose();
    await scope.dispose(); // 幂等：第二次不再摘/不再抛
    expect(page.listenerCount('framenavigated')).toBe(0);
  });

  it('外部 abort 记录来源：afterAction 立即返回，首次来源为准、dispose 不覆盖', async () => {
    // 变异点：abort(source) 不写 outcome.abortSource（旧 registry 只 dispose）→
    // 回执没有来源说明；首次来源被后续 turnEnded 兜底覆盖 → 第二处断言红。
    vi.useFakeTimers();
    try {
      const page = makePage();
      const deps = makeDeps();
      const scope = scopeFor(page, makeTimings(), deps);
      await scope.run(async () => undefined);
      const pending = scope.afterAction();

      scope.abort('sessionReleased');
      scope.abort('turnEnded'); // 迟到的兜底 abort 不得改写来源
      const outcome = await pending;

      expect(outcome.abortSource).toBe('sessionReleased');
      expect(scope.signal.aborted).toBe(true);
      await scope.dispose();
      expect(scope.outcome.abortSource).toBe('sessionReleased');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('action 同步 close 后永久 pending：有界 abort，actionSettled 仍等真实终态', async () => {
    // 变异点：把 abort 监听移到 action() 之后 → 0ms 哨兵先返回 pending；
    // 把 actionSettled 接到 run 的 abort 竞速 → settledBeforeRelease=true，两处均红。
    vi.useFakeTimers();
    try {
      const page = makePage();
      const deps = makeDeps();
      const scope = scopeFor(page, makeTimings(), deps);
      let releaseAction!: () => void;
      let sentinel: ReturnType<typeof setTimeout> | undefined;
      const raced = Promise.race([
        scope.run(() => {
          page.emitClose();
          return new Promise<void>((resolve) => {
            releaseAction = resolve;
          });
        }).then(
          () => 'resolved',
          (err: unknown) => err,
        ),
        new Promise<'pending'>((resolve) => {
          sentinel = setTimeout(() => resolve('pending'), 0);
        }),
      ]);
      await vi.advanceTimersByTimeAsync(0);
      const receipt = await raced;
      if (sentinel !== undefined) clearTimeout(sentinel);

      let settled = false;
      void scope.actionSettled.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      const settledBeforeRelease = settled;
      releaseAction();
      await scope.actionSettled;
      await scope.dispose();

      expect(receipt).not.toBe('pending');
      expect(receipt).toBeInstanceOf(Error);
      expect((receipt as Error).name).toBe('AbortError');
      expect(settledBeforeRelease).toBe(false);
      expect(scope.outcome.pageClosed).toBe(true);
      expect(page.listenerCount('close')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('底层已 settle、run 尚未恢复时 abort：保留动作结果，只中断 afterAction', async () => {
    // 变异点：onAbort 不检查 actionFinished → run 错抛 AbortError，本用例红。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings(), deps);
    let resolveAction!: (value: string) => void;
    const running = scope.run(() => new Promise<string>((resolve) => {
      resolveAction = resolve;
    }));
    resolveAction('done');
    await scope.actionSettled;

    scope.abort('turnEnded');

    await expect(running).resolves.toBe('done');
    expect(scope.outcome.abortSource).toBe('turnEnded');
    await scope.dispose();
  });

  it('run 前已 abort：不调用 action、不标 dispatched，actionSettled 立即结算', async () => {
    // 变异点：只检查 signal 但仍调用 action，或在检查前标 dispatched → 对应断言红。
    const page = makePage();
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings(), deps);
    const action = vi.fn(async () => undefined);
    scope.abort('turnEnded');

    await expect(scope.run(action)).rejects.toMatchObject({ name: 'AbortError' });
    await scope.actionSettled;

    expect(action).not.toHaveBeenCalled();
    expect(scope.outcome.dispatched).toBe(false);
    await scope.dispose();
  });

  it.each(['close', 'crash'] as const)('活动 popup 的 dialog/%s 进入 outcome，dispose 对称摘除 popup 监听', async (gone) => {
    // 变异点：只监听 opener → dialog/pageClosed 均缺失；不清 popup 监听 → 计数非零。
    const page = makePage();
    const popup = new FakePage('active-popup');
    const deps = makeDeps();
    const scope = scopeFor(page, makeTimings({ navGraceMs: 0 }), deps);
    let dialog: FakeDialog | undefined;
    await scope.run(async () => {
      page.emitPopup(popup);
      dialog = popup.emitDialog('confirm');
    });
    if (gone === 'close') popup.emitClose();
    else popup.emitCrash();
    const outcome = await scope.afterAction();
    await scope.dispose();

    expect(scope.activePage).toBe(popup);
    expect(outcome.dialogTypes).toEqual(['confirm']);
    expect(outcome.pageClosed).toBe(true);
    expect(dialog?.dismissCalls).toBe(1);
    for (const event of ['dialog', 'close', 'crash']) {
      expect(popup.listenerCount(event)).toBe(0);
    }
  });

  it('refreshActivePage 只在作用页仍活动时刷新（变异点：换页后仍刷新旧页 → other 也被调用）', () => {
    const page = makePage();
    const other = makePage('https://other.example/');
    const scope = { activePage: page as unknown as Page } as unknown as ActionScope;
    const refresh = vi.fn();
    refreshActivePage(page as unknown as Page, scope, refresh);
    refreshActivePage(other as unknown as Page, scope, refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(page);
  });

  it('shouldWatchPopups 仅普通受管动作放行（app/builtin/显式关闭均拒绝）', () => {
    expect(shouldWatchPopups(true, 'browser', false)).toBe(true);
    expect(shouldWatchPopups(false, 'browser', false)).toBe(false);
    expect(shouldWatchPopups(true, 'app', false)).toBe(false);
    expect(shouldWatchPopups(true, 'builtin', true)).toBe(false);
  });

  it('导航回执跳过重复 nav，并让 dialog 后缀优先占用尾部预算', () => {
    const outcome: ActionScopeOutcome = {
      navigated: true,
      navUrl: 'https://duplicate.example/',
      popups: [],
      dialogTypes: ['confirm'],
      pageClosed: false,
      dispatched: true,
      timedOut: false,
    };
    const suffix = actionOutcomeSuffix(outcome, false, () => undefined, { skipNav: true });
    expect(suffix).not.toContain('duplicate.example');
    const text = actionConfirmationText(`已导航到 https://duplicate.example/（${'t'.repeat(80)}）`, suffix, 100);
    expect(text).toContain('dialog:confirm');
    expect(text.endsWith(suffix)).toBe(true);
    expect(text.match(/已导航到/g)).toHaveLength(1);
  });

  it('actionOutcomeSuffix 对 navUrl 与 popup URL 敏感 query 脱敏，不泄露 token', () => {
    const popup = makePage('https://oauth.example/cb?code=SECRET_CODE&state=ok');
    const outcome: ActionScopeOutcome = {
      navigated: true,
      navUrl: 'https://app.example/auth?token=SECRET_TOKEN&tab=1',
      popups: [popup as unknown as Page],
      dialogTypes: [],
      pageClosed: false,
      dispatched: true,
      timedOut: false,
    };
    const suffix = actionOutcomeSuffix(outcome, false, () => 'p2');
    expect(suffix).not.toContain('SECRET_TOKEN');
    expect(suffix).not.toContain('SECRET_CODE');
    expect(suffix).toContain('tab=1');
  });

  it('emulationTimeoutMultiplier 按 CPU/网络节流给出 1..4 倍率且短 XHR/fetch 在 afterAction 有界收敛', async () => {
    expect(emulationTimeoutMultiplier(undefined)).toBe(1);
    expect(emulationTimeoutMultiplier({ cpuThrottlingRate: 6 })).toBe(3);
    expect(emulationTimeoutMultiplier({ networkConditions: 'Slow 3G' })).toBe(3);
    expect(emulationTimeoutMultiplier({ cpuThrottlingRate: 12 })).toBe(4);

    const page = makePage();
    let settledAfterNet = false;
    const req = { resourceType: () => 'xhr' };
    const scope = createActionScope(
      page as unknown as Page,
      { navGraceMs: 0, navLoadCapMs: 50, settleCapMs: 50, totalCapMs: 800, dialogCapMs: 50, networkQuietCapMs: 400 },
      {
        waitNavigated: async () => {},
        settle: async () => {
          settledAfterNet = true;
        },
        claimPopup: () => {},
        popups: false,
      },
    );
    await scope.run(async () => {
      page.emitTestEvent('request', req);
    });
    const afterP = scope.afterAction();
    expect(settledAfterNet).toBe(false);
    page.emitTestEvent('requestfinished', req);
    await afterP;
    expect(settledAfterNet).toBe(true);
    await scope.dispose();
  });
});
