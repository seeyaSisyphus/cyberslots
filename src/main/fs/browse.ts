/**
 * fsBrowse — 中性文件目录浏览器（桌面 IPC 与手机 RPC 共用唯一实现）。
 *
 * 只读、只列子目录（不含文件）：逐层浏览桌面文件系统选定项目目录后走
 * session.create（cwd 任意路径本就允许，信任门在 sessions.create 内统一把关）。
 * 安全边界：仅主进程本地 IPC 与已配对设备可达；日志只记动作耗时/成败，不记路径。
 */

import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';

import type { RemoteFsEntry, RemoteFsListing } from '@shared/remote';
import type { FolderPickerStart } from '@shared/types';

export type FsBrowseErrorCode = 'invalid_params' | 'dir_not_found' | 'dir_unavailable';

export interface FsListingError {
  code: FsBrowseErrorCode;
  message: string;
}

export interface FsListing extends RemoteFsListing {
  dirs: Array<RemoteFsEntry & { mtime?: number }>;
  error?: FsListingError;
}

/** 结构化目录浏览错误：桌面 IPC 可读 message，手机 RPC 经 toRemoteError 映射为 -32602。 */
export class FsBrowseError extends Error {
  constructor(
    public readonly code: FsBrowseErrorCode,
    message: string = code === 'invalid_params' ? 'invalid_params: path' : code,
  ) {
    super(message);
    this.name = 'FsBrowseError';
  }
}

/** 单层扫描上限：超过即截断并置 truncated（防 network 盘/巨型目录拖垮 IPC/RPC）。 */
const SCAN_CAP = 1000;

/** 目录名排序：大小写不敏感 + 数字自然序。 */
function byName(a: RemoteFsEntry, b: RemoteFsEntry): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

const VOLUME_PROBE_TIMEOUT_MS = 400;
const VOLUME_PROBE_CONCURRENCY = 2;
const STALLED_VOLUME_COOLDOWN_MS = 30_000;

/** 近期超时失联的 /Volumes 挂载点冷却表：避免每次打开目录选择器都反复拉起阻塞探测。 */
const stalledVolumeCache = new Map<string, number>();

export interface DarwinVolumeProbeResult {
  isDirectory: boolean;
  mtimeMs?: number;
  timedOut?: boolean;
}

export interface DarwinVolumeProbeDeps {
  readdirVolumes?: () => Promise<Array<{ name: string; isSymbolicLink?: () => boolean }>>;
  readlink?: (fullPath: string) => Promise<string>;
  statVolume?: (fullPath: string) => Promise<DarwinVolumeProbeResult>;
  now?: () => number;
}

/** 仅单测清理 /Volumes 失联挂载点冷却缓存。 */
export function __resetStalledVolumeCacheForTest(): void {
  stalledVolumeCache.clear();
}

/**
 * 在独立子进程里调用 `/usr/bin/stat -L`，避免失联的 SMB/NFS 挂载把主进程 Node/Electron
 * 的 libuv 线程池（默认 4 个工作线程）全部堵死。
 */
export function probeDarwinVolumeSubprocess(fullPath: string): Promise<DarwinVolumeProbeResult> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/stat',
      ['-L', '-f', '%HT|%m', fullPath],
      { timeout: VOLUME_PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          const timedOut = e.killed === true || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT';
          resolve({ isDirectory: false, timedOut });
          return;
        }
        const [kind, rawSec] = (stdout ?? '').trim().split('|');
        if (kind !== 'Directory') {
          resolve({ isDirectory: false });
          return;
        }
        const sec = Number(rawSec);
        resolve({
          isDirectory: true,
          mtimeMs: Number.isFinite(sec) ? sec * 1000 : undefined,
        });
      },
    );
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

/** 根层列表：Windows 枚举盘符（stat 探测 A:\–Z:\，不可达盘自然淘汰）；macOS 附加 /Volumes 挂载卷（隔离探测防堵 libuv）；其它 POSIX 只有 /。 */
export async function listRoots(deps?: DarwinVolumeProbeDeps): Promise<FsListing> {
  if (process.platform !== 'win32') {
    const dirs: Array<RemoteFsEntry & { mtime?: number }> = [{ name: '/', path: path.sep }];
    if (process.platform === 'darwin') {
      const now = deps?.now ?? Date.now;
      const readdirVolumes =
        deps?.readdirVolumes ?? (() => fsp.readdir('/Volumes', { withFileTypes: true }));
      const readLinkFn = deps?.readlink ?? ((p: string) => fsp.readlink(p));
      const statVolume = deps?.statVolume ?? probeDarwinVolumeSubprocess;

      const entries = await withTimeout(readdirVolumes(), VOLUME_PROBE_TIMEOUT_MS, []);
      const visible = entries.filter((entry) => !entry.name.startsWith('.'));
      const probed = await mapBounded(visible, VOLUME_PROBE_CONCURRENCY, async (entry) => {
        const full = path.posix.join('/Volumes', entry.name);
        const stalledUntil = stalledVolumeCache.get(full);
        if (stalledUntil !== undefined && now() < stalledUntil) {
          return undefined;
        }
        // 系统根卷在 /Volumes 下是一个指向 `/` 的本地符号链接；先读 readlink 跳过，避免跨挂载 stat。
        if (entry.isSymbolicLink === undefined || entry.isSymbolicLink()) {
          try {
            const target = await withTimeout(readLinkFn(full), VOLUME_PROBE_TIMEOUT_MS, '');
            if (target === '/' || target === path.sep) return undefined;
          } catch {
            /* 非符号链接或不可读，继续走子进程探测 */
          }
        }
        const result = await withTimeout<DarwinVolumeProbeResult>(
          statVolume(full),
          VOLUME_PROBE_TIMEOUT_MS + 50,
          { isDirectory: false, timedOut: true },
        );
        if (result.timedOut) {
          stalledVolumeCache.set(full, now() + STALLED_VOLUME_COOLDOWN_MS);
          return undefined;
        }
        stalledVolumeCache.delete(full);
        if (!result.isDirectory) return undefined;
        return {
          name: entry.name,
          path: full,
          ...(result.mtimeMs !== undefined ? { mtime: Math.round(result.mtimeMs) } : {}),
        };
      });
      const volDirs = probed.filter((v): v is RemoteFsEntry & { mtime?: number } => v !== undefined);
      volDirs.sort(byName);
      dirs.push(...volDirs);
    }
    return { path: '', dirs };
  }

  const probes = await Promise.all(
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter): Promise<(RemoteFsEntry & { mtime?: number }) | undefined> => {
      const p = `${letter}:\\`;
      try {
        const st = await fsp.stat(p);
        return st.isDirectory() ? { name: `${letter}:`, path: p, mtime: Math.round(st.mtimeMs) } : undefined;
      } catch {
        return undefined; // 不存在的盘符/空光驱：静默跳过
      }
    }),
  );

  const filtered = probes.filter((d): d is RemoteFsEntry & { mtime?: number } => d !== undefined);
  return { path: '', dirs: filtered.sort(byName) };
}

/**
 * 「选择器起始位置」的落点列表：home = 主目录（~），roots = 根层（Windows 盘符 / posix `/`）。
 * 桌面 IPC 与手机 RPC 共用同一语义；显式 `path: ''` 仍表示回根层。
 */
export async function listStart(start: FolderPickerStart): Promise<FsListing> {
  return start === 'home' ? listDirs(homedir()) : listRoots();
}

/**
 * 列出某目录下的子目录（只读）。路径归一化为平台原生分隔符（与 session.create/trust 同口径）。
 * 返回 `{ path, parent?, dirs, truncated?, error? }`，同时供单测与上层 `browseDirectory` 使用。
 */
export async function listDirs(input: string): Promise<FsListing> {
  if (typeof input !== 'string' || input.includes('\0') || input.trim() === '') {
    return { path: input ?? '', dirs: [], error: { code: 'invalid_params', message: 'invalid_params: path' } };
  }

  // C: 这类裸盘符归一化后仍是 'C:'（相对当前目录语义），补全为根形态。
  const target = /^[A-Za-z]:$/.test(input) ? `${input}\\` : path.normalize(input);

  let st: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    st = await fsp.stat(target);
  } catch (err: unknown) {
    const errCode = (err as NodeJS.ErrnoException & { code?: string }).code;
    const code: FsBrowseErrorCode = errCode === 'ENOENT' ? 'dir_not_found' : 'dir_unavailable';
    return { path: input, dirs: [], error: { code, message: code } };
  }

  if (!st.isDirectory()) {
    return { path: input, dirs: [], error: { code: 'dir_not_found', message: 'dir_not_found' } };
  }

  let names: string[];
  try {
    names = await fsp.readdir(target);
  } catch {
    return { path: input, dirs: [], error: { code: 'dir_unavailable', message: 'dir_unavailable' } };
  }

  const dirs: Array<RemoteFsEntry & { mtime?: number }> = [];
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
    truncated,
  };
}

/**
 * 统一浏览入口（桌面 `fs:browse` 与手机 `fs.browse` 共用）：
 * - `input === undefined`：落到 `start` 配置起点；
 * - `input === ''`：返回根层列表；
 * - 其它字符串：列出目标目录，出错时抛 `FsBrowseError`（经 `toRemoteError` 映成 -32602）。
 */
export async function browseDirectory(input: string | undefined, start: FolderPickerStart = 'home'): Promise<RemoteFsListing> {
  const result = input === undefined ? await listStart(start) : input === '' ? await listRoots() : await listDirs(input);
  if (result.error) {
    throw new FsBrowseError(result.error.code, result.error.message);
  }
  return {
    path: result.path,
    ...(result.parent ? { parent: result.parent } : {}),
    dirs: result.dirs,
    ...(result.truncated ? { truncated: result.truncated } : {}),
  };
}
