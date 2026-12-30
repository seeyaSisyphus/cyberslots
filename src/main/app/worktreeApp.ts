/**
 * WorktreeAppService — Worktree 检查、预检、合并、快速提交、AI 提示词组装派发与清理的跨端应用服务。
 *
 * 桌面 IPC（含新通道 `worktree:merge-dispatch`）与手机 RPC 共用本服务，消除：
 * - `WorktreeMergePanel.tsx` 与 `rpcWorktreeFsHandlers.ts` 各自拼装 `buildCommitPrompt` /
 *   `buildConflictResolutionPrompt` 的双份逻辑；
 * - 合流操作前重复的 worktree 会话校验、忙闸（4009）、`lastRef` 归属判定与 finalize 通知。
 */

import type {
  WorktreeBranchToWorktreeRequest,
  WorktreeBranchToWorktreeResult,
  WorktreeDeletePrecheck,
  WorktreeImplementPlanRequest,
  WorktreeImplementPlanResult,
  WorktreeInspectRequest,
  WorktreeInspectResult,
  WorktreeIsolatePrecheck,
  WorktreeIsolatePrecheckRequest,
  WorktreeManageList,
  WorktreeManageRemoveCheckoutResult,
  WorktreeMergeApplyResult,
  WorktreeMergeDispatchRequest,
  WorktreeMergeDispatchResult,
  WorktreeMergeFinalizeRequest,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMigrateRequest,
  WorktreeMigrateResult,
  WorktreePendingSummary,
  WorktreeQuickCommitResult,
} from '@shared/ipc';
import { isRemoteVisible } from '@shared/remote';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { AppSettings, SessionMeta } from '@shared/types';
import { buildCommitPrompt, buildConflictResolutionPrompt } from '@shared/worktreeMergePrompt';
import { log } from '../log/logger';
import { sharesWorktree, worktreeService } from '../worktree/WorktreeService';
import { AppCodedError } from './appResult';
import type { DispatchPromptInput } from './sessionDispatch';

const SCOPE = 'app.worktree';

export interface WorktreeSessionsPort {
  metaOf?(sessionId: string): SessionMeta | undefined;
  list(): SessionMeta[];
  isDispatching?(sessionId: string): boolean;
  isUndoing?(sessionId: string): boolean;
  notifyMetasChanged(): void;
  worktreeDeletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null>;
  worktreeCurrentBranch(sessionId: string): Promise<string | null>;
  worktreeMergePrecheck(sessionId: string): Promise<WorktreeMergePrecheck | null>;
  worktreeMergeApply(sessionId: string): Promise<WorktreeMergeApplyResult>;
  worktreeMergeAbort(sessionId: string): Promise<void>;
  worktreeMergeFinalize(req: WorktreeMergeFinalizeRequest): Promise<WorktreeMergeFinalizeResult>;
  worktreePendingSummary(): Promise<WorktreePendingSummary>;
  worktreeQuickCommit(req: { sessionId: string; title: string }): Promise<WorktreeQuickCommitResult>;
  worktreeMigrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult>;
  worktreeIsolatePrecheck?(req: WorktreeIsolatePrecheckRequest): Promise<WorktreeIsolatePrecheck>;
  worktreeBranchToWorktree?(req: WorktreeBranchToWorktreeRequest): Promise<WorktreeBranchToWorktreeResult>;
  worktreeImplementPlanInWorktree?(req: WorktreeImplementPlanRequest): Promise<WorktreeImplementPlanResult>;
  worktreeManageList(): Promise<WorktreeManageList>;
  worktreeManageRemoveCheckout(req: { path: string; force?: boolean }): Promise<WorktreeManageRemoveCheckoutResult>;
  worktreeManageDeleteBranch(req: { repoRoot: string; branch: string; force?: boolean }): Promise<void>;
}

export interface WorktreeAppDeps {
  sessions: WorktreeSessionsPort;
  settings: { get(): AppSettings };
  worktree?: Pick<typeof worktreeService, 'inspect' | 'cleanup'>;
  dispatchPrompt: (input: DispatchPromptInput) => WorktreeMergeDispatchResult;
}

export interface WorktreePrecheckWithRef {
  precheck: WorktreeMergePrecheck | null;
  lastRef: boolean;
}

export interface WorktreeCleanupRequest {
  action: 'remove-checkout' | 'delete-branch';
  path?: string;
  repoRoot?: string;
  branch?: string;
  force?: boolean;
}

function isTurnBusy(meta: SessionMeta, sessions: WorktreeSessionsPort): boolean {
  if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') return true;
  if (sessions.isDispatching?.(meta.id) || sessions.isUndoing?.(meta.id)) return true;
  return false;
}

export class WorktreeAppService {
  constructor(private readonly deps: WorktreeAppDeps) {}

  private findMeta(sessionId: string): SessionMeta | undefined {
    return this.deps.sessions.metaOf?.(sessionId) ?? this.deps.sessions.list().find((m) => m.id === sessionId);
  }

  private requireSession(sessionId: string, enforceRemoteVisible?: boolean): SessionMeta {
    const meta = this.findMeta(sessionId);
    if (!meta || (enforceRemoteVisible && !isRemoteVisible(meta) && !meta.sidechat)) {
      throw new AppCodedError('not-found', 'session_not_found');
    }
    return meta;
  }

  /** 远端只读 sidechat / 只读派生会话的 worktree 写控制面统一拒绝（4030 / sidechat-guard）。 */
  private assertSidechatWritable(meta: SessionMeta | undefined, action = 'worktree'): void {
    if (meta && !sessionPolicyFor(meta).allowWriteControlOps) {
      throw new AppCodedError('sidechat-guard', 'Read-only Sidechat does not allow worktree operations', { action });
    }
  }

  private assertMergeIdle(meta: SessionMeta): void {
    if (isTurnBusy(meta, this.deps.sessions)) {
      throw new AppCodedError('busy', 'busy');
    }
  }

  async inspect(req: WorktreeInspectRequest): Promise<WorktreeInspectResult> {
    const cwd = typeof req?.cwd === 'string' ? req.cwd.trim() : '';
    const workspaceId = typeof req?.workspaceId === 'string' ? req.workspaceId : '';
    const ws = workspaceId ? this.deps.settings.get().workspaces.find((w) => w.id === workspaceId) : undefined;
    const folders = ws ? ws.folders : cwd && cwd.length <= 1024 && !cwd.includes('\0') ? [cwd] : [];
    const wt = this.deps.worktree ?? worktreeService;
    return wt.inspect(folders);
  }

  deletePrecheck(sessionId: string): Promise<WorktreeDeletePrecheck | null> {
    return this.deps.sessions.worktreeDeletePrecheck(sessionId);
  }

  currentBranch(sessionId: string): Promise<string | null> {
    return this.deps.sessions.worktreeCurrentBranch(sessionId);
  }

  async precheck(sessionId: string, opts?: { enforceRemoteVisible?: boolean }): Promise<WorktreePrecheckWithRef> {
    const meta = this.findMeta(sessionId);
    if (opts?.enforceRemoteVisible && (!meta || !isRemoteVisible(meta))) {
      throw new AppCodedError('not-found', 'session_not_found');
    }
    if (opts?.enforceRemoteVisible && !meta?.worktree) {
      return { precheck: null, lastRef: false };
    }
    const precheck = await this.deps.sessions.worktreeMergePrecheck(sessionId);
    if (!precheck || !meta) return { precheck: null, lastRef: false };
    const others = this.deps.sessions.list().filter((m) => m.id !== meta.id);
    const lastRef = !others.some((m) => sharesWorktree(meta.worktree, m.worktree));
    return { precheck, lastRef };
  }

  async mergeApply(sessionId: string, opts?: { enforceRemoteVisible?: boolean }): Promise<WorktreeMergeApplyResult> {
    const meta = opts?.enforceRemoteVisible ? this.requireSession(sessionId, true) : this.findMeta(sessionId);
    this.assertSidechatWritable(meta, 'worktreeMerge');
    if (opts?.enforceRemoteVisible && !meta?.worktree && !meta?.sidechat) {
      throw new AppCodedError('invalid-params', 'not a worktree session');
    }
    if (meta) this.assertMergeIdle(meta);
    return this.deps.sessions.worktreeMergeApply(sessionId);
  }

  async mergeAbort(sessionId: string, opts?: { enforceRemoteVisible?: boolean }): Promise<void> {
    const meta = opts?.enforceRemoteVisible ? this.requireSession(sessionId, true) : this.findMeta(sessionId);
    this.assertSidechatWritable(meta, 'worktreeMerge');
    if (opts?.enforceRemoteVisible && !meta?.worktree && !meta?.sidechat) {
      // 非 worktree 静默成功（与桌面面板及 RPC 既定语义一致）。
      return;
    }
    if (meta) this.assertMergeIdle(meta);
    await this.deps.sessions.worktreeMergeAbort(sessionId);
  }

  async mergeFinalize(
    req: WorktreeMergeFinalizeRequest,
    opts?: { enforceRemoteVisible?: boolean },
  ): Promise<WorktreeMergeFinalizeResult> {
    const meta = opts?.enforceRemoteVisible ? this.requireSession(req.sessionId, true) : this.findMeta(req.sessionId);
    this.assertSidechatWritable(meta, 'worktreeMerge');
    if (opts?.enforceRemoteVisible && !meta?.worktree && !meta?.sidechat) {
      throw new AppCodedError('invalid-params', 'not a worktree session');
    }
    if (meta) this.assertMergeIdle(meta);
    const result = await this.deps.sessions.worktreeMergeFinalize(req);
    if (result.ok) {
      this.deps.sessions.notifyMetasChanged();
    }
    return result;
  }

  /**
   * 统一组装并投递 Worktree 合流 AI 提示词（dirty 自动提交 / conflict 冲突解决）：
   * 桌面 `WorktreeMergePanel` 与手机 `worktree.mergeDispatch` 共用唯一入口。
   */
  async mergeDispatch(
    req: WorktreeMergeDispatchRequest,
    opts?: { enforceRemoteVisible?: boolean },
  ): Promise<WorktreeMergeDispatchResult> {
    if (req.kind !== 'commit' && req.kind !== 'conflict') {
      throw new AppCodedError('invalid-params', 'invalid_params: kind');
    }
    const meta = this.findMeta(req.sessionId);
    if (!meta || (opts?.enforceRemoteVisible && !isRemoteVisible(meta) && !meta.sidechat)) {
      throw new AppCodedError('not-found', 'session_not_found');
    }
    this.assertSidechatWritable(meta, 'worktreeMerge');
    if (!meta.worktree) {
      throw new AppCodedError('invalid-params', 'not a worktree session');
    }
    const precheck = await this.deps.sessions.worktreeMergePrecheck(meta.id);
    if (!precheck) {
      throw new AppCodedError('invalid-params', 'not a worktree session');
    }

    const settings = this.deps.settings.get();
    const lang = settings.language === 'en' ? 'en' : 'zh';
    const cleanTitle = typeof req.title === 'string' && req.title.trim() ? req.title.trim().slice(0, 200) : undefined;

    let prompts: string[];
    if (req.kind === 'commit') {
      const dirtyEntries = precheck.entries.filter((e) => e.dirtyFiles.length > 0);
      // 自定义标题仅在单仓脏时注入（多仓语义各异无法共用，同桌面面板口径）。
      const titleForPrompt = dirtyEntries.length === 1 ? cleanTitle : undefined;
      prompts = dirtyEntries.map((e) =>
        buildCommitPrompt({ path: e.path }, lang, settings.worktreePrompts?.commit, titleForPrompt),
      );
    } else {
      const conflictEntries = precheck.entries.filter(
        (e) => e.unresolvedFiles.length > 0 || (e.conflictFiles?.length ?? 0) > 0,
      );
      prompts = conflictEntries.map((e) =>
        buildConflictResolutionPrompt(
          {
            branch: e.branch,
            baseBranch: e.baseBranch ?? '',
            path: e.path,
            conflictFiles: e.unresolvedFiles.length > 0 ? e.unresolvedFiles : (e.conflictFiles ?? []),
          },
          lang,
          settings.worktreePrompts?.conflictResolve,
        ),
      );
    }

    if (prompts.length === 0) {
      throw new AppCodedError('invalid-params', 'no_target_worktree_entries');
    }

    const text = prompts.join('\n\n');
    const result = this.deps.dispatchPrompt({
      sessionId: meta.id,
      text,
      displayText: text,
      enforceIdleGate: true,
    });
    log.info(SCOPE, 'worktree merge prompt dispatched', { sessionId: meta.id, kind: req.kind, count: prompts.length });
    return result;
  }

  async pendingSummary(opts?: { remoteVisibleOnly?: boolean }): Promise<WorktreePendingSummary> {
    const raw = await this.deps.sessions.worktreePendingSummary();
    if (!opts?.remoteVisibleOnly) return raw;
    const visible = new Set(this.deps.sessions.list().filter(isRemoteVisible).map((m) => m.id));
    const filtered: WorktreePendingSummary = {};
    for (const [sid, entry] of Object.entries(raw)) {
      if (visible.has(sid)) filtered[sid] = entry;
    }
    return filtered;
  }

  async quickCommit(
    req: { sessionId: string; title: string },
    opts?: { enforceRemoteVisible?: boolean },
  ): Promise<WorktreeQuickCommitResult> {
    const title = typeof req.title === 'string' ? req.title.trim() : '';
    if (!title) throw new AppCodedError('invalid-params', 'invalid_params: title');
    const meta = opts?.enforceRemoteVisible ? this.requireSession(req.sessionId, true) : this.findMeta(req.sessionId);
    this.assertSidechatWritable(meta, 'quickCommit');
    if (opts?.enforceRemoteVisible && !meta?.worktree && !meta?.sidechat) {
      throw new AppCodedError('invalid-params', 'not a worktree session');
    }
    if (meta) this.assertMergeIdle(meta);
    return this.deps.sessions.worktreeQuickCommit({ sessionId: req.sessionId, title });
  }

  migrate(req: WorktreeMigrateRequest): Promise<WorktreeMigrateResult> {
    return this.deps.sessions.worktreeMigrate(req);
  }

  async isolatePrecheck(
    req: WorktreeIsolatePrecheckRequest,
    opts?: { enforceRemoteVisible?: boolean },
  ): Promise<WorktreeIsolatePrecheck> {
    const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
    if (!sessionId) throw new AppCodedError('invalid-params', 'invalid_params: sessionId');
    if (opts?.enforceRemoteVisible) this.requireSession(sessionId, true);
    if (typeof this.deps.sessions.worktreeIsolatePrecheck !== 'function') {
      throw new AppCodedError('internal', 'worktree isolate unsupported');
    }
    return this.deps.sessions.worktreeIsolatePrecheck({
      sessionId,
      ...(req.forPlan ? { forPlan: true } : {}),
      ...(req.planRequestId ? { planRequestId: req.planRequestId } : {}),
    });
  }

  async branchToWorktree(
    req: WorktreeBranchToWorktreeRequest,
    opts?: { enforceRemoteVisible?: boolean },
  ): Promise<WorktreeBranchToWorktreeResult> {
    const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
    if (!sessionId) throw new AppCodedError('invalid-params', 'invalid_params: sessionId');
    const meta = opts?.enforceRemoteVisible ? this.requireSession(sessionId, true) : this.findMeta(sessionId);
    this.assertSidechatWritable(meta, 'worktreeIsolate');
    if (typeof this.deps.sessions.worktreeBranchToWorktree !== 'function') {
      throw new AppCodedError('internal', 'worktree isolate unsupported');
    }
    return this.deps.sessions.worktreeBranchToWorktree({
      sessionId,
      ...(req.branchName !== undefined ? { branchName: req.branchName } : {}),
    });
  }

  async implementPlanInWorktree(
    req: WorktreeImplementPlanRequest,
    opts?: { enforceRemoteVisible?: boolean },
  ): Promise<WorktreeImplementPlanResult> {
    const sessionId = typeof req?.sessionId === 'string' ? req.sessionId.trim() : '';
    if (!sessionId) throw new AppCodedError('invalid-params', 'invalid_params: sessionId');
    const meta = opts?.enforceRemoteVisible ? this.requireSession(sessionId, true) : this.findMeta(sessionId);
    this.assertSidechatWritable(meta, 'worktreeIsolate');
    if (typeof this.deps.sessions.worktreeImplementPlanInWorktree !== 'function') {
      throw new AppCodedError('internal', 'worktree isolate unsupported');
    }
    return this.deps.sessions.worktreeImplementPlanInWorktree({
      sessionId,
      ...(req.messageId ? { messageId: req.messageId } : {}),
      ...(req.planRequestId ? { planRequestId: req.planRequestId } : {}),
      ...(req.resumeChildSessionId ? { resumeChildSessionId: req.resumeChildSessionId } : {}),
    });
  }

  manageList(): Promise<WorktreeManageList> {
    return this.deps.sessions.worktreeManageList();
  }

  manageRemoveCheckout(req: { path: string; force?: boolean }): Promise<WorktreeManageRemoveCheckoutResult> {
    return this.deps.sessions.worktreeManageRemoveCheckout(req);
  }

  manageDeleteBranch(req: { repoRoot: string; branch: string; force?: boolean }): Promise<void> {
    return this.deps.sessions.worktreeManageDeleteBranch(req);
  }

  cleanup(req: WorktreeCleanupRequest): Promise<WorktreeManageRemoveCheckoutResult | void> {
    if (req.action === 'remove-checkout') {
      if (!req.path) throw new AppCodedError('invalid-params', 'invalid_params: path');
      return this.manageRemoveCheckout({ path: req.path, force: req.force });
    }
    if (!req.repoRoot || !req.branch) {
      throw new AppCodedError('invalid-params', 'invalid_params: repoRoot/branch');
    }
    return this.manageDeleteBranch({ repoRoot: req.repoRoot, branch: req.branch, force: req.force });
  }
}
