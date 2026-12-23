/**
 * 普通会话派生隔离 Worktree 契约、预检状态机、错误分类与文案键映射（双端 + 主进程共享，零平台依赖）。
 */

import type { ShadowRefusal } from './domain/worktree';
import type { WorktreeIsolateI18nKey } from './i18n/worktreeIsolate';
import { stripIpcError } from './ipcError';
import { cutText } from './text';
import type { WorktreeBranchNameErrorCode } from './worktreeBranchName';

export type WorktreeIsolateIneligibleReason =
  | 'not-eligible'
  | 'archived'
  | 'busy'
  | 'multi-root-unverifiable'
  | 'not-git'
  | 'git-probe-failed'
  | 'shadow-unavailable'
  | 'has-changes';

export type WorktreeIsolateMultiRootBlockKind = 'session-changed' | 'source-dirty';

export interface WorktreeCleanupResidue {
  readonly repoRoot: string;
  readonly path: string;
  readonly branch: string;
  readonly stage: 'remove-checkout' | 'delete-branch';
  readonly error: string;
}

export interface WorktreeIsolatePrecheck {
  eligible: boolean;
  reason?: WorktreeIsolateIneligibleReason;
  changedCount: number;
  /** 本会话记录到的工作区/仓库之外的文件改动数（纯仓外路径不阻断，仅供提示）。 */
  externalChangedCount?: number;
  /** 多根零改动通道阻断细类（区分「本会话已有改动记录」与「源目录脏」）。 */
  multiRootBlockKind?: WorktreeIsolateMultiRootBlockKind;
  /** Git 探测失败的目录清单（reason === 'git-probe-failed' 时携带）。 */
  probeFailedFolders?: string[];
  /** 参与本次预检的工作区根目录数量。 */
  rootCount?: number;
  nonGitFolders: string[];
  shadowRefusal?: ShadowRefusal;
  baseBranches: string[];
  sourceDirtyCount: number;
  rehomeTrimsContext?: boolean;
}

export interface WorktreeIsolatePrecheckWatchState {
  readonly scopeKey: string;
  readonly rootsSig: string;
  readonly precheck: WorktreeIsolatePrecheck | null;
  readonly retryOnRecheck: boolean;
}

export const WORKTREE_ISOLATE_RECHECK_COOLDOWN_MS = 800;
export const WORKTREE_RESIDUES_MARKER = '[WORKTREE_RESIDUES]';
const WORKTREE_RESIDUES_MAX_LINES = 6;
const WORKTREE_RESIDUES_LINE_MAX_CHARS = 180;

/** 是否因可恢复的文件改动/清洁度/探测瞬态被阻断（session-changed 无法靠提交解除，不空转监听）。 */
export function isWorktreeIsolateCleanlinessBlocked(pre: WorktreeIsolatePrecheck | null): boolean {
  if (!pre || pre.eligible) return false;
  if (pre.reason === 'has-changes' || pre.reason === 'git-probe-failed') return true;
  return pre.reason === 'multi-root-unverifiable' && pre.multiRootBlockKind !== 'session-changed';
}

/** 仅稳定终态（含合格态）可进模块级短缓存；busy 与可恢复清洁度阻断不入长缓存。 */
export function shouldCacheWorktreeIsolatePrecheck(pre: WorktreeIsolatePrecheck | null): boolean {
  return pre !== null && pre.reason !== 'busy' && !isWorktreeIsolateCleanlinessBlocked(pre);
}

/** 是否挂前台/终端/重开审批监听：双向覆盖合格态、可恢复阻断态与瞬态失败待重试态。 */
export function shouldWatchWorktreeIsolateRecheck(
  state: WorktreeIsolatePrecheckWatchState | null,
): boolean {
  if (!state) return false;
  return (
    state.retryOnRecheck ||
    state.precheck?.eligible === true ||
    isWorktreeIsolateCleanlinessBlocked(state.precheck)
  );
}

/** 预检加载落地后的统一状态转移（瞬态失败保留同根清洁度阻断态，eligible/首载失败置 null 但保 retryOnRecheck）。 */
export function resolvePrecheckAfterLoad(
  prev: WorktreeIsolatePrecheckWatchState | null,
  scopeKey: string,
  rootsSig: string,
  res: WorktreeIsolatePrecheck | null,
): WorktreeIsolatePrecheckWatchState {
  if (res !== null) {
    return {
      scopeKey,
      rootsSig,
      precheck: res,
      retryOnRecheck: res.reason === 'busy',
    };
  }
  if (
    prev &&
    prev.scopeKey === scopeKey &&
    prev.rootsSig === rootsSig &&
    isWorktreeIsolateCleanlinessBlocked(prev.precheck)
  ) {
    return {
      scopeKey,
      rootsSig,
      precheck: prev.precheck,
      retryOnRecheck: true,
    };
  }
  return {
    scopeKey,
    rootsSig,
    precheck: null,
    retryOnRecheck: true,
  };
}

export type WorktreeIsolateSubmitErrorKind =
  | 'branch-exists'
  | 'invalid-branch'
  | 'ineligible'
  | 'source-dirty'
  | 'workspace-changed'
  | 'not-git'
  | 'git-probe-failed'
  | 'generic';

export interface ParsedWorktreeIsolateError {
  readonly kind: WorktreeIsolateSubmitErrorKind;
  readonly message: string;
  readonly branch?: string;
  readonly reason?: WorktreeIsolateIneligibleReason;
  readonly residues?: readonly string[];
}

const INELIGIBLE_REASON_KEYS: Record<WorktreeIsolateIneligibleReason, WorktreeIsolateI18nKey> = {
  'not-eligible': 'worktreeIsolateReasonNotEligible',
  archived: 'worktreeIsolateReasonArchived',
  busy: 'worktreeIsolateReasonBusy',
  'multi-root-unverifiable': 'worktreeIsolateReasonMultiRoot',
  'not-git': 'worktreeIsolateReasonNotGit',
  'git-probe-failed': 'worktreeIsolateReasonGitProbeFailed',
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

/** 统一输出预检不可用文案键与插值参数（消除双端 4 处手拼 `{ n }` 漂移）。 */
export function worktreeIsolateIneligibleMessageSpec(
  pre: Pick<
    WorktreeIsolatePrecheck,
    'reason' | 'changedCount' | 'sourceDirtyCount' | 'multiRootBlockKind'
  >,
): { key: WorktreeIsolateI18nKey; params?: Record<string, string | number> } {
  if (pre.reason === 'multi-root-unverifiable') {
    if (pre.multiRootBlockKind === 'session-changed') {
      return { key: 'worktreeIsolateReasonMultiRootSessionChanged' };
    }
    if (pre.multiRootBlockKind === 'source-dirty') {
      return {
        key: 'worktreeIsolateReasonMultiRootSourceDirty',
        params: { n: pre.sourceDirtyCount || pre.changedCount },
      };
    }
    return { key: 'worktreeIsolateReasonMultiRoot' };
  }
  if (pre.reason === 'has-changes') {
    return { key: 'worktreeIsolateReasonHasChanges', params: { n: pre.changedCount } };
  }
  return { key: worktreeIsolateIneligibleMessageKey(pre.reason) };
}

/** 将单条回滚残留记录格式化为可展示短行（代理对安全截断）。 */
export function formatWorktreeResidueLine(residue: WorktreeCleanupResidue): string {
  const branch = residue.branch ? ` (${residue.branch})` : '';
  return cutText(`${residue.path}${branch} [${residue.stage}]`, WORKTREE_RESIDUES_LINE_MAX_CHARS);
}

/** 生成附在错误消息尾部的 `[WORKTREE_RESIDUES]` 区块（供无 `data` 的 Electron IPC 通道保真透传）。 */
export function formatWorktreeResiduesBlock(residues: readonly WorktreeCleanupResidue[]): string {
  if (residues.length === 0) return '';
  const shown = residues.slice(0, WORKTREE_RESIDUES_MAX_LINES).map(formatWorktreeResidueLine);
  const extra = residues.length - shown.length;
  if (extra > 0) shown.push(`... (+${extra})`);
  return `\n${WORKTREE_RESIDUES_MARKER}\n${shown.join('\n')}`;
}

/** 将分支名校验错误码映射为共享 i18n 键。 */
export function worktreeBranchNameErrorKey(code: WorktreeBranchNameErrorCode): WorktreeIsolateI18nKey {
  return BRANCH_ERROR_KEYS[code];
}

/** 判定字符串是否为已知的分支名校验错误码（类型守卫，双端单一真源）。 */
export function isWorktreeBranchNameErrorCode(code: string): code is WorktreeBranchNameErrorCode {
  return Object.hasOwn(BRANCH_ERROR_KEYS, code);
}

/** 提交拒绝是否意味着预检状态已过期、应立即强刷。 */
export function shouldRecheckAfterIsolateSubmitError(parsed: ParsedWorktreeIsolateError): boolean {
  return (
    parsed.kind === 'ineligible' ||
    parsed.kind === 'source-dirty' ||
    parsed.kind === 'workspace-changed' ||
    parsed.kind === 'not-git' ||
    parsed.kind === 'git-probe-failed'
  );
}

/** 将提交失败归类为本地化详情文案键（`generic` 等保留原消息）。 */
export function worktreeIsolateSubmitErrorSpec(
  kind: WorktreeIsolateSubmitErrorKind | null | undefined,
  message: string,
): { key: WorktreeIsolateI18nKey; params: Record<string, string | number> } | null {
  if (kind === 'source-dirty') {
    return { key: 'worktreeIsolateErrSourceDirty', params: { detail: message } };
  }
  if (kind === 'not-git') {
    return { key: 'worktreeIsolateErrNotGit', params: { detail: message } };
  }
  if (kind === 'git-probe-failed') {
    return { key: 'worktreeIsolateErrGitProbeFailed', params: { detail: message } };
  }
  return null;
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

function extractStructuredResidues(err: unknown): string[] | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const data = (err as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return undefined;
  const rawList = (data as { residues?: unknown }).residues;
  if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
  const formatted: string[] = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      formatted.push(cutText(item.trim(), WORKTREE_RESIDUES_LINE_MAX_CHARS));
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as { path?: unknown }).path === 'string' &&
      typeof (item as { branch?: unknown }).branch === 'string' &&
      ((item as { stage?: unknown }).stage === 'remove-checkout' ||
        (item as { stage?: unknown }).stage === 'delete-branch')
    ) {
      formatted.push(formatWorktreeResidueLine(item as WorktreeCleanupResidue));
    }
  }
  return formatted.length > 0 ? formatted : undefined;
}

function stripResiduesBlock(raw: string): { body: string; textResidues: string[] } {
  const idx = raw.indexOf(WORKTREE_RESIDUES_MARKER);
  if (idx < 0) return { body: raw, textResidues: [] };
  const body = raw.slice(0, idx).trim();
  const rest = raw.slice(idx + WORKTREE_RESIDUES_MARKER.length);
  const textResidues = rest
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { body, textResidues };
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
 * 解析隔离创建请求的错误（剥离 Electron IPC / Error: 前缀与 `[WORKTREE_RESIDUES]` 尾部，
 * 识别机器错误码，并优先消费结构化 `data.residues` 避免双显）。
 */
export function parseWorktreeIsolateError(err: unknown): ParsedWorktreeIsolateError {
  const prefixed = stripErrorPrefixes(extractErrorText(err));
  const { body: cleaned, textResidues } = stripResiduesBlock(prefixed);
  const structuredResidues = extractStructuredResidues(err);
  const residues = structuredResidues ?? (textResidues.length > 0 ? textResidues : undefined);
  const withResidues = <T extends ParsedWorktreeIsolateError>(parsed: T): T =>
    residues ? { ...parsed, residues } : parsed;

  const existsMatch = /^WORKTREE_BRANCH_EXISTS:\s*([\s\S]*)$/.exec(cleaned);
  if (existsMatch) {
    const branch = existsMatch[1]?.trim() || undefined;
    return withResidues({
      kind: 'branch-exists',
      message: cleaned,
      ...(branch !== undefined ? { branch } : {}),
    });
  }

  const invalidMatch = /^WORKTREE_INVALID_BRANCH:\s*([\s\S]*)$/.exec(cleaned);
  if (invalidMatch) {
    const detail = invalidMatch[1]?.trim() || cleaned;
    return withResidues({
      kind: 'invalid-branch',
      message: detail,
    });
  }

  const ineligibleMatch = /^WORKTREE_INELIGIBLE:\s*(?:([a-z0-9-]+):\s*)?([\s\S]*)$/i.exec(cleaned);
  if (ineligibleMatch) {
    const candidateReason = ineligibleMatch[1]?.toLowerCase();
    const reason =
      candidateReason && Object.hasOwn(INELIGIBLE_REASON_KEYS, candidateReason)
        ? (candidateReason as WorktreeIsolateIneligibleReason)
        : undefined;
    const message = (ineligibleMatch[2] || '').trim() || cleaned;
    return withResidues({
      kind: 'ineligible',
      message,
      ...(reason ? { reason } : {}),
    });
  }

  const sourceDirtyMatch = /^WORKTREE_SOURCE_DIRTY:\s*([\s\S]*)$/.exec(cleaned);
  if (sourceDirtyMatch) {
    return withResidues({ kind: 'source-dirty', message: sourceDirtyMatch[1]?.trim() || cleaned });
  }

  const workspaceChangedMatch = /^WORKTREE_WORKSPACE_CHANGED:\s*([\s\S]*)$/.exec(cleaned);
  if (workspaceChangedMatch) {
    return withResidues({
      kind: 'workspace-changed',
      message: workspaceChangedMatch[1]?.trim() || cleaned,
    });
  }

  const notGitMatch = /^WORKTREE_NOT_GIT:\s*([\s\S]*)$/.exec(cleaned);
  if (notGitMatch) {
    return withResidues({ kind: 'not-git', message: notGitMatch[1]?.trim() || cleaned });
  }

  const probeFailedMatch = /^WORKTREE_GIT_PROBE_FAILED:\s*([\s\S]*)$/.exec(cleaned);
  if (probeFailedMatch) {
    return withResidues({
      kind: 'git-probe-failed',
      message: probeFailedMatch[1]?.trim() || cleaned,
    });
  }

  return withResidues({
    kind: 'generic',
    message: cleaned,
  });
}
