/**
 * useWorktreeIsolateAction — 手机端会话页「在隔离 Worktree 中继续」与「Plan 在 Worktree 中实施」协调 Hook。
 *
 * 职责：
 *  1. 标题菜单打开时懒拉 `worktree.isolatePrecheck({ sessionId })`（带 nonce 守卫，切换会话 / 状态 / 工作区刷新时失效）；
 *  2. 存在未实施 PlanDoc 或 Plan 评审卡时懒拉一次 `worktree.isolatePrecheck({ sessionId, forPlan: true, planRequestId? })`（去重不轮询）；
 *  3. 处理 `WorktreeMigrateSheet` 开关与派生会话跳转（契约 69：`upsertSession` + `replaceState` 覆盖当前历史帧）；
 *  4. 零打断执行 `worktree.implementPlanInWorktree`，防连点 + 触觉反馈 + Toast。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isPlanReviewSurface } from '@shared/planAnnotation';
import {
  WORKTREE_ISOLATE_RECHECK_COOLDOWN_MS,
  isWorktreeIsolateCleanlinessBlocked,
  parseWorktreeIsolateError,
  resolvePrecheckAfterLoad,
  shouldRecheckAfterIsolateSubmitError,
  shouldWatchWorktreeIsolateRecheck,
  worktreeIsolateSubmitErrorSpec,
  type WorktreeIsolatePrecheck,
  type WorktreeIsolatePrecheckWatchState,
} from '@shared/worktreeIsolate';
import { translate } from '../../i18n';
import { runAfterBackInterceptSettled } from '../../hooks/useBackIntercept';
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
import { replaceSessionRoute } from '../sessionSearchReturn';

export interface UseWorktreeIsolateActionParams {
  sessionId: string;
  session: SessionSummary | undefined;
  connState: ClientState;
  messages: readonly RemoteMessage[];
  effectiveArchivedView: boolean;
  showTitleMenu: boolean;
  showApproval: boolean;
  showTerm?: boolean;
  currentApproval: PendingApproval | undefined;
  hasUnimplementedPlanDoc: boolean;
  workspaceRefreshKey: string;
  showToast: (msg: string, opts?: { duration?: number }) => void;
  onCloseTitleMenu: () => void;
  onCloseApproval: () => void;
}

export interface UseWorktreeIsolateActionResult {
  isolateSheetOpen: boolean;
  setIsolateSheetOpen: (open: boolean) => void;
  menuPrecheck: WorktreeIsolatePrecheck | null;
  menuPrecheckLoading: boolean;
  planPrecheck: WorktreeIsolatePrecheck | null;
  planWorktreeEligible: boolean;
  planIsolateBusy: boolean;
  openIsolateSheet: () => void;
  onBranchSuccess: (res: RemoteWorktreeBranchResult) => void;
  handleImplementPlanInWorktree: (opts?: { messageId?: string; planRequestId?: string }) => Promise<void>;
  implementPlanDocInWorktree: (msgId: string, planExitRequestId?: string) => void;
  implementApprovalPlanInWorktree: (requestId: string) => void;
}

function isValidPrecheckResponse(res: unknown): res is WorktreeIsolatePrecheck {
  return Boolean(res && typeof res === 'object' && typeof (res as WorktreeIsolatePrecheck).eligible === 'boolean');
}

function findApprovalPlanMessageId(
  messages: readonly RemoteMessage[],
  requestId: string,
  approvalBody?: string,
): string | undefined {
  const candidates: Array<Extract<RemoteMessage, { kind: 'text' }>> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === 'text' && m.planDoc && !m.streaming && !m.planImplemented) {
      candidates.push(m);
    }
  }
  if (candidates.length === 0) return undefined;
  const byReqId = candidates.find((m) => m.planExitRequestId === requestId);
  if (byReqId) return byReqId.id;
  if (approvalBody) {
    const byBody = candidates.find((m) => m.text === approvalBody);
    if (byBody) return byBody.id;
  }
  return candidates[0].id;
}

function formatIsolateToastMessage(baseMsg: string, warnings?: readonly string[]): { text: string; hasWarning: boolean } {
  const first = warnings?.map((w) => w.trim()).find(Boolean);
  if (!first) return { text: baseMsg, hasWarning: false };
  return {
    text: `${baseMsg}${translate('punctParenOpen')}${first}${translate('punctParenClose')}`,
    hasWarning: true,
  };
}

export function useWorktreeIsolateAction({
  sessionId,
  session,
  connState,
  messages,
  effectiveArchivedView,
  showTitleMenu,
  showApproval,
  showTerm = false,
  currentApproval,
  hasUnimplementedPlanDoc,
  workspaceRefreshKey,
  showToast,
  onCloseTitleMenu,
  onCloseApproval,
}: UseWorktreeIsolateActionParams): UseWorktreeIsolateActionResult {
  const [isolateSheetOpen, setIsolateSheetOpen] = useState(false);
  const [menuPrecheck, setMenuPrecheck] = useState<WorktreeIsolatePrecheck | null>(null);
  const [menuPrecheckLoading, setMenuPrecheckLoading] = useState(false);
  const [planWatchState, setPlanWatchState] = useState<WorktreeIsolatePrecheckWatchState | null>(null);
  const [planIsolateBusy, setPlanIsolateBusy] = useState(false);
  const [planRecheckTick, setPlanRecheckTick] = useState(0);

  const mountedRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const showApprovalRef = useRef(showApproval);
  showApprovalRef.current = showApproval;
  const currentApprovalRef = useRef(currentApproval);
  currentApprovalRef.current = currentApproval;
  const menuNonceRef = useRef(0);
  const planNonceRef = useRef(0);
  const planActionNonceRef = useRef(0);
  const lastPlanKeyRef = useRef<string | null>(null);
  const lastPlanSessionRef = useRef<string | null>(null);
  const planPrecheckInFlightRef = useRef(false);
  const lastPlanRecheckAtRef = useRef(0);
  const prevShowTermRef = useRef(showTerm);
  const prevShowApprovalRef = useRef(showApproval);
  const planIsolateBusyRef = useRef(false);
  const pendingRouteCancelRef = useRef<(() => void) | null>(null);

  const cancelPendingRoute = useCallback((): void => {
    if (pendingRouteCancelRef.current) {
      pendingRouteCancelRef.current();
      pendingRouteCancelRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      menuNonceRef.current += 1;
      planNonceRef.current += 1;
      planActionNonceRef.current += 1;
      cancelPendingRoute();
    };
  }, [cancelPendingRoute]);

  // 切会话时收起抽屉、撤销待退栈导航并重置在途标志（nonce 递增隔离旧请求 finally）
  useEffect(() => {
    setIsolateSheetOpen(false);
    planActionNonceRef.current += 1;
    cancelPendingRoute();
    planIsolateBusyRef.current = false;
    setPlanIsolateBusy(false);
  }, [sessionId, cancelPendingRoute]);

  const canIsolate = !effectiveArchivedView && session?.chatMode === 'work' && !session?.worktreeBranch;
  const sessionStatus = session?.status ?? '';

  // 会话 / 状态 / 工作区刷新 / 可用资格变更时使旧菜单预检失效
  useEffect(() => {
    menuNonceRef.current += 1;
    setMenuPrecheck(null);
    setMenuPrecheckLoading(false);
  }, [sessionId, sessionStatus, workspaceRefreshKey, canIsolate]);

  // 标题菜单打开且连接就绪时懒拉一次隔离预检（带 nonce 守卫）
  useEffect(() => {
    if (connState !== 'ready' || !showTitleMenu || !canIsolate || !sessionId) {
      menuNonceRef.current += 1;
      setMenuPrecheckLoading(false);
      return;
    }
    const nonce = ++menuNonceRef.current;
    const reqSessionId = sessionId;
    setMenuPrecheckLoading(true);
    void client
      .call<WorktreeIsolatePrecheck>('worktree.isolatePrecheck', { sessionId: reqSessionId })
      .then((res) => {
        if (!mountedRef.current || menuNonceRef.current !== nonce || sessionIdRef.current !== reqSessionId) return;
        setMenuPrecheck(isValidPrecheckResponse(res) ? res : null);
      })
      .catch(() => {
        if (!mountedRef.current || menuNonceRef.current !== nonce || sessionIdRef.current !== reqSessionId) return;
        setMenuPrecheck(null);
      })
      .finally(() => {
        if (mountedRef.current && menuNonceRef.current === nonce) {
          setMenuPrecheckLoading(false);
        }
      });
  }, [connState, showTitleMenu, canIsolate, sessionId, sessionStatus, workspaceRefreshKey]);

  const approvalIsPlan = Boolean(currentApproval && isPlanReviewSurface(currentApproval));
  const fallbackPlanRequestId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.kind === 'text' && m.planDoc && !m.streaming && !m.planImplemented && m.planExitRequestId) {
        return m.planExitRequestId;
      }
    }
    return undefined;
  }, [messages]);
  const planRequestId = (approvalIsPlan ? currentApproval?.requestId : undefined) ?? fallbackPlanRequestId;
  const planSurfaceActive = canIsolate && (hasUnimplementedPlanDoc || approvalIsPlan);
  const planScopeKey = `${sessionId}\0${planRequestId ?? ''}`;
  const planRootsSig = workspaceRefreshKey;
  const planQueryKey = planSurfaceActive
    ? `${sessionId}\0${sessionStatus}\0${workspaceRefreshKey}\0${planRequestId ?? ''}`
    : null;

  // Plan 场景懒拉一次预检（按状态键去重，连接未就绪不发请求；失败清键以便重连或重开审批重试）
  useEffect(() => {
    if (!planQueryKey || !sessionId) {
      planNonceRef.current += 1;
      planPrecheckInFlightRef.current = false;
      lastPlanKeyRef.current = null;
      lastPlanSessionRef.current = null;
      setPlanWatchState(null);
      return;
    }
    if (connState !== 'ready') {
      planNonceRef.current += 1;
      planPrecheckInFlightRef.current = false;
      lastPlanKeyRef.current = null;
      return;
    }
    if (lastPlanKeyRef.current === planQueryKey) return;
    const sameSession = lastPlanSessionRef.current === sessionId;
    lastPlanSessionRef.current = sessionId;
    lastPlanKeyRef.current = planQueryKey;
    const nonce = ++planNonceRef.current;
    const reqSessionId = sessionId;
    planPrecheckInFlightRef.current = true;
    // 同 (scopeKey, rootsSig) 下清洁度阻断或合格态后台重查在途期间保留旧态，防止监听抖动或回前台按钮闪烁。
    setPlanWatchState((prev) =>
      sameSession &&
      prev &&
      prev.scopeKey === planScopeKey &&
      prev.rootsSig === planRootsSig &&
      (prev.precheck?.eligible === true || isWorktreeIsolateCleanlinessBlocked(prev.precheck))
        ? prev
        : null,
    );

    const req: { sessionId: string; forPlan: true; planRequestId?: string } = {
      sessionId: reqSessionId,
      forPlan: true,
      ...(planRequestId ? { planRequestId } : {}),
    };
    void client
      .call<WorktreeIsolatePrecheck>('worktree.isolatePrecheck', req)
      .then((res) => {
        if (!mountedRef.current || planNonceRef.current !== nonce || sessionIdRef.current !== reqSessionId) return;
        const valid = isValidPrecheckResponse(res) ? res : null;
        if (valid === null) {
          lastPlanRecheckAtRef.current = 0;
          lastPlanKeyRef.current = null;
        }
        setPlanWatchState((prev) => resolvePrecheckAfterLoad(prev, planScopeKey, planRootsSig, valid));
      })
      .catch(() => {
        if (!mountedRef.current || planNonceRef.current !== nonce || sessionIdRef.current !== reqSessionId) return;
        lastPlanRecheckAtRef.current = 0;
        lastPlanKeyRef.current = null;
        setPlanWatchState((prev) => resolvePrecheckAfterLoad(prev, planScopeKey, planRootsSig, null));
      })
      .finally(() => {
        if (planNonceRef.current === nonce) {
          planPrecheckInFlightRef.current = false;
        }
      });
  }, [connState, planQueryKey, planScopeKey, planRootsSig, sessionId, planRequestId, showApproval, planRecheckTick]);

  const planPrecheck =
    planSurfaceActive &&
    planWatchState &&
    planWatchState.scopeKey === planScopeKey &&
    planWatchState.rootsSig === planRootsSig
      ? planWatchState.precheck
      : null;

  // 双向覆盖合格态、可恢复阻断态与瞬态失败待重试态：回前台、关内置终端、重开审批时自动重查。
  const planWatchActive =
    connState === 'ready' &&
    planSurfaceActive &&
    shouldWatchWorktreeIsolateRecheck(
      planWatchState && planWatchState.scopeKey === planScopeKey && planWatchState.rootsSig === planRootsSig
        ? planWatchState
        : null,
    );
  const triggerPlanUncommittedRecheck = useCallback((bypassCooldown = false): void => {
    // 强刷（关闭终端 / 提交拒绝）必须作废旧在途请求并立即重发，不可被陈旧 in-flight 吞掉。
    if (!bypassCooldown && planPrecheckInFlightRef.current) return;
    const now = Date.now();
    if (
      !bypassCooldown &&
      lastPlanRecheckAtRef.current > 0 &&
      now - lastPlanRecheckAtRef.current < WORKTREE_ISOLATE_RECHECK_COOLDOWN_MS
    ) {
      return;
    }
    lastPlanRecheckAtRef.current = now;
    lastPlanKeyRef.current = null;
    setPlanRecheckTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!planWatchActive || typeof window === 'undefined') return;
    const onForeground = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      triggerPlanUncommittedRecheck(false);
    };
    window.addEventListener('focus', onForeground);
    document.addEventListener('visibilitychange', onForeground);
    return () => {
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
    };
  }, [planWatchActive, triggerPlanUncommittedRecheck]);

  useEffect(() => {
    const wasTermOpen = prevShowTermRef.current;
    prevShowTermRef.current = showTerm;
    if (wasTermOpen && !showTerm && planWatchActive) {
      triggerPlanUncommittedRecheck(true);
    }
  }, [showTerm, planWatchActive, triggerPlanUncommittedRecheck]);

  useEffect(() => {
    const wasApprovalOpen = prevShowApprovalRef.current;
    prevShowApprovalRef.current = showApproval;
    if (!wasApprovalOpen && showApproval && planWatchActive) {
      triggerPlanUncommittedRecheck(true);
    }
  }, [showApproval, planWatchActive, triggerPlanUncommittedRecheck]);

  const scheduleRouteAfterDrawerSettled = useCallback(
    (originId: string, nextSessionId: string, opts?: { expectClose?: boolean }): void => {
      cancelPendingRoute();
      let settled = false;
      const cancel = runAfterBackInterceptSettled(
        () => {
          settled = true;
          pendingRouteCancelRef.current = null;
          if (!mountedRef.current || sessionIdRef.current !== originId) return;
          replaceSessionRoute(originId, nextSessionId);
        },
        { expectClose: opts?.expectClose },
      );
      if (!settled) {
        pendingRouteCancelRef.current = cancel;
      }
    },
    [cancelPendingRoute],
  );

  const openIsolateSheet = useCallback((): void => {
    onCloseTitleMenu();
    setIsolateSheetOpen(true);
  }, [onCloseTitleMenu]);

  const onBranchSuccess = useCallback(
    (res: RemoteWorktreeBranchResult): void => {
      const originId = sessionIdRef.current;
      setIsolateSheetOpen(false);
      useRemoteStore.getState().upsertSession(res.session);
      haptics.notification('success');
      const branch = res.session.worktreeBranch ?? '';
      const toast = formatIsolateToastMessage(translate('worktreeIsolateSuccess', { branch }), res.warnings);
      showToast(toast.text, toast.hasWarning ? { duration: 5000 } : undefined);
      scheduleRouteAfterDrawerSettled(originId, res.session.id, { expectClose: true });
    },
    [scheduleRouteAfterDrawerSettled, showToast],
  );

  const handleImplementPlanInWorktree = useCallback(
    async (opts?: { messageId?: string; planRequestId?: string }): Promise<void> => {
      const reqSessionId = sessionIdRef.current;
      if (!reqSessionId || planIsolateBusyRef.current) return;
      const actionNonce = ++planActionNonceRef.current;
      planIsolateBusyRef.current = true;
      setPlanIsolateBusy(true);
      haptics.impact('light');
      try {
        const res = await client.call<RemoteWorktreeImplementPlanResult>(
          'worktree.implementPlanInWorktree',
          {
            sessionId: reqSessionId,
            ...(opts?.messageId ? { messageId: opts.messageId } : {}),
            ...(opts?.planRequestId ? { planRequestId: opts.planRequestId } : {}),
          },
          90_000,
        );
        if (!mountedRef.current || planActionNonceRef.current !== actionNonce || sessionIdRef.current !== reqSessionId) return;
        const closingApproval = Boolean(showApprovalRef.current && currentApprovalRef.current);
        onCloseApproval();
        useRemoteStore.getState().upsertSession(res.session);
        const branch = res.session.worktreeBranch ?? '';
        if (res.stage === 'prompt-failed') {
          haptics.notification('warning');
          const toast = formatIsolateToastMessage(
            translate('worktreeIsolatePlanPromptFailed', { branch }),
            res.warnings,
          );
          showToast(toast.text, { duration: 5000 });
        } else {
          haptics.notification('success');
          const toast = formatIsolateToastMessage(translate('worktreeIsolateSuccess', { branch }), res.warnings);
          showToast(toast.text, toast.hasWarning ? { duration: 5000 } : undefined);
        }
        scheduleRouteAfterDrawerSettled(reqSessionId, res.session.id, { expectClose: closingApproval });
      } catch (err) {
        if (!mountedRef.current || planActionNonceRef.current !== actionNonce || sessionIdRef.current !== reqSessionId) return;
        haptics.notification('error');
        const parsed = parseWorktreeIsolateError(err);
        const errSpec = worktreeIsolateSubmitErrorSpec(parsed.kind, parsed.message);
        const detailMsg = errSpec ? translate(errSpec.key, errSpec.params) : parsed.message;
        const residueMsg = parsed.residues?.length
          ? ` ${translate('worktreeIsolateResidueHint', {
              items: parsed.residues.join(translate('punctSemicolon')),
            })}`
          : '';
        showToast(
          `${translate('worktreeIsolateFailed', { msg: detailMsg })}${residueMsg}`,
          parsed.residues?.length ? { duration: 5000 } : undefined,
        );
        if (shouldRecheckAfterIsolateSubmitError(parsed)) {
          triggerPlanUncommittedRecheck(true);
        }
      } finally {
        if (planActionNonceRef.current === actionNonce) {
          planIsolateBusyRef.current = false;
          if (mountedRef.current) setPlanIsolateBusy(false);
        }
      }
    },
    [onCloseApproval, scheduleRouteAfterDrawerSettled, showToast, triggerPlanUncommittedRecheck],
  );

  const implementPlanDocInWorktree = useCallback(
    (msgId: string, planExitRequestId?: string): void => {
      void handleImplementPlanInWorktree({
        messageId: msgId,
        ...(planExitRequestId ? { planRequestId: planExitRequestId } : {}),
      });
    },
    [handleImplementPlanInWorktree],
  );

  const implementApprovalPlanInWorktree = useCallback(
    (requestId: string): void => {
      const approval = currentApprovalRef.current;
      const approvalBody = approval?.requestId === requestId ? approval.body : undefined;
      const matchedMessageId = findApprovalPlanMessageId(messagesRef.current, requestId, approvalBody);
      void handleImplementPlanInWorktree({
        planRequestId: requestId,
        ...(matchedMessageId ? { messageId: matchedMessageId } : {}),
      });
    },
    [handleImplementPlanInWorktree],
  );

  const planWorktreeEligible = Boolean(canIsolate && planPrecheck?.eligible);

  return {
    isolateSheetOpen,
    setIsolateSheetOpen,
    menuPrecheck,
    menuPrecheckLoading,
    planPrecheck,
    planWorktreeEligible,
    planIsolateBusy,
    openIsolateSheet,
    onBranchSuccess,
    handleImplementPlanInWorktree,
    implementPlanDocInWorktree,
    implementApprovalPlanInWorktree,
  };
}
