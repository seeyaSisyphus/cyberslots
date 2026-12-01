/**
 * pathRebase — 数据目录迁移后的持久化数据路径改写（纯函数，不 import electron）。
 *
 * 迁移把整个 userData 复制到新目录，文件本体都在，但持久化数据里嵌的是
 * 旧绝对路径（消息 attachments / 魔法贴标记、cron 任务附件、赛马附件、
 * scratch 会话 cwd、outbox 排队消息）。本模块在复制完成后、指针写入前，
 * 把新目录下这些文件里的旧前缀统一改写为新前缀，一次性根治路径失效。
 *
 * 全量输入注入（oldRoot/newRoot 参数化），可直接 vitest —— 与 skillStore.ts
 * 同款约定。任何文件级失败由调用方（dataDir.migrateDataDir）兜底：warn 后
 * 继续，绝不阻断迁移。
 */

import { win32 } from 'node:path';

import type { CronTask, QueuedMessage, SessionMeta, UnifiedMessage } from '@shared/types';
import type { RaceGroup } from '@shared/race';

import { pathOps } from '../util/pathFlavor';

export interface PathRebaseOptions {
  caseInsensitive?: boolean;
}

/** 该路径是否按 Windows 语义比较（宿主 Windows，或路径本身是 Windows 形态）。
 *  后者让 `D:\…` 这类**持久化数据里嵌的跨平台路径**在 Linux 宿主上也能正确改写
 *  （迁移可能在另一平台执行；语义只看字符串，不看宿主）。 */
function winLike(p: string): boolean {
  return pathOps(p) === win32;
}

/** 路径比较键：分隔符统一；Windows 语义下大小写不敏感。
 *
 *  **刻意不用 `pathFlavor.pathKeyOf`**：这里比较的是持久化数据里**原始嵌入**的
 *  路径前缀，并用 `findPrefixEnd` 保留命中后的原分隔符/大小写文本；`pathKeyOf`
 *  会 `resolve`（折叠 `.`/`..`、补 cwd）并统一正斜杠，改写结果就不再是原前缀的
 *  字面替换。故本模块只复用 flavor 判定，不复用目录身份键。 */
function pathKey(p: string, windowsSemantics = winLike(p), caseInsensitive = windowsSemantics): string {
  const normalized = (windowsSemantics ? p.split('/').join('\\') : p).normalize('NFC');
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/** 前缀命中时替换目录段，保留余下部分原分隔符形态；非命中原样返回。 */
export function rebasePath(p: string, oldRoot: string, newRoot: string, options: PathRebaseOptions = {}): string {
  if (!p || !oldRoot || !newRoot) return p;
  const winMode = winLike(oldRoot) || winLike(p);
  const sepCheck = winMode ? '\\' : '/';
  const insensitive = options.caseInsensitive ?? winMode;
  const oldKey = pathKey(oldRoot, winMode, insensitive).replace(winMode ? /[\\/]+$/ : /\/+$/, '');
  const pKey = pathKey(p, winMode, insensitive);
  if (pKey !== oldKey && !pKey.startsWith(oldKey + sepCheck)) return p;
  if (pKey === oldKey) return newRoot;
  // 余下部分从原路径截取（含前缀后的分隔符，保留原分隔符形态）。
  const end = findPrefixEnd(p, oldRoot, winMode, insensitive);
  const rest = p.slice(end);
  const root = newRoot.replace(/[\\/]+$/, '');
  // 前缀后紧跟分隔符（end 已跳过分隔符）→ 按目标根形态补回分隔符；rest 以分隔符开头直接拼。
  const sep = rest.startsWith('\\') || rest.startsWith('/') ? '' : winLike(newRoot) ? '\\' : '/';
  return root + sep + rest;
}

/** 在原路径上定位「oldRoot 前缀结束」的下标（含尾分隔符）。
 *  仅在 Windows 语义下将 `/` 与 `\\` 互认并忽略大小写；POSIX 文件名允许 `\\`，仅识别 `/`。 */
function findPrefixEnd(p: string, oldRoot: string, winMode: boolean, insensitive: boolean): number {
  const wanted = pathKey(oldRoot, winMode, insensitive).replace(winMode ? /[\\/]+$/ : /\/+$/, '');
  let segmentEnd = 0;
  while (segmentEnd < p.length) {
    let next = segmentEnd;
    while (next < p.length && p[next] !== '/' && !(winMode && p[next] === '\\')) next += 1;
    if (pathKey(p.slice(0, next), winMode, insensitive) === wanted) {
      let end = next;
      while (end < p.length && (p[end] === '/' || (winMode && p[end] === '\\'))) end += 1;
      return end;
    }
    segmentEnd = next + 1;
  }
  return oldRoot.length;
}

/** 批量改写字符串数组；返回新数组（任一命中）或原引用（全部未命中）。 */
function rebaseList(
  list: string[] | undefined,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions,
): { changed: boolean; list: string[] | undefined } {
  if (!list?.length) return { changed: false, list };
  let changed = false;
  const next = list.map((p) => {
    const r = rebasePath(p, oldRoot, newRoot, options);
    if (r !== p) changed = true;
    return r;
  });
  return { changed, list: changed ? next : list };
}

/** 正文里魔法贴标记 `名(旧路径)` 的路径段同步改写：只在对应 attachment
 *  实际命中前缀时做字面量替换，防误伤正文普通文本。 */
function rebaseTextMarkers(
  text: string,
  attachments: string[] | undefined,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions,
): { changed: boolean; text: string } {
  if (!text) return { changed: false, text };
  let out = text;
  let changed = false;
  for (const p of attachments ?? []) {
    const r = rebasePath(p, oldRoot, newRoot, options);
    if (r !== p && out.includes(p)) {
      out = out.split(p).join(r);
      changed = true;
    }
  }
  return { changed, text: out };
}

/** messages/<id>.json（含 *.undo-bak.json 全量备份，结构同款）：改写 user 消息
 *  attachments[]、selections[]（CodeSelection.path / TerminalSelection.cwd）
 *  与 text 里魔法贴标记的路径段。非数组输入原样返回。 */
export function rebaseMessages(
  msgs: unknown,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions = {},
): { changed: boolean; msgs: UnifiedMessage[] } {
  if (!Array.isArray(msgs)) return { changed: false, msgs: msgs as UnifiedMessage[] };
  let changed = false;
  const next = msgs.map((m) => {
    if (!m || typeof m !== 'object' || (m as { kind?: unknown }).kind !== 'user') return m;
    const u = m as UnifiedMessage & { attachments?: string[]; selections?: unknown[]; text?: string };
    const att = rebaseList(u.attachments, oldRoot, newRoot, options);
    let msgChanged = att.changed;
    const out: Record<string, unknown> = { ...u };
    if (att.changed) out.attachments = att.list;
    // selections 三型：CodeSelection.path / TerminalSelection.cwd；AnnotationSelection 无路径。
    if (Array.isArray(u.selections)) {
      const sels = u.selections.map((s) => {
        if (!s || typeof s !== 'object') return s;
        const sel = s as Record<string, unknown>;
        if (typeof sel.path === 'string') {
          const r = rebasePath(sel.path, oldRoot, newRoot, options);
          if (r !== sel.path) {
            msgChanged = true;
            return { ...sel, path: r };
          }
        }
        if (typeof sel.cwd === 'string') {
          const r = rebasePath(sel.cwd, oldRoot, newRoot, options);
          if (r !== sel.cwd) {
            msgChanged = true;
            return { ...sel, cwd: r };
          }
        }
        return sel;
      });
      if (msgChanged || sels !== u.selections) out.selections = sels;
    }
    if (typeof u.text === 'string') {
      const t = rebaseTextMarkers(u.text, u.attachments, oldRoot, newRoot, options);
      if (t.changed) {
        out.text = t.text;
        msgChanged = true;
      }
    }
    if (!msgChanged) return m;
    changed = true;
    return out;
  });
  return { changed, msgs: changed ? (next as UnifiedMessage[]) : (msgs as UnifiedMessage[]) };
}

/** sessions.json：SessionMeta.cwd / workspaceRoots[] / worktree.entries[].path
 *  命中前缀才改写（worktree 检出在 userData 下，sourceRepo/repoRoot 在 userData
 *  外不改）。路径改写后 git 双指针断裂由 repairMigratedWorktrees 修复。 */
export function rebaseSessionMetas(
  metas: unknown,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions = {},
): { changed: boolean; metas: SessionMeta[] } {
  if (!Array.isArray(metas)) return { changed: false, metas: metas as SessionMeta[] };
  let changed = false;
  const next = metas.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const meta = m as Record<string, unknown>;
    const out: Record<string, unknown> = { ...meta };
    let hit = false;
    if (typeof meta.cwd === 'string') {
      const r = rebasePath(meta.cwd, oldRoot, newRoot, options);
      if (r !== meta.cwd) {
        out.cwd = r;
        hit = true;
      }
    }
    if (Array.isArray(meta.workspaceRoots)) {
      const roots = rebaseList(meta.workspaceRoots as string[], oldRoot, newRoot, options);
      if (roots.changed) {
        out.workspaceRoots = roots.list;
        hit = true;
      }
    }
    // 托管 worktree 检出路径随 userData 迁移改写（身份其余字段不动）。
    const wt = meta.worktree as { entries?: { path?: unknown }[] } | undefined;
    if (wt && Array.isArray(wt.entries)) {
      let wtHit = false;
      const entries = wt.entries.map((e) => {
        if (!e || typeof e !== 'object' || typeof e.path !== 'string') return e;
        const r = rebasePath(e.path, oldRoot, newRoot, options);
        if (r === e.path) return e;
        wtHit = true;
        return { ...e, path: r };
      });
      if (wtHit) {
        out.worktree = { ...wt, entries };
        hit = true;
      }
    }
    if (!hit) return m;
    changed = true;
    return out;
  });
  return { changed, metas: changed ? (next as SessionMeta[]) : (metas as SessionMeta[]) };
}

/** cron-tasks.json：CronTask[].attachments[]。 */
export function rebaseCronTasks(
  tasks: unknown,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions = {},
): { changed: boolean; tasks: CronTask[] } {
  if (!Array.isArray(tasks)) return { changed: false, tasks: tasks as CronTask[] };
  let changed = false;
  const next = tasks.map((task) => {
    if (!task || typeof task !== 'object') return task;
    const t = task as Record<string, unknown>;
    const att = rebaseList(t.attachments as string[] | undefined, oldRoot, newRoot, options);
    if (!att.changed) return task;
    changed = true;
    return { ...t, attachments: att.list };
  });
  return { changed, tasks: changed ? (next as CronTask[]) : (tasks as CronTask[]) };
}

/** races.json：RaceGroup[].attachments[]。 */
export function rebaseRaces(
  groups: unknown,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions = {},
): { changed: boolean; groups: RaceGroup[] } {
  if (!Array.isArray(groups)) return { changed: false, groups: groups as RaceGroup[] };
  let changed = false;
  const next = groups.map((g) => {
    if (!g || typeof g !== 'object') return g;
    const grp = g as Record<string, unknown>;
    const att = rebaseList(grp.attachments as string[] | undefined, oldRoot, newRoot, options);
    if (!att.changed) return g;
    changed = true;
    return { ...grp, attachments: att.list };
  });
  return { changed, groups: changed ? (next as RaceGroup[]) : (groups as RaceGroup[]) };
}

/** outbox.json：Record<sessionId, QueuedMessage[]>，每条 attachments[]/selections[]。 */
export function rebaseOutbox(
  outbox: unknown,
  oldRoot: string,
  newRoot: string,
  options: PathRebaseOptions = {},
): { changed: boolean; outbox: Record<string, QueuedMessage[]> } {
  if (!outbox || typeof outbox !== 'object' || Array.isArray(outbox)) {
    return { changed: false, outbox: outbox as Record<string, QueuedMessage[]> };
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [sessionId, queue] of Object.entries(outbox as Record<string, unknown>)) {
    if (!Array.isArray(queue)) {
      next[sessionId] = queue;
      continue;
    }
    let queueChanged = false;
    const newQueue = queue.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const q = item as Record<string, unknown>;
      const out: Record<string, unknown> = { ...q };
      let hit = false;
      const att = rebaseList(q.attachments as string[] | undefined, oldRoot, newRoot, options);
      if (att.changed) {
        out.attachments = att.list;
        hit = true;
      }
      if (Array.isArray(q.selections)) {
        const sels = q.selections.map((s) => {
          if (!s || typeof s !== 'object') return s;
          const sel = s as Record<string, unknown>;
          if (typeof sel.path === 'string') {
            const r = rebasePath(sel.path, oldRoot, newRoot, options);
            if (r !== sel.path) {
              hit = true;
              return { ...sel, path: r };
            }
          }
          if (typeof sel.cwd === 'string') {
            const r = rebasePath(sel.cwd, oldRoot, newRoot, options);
            if (r !== sel.cwd) {
              hit = true;
              return { ...sel, cwd: r };
            }
          }
          return sel;
        });
        if (hit) out.selections = sels;
      }
      if (!hit) return item;
      queueChanged = true;
      return out;
    });
    next[sessionId] = queueChanged ? newQueue : queue;
    if (queueChanged) changed = true;
  }
  return {
    changed,
    outbox: changed ? (next as Record<string, QueuedMessage[]>) : (outbox as Record<string, QueuedMessage[]>),
  };
}
