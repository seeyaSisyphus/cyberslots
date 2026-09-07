/**
 * workspaceContext — renderer 侧会话工作区上下文推导。
 * 会话级 roots 快照（SessionMeta.workspaceRoots）优先；旧数据回退
 * 工作区实体定义。active cwd 始终 = meta.cwd。
 */

import type { SessionMeta, SessionWorktree, WorkspaceInfo } from '@shared/types';

/** 会话 slot 顺序的根目录列表（不去重排序，保持加入顺序）。 */
export function sessionWorkspaceRoots(meta: SessionMeta | undefined, workspace: WorkspaceInfo | undefined): string[] {
  if (!meta) return [];
  const roots = meta.workspaceRoots?.length
    ? [...meta.workspaceRoots]
    : workspace?.folders.length
      ? [...workspace.folders]
      : meta.chatMode === 'work' && meta.cwd
        ? [meta.cwd]
        : [];
  if (!roots.some((r) => samePath(r, meta.cwd)) && meta.cwd && meta.chatMode === 'work') {
    roots.unshift(meta.cwd);
  }
  return [...new Set(roots)];
}

/** active 优先的候选列表（终端默认、@ 补全等使用）。 */
export function activeFirstRoots(meta: SessionMeta | undefined, workspace: WorkspaceInfo | undefined): string[] {
  const roots = sessionWorkspaceRoots(meta, workspace);
  const active = meta?.cwd;
  if (!active) return roots;
  return [active, ...roots.filter((r) => !samePath(r, active))];
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** 跨平台路径比较键：正斜杠 + 去尾 slash + 小写（Windows 不区分大小写）。
 *  分组/谓词对 cwd 与 worktree repoRoot 混用时必须经此归一 —— cwd 来自
 *  realpath 规范化（反斜杠），repoRoot 来自 git 输出（正斜杠）。 */
export function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 会话的项目分组键：隔离 worktree 会话归进源仓库主工作区根（不另立项目组），
 *  普通会话 = cwd。所有按目录推导项目组的点位统一走这里。 */
export function sessionProjectKey(meta: SessionMeta): string {
  return meta.worktree?.entries[0]?.repoRoot ?? meta.cwd;
}

/** 两个 worktree 身份是否共享同一检出（entries 路径相交）—— 换引擎/sidechat
 *  分支与原会话共享同一隔离区（fork 是独立检出）。与主进程 WorktreeService.sharesWorktree 同口径。 */
export function sharesWorktreePath(a: SessionWorktree | undefined, b: SessionWorktree | undefined): boolean {
  if (!a || !b) return false;
  return a.entries.some((ea) => b.entries.some((eb) => pathKey(ea.path) === pathKey(eb.path)));
}

/** 末引用判定（合流 cleanup 选项可用性）：store 里没有别的会话共享同一检出
 *  （换引擎/sidechat 分支仍挂着就算非末引用，cleanup 会被主进程拒）才算末引用。 */
export function isLastWorktreeRef(sessions: SessionMeta[], sessionId: string, wt: SessionWorktree): boolean {
  return !sessions.some((m) => m.id !== sessionId && sharesWorktreePath(m.worktree, wt));
}

/** worktree 会话的显示路径反映射：生效路径（隔离检出内）→ 用户侧源目录。
 *  头部路径胶囊等展示位用——内部检出路径（userData\worktrees\…）是实现细节，
 *  分支 chip 已承担隔离身份展示。未命中（直通目录/普通会话）恒等返回。 */
export function worktreeDisplayRoot(wt: SessionWorktree | undefined, root: string): string {
  if (!wt) return root;
  const key = pathKey(root);
  const e = wt.entries.find((en) => {
    const effective = en.relCwd ? `${pathKey(en.path)}/${en.relCwd}` : pathKey(en.path);
    return effective === key;
  });
  return e ? e.sourceRepo : root;
}
