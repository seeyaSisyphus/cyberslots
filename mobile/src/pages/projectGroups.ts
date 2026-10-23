/**
 * projectGroups — 手机端「按位置分组」的路径键与分组装配（纯函数）。
 *
 * 分组键必须是规范化的目录身份，不能直接用会话 cwd 的原始字符串：
 * cwd 有两种来源形态 —— realpath 规范化后的反斜杠（普通会话）、git 输出与
 * worktree repoRoot 的正斜杠（worktree 归源项目），大小写与尾斜杠也可能不同。
 * 直接当 key 会把同一目录拆成两个同名分组（历史症状：手机端两个 cyberslots）。
 *
 * 路径键与基名都不再端内自持实现：分组键 = @shared/remote 的 pathKey
 * （正斜杠 + 去尾斜杠 + 小写，与桌面 Sidebar / project.list 同键，契约 78），
 * 展示名 = @shared/format 的 baseName（段末；纯分隔符原样返回）。
 *
 * 分组优先级（与桌面 Sidebar.groupSessions 同口径）：命名多目录工作区实体
 * 优先于 cwd 项目 —— 工作区会话的 cwd 会随 active 目录切换（`sessionWorkspaceUpdate`
 * 可把 cwd 指到任一成员目录），只按 cwd 分组会让同一个工作区在首页裂成多个
 * 「同名不同组」，且桌面侧自定义的工作区名在手机端永久不可见。
 */

import { baseName } from '@shared/format';
import { pathKey } from '@shared/remote';

import type { RemoteWorkspaceEntry, SessionSummary } from '../rpc/protocol';

/** 原始项目路径：worktree 会话归源项目（worktreeSource），纯聊天为 ''。 */
export function projectRawKey(s: Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>): string {
  if (s.chatMode !== 'work') return '';
  return s.worktreeSource ?? s.cwd ?? '';
}

/** 分组类别：工作区（命名实体）/ 项目（cwd 目录）/ 聊天（无目录）。 */
export type PositionGroupKind = 'workspace' | 'project' | 'chat';

export interface ProjectGroup<T> {
  /** 归一化分组键：折叠状态持久化 / React key 用。工作区组带 `ws:` 前缀，
   *  与项目组的路径键天然不撞（路径键不会以 `ws:` 开头）。 */
  key: string;
  kind: PositionGroupKind;
  /** 工作区实体 id（kind === 'workspace' 时有值）——消费侧据此定位实体，
   *  不必反解 key 的字符串格式。 */
  workspaceId?: string;
  /** 项目组的真实目录路径（非归一化 key）：组头左滑「在此新建对话」直接下发
   *  session.create 的 cwd。worktree 会话归源仓库（projectRawKey 的 worktreeSource 优先），
   *  严禁从 key 反解（key 是 pathKey 归一化产物，大小写与分隔符已失真）。
   *  kind === 'workspace'（走 workspaceId）与 kind === 'chat'（无目录）时缺省。 */
  cwd?: string;
  /** 展示名：工作区取实体名；项目取组内首个（最新）原始路径的末段，保留原始
   *  大小写与写法；聊天取 chatLabel。 */
  label: string;
  /** 工作区实体的目录数（kind === 'workspace' 时有值）——组头「N 目录」徽标用。 */
  folderCount?: number;
  sessions: T[];
}

/** 分组可用的工作区实体投影（`settings.workspaces` 的白名单子集）。
 *  `folders` 是成员**显示名**（路径末段），供组头「N 目录」胶囊点开列清单。 */
export type WorkspaceRef = Pick<RemoteWorkspaceEntry, 'id' | 'name' | 'folderCount' | 'folders'>;

/** 按位置分组：同目录的不同写法（正反斜杠 / 大小写 / 尾斜杠）合并为一组；
 *  组序由传入的已排序列表自然决定（首见即组序）。
 *
 *  workspaceId 指向已删实体（孤儿）时回落 cwd 项目分组 —— 与桌面
 *  `groupSessions` 的 `wsIds.has()` 判据同源：桌面侧同样会把它降级进 Projects，
 *  两端必须给出同一个答案，否则同一会话在两端归属不同。 */
export function groupSessionsByProject<
  T extends Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource' | 'workspaceId'>,
>(sorted: T[], workspaces: ReadonlyArray<WorkspaceRef>, chatLabel = '聊天'): ProjectGroup<T>[] {
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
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
      else groups.set(key, { raw: '', kind: 'workspace', workspaceId: ws.id, label: ws.name, folderCount: ws.folderCount, sessions: [s] });
      continue;
    }
    const raw = projectRawKey(s);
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
    label: g.label ?? (g.kind === 'chat' ? chatLabel : baseName(g.raw)),
    ...(g.folderCount !== undefined ? { folderCount: g.folderCount } : {}),
    sessions: g.sessions,
  }));
}

/** 分组视图「显示无对话分组」时补齐空组：设置里的每个命名工作区、以及全量
 *  会话宇宙里出现过的项目目录都会得到 `sessions: []` 的位置组。默认开关开启
 *  时不要调用 —— 首页保持只渲染有可见会话的组，避免空组抢视线。 */
export function appendEmptyPositionGroups<
  T extends Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource' | 'workspaceId'> & {
    pinned?: boolean;
    updatedAt?: number;
  }
>(
  groups: ProjectGroup<T>[],
  allSessions: ReadonlyArray<T>,
  workspaces: ReadonlyArray<WorkspaceRef>,
): ProjectGroup<T>[] {
  const out = groups.slice();
  const existing = new Set(out.map((g) => g.key));
  // 命名工作区实体即使没有任何会话也保留位置组（与会话无关的实体本身仍是用户资产）。
  for (const ws of workspaces) {
    const key = `ws:${ws.id}`;
    if (existing.has(key)) continue;
    out.push({
      key,
      kind: 'workspace',
      workspaceId: ws.id,
      label: ws.name,
      folderCount: ws.folderCount,
      sessions: [],
    });
    existing.add(key);
  }
  // 项目组从全量会话宇宙（含已归档）反推：项目曾经存在过就保留组头，
  // 与桌面 Sidebar 的「空项目组常驻」口径一致；置顶成员不单独撑组。
  const wsIds = new Set(workspaces.map((w) => w.id));
  const seeds = new Map<string, { raw: string; latest: number }>();
  for (const s of allSessions) {
    if (s.chatMode !== 'work' || s.pinned) continue;
    if (s.workspaceId && wsIds.has(s.workspaceId)) continue;
    const raw = projectRawKey(s);
    if (!raw) continue;
    const key = pathKey(raw);
    if (existing.has(key)) continue;
    const latest = s.updatedAt ?? 0;
    const hit = seeds.get(key);
    if (hit) hit.latest = Math.max(hit.latest, latest);
    else seeds.set(key, { raw, latest });
  }
  for (const [key, seed] of [...seeds.entries()].sort((a, b) => b[1].latest - a[1].latest)) {
    out.push({ key, kind: 'project', cwd: seed.raw, label: baseName(seed.raw), sessions: [] });
  }
  return out;
}
