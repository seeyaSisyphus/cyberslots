/**
 * dirSize — 递归累加目录字节数（async，逐层并发）。
 * 用于存储占用统计与 shadow-git 维护的释放量报告；任何节点读取失败
 * （EPERM/句柄占用等）按 0 跳过，绝不抛出 —— 统计宁可少报不可阻断。
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export async function dirSize(path: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  const parts = await Promise.all(
    entries.map(async (e) => {
      const full = join(path, e.name);
      try {
        if (e.isDirectory()) return await dirSize(full);
        if (e.isFile()) return (await stat(full)).size;
      } catch {
        /* 单点失败跳过 */
      }
      return 0;
    }),
  );
  let total = 0;
  for (const n of parts) total += n;
  return total;
}
