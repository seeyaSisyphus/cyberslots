/**
 * Worktree, workspace, filesystem, file watcher, opener, and attachment IPC domain registration.
 */

import { BrowserWindow, dialog } from 'electron';
import type { FsCreateKind, FsReplaceRequest, FsSearchRequest, OpenTarget, SessionWorkspaceUpdateRequest, WorktreeInspectRequest, WorktreeMergeFinalizeRequest, WorktreeMigrateRequest, WorkspaceCreateRequest } from '@shared/ipc';
import { IPC } from '@shared/ipc';
import { DialogDirKey, rememberDirFrom, withRememberedDir } from '../dialogDir';
import { inlineImageDataUrl } from '../engine/attachments';
import { listDirs, listRoots, listStart } from '../fs/browse';
import { clearWatcher, initFileWatcher, setWatchedFiles } from '../fs/fileWatcher';
import { replaceWorkspaceText } from '../fs/fsReplace';
import { copyEntry, createEntry, deleteEntry, detectOpeners, gitBaseContent, gitStatusWithIgnored, importPaths, isDirectory, listTree, moveEntry, openIn, pathExists, readFilePreview, renameEntry, resolveSessionWorkspaceFile, saveTempAttachment, searchWorkspaceText, writeFileChecked } from '../fs/fsService';
import { handleIpc as handle } from '../util/ipcHandle';
import { worktreeService } from '../worktree/WorktreeService';
import { nativePickFallback, type IpcRegisterContext } from './types';

export function registerWorktreeIpc({ sessions, settings, broadcastSettings }: IpcRegisterContext): void {
  // worktree 开关可用性预查：工作区按实体目录集逐目录判定，项目按 cwd。
  handle(IPC.worktreeInspect, (_e, req: WorktreeInspectRequest) => {
    const ws = req.workspaceId ? settings.get().workspaces.find((w) => w.id === req.workspaceId) : undefined;
    const folders = ws ? ws.folders : req.cwd ? [req.cwd] : [];
    return worktreeService.inspect(folders);
  });
  handle(IPC.worktreeDeletePrecheck, (_e, sessionId: string) => sessions.worktreeDeletePrecheck(sessionId));
  handle(IPC.worktreeCurrentBranch, (_e, sessionId: string) => sessions.worktreeCurrentBranch(sessionId));
  handle(IPC.worktreeMergePrecheck, (_e, sessionId: string) => sessions.worktreeMergePrecheck(sessionId));
  handle(IPC.worktreeMergeApply, (_e, sessionId: string) => sessions.worktreeMergeApply(sessionId));
  handle(IPC.worktreeMergeAbort, (_e, sessionId: string) => sessions.worktreeMergeAbort(sessionId));
  handle(IPC.worktreeMergeFinalize, (_e, req: WorktreeMergeFinalizeRequest) => sessions.worktreeMergeFinalize(req));
  handle(IPC.worktreePendingSummary, () => sessions.worktreePendingSummary());
  handle(IPC.worktreeQuickCommit, (_e, req: { sessionId: string; title: string }) => sessions.worktreeQuickCommit(req));
  handle(IPC.worktreeMigrate, (_e, req: WorktreeMigrateRequest) => sessions.worktreeMigrate(req));
  // 隔离工作区管理界面（契约 370）：编排（含会话台账反查）在 SessionManager。
  handle(IPC.worktreeManageList, () => sessions.worktreeManageList());
  handle(IPC.worktreeManageRemoveCheckout, (_e, req: { path: string; force?: boolean }) => sessions.worktreeManageRemoveCheckout(req));
  handle(IPC.worktreeManageDeleteBranch, (_e, req: { repoRoot: string; branch: string; force?: boolean }) => sessions.worktreeManageDeleteBranch(req));

  // 工作区实体的增删改都要广播设置快照：手机端首页按 workspaceId 聚合分组、
  // 创建抽屉列实体，都只认 settings 投影 —— 桌面改完不推，手机端会一直显示
  // 旧名字（或把已删实体当有效分组键），直到下次重启才自愈。
  handle(IPC.workspaceCreate, async (_e, req: WorkspaceCreateRequest) => {
    const before = settings.get();
    const r = await sessions.workspaceCreate(req);
    // 目录集合命中已有实体（reused）时 settings 原样返回：不必推一条等价快照。
    if (r.settings !== before) broadcastSettings?.(r.settings);
    return r;
  });
  handle(IPC.workspaceRename, async (_e, id: string, name: string) => {
    const r = await sessions.workspaceRename(id, name);
    broadcastSettings?.(r.settings);
    return r;
  });
  handle(IPC.workspaceRemove, (_e, id: string) => {
    const next = sessions.workspaceRemove(id);
    broadcastSettings?.(next);
    return next;
  });
  handle(IPC.sessionWorkspaceUpdate, async (_e, req: SessionWorkspaceUpdateRequest) => {
    // 目录集合变更可能新落一个工作区实体（指纹未命中）：与 workspace.* 同口径广播，
    // 手机端首页的分组名与创建抽屉列表当场跟上。
    // 不做「引用变了才推」判定 —— settings.set 恒定返回新对象，那样的判定恒真只是噪音。
    const r = await sessions.sessionWorkspaceUpdate(req);
    broadcastSettings?.(r.settings);
    return r;
  });

  handle(IPC.dialogPickFolder, async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    // Electron 43 起不传 defaultPath 会强制从「下载」目录起，且 OS 不再记忆上次目录
    // （见 dialogDir 模块注释）；这里回填本进程记住的上次选择，恢复旧行为。
    const opts = {
      ...withRememberedDir(DialogDirKey.PickFolder, nativePickFallback(settings)),
      properties: ['openDirectory' as const],
    };
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    rememberDirFrom(DialogDirKey.PickFolder, result);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  // 缺省 path = 「起始位置」设置的默认起点（主目录 / 根层）；'' = 显式回根层（「此电脑」按钮，
  // 不随设置漂移）；其余 = 列该目录。
  handle(IPC.fsBrowse, (_e, p?: string) =>
    p == null ? listStart(settings.get().folderPickerStart) : p === '' ? listRoots() : listDirs(p),
  );
  handle(IPC.fsTree, (_e, root: string, sub?: string) => listTree(root, sub));
  handle(IPC.fsRead, (_e, path: string, full?: boolean) => readFilePreview(path, full));
  handle(IPC.fsSearch, (_e, root: string, req?: FsSearchRequest) => searchWorkspaceText(root, req));
  // 工作区文本替换：与 fsWrite 共用同一份 fsGuard 写入门禁，逐文件回执。
  handle(IPC.fsReplace, (_e, root: string, req: FsReplaceRequest) =>
    replaceWorkspaceText(root, req, settings.get().fsGuard),
  );
  handle(IPC.fsWrite, (_e, path: string, text: string, root: string) =>
    writeFileChecked(path, text, root, settings.get().fsGuard),
  );
  handle(IPC.fsGitStatus, (_e, root: string) => gitStatusWithIgnored(root));
  handle(IPC.gitBaseContent, (_e, root: string, path: string) => gitBaseContent(root, path));
  handle(IPC.fsImport, (_e, root: string, srcPaths: string[]) => importPaths(root, srcPaths));
  handle(IPC.fsIsDir, (_e, path: string) => isDirectory(path));
  // 存在性探针：ENOENT → false；权限/网络盘等其它错误原样抛出（渲染层按
  // 「无法确认」处理，不据此关闭预览）。
  handle(IPC.fsExists, (_e, path: string) => pathExists(path));
  // 已打开文件的外部变更监视：渲染层声明「当前关心哪些文件」（覆盖式），
  // 主进程按父目录共享 watcher、stat 指纹确认、去抖后推 fs:file-changed。
  // 监视器本身不读文件内容，只发「这个路径变了」的通知。
  initFileWatcher((paths) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isLoading()) continue;
      w.webContents.send(IPC.fsFileChanged, paths);
    }
  });
  // 窗口销毁即摘订阅：否则关掉的面板会永久占着目录 watcher（句柄泄漏）。
  const watchOwnersHooked = new Set<number>();
  handle(IPC.fsWatch, (e, paths: string[]) => {
    const id = e.sender.id;
    if (!watchOwnersHooked.has(id)) {
      watchOwnersHooked.add(id);
      e.sender.once('destroyed', () => {
        watchOwnersHooked.delete(id);
        clearWatcher(id);
      });
    }
    setWatchedFiles(id, paths);
  });
  // 文件魔法贴解析：按会话全部工作区根解析（不是只认 active cwd）。核心逻辑
  // 收口在 resolveSessionWorkspaceFile（可单测），handler 只做会话查找。
  handle(IPC.fsResolve, (_e, sessionId: string, rawPath: string) => {
    const meta = sessions.list().find((m) => m.id === sessionId);
    return meta && typeof rawPath === 'string' ? resolveSessionWorkspaceFile(meta, rawPath) : null;
  });
  handle(IPC.fsRename, (_e, root: string, oldPath: string, newName: string) => renameEntry(root, oldPath, newName));
  handle(IPC.fsMove, (_e, root: string, oldPath: string, destDir: string) => moveEntry(root, oldPath, destDir));
  handle(IPC.fsCopy, (_e, root: string, oldPath: string, destDir: string) => copyEntry(root, oldPath, destDir));
  handle(IPC.fsDelete, (_e, root: string, path: string) => deleteEntry(root, path));
  handle(IPC.fsCreate, (_e, root: string, parentDir: string, name: string, kind: FsCreateKind) =>
    createEntry(root, parentDir, name, kind, settings.get().fsGuard),
  );
  handle(IPC.openIn, (_e, target: OpenTarget, path: string) => openIn(target, path));
  handle(IPC.openersDetect, (_e, force?: boolean) => detectOpeners(force));
  handle(IPC.attachmentSaveTemp, (_e, bytes: Uint8Array, ext: string) => saveTempAttachment(bytes, ext));
  handle(IPC.attachmentDataUrl, (_e, path: string) => inlineImageDataUrl(path) ?? null);
}
