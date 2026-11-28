/**
 * Project, workspace, worktree, and filesystem RPC route definitions.
 */

import * as worktreeFsHandlers from './rpcWorktreeFsHandlers';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';

export function createWorktreeRoutes(worktreeFsHost: () => worktreeFsHandlers.RpcWorktreeFsHost): RpcRouteTable {
  return defineRpcRoutes({
    'project.list': () => worktreeFsHandlers.projectList(worktreeFsHost()),
    'workspace.list': () => worktreeFsHandlers.workspaceList(worktreeFsHost()),
    'workspace.rename': (params) => worktreeFsHandlers.workspaceRename(worktreeFsHost(), params),
    'worktree.inspect': (params) => worktreeFsHandlers.worktreeInspectRpc(worktreeFsHost(), params),
    'worktree.mergePrecheck': (params) => worktreeFsHandlers.worktreeMergePrecheckRpc(worktreeFsHost(), params),
    'worktree.mergeApply': (params) => worktreeFsHandlers.worktreeMergeApplyRpc(worktreeFsHost(), params),
    'worktree.mergeAbort': (params) => worktreeFsHandlers.worktreeMergeAbortRpc(worktreeFsHost(), params),
    'worktree.mergeFinalize': (params) => worktreeFsHandlers.worktreeMergeFinalizeRpc(worktreeFsHost(), params),
    'worktree.mergeDispatch': (params, ctx) => worktreeFsHandlers.worktreeMergeDispatchRpc(worktreeFsHost(), params, ctx),
    'worktree.pendingSummary': (_params, ctx) => worktreeFsHandlers.worktreePendingSummaryRpc(worktreeFsHost(), ctx),
    'worktree.quickCommit': (params) => worktreeFsHandlers.worktreeQuickCommitRpc(worktreeFsHost(), params),
    'worktree.isolatePrecheck': (params) => worktreeFsHandlers.worktreeIsolatePrecheckRpc(worktreeFsHost(), params),
    'worktree.branchToWorktree': (params) => worktreeFsHandlers.worktreeBranchToWorktreeRpc(worktreeFsHost(), params),
    'worktree.implementPlanInWorktree': (params) => worktreeFsHandlers.worktreeImplementPlanInWorktreeRpc(worktreeFsHost(), params),
    'workspace.create': (params) => worktreeFsHandlers.workspaceCreate(worktreeFsHost(), params),
    'fs.browse': (params) => worktreeFsHandlers.fsBrowse(worktreeFsHost(), params),
    'fs.tree': (params) => worktreeFsHandlers.fsTree(worktreeFsHost(), params),
    'fs.resolve': (params) => worktreeFsHandlers.fsResolve(worktreeFsHost(), params),
    'fs.read': (params) => worktreeFsHandlers.fsRead(worktreeFsHost(), params),
    'fs.exists': (params) => worktreeFsHandlers.fsExists(worktreeFsHost(), params),
    'fs.write': (params) => worktreeFsHandlers.fsWrite(worktreeFsHost(), params),
    'fs.gitStatus': (params) => worktreeFsHandlers.fsGitStatus(worktreeFsHost(), params),
    'fs.gitBase': (params) => worktreeFsHandlers.fsGitBase(worktreeFsHost(), params),
    'session.changesList': (params, ctx) => worktreeFsHandlers.sessionChangesList(worktreeFsHost(), params, ctx),
    'session.changesDiff': (params) => worktreeFsHandlers.sessionChangesDiff(worktreeFsHost(), params),
    'session.undoPreview': (params) => worktreeFsHandlers.sessionUndoPreview(worktreeFsHost(), params),
    'session.undo': (params) => worktreeFsHandlers.sessionUndo(worktreeFsHost(), params),
    'session.workspaceUpdate': (params) => worktreeFsHandlers.sessionWorkspaceUpdate(worktreeFsHost(), params),
  });
}
