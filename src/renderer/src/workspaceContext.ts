/**
 * workspaceContext — renderer 侧会话工作区上下文推导。
 * 会话级 roots 快照（SessionMeta.workspaceRoots）优先；旧数据回退
 * 工作区实体定义。active cwd 始终 = meta.cwd。
 */

import type { SessionMeta, SessionWorktree, WorkspaceInfo } from '@shared/types';
import { pathBaseName, pathKey, sessionProjectKey } from '@shared/remote';
export { pathBaseName, pathKey, sessionProjectKey };

/**
 * 侧栏成员谓词（唯一来源，契约 134）：赛马角色会话（raceId）与 sidechat 临时分支
 * 永远不进侧栏 —— 赛马寄生于宿主对话（🏇 入口查看），sidechat 只活在右侧
 * SideChatPanel。分组管理（成员判定 / 批量归档 / 移除守卫 / 空项目组常驻）与
 * 「全部折叠/展开」的动作目标集合必须与展示口径同源：这些会话用户既看不见也
 * 归档不了，若被算作组内成员，工作区/项目会被永久卡在「组内还有对话」而不能移除。
 *
 * 落点选 `workspaceContext`（而非组件层 `sidebarModel`）：renderer store
 * （`toggleAllProjectsCollapse`）与组件层都要用它，放在两侧共同依赖的
 * 叶子模块才能既单一真源、又不产生 store → components 的反向依赖。
 */
export function isSidebarMember(meta: Pick<SessionMeta, 'raceId' | 'sidechat' | 'derivedKind'>): boolean {
  return !meta.raceId && !meta.sidechat && meta.derivedKind !== 'xagent';
}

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

/**
 * 「全部折叠 / 全部展开」项目动作的**目标集合单一真源**。
 *
 * 侧栏 Projects 一级头的按钮文案判据与 `chatStore.toggleAllProjectsCollapse` 的动作
 * 必须基于完全相同的集合，否则 `hideEmptyGroups` / 归档空项目组等场景会出现
 * 「显示全部折叠、点了却全部展开」的反向动作：
 * 成员口径必须与侧栏项目分组（`sidebarModel.groupSessions`）逐条一致，否则会
 * 出现「隐藏项目影响按钮文案、动作却改不到它」的分叉（契约 134）：
 *   · 非侧栏成员不参与：赛马角色会话（raceId）/ sidechat 临时分支永不进侧栏；
 *   · 置顶会话不参与：置顶区已把它们从项目组移走；
 *   · 归档会话不参与（归档项目组常驻展示，但不属于批量动作目标）；
 *   · 属于现有工作区的会话不参与（它们归 Workspaces 组，由工作区动作负责）；
 *   · 只有 work 会话参与（普通对话即使带 cwd 也归 Chats 组，侧栏不渲染项目组）；
 *   · 项目键经 `pathKey` 归一化（Windows 大小写/斜杠向）。
 */
export function liveProjectKeys(
  sessions: readonly SessionMeta[],
  workspaces: readonly WorkspaceInfo[],
): Set<string> {
  const wsIds = new Set(workspaces.map((w) => w.id));
  const keys = new Set<string>();
  for (const m of sessions) {
    if (!isSidebarMember(m) || m.pinned) continue;
    if (m.archived) continue;
    if (m.chatMode !== 'work') continue;
    if (m.workspaceId && wsIds.has(m.workspaceId)) continue;
    const raw = sessionProjectKey(m);
    if (raw) keys.add(pathKey(raw));
  }
  return keys;
}
