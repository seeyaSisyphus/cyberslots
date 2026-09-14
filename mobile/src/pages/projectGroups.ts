/**
 * projectGroups — 手机端「按项目分组」的路径键与分组装配（纯函数）。
 *
 * 分组键必须是规范化的目录身份，不能直接用会话 cwd 的原始字符串：
 * cwd 有两种来源形态 —— realpath 规范化后的反斜杠（普通会话）、git 输出与
 * worktree repoRoot 的正斜杠（worktree 归源项目），大小写与尾斜杠也可能不同。
 * 直接当 key 会把同一目录拆成两个同名分组（历史症状：手机端两个 cyberslots）。
 *
 * 路径键与基名都不再端内自持实现：分组键 = @shared/remote 的 pathKey
 * （正斜杠 + 去尾斜杠 + 小写，与桌面 Sidebar / project.list 同键，契约 78），
 * 展示名 = @shared/format 的 baseName（段末；纯分隔符原样返回）。
 */

import { baseName } from '@shared/format';
import { pathKey } from '@shared/remote';

import type { SessionSummary } from '../rpc/protocol';

/** 原始项目路径：worktree 会话归源项目（worktreeSource），纯聊天为 ''。 */
export function projectRawKey(s: Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>): string {
  if (s.chatMode !== 'work') return '';
  return s.worktreeSource ?? s.cwd ?? '';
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
    const key = raw ? pathKey(raw) : '';
    const hit = groups.get(key);
    if (hit) hit.sessions.push(s);
    else groups.set(key, { raw, sessions: [s] });
  }
  return [...groups.entries()].map(([key, g]) => ({
    key,
    label: key ? baseName(g.raw) : chatLabel,
    sessions: g.sessions,
  }));
}
