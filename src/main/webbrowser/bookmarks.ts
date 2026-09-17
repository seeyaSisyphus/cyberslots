/**
 * bookmarks — 内置浏览器书签持久化（V1 极简书签条）。
 *
 * 条目全局共享（不按工程 partition 分桶）；source 区分用户星标与 Chrome 导入，
 * 导入只增不覆盖用户同名书签。URL 保留完整 query/hash（书签是用户显式保存的
 * 资产，与地址栏历史建议的 strip 红线不同）；本模块不写任何 URL/标题日志。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import type { WebBookmark } from '@shared/webBrowser';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';

/** 书签总量上限（本地轻量条；导入截断到 500）。 */
const BOOKMARK_CAP = 1000;

interface StoreFile {
  entries: WebBookmark[];
}

let cache: StoreFile | null = null;

function file(): string {
  return join(app.getPath('userData'), 'web-bookmarks.json');
}

function isBookmark(e: unknown): e is WebBookmark {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    typeof o.url === 'string' &&
    typeof o.title === 'string' &&
    (o.source === 'user' || o.source === 'chrome') &&
    typeof o.createdAt === 'number' &&
    (o.folder === undefined || typeof o.folder === 'string')
  );
}

function load(): StoreFile {
  if (cache) return cache;
  let data: StoreFile = { entries: [] };
  try {
    if (existsSync(file())) {
      const raw = JSON.parse(readFileSync(file(), 'utf8').replace(/^\uFEFF/, '')) as Partial<StoreFile>;
      if (Array.isArray(raw.entries)) data.entries = raw.entries.filter(isBookmark).slice(0, BOOKMARK_CAP);
    }
  } catch (err) {
    log.warn('web.bookmarks', 'failed to read web-bookmarks.json, starting empty', undefined, err);
    data = { entries: [] };
  }
  cache = data;
  return data;
}

function persist(): void {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeJsonAtomicSync(file(), cache ?? { entries: [] });
  } catch (err) {
    reportPersistError('web.bookmarks', file(), err);
  }
}

function normalize(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

function titleOf(rawUrl: string, rawTitle: string): string {
  const title = rawTitle.trim();
  if (title) return title.slice(0, 300);
  try {
    const u = new URL(rawUrl);
    return u.hostname + u.pathname;
  } catch {
    return rawUrl;
  }
}

export function listBookmarks(): WebBookmark[] {
  return [...load().entries].sort((a, b) => a.createdAt - b.createdAt);
}

/** 星标当前页 / 新增书签：同 URL 已存在则刷新标题（保留原 source）。 */
export function addBookmark(rawUrl: string, rawTitle: string): WebBookmark[] {
  const url = normalize(rawUrl);
  if (!url) return listBookmarks();
  const data = load();
  const existing = data.entries.find((e) => e.url === url);
  if (existing) {
    existing.title = titleOf(url, rawTitle);
  } else {
    data.entries.unshift({
      id: randomUUID(),
      url,
      title: titleOf(url, rawTitle),
      source: 'user',
      createdAt: Date.now(),
    });
    if (data.entries.length > BOOKMARK_CAP) data.entries.length = BOOKMARK_CAP;
  }
  persist();
  return listBookmarks();
}

export function removeBookmark(id: string): WebBookmark[] {
  const data = load();
  data.entries = data.entries.filter((e) => e.id !== id);
  persist();
  return listBookmarks();
}

/** Chrome 书签导入：返回新增条数（URL 已存在的只刷 title，不改 source）。 */
export function importChromeBookmarks(items: Array<{ url: string; title: string; folder: string }>): number {
  const data = load();
  const byUrl = new Map(data.entries.map((e) => [e.url, e]));
  let added = 0;
  for (const item of items.slice(0, 500)) {
    const url = normalize(item.url);
    if (!url) continue;
    const prev = byUrl.get(url);
    if (prev) {
      if (!prev.title || prev.title === titleOf(url, '')) prev.title = titleOf(url, item.title);
      continue;
    }
    const entry: WebBookmark = {
      id: randomUUID(),
      url,
      title: titleOf(url, item.title),
      source: 'chrome',
      folder: item.folder || undefined,
      createdAt: Date.now(),
    };
    byUrl.set(url, entry);
    data.entries.unshift(entry);
    added += 1;
    if (data.entries.length > BOOKMARK_CAP) data.entries.length = BOOKMARK_CAP;
  }
  persist();
  return added;
}

/** 测试钩子：清内存缓存（每个用例独立 dataDir 时用）。 */
export function resetBookmarksCache(): void {
  cache = null;
}
