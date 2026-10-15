/**
 * fsBrowse — 手机端新建会话的远程目录浏览器数据源（RPC 方法 fs.browse）。
 *
 * 只读、只列子目录（不含文件）：手机无原生目录选择器，逐层浏览桌面文件系统
 * 选定项目目录后走既有 session.create（cwd 任意路径本就允许，信任门在
 * sessions.create 内统一把关 —— 本模块不新增任何写能力）。
 * 安全边界：仅已配对设备可达（remoteService auth 之后才会进 RpcHandler）；
 * 日志由 remoteService 统一记 method/耗时/成败，不记路径。
 */

import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';

import type { RemoteFsEntry, RemoteFsListing } from '@shared/remote';
import type { FolderPickerStart } from '@shared/types';
import { RemoteError } from './deviceRegistry';

/** 单层扫描上限：超过即截断并置 truncated（防 network 盘/巨型目录拖垮 RPC）。 */
const SCAN_CAP = 1000;

/** 目录名排序：大小写不敏感 + 数字自然序。 */
function byName(a: RemoteFsEntry, b: RemoteFsEntry): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

/** 根层列表：Windows 枚举盘符（stat 探测 A:\–Z:\，不可达盘自然淘汰）；posix 只有 /。 */
export async function listRoots(): Promise<RemoteFsListing> {
  if (process.platform !== 'win32') {
    return { path: '', dirs: [{ name: '/', path: path.sep }] };
  }
  const probes = await Promise.all(
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter): Promise<RemoteFsEntry | undefined> => {
      const p = `${letter}:\\`;
      try {
        const st = await fsp.stat(p);
        return st.isDirectory() ? { name: `${letter}:`, path: p } : undefined;
      } catch {
        return undefined; // 不存在的盘符/空光驱：静默跳过
      }
    }),
  );
  return { path: '', dirs: probes.filter((d): d is RemoteFsEntry => d !== undefined).sort(byName) };
}

/**
 * 「选择器起始位置」的落点列表：home = 主目录（~），roots = 根层（Windows 盘符 / posix `/`）。
 * 桌面 IPC 与手机 RPC 共用同一语义（设置由桌面端持有，手机端浏览桌面目录时跟随同一口径）；
 * 显式 `path: ''` 仍表示「回根层」——根层按钮不随起始位置设置漂移。
 */
export async function listStart(start: FolderPickerStart): Promise<RemoteFsListing> {
  return start === 'home' ? listDirs(homedir()) : listRoots();
}

/** 列出某目录下的子目录。路径归一化为平台原生分隔符（与 session.create/trust 同口径）。 */
export async function listDirs(input: string): Promise<RemoteFsListing> {
  if (input.includes('\0')) throw new RemoteError(-32602, 'invalid_params: path');
  // C: 这类裸盘符归一化后仍是 'C:'（相对当前目录语义），补全为根形态。
  const target = /^[A-Za-z]:$/.test(input) ? `${input}\\` : path.normalize(input);
  let st: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    st = await fsp.stat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new RemoteError(-32602, code === 'ENOENT' ? 'dir_not_found' : 'dir_unavailable');
  }
  if (!st.isDirectory()) throw new RemoteError(-32602, 'dir_not_found');

  let names: string[];
  try {
    names = await fsp.readdir(target);
  } catch {
    throw new RemoteError(-32602, 'dir_unavailable'); // 权限等：整层不可读
  }

  const dirs: RemoteFsEntry[] = [];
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
      if (isDir) dirs.push({ name, path: full, mtime });
    } catch {
      /* 无权限访问的子项：跳过不阻断整层 */
    }
  }
  dirs.sort(byName);

  const parent = path.dirname(target);
  return {
    path: target,
    ...(parent !== target ? { parent } : {}),
    dirs,
    ...(truncated ? { truncated } : {}),
  };
}
