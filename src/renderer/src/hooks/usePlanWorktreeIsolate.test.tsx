/**
 * @vitest-environment jsdom
 *
 * usePlanWorktreeIsolate 回归测试（P0-2）：
 * - 后台改文件 updatedAt / msgCount / workspaceRoots 变化导致缓存失效重查
 * - status === 'running' | 'starting' 时短路为 eligible = false 且零 IPC
 * - precheck IPC 失败绝不缓存 null，后续重挂/重查可恢复重试
 * - 乱序响应（旧请求晚于新请求返回）不覆写新缓存
 * - 瞬态扫尾自愈（非运行态收到 reason:'busy' / git-probe-failed / IPC 失败按退避自动重查，
 *   直到 eligible 或预算用尽，卸载清理 timer）
 * - 退避等待期转为 running 时 timer 到点即弃；预算用尽后窗口重获焦点仍可恢复重查
 * - 点击实施在途切走会话：仅入库 adoptBranchedSession(meta, { switchTo: false }) 不抢焦点
 * - warnings 非空升级为 kind:'warn' Toast 并拼接告警摘要与足够停留时间
 */

import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeImplementPlanResult } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { setI18nLang } from '../i18nLang';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import { useTrustStore } from '../store/trustStore';
import {
  isPlanWorktreeIsolateBusy,
  resetPlanWorktreeIsolateCacheForTest,
  usePlanWorktreeIsolate,
  type UsePlanWorktreeIsolateOptions,
  type UsePlanWorktreeIsolateResult,
} from './usePlanWorktreeIsolate';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePrecheck(patch: Partial<WorktreeIsolatePrecheck> = {}): WorktreeIsolatePrecheck {
  return {
    eligible: true,
    changedCount: 0,
    nonGitFolders: [],
    baseBranches: ['main'],
    sourceDirtyCount: 0,
    ...patch,
  };
}

function makeMeta(sessionId: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: sessionId,
    engine: 'codex',
    title: 'Plan Session',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: true,
    status: 'idle',
    createdAt: 100,
    updatedAt: 200,
    pinned: false,
    ...patch,
  };
}

function makeBranchedMeta(id = 's-wt-1', branch = 'cs/plan-wt'): SessionMeta {
  return makeMeta(id, {
    cwd: '/wt/plan',
    planMode: false,
    worktree: {
      branch,
      entries: [
        {
          sourceRepo: '/repo',
          repoRoot: '/repo',
          branch,
          path: '/wt/plan',
          managed: true,
          baseCommit: 'abc',
          baseBranch: 'main',
        },
      ],
    },
  });
}

function Harness(
  props: UsePlanWorktreeIsolateOptions & { onReady: (res: UsePlanWorktreeIsolateResult) => void },
) {
  const { onReady, ...opts } = props;
  const res = usePlanWorktreeIsolate(opts);
  useEffect(() => {
    onReady(res);
  });
  return null;
}

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
const originalAdopt = useChatStore.getState().adoptBranchedSession;
const mockPrecheck = vi.fn();
const mockImplement = vi.fn();

const flush = (work?: () => unknown) =>
  act(async () => {
    await work?.();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

async function mountHook(
  opts: UsePlanWorktreeIsolateOptions,
  onReady: (res: UsePlanWorktreeIsolateResult) => void,
): Promise<{ unmount: () => Promise<void>; rerender: (next: UsePlanWorktreeIsolateOptions) => Promise<void> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await flush(() => {
    root.render(<Harness {...opts} onReady={onReady} />);
  });
  return {
    unmount: async () => {
      const idx = roots.indexOf(root);
      if (idx >= 0) roots.splice(idx, 1);
      await flush(() => {
        root.unmount();
      });
    },
    rerender: async (next) => {
      await flush(() => {
        root.render(<Harness {...next} onReady={onReady} />);
      });
    },
  };
}

beforeEach(() => {
  setI18nLang('zh');
  resetPlanWorktreeIsolateCacheForTest();
  useToastStore.getState().dismiss();
  mockPrecheck.mockReset();
  mockImplement.mockReset();
  useChatStore.setState({
    adoptBranchedSession: originalAdopt,
    sessions: [],
    ui: {},
    activeSessionId: null,
    changesRefreshTick: {},
    sidebarReveal: null,
  });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeIsolatePrecheck: mockPrecheck,
    worktreeImplementPlanInWorktree: mockImplement,
    sessionMarkRead: vi.fn(async () => undefined),
    sessionMessagesGet: vi.fn(async () => []),
    sessionWarmUp: vi.fn(async () => undefined),
  };
});

afterEach(async () => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  for (const c of containers.splice(0)) c.remove();
  resetPlanWorktreeIsolateCacheForTest();
  useToastStore.getState().dismiss();
  useChatStore.setState({
    adoptBranchedSession: originalAdopt,
    sessions: [],
    ui: {},
    activeSessionId: null,
    changesRefreshTick: {},
    sidebarReveal: null,
  });
  vi.restoreAllMocks();
});

describe('usePlanWorktreeIsolate', () => {
  it('updatedAt / msgCount / workspaceRoots 变化使预检缓存失效并重查', async () => {
    const sid = 's-sig';
    useChatStore.setState({
      sessions: [makeMeta(sid, { updatedAt: 100, workspaceRoots: ['/repo-a'] })],
      ui: {
        [sid]: {
          messages: [{ id: 'm1', kind: 'text', text: 'plan', streaming: false, createdAt: 1, turnId: 1 }],
          models: { current: 'gpt-5', available: [] },
          modes: { current: 'default', available: ['default'], planMode: true },
          commands: [],
        },
      },
      activeSessionId: sid,
    });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: true }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 1 }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'multi-root-unverifiable' }));

    let latest!: UsePlanWorktreeIsolateResult;
    await mountHook({ sessionId: sid, enabled: true, messageId: 'm1' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(true);

    // 1) updatedAt 变化触发失效重查
    await flush(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, updatedAt: 101 } : m)),
      }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(false);

    // 2) msgCount 变化触发失效重查
    await flush(() => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          [sid]: {
            ...s.ui[sid]!,
            messages: [
              ...s.ui[sid]!.messages,
              { id: 'm2', kind: 'text', text: 'next', streaming: false, createdAt: 2, turnId: 2 },
            ],
          },
        },
      }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    expect(latest.eligible).toBe(true);

    // 3) workspaceRoots 变化触发失效重查
    await flush(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) =>
          m.id === sid ? { ...m, workspaceRoots: ['/repo-a', '/repo-b'] } : m,
        ),
      }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(4);
    expect(latest.eligible).toBe(false);
  });

  it('running / starting 状态短路为 eligible=false 且不发预检 IPC', async () => {
    const sid = 's-active-turn';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'running' })],
      activeSessionId: sid,
    });
    mockPrecheck.mockResolvedValue(makePrecheck({ eligible: true }));

    let latest!: UsePlanWorktreeIsolateResult;
    await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).not.toHaveBeenCalled();
    expect(latest.eligible).toBe(false);

    await flush(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'starting' } : m)),
      }));
    });
    expect(mockPrecheck).not.toHaveBeenCalled();
    expect(latest.eligible).toBe(false);

    // 转回 idle 后放行预检
    await flush(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'idle' } : m)),
      }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(true);
  });

  it('precheck IPC 失败不写入 null 缓存，重挂/重查可重试恢复', async () => {
    const sid = 's-retry-err';
    useChatStore.setState({ sessions: [makeMeta(sid)], activeSessionId: sid });
    mockPrecheck
      .mockRejectedValueOnce(new Error('ipc timeout'))
      .mockResolvedValueOnce(makePrecheck({ eligible: true }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    // 卸载再以同一 sig 重挂：若缓存被 null 锁死则不会重查；修复后必须重查并恢复 eligible=true
    await mounted.unmount();
    await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(true);
  });

  it('乱序响应：旧 sig 迟到回包不得覆写新 sig 已写入的预检缓存', async () => {
    const sid = 's-ooo';
    useChatStore.setState({
      sessions: [makeMeta(sid, { updatedAt: 10 })],
      activeSessionId: sid,
    });
    const d1 = deferred<WorktreeIsolatePrecheck>();
    const d2 = deferred<WorktreeIsolatePrecheck>();
    mockPrecheck.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    // sig 变更，发起第 2 个请求
    await flush(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, updatedAt: 20 } : m)),
      }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);

    // 第 2 个请求先回来（稳定不可用原因，如 not-git，进入模块缓存）
    await flush(() => {
      d2.resolve(makePrecheck({ eligible: false, reason: 'not-git', changedCount: 0 }));
    });
    expect(latest.eligible).toBe(false);

    // 第 1 个请求迟到返回（eligible: true），不得覆写最新缓存
    await flush(() => {
      d1.resolve(makePrecheck({ eligible: true }));
    });
    expect(latest.eligible).toBe(false);

    // 用新实例挂载同 session（仍为 updatedAt: 20 的 sig），必须命中第 2 次缓存而不是第 1 次迟到值
    await mounted.unmount();
    await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(false);
  });

  it('瞬态扫尾自愈：busy 按退避持续重查直到 eligible，预算用尽即停，卸载清理 timer', async () => {
    vi.useFakeTimers();
    const sid = 's-transient-busy';
    useChatStore.setState({ sessions: [makeMeta(sid, { status: 'idle' })], activeSessionId: sid });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'busy' }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'busy' }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    // 冷机多根扫描可能连第 1 次退避都没扫完：必须继续按退避重查而不是停在 1 次
    await flush(() => vi.advanceTimersByTime(800));
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(false);

    await flush(() => vi.advanceTimersByTime(1600));
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    expect(latest.eligible).toBe(true);

    // 已合格后不再空转
    await flush(() => vi.advanceTimersByTime(20_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    await mounted.unmount();

    // 预算用尽即停：1 次首发 + 5 次退避重查
    resetPlanWorktreeIsolateCacheForTest();
    mockPrecheck.mockReset();
    mockPrecheck.mockResolvedValue(makePrecheck({ eligible: false, reason: 'busy' }));
    const mounted2 = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    for (const delay of [800, 1600, 3200, 5000, 5000]) {
      await flush(() => vi.advanceTimersByTime(delay));
    }
    expect(mockPrecheck).toHaveBeenCalledTimes(6);
    await flush(() => vi.advanceTimersByTime(30_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(6);
    expect(latest.eligible).toBe(false);

    // 验证卸载真正取消挂起的退避 timer（而不只是靠 mountCount===0 的 fire-time 兜底）
    await mounted2.unmount();
    resetPlanWorktreeIsolateCacheForTest();
    mockPrecheck.mockReset();
    mockPrecheck.mockResolvedValue(makePrecheck({ eligible: false, reason: 'busy' }));
    const mounted3 = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    // 先放掉渲染层日志 600ms 批量冲刷 timer，剩下唯一挂起的就是 800ms 退避重查 timer。
    await flush(() => vi.advanceTimersByTime(600));
    expect(vi.getTimerCount()).toBe(1);
    await mounted3.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await flush(() => vi.advanceTimersByTime(2000));
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
  });

  it('IPC 瞬态失败与 git 探针失败自动重查：无需重挂或焦点事件即可恢复', async () => {
    vi.useFakeTimers();
    const sid = 's-transient-retry';
    useChatStore.setState({ sessions: [makeMeta(sid, { status: 'awaiting' })], activeSessionId: sid });
    mockPrecheck
      .mockRejectedValueOnce(new Error('ipc timeout'))
      .mockResolvedValueOnce(
        makePrecheck({ eligible: false, reason: 'git-probe-failed', probeFailedFolders: ['/repo-a'] }),
      )
      .mockResolvedValueOnce(makePrecheck({ eligible: true }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-r' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    await flush(() => vi.advanceTimersByTime(800));
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(false);

    await flush(() => vi.advanceTimersByTime(1600));
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    expect(latest.eligible).toBe(true);

    await mounted.unmount();
  });

  it('无判拒的 shadow-unavailable 按退避自动重查；带判拒的稳定终态不空转', async () => {
    vi.useFakeTimers();
    const sid = 's-shadow-transient';
    useChatStore.setState({ sessions: [makeMeta(sid, { status: 'awaiting' })], activeSessionId: sid });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'shadow-unavailable' }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-shadow' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    await flush(() => vi.advanceTimersByTime(800));
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(true);
    await mounted.unmount();

    // 带 shadowRefusal 的 shadow-unavailable 属稳定判拒：一次预检后不再自动重查。
    resetPlanWorktreeIsolateCacheForTest();
    mockPrecheck.mockReset();
    mockPrecheck.mockResolvedValue(
      makePrecheck({
        eligible: false,
        reason: 'shadow-unavailable',
        shadowRefusal: { reason: 'too-large' },
      }),
    );
    const mounted2 = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    await flush(() => vi.advanceTimersByTime(20_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);
    await mounted2.unmount();
  });

  it('退避等待中会话转入 running：timer 到点即弃，不发 IPC', async () => {
    vi.useFakeTimers();
    const sid = 's-retry-turn-active';
    useChatStore.setState({ sessions: [makeMeta(sid, { status: 'idle' })], activeSessionId: sid });
    mockPrecheck.mockResolvedValue(makePrecheck({ eligible: false, reason: 'busy' }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    // 同一 act 内先改状态再推进定时器：复现「状态已变、React 尚未提交」的竞态，
    // 让 timer 回调里的 turnActive 兜底判定真正生效（而不是被 effect cleanup 清掉）。
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'running' } : m)),
      }));
      vi.advanceTimersByTime(800);
    });
    await flush();
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    // 残留 timer 不补发；回合结束后转回 idle 走正常挂载路径重查
    await flush(() => vi.advanceTimersByTime(30_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    mockPrecheck.mockResolvedValueOnce(makePrecheck({ eligible: true }));
    await flush(() => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'idle' } : m)),
      }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(true);
    await mounted.unmount();
  });

  it('退避等待期间切换 scope：旧 entry 的挂起 timer 随清理取消，不误发旧请求', async () => {
    vi.useFakeTimers();
    const sid = 's-retry-scope-switch';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'awaiting', planMode: true })],
      activeSessionId: sid,
    });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'busy' }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-a' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(mockPrecheck.mock.calls[0]?.[0]).toMatchObject({ planRequestId: 'req-a' });
    expect(latest.eligible).toBe(false);

    // 切 planRequestId 即切 scopeKey：旧 entry 归零并清理 800ms 退避 timer，新 scope 立即预检
    await mounted.rerender({ sessionId: sid, enabled: true, planRequestId: 'req-b' });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(mockPrecheck.mock.calls[1]?.[0]).toMatchObject({ planRequestId: 'req-b' });
    expect(latest.eligible).toBe(true);

    await flush(() => vi.advanceTimersByTime(20_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    await mounted.unmount();
  });

  it('三处入口并发挂载时自动退避重试共享同一份单飞 IPC', async () => {
    vi.useFakeTimers();
    const sid = 's-shared-retry';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'awaiting', planMode: true })],
      activeSessionId: sid,
    });
    const first = deferred<WorktreeIsolatePrecheck>();
    mockPrecheck
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(makePrecheck({ eligible: true }));

    let r1!: UsePlanWorktreeIsolateResult;
    let r2!: UsePlanWorktreeIsolateResult;
    let r3!: UsePlanWorktreeIsolateResult;
    // 首个请求在途期间三处入口全部挂上：后续入口复用同一在途 promise，不重复发 IPC。
    const m1 = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-shared' }, (r) => (r1 = r));
    const m2 = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-shared' }, (r) => (r2 = r));
    const m3 = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-shared' }, (r) => (r3 = r));
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    await flush(() => {
      first.resolve(makePrecheck({ eligible: false, reason: 'busy' }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(r1.eligible).toBe(false);

    await flush(() => vi.advanceTimersByTime(800));
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(r1.eligible).toBe(true);
    expect(r2.eligible).toBe(true);
    expect(r3.eligible).toBe(true);

    await flush(() => vi.advanceTimersByTime(20_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    await m1.unmount();
    await m2.unmount();
    await m3.unmount();
  });

  it('退避预算用尽后窗口重获焦点恢复重查', async () => {
    vi.useFakeTimers();
    const sid = 's-budget-focus';
    useChatStore.setState({ sessions: [makeMeta(sid, { status: 'idle' })], activeSessionId: sid });
    mockPrecheck.mockResolvedValue(makePrecheck({ eligible: false, reason: 'busy' }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    for (const delay of [800, 1600, 3200, 5000, 5000]) {
      await flush(() => vi.advanceTimersByTime(delay));
    }
    expect(mockPrecheck).toHaveBeenCalledTimes(6);
    await flush(() => vi.advanceTimersByTime(30_000));
    expect(mockPrecheck).toHaveBeenCalledTimes(6);

    // 预算用尽不等于永久放弃：用户侧动作（窗口重获焦点）仍能发起新一轮预检
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(7);
    expect(latest.eligible).toBe(false);
    await mounted.unmount();
  });

  it('在途期间用户切走会话：仅入库不抢焦点，且暴露 isPlanWorktreeIsolateBusy；warnings 升级 warn Toast', async () => {
    const sid = 's-origin';
    const otherSid = 's-other';
    useChatStore.setState({
      sessions: [makeMeta(sid), makeMeta(otherSid)],
      activeSessionId: sid,
    });
    mockPrecheck.mockResolvedValue(makePrecheck({ eligible: true }));

    const implDef = deferred<WorktreeImplementPlanResult>();
    mockImplement.mockReturnValueOnce(implDef.promise);

    let latest!: UsePlanWorktreeIsolateResult;
    await mountHook({ sessionId: sid, enabled: true, messageId: 'm1' }, (r) => {
      latest = r;
    });
    expect(latest.eligible).toBe(true);
    expect(isPlanWorktreeIsolateBusy(sid)).toBe(false);

    let runPromise!: Promise<void>;
    await act(async () => {
      runPromise = latest.implementInWorktree();
    });
    expect(isPlanWorktreeIsolateBusy(sid)).toBe(true);
    expect(isPlanWorktreeIsolateBusy(otherSid)).toBe(false);

    // 在途期间用户切到 otherSid
    act(() => {
      useChatStore.setState({ activeSessionId: otherSid, sidebarReveal: null });
    });

    const newMeta = makeBranchedMeta('s-new-no-steal', 'cs/no-steal');
    await act(async () => {
      implDef.resolve({
        meta: newMeta,
        warnings: ['子模块内容未包含在隔离检出中'],
        stage: 'dispatched',
      });
      await runPromise;
    });
    expect(isPlanWorktreeIsolateBusy(sid)).toBe(false);

    const st = useChatStore.getState();
    expect(st.activeSessionId).toBe(otherSid);
    expect(st.sidebarReveal).toBeNull();
    expect(st.sessions.some((s) => s.id === 's-new-no-steal')).toBe(true);

    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('warn');
    expect(toast?.duration).toBeGreaterThanOrEqual(5000);
    expect(toast?.message).toContain('cs/no-steal');
    expect(toast?.message).toContain('子模块内容未包含在隔离检出中');
  });

  it('workspace.folders 变更通过 sessionWorkspaceRoots 使 rootsSig 失效并重查预检', async () => {
    const sid = 's-ws-roots';
    const prevSettings = useChatStore.getState().settings;
    useChatStore.setState({
      sessions: [makeMeta(sid, { workspaceId: 'ws-1', workspaceRoots: undefined })],
      settings: {
        ...(prevSettings ?? ({} as NonNullable<typeof prevSettings>)),
        workspaces: [{ id: 'ws-1', name: 'WS', folders: ['/repo'], createdAt: 1 }],
      } as NonNullable<typeof prevSettings>,
      activeSessionId: sid,
    });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: true }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'multi-root-unverifiable' }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(true);

    await flush(() => {
      useChatStore.setState((s) => ({
        settings: s.settings
          ? {
              ...s.settings,
              workspaces: [{ id: 'ws-1', name: 'WS', folders: ['/repo', '/repo-2'], createdAt: 1 }],
            }
          : s.settings,
      }));
    });

    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(false);
    await mounted.unmount();
    useChatStore.setState({ settings: prevSettings });
  });

  it.each(['has-changes', 'multi-root-unverifiable'] as const)('因 %s 被拦后，窗口重获焦点自动清缓存并支持双向冷却重查', async (reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00.000Z'));
    const sid = 's-focus-recheck';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'awaiting', planMode: true })],
      activeSessionId: sid,
    });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason, changedCount: 2 }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true, changedCount: 0 }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason, changedCount: 1 }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true, changedCount: 0 }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-1' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    // 1) blocked -> eligible（初次 focus 立即触发）
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(true);

    // 2) < 800ms 冷却期内重复 focus 应被合并（不发第 3 次 IPC）
    vi.advanceTimersByTime(400);
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);

    // 3) >= 800ms 后双向重查：eligible -> blocked
    vi.advanceTimersByTime(450);
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    expect(latest.eligible).toBe(false);

    // 4) >= 800ms 后再次清理：blocked -> eligible
    vi.advanceTimersByTime(800);
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(4);
    expect(latest.eligible).toBe(true);

    await mounted.unmount();
  });

  it('v3.1：eligible 态遭遇瞬态失败后保留监听并自愈；三处并发挂载共享单飞 IPC；提交拒绝立即重查并展示残留提示', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:05:00.000Z'));
    const sid = 's-v31-shared';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'awaiting', planMode: true })],
      activeSessionId: sid,
    });

    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: true }))
      .mockRejectedValueOnce(new Error('transient ipc failure'))
      .mockResolvedValueOnce(makePrecheck({ eligible: true }))
      .mockResolvedValueOnce(
        makePrecheck({
          eligible: false,
          reason: 'multi-root-unverifiable',
          multiRootBlockKind: 'source-dirty',
          changedCount: 1,
          sourceDirtyCount: 1,
        }),
      );
    mockImplement.mockRejectedValueOnce(
      new Error(
        'WORKTREE_SOURCE_DIRTY: /repo-b (1)\n[WORKTREE_RESIDUES]\n/wt/a (feat/x) [remove-checkout]',
      ),
    );

    let r1!: UsePlanWorktreeIsolateResult;
    let r2!: UsePlanWorktreeIsolateResult;
    let r3!: UsePlanWorktreeIsolateResult;
    const m1 = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-s' }, (r) => (r1 = r));
    const m2 = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-s' }, (r) => (r2 = r));
    const m3 = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-s' }, (r) => (r3 = r));

    // 三处入口共享同一份单飞 IPC，全部同步 eligible=true
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(r1.eligible).toBe(true);
    expect(r2.eligible).toBe(true);
    expect(r3.eligible).toBe(true);

    // 1) eligible 态下 focus 触发瞬态失败 -> 全部降为 false 且保留 retryOnRecheck 监听
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(r1.eligible).toBe(false);
    expect(r2.eligible).toBe(false);
    expect(r3.eligible).toBe(false);

    // 2) 瞬态失败清零冷却 -> 立即再次 focus 自愈恢复 eligible=true
    await flush(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    expect(r1.eligible).toBe(true);
    expect(r2.eligible).toBe(true);
    expect(r3.eligible).toBe(true);

    // 3) 提交遭遇 WORKTREE_SOURCE_DIRTY + 残留区块 -> 免冷却立即重查，Toast 含残留指引且不重复正文
    await act(async () => {
      await r1.implementInWorktree();
      await Promise.resolve();
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(4);
    expect(r1.eligible).toBe(false);
    expect(r2.eligible).toBe(false);
    expect(r3.eligible).toBe(false);

    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('error');
    expect(toast?.message).toContain('源目录在创建期间出现未提交改动或分支漂移（/repo-b (1)）');
    expect(toast?.message).toContain('设置 → Worktree 隔离');
    expect(toast?.message).toContain('/wt/a (feat/x) [remove-checkout]');
    expect(toast?.message).not.toContain('[WORKTREE_RESIDUES]');
    expect(toast?.message.split('/wt/a')).toHaveLength(2);

    await m1.unmount();
    await m2.unmount();
    await m3.unmount();
  });

  it('R1 M3：旧预检在途期间触发 bypassCooldown 强刷（.xterm focusout）必须立即发新请求并丢弃旧回包', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:20:00.000Z'));
    const sid = 's-m3-desktop';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'awaiting', planMode: true })],
      activeSessionId: sid,
    });
    const staleDef = deferred<WorktreeIsolatePrecheck>();
    const freshDef = deferred<WorktreeIsolatePrecheck>();
    mockPrecheck
      .mockReturnValueOnce(staleDef.promise)
      .mockReturnValueOnce(freshDef.promise);

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-m3' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInput = document.createElement('textarea');
    xterm.appendChild(xtermInput);
    const outsideBtn = document.createElement('button');
    document.body.append(xterm, outsideBtn);

    // 在首个 precheck 仍在途时离开 .xterm 强刷 -> 必须立即发第 2 次 IPC
    await flush(() => {
      xtermInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outsideBtn }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);

    // 新请求先落定 eligible=true，旧请求晚落定 eligible=false 不得覆盖
    await flush(() => {
      freshDef.resolve(makePrecheck({ eligible: true }));
    });
    expect(latest.eligible).toBe(true);
    await flush(() => {
      staleDef.resolve(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 3 }));
    });
    expect(latest.eligible).toBe(true);

    xterm.remove();
    outsideBtn.remove();
    await mounted.unmount();
  });

  it('has-changes 不入跨挂载缓存，且离开内置 .xterm 终端及瞬态失败重查均可自愈解锁（P1-1 / P2-1）', async () => {
    const sid = 's-xterm-recheck';
    useChatStore.setState({
      sessions: [makeMeta(sid, { status: 'awaiting', planMode: true })],
      activeSessionId: sid,
    });
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 1 }))
      .mockRejectedValueOnce(new Error('transient error'))
      .mockResolvedValueOnce(makePrecheck({ eligible: true, changedCount: 0 }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 1 }))
      .mockResolvedValueOnce(makePrecheck({ eligible: true, changedCount: 0 }));

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, planRequestId: 'req-x' }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(latest.eligible).toBe(false);

    // 1) 焦点离开内置 .xterm 终端触发重查，本次 IPC 瞬态失败后监听不得失活
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInput = document.createElement('textarea');
    xterm.appendChild(xtermInput);
    const outsideBtn = document.createElement('button');
    document.body.append(xterm, outsideBtn);

    await flush(() => {
      xtermInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outsideBtn }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(latest.eligible).toBe(false);

    // 2) 再次离开 .xterm 仍能重查并成功解锁
    await flush(() => {
      xtermInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outsideBtn }));
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
    expect(latest.eligible).toBe(true);

    xterm.remove();
    outsideBtn.remove();
    await mounted.unmount();

    // 3) 卸载重挂载（如切会话或切 RightDock tab）不会命中陈旧 has-changes 缓存
    const sid2 = 's-remount-no-stale';
    useChatStore.setState({
      sessions: [makeMeta(sid2, { status: 'awaiting', planMode: true })],
      activeSessionId: sid2,
    });
    const m1 = await mountHook({ sessionId: sid2, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(4);
    expect(latest.eligible).toBe(false);
    await m1.unmount();

    const m2 = await mountHook({ sessionId: sid2, enabled: true }, (r) => {
      latest = r;
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(5);
    expect(latest.eligible).toBe(true);
    await m2.unmount();
  });

  it('Plan 首投因 UNTRUSTED_WORKSPACE 返回 prompt-failed 时唤起 TrustDialog 并以 resumeChildSessionId 续投收尾（不重分支，不丢 warnings）', async () => {
    const sid = 's-plan-untrusted';
    const childMeta = makeMeta('child-wt-1', {
      engine: 'acp',
      customAcpEngineId: 'mcode',
      cwd: '/tmp/wt/child-1',
      status: 'closed',
      worktree: {
        branch: 'cs/plan-untrusted',
        entries: [
          {
            sourceRepo: '/repo',
            repoRoot: '/repo',
            branch: 'cs/plan-untrusted',
            path: '/tmp/wt/child-1',
            managed: true,
            baseCommit: 'abc',
            baseBranch: 'main',
          },
        ],
      },
    });
    const sendPromptTo = vi.fn(async () => undefined);
    useChatStore.setState({
      sessions: [makeMeta(sid, { engine: 'acp', customAcpEngineId: 'mcode', status: 'awaiting', planMode: true })],
      activeSessionId: sid,
      sendPromptTo,
    });
    useTrustStore.setState({ pendingTrust: null });
    mockPrecheck.mockResolvedValueOnce(makePrecheck({ eligible: true }));
    mockImplement
      .mockResolvedValueOnce({
        meta: childMeta,
        warnings: ['依赖清单漂移'],
        stage: 'prompt-failed',
        promptError: 'UNTRUSTED_WORKSPACE: acp: mcode: /tmp/wt/child-1',
      } satisfies WorktreeImplementPlanResult)
      .mockResolvedValueOnce({
        meta: { ...childMeta, status: 'running' },
        warnings: [],
        stage: 'dispatched',
      } satisfies WorktreeImplementPlanResult);

    let latest!: UsePlanWorktreeIsolateResult;
    const mounted = await mountHook({ sessionId: sid, enabled: true, messageId: 'plan-msg-1', planRequestId: 'req-untrusted' }, (r) => {
      latest = r;
    });
    expect(latest.eligible).toBe(true);

    await act(async () => {
      await latest.implementInWorktree();
    });

    expect(useToastStore.getState().active).toMatchObject({ kind: 'warn', message: '依赖清单漂移' });
    const pendingTrust = useTrustStore.getState().pendingTrust;
    expect(pendingTrust).toMatchObject({
      engine: 'acp',
      profileId: 'mcode',
      cwd: '/tmp/wt/child-1',
    });
    await act(async () => {
      await pendingTrust!.resume();
    });
    expect(sendPromptTo).not.toHaveBeenCalled();
    expect(mockImplement).toHaveBeenCalledTimes(2);
    expect(mockImplement).toHaveBeenLastCalledWith({
      sessionId: sid,
      resumeChildSessionId: 'child-wt-1',
      messageId: 'plan-msg-1',
      planRequestId: 'req-untrusted',
    });

    // 错配引擎不弹 TrustDialog
    useTrustStore.setState({ pendingTrust: null });
    mockImplement.mockResolvedValueOnce({
      meta: childMeta,
      warnings: [],
      stage: 'prompt-failed',
      promptError: 'UNTRUSTED_WORKSPACE: codex: /tmp/wt/child-1',
    } satisfies WorktreeImplementPlanResult);
    await act(async () => {
      await latest.implementInWorktree();
    });
    expect(useTrustStore.getState().pendingTrust).toBeNull();

    useTrustStore.setState({ pendingTrust: null });
    await mounted.unmount();
  });
});
