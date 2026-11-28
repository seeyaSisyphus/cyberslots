/**
 * useWorktreeIsolateController — 「在隔离 Worktree 中继续」弹窗/抽屉的双端无头状态机。
 *
 * 仅依赖 `react` 与 `@shared/*`（遵守 check-reuse R7-P：不触碰 store / window / RPC / i18n hook）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  validateWorktreeBranchName,
  type WorktreeBranchNameErrorCode,
  type WorktreeBranchNameValidation,
} from '@shared/worktreeBranchName';
import {
  parseWorktreeIsolateError,
  type WorktreeIsolatePrecheck,
} from '@shared/worktreeIsolate';

export interface UseWorktreeIsolateControllerOptions<TResult> {
  readonly open: boolean;
  readonly sessionId: string | null | undefined;
  readonly initialPrecheck?: WorktreeIsolatePrecheck | null;
  readonly loadPrecheck: (sessionId: string) => Promise<WorktreeIsolatePrecheck>;
  readonly submitBranch: (req: { sessionId: string; branchName?: string }) => Promise<TResult>;
  readonly onSuccess?: (result: TResult) => void;
  readonly onError?: (err: unknown) => void;
}

export type WorktreeIsolateBranchFieldError =
  | { readonly kind: 'validation'; readonly code: WorktreeBranchNameErrorCode }
  | { readonly kind: 'exists'; readonly branch: string }
  | { readonly kind: 'invalid'; readonly message: string };

type ServerBranchError = Extract<WorktreeIsolateBranchFieldError, { kind: 'exists' | 'invalid' }>;

export function useWorktreeIsolateController<TResult>({
  open,
  sessionId,
  initialPrecheck,
  loadPrecheck,
  submitBranch,
  onSuccess,
  onError,
}: UseWorktreeIsolateControllerOptions<TResult>) {
  const [precheck, setPrecheck] = useState<WorktreeIsolatePrecheck | null>(initialPrecheck ?? null);
  const [loadingPrecheck, setLoadingPrecheck] = useState(false);
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [branchName, setBranchNameState] = useState('');
  const [serverBranchError, setServerBranchError] = useState<ServerBranchError | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const initialPrecheckRef = useRef(initialPrecheck);
  initialPrecheckRef.current = initialPrecheck;

  const precheckRef = useRef<WorktreeIsolatePrecheck | null>(precheck);
  const branchNameRef = useRef(branchName);
  const loadingPrecheckRef = useRef(loadingPrecheck);
  const submittingRef = useRef(submitting);

  const precheckNonceRef = useRef(0);
  const submitNonceRef = useRef(0);

  const cbRef = useRef({ loadPrecheck, submitBranch, onSuccess, onError });
  cbRef.current = { loadPrecheck, submitBranch, onSuccess, onError };

  const runLoadPrecheck = useCallback((sid: string): void => {
    const nonce = ++precheckNonceRef.current;
    loadingPrecheckRef.current = true;
    setLoadingPrecheck(true);
    setPrecheckError(null);

    Promise.resolve()
      .then(() => cbRef.current.loadPrecheck(sid))
      .then(
        (res) => {
          if (
            !mountedRef.current ||
            !openRef.current ||
            sessionIdRef.current !== sid ||
            precheckNonceRef.current !== nonce
          ) {
            return;
          }
          precheckRef.current = res;
          setPrecheck(res);
          setPrecheckError(null);
        },
        (err) => {
          if (
            !mountedRef.current ||
            !openRef.current ||
            sessionIdRef.current !== sid ||
            precheckNonceRef.current !== nonce
          ) {
            return;
          }
          precheckRef.current = null;
          setPrecheck(null);
          setPrecheckError(parseWorktreeIsolateError(err).message);
        },
      )
      .finally(() => {
        if (mountedRef.current && precheckNonceRef.current === nonce) {
          loadingPrecheckRef.current = false;
          setLoadingPrecheck(false);
        }
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      precheckNonceRef.current += 1;
      submitNonceRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open || !sessionId) {
      precheckNonceRef.current += 1;
      submitNonceRef.current += 1;
      loadingPrecheckRef.current = false;
      submittingRef.current = false;
      setLoadingPrecheck(false);
      setSubmitting(false);
      if (open && !sessionId) {
        precheckRef.current = null;
        setPrecheck(null);
        setPrecheckError(null);
        branchNameRef.current = '';
        setBranchNameState('');
        setServerBranchError(null);
        setSubmitError(null);
      }
      return;
    }

    const seed = initialPrecheckRef.current ?? null;
    precheckRef.current = seed;
    setPrecheck(seed);
    branchNameRef.current = '';
    setBranchNameState('');
    setServerBranchError(null);
    setSubmitError(null);
    submittingRef.current = false;
    setSubmitting(false);
    runLoadPrecheck(sessionId);

    return () => {
      precheckNonceRef.current += 1;
      submitNonceRef.current += 1;
    };
  }, [open, sessionId, runLoadPrecheck]);

  const setBranchName = useCallback((value: string): void => {
    branchNameRef.current = value;
    setBranchNameState(value);
    setServerBranchError(null);
    setSubmitError(null);
  }, []);

  const reloadPrecheck = useCallback((): void => {
    if (submittingRef.current) return;
    const sid = sessionIdRef.current;
    if (!openRef.current || !sid) return;
    runLoadPrecheck(sid);
  }, [runLoadPrecheck]);

  const branchValidation: WorktreeBranchNameValidation = useMemo(
    () => validateWorktreeBranchName(branchName),
    [branchName],
  );

  const branchFieldError: WorktreeIsolateBranchFieldError | null = useMemo(() => {
    if (!branchValidation.ok) {
      return { kind: 'validation', code: branchValidation.code };
    }
    return serverBranchError;
  }, [branchValidation, serverBranchError]);

  const canSubmit = !submitting && !loadingPrecheck && precheck?.eligible === true && branchValidation.ok;

  const submit = useCallback(async (): Promise<TResult | null> => {
    const sid = sessionIdRef.current;
    if (!openRef.current || !sid) return null;
    if (submittingRef.current || loadingPrecheckRef.current) return null;
    if (precheckRef.current?.eligible !== true) return null;
    const validation = validateWorktreeBranchName(branchNameRef.current);
    if (!validation.ok) return null;

    const nonce = ++submitNonceRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setServerBranchError(null);
    setSubmitError(null);

    try {
      const req: { sessionId: string; branchName?: string } = validation.normalized
        ? { sessionId: sid, branchName: validation.normalized }
        : { sessionId: sid };
      const result = await cbRef.current.submitBranch(req);
      if (
        !mountedRef.current ||
        !openRef.current ||
        sessionIdRef.current !== sid ||
        submitNonceRef.current !== nonce
      ) {
        return null;
      }
      cbRef.current.onSuccess?.(result);
      return result;
    } catch (err) {
      if (
        !mountedRef.current ||
        !openRef.current ||
        sessionIdRef.current !== sid ||
        submitNonceRef.current !== nonce
      ) {
        return null;
      }
      const parsed = parseWorktreeIsolateError(err);
      if (parsed.kind === 'branch-exists') {
        setServerBranchError({
          kind: 'exists',
          branch: parsed.branch ?? validation.normalized,
        });
      } else if (parsed.kind === 'invalid-branch') {
        setServerBranchError({
          kind: 'invalid',
          message: parsed.message,
        });
      } else {
        setSubmitError(parsed.message);
      }
      cbRef.current.onError?.(err);
      return null;
    } finally {
      if (mountedRef.current && submitNonceRef.current === nonce) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, []);

  return {
    precheck,
    loadingPrecheck,
    precheckError,
    branchName,
    setBranchName,
    branchValidation,
    branchFieldError,
    submitError,
    submitting,
    canSubmit,
    submit,
    reloadPrecheck,
  };
}
