/**
 * rpcWorktreeFsHandlers — 工作区、Worktree 合流与只读/受限写文件系统远端 RPC。
 */
import { randomUUID } from 'node:crypto';
import { normalize, relative, resolve } from 'node:path';
import { stat } from 'node:fs/promises';
import type { WorktreeInspectResult, WorktreeMergeApplyResult, WorktreeMergeFinalizeResult } from '@shared/ipc';
import type { AppSettings, SessionMeta } from '@shared/types';
import { isRemoteVisible, pathBaseName, pathKey, sessionProjectKey, type RemoteFsListing, type RemoteFsTreeResult, type RemoteFsResolveResult, type RemoteFileContent, type RemoteGitStatusResult, type RemoteGitBaseContent, type RemoteSessionChangeDiff, type RemoteSessionChangeEntry, type RemoteUndoPreview, type RemoteUndoResult, type RemoteProjectEntry, type RemoteSessionWorkspaceUpdateResult, type RemoteWorkspaceCreateResult, type RemoteWorkspaceEntry, type WorktreeMergePrecheckRpcResult, type WorktreePendingSummary, type WorktreeQuickCommitResult } from '@shared/remote';
import { computeFamilyTimestamps } from '@shared/sessionFamily';
import { sharesWorktree, WorktreeError, worktreeService } from '../worktree/WorktreeService';
import { buildCommitPrompt, buildConflictResolutionPrompt } from '@shared/worktreeMergePrompt';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { collectUndoAttachments } from './attachmentStore';
import { assertInside, gitBaseContent, gitStatusWithIgnored, listTree, pathExists, readFilePreview, resolveWorkspaceFile, resolveWorkspaceFileInRoots, writeFileChecked } from '../fs/fsService';
import { inlineImageDataUrl, inlineImageMime } from '../engine/attachments';
import { listDirs, listRoots, listStart } from '../fs/browse';
import { DIFF_REMOTE_MAX_CHARS, FS_EDIT_MAX_BYTES, FS_TREE_MAX_ENTRIES, GIT_STATUS_MAX_ENTRIES, IMAGE_INLINE_MAX_BYTES, remoteFsError, resolveRemoteSessionPath, resolveSessionFs, sessionRootsOf } from './remoteFs';
import { toRemoteWorkspaceEntry, toSafeMeta, toSessionSummary } from './settingsProjection';
import { SCOPE, type RpcCtx, requireRemoteSession, assertNotUndoing, str, type RpcDeps } from './rpcShared';

export interface RpcWorktreeFsHost {
  readonly deps: RpcDeps;
  sessionSend(params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }>;
  emitSettingsChanged(next: AppSettings, before?: AppSettings): void;
}

/** 已有项目列表（桌面 NewSessionView useProjects 同口径：work 会话按
 *  项目分组键去重，排除已归属工作区者，按最近使用排序）。 */
export function projectList(host: RpcWorktreeFsHost): RemoteProjectEntry[] {
  const wsIds = new Set(host.deps.settings.get().workspaces.map((w) => w.id));
  const metas = host.deps.sessions.list();
  // 项目排序时间用家族时间戳（分支活动 = 项目最近使用），与桌面 NewSessionView 同口径。
  const familyTimes = host.deps.sessions.derivedFamilyTimestamps?.(metas) ?? computeFamilyTimestamps(metas);
  const byKey = new Map<string, { cwd: string; latest: number }>();
  for (const s of metas) {
    if (!isRemoteVisible(s)) continue;
    if (s.chatMode !== 'work') continue;
    if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
    // worktree 会话归源仓库主工作区根（不暴露 userData 隔离检出，与桌面 NewSessionView 同口径）
    const raw = sessionProjectKey(s);
    if (!raw) continue;
    const k = pathKey(raw);
    // 剥尾分隔符后为空只可能是 POSIX 根（'/'）：回退原路径，别把项目名丢成空串。
    const normalizedCwd = normalize(raw).replace(/[\\/]+$/, '') || raw;
    const slot = byKey.get(k) ?? { cwd: normalizedCwd, latest: 0 };
    slot.latest = Math.max(slot.latest, familyTimes.get(s.id) ?? s.updatedAt);
    byKey.set(k, slot);
  }
  return [...byKey.values()]
    .sort((a, b) => b.latest - a.latest)
    .map((v) => ({ cwd: v.cwd, name: pathBaseName(v.cwd) || v.cwd }));
}

/** worktree 开关可用性预查（手机端创建流）：cwd 项目 / workspaceId 工作区二选一。 */
export async function worktreeInspectRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeInspectResult> {
  const cwd = typeof params.cwd === 'string' ? params.cwd.trim() : '';
  const workspaceId = typeof params.workspaceId === 'string' ? params.workspaceId : '';
  const ws = workspaceId ? host.deps.settings.get().workspaces.find((w) => w.id === workspaceId) : undefined;
  const folders = ws ? ws.folders : cwd && cwd.length <= 1024 && !cwd.includes('\0') ? [cwd] : [];
  return worktreeService.inspect(folders);
}

// ---------------------------------------------------------- worktree 合流（手机端面板）
// 全部包 SessionManager.worktreeMerge* 编排（忙闸/末引用卡口/反映射热重启继承），
// 本层只做可见性守卫、参数校验、WorktreeError → 可读 message 透传。

/** 合流 RPC 公共守卫：远程可见 + 是 worktree 会话（否则按参数错误处理）。 */
export function requireWorktreeSession(host: RpcWorktreeFsHost, params: Record<string, unknown>): SessionMeta {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  if (!meta.worktree) throw new RemoteError(-32602, 'not a worktree session');
  return meta;
}

/** 忙闸镜像 assertIdleForWorktreeOps（执行中/启动中/派发中拒绝）——显式预检映射
 *  4009，手机端据 code 置灰/提示；不预检则 SessionManager 抛的普通错误会被掩码成
 *  -32603，手机端无法区分「忙」与「真失败」。 */
export function assertRemoteIdleForMerge(host: RpcWorktreeFsHost, meta: SessionMeta): void {
  if (meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting') throw new RemoteError(4009, 'busy');
  if (host.deps.sessions.isDispatching(meta.id)) throw new RemoteError(4009, 'busy');
}

/** WorktreeError 的 message 已经 L() 双语化（含 WORKTREE_ 前缀归因），透传给手机端
 *  行内展示；其余错误原样抛（remoteService 统一掩码 -32603）。 */
export function rethrowWorktreeError(err: unknown): never {
  throw err instanceof WorktreeError ? new RemoteError(-32603, err.message.slice(0, 160)) : err;
}

/** worktree.mergePrecheck：预检 + lastRef（末引用 = 无其它会话共享同一隔离检出，
 *  手机端 cleanup 勾选态数据源；SessionSummary 无条目细节算不了）。 */
export async function worktreeMergePrecheckRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeMergePrecheckRpcResult> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  if (!meta.worktree) return { precheck: null, lastRef: false };
  const precheck = await host.deps.sessions.worktreeMergePrecheck(meta.id);
  const lastRef = !host.deps.sessions.list().some((x) => x.id !== meta.id && sharesWorktree(x.worktree, meta.worktree));
  return { precheck, lastRef };
}

/** worktree.mergeApply：隔离区内 merge 基分支（冲突留在隔离区）。 */
export async function worktreeMergeApplyRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeMergeApplyResult> {
  const meta = requireWorktreeSession(host, params);
  assertRemoteIdleForMerge(host, meta);
  try {
    return await host.deps.sessions.worktreeMergeApply(meta.id);
  } catch (err) {
    rethrowWorktreeError(err);
  }
}

/** worktree.mergeAbort：放弃进行中的合并（非 worktree 会话静默，镜像桌面）。 */
export async function worktreeMergeAbortRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  if (!meta.worktree) return {};
  assertRemoteIdleForMerge(host, meta);
  try {
    await host.deps.sessions.worktreeMergeAbort(meta.id);
  } catch (err) {
    rethrowWorktreeError(err);
  }
  return {};
}

/** worktree.mergeFinalize：原子 ff 基分支 + 可选清理回源（cleanup 与 returnToSource
 *  同真由 SessionManager 硬卡口）。成功后显式补推 session.updated —— 冷会话无引擎
 *  热重启、系统公告也不发事件，不补推手机端徽标/cwd 刷新要等下次全量对账。 */
export async function worktreeMergeFinalizeRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeMergeFinalizeResult> {
  const meta = requireWorktreeSession(host, params);
  assertRemoteIdleForMerge(host, meta);
  const cleanup = params.cleanup === true;
  let result: WorktreeMergeFinalizeResult;
  try {
    result = await host.deps.sessions.worktreeMergeFinalize({ sessionId: meta.id, cleanup, returnToSource: cleanup });
  } catch (err) {
    rethrowWorktreeError(err);
  }
  if (result.ok) {
    host.deps.sessions.notifyMetasChanged();
    const fresh = host.deps.sessions.list().find((x) => x.id === meta.id);
    if (fresh && isRemoteVisible(fresh)) host.deps.service.push('session.updated', toSessionSummary(fresh));
    log.info(SCOPE, 'worktree merge finalized via remote', { sessionId: meta.id, cleanup, returned: result.returned });
  }
  return result;
}

/** worktree.pendingSummary：全量轻量待合流汇总（手机端首页「仅看待合流」筛选
 *  数据源）。按 isRemoteVisible 白名单过滤，隐藏会话不出现在表里。 */
export async function worktreePendingSummaryRpc(host: RpcWorktreeFsHost, ctx: RpcCtx): Promise<WorktreePendingSummary> {
  const t0 = Date.now();
  const all = await host.deps.sessions.worktreePendingSummary();
  const probeMs = Date.now() - t0;
  const t1 = Date.now();
  const visible = new Set(host.deps.sessions.list().filter(isRemoteVisible).map((m) => m.id));
  const filtered = Object.fromEntries(Object.entries(all).filter(([id]) => visible.has(id)));
  // 成因：探测了几个 worktree 会话（= 几组 git 进程）、探测阶段花了多久、
  // 返回几条（手机端只关心可见的）。这条是 7.8s 那类调用唯一能自证的口径。
  ctx.diag = { worktrees: Object.keys(all).length, visible: Object.keys(filtered).length, probeMs, filterMs: Date.now() - t1 };
  return filtered;
}

/** worktree.quickCommit：程序化快速提交（手机端抽屉「立即提交」）。 */
export async function worktreeQuickCommitRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<WorktreeQuickCommitResult> {
  const meta = requireWorktreeSession(host, params);
  assertRemoteIdleForMerge(host, meta);
  const title = typeof params.title === 'string' ? str(params.title, 'title', 200).trim() : '';
  if (!title) throw new RemoteError(-32602, 'invalid_params: title');
  try {
    return await host.deps.sessions.worktreeQuickCommit({ sessionId: meta.id, title });
  } catch (err) {
    rethrowWorktreeError(err);
  }
}

/** worktree.mergeDispatch：主进程构建 AI 派发提示词（提交脏仓 / 解决冲突）并经
 *  sessionSend 同链路投递——模板（settings.worktreePrompts）与语言留在桌面单边，
 *  手机端零提示词拷贝。busy 由 sessionSend 自守（4009 → 手机端转排队语义）。 */
export async function worktreeMergeDispatchRpc(host: RpcWorktreeFsHost, params: Record<string, unknown>, ctx: RpcCtx): Promise<{ accepted: true; messageId: string }> {
  const meta = requireWorktreeSession(host, params);
  const kind = params.kind === 'commit' || params.kind === 'conflict' ? params.kind : null;
  if (!kind) throw new RemoteError(-32602, 'invalid_params: kind');
  const title = typeof params.title === 'string' && params.title.trim() ? str(params.title, 'title', 200).trim() : undefined;
  const precheck = await host.deps.sessions.worktreeMergePrecheck(meta.id);
  if (!precheck) throw new RemoteError(-32602, 'not a worktree session');
  const settings = host.deps.settings.get();
  const prompts: string[] =
    kind === 'commit'
      ? precheck.entries
          .filter((e) => e.dirtyFiles.length > 0)
          .map((e, _i, dirty) =>
            // 自定义标题仅单脏仓注入（多仓语义不同无法共用，同桌面面板口径）。
            buildCommitPrompt({ path: e.path }, settings.language, settings.worktreePrompts?.commit, dirty.length === 1 ? title : undefined),
          )
      : precheck.entries
          .filter((e) => e.mergeInProgress)
          .map((e) =>
            buildConflictResolutionPrompt(
              { branch: e.branch, baseBranch: e.baseBranch, path: e.path, conflictFiles: e.unresolvedFiles },
              settings.language,
              settings.worktreePrompts?.conflictResolve,
            ),
          );
  if (prompts.length === 0) throw new RemoteError(-32602, kind === 'commit' ? 'no dirty entries' : 'no merge in progress');
  log.info(SCOPE, 'worktree merge dispatch via remote', { sessionId: meta.id, kind, entries: prompts.length });
  return host.sessionSend({ sessionId: meta.id, text: prompts.join('\n\n'), nonce: randomUUID() }, ctx);
}

/** 已有工作区列表（只给名称、目录数与成员**显示名**；绝对路径不外发）。 */
export function workspaceList(host: RpcWorktreeFsHost): RemoteWorkspaceEntry[] {
  return host.deps.settings.get().workspaces.map(toRemoteWorkspaceEntry);
}

/** workspace.create：手机端新建命名多目录工作区。
 *  只做结构校验；嵌套目录 / 路径规范化 / 重复集合复用等业务规则全部
 *  委托 SessionManager.workspaceCreate（桌面 WorkspaceDialog 同入口）。 */
export async function workspaceCreate(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteWorkspaceCreateResult> {
  let name = '';
  if (params.name !== undefined && params.name !== null) {
    if (typeof params.name !== 'string') throw new RemoteError(-32602, 'invalid_params: name');
    name = params.name.trim().slice(0, 80);
  }
  if (!Array.isArray(params.folders)) throw new RemoteError(-32602, 'invalid_params: folders');
  if (params.folders.length < 2) throw new RemoteError(-32602, 'invalid_params: folders_min');
  if (params.folders.length > 32) throw new RemoteError(-32602, 'invalid_params: too many folders');
  const folders = params.folders.map((raw) => {
    const path = str(raw, 'folders[]', 1024);
    if (path.includes('\0')) throw new RemoteError(-32602, 'invalid_params: folders[]');
    return path;
  });
  const before = host.deps.settings.get();
  try {
    const r = await host.deps.sessions.workspaceCreate({ name, folders });
    log.info(SCOPE, 'workspace created via remote', { workspaceId: r.workspace.id, reused: r.reused, folderCount: r.workspace.folders.length });
    // 新实体落库 → 立刻广播设置快照：桌面侧栏必须当场拿到新 workspaceId，
    // 否则手机端建的会话因 wsIds 匹配不上被降级归进 Projects、自定义名字消失。
    if (r.settings !== before) host.emitSettingsChanged(r.settings, before);
    return {
      workspace: toRemoteWorkspaceEntry(r.workspace),
      reused: r.reused,
    };
  } catch (err) {
    throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 160));
  }
}

/** workspace.rename：手机端重命名工作区实体（桌面侧栏同入口 workspaceRename）。
 *  实体不存在 → 4004（前端据此提示已被移除并刷新列表，而不是笼统的「失败」）。 */
export async function workspaceRename(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteWorkspaceEntry> {
  const id = str(params.id, 'id', 128);
  const name = str(params.name, 'name', 80).trim();
  if (!name) throw new RemoteError(-32602, 'invalid_params: name');
  const before = host.deps.settings.get();
  if (!before.workspaces.some((w) => w.id === id)) throw new RemoteError(4004, 'workspace_not_found');
  try {
    const r = await host.deps.sessions.workspaceRename(id, name);
    log.info(SCOPE, 'workspace renamed via remote', { workspaceId: id });
    if (r.settings !== before) host.emitSettingsChanged(r.settings, before);
    return toRemoteWorkspaceEntry(r.workspace);
  } catch (err) {
    throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 160));
  }
}

/** fs.browse：手机端目录浏览器。缺省 path = 「起始位置」设置的默认起点（主目录 ~ / 根层），
 *  跟随桌面端设置；path '' = 显式回根层（根层按钮不随设置漂移）。
 *  只读列子目录，错误映射为 -32602 + 原因码（dir_not_found / dir_unavailable）。 */
export async function fsBrowse(host: RpcWorktreeFsHost, params: Record<string, unknown>): Promise<RemoteFsListing> {
  const raw = params.path;
  if (raw === undefined || raw === null) return listStart(host.deps.settings.get().folderPickerStart);
  if (raw === '') return listRoots();
  return listDirs(str(raw, 'path', 1024));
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
  const before = host.deps.settings.get();
  try {
    const r = await host.deps.sessions.sessionWorkspaceUpdate({ sessionId: meta.id, ...(members !== undefined ? { members } : {}), ...(activeCwd ? { activeCwd } : {}), ...(workspaceId ? { workspaceId } : {}) });
    log.info(SCOPE, 'session workspace updated via remote', { sessionId: meta.id, ambiguous: !!r.ambiguous, untrusted: !!r.untrusted });
    // 目录集合变更可能新落一个工作区实体（指纹未命中）→ 与 workspace.create 同口径
    // 广播，让桌面侧栏 / 其它手机端立刻拿到新实体（否则同样被降级成项目分组）。
    if (r.settings !== before) host.emitSettingsChanged(r.settings, before);
    return {
      meta: toSafeMeta(r.meta),
      ...(r.ambiguous ? { ambiguous: r.ambiguous.map(toRemoteWorkspaceEntry) } : {}),
      ...(r.untrusted ? { untrusted: r.untrusted } : {}),
    };
  } catch (err) {
    // 桌面该路径抛普通 Error（纯聊天会话/至少一个目录等）：转可读 RPC 错误。
    throw new RemoteError(-32603, (err instanceof Error ? err.message : String(err)).slice(0, 120));
  }
}
