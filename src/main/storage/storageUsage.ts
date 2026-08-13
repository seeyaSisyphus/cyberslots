/**
 * storageUsage — 数据目录（userData）分类占用统计。
 *
 * 顶级条目按归并桶分类（shadow-git / messages / pasted / Chromium 缓存…），
 * 目录递归求字节数。GB 级遍历要秒级耗时，结果进程内缓存，渲染层打开
 * 设置页先拿缓存、显式「重新扫描」才 force。任何节点失败按 0 跳过不阻断。
 */

import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { app } from 'electron';

import type { StorageCategoryId, StorageCategoryUsage, StorageUsage } from '@shared/ipc';
import { dirSize } from '../fs/dirSize';

/** 顶级条目名 → 分类桶（未命中 = other）。 */
const BUCKETS: Record<string, StorageCategoryId> = {
  'shadow-git': 'shadow',
  messages: 'messages',
  changes: 'changes',
  pasted: 'pasted',
  'browser-profile': 'browser',
  'vision-mcp': 'vision',
  logs: 'logs',
  skills: 'skills',
  scratch: 'scratch',
  // Electron/Chromium 自有缓存与站点存储（展示用，不提供服务侧清理）。
  Cache: 'chromium',
  'Code Cache': 'chromium',
  GPUCache: 'chromium',
  DawnGraphiteCache: 'chromium',
  DawnWebGPUCache: 'chromium',
  'Local Storage': 'chromium',
  'Session Storage': 'chromium',
  IndexedDB: 'chromium',
  'Service Worker': 'chromium',
  blob_storage: 'chromium',
  'Shared Dictionary': 'chromium',
  Crashpad: 'chromium',
  VideoDecodeStats: 'chromium',
};

let cache: StorageUsage | null = null;

export async function scanStorageUsage(force = false): Promise<StorageUsage> {
  if (!force && cache) return cache;
  const base = app.getPath('userData');
  let entries: Dirent[];
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const sums = new Map<StorageCategoryId, number>();
  await Promise.all(
    entries.map(async (e) => {
      let bytes = 0;
      try {
        if (e.isDirectory()) bytes = await dirSize(join(base, e.name));
        else if (e.isFile()) bytes = (await stat(join(base, e.name))).size;
      } catch {
        /* 单点失败按 0 */
      }
      if (bytes <= 0) return;
      const bucket = BUCKETS[e.name] ?? 'other';
      sums.set(bucket, (sums.get(bucket) ?? 0) + bytes);
    }),
  );
  const categories: StorageCategoryUsage[] = [...sums.entries()].map(([id, b]) => ({ id, bytes: b })).sort((a, b) => b.bytes - a.bytes);
  const total = categories.reduce((n, c) => n + c.bytes, 0);
  cache = { total, categories, computedAt: Date.now() };
  return cache;
}

/** 清理/压缩动作改变了磁盘占用后调用，下次 get 重扫。 */
export function invalidateStorageUsage(): void {
  cache = null;
}
