/**
 * 普通会话派生隔离 Worktree 契约、错误分类与文案键映射（双端 + 主进程共享，零平台依赖）。
 */

import type { ShadowRefusal } from './domain/worktree';
import type { WorktreeIsolateI18nKey } from './i18n/worktreeIsolate';
import { stripIpcError } from './ipcError';
import type { WorktreeBranchNameErrorCode } from './worktreeBranchName';

export type WorktreeIsolateIneligibleReason =
  | 'not-eligible'
  | 'archived'
  | 'busy'
  | 'multi-root-unverifiable'
  | 'not-git'
  | 'shadow-unavailable'
  | 'has-changes';

export interface WorktreeIsolatePrecheck {
  eligible: boolean;
  reason?: WorktreeIsolateIneligibleReason;
  changedCount: number;
  /** 本会话记录到的工作区/仓库之外的文件改动数（不阻断转入隔离区，仅供提示）。 */
  externalChangedCount?: number;
  nonGitFolders: string[];
  shadowRefusal?: ShadowRefusal;
  baseBranches: string[];
  sourceDirtyCount: number;
  rehomeTrimsContext?: boolean;
}

export type WorktreeIsolateSubmitErrorKind = 'branch-exists' | 'invalid-branch' | 'generic';

export interface ParsedWorktreeIsolateError {
  readonly kind: WorktreeIsolateSubmitErrorKind;
  readonly message: string;
  readonly branch?: string;
}

const INELIGIBLE_REASON_KEYS: Record<WorktreeIsolateIneligibleReason, WorktreeIsolateI18nKey> = {
  'not-eligible': 'worktreeIsolateReasonNotEligible',
  archived: 'worktreeIsolateReasonArchived',
  busy: 'worktreeIsolateReasonBusy',
  'multi-root-unverifiable': 'worktreeIsolateReasonMultiRoot',
  'not-git': 'worktreeIsolateReasonNotGit',
  'shadow-unavailable': 'worktreeIsolateReasonShadowUnavailable',
  'has-changes': 'worktreeIsolateReasonHasChanges',
};

const BRANCH_ERROR_KEYS: Record<WorktreeBranchNameErrorCode, WorktreeIsolateI18nKey> = {
  whitespace: 'worktreeIsolateBranchErrWhitespace',
  'control-char': 'worktreeIsolateBranchErrControl',
  'invalid-char': 'worktreeIsolateBranchErrChar',
  'leading-dot': 'worktreeIsolateBranchErrLeadingDot',
  'leading-dash': 'worktreeIsolateBranchErrLeadingDash',
  'leading-slash': 'worktreeIsolateBranchErrLeadingSlash',
  'trailing-slash': 'worktreeIsolateBranchErrTrailingSlash',
  'trailing-dot': 'worktreeIsolateBranchErrTrailingDot',
  'trailing-lock': 'worktreeIsolateBranchErrTrailingLock',
  'double-dot': 'worktreeIsolateBranchErrDoubleDot',
  'double-slash': 'worktreeIsolateBranchErrDoubleSlash',
  'at-brace': 'worktreeIsolateBranchErrAtBrace',
  'slash-dot': 'worktreeIsolateBranchErrSlashDot',
  'bare-at': 'worktreeIsolateBranchErrBareAt',
  'too-long': 'worktreeIsolateBranchErrTooLong',
};

/** 将预检拒绝原因映射为共享 i18n 键（undefined / 未知值安全兜底）。 */
export function worktreeIsolateIneligibleMessageKey(
  reason: WorktreeIsolateIneligibleReason | undefined,
): WorktreeIsolateI18nKey {
  if (reason && Object.hasOwn(INELIGIBLE_REASON_KEYS, reason)) {
    return INELIGIBLE_REASON_KEYS[reason];
  }
  return 'worktreeIsolateReasonNotEligible';
}

/** 将分支名校验错误码映射为共享 i18n 键。 */
export function worktreeBranchNameErrorKey(code: WorktreeBranchNameErrorCode): WorktreeIsolateI18nKey {
  return BRANCH_ERROR_KEYS[code];
}

/** 判定字符串是否为已知的分支名校验错误码（类型守卫，双端单一真源）。 */
export function isWorktreeBranchNameErrorCode(code: string): code is WorktreeBranchNameErrorCode {
  return Object.hasOwn(BRANCH_ERROR_KEYS, code);
}

function extractErrorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  if (typeof err === 'string') return err;
  if (err === null || err === undefined) return '';
  return String(err);
}

function stripErrorPrefixes(raw: string): string {
  let text = stripIpcError(raw);
  for (;;) {
    const next = text.replace(/^Error:\s*/i, '').trim();
    if (!next || next === text) break;
    text = next;
  }
  return text;
}

/**
 * 解析隔离创建请求的错误（剥离 Electron IPC / Error: 前缀，识别机器错误码）。
 */
export function parseWorktreeIsolateError(err: unknown): ParsedWorktreeIsolateError {
  const cleaned = stripErrorPrefixes(extractErrorText(err));

  const existsMatch = /^WORKTREE_BRANCH_EXISTS:\s*([\s\S]*)$/.exec(cleaned);
  if (existsMatch) {
    const branch = existsMatch[1]?.trim() || undefined;
    return {
      kind: 'branch-exists',
      message: cleaned,
      ...(branch !== undefined ? { branch } : {}),
    };
  }

  const invalidMatch = /^WORKTREE_INVALID_BRANCH:\s*([\s\S]*)$/.exec(cleaned);
  if (invalidMatch) {
    const detail = invalidMatch[1]?.trim() || cleaned;
    return {
      kind: 'invalid-branch',
      message: detail,
    };
  }

  return {
    kind: 'generic',
    message: cleaned,
  };
}
