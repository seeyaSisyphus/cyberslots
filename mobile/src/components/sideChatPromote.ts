/**
 * sideChatPromote — 移动端 SideChatOverlay「转正为正式对话」动作抽离（守 arch-budget-guard）。
 *
 * 模块级持久化 promoting / inflight / opId+fingerprint：
 *  - 跨浮层卸载/重开不丢失在途状态与幂等键，避免重复建出第二份正式对话；
 *  - 绑定分支内容指纹，失败/超时后内容未变则复用 opId，内容变更则轮换新 opId。
 */
import { useSyncExternalStore } from 'react';
import {
  readOnlyDisclosureKeys,
  sessionReadOnlyPolicyView,
  type SessionReadOnlyPolicyView,
} from '@shared/engines/readOnlySpec';
import { hasSubstantiveSidechatMessages, sidechatPromoteFingerprint } from '@shared/sidechatMessages';
import type { SidechatPromoteResult } from '../rpc/protocol';
import { RpcError } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';

const promotingSet = new Set<string>();
const promoteInFlight = new Map<string, { promise: Promise<void> }>();
const promoteOpIds = new Map<string, { opId: string; fingerprint: string }>();
const promotingListeners = new Set<() => void>();

function subscribePromoting(listener: () => void): () => void {
  promotingListeners.add(listener);
  return () => {
    promotingListeners.delete(listener);
  };
}

function notifyPromoting(): void {
  for (const listener of promotingListeners) listener();
}

export function useMobileSidechatPromoting(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribePromoting,
    () => Boolean(sessionId && promotingSet.has(sessionId)),
    () => false,
  );
}

export function clearMobileSidechatPromoteOpId(sessionId: string): void {
  promoteOpIds.delete(sessionId);
}

export function resetMobileSidechatPromoteForTest(): void {
  promotingSet.clear();
  promoteInFlight.clear();
  promoteOpIds.clear();
  notifyPromoting();
}

function nextPromoteOpId(): string {
  return typeof crypto?.randomUUID === 'function'
    ? crypto.randomUUID()
    : `promote-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function canPromoteMobileSidechat(input: {
  effectiveTailLoaded: boolean;
  visibleMessages: ReadonlyArray<{ readonly kind: string; readonly entries?: ReadonlyArray<unknown> }>;
  busy: boolean;
  deleting: boolean;
  promoting: boolean;
  sttActive?: boolean;
  voiceBusy?: boolean;
  connState: string;
}): boolean {
  return (
    input.effectiveTailLoaded &&
    hasSubstantiveSidechatMessages(input.visibleMessages) &&
    !input.busy &&
    !input.deleting &&
    !input.promoting &&
    !input.sttActive &&
    !input.voiceBusy &&
    input.connState === 'ready'
  );
}

export interface MobileSidechatPromoteDeps {
  sessionId: string;
  opGen: number;
  closing: boolean;
  deleting: boolean;
  visibleMessages: ReadonlyArray<{
    readonly kind: string;
    readonly id?: string;
    readonly turnId?: number;
    readonly text?: string;
    readonly streaming?: boolean;
    readonly status?: string;
    readonly entries?: ReadonlyArray<unknown>;
  }>;
  promotingRef: { current: boolean };
  canPromote: boolean;
  isOpAlive: (targetSessionId: string, opGen: number) => boolean;
  toast: (msg: string) => void;
  t: (key: 'sidechatPromoted' | 'sidechatPromoteBusyTip' | 'sidechatPromoteEmptyTip' | 'sidechatPromoteFailed') => string;
  onPromoted?: (newSessionId: string) => void;
  onSucceeded?: () => void;
  /** 返回 true 表示已接管错误提示与关窗（如 4004 删除收敛），跳过默认失败 toast。 */
  onFailed?: (err: unknown) => boolean;
  requestClose: (force?: boolean) => void;
}

function resolvePromoteErrorKey(
  err: unknown,
): 'sidechatPromoteBusyTip' | 'sidechatPromoteEmptyTip' | 'sidechatPromoteFailed' {
  if (!(err instanceof RpcError)) return 'sidechatPromoteFailed';
  const reason =
    err.data && typeof err.data === 'object' && 'reason' in err.data
      ? (err.data as { reason?: unknown }).reason
      : undefined;
  if (reason === 'busy') return 'sidechatPromoteBusyTip';
  if (reason === 'empty-sidechat') return 'sidechatPromoteEmptyTip';
  return 'sidechatPromoteFailed';
}

export function runMobileSidechatPromote(deps: MobileSidechatPromoteDeps): Promise<void> {
  if (!deps.sessionId) return Promise.resolve();
  const targetSessionId = deps.sessionId;
  const inflight = promoteInFlight.get(targetSessionId);
  if (inflight) return inflight.promise;
  if (deps.closing || deps.deleting || deps.promotingRef.current || !deps.canPromote) {
    return Promise.resolve();
  }
  const fingerprint = sidechatPromoteFingerprint(deps.visibleMessages);
  const cached = promoteOpIds.get(targetSessionId);
  let opId: string;
  if (cached && cached.fingerprint === fingerprint) {
    opId = cached.opId;
  } else {
    opId = nextPromoteOpId();
    if (!promoteOpIds.has(targetSessionId) && promoteOpIds.size >= 64) {
      const oldest = promoteOpIds.keys().next().value;
      if (oldest !== undefined) promoteOpIds.delete(oldest);
    }
    promoteOpIds.set(targetSessionId, { opId, fingerprint });
  }
  haptics.impact('light');
  deps.promotingRef.current = true;
  promotingSet.add(targetSessionId);
  notifyPromoting();
  const entry = { promise: Promise.resolve() };
  promoteInFlight.set(targetSessionId, entry);
  entry.promise = (async (): Promise<void> => {
    try {
      const r = await client.call<SidechatPromoteResult>(
        'sidechat.promote',
        { sessionId: targetSessionId, opId },
        120_000,
      );
      if (promoteOpIds.get(targetSessionId)?.opId === opId) {
        promoteOpIds.delete(targetSessionId);
      }
      if (r.session) useRemoteStore.getState().upsertSession(r.session);
      void useRemoteStore.getState().refreshSessions();
      if (!deps.isOpAlive(targetSessionId, deps.opGen)) return;
      deps.onSucceeded?.();
      deps.toast(deps.t('sidechatPromoted'));
      if (deps.onPromoted) deps.onPromoted(r.sessionId);
      else deps.requestClose(true);
    } catch (err) {
      if (!deps.isOpAlive(targetSessionId, deps.opGen)) return;
      if (deps.onFailed?.(err)) return;
      deps.toast(deps.t(resolvePromoteErrorKey(err)));
    } finally {
      if (promoteInFlight.get(targetSessionId) === entry) {
        promoteInFlight.delete(targetSessionId);
        promotingSet.delete(targetSessionId);
        notifyPromoting();
      }
      deps.promotingRef.current = false;
    }
  })();
  return entry.promise;
}

function isSidechatSelfNotFoundError(err: unknown): boolean {
  if (!(err instanceof RpcError) || err.code !== 4004) return false;
  if (err.data && typeof err.data === 'object') {
    const data = err.data as { reason?: unknown; parentId?: unknown };
    if (data.reason === 'parent-not-found' || data.parentId !== undefined) return false;
  }
  return true;
}

export function handleMobileSidechatPromoteFailed(
  refs: MobileSidechatDeleteGuardRefs,
  err: unknown,
): boolean {
  const deleted = refs.pendingDeletedRef.current || isSidechatSelfNotFoundError(err);
  if (!deleted) return false;
  triggerMobileSidechatDeleted(refs, true);
  return true;
}

export interface MobileSidechatDeleteGuardRefs {
  readonly notFoundHandledRef: { current: boolean };
  readonly pendingDeletedRef: { current: boolean };
  readonly promotingRef: { current: boolean };
  readonly closingRef: { current: boolean };
  readonly toastRef: { current: (msg: string) => void };
  readonly requestCloseRef: { current: (force?: boolean) => void };
  readonly deletedText: () => string;
}

function triggerMobileSidechatDeleted(refs: MobileSidechatDeleteGuardRefs, force: boolean): void {
  if (refs.notFoundHandledRef.current) return;
  refs.pendingDeletedRef.current = false;
  refs.notFoundHandledRef.current = true;
  refs.toastRef.current(refs.deletedText());
  refs.requestCloseRef.current(force);
}

export function notifyMobileSidechatDeleted(refs: MobileSidechatDeleteGuardRefs): void {
  if (refs.notFoundHandledRef.current) return;
  if (refs.promotingRef.current) {
    refs.pendingDeletedRef.current = true;
    return;
  }
  triggerMobileSidechatDeleted(refs, false);
}

export function flushMobileSidechatPendingDeleted(refs: MobileSidechatDeleteGuardRefs, promoting: boolean): void {
  if (!promoting && refs.pendingDeletedRef.current && !refs.notFoundHandledRef.current && !refs.closingRef.current) {
    triggerMobileSidechatDeleted(refs, true);
  }
}

export type MobileSidechatReadOnlyI18nKey =
  | 'sidechatReadOnly'
  | 'sidechatReadOnlyToolsDisabled'
  | 'sidechatReadOnlyTipToolsDisabled'
  | 'sidechatReadOnlyTipHard'
  | 'sidechatReadOnlyTipBestEffort'
  | 'sidechatReadOnlyBoundaryPrelock'
  | 'sidechatReadOnlyBoundaryAcpPlan'
  | 'sidechatReadOnlyBoundaryWindows';

/** 解析移动端 Sidechat 只读策略与徽标文案（从 SideChatOverlay 抽离守 arch-budget-guard）。 */
export function resolveMobileSidechatReadOnlyHeader(input: {
  branchPolicy: SessionReadOnlyPolicyView | undefined;
  runtimePolicy: SessionReadOnlyPolicyView | undefined;
  engine: string;
  t: (key: MobileSidechatReadOnlyI18nKey) => string;
}): {
  canMutateMode: boolean;
  readOnlyBadge: { label: string; tip: string; lines: string[] } | undefined;
} {
  const branchPolicy = input.branchPolicy ?? sessionReadOnlyPolicyView({ sidechat: true, engine: input.engine });
  const mergedToolMode = input.runtimePolicy?.toolMode ?? branchPolicy.toolMode;
  const readOnlyPolicy = input.runtimePolicy
    ? {
        ...branchPolicy,
        ...input.runtimePolicy,
        ...(mergedToolMode === undefined ? {} : { toolMode: mergedToolMode }),
      }
    : branchPolicy;
  const canMutateMode = readOnlyPolicy.modeMutable === true;
  if (readOnlyPolicy.accessMode !== 'read-only') {
    return { canMutateMode, readOnlyBadge: undefined };
  }
  const { tone, boundaries } = readOnlyDisclosureKeys(readOnlyPolicy);
  const lines = [
    input.t(
      tone === 'tools-disabled'
        ? 'sidechatReadOnlyTipToolsDisabled'
        : tone === 'hard'
          ? 'sidechatReadOnlyTipHard'
          : 'sidechatReadOnlyTipBestEffort',
    ),
  ];
  if (boundaries.includes('upstream-policy-prelock')) lines.push(input.t('sidechatReadOnlyBoundaryPrelock'));
  if (boundaries.includes('acp-plan-artifacts')) lines.push(input.t('sidechatReadOnlyBoundaryAcpPlan'));
  if (boundaries.includes('windows-partial')) lines.push(input.t('sidechatReadOnlyBoundaryWindows'));
  return {
    canMutateMode,
    readOnlyBadge: {
      label: input.t(tone === 'tools-disabled' ? 'sidechatReadOnlyToolsDisabled' : 'sidechatReadOnly'),
      tip: lines.join('\n'),
      lines,
    },
  };
}
