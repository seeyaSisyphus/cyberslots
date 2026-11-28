/**
 * rpcWorktreeFsHandlers — 工作区、Worktree 合流与只读/受限写文件系统远端 RPC。
 */
import { relative, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import type { WorktreeInspectResult, WorktreeMergeApplyResult, WorktreeMergeFinalizeResult } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import {
  isRemoteVisible,
  type RemoteFsListing,
  type RemoteFsTreeResult,
  type RemoteFsResolveResult,
  type RemoteFileContent,
  type RemoteGitStatusResult,
  type RemoteGitBaseContent,
  type RemoteSessionChangeDiff,
  type RemoteSessionChangeEntry,
  type RemoteUndoPreview,
  type RemoteUndoResult,
  type RemoteProjectEntry,
  type RemoteSessionWorkspaceUpdateResult,
  type RemoteWorktreeBranchResult,
  type RemoteWorktreeImplementPlanResult,
  type RemoteWorkspaceCreateResult,
  type RemoteWorkspaceEntry,
  type WorktreeIsolatePrecheck,
  type WorktreeMergePrecheckRpcResult,
  type WorktreePendingSummary,
  type WorktreeQuickCommitResult,
} from '@shared/remote';
import type { ApplicationServices } from '../composition/application';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { collectUndoAttachments } from './attachmentStore';
import { assertInside, gitBaseContent, gitStatusWithIgnored, listTree, pathExists, readFilePreview, resolveWorkspaceFile, resolveWorkspaceFileInRoots, writeFileChecked } from '../fs/fsService';
import { inlineImageDataUrl, inlineImageMime } from '../engine/attachments';
import { DIFF_REMOTE_MAX_CHARS, FS_EDIT_MAX_BYTES, FS_TREE_MAX_ENTRIES, GIT_STATUS_MAX_ENTRIES, IMAGE_INLINE_MAX_BYTES, remoteFsError, resolveRemoteSessionPath, resolveSessionFs, sessionRootsOf } from './remoteFs';
import { toRemoteWorkspaceEntry, toSafeMeta, toSessionSummary } from './settingsProjection';
import { SCOPE, type RpcCtx, requireRemoteSession, assertNotUndoing, str, type RpcDeps, wrapAppRpc } from './rpcShared';

export interface RpcWorktreeFsHost {
  readonly deps: RpcDeps;
  readonly apps: ApplicationServices;
}

export function projectList(host: RpcWorktreeFsHost): RemoteProjectEntry[] {
  return host.apps.workspaceCatalog.projectList();
}

export async function worktreeInspectRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeInspectResult> {
  const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : undefined;
  const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : undefined;
  return wrapAppRpc(() => host.apps.worktree.inspect({ cwd, workspaceId }));
}

// ---------------------------------------------------------- worktree 合流（手机端面板）
// 全部包 SessionManager.worktreeMerge* 编排（忙闸/末引用卡口/反映射热重启继承），
// 本层只做可见性守卫、参数校验、WorktreeError → 可读 message 透传。

export async function worktreeMergePrecheckRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeMergePrecheckRpcResult> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  return wrapAppRpc(() => host.apps.worktree.precheck(sessionId, { enforceRemoteVisible: true }));
}

export async function worktreeMergeApplyRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeMergeApplyResult> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  return wrapAppRpc(() => host.apps.worktree.mergeApply(sessionId, { enforceRemoteVisible: true }));
}

export async function worktreeMergeAbortRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  await wrapAppRpc(() => host.apps.worktree.mergeAbort(sessionId, { enforceRemoteVisible: true }));
  return {};
}

export async function worktreeMergeFinalizeRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeMergeFinalizeResult> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  const cleanup = params.cleanup === true;
  const result = await wrapAppRpc(() =>
    host.apps.worktree.mergeFinalize({ sessionId, cleanup, returnToSource: cleanup }, { enforceRemoteVisible: true }),
  );
  if (result.ok) {
    const fresh = host.deps.sessions.list().find((x) => x.id === sessionId);
    if (fresh && isRemoteVisible(fresh)) host.deps.service.push('session.updated', toSessionSummary(fresh));
    log.info(SCOPE, 'worktree merge finalized via remote', { sessionId, cleanup, returned: result.returned });
  }
  return result;
}

export async function worktreePendingSummaryRpc(host: RpcWorktreeFsHost, ctx: RpcCtx): Promise<WorktreePendingSummary> {
  const t0 = Date.now();
  const filtered = await wrapAppRpc(() => host.apps.worktree.pendingSummary({ remoteVisibleOnly: true }));
  ctx.diag = { visible: Object.keys(filtered).length, totalMs: Date.now() - t0 };
  return filtered;
}

export async function worktreeQuickCommitRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeQuickCommitResult> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  const title = typeof params.title === 'string' ? str(params.title, 'title', 200).trim() : '';
  return wrapAppRpc(() => host.apps.worktree.quickCommit({ sessionId, title }, { enforceRemoteVisible: true }));
}

export async function worktreeIsolatePrecheckRpc(
  host: RpcWorktreeFsHost,
  params: Record<string, unknown>,
): Promise<WorktreeIsolatePrecheck> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  const forPlan = params.forPlan === true;
  const planRequestId =
    typeof params.planRequestId === 'string' && params.planRequestId.trim()
      ? str(params.planRequestId, 'planRequestId', 128)
      : undefined;
  return wrapAppRpc(() =>
    host.apps.worktree.isolatePrecheck(
      {
        sessionId,
        ...(forPlan ? { forPlan: true } : {}),
        ...(planRequestId ? { planRequestId } : {}),
      },
      { enforceRemoteVisible: true },
    ),
  );
}

export async function worktreeBranchToWorktreeRpc(
  host: RpcWorktreeFsHost,
  params: Record<string, unknown>,
): Promise<RemoteWorktreeBranchResult> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  if (params.branchName !== undefined && params.branchName !== null && typeof params.branchName !== 'string') {
    throw new RemoteError(-32602, 'invalid_params: branchName');
  }
  const branchName = typeof params.branchName === 'string' ? params.branchName.slice(0, 512) : undefined;
  const res = await wrapAppRpc(() =>
    host.apps.worktree.branchToWorktree(
      {
        sessionId,
        ...(branchName !== undefined ? { branchName } : {}),
      },
      { enforceRemoteVisible: true },
    ),
  );
  const session = toSessionSummary(res.meta);
  if (isRemoteVisible(res.meta)) host.deps.service.push('session.updated', session);
  return { session, warnings: res.warnings };
}

export async function worktreeImplementPlanInWorktreeRpc(
  host: RpcWorktreeFsHost,
  params: Record<string, unknown>,
): Promise<RemoteWorktreeImplementPlanResult> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  const messageId =
    typeof params.messageId === 'string' && params.messageId.trim()
      ? str(params.messageId, 'messageId', 128)
      : undefined;
  const planRequestId =
    typeof params.planRequestId === 'string' && params.planRequestId.trim()
      ? str(params.planRequestId, 'planRequestId', 128)
      : undefined;
  const res = await wrapAppRpc(() =>
    host.apps.worktree.implementPlanInWorktree(
      {
        sessionId,
        ...(messageId ? { messageId } : {}),
        ...(planRequestId ? { planRequestId } : {}),
      },
      { enforceRemoteVisible: true },
    ),
  );
  const session = toSessionSummary(res.meta);
  if (isRemoteVisible(res.meta)) host.deps.service.push('session.updated', session);
  if (res.stage === 'dispatched') {
    const srcMeta = host.deps.sessions.list().find((x) => x.id === sessionId);
    if (srcMeta && isRemoteVisible(srcMeta)) {
      host.deps.service.push('session.updated', toSessionSummary(srcMeta));
    }
    host.deps.service.push('session.invalidate', { sessionId, reason: 'plan-implemented' });
  }
  return {
    session,
    warnings: res.warnings,
    stage: res.stage,
    ...(res.promptError !== undefined ? { promptError: res.promptError } : {}),
  };
}

export async function worktreeMergeDispatchRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>, _ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
  const sessionId = str(params.sessionId, 'sessionId', 128);
  const kind = params.kind as 'commit' | 'conflict';
  const title = typeof params.title === 'string' && params.title.trim() ? str(params.title, 'title', 200).trim() : undefined;
  return wrapAppRpc(() =>
    host.apps.worktree.mergeDispatch({ sessionId, kind, ...(title ? { title } : {}) }, { enforceRemoteVisible: true }),
  );
}

export function workspaceList(host: RpcWorktreeFsHost): RemoteWorkspaceEntry[] {
  return host.apps.workspaceCatalog.workspaceList().map(toRemoteWorkspaceEntry);
}

export async function workspaceCreate(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteWorkspaceCreateResult> {
  let name: string | undefined;
  if (params.name !== undefined && params.name !== null) {
    if (typeof params.name !== 'string') throw new RemoteError(-32602, 'invalid_params: name');
    name = params.name;
  }
  if (!Array.isArray(params.folders)) throw new RemoteError(-32602, 'invalid_params: folders');
  const folders = params.folders.map((raw) => str(raw, 'folders[]', 1024));
  const r = await wrapAppRpc(() => host.apps.workspaceCatalog.workspaceCreate({ name, folders }));
  return { workspace: toRemoteWorkspaceEntry(r.workspace), reused: r.reused };
}

export async function workspaceRename(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteWorkspaceEntry> {
  const id = str(params.id, 'id', 128);
  const name = str(params.name, 'name', 80);
  const r = await wrapAppRpc(() => host.apps.workspaceCatalog.workspaceRename(id, name));
  return toRemoteWorkspaceEntry(r.workspace);
}

export async function fsBrowse(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteFsListing> {
  const raw = params.path;
  const p = raw === undefined || raw === null ? undefined : raw === '' ? '' : str(raw, 'path', 1024);
  return wrapAppRpc(() => host.apps.workspaceCatalog.browse(p));
}

/**
 * 会话作用域的**相对路径解析**（只读入口专用）：AI 正文按工作区相对口径书写引用
 * （`tmp/a.html`），桌面端由 chatStore.resolveSessionFile → fs:resolve →
 * resolveWorkspaceFileInRoots 解析成绝对路径后才进预览；手机端此前整段缺失，相对串
 * 直接落到 fs.* 的绝对路径闸口（resolveSessionFs）→ 一律 path_not_absolute。
 *
 * 解析语义**复用主进程唯一真源** `resolveWorkspaceFileInRoots`（全部会话根 +
 * 根基名亲和 + 后缀/同名兜底），严禁在此另写第二套匹配逻辑；结果再过一次
 * resolveSessionFs 做词法边界判定，保证「模糊命中」也绝不越出会话工作区。
 *
 * 只给**只读**入口用：写路径（fs.write）不做模糊解析 —— 启发式匹配出的目标不可
 * 作为写入对象（可能覆盖同名文件），保持「写必须由调用方给出确定绝对路径」。
 */
export function resolveSessionPath(host: RpcWorktreeFsHost, meta: SessionMeta, raw: string, requireWorkspace = false): Promise<{ root: string; target: string; inWorkspace: boolean }> {
  return resolveRemoteSessionPath(meta, raw, { resolveWorkspaceFile, resolveWorkspaceFileInRoots }, { requireWorkspace });
}

/** fs.resolve：把 AI 正文里的相对文件引用解析成工作区内绝对路径。
 *  手机端在打开预览前调用一次，后续 fs.read / fs.gitBase / fs.exists 全部用解析结果
 *  （与桌面「先 fsResolve 再预览」同一条链路、同一套解析语义）。 */
export async function fsResolve(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteFsResolveResult> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const raw = str(params.path, 'path', 1024);
  const { target } = await resolveSessionPath(host, meta, raw);
  return { path: target };
}

/** fs.tree：手机端只读文件树。path 必须在会话 workspace 根内；主进程
   *  listTree 再做 realpath 边界校验。返回目录+文件节点（目录在前、名称排序）。 */
export async function fsTree(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteFsTreeResult> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    const { root, target } = await resolveSessionPath(host, meta, raw, true);
    try {
      const sub = target === resolve(root) ? '' : relative(root, target);
      const all = await listTree(root, sub);
      const nodes = all.length > FS_TREE_MAX_ENTRIES ? all.slice(0, FS_TREE_MAX_ENTRIES) : all;
      return { nodes, ...(all.length > FS_TREE_MAX_ENTRIES ? { truncated: true } : {}) };
    } catch (err) {
      throw remoteFsError(err, 'dir_unavailable');
    }
  }

/** fs.read：手机端文件预览/编辑读取。预览读由 readFilePreview 统一定口径（≤2MB 整篇、
   *  >2MB 只回前 2MB 并置 truncated）；full=true 读全量
   *  （手机端进入编辑态前调用）——超 FS_EDIT_MAX_BYTES 报 file_too_large 拒入编辑，
   *  绝不拿截断文本当草稿（保存会把文件后半段静默删掉）。白名单小图回 data URL；
   *  二进制首 8KB 含 NUL 判不可渲染（图片除外）。 */
export async function fsRead(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteFileContent> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    const full = params.full === true;
    const { root, target } = await resolveSessionPath(host, meta, raw, full);
    try {
      assertInside(root, target);
      const st = await stat(target);
      if (!st.isFile()) throw new Error('not a file');
      const mime = inlineImageMime(target);
      if (mime) {
        const imageUrl = st.size <= IMAGE_INLINE_MAX_BYTES ? inlineImageDataUrl(target) : undefined;
        return { path: target, text: '', truncated: false, ext: mime.split('/')[1] ?? '', size: st.size, binary: true, ...(imageUrl ? { imageUrl } : {}) };
      }
      if (full && st.size > FS_EDIT_MAX_BYTES) throw new RemoteError(-32602, 'file_too_large');
      const content = await readFilePreview(target, full);
      const binary = content.text.slice(0, 8192).includes('\0');
      return { path: content.path, text: binary ? '' : content.text, truncated: content.truncated, ext: content.ext, size: st.size, ...(binary ? { binary } : {}) };
    } catch (err) {
      if (err instanceof RemoteError) throw err;
      throw remoteFsError(err, 'file_unavailable');
    }
  }

/** fs.exists：已打开文件的失效探针（删除/重命名后预览与编辑态据此失效）。
   *  与桌面 IPC fs:exists 同口径（复用 fsService.pathExists）——ENOENT → false；
   *  权限/网络盘等其它错误走 remoteFsError 抛出，手机端须把「reject」当
   *  「无法确认」而非「已删除」，不得据此关闭预览。 */
export async function fsExists(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<{ exists: boolean }> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    const { root, target } = await resolveSessionPath(host, meta, raw);
    try {
      assertInside(root, target);
      return { exists: await pathExists(target) };
    } catch (err) {
      if (err instanceof RemoteError) throw err;
      throw remoteFsError(err, 'file_unavailable');
    }
  }

/** fs.write：手机端文件编辑保存。与桌面 IPC fs:write 同口径——resolveSessionFs
   *  词法边界 + writeFileChecked 内部 realpath assertInside + settings.fsGuard
   *  敏感目录闸口。fsGuard 拦截原因透传给手机端展示（消息只含路径与规则）。 */
export async function fsWrite(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<{ ok: true }> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    // 与 fs.read full 上限同档（+64 余量给末尾换行等），超限参数层直接拒。
    const text = str(params.text, 'text', FS_EDIT_MAX_BYTES + 64);
    const { root, target } = resolveSessionFs(meta, raw);
    try {
      await writeFileChecked(target, text, root, host.deps.settings.get().fsGuard);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('敏感目录') || msg.includes('protected-directory')) {
        throw new RemoteError(-32602, msg.slice(0, 200));
      }
      throw remoteFsError(err, 'file_write_failed');
    }
  }

/** fs.gitStatus：会话全部 workspace 根合并后的叶文件状态（A/M/D/U/R）
   *  + 被忽略路径（文件树置灰）。状态与 ignored 各自计数截断（同一上限）。 */
export async function fsGitStatus(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteGitStatusResult> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const roots = sessionRootsOf(meta);
    const out: Record<string, string> = {};
    const ignored: string[] = [];
    let truncated = false;
    let count = 0;
    let ignoredCount = 0;
    for (const root of roots) {
      const map = await gitStatusWithIgnored(root);
      for (const [p, code] of Object.entries(map.status)) {
        if (count >= GIT_STATUS_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        out[p] = code;
        count += 1;
      }
      for (const p of map.ignored) {
        if (ignoredCount >= GIT_STATUS_MAX_ENTRIES) {
          truncated = true;
          break;
        }
        ignored.push(p);
        ignoredCount += 1;
      }
      if (truncated) break;
    }
    return { status: out, ignored, ...(truncated ? { truncated } : {}) };
  }

/** fs.gitBase：文件相对 HEAD 的基准内容与状态（预览 gutter 行级标记用）。 */
export async function fsGitBase(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteGitBaseContent> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    const { root, target, inWorkspace } = await resolveSessionPath(host, meta, raw);
    if (!inWorkspace) return { base: null, status: '' };
    try {
      const g = await gitBaseContent(root, target);
      return { base: g.base != null && g.base.length > DIFF_REMOTE_MAX_CHARS ? g.base.slice(0, DIFF_REMOTE_MAX_CHARS) : g.base, status: g.status };
    } catch (err) {
      throw remoteFsError(err, 'git_base_unavailable');
    }
  }

/** session.changesList：本会话 ChangeTracker 台账的只读投影（含接受态条目，
   *  不提供接受/回退动作）。 */
export async function sessionChangesList(host: RpcWorktreeFsHost, params: Record<string, unknown>, ctx: RpcCtx): Promise<RemoteSessionChangeEntry[]> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const t0 = Date.now();
    const entries = await host.deps.sessions.changesList(meta.id);
    const listMs = Date.now() - t0;
    // 成因：本次查到几条变更、其中多少条来自其它会话的合并账（多会话共享检出时
    // 条目数会叠加）、列表阶段耗时。影子 git 走路径限定后这个数应当远小于全树规模。
    ctx.diag = {
      entries: entries.length,
      merged: entries.filter((e) => e.sessions > 1).length,
      listMs,
    };
    // 证据分级 / 回合外改动 / 纯格式统计：都是可选字段，旧客户端忽略即可。
    return entries.map((e) => ({
      path: e.path,
      name: e.name,
      adds: e.adds,
      dels: e.dels,
      status: e.status,
      sessions: e.sessions,
      ...(e.tracked !== undefined ? { tracked: e.tracked } : {}),
      ...(e.confidence !== undefined ? { confidence: e.confidence } : {}),
      ...(e.externalModified !== undefined ? { externalModified: e.externalModified } : {}),
      ...(e.formatting !== undefined ? { formatting: e.formatting } : {}),
      ...(e.verified !== undefined ? { verified: e.verified } : {}),
      ...(e.gitState !== undefined ? { gitState: e.gitState } : {}),
    }));
  }

/** session.changesDiff：单个变更文件的 before/after（null = 不存在），
   *  数据来自 ChangeTracker 编辑前基线 vs 当前磁盘内容。 */
export async function sessionChangesDiff(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteSessionChangeDiff> {
    const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
    const raw = str(params.path, 'path', 1024);
    const { target } = resolveSessionFs(meta, raw);
    const d = await host.deps.sessions.changesDiff(meta.id, target);
    const cap = (v: string | null): string | null => (v != null && v.length > DIFF_REMOTE_MAX_CHARS ? v.slice(0, DIFF_REMOTE_MAX_CHARS) : v);
    const before = cap(d.before);
    const after = cap(d.after);
    return { path: d.path, before, after, ...(before !== d.before || after !== d.after ? { truncated: true } : {}) };
  }

/** session.undoPreview：「回退到某提问」将被撤销的文件清单与未归属变更数。 */
export async function sessionUndoPreview(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteUndoPreview | null> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const messageId = str(params.messageId, 'messageId', 64);
  const preview = await host.deps.sessions.undoPreview(meta.id, messageId);
  if (!preview) return null;
  return {
    files: preview.files.map((e) => ({
      path: e.path,
      name: e.name,
      adds: e.adds,
      dels: e.dels,
      status: e.status,
      sessions: e.sessions,
      ...(e.tracked !== undefined ? { tracked: e.tracked } : {}),
      ...(e.verified !== undefined ? { verified: e.verified } : {}),
    })),
    unattributed: preview.unattributed,
    ...(preview.stale !== undefined ? { stale: preview.stale } : {}),
    ...(preview.unknown !== undefined ? { unknown: preview.unknown } : {}),
    ...(preview.skipped !== undefined ? { skipped: preview.skipped } : {}),
    ...(preview.sharedTurn !== undefined ? { sharedTurn: preview.sharedTurn } : {}),
  };
}

/** session.undo：执行回退（还原影子 Git 快照 + 截断消息 + 沉淀 Token 台账 + 重置引擎）。
 *  返回被移除的提问文本与附件供手机端输入框回填；attachments 是桌面磁盘路径
 *  手机端读不了，白名单图片就地转 data URL（images），remote-upload 目录内的非图片
 *  文档按 base64 回传（documents），其余工作区文件引用不回传。 */
export async function sessionUndo(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteUndoResult> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
  if (busy || sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
  const messageId = str(params.messageId, 'messageId', 64);
  try {
    const res = await sessions.undoToMessage(meta.id, messageId);
    log.info(SCOPE, 'session undo executed via remote', { sessionId: meta.id, messageId });
    // 操作方手机靠 RPC 响应对账；其余在线手机需要消息级失效信号才会 refetch
    // 尾部（listChanged 只带 meta，不触发消息窗口重拉）。
    host.deps.service.push('session.invalidate', { sessionId: meta.id, reason: 'undo' });
    // undoToMessage 只截断消息不删附件文件；图片转 data URL、remote-upload 内的
    // 非图片文档转 base64 供输入框草稿回填（判据与读取下沉到 attachmentStore）。
    return { ...res, ...collectUndoAttachments(res.attachments) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RemoteError(4000, msg);
  }
}

/** session.workspaceUpdate：手机端会话级工作区调整（增删目录 / 切 active /
 *  绑定工作区实体），委托 SessionManager.sessionWorkspaceUpdate 唯一入口
 *  （含信任门、指纹绑定、引擎热重启）。结果投影为 SafeSessionMeta，
 *  ambiguous/untrusted 原样透传由手机端交互处理。 */
export async function sessionWorkspaceUpdate(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteSessionWorkspaceUpdateResult> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  // busy 预检与桌面同口径（sessionWorkspaceUpdate 内也再查一道）。
  const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
  if (busy || sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
  let members: string[] | undefined;
  if (params.members !== undefined && params.members !== null) {
    if (!Array.isArray(params.members)) throw new RemoteError(-32602, 'invalid_params: members');
    if (params.members.length > 32) throw new RemoteError(-32602, 'invalid_params: too many members');
    members = params.members.map((m) => str(m, 'members[]', 1024));
  }
  const activeCwd = typeof params.activeCwd === 'string' && params.activeCwd.trim() ? params.activeCwd.trim().slice(0, 1024) : undefined;
  const workspaceId = typeof params.workspaceId === 'string' && params.workspaceId ? params.workspaceId.slice(0, 128) : undefined;
  const r = await wrapAppRpc(() =>
    host.apps.workspaceCatalog.sessionWorkspaceUpdate({
      sessionId: meta.id,
      ...(members !== undefined ? { members } : {}),
      ...(activeCwd ? { activeCwd } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    }),
  );
  log.info(SCOPE, 'session workspace updated via remote', { sessionId: meta.id, ambiguous: !!r.ambiguous, untrusted: !!r.untrusted });
  return {
    meta: toSafeMeta(r.meta),
    ...(r.ambiguous ? { ambiguous: r.ambiguous.map(toRemoteWorkspaceEntry) } : {}),
    ...(r.untrusted ? { untrusted: r.untrusted } : {}),
  };
}
