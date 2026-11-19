/**
 * sessionTree — 双端会话树形编排、折叠过滤、导轨线与位置分组的纯函数真源（SSOT）。
 *
 * 契约依据：
 *  - 契约 157 / 291：桌面端树形导轨线几何（`RAIL_BASE_X=15`、`RAIL_STEP=24`、`RAIL_LEAD_W=9`）
 *    与双端祖先穿透防断线（`pass` / `hasAncestorSibling`）。
 *  - 契约 183：全量家族宇宙装配（`mergeSessionUniverse`）+ 沿 `parentId` 链穿透归档/隐藏父级
 *    自动挂靠最近存活祖先。
 *  - 契约 202：桌面侧栏（`sidebarModel`）、桌面/手机会话选择器（`SessionPickerModal`/`SessionPickerSheet`）、
 *    手机首页（`sessionTree`/`projectGroups`）与双端自动任务绑定目标树共用同一套纯函数实现，零重复副本。
 */

import { baseName } from './format';
import { pathKey } from './remote';

// ------------------------------------------------------------------ 宇宙装配

/**
 * 合并可见会话与隐藏/归档会话为全量家族宇宙（契约 183）：
 * 同 id 以展示集为准不重复，隐藏集仅补齐缺失的血统节点；非数组输入安全兜底。
 */
export function mergeSessionUniverse<T extends { id: string }>(
  displaySessions: readonly T[] | null | undefined,
  hiddenSessions?: readonly T[] | null | undefined,
): T[] {
  const out: T[] = Array.isArray(displaySessions) ? [...displaySessions] : [];
  const seen = new Set(out.map((s) => s.id));
  for (const s of Array.isArray(hiddenSessions) ? hiddenSessions : []) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  return out;
}

// ------------------------------------------------------------------ 树形编排

export interface TreeSessionInput {
  id: string;
  parentId?: string;
  engine?: string;
}

export interface ArrangeSessionTreeOptions {
  /** 允许的最大嵌套深度（桌面端默认 3，移动端主页/选择器传 2）。 */
  maxDepth?: number;
}

export interface ArrangedTreeNode<T extends TreeSessionInput = TreeSessionInput> {
  item: T;
  depth: number;
  isBranch: boolean;
  hasChildren: boolean;
  childrenCount: number;
  childrenIds: string[];
  isLastChild: boolean;
  parentEngine?: T['engine'];
}

/**
 * 将同组可见会话沿 `parentId` 链编排为带层级深度的深度优先展开序列：
 *  - 父节点已归档或被筛选隐藏时，沿 `allSessions` 祖先链穿透上溯到最近存活可见祖先；
 *  - 整条祖先链不可见或存在循环依赖时安全降级为 root（depth=0）；
 *  - 严格保持输入序列内的同级兄弟先后次序，并用兜底扫描确保成环孤岛零漏单。
 */
export function arrangeSessionTree<T extends TreeSessionInput>(
  sessions: readonly T[],
  allSessions: readonly T[],
  options?: ArrangeSessionTreeOptions,
): ArrangedTreeNode<T>[] {
  const maxDepth = Math.max(0, options?.maxDepth ?? 3);
  const visibleIds = new Set(sessions.map((s) => s.id));
  const byId = new Map<string, T>(allSessions.map((s) => [s.id, s]));
  const byParent = new Map<string, T[]>();
  const roots: T[] = [];

  const nearestAncestor = (s: T): string | null => {
    let cur: string | undefined = s.parentId;
    const chain: string[] = [];
    const seen = new Set<string>([s.id]);
    while (cur) {
      if (seen.has(cur)) return null;
      seen.add(cur);
      chain.push(cur);
      cur = byId.get(cur)?.parentId;
    }
    for (const id of chain) {
      if (visibleIds.has(id)) return id;
    }
    return null;
  };

  for (const s of sessions) {
    const anchor = nearestAncestor(s);
    if (anchor) {
      const children = byParent.get(anchor);
      if (children) children.push(s);
      else byParent.set(anchor, [s]);
    } else {
      roots.push(s);
    }
  }

  const collectDescendantIds = (rootId: string): string[] => {
    const result: string[] = [];
    const queue = [...(byParent.get(rootId) ?? [])];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (visited.has(curr.id)) continue;
      visited.add(curr.id);
      result.push(curr.id);
      const kids = byParent.get(curr.id);
      if (kids) queue.push(...kids);
    }
    return result;
  };

  const out: ArrangedTreeNode<T>[] = [];
  const globalVisited = new Set<string>();

  const walk = (item: T, depth: number, stack: Set<string>, isLastChild: boolean): void => {
    if (stack.has(item.id) || globalVisited.has(item.id)) return;
    stack.add(item.id);
    globalVisited.add(item.id);

    const children = byParent.get(item.id) ?? [];
    const directParent = item.parentId ? byId.get(item.parentId) : undefined;

    out.push({
      item,
      depth,
      isBranch: depth > 0,
      hasChildren: children.length > 0,
      childrenCount: children.length,
      childrenIds: collectDescendantIds(item.id),
      isLastChild,
      parentEngine: directParent?.engine,
    });

    const nextDepth = Math.min(depth + 1, maxDepth);
    children.forEach((child, index) => {
      walk(child, nextDepth, stack, index === children.length - 1);
    });

    stack.delete(item.id);
  };

  for (const r of roots) {
    walk(r, 0, new Set(), false);
  }

  // 兜底补齐：防止孤立成环节点在 roots 阶段被跳过导致漏单。
  if (out.length < sessions.length) {
    for (const s of sessions) {
      if (!globalVisited.has(s.id)) {
        walk(s, 0, new Set(), false);
      }
    }
  }

  return out;
}

// ------------------------------------------------------------------ 折叠过滤

/** 沿深度栈过滤被父级折叠隐藏的后代行，并保留每行的 `childrenCollapsed` 状态。 */
export function filterCollapsedTree<
  T extends { item: { id: string }; depth: number; hasChildren: boolean },
>(
  rows: readonly T[],
  collapsedIds: ReadonlySet<string>,
): Array<T & { childrenCollapsed: boolean }> {
  const stack: { depth: number; collapsed: boolean }[] = [];
  const result: Array<T & { childrenCollapsed: boolean }> = [];

  for (const row of rows) {
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top || top.depth < row.depth) break;
      stack.pop();
    }
    const hidden = stack.some((e) => e.collapsed);
    const childrenCollapsed = collapsedIds.has(row.item.id);
    if (!hidden) {
      result.push({
        ...row,
        childrenCollapsed,
      });
    }
    stack.push({ depth: row.depth, collapsed: childrenCollapsed });
  }

  return result;
}

// ------------------------------------------------------------------ 导轨计算

export interface RailLine {
  /** 干线层级（1 表示 depth 0 延伸到 depth 1，2 表示 depth 1 延伸到 depth 2 ...） */
  level: number;
  /** 'branch' 表示当前行有拐弯引线接入；'pass' 表示祖先贯穿直垂线 */
  kind: 'branch' | 'pass';
  /** 对 'branch'，后续仍有同父级兄弟分支时竖线继续向下延伸至行底 */
  continueDown?: boolean;
}

export const RAIL_BASE_X = 15;
export const RAIL_STEP = 24;
/** 拐弯横向引线宽度：精准衔接缩进卡片左边缘（RAIL_BASE_X + RAIL_LEAD_W === RAIL_STEP = 24px） */
export const RAIL_LEAD_W = 9;
export const RAIL_LINE_COLOR = 'color-mix(in srgb, var(--ink) 12%, transparent)';

/**
 * 为桌面端可见会话树计算每一行需要绘制的导轨线（祖先贯穿轴线 + 当前级接入拐弯线）。
 * 深度 D = 0 的根会话无导轨线；深度 D > 0 的分支会话按层级生成连接线与贯穿线。
 */
export function computeTreeRailLines(
  items: ReadonlyArray<{ row: { depth: number } }>,
  depthOffset = 0,
): RailLine[][] {
  const n = items.length;
  const result: RailLine[][] = [];

  for (let i = 0; i < n; i++) {
    const depth = items[i]!.row.depth + depthOffset;
    if (depth <= 0) {
      result.push([]);
      continue;
    }

    const lines: RailLine[] = [];

    for (let a = 1; a < depth; a++) {
      let hasLaterSibling = false;
      for (let j = i + 1; j < n; j++) {
        const d = items[j]!.row.depth + depthOffset;
        if (d < a) break;
        if (d === a) {
          hasLaterSibling = true;
          break;
        }
      }
      if (hasLaterSibling) {
        lines.push({ level: a, kind: 'pass' });
      }
    }

    let continueDown = false;
    for (let j = i + 1; j < n; j++) {
      const d = items[j]!.row.depth + depthOffset;
      if (d < depth) break;
      if (d === depth) {
        continueDown = true;
        break;
      }
    }
    lines.push({ level: depth, kind: 'branch', continueDown });

    result.push(lines);
  }

  return result;
}

export interface MobileRailProps {
  isLastChild: boolean;
  hasAncestorSibling: boolean;
}

/**
 * 沿可见行列表动态推导移动端导轨连续性元数据（祖先穿透与末尾收口，契约 157）。
 */
export function computeMobileRailProps(
  visibleRows: ReadonlyArray<{ depth: number }>,
): MobileRailProps[] {
  const n = visibleRows.length;
  const result: MobileRailProps[] = [];

  for (let i = 0; i < n; i++) {
    const depth = visibleRows[i]!.depth;
    if (depth <= 0) {
      result.push({ isLastChild: false, hasAncestorSibling: false });
      continue;
    }

    let hasAncestorSibling = false;
    if (depth >= 2) {
      for (let j = i + 1; j < n; j++) {
        const d = visibleRows[j]!.depth;
        if (d < 1) break;
        if (d === 1) {
          hasAncestorSibling = true;
          break;
        }
      }
    }

    let isLastChild = true;
    for (let j = i + 1; j < n; j++) {
      const d = visibleRows[j]!.depth;
      if (d < depth) break;
      if (d === depth) {
        isLastChild = false;
        break;
      }
    }

    result.push({ isLastChild, hasAncestorSibling });
  }

  return result;
}

// ------------------------------------------------------------------ 位置分组

export type PositionGroupKind = 'workspace' | 'project' | 'chat';

export interface PositionWorkspaceRef {
  id: string;
  name: string;
  folderCount?: number;
  folders?: string[];
}

export interface PositionSessionInput {
  chatMode: 'chat' | 'work';
  cwd?: string;
  workspaceId?: string;
}

export interface PositionSessionGroup<T> {
  /** 归一化分组键：工作区为 `ws:<id>`，项目为 `pathKey(...)`，聊天为空串 `''`。 */
  key: string;
  kind: PositionGroupKind;
  workspaceId?: string;
  /** 项目组的原始目录路径（用于新建/展示，严禁从归一化 `key` 反解）；仅 `kind==='project'` 且非空时存在。 */
  cwd?: string;
  label: string;
  folderCount?: number;
  sessions: T[];
}

export interface GroupSessionsByPositionOptions<
  T extends PositionSessionInput,
  W extends PositionWorkspaceRef = PositionWorkspaceRef,
> {
  chatLabel: string;
  /** 自定义项目原始目录推导（例如桌面 `sessionProjectKey(m)` 或手机 `worktreeSource ?? cwd`）。 */
  projectKeyOf?: (session: T) => string;
  /** 自定义工作区显示名投影（例如桌面 `projectWorkspaceName`）。 */
  workspaceLabelOf?: (workspace: W) => string;
}

/**
 * 按位置分组（工作区 → 项目目录 → 聊天）：
 *  - 命名工作区实体优先于 cwd；workspaceId 为孤儿（不在 workspaces 列表）时平滑回落项目组；
 *  - 同目录不同斜杠/大小写/尾斜杠经 `pathKey` 合并为同一项目组，`cwd` 保留组内首条原始写法；
 *  - 组序由 `sorted` 首见顺序自然决定。
 */
export function groupSessionsByPosition<
  T extends PositionSessionInput,
  W extends PositionWorkspaceRef = PositionWorkspaceRef,
>(
  sorted: readonly T[],
  workspaces: ReadonlyArray<W>,
  options: GroupSessionsByPositionOptions<T, W>,
): PositionSessionGroup<T>[] {
  const wsById = new Map(workspaces.map((w) => [w.id, w] as const));
  const groups = new Map<
    string,
    { raw: string; kind: PositionGroupKind; workspaceId?: string; label?: string; folderCount?: number; sessions: T[] }
  >();

  for (const s of sorted) {
    const ws = s.workspaceId ? wsById.get(s.workspaceId) : undefined;
    if (ws) {
      const key = `ws:${ws.id}`;
      const hit = groups.get(key);
      if (hit) hit.sessions.push(s);
      else {
        groups.set(key, {
          raw: '',
          kind: 'workspace',
          workspaceId: ws.id,
          label: options.workspaceLabelOf ? options.workspaceLabelOf(ws) : ws.name,
          folderCount: ws.folderCount ?? ws.folders?.length,
          sessions: [s],
        });
      }
      continue;
    }

    const raw = s.chatMode === 'work' ? (options.projectKeyOf ? options.projectKeyOf(s) : s.cwd ?? '') : '';
    const key = raw ? pathKey(raw) : '';
    const hit = groups.get(key);
    if (hit) hit.sessions.push(s);
    else groups.set(key, { raw, kind: key ? 'project' : 'chat', sessions: [s] });
  }

  return [...groups.entries()].map(([key, g]) => ({
    key,
    kind: g.kind,
    ...(g.workspaceId !== undefined ? { workspaceId: g.workspaceId } : {}),
    ...(g.kind === 'project' && g.raw ? { cwd: g.raw } : {}),
    label: g.label ?? (g.kind === 'chat' ? options.chatLabel : baseName(g.raw)),
    ...(g.folderCount !== undefined ? { folderCount: g.folderCount } : {}),
    sessions: g.sessions,
  }));
}

/**
 * 判定单条会话是否属于给定的位置分组（与 `groupSessionsByPosition` 共享同一分流逻辑）：
 * 供归档组头「清空本组」等实时快照对账场景复用，杜绝分组渲染与批量操作成员谓词漂移。
 */
export function matchesPositionGroup<T extends PositionSessionInput>(
  session: T,
  group: Pick<PositionSessionGroup<unknown>, 'key' | 'kind' | 'workspaceId'>,
  validWorkspaceIds: ReadonlySet<string>,
  projectKeyOf?: (session: T) => string,
): boolean {
  if (session.workspaceId && validWorkspaceIds.has(session.workspaceId)) {
    return group.kind === 'workspace' && session.workspaceId === group.workspaceId;
  }
  if (group.kind === 'workspace') return false;
  const raw = session.chatMode === 'work' ? (projectKeyOf ? projectKeyOf(session) : session.cwd ?? '') : '';
  const key = raw ? pathKey(raw) : '';
  return group.kind === 'project' ? Boolean(key) && key === group.key : !key;
}

export type ArchiveTimestampBasis = 'archived' | 'updated' | 'created' | 'title';

/**
 * 归档会话列表行右侧相对时间戳取值（双端同源）：
 *  - 按归档时间排（`archived`）→ `archivedAt ?? updatedAt`（消除组内按归档时间排却展示旧 updatedAt 导致的视觉倒挂）；
 *  - 按创建时间排（`created`）→ `createdAt ?? updatedAt`；
 *  - 其余（更新时间 / 标题）→ `updatedAt`。
 */
export function archivedDisplayTimestamp(
  session: { updatedAt: number; archivedAt?: number; createdAt?: number },
  basis: ArchiveTimestampBasis,
): number {
  if (basis === 'archived') return session.archivedAt ?? session.updatedAt;
  if (basis === 'created') return session.createdAt ?? session.updatedAt;
  return session.updatedAt;
}
