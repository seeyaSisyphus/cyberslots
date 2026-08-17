/**
 * chromeHistoryStore — 从 Chrome/Edge History 导入的地址栏建议持久化。
 *
 * 与 urlPool 的关系：urlPool 是「本工程浏览记录」，本文件是「用户显式从
 * Chrome 导入的最近访问」——两者在渲染层地址栏下拉里分组展示，互不污染。
 * 隐私红线同 urlPool：只存 http(s) 且已剥离 query/hash 的 URL；标题只取
 * 页面 title（可能含敏感词，但这是地址栏建议的必要展示数据，不落日志）。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { WebChromeHistoryEntry } from '@shared/webBrowser';
import { log } from '../log/logger';

/** 导入建议上限（Chrome 历史可很大，只取最近访问的 URL）。 */
const HISTORY_CAP = 300;

interface StoreFile {
  entries: WebChromeHistoryEntry[];
}

let cache: StoreFile | null = null;

function file(): string {
  return join(app.getPath('userData'), 'web-chrome-history.json');
}

function isEntry(e: unknown): e is WebChromeHistoryEntry {
  if (!e || typeof e !== 'object') return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.url === 'string' &&
    typeof o.title === 'string' &&
    typeof o.visitCount === 'number' &&
    typeof o.lastVisitTime === 'number' &&
    typeof o.importedAt === 'number'
  );
}

function load(): StoreFile {
  if (cache) return cache;
  let data: StoreFile = { entries: [] };
  try {
    if (existsSync(file())) {
      const raw = JSON.parse(readFileSync(file(), 'utf8').replace(/^\uFEFF/, '')) as Partial<StoreFile>;
      if (Array.isArray(raw.entries)) data.entries = raw.entries.filter(isEntry).slice(0, HISTORY_CAP);
    }
  } catch (err) {
    log.warn('web.chromeImport', 'failed to read web-chrome-history.json, starting empty', undefined, err);
    data = { entries: [] };
  }
  cache = data;
  return data;
}

function persist(): void {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(file(), JSON.stringify(cache ?? { entries: [] }, null, 2), 'utf8');
  } catch (err) {
    log.warn('web.chromeImport', 'failed to persist web-chrome-history.json', undefined, err);
  }
}

/** 合并导入条目：按 url 去重（保留最近 visitTime），lastVisit 降序，上限截断。 */
export function mergeChromeHistory(items: Array<Omit<WebChromeHistoryEntry, 'importedAt'>>): number {
  const data = load();
  const byUrl = new Map(data.entries.map((e) => [e.url, e]));
  let added = 0;
  for (const item of items) {
    const prev = byUrl.get(item.url);
    if (prev) {
      prev.title = item.title || prev.title;
      prev.visitCount = Math.max(prev.visitCount, item.visitCount);
      prev.lastVisitTime = Math.max(prev.lastVisitTime, item.lastVisitTime);
      continue;
    }
    byUrl.set(item.url, { ...item, importedAt: Date.now() });
    added += 1;
  }
  data.entries = [...byUrl.values()]
    .sort((a, b) => b.lastVisitTime - a.lastVisitTime)
    .slice(0, HISTORY_CAP);
  persist();
  return added;
}

export function listChromeHistory(): WebChromeHistoryEntry[] {
  return [...load().entries].sort((a, b) => b.lastVisitTime - a.lastVisitTime);
}

/** 地址栏下拉删除一条 Chrome 导入建议。 */
export function removeChromeHistory(url: string): WebChromeHistoryEntry[] {
  const data = load();
  data.entries = data.entries.filter((e) => e.url !== url);
  persist();
  return listChromeHistory();
}

/** 测试钩子：清内存缓存（每个用例独立 dataDir 时用）。 */
export function resetChromeHistoryCache(): void {
  cache = null;
}
