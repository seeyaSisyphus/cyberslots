/**
 * workspaceContext — renderer 侧会话工作区上下文推导。
 * 会话级 roots 快照（SessionMeta.workspaceRoots）优先；旧数据回退
 * 工作区实体定义。active cwd 始终 = meta.cwd。
 */

import type { SessionMeta, WorkspaceInfo } from '@shared/types';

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
  const norm = (p: string): string =>
    p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}
