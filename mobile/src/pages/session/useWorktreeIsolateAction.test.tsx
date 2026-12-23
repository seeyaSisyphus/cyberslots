/**
 * @vitest-environment jsdom
 *
 * useWorktreeIsolateAction 回归单测：
 *  - P0-1：onBranchSuccess 与 handleImplementPlanInWorktree 等待 useBackIntercept 退栈 popstate 落定后再 replaceSessionRoute，
 *          避免历史栈残留或 approval.resolved 竞态弹回旧会话；切会话/卸载自动取消挂起导航；
 *  - P1-1：connState !== 'ready' 时跳过 menuPrecheck / planPrecheck；planPrecheck 失败清空去重键支持重连或重开重试；
 *  - P1-2：handleImplementPlanInWorktree 在途切会话再返回时，旧请求的 finally 不得清空新会话的忙态（planActionNonceRef）；
 *  - P1-4：implementApprovalPlanInWorktree 倒序匹配未实施 planDoc messageId；implementPlanDocInWorktree 透传 planExitRequestId；
 *          planPrecheck 回退读取未实施 planDoc 的 planExitRequestId；prompt-failed 告警触觉 + 5000ms；warnings 附带告警与 5000ms。
 */

import { useState } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { resetBackInterceptForTest, useBackIntercept } from '../../hooks/useBackIntercept';
import { useI18nStore } from '../../i18n';
import type { ClientState } from '../../rpc/client';
import type {
  PendingApproval,
  RemoteMessage,
  RemoteWorktreeBranchResult,
  RemoteWorktreeImplementPlanResult,
  SessionSummary,
} from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { client, useRemoteStore } from '../../store/remoteStore';
import {
  useWorktreeIsolateAction,
  type UseWorktreeIsolateActionResult,
} from './useWorktreeIsolateAction';

function makeSession(
  id = 'sess-origin',
  patch: Partial<RemoteWorktreeBranchResult['session']> = {},
): RemoteWorktreeBranchResult['session'] {
  return {
    id,
    engine: 'codex',
    title: '源会话',
    cwd: '/repo/demo',
    status: 'idle',
    chatMode: 'work',
    updatedAt: 1_700_000_000_000,
    ...patch,
  } as RemoteWorktreeBranchResult['session'];
}

function makePlanMsg(
  id: string,
  patch: Partial<Extract<RemoteMessage, { kind: 'text' }>> = {},
): Extract<RemoteMessage, { kind: 'text' }> {
  return {
    kind: 'text',
    id,
    turnId: 1,
    text: '# Plan\n- Step 1',
    streaming: false,
    createdAt: 1000,
    planDoc: true,
    ...patch,
  };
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

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessProps {
  sessionId: string;
  session: SessionSummary | undefined;
  connState: ClientState;
  messages: readonly RemoteMessage[];
  effectiveArchivedView?: boolean;
  showTitleMenu?: boolean;
  initialShowApproval?: boolean;
  showTerm?: boolean;
  currentApproval?: PendingApproval;
  hasUnimplementedPlanDoc?: boolean;
  workspaceRefreshKey?: string;
  onShowToast?: (msg: string, opts?: { duration?: number }) => void;
  onHookValue: (val: UseWorktreeIsolateActionResult) => void;
}

function Harness({
  sessionId,
  session,
  connState,
  messages,
  effectiveArchivedView = false,
  showTitleMenu = false,
  initialShowApproval = false,
  showTerm = false,
  currentApproval,
  hasUnimplementedPlanDoc = false,
  workspaceRefreshKey = 'ws-1',
  onShowToast = () => undefined,
  onHookValue,
}: HarnessProps): null {
  const [showApproval, setShowApproval] = useState(initialShowApproval);
  useBackIntercept(showApproval && !!currentApproval, () => setShowApproval(false), { modal: 'approval-sheet' });

  const action = useWorktreeIsolateAction({
    sessionId,
    session,
    connState,
    messages,
    effectiveArchivedView,
    showTitleMenu,
    showApproval,
    showTerm,
    currentApproval,
    hasUnimplementedPlanDoc,
    workspaceRefreshKey,
    showToast: onShowToast,
    onCloseTitleMenu: () => undefined,
    onCloseApproval: () => setShowApproval(false),
  });

  useBackIntercept(action.isolateSheetOpen, () => action.setIsolateSheetOpen(false), { modal: 'worktree-isolate' });

  onHookValue(action);
  return null;
}

describe('useWorktreeIsolateAction', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let callSpy: ReturnType<typeof vi.spyOn>;
  let notifSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    resetBackInterceptForTest();
    history.replaceState(null, '', '#session/sess-origin');
    useRemoteStore.setState({
      sessions: [makeSession('sess-origin')],
      toast: null,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    callSpy = vi.spyOn(client, 'call').mockResolvedValue(makePrecheck() as never);
    callSpy.mockClear();
    notifSpy = vi.spyOn(haptics, 'notification').mockImplementation(() => true);
    vi.spyOn(haptics, 'impact').mockImplementation(() => true);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      await act(async () => {
        r.unmount();
      });
      root = null;
    }
    host.remove();
    resetBackInterceptForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('onBranchSuccess 先关闭抽屉，等 useBackIntercept history.back() popstate 落定后再 replaceSessionRoute', async () => {
    const origin = makeSession('sess-origin');
    const branched = makeSession('sess-branch-new', { worktreeBranch: 'cs/feat-1' });
    const toastSpy = vi.fn();
    let latest!: UseWorktreeIsolateActionResult;

    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          onShowToast={toastSpy}
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });

    await act(async () => {
      latest.openIsolateSheet();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.isolateSheetOpen).toBe(true);
    expect(history.state).toEqual({ modal: 'worktree-isolate' });

    const res: RemoteWorktreeBranchResult = {
      session: branched,
      warnings: ['子模块内容未迁移'],
    };
    await act(async () => {
      latest.onBranchSuccess(res);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest.isolateSheetOpen).toBe(false);
    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(notifSpy).toHaveBeenCalledWith('success');
    expect(toastSpy).toHaveBeenCalledWith(
      '已在新隔离 Worktree 会话中继续（分支 cs/feat-1）（子模块内容未迁移）',
      { duration: 5000 },
    );
    expect(useRemoteStore.getState().sessions.some((s) => s.id === 'sess-branch-new')).toBe(true);
    // 退栈 popstate 到达前，hash 尚未覆盖（防止撞上历史栈退回旧会话）
    expect(location.hash).toBe('#session/sess-origin');

    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });

    expect(location.hash).toBe('#session/sess-branch-new');
  });

  it('handleImplementPlanInWorktree 先关闭审批抽屉，等 popstate 落定后再替换路由，消灭 approval.resolved 竞态弹回', async () => {
    const origin = makeSession('sess-origin');
    const branched = makeSession('sess-plan-new', { worktreeBranch: 'cs/plan-wt' });
    const d = deferred<RemoteWorktreeImplementPlanResult>();
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.implementPlanInWorktree') return d.promise;
      return {};
    });

    const approval: PendingApproval = {
      sessionId: 'sess-origin',
      requestId: 'req-exit-1',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: 'Plan body A',
      createdAt: 1000,
      options: [],
    };
    const msgs = [makePlanMsg('msg-doc-1', { planExitRequestId: 'req-exit-1' })];
    let latest!: UseWorktreeIsolateActionResult;

    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={msgs}
          initialShowApproval
          currentApproval={approval}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(history.state).toEqual({ modal: 'approval-sheet' });

    await act(async () => {
      latest.implementApprovalPlanInWorktree('req-exit-1');
    });

    expect(callSpy).toHaveBeenCalledWith(
      'worktree.implementPlanInWorktree',
      { sessionId: 'sess-origin', planRequestId: 'req-exit-1', messageId: 'msg-doc-1' },
      90_000,
    );

    await act(async () => {
      d.resolve({ session: branched, warnings: [], stage: 'dispatched' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#session/sess-origin');

    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });

    expect(location.hash).toBe('#session/sess-plan-new');
    expect(useRemoteStore.getState().sessions.some((s) => s.id === 'sess-plan-new')).toBe(true);
  });

  it('未就绪 connState 不发预检；planPrecheck 失败后清去重键，重连或重开审批可自动重试恢复', async () => {
    const origin = makeSession('sess-origin');
    const msgs = [makePlanMsg('msg-doc-2', { planExitRequestId: 'req-doc-2' })];
    let planPrecheckAttempt = 0;
    callSpy.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'worktree.isolatePrecheck') {
        if ((params as { forPlan?: boolean } | undefined)?.forPlan) {
          planPrecheckAttempt += 1;
          if (planPrecheckAttempt === 1) throw new Error('temporary rpc timeout');
        }
        return makePrecheck({ eligible: true });
      }
      return {};
    });

    let latest!: UseWorktreeIsolateActionResult;
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="connecting"
          messages={msgs}
          showTitleMenu
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
    });
    expect(callSpy).not.toHaveBeenCalled();

    // 连上后发出 menuPrecheck 与 planPrecheck（planRequestId 回退取 msg.planExitRequestId）
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={msgs}
          showTitleMenu
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('worktree.isolatePrecheck', {
      sessionId: 'sess-origin',
    });
    expect(callSpy).toHaveBeenCalledWith('worktree.isolatePrecheck', {
      sessionId: 'sess-origin',
      forPlan: true,
      planRequestId: 'req-doc-2',
    });
    expect(latest.planWorktreeEligible).toBe(false);

    // 断线重连后（lastPlanKeyRef 已清空）自动重试并成功
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="reconnecting"
          messages={msgs}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={msgs}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
    });
    expect(latest.planWorktreeEligible).toBe(true);
    expect(planPrecheckAttempt).toBe(2);
  });

  it('卸载时清理挂起的 runAfterBackInterceptSettled 路由替换回调，popstate 与超时均不跳转', async () => {
    vi.useFakeTimers();
    const origin = makeSession('sess-origin');
    const branched = makeSession('sess-unmount-new', { worktreeBranch: 'cs/u' });
    let latest!: UseWorktreeIsolateActionResult;

    vi.spyOn(history, 'back').mockImplementation(() => undefined);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    await act(async () => {
      latest.openIsolateSheet();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      latest.onBranchSuccess({ session: branched, warnings: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(location.hash).toBe('#session/sess-origin');

    await act(async () => {
      root!.unmount();
      root = null;
    });

    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      vi.advanceTimersByTime(600);
    });
    expect(location.hash).toBe('#session/sess-origin');
  });

  it('planActionNonceRef 守卫：在途切会话并切回启动新请求时，旧请求 finally 不得提前清掉当前忙态', async () => {
    const sessA = makeSession('sess-A');
    const sessB = makeSession('sess-B');
    const d1 = deferred<RemoteWorktreeImplementPlanResult>();
    const d2 = deferred<RemoteWorktreeImplementPlanResult>();
    let reqCount = 0;
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.implementPlanInWorktree') {
        reqCount += 1;
        return reqCount === 1 ? d1.promise : d2.promise;
      }
      return {};
    });

    const toastSpy = vi.fn();
    let latest!: UseWorktreeIsolateActionResult;
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-A"
          session={sessA}
          connState="ready"
          messages={[makePlanMsg('m-a')]}
          hasUnimplementedPlanDoc
          onShowToast={toastSpy}
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });

    await act(async () => {
      latest.implementPlanDocInWorktree('m-a', 'req-a');
    });
    expect(latest.planIsolateBusy).toBe(true);

    // 切到 sess-B 再切回 sess-A 发起第二次请求
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-B"
          session={sessB}
          connState="ready"
          messages={[]}
          onShowToast={toastSpy}
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    expect(latest.planIsolateBusy).toBe(false);

    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-A"
          session={sessA}
          connState="ready"
          messages={[makePlanMsg('m-a')]}
          hasUnimplementedPlanDoc
          onShowToast={toastSpy}
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    await act(async () => {
      latest.implementPlanDocInWorktree('m-a', 'req-a');
    });
    expect(latest.planIsolateBusy).toBe(true);

    // 旧请求 d1 报错落回：由于 actionNonce 不匹配，不得清空当前忙态也不得弹错 Toast
    await act(async () => {
      d1.reject(new Error('stale failure'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.planIsolateBusy).toBe(true);
    expect(toastSpy).not.toHaveBeenCalled();

    // 当前请求 d2 返回 prompt-failed：触发 warning 触觉 + 5000ms Toast 且复位忙态
    await act(async () => {
      d2.resolve({
        session: makeSession('sess-A-wt', { worktreeBranch: 'cs/a-wt' }),
        warnings: ['保留提示'],
        stage: 'prompt-failed',
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.planIsolateBusy).toBe(false);
    expect(notifSpy).toHaveBeenCalledWith('warning');
    expect(toastSpy).toHaveBeenCalledWith(
      expect.stringContaining('自动开始实施失败'),
      { duration: 5000 },
    );
    expect(toastSpy.mock.calls[0]?.[0]).toContain('保留提示');
  });

  it('implementApprovalPlanInWorktree 按优先级倒序匹配 messageId 且过滤 streaming/planImplemented；implementPlanDocInWorktree 透传 planExitRequestId', async () => {
    const origin = makeSession('sess-origin');
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.implementPlanInWorktree') {
        return {
          session: makeSession('sess-new', { worktreeBranch: 'cs/p' }),
          warnings: [],
          stage: 'dispatched',
        } satisfies RemoteWorktreeImplementPlanResult;
      }
      return {};
    });

    const msgs: RemoteMessage[] = [
      makePlanMsg('msg-old-done', { planImplemented: true, text: 'Approval Body' }),
      makePlanMsg('msg-body-match', { text: 'Approval Body' }),
      makePlanMsg('msg-streaming', { streaming: true, planExitRequestId: 'req-target' }),
      makePlanMsg('msg-req-match', { planExitRequestId: 'req-target' }),
      makePlanMsg('msg-latest', { text: 'Other Plan' }),
    ];
    const approval: PendingApproval = {
      sessionId: 'sess-origin',
      requestId: 'req-target',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: 'Approval Body',
      createdAt: 1000,
      options: [],
    };

    let latest!: UseWorktreeIsolateActionResult;
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={msgs}
          currentApproval={approval}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });

    // 1. 优先命中 planExitRequestId === 'req-target'
    await act(async () => {
      latest.implementApprovalPlanInWorktree('req-target');
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith(
      'worktree.implementPlanInWorktree',
      { sessionId: 'sess-origin', planRequestId: 'req-target', messageId: 'msg-req-match' },
      90_000,
    );

    // 2. 无 planExitRequestId 匹配时按 currentApproval.body 命中 msg-body-match
    callSpy.mockClear();
    const bodyApproval: PendingApproval = { ...approval, requestId: 'req-body-only' };
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={msgs.filter((m) => m.id !== 'msg-req-match')}
          currentApproval={bodyApproval}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    await act(async () => {
      latest.implementApprovalPlanInWorktree('req-body-only');
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith(
      'worktree.implementPlanInWorktree',
      { sessionId: 'sess-origin', planRequestId: 'req-body-only', messageId: 'msg-body-match' },
      90_000,
    );

    // 3. PlanDocCard 直接调用 implementPlanDocInWorktree 透传 (msgId, planExitRequestId)
    callSpy.mockClear();
    await act(async () => {
      latest.implementPlanDocInWorktree('msg-direct', 'req-direct-9');
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith(
      'worktree.implementPlanInWorktree',
      { sessionId: 'sess-origin', messageId: 'msg-direct', planRequestId: 'req-direct-9' },
      90_000,
    );
  });

  it('onBranchSuccess 与带审批卡的 handleImplementPlanInWorktree 使用 expectClose=true，禁止 pre-paint rAF 抢先 replaceSessionRoute；无审批卡时不阻塞', async () => {
    vi.useFakeTimers();
    const origin = makeSession('sess-origin');
    const branched = makeSession('sess-no-race', { worktreeBranch: 'cs/no-race' });
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.implementPlanInWorktree') {
        return { session: branched, warnings: [], stage: 'dispatched' } satisfies RemoteWorktreeImplementPlanResult;
      }
      return {};
    });

    let latest!: UseWorktreeIsolateActionResult;
    root = createRoot(host);

    // 1) 无审批卡打开时（PlanDocCard 触发），不传 expectClose=true，可在 post-paint rAF+setTimeout(0) 后路由替换
    await act(async () => {
      root!.render(
        <Harness
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[makePlanMsg('m-doc')]}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    expect('navigateToIsolatedSession' in latest).toBe(false);

    await act(async () => {
      await latest.handleImplementPlanInWorktree({ messageId: 'm-doc' });
    });
    expect(backSpy).not.toHaveBeenCalled();
    expect(location.hash).toBe('#session/sess-no-race');

    // 2) 带审批卡打开时（使用 key 重建使 initialShowApproval 生效），即便 pre-paint rAF 在 popstate 前触发，也不得抢先改 hash
    history.replaceState(null, '', '#session/sess-origin');
    const approval: PendingApproval = {
      sessionId: 'sess-origin',
      requestId: 'req-race',
      isQuestion: false,
      planReview: true,
      dangerous: false,
      title: 'ExitPlanMode',
      body: 'Plan',
      createdAt: 1000,
      options: [],
    };
    await act(async () => {
      root!.render(
        <Harness
          key="with-approval"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[makePlanMsg('m-doc', { planExitRequestId: 'req-race' })]}
          initialShowApproval
          currentApproval={approval}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(history.state).toEqual({ modal: 'approval-sheet' });

    await act(async () => {
      await latest.handleImplementPlanInWorktree({ messageId: 'm-doc', planRequestId: 'req-race' });
    });
    for (const cb of rafQueue.splice(0)) cb(16);
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#session/sess-origin');

    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });
    expect(location.hash).toBe('#session/sess-no-race');

    // 3) onBranchSuccess 使用 expectClose=true，且 history.back() 延长兜底至 ≥500ms：跑 rAF 并推进 250ms（>180ms）仍不抢跑，等 popstate 后才替换路由
    backSpy.mockClear();
    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      root!.render(
        <Harness
          key="branch-sheet"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          onHookValue={(v) => { latest = v; }}
        />,
      );
    });
    await act(async () => {
      latest.openIsolateSheet();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(history.state).toEqual({ modal: 'worktree-isolate' });

    const branched2 = makeSession('sess-branch-no-race', { worktreeBranch: 'cs/branch-no-race' });
    await act(async () => {
      latest.onBranchSuccess({ session: branched2, warnings: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    for (const cb of rafQueue.splice(0)) cb(16);
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#session/sess-origin');

    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });
    expect(location.hash).toBe('#session/sess-branch-no-race');
  });

  it('Round 3 P1-1: approval.resolved 在 RPC 回包前先触发 history.back() 时，不因 180ms 兜底抢跑而弹回源会话', async () => {
    vi.useFakeTimers();
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const origin = makeSession('sess-origin', { status: 'awaiting', planMode: true });
    const branched = makeSession('sess-plan-new', { worktreeBranch: 'cs/plan-ws-order' });
    const approval: PendingApproval = {
      sessionId: 'sess-origin',
      requestId: 'req-ws-order',
      title: 'ExitPlanMode',
      body: '# Plan',
      planReview: true,
      isQuestion: false,
      dangerous: false,
      options: [],
      createdAt: 1,
    };

    const implDeferred = deferred<{ session: SessionSummary; warnings: string[]; stage: 'dispatched' }>();
    callSpy.mockImplementation((method: string) => {
      if (method === 'worktree.isolatePrecheck') return Promise.resolve(makePrecheck());
      if (method === 'worktree.implementPlanInWorktree') return implDeferred.promise;
      return Promise.resolve({});
    });

    history.replaceState(null, '', '#session/sess-origin');
    root = createRoot(host);
    let latest!: UseWorktreeIsolateActionResult;
    await act(async () => {
      root!.render(
        <Harness
          key="ws-order"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          initialShowApproval
          currentApproval={approval}
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(history.state).toEqual({ modal: 'approval-sheet' });

    // 1. 触发 implementPlanInWorktree（RPC 在途）
    await act(async () => {
      latest.implementApprovalPlanInWorktree('req-ws-order');
      await Promise.resolve();
    });

    // 2. 模拟服务端先推送 approval.resolved → currentApproval 变为 undefined → useBackIntercept 立刻发 history.back()
    await act(async () => {
      root!.render(
        <Harness
          key="ws-order"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          initialShowApproval
          currentApproval={undefined}
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backSpy).toHaveBeenCalledTimes(1);

    // 3. 随后 RPC 回包（此时 history.back() 的 popstate 仍在途，closingApproval 为 false）
    await act(async () => {
      implDeferred.resolve({ session: branched, warnings: [], stage: 'dispatched' });
      await Promise.resolve();
      await Promise.resolve();
    });

    // 4. 慢 WebView 经过 250ms（> 180ms）仍未 popstate，不得抢跑替换 hash
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(location.hash).toBe('#session/sess-origin');

    // 5. popstate 落定后再替换为新隔离会话
    history.replaceState(null, '', '#session/sess-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });
    expect(location.hash).toBe('#session/sess-plan-new');
  });

  it.each(['has-changes', 'multi-root-unverifiable'] as const)('Plan 预检因 %s 被拦后，回到前台支持双向冷却重查', async (reason) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:10:00.000Z'));
    const origin = makeSession('sess-origin', { status: 'awaiting', planMode: true });
    let precheckCalls = 0;
    callSpy.mockImplementation((method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        precheckCalls += 1;
        if (precheckCalls === 1 || precheckCalls === 3) {
          return Promise.resolve(makePrecheck({ eligible: false, reason, changedCount: 2 }));
        }
        return Promise.resolve(makePrecheck({ eligible: true, changedCount: 0 }));
      }
      return Promise.resolve({});
    });

    root = createRoot(host);
    let latest!: UseWorktreeIsolateActionResult;
    await act(async () => {
      root!.render(
        <Harness
          key="plan-focus-recheck"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(1);
    expect(latest.planWorktreeEligible).toBe(false);

    // 1) 切回前台（同时触发 visibilitychange + focus）合并为单次 RPC -> eligible=true
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(2);
    expect(latest.planWorktreeEligible).toBe(true);

    // 2) < 800ms 冷却期内重复 focus 被合并
    vi.advanceTimersByTime(400);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(2);

    // 3) >= 800ms 后双向重查：eligible -> blocked
    vi.advanceTimersByTime(450);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(3);
    expect(latest.planWorktreeEligible).toBe(false);

    // 4) >= 800ms 后再次清理：blocked -> eligible
    vi.advanceTimersByTime(800);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(4);
    expect(latest.planWorktreeEligible).toBe(true);
  });

  it('v3.1：eligible 前台重查在途不闪按钮；瞬态失败保活自愈；提交拒绝带 data.residues 立即重查且 Toast 去重', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:15:00.000Z'));
    const origin = makeSession('sess-origin', { status: 'awaiting', planMode: true });
    const toastSpy = vi.fn();
    const midFlightDef = deferred<WorktreeIsolatePrecheck>();
    let precheckCalls = 0;

    callSpy.mockImplementation((method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        precheckCalls += 1;
        if (precheckCalls === 1) return Promise.resolve(makePrecheck({ eligible: true }));
        if (precheckCalls === 2) return midFlightDef.promise;
        if (precheckCalls === 3) return Promise.resolve(makePrecheck({ eligible: true }));
        return Promise.resolve(
          makePrecheck({
            eligible: false,
            reason: 'multi-root-unverifiable',
            multiRootBlockKind: 'source-dirty',
            changedCount: 1,
            sourceDirtyCount: 1,
          }),
        );
      }
      if (method === 'worktree.implementPlanInWorktree') {
        const err = new Error(
          'WORKTREE_SOURCE_DIRTY: /repo-b (1)\n[WORKTREE_RESIDUES]\n/wt/a (feat/x) [remove-checkout]: EBUSY',
        ) as Error & { data?: { residues?: Array<{ repoRoot: string; path: string; branch: string; stage: 'remove-checkout'; error: string }> } };
        err.data = {
          residues: [
            {
              repoRoot: '/repo',
              path: '/wt/a',
              branch: 'feat/x',
              stage: 'remove-checkout',
              error: 'EBUSY',
            },
          ],
        };
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });

    root = createRoot(host);
    let latest!: UseWorktreeIsolateActionResult;
    await act(async () => {
      root!.render(
        <Harness
          key="v31-mobile-recheck"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          onShowToast={toastSpy}
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(1);
    expect(latest.planWorktreeEligible).toBe(true);

    // 1) 前台重查在途期间按钮不得闪烁为 false
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(2);
    expect(latest.planWorktreeEligible).toBe(true);

    // 2) 瞬态失败 -> 降为 false 且保留 watch，立即再次 focus 自愈为 true
    await act(async () => {
      midFlightDef.reject(new Error('rpc blip'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.planWorktreeEligible).toBe(false);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(3);
    expect(latest.planWorktreeEligible).toBe(true);

    // 3) 提交抛 WORKTREE_SOURCE_DIRTY + data.residues -> 免冷却立即重查，Toast 含残留提示且无重复条目
    await act(async () => {
      await latest.handleImplementPlanInWorktree();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(4);
    expect(latest.planWorktreeEligible).toBe(false);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    const toastMsg = toastSpy.mock.calls[0]![0] as string;
    expect(toastMsg).toContain('源目录在创建期间出现未提交改动或分支漂移（/repo-b (1)）');
    expect(toastMsg).toContain('设置 → Worktree 隔离');
    expect(toastMsg).toContain('/wt/a (feat/x) [remove-checkout]');
    expect(toastMsg).not.toContain('[WORKTREE_RESIDUES]');
    expect(toastMsg).not.toContain('EBUSY');
    expect(toastMsg.split('/wt/a')).toHaveLength(2);
  });

  it('R1 M3：旧预检在途期间关闭内置终端（bypassCooldown）必须立即重发新请求并丢弃旧回包', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:25:00.000Z'));
    const origin = makeSession('sess-m3-mobile', { status: 'awaiting', planMode: true });
    const staleDef = deferred<WorktreeIsolatePrecheck>();
    const freshDef = deferred<WorktreeIsolatePrecheck>();
    let calls = 0;
    callSpy.mockImplementation((method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        calls += 1;
        return calls === 1 ? staleDef.promise : freshDef.promise;
      }
      return Promise.resolve({});
    });

    root = createRoot(host);
    let latest!: UseWorktreeIsolateActionResult;
    await act(async () => {
      root!.render(
        <Harness
          key="m3-mobile"
          sessionId="sess-m3-mobile"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          showTerm
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
    });
    expect(calls).toBe(1);

    // 1) 首载落地为 has-changes，使 watchActive 处于激活态
    await act(async () => {
      staleDef.resolve(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 1 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.planWorktreeEligible).toBe(false);

    // 构造第 2 次在途请求 + 立即关终端触发第 3 次强刷
    const inFlight2 = deferred<WorktreeIsolatePrecheck>();
    const fresh3 = deferred<WorktreeIsolatePrecheck>();
    callSpy.mockImplementation((method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        calls += 1;
        return calls === 2 ? inFlight2.promise : fresh3.promise;
      }
      return Promise.resolve({});
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(calls).toBe(2);

    await act(async () => {
      root!.render(
        <Harness
          key="m3-mobile"
          sessionId="sess-m3-mobile"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          showTerm={false}
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
    });
    expect(calls).toBe(3);

    await act(async () => {
      fresh3.resolve(makePrecheck({ eligible: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.planWorktreeEligible).toBe(true);

    await act(async () => {
      inFlight2.resolve(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 2 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest.planWorktreeEligible).toBe(true);
  });

  it('手机端内置终端关闭（showTerm: true -> false）及瞬态失败后仍能自动重查解锁（P1-2 / P2-1）', async () => {
    const origin = makeSession('sess-origin', { status: 'awaiting', planMode: true });
    let precheckCalls = 0;
    callSpy.mockImplementation((method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        precheckCalls += 1;
        if (precheckCalls === 1) {
          return Promise.resolve(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 1 }));
        }
        if (precheckCalls === 2) {
          return Promise.reject(new Error('network blip'));
        }
        return Promise.resolve(makePrecheck({ eligible: true, changedCount: 0 }));
      }
      return Promise.resolve({});
    });

    root = createRoot(host);
    let latest!: UseWorktreeIsolateActionResult;
    await act(async () => {
      root!.render(
        <Harness
          key="term-recheck"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          showTerm
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(1);
    expect(latest.planWorktreeEligible).toBe(false);

    // 1) 关闭内置终端抽屉触发重查，瞬态网络失败后必须保留监听不失活
    await act(async () => {
      root!.render(
        <Harness
          key="term-recheck"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          showTerm={false}
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(2);
    expect(latest.planWorktreeEligible).toBe(false);

    // 2) 再次打开并关闭终端后仍能触发重查并成功解锁
    await act(async () => {
      root!.render(
        <Harness
          key="term-recheck"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          showTerm
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      root!.render(
        <Harness
          key="term-recheck"
          sessionId="sess-origin"
          session={origin}
          connState="ready"
          messages={[]}
          hasUnimplementedPlanDoc
          showTerm={false}
          onHookValue={(v) => { latest = v; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(precheckCalls).toBe(3);
    expect(latest.planWorktreeEligible).toBe(true);
  });
});
