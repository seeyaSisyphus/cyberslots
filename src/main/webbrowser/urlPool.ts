/**
 * urlPool — 工程级 URL 池（§10）：userData/web-urls.json，按 root → URL 列表。
 * 写入路径：① 终端链接点击/输出解析（渲染层上报）；② 内置浏览器导航记录。
 * 隐私红线：写入前剥离 query/hash（终端常打印带 token/code 的回调 URL），只存 origin+path。
 * 失效与去重：条目带 lastSeen；按 (root, url) 去重（防端口回收后串项目）。
 */

import { app } from 'electron';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { WebUrlPoolEntry } from '@shared/webBrowser';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';

/** 每个 root 的条目上限（LRU 淘汰最旧）。 */
const POOL_CAP_PER_ROOT = 50;

type PoolData = Record<string, WebUrlPoolEntry[]>;

let cache: PoolData | null = null;

function poolFile(): string {
  return join(app.getPath('userData'), 'web-urls.json');
}

function load(): PoolData {
  if (cache) return cache;
  let data: PoolData = {};
  try {
    if (existsSync(poolFile())) {
      const raw = JSON.parse(readFileSync(poolFile(), 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
      for (const [root, list] of Object.entries(raw)) {
        if (!Array.isArray(list)) continue;
        data[root] = list
          .filter((e): e is WebUrlPoolEntry => !!e && typeof e.url === 'string' && typeof e.lastSeen === 'number')
          .slice(0, POOL_CAP_PER_ROOT);
      }
    }
  } catch (err) {
    log.warn('web.urlPool', 'failed to read web-urls.json, starting empty', undefined, err);
    data = {};
  }
  cache = data;
  return data;
}

let writeTimer: ReturnType<typeof setTimeout> | null = null;
function persist(): void {
  // 防抖落盘：dev server 输出解析可能短时间密集上报。
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      mkdirSync(app.getPath('userData'), { recursive: true });
      writeJsonAtomicSync(poolFile(), cache ?? {});
    } catch (err) {
      reportPersistError('web.urlPool', poolFile(), err);
    }
  }, 800);
}

/** 剥离 query/hash（隐私红线），只留 origin + path；非法 URL 返回 null。 */
export function stripUrlForPool(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

/** 记录一条 URL（root 为 '' 时不入池 —— 无工程的 chat 会话不建池）。 */
export function noteUrl(root: string, rawUrl: string, sessionId?: string): void {
  if (!root) return;
  const url = stripUrlForPool(rawUrl);
  if (!url) return;
  const data = load();
  const list = (data[root] ??= []);
  const hit = list.find((e) => e.url === url);
  if (hit) {
    hit.lastSeen = Date.now();
    if (sessionId) hit.sessionId = sessionId;
  } else {
    list.unshift({ url, lastSeen: Date.now(), sessionId });
    if (list.length > POOL_CAP_PER_ROOT) list.length = POOL_CAP_PER_ROOT;
  }
  // 按 lastSeen 降序保持。
  list.sort((a, b) => b.lastSeen - a.lastSeen);
  persist();
}

export function listUrls(root: string): WebUrlPoolEntry[] {
  if (!root) return [];
  return [...(load()[root] ?? [])].sort((a, b) => b.lastSeen - a.lastSeen);
}

/** 删除一条历史 URL（地址栏下拉悬浮删除按钮）；返回删除后的列表。 */
export function removeUrl(root: string, url: string): WebUrlPoolEntry[] {
  const data = load();
  const list = data[root];
  if (list) {
    const i = list.findIndex((e) => e.url === url);
    if (i >= 0) {
      list.splice(i, 1);
      persist();
    }
  }
  return listUrls(root);
}
