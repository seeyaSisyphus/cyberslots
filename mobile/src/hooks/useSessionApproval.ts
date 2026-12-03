/**
 * 会话级待审批 / 提问卡状态与自愈对账 hook（SessionPage 与 SideChatOverlay 共享）。
 *
 * - 自动弹出未见过的待审批卡（seen 集合按 `sessionId|requestId` 键控，防跨会话撞 id）；
 * - 当流内存在未作答 `ask_user` / `permission` 但本地 `approvals` 缺失时，延迟 250ms
 *   做一次性 `reconcileApprovals()` 自愈（按缺失集合去重，不循环轮询）；
 * - `openApprovalFor` 命中本地即刻弹卡；本地缺失时主动与宿主 `approval.list` 对账，
 *   追回则立即弹卡，确已处理则 toast 提示并触发 `invalidateMessages` 刷新流内状态。
 *   回调内部读 ref 与模块级 `translate()`，deps 恒稳（契约 315）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { translate } from '../i18n';
import type { PendingApproval, RemoteMessage } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';

const EMPTY_APPROVALS: PendingApproval[] = [];
const SELF_HEAL_DELAY_MS = 250;

function approvalSeenKey(sessionId: string, requestId: string): string {
  return `${sessionId}|${requestId}`;
}

export interface UseSessionApprovalOptions {
  /** 当前会话可见消息列表（用于检测流内未作答提问/审批但本地 approvals 缺失）。 */
  messages?: readonly RemoteMessage[];
  /** 是否跳过流内缺失自愈（例如归档只读视角）。 */
  skipSelfHeal?: boolean;
  /** 审批已失效时额外的 toast 通道（SideChatOverlay 传入局部 toast；缺省走 store.showToast）。 */
  onToast?: (msg: string) => void;
}

export function useSessionApproval(sessionId: string, options: UseSessionApprovalOptions = {}) {
  const { messages, skipSelfHeal = false, onToast } = options;
  const connState = useRemoteStore((s) => s.connState);
  const approvals = useRemoteStore((s) => (Array.isArray(s.approvals) ? s.approvals : EMPTY_APPROVALS));
  const sessionApprovals = useMemo(
    () =>
      sessionId
        ? approvals.filter((a) => a.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt)
        : EMPTY_APPROVALS,
    [approvals, sessionId],
  );
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const currentApproval = sessionApprovals.find((a) => a.requestId === approvalId) ?? sessionApprovals[0];
  const [showApproval, setShowApproval] = useState(false);

  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const sessionIdRef = useRef(sessionId);
  const sessionApprovalsRef = useRef(sessionApprovals);
  const onToastRef = useRef(onToast);
  sessionIdRef.current = sessionId;
  sessionApprovalsRef.current = sessionApprovals;
  onToastRef.current = onToast;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const head = sessionApprovals[0];
    if (!head) return;
    const key = approvalSeenKey(head.sessionId, head.requestId);
    if (seenApprovalIdsRef.current.has(key)) return;
    seenApprovalIdsRef.current.add(key);
    setApprovalId(head.requestId);
    setShowApproval(true);
  }, [sessionApprovals]);

  const missingApprovalKey = useMemo(() => {
    if (!sessionId || skipSelfHeal || connState !== 'ready' || !messages || messages.length === 0) return '';
    const have = new Set(sessionApprovals.map((a) => a.requestId));
    const missing: string[] = [];
    for (const m of messages) {
      if ((m.kind === 'ask_user' || m.kind === 'permission') && m.answeredOptionId === undefined) {
        if (!have.has(m.requestId)) missing.push(m.requestId);
      }
    }
    return missing.length > 0 ? `${sessionId}:${missing.join(',')}` : '';
  }, [sessionId, skipSelfHeal, connState, messages, sessionApprovals]);

  const reconciledMissingKeyRef = useRef('');
  useEffect(() => {
    if (!missingApprovalKey) {
      reconciledMissingKeyRef.current = '';
      return;
    }
    if (reconciledMissingKeyRef.current === missingApprovalKey) return;
    const timer = window.setTimeout(() => {
      reconciledMissingKeyRef.current = missingApprovalKey;
      void useRemoteStore.getState().reconcileApprovals();
    }, SELF_HEAL_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [missingApprovalKey]);

  const openApprovalFor = useCallback((requestId?: string): void => {
    const targetSessionId = sessionIdRef.current;
    if (!targetSessionId) return;
    const list = sessionApprovalsRef.current;
    const hit = requestId ? list.find((a) => a.requestId === requestId) : list[0];
    if (hit) {
      setApprovalId(hit.requestId);
      setShowApproval(true);
      return;
    }
    void (async () => {
      const reconciled = await useRemoteStore.getState().reconcileApprovals();
      if (!mountedRef.current || sessionIdRef.current !== targetSessionId) return;
      const source = reconciled ?? useRemoteStore.getState().approvals;
      const sessionList = (Array.isArray(source) ? source : [])
        .filter((a) => a.sessionId === targetSessionId)
        .sort((a, b) => a.createdAt - b.createdAt);
      const fresh = requestId ? sessionList.find((a) => a.requestId === requestId) : sessionList[0];
      if (fresh) {
        seenApprovalIdsRef.current.add(approvalSeenKey(fresh.sessionId, fresh.requestId));
        setApprovalId(fresh.requestId);
        setShowApproval(true);
        return;
      }
      if (reconciled === null) return;
      const msg = translate('approvalGone');
      if (onToastRef.current) onToastRef.current(msg);
      else useRemoteStore.getState().showToast(msg);
      useRemoteStore.getState().invalidateMessages(targetSessionId);
    })();
  }, []);

  const respondApproval = useCallback(
    (optionId: string | string[] | null, note?: string): Promise<unknown> => {
      const req = sessionApprovals.find((a) => a.requestId === approvalId) ?? sessionApprovals[0];
      if (!req) return Promise.resolve();
      return client.call('approval.respond', {
        sessionId: req.sessionId,
        requestId: req.requestId,
        optionId,
        note,
      });
    },
    [sessionApprovals, approvalId],
  );

  const resetApprovalUI = useCallback((): void => {
    setShowApproval(false);
    setApprovalId(null);
  }, []);

  return {
    sessionApprovals,
    approvalId,
    setApprovalId,
    currentApproval,
    showApproval,
    setShowApproval,
    openApprovalFor,
    respondApproval,
    resetApprovalUI,
  };
}
