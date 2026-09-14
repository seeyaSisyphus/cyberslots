/**
 * projectGroups — 手机端「按项目分组」的路径键与分组装配（纯函数）。
 *
 * 分组键必须是规范化的目录身份，不能直接用会话 cwd 的原始字符串：
 * cwd 有两种来源形态 —— realpath 规范化后的反斜杠（普通会话）、git 输出与
 * worktree repoRoot 的正斜杠（worktree 归源项目），大小写与尾斜杠也可能不同。
 * 直接当 key 会把同一目录拆成两个同名分组（历史症状：手机端两个 cyberslots）。
 *
 * 归一化口径与主机侧 @shared/remote 的 pathKey、桌面 Sidebar / project.list
 * 一致（正斜杠 + 去尾斜杠 + 小写），三处同源，避免再次漂移。
 */

import type { SessionSummary } from '../rpc/protocol';

/** 原始项目路径：worktree 会话归源项目（worktreeSource），纯聊天为 ''。 */
export function projectRawKey(s: Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>): string {
  if (s.chatMode !== 'work') return '';
  return s.worktreeSource ?? s.cwd ?? '';
}

/** 跨平台路径比较键：反斜杠 → 正斜杠、去尾斜杠、小写（Windows 不区分大小写）。 */
export function projectPathKey(p: string): string {
  let s = p.split('\\').join('/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s.toLowerCase();
}

/** 路径基名（与桌面 @shared/remote 的 pathBaseName 同口径）。
 *  先剥尾分隔符再取末段；末段为空回退剥离后的路径本身 —— 磁盘根 C:\ → C:、
 *  POSIX 根 / → /，避免尾分隔符路径派生出空标题。 */
export function pathBaseName(p: string): string {
  let s = p;
  while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) s = s.slice(0, -1);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return (i >= 0 ? s.slice(i + 1) : s) || s;
}

export interface ProjectGroup<T> {
  /** 归一化分组键：折叠状态持久化 / React key 用。 */
  key: string;
  /** 展示名：取组内首个（最新）原始路径的末段，保留原始大小写与写法。 */
  label: string;
  sessions: T[];
}

/** 按项目分组：同目录的不同写法（正反斜杠 / 大小写 / 尾斜杠）合并为一组；
 *  组序由传入的已排序列表自然决定（首见即组序）。 */
export function groupSessionsByProject<T extends Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>>(
  sorted: T[],
  chatLabel = '聊天',
): ProjectGroup<T>[] {
  const groups = new Map<string, { raw: string; sessions: T[] }>();
  for (const s of sorted) {
    const raw = projectRawKey(s);
    const key = raw ? projectPathKey(raw) : '';
    const hit = groups.get(key);
    if (hit) hit.sessions.push(s);
    else groups.set(key, { raw, sessions: [s] });
  }
  return [...groups.entries()].map(([key, g]) => ({
    key,
    label: key ? pathBaseName(g.raw) : chatLabel,
    sessions: g.sessions,
  }));
}
