/**
 * fsBrowse — 中性文件目录浏览器（桌面 IPC 与手机 RPC 共用）。
 *
 * 只读、只列子目录（不含文件）：逐层浏览桌面文件系统选定项目目录后走
 * session.create（cwd 任意路径本就允许，信任门在 sessions.create 内统一把关）。
 * 安全边界：仅已配对设备可达（remoteService auth 之后才会进 RpcHandler）；
 * 日志由 remoteService 统一记 method/耗时/成败，不记路径。
 *
 * 错误处理：返回 { data, error? } 格式而非抛错，调用方根据平台决定如何映射：
 *   • 桌面 IPC → RemoteError / FsListingError 均可
 *   • 手机 RPC → RemoteError（保持原有行为）
 */

import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';

interface FsListingError {
  code: string; // 'invalid_params' | 'dir_not_found' | 'dir_unavailable'
  message: string;
}

export interface FsListing {
  path: string;
  dirs: Array<{ name: string; path: string; mtime?: number }>;
  parent?: string;
  truncated?: boolean;
}

/** 单层扫描上限：超过即截断并置 truncated（防 network 盘/巨型目录拖垮 RPC）。 */
const SCAN_CAP = 1000;

/** 目录名排序：大小写不敏感 + 数字自然序。 */
function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

/** 根层列表：Windows 枚举盘符（stat 探测 A:\–Z:\，不可达盘自然淘汰）；posix 只有 /。 */
export async function listRoots(): Promise<FsListing & { error?: FsListingError }> {
  if (process.platform !== 'win32') {
    return { path: '', dirs: [{ name: '/', path: path.sep, mtime: undefined }] };
  }
  
  const probes = await Promise.all(
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter): Promise<{ name: string; path: string; mtime?: number } | undefined> => {
      const p = `${letter}:\\`;
      try {
        const st = await fsp.stat(p);
        return st.isDirectory() ? { name: `${letter}:`, path: p, mtime: Math.round(st.mtimeMs) } : undefined;
      } catch {
        return undefined; // 不存在的盘符/空光驱：静默跳过
      }
    })
  );
  
  const filtered = probes.filter((d): d is { name: string; path: string; mtime?: number } => d !== undefined);
  return { path: '', dirs: filtered.sort(byName) };
}

export async function listStart(start: 'home' | 'roots'): Promise<FsListing & { error?: FsListingError }> {
  if (start === 'home') {
    const result = await listDirs(homedir());
    if ('error' in result) return result as FsListing & { error: FsListingError };
    return result;
  } else {
    return listRoots();
  }
}

/** 列出某目录下的子目录。路径归一化为平台原生分隔符（与 session.create/trust 同口径）。 */
export async function listDirs(input: string): Promise<FsListing & { error?: FsListingError }> {
  if (input.includes('\0')) {
    return { path: input, dirs: [], error: { code: 'invalid_params', message: 'path contains null character' } };
  }
  
  // C: 这类裸盘符归一化后仍是 'C:'（相对当前目录语义），补全为根形态。
  const target = /^[A-Za-z]:$/.test(input) ? `${input}\\` : path.normalize(input);
  
  let st: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    st = await fsp.stat(target);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException & { code?: string }).code ?? 'dir_unavailable';
    return { path: input, dirs: [], error: { code: code === 'ENOENT' ? 'dir_not_found' : 'dir_unavailable', message: String(code) } };
  }
  
  if (!st.isDirectory()) {
    return { path: input, dirs: [], error: { code: 'dir_not_found', message: 'target is not a directory' } };
  }

  let names: string[];
  try {
    names = await fsp.readdir(target);
  } catch {
    return { path: input, dirs: [], error: { code: 'dir_unavailable', message: 'directory not readable' } }; // 权限等：整层不可读
  }

  const dirs: Array<{ name: string; path: string; mtime?: number }> = [];
  let truncated = false;
  for (const name of names) {
    if (dirs.length >= SCAN_CAP) {
      truncated = true;
      break;
    }
    
    const full = target.endsWith(path.sep) ? target + name : path.join(target, name);
    try {
      const dirent = await fsp.lstat(full);
      // 普通目录直接收；symlink/junction 跟随一跳判断是否指向目录（断链静默跳过）。
      let isDir = dirent.isDirectory();
      let mtime = Math.round(dirent.mtimeMs);
      
      if (dirent.isSymbolicLink()) {
        try {
          const targetStat = await fsp.stat(full);
          isDir = targetStat.isDirectory();
          mtime = Math.round(targetStat.mtimeMs);
        } catch {
          isDir = false;
        }
      }
      
      if (isDir) {
        dirs.push({ name, path: full, mtime });
      }
    } catch {
      // 单条目失败静默跳过（权限不足/IO 错误等）
    }
  }

  return { path: target, dirs, parent: path.dirname(target), truncated };
}
