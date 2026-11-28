/**
 * Worktree, workspace, filesystem, file watcher, opener, and attachment IPC domain registration.
 */

import { BrowserWindow, dialog } from 'electron';
import type {
  FsCreateKind,
  FsReplaceRequest,
  FsSearchRequest,
  OpenTarget,
  SessionWorkspaceUpdateRequest,
  WorktreeBranchToWorktreeRequest,
  WorktreeImplementPlanRequest,
  WorktreeInspectRequest,
  WorktreeIsolatePrecheckRequest,
  WorktreeMergeDispatchRequest,
  WorktreeMergeFinalizeRequest,
  WorktreeMigrateRequest,
  WorkspaceCreateRequest,
} from '@shared/ipc';
import { IPC } from '@shared/ipc';
import { DialogDirKey, rememberDirFrom, withRememberedDir } from '../dialogDir';
import { inlineImageDataUrl } from '../engine/attachments';
import { clearWatcher, initFileWatcher, setWatchedFiles } from '../fs/fileWatcher';
import { replaceWorkspaceText } from '../fs/fsReplace';
import { copyEntry, createEntry, deleteEntry, detectOpeners, gitBaseContent, gitStatusWithIgnored, importPaths, isDirectory, listTree, moveEntry, openIn, pathExists, readFilePreview, renameEntry, resolveSessionWorkspaceFile, saveTempAttachment, searchWorkspaceText, writeFileChecked } from '../fs/fsService';
import { handleIpc as handle } from '../util/ipcHandle';
import { nativePickFallback, type IpcRegisterContext } from './types';

export function registerWorktreeIpc({ sessions, settings, apps }: IpcRegisterContext): void {
  // worktree 开关可用性预查与合流/清理编排统一委托 WorktreeAppService（与手机 RPC 同源）。
  handle(IPC.worktreeInspect, (_e, req: WorktreeInspectRequest) => apps.worktree.inspect(req));
  handle(IPC.worktreeDeletePrecheck, (_e, sessionId: string) => apps.worktree.deletePrecheck(sessionId));
  handle(IPC.worktreeCurrentBranch, (_e, sessionId: string) => apps.worktree.currentBranch(sessionId));
  handle(IPC.worktreeMergePrecheck, async (_e, sessionId: string) => (await apps.worktree.precheck(sessionId)).precheck);
  handle(IPC.worktreeMergeApply, (_e, sessionId: string) => apps.worktree.mergeApply(sessionId));
  handle(IPC.worktreeMergeAbort, (_e, sessionId: string) => apps.worktree.mergeAbort(sessionId));
  handle(IPC.worktreeMergeFinalize, (_e, req: WorktreeMergeFinalizeRequest) => apps.worktree.mergeFinalize(req));
  handle(IPC.worktreeMergeDispatch, (_e, req: WorktreeMergeDispatchRequest) => apps.worktree.mergeDispatch(req));
  handle(IPC.worktreePendingSummary, () => apps.worktree.pendingSummary());
  handle(IPC.worktreeQuickCommit, (_e, req: { sessionId: string; title: string }) => apps.worktree.quickCommit(req));
  handle(IPC.worktreeMigrate, (_e, req: WorktreeMigrateRequest) => apps.worktree.migrate(req));
  handle(IPC.worktreeIsolatePrecheck, (_e, req: WorktreeIsolatePrecheckRequest) => apps.worktree.isolatePrecheck(req));
  handle(IPC.worktreeBranchToWorktree, (_e, req: WorktreeBranchToWorktreeRequest) => apps.worktree.branchToWorktree(req));
  handle(IPC.worktreeImplementPlanInWorktree, (_e, req: WorktreeImplementPlanRequest) =>
    apps.worktree.implementPlanInWorktree(req),
  );
  // 隔离工作区管理界面（契约 370）：编排（含会话台账反查）收口在 WorktreeAppService。
  handle(IPC.worktreeManageList, () => apps.worktree.manageList());
  handle(IPC.worktreeManageRemoveCheckout, (_e, req: { path: string; force?: boolean }) =>
    apps.worktree.manageRemoveCheckout(req),
  );
  handle(IPC.worktreeManageDeleteBranch, (_e, req: { repoRoot: string; branch: string; force?: boolean }) =>
    apps.worktree.manageDeleteBranch(req),
  );

  // 工作区实体的增删改经 WorkspaceCatalogAppService 写盘并派发 settings.changed。
  handle(IPC.workspaceCreate, (_e, req: WorkspaceCreateRequest) => apps.workspaceCatalog.workspaceCreate(req));
  handle(IPC.workspaceRename, (_e, id: string, name: string) => apps.workspaceCatalog.workspaceRename(id, name));
  handle(IPC.workspaceRemove, (_e, id: string) => apps.workspaceCatalog.workspaceRemove(id));
  handle(IPC.sessionWorkspaceUpdate, (_e, req: SessionWorkspaceUpdateRequest) =>
    apps.workspaceCatalog.sessionWorkspaceUpdate(req),
  );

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
  // 不随设置漂移）；其余 = 列该目录。统一委托 WorkspaceCatalogAppService。
  handle(IPC.fsBrowse, (_e, p?: string) =>
    p == null
      ? apps.workspaceCatalog.browseStart(settings.get().folderPickerStart)
      : p === ''
        ? apps.workspaceCatalog.browseRoots()
        : apps.workspaceCatalog.browseDirs(p),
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
