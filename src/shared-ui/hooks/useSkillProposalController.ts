/**
 * useSkillProposalController — 跨端技能提案审核卡的无头状态机与文案映射。
 *
 * 统一桌面 `SkillProposalCard` 与手机 `SkillProposalCard` 的：
 *  - 状态查询轮询（挂载 / 完成 / 重查 / 聚焦节流 + `statusSeq` 竞态隔离）
 *  - improvement 两击 4s 确认门控（`armed` / `armTimer`）
 *  - 目标多选与保存结果/冲突/不支持映射（统一把 `'manager-off'` 与
 *    `'skill-manager-off'` 映射到 `managerOff`，修复跨端不一致）
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import { isToolCallActive } from '@shared/toolCallActivity';
import type {
  SkillProposalItemStatus,
  SkillProposalSaveRequest,
  SkillProposalSaveResult,
  SkillProposalStatusRequest,
  SkillProposalStatusResult,
  SkillProposalTargetInfo,
} from '@shared/ipc';
import type {
  RemoteSkillProposalItemStatus,
  RemoteSkillProposalSaveResult,
  RemoteSkillProposalStatusResult,
  RemoteSkillProposalTargetInfo,
} from '@shared/remote';
import type { SkillTargetId } from '@shared/types';

export type SkillProposalTargetInfoAny = SkillProposalTargetInfo | RemoteSkillProposalTargetInfo;
export type SkillProposalItemStatusAny = SkillProposalItemStatus | RemoteSkillProposalItemStatus;
export type SkillProposalStatusResponse = SkillProposalStatusResult | RemoteSkillProposalStatusResult;
export type SkillProposalSaveResponse = SkillProposalSaveResult | RemoteSkillProposalSaveResult;

export const SKILL_PROPOSAL_ARM_TIMEOUT_MS = 4000;
export const SKILL_PROPOSAL_DEFAULT_TARGETS: SkillTargetId[] = ['claude'];

export interface SkillProposalBaseItem {
  readonly name: string;
  readonly kind: 'new' | 'improvement';
  readonly target?: string;
}

export type SkillProposalUiState =
  | { kind: 'loading' }
  | { kind: 'unknown' }
  | { kind: 'unavailable' }
  | { kind: 'status'; status: SkillProposalItemStatusAny };

export interface SkillProposalLabels {
  readonly scopeManaged: string;
  readonly scopeProject: string;
  readonly scopeGlobal: string;
  readonly saveFailed: (msg: string) => string;
  readonly conflictName: string;
  readonly managerOff: string;
  readonly staleTarget: string;
  readonly notWritable: string;
  readonly readOnly: string;
  readonly notCompleted: string;
  readonly checking: string;
  readonly statusUnavailable: string;
  readonly stateUnknown: string;
  readonly stateUnknownChip: string;
  readonly saved: string;
  readonly savedTo: (path: string) => string;
  readonly driftWarning: string;
  readonly managedProjection: string;
  readonly notFound: string;
  readonly targetMissing: string;
  readonly invalidProposal: string;
  readonly failed: string;
  readonly saving: string;
  readonly save: string;
  readonly confirmOverwrite: (name: string) => string;
  readonly saveAgain: (name: string) => string;
  readonly overwrite: (name: string) => string;
  readonly stateConflict: string;
  readonly stateReady: string;
  readonly stateChecking: string;
  readonly stateUnsupported: string;
}

export function formatSkillProposalTarget(
  labels: Pick<SkillProposalLabels, 'scopeManaged' | 'scopeProject' | 'scopeGlobal'>,
  target: SkillProposalTargetInfoAny | undefined,
): string {
  if (!target) return '';
  if (target.kind === 'managed') return `${labels.scopeManaged} · ${target.name}`;
  const scope = target.scope === 'project' ? labels.scopeProject : labels.scopeGlobal;
  return `${scope} · ${target.name}`;
}

export function formatSkillProposalFailure(
  labels: Pick<
    SkillProposalLabels,
    'saveFailed' | 'conflictName' | 'managerOff' | 'staleTarget' | 'notWritable'
  >,
  res: SkillProposalSaveResponse | undefined,
): string {
  if (!res) return labels.saveFailed('no response');
  const code = res.ok ? undefined : res.code;
  if (code === 'conflict-name') return labels.conflictName;
  if (code === 'manager-off' || code === 'skill-manager-off') return labels.managerOff;
  if (code === 'stale-target') return labels.staleTarget;
  if (code === 'not-writable') return labels.notWritable;
  const failedTargets = (res.ok ? [] : (res.targets ?? []))
    .filter((r) => r.status === 'conflict' || r.status === 'error')
    .map((r) => (r.status === 'conflict' ? `${r.target}: conflict ${r.path}` : `${r.target}: ${r.error}`))
    .join(' · ');
  const base = labels.saveFailed(res.ok ? 'unknown' : res.error);
  return failedTargets ? `${base} · ${failedTargets}` : base;
}

function conflictHintText(
  labels: SkillProposalLabels,
  code: string,
  fallback: string,
): string {
  switch (code) {
    case 'conflict-name':
      return labels.conflictName;
    case 'managed-projection':
      return labels.managedProjection;
    case 'not-writable':
      return labels.notWritable;
    case 'not-found':
      return labels.notFound;
    case 'target-missing':
      return labels.targetMissing;
    case 'invalid-proposal':
      return labels.invalidProposal;
    default:
      return fallback;
  }
}

export interface UseSkillProposalControllerOptions<TItem extends SkillProposalBaseItem> {
  readonly items: readonly TItem[];
  readonly sessionId: string;
  readonly messageId: string;
  readonly msgStatus: string;
  readonly fallbackSettled?: boolean;
  readonly readOnly: boolean;
  readonly hasSession?: boolean;
  readonly labels: SkillProposalLabels;
  readonly fetchStatus?: (req: SkillProposalStatusRequest) => Promise<SkillProposalStatusResponse | undefined>;
  readonly saveProposal?: (req: SkillProposalSaveRequest) => Promise<SkillProposalSaveResponse | undefined>;
  readonly defaultTargets?: SkillTargetId[];
  readonly onArm?: () => void;
  readonly onSaveConfirm?: () => void;
  readonly onSaveSuccess?: (message: string) => void;
  readonly onSaveError?: (message: string) => void;
}

export function useSkillProposalController<TItem extends SkillProposalBaseItem>({
  items,
  sessionId,
  messageId,
  msgStatus,
  fallbackSettled,
  readOnly,
  hasSession = Boolean(sessionId),
  labels,
  fetchStatus,
  saveProposal,
  defaultTargets = SKILL_PROPOSAL_DEFAULT_TARGETS,
  onArm,
  onSaveConfirm,
  onSaveSuccess,
  onSaveError,
}: UseSkillProposalControllerOptions<TItem>) {
  const [open, setOpen] = useState(true);
  const [detail, setDetail] = useState<number | null>(null);
  const [tab, setTab] = useState<'preview' | 'source'>('preview');
  const [targets, setTargets] = useState<SkillTargetId[]>(defaultTargets);
  const [armed, setArmed] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [statuses, setStatuses] = useState<Map<number, SkillProposalUiState>>(() => new Map());
  const [rechecking, setRechecking] = useState(false);
  const [recheckToken, setRecheckToken] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const armTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const recheckTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const statusSeq = useRef(0);
  const mounted = useRef(true);
  const busyRef = useRef<number | null>(null);
  const lastScopeRef = useRef(`${sessionId}\0${messageId}`);
  const lastDetail = useRef<number | null>(null);
  if (detail !== null) lastDetail.current = detail;
  const cbRef = useRef({ fetchStatus, saveProposal, labels, onArm, onSaveConfirm, onSaveSuccess, onSaveError });
  cbRef.current = { fetchStatus, saveProposal, labels, onArm, onSaveConfirm, onSaveSuccess, onSaveError };

  const active = isToolCallActive({ status: msgStatus, bgFallbackSettled: fallbackSettled });
  const failed = msgStatus === 'failed';
  const canceled = msgStatus === 'canceled';

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      statusSeq.current += 1;
      clearTimeout(armTimer.current);
      clearTimeout(recheckTimer.current);
    };
  }, []);

  const scheduleRecheck = (): void => {
    if (!mounted.current) return;
    clearTimeout(recheckTimer.current);
    recheckTimer.current = setTimeout(() => {
      if (mounted.current) setRecheckToken((v) => v + 1);
    }, 300);
  };

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    clearTimeout(armTimer.current);
    setArmed(null);
  }, [msgStatus, recheckToken]);

  useEffect(() => {
    const seq = ++statusSeq.current;
    const scope = `${sessionId}\0${messageId}`;
    const scopeChanged = lastScopeRef.current !== scope;
    lastScopeRef.current = scope;
    if (busyRef.current !== null) return;
    setRechecking(false);
    if (items.length === 0) {
      setStatuses(new Map());
      return;
    }
    if (readOnly) {
      setStatuses(
        new Map(
          items.map((_, index) => [
            index,
            {
              kind: 'status',
              status: { index, state: 'unsupported', reason: 'race-lane', message: cbRef.current.labels.readOnly },
            } satisfies SkillProposalUiState,
          ]),
        ),
      );
      return;
    }
    if (!hasSession) {
      setStatuses(new Map(items.map((_, index) => [index, { kind: 'unavailable' } satisfies SkillProposalUiState])));
      return;
    }
    if (msgStatus !== 'completed') {
      setStatuses(
        new Map(
          items.map((_, index) => [
            index,
            {
              kind: 'status',
              status: { index, state: 'unsupported', reason: 'not-completed', message: cbRef.current.labels.notCompleted },
            } satisfies SkillProposalUiState,
          ]),
        ),
      );
      return;
    }
    const fetchFn = cbRef.current.fetchStatus;
    if (!fetchFn) {
      setStatuses(new Map(items.map((_, index) => [index, { kind: 'unavailable' } satisfies SkillProposalUiState])));
      return;
    }
    setStatuses((prev) => {
      const next = scopeChanged ? new Map<number, SkillProposalUiState>() : new Map(prev);
      for (let index = 0; index < items.length; index++) {
        if (!next.has(index)) next.set(index, { kind: 'loading' });
      }
      return next;
    });
    setRechecking(true);
    void (async () => {
      try {
        const res = await fetchFn({
          sessionId,
          messageId,
          indexes: items.map((_, index) => index),
        });
        if (seq !== statusSeq.current) return;
        if (!res || res.ok !== true) {
          setStatuses(new Map(items.map((_, index) => [index, { kind: 'unknown' } satisfies SkillProposalUiState])));
          return;
        }
        const next = new Map<number, SkillProposalUiState>();
        for (const item of res.items) next.set(item.index, { kind: 'status', status: item });
        for (let index = 0; index < items.length; index++) {
          if (!next.has(index)) next.set(index, { kind: 'unknown' });
        }
        setStatuses(next);
      } catch {
        if (seq === statusSeq.current) {
          setStatuses(new Map(items.map((_, index) => [index, { kind: 'unknown' } satisfies SkillProposalUiState])));
        }
      } finally {
        if (seq === statusSeq.current) setRechecking(false);
      }
    })();
  }, [sessionId, messageId, msgStatus, items.length, recheckToken, readOnly, hasSession, fetchStatus]);

  const recheck = useCallback((): void => {
    setRecheckToken((v) => v + 1);
  }, []);

  const scheduleFocusRecheck = useCallback((): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = (): void => {
      if (busyRef.current !== null) return;
      clearTimeout(timer);
      timer = setTimeout(() => setRecheckToken((v) => v + 1), 500);
    };
    bump();
    return () => clearTimeout(timer);
  }, []);

  const uiStateOf = useCallback(
    (index: number): SkillProposalUiState => statuses.get(index) ?? { kind: 'loading' },
    [statuses],
  );

  const statusOf = useCallback(
    (index: number): SkillProposalItemStatusAny | undefined => {
      const state = uiStateOf(index);
      return state.kind === 'status' ? state.status : undefined;
    },
    [uiStateOf],
  );

  const canSaveItem = useCallback(
    (index: number): boolean => {
      if (readOnly || !hasSession || msgStatus !== 'completed' || !saveProposal || busy !== null || rechecking) {
        return false;
      }
      const state = statusOf(index);
      if (!state) return false;
      if (state.state === 'drifted') return items[index]?.kind === 'improvement';
      return state.state === 'ready';
    },
    [readOnly, hasSession, msgStatus, saveProposal, busy, rechecking, statusOf, items],
  );

  const toggleTarget = useCallback((target: SkillTargetId): void => {
    setTargets((prev) => {
      if (prev.includes(target)) {
        return prev.length > 1 ? prev.filter((x) => x !== target) : prev;
      }
      return SKILL_TARGET_IDS.filter((x) => x === target || prev.includes(x));
    });
  }, []);

  const doSave = async (
    index: number,
    saveFn: (req: SkillProposalSaveRequest) => Promise<SkillProposalSaveResponse | undefined>,
    status: Extract<SkillProposalItemStatusAny, { state: 'ready' | 'drifted' }>,
    expectedHash: string | undefined,
  ): Promise<void> => {
    setBusy(index);
    statusSeq.current += 1;
    setError(null);
    try {
      const res = await saveFn({
        sessionId,
        messageId,
        index,
        targets,
        ...(expectedHash ? { expectedHash } : {}),
      });
      if (res?.ok === true) {
        const target: SkillProposalTargetInfoAny = res.inPlace
          ? {
              kind: 'discovered',
              name: res.inPlace.name,
              scope: res.inPlace.scope,
              engine: res.inPlace.engine,
              path: res.inPlace.path,
            }
          : status.target;
        setStatuses((prev) =>
          new Map(prev).set(index, {
            kind: 'status',
            status: {
              index,
              state: 'saved',
              target,
              currentHash: status.currentHash,
              savedAt: Date.now(),
            },
          }),
        );
        onSaveSuccess?.(labels.saved);
        scheduleRecheck();
        return;
      }
      const message = formatSkillProposalFailure(labels, res);
      setError(message);
      onSaveError?.(message);
      setStatuses((prev) => new Map(prev).set(index, { kind: 'unknown' }));
      scheduleRecheck();
    } catch (e) {
      const message = labels.saveFailed(e instanceof Error ? e.message : String(e));
      setError(message);
      onSaveError?.(message);
      setStatuses((prev) => new Map(prev).set(index, { kind: 'unknown' }));
      scheduleRecheck();
    } finally {
      setBusy(null);
    }
  };

  const onSaveClick = (index: number): void => {
    const proposal = items[index];
    const status = statusOf(index);
    if (!proposal || !status || !saveProposal) return;
    if (status.state !== 'ready' && status.state !== 'drifted') return;
    if (!canSaveItem(index)) return;
    if (proposal.kind === 'improvement' && armed !== index) {
      clearTimeout(armTimer.current);
      setArmed(index);
      onArm?.();
      armTimer.current = setTimeout(
        () => setArmed((a) => (a === index ? null : a)),
        SKILL_PROPOSAL_ARM_TIMEOUT_MS,
      );
      return;
    }
    clearTimeout(armTimer.current);
    setArmed(null);
    onSaveConfirm?.();
    const expectedHash = proposal.kind === 'improvement' ? status.currentHash : undefined;
    void doSave(index, saveProposal, status, expectedHash);
  };

  const saveLabel = (proposal: SkillProposalBaseItem, index: number): string => {
    if (busy === index) return labels.saving;
    const state = statusOf(index);
    if (!state) return labels.save;
    if (state.state === 'saved') return labels.saved;
    if (state.state === 'drifted') {
      const name = proposal.target ?? proposal.name;
      return armed === index ? labels.confirmOverwrite(name) : labels.saveAgain(name);
    }
    if (state.state === 'ready' && proposal.kind === 'improvement') {
      const name = proposal.target ?? proposal.name;
      return armed === index ? labels.confirmOverwrite(name) : labels.overwrite(name);
    }
    return labels.save;
  };

  const statusHint = (index: number): { text: string; tone: 'muted' | 'warn' | 'err' } | null => {
    const state = uiStateOf(index);
    if (state.kind === 'loading') return { text: labels.checking, tone: 'muted' };
    if (state.kind === 'unavailable') return { text: labels.statusUnavailable, tone: 'muted' };
    if (state.kind === 'unknown') return { text: labels.stateUnknown, tone: 'muted' };
    const status = state.status;
    if (status.state === 'saved') {
      return { text: labels.savedTo(formatSkillProposalTarget(labels, status.target)), tone: 'muted' };
    }
    if (status.state === 'drifted') return { text: labels.driftWarning, tone: 'warn' };
    if (status.state === 'conflict') {
      return { text: conflictHintText(labels, status.code, status.message), tone: 'err' };
    }
    if (status.state === 'unsupported') {
      const reason = status.reason as string;
      const text =
        reason === 'race-lane'
          ? labels.readOnly
          : reason === 'manager-off' || reason === 'skill-manager-off'
            ? labels.managerOff
            : reason === 'not-completed'
              ? labels.notCompleted
              : reason === 'tool-failed'
                ? labels.failed
                : reason === 'invalid-proposal'
                  ? labels.invalidProposal
                  : status.message;
      return { text, tone: 'muted' };
    }
    return { text: labels.stateUnknown, tone: 'muted' };
  };

  const headerChip = ((): { text: string; tone: 'ok' | 'warn' | 'muted' } | null => {
    if (items.length === 0 || active || failed || canceled || readOnly) return null;
    const states = items.map((_, index) => uiStateOf(index));
    if (states.every((state) => state.kind === 'status' && state.status.state === 'saved')) {
      return { text: labels.saved, tone: 'ok' };
    }
    if (
      states.some(
        (state) =>
          state.kind === 'status' && (state.status.state === 'conflict' || state.status.state === 'drifted'),
      )
    ) {
      return { text: labels.stateConflict, tone: 'warn' };
    }
    if (states.some((state) => state.kind === 'status' && state.status.state === 'ready')) {
      return { text: labels.stateReady, tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'loading')) {
      return { text: labels.stateChecking, tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'unknown')) {
      return { text: labels.stateUnknownChip, tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'unavailable')) {
      return { text: labels.statusUnavailable, tone: 'muted' };
    }
    if (states.some((state) => state.kind === 'status' && state.status.state === 'unsupported')) {
      return { text: labels.stateUnsupported, tone: 'muted' };
    }
    return { text: labels.stateUnknownChip, tone: 'muted' };
  })();

  return {
    open,
    setOpen,
    detail,
    setDetail,
    lastDetail,
    tab,
    setTab,
    targets,
    setTargets,
    armed,
    busy,
    statuses,
    rechecking,
    error,
    setError,
    active,
    failed,
    canceled,
    recheck,
    scheduleFocusRecheck,
    uiStateOf,
    statusOf,
    canSaveItem,
    toggleTarget,
    onSaveClick,
    saveLabel,
    statusHint,
    headerChip,
  };
}
