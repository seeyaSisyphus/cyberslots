/**
 * dirSize — 递归累加目录字节数（async，逐层并发）。
 * 用于存储占用统计、shadow-git 维护的释放量报告与数据目录迁移预扫；任何节点
 * 读取失败（EPERM/句柄占用等）按 0 跳过，绝不抛出 —— 统计宁可少报不可阻断。
 *
 * 符号链接 / junction 一律不穿透（只算链接本身为 0 字节）：junction 指回主仓
 * 时穿透会把目标仓库整棵树重复计入，跨盘坏链还会拖慢甚至卡死统计。
 * skipNodeModules 仅由迁移预扫开启 —— 与迁移 cp filter 的排除口径保持一致，
 * 存储占用卡仍需如实展示用户目录里真实存在的 node_modules 体积。
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface DirSizeOptions {
  /** 任意层级名为 node_modules 的目录直接跳过（迁移预扫用）。 */
  skipNodeModules?: boolean;
}

export async function dirSize(path: string, opts: DirSizeOptions = {}): Promise<number> {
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
        if (e.isSymbolicLink()) return 0;
        if (opts.skipNodeModules && e.name === 'node_modules') return 0;
        if (e.isDirectory()) return await dirSize(full, opts);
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
