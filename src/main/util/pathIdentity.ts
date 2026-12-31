/**
 * pathIdentity — 物理路径身份（realpath）的窄层。
 *
 * 与 `pathFlavor` 的分工：
 *  - `pathFlavor` 做词法键（分隔符 / `.`/`..` / 大小写规则）与 extended-length
 *    前缀处理，**不碰磁盘**；
 *  - 本模块在词法键之上补「符号链接 / junction / 真实大小写」，供需要物理身份
 *    的比较（投影自证、引擎上报 cwd 对账等）使用。
 *
 * 本模块**不定义第二套词法键**：所有键一律委托 `pathKeyOf`；extended-length
 * 前缀实现只在 `pathFlavor`，这里只 re-export / 调用。
 *
 * 失败策略：realpath 失败（路径不存在 / 权限 / 跨平台路径）时回落到词法
 * `resolve`，与既有调用点一致 —— 身份比较不能在悬空路径上抛错。
 */
import { existsSync, lstatSync, readdirSync, realpath as realpathCb, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const realpathNativeAsync =
  typeof realpathCb?.native === 'function' ? promisify(realpathCb.native) : realpath;

import {
  isPathWithin,
  pathKeyOf,
  pathOps,
  stripExtendedPathPrefix,
} from './pathFlavor';

export { stripExtendedPathPrefix };

/** 词法身份键（extended-length 前缀由 `pathKeyOf` 统一处理，不做 realpath）。
 *  已由调用方 realpath 过的路径用它，避免二次 realpath 的 I/O。 */
export function pathIdentityKey(p: string): string {
  return pathKeyOf(p);
}

/** 规范化到物理路径：优先 realpath（解符号链接 / junction / 真实大小写），
 *  失败回落按路径形态选择的词法 `resolve`；输出统一剥掉 safe extended-length
 *  前缀（设备命名空间保持原样）。 */
export function canonicalPathOf(p: string): string {
  const stripped = stripExtendedPathPrefix(p);
  try {
    return stripExtendedPathPrefix(realpathSync.native(stripped));
  } catch {
    return pathOps(stripped).resolve(stripped);
  }
}

/** 物理路径身份键（realpath + 词法键）。 */
export function canonicalPathKey(p: string): string {
  return pathIdentityKey(canonicalPathOf(p));
}

/** 规范化到物理路径的异步形式（优先 realpath.native 保持与 canonicalPathOf Windows junction/大小写口径一致）。 */
export async function canonicalPathOfAsync(p: string): Promise<string> {
  const stripped = stripExtendedPathPrefix(p);
  try {
    return stripExtendedPathPrefix(await realpathNativeAsync(stripped));
  } catch {
    return pathOps(stripped).resolve(stripped);
  }
}

/** 物理路径身份键的异步形式（realpath.native + 词法键）。 */
export async function canonicalPathKeyAsync(p: string): Promise<string> {
  return pathIdentityKey(await canonicalPathOfAsync(p));
}

/** child 是否等于 root 或位于 root 之下（物理身份口径；realpath 由调用方按需
 *  先做）。extended-length / flavor 判定统一由 `pathFlavor.isPathWithin` 处理。 */
export function isPathWithinIdentity(child: string, root: string): boolean {
  return isPathWithin(child, root);
}

export interface PhysicalPathOptions {
  platform?: NodeJS.Platform;
  caseInsensitive?: boolean;
}

function splitCanonicalPath(rawPath: string): {
  existing?: string;
  trailing: string[];
  ops: ReturnType<typeof pathOps>;
  fallback: string;
} {
  const stripped = stripExtendedPathPrefix(rawPath);
  const ops = pathOps(stripped);
  const fallback = ops.resolve(stripped);
  let cur = fallback;
  const trailing: string[] = [];
  while (true) {
    try {
      const existing = stripExtendedPathPrefix(realpathSync.native(cur));
      return { existing, trailing: trailing.reverse(), ops, fallback };
    } catch {
      const parent = ops.dirname(cur);
      if (parent === cur) break;
      trailing.push(ops.basename(cur));
      cur = parent;
    }
  }
  return { trailing: [], ops, fallback };
}

export function canonicalPathOrAncestorOf(rawPath: string): string {
  const { existing, trailing, ops, fallback } = splitCanonicalPath(rawPath);
  if (!existing) return fallback;
  return trailing.length > 0 ? ops.join(existing, ...trailing) : existing;
}

function sameInode(a: string, b: string): boolean {
  try {
    const left = statSync(a);
    const right = statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function swappedCasePath(p: string): string | undefined {
  const name = basename(p);
  const swapped = name.replace(/[a-zA-Z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  return swapped === name ? undefined : join(dirname(p), swapped);
}

const darwinCaseCache = new Map<number, boolean>();

function nearestExistingDirectory(p: string): { path: string; dev: number } | undefined {
  const { existing, ops } = splitCanonicalPath(p);
  if (!existing) return undefined;
  let cur = existing;
  while (true) {
    try {
      const st = statSync(cur);
      if (st.isDirectory()) {
        try {
          const real = realpathSync.native(cur);
          return { path: real, dev: statSync(real).dev };
        } catch {
          return { path: cur, dev: st.dev };
        }
      }
    } catch { /* walk to the parent */ }
    const parent = ops.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function probeCaseInsensitiveWithinSameDev(entryPath: string): boolean | undefined {
  const variant = swappedCasePath(entryPath);
  if (!variant) return undefined;
  let orig: ReturnType<typeof lstatSync>;
  try {
    orig = lstatSync(entryPath);
  } catch {
    return undefined;
  }
  try {
    const alt = lstatSync(variant);
    return orig.dev === alt.dev && orig.ino === alt.ino;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return undefined;
  }
}

function darwinVolumeCaseInsensitive(canonicalPath: string): boolean {
  const existing = nearestExistingDirectory(canonicalPath);
  if (!existing) return false;
  const cached = darwinCaseCache.get(existing.dev);
  if (cached !== undefined) return cached;

  // 1) 沿同卷祖先链向上探活：必须先确认 parent 与 cur 位于同一 dev，才在 parent 目录内探测
  //    swappedCasePath(cur)，严禁在挂载点/firmlink（如大小写敏感卷 /Volumes/Work 挂在大小写
  //    不敏感的 /Volumes 下）误测父卷并污染本卷缓存。
  let cur = existing.path;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) break;
    let parentDev: number;
    try {
      parentDev = statSync(parent).dev;
    } catch {
      break;
    }
    if (parentDev !== existing.dev) break;
    const probed = probeCaseInsensitiveWithinSameDev(cur);
    if (probed !== undefined) {
      darwinCaseCache.set(existing.dev, probed);
      return probed;
    }
    cur = parent;
  }

  // 2) 抵达本卷挂载根仍无含 ASCII 字母的同卷祖先时，只读列举挂载根内直接子项并在本卷内做
  //    lstat 大小写对换探活（零写盘、零子进程、不跟符号链接跨卷）；空卷不写负缓存以便后续重试。
  try {
    for (const name of readdirSync(cur)) {
      const probed = probeCaseInsensitiveWithinSameDev(join(cur, name));
      if (probed !== undefined) {
        darwinCaseCache.set(existing.dev, probed);
        return probed;
      }
    }
  } catch {
    /* 无目录列举权限时不固化负缓存，允许后续路径重试 */
  }
  return false;
}

export function pathVolumeCaseInsensitive(p: string, platform = process.platform): boolean {
  return platform === 'darwin' && darwinVolumeCaseInsensitive(p);
}

function isUnmountedDarwinVolumeParent(realNfc: string): boolean {
  return realNfc === '/Volumes' || realNfc === '/System/Volumes';
}

async function splitCanonicalPathAsync(rawPath: string): Promise<{
  existing?: string;
  trailing: string[];
  ops: ReturnType<typeof pathOps>;
  fallback: string;
}> {
  const stripped = stripExtendedPathPrefix(rawPath);
  const ops = pathOps(stripped);
  const fallback = ops.resolve(stripped);
  let cur = fallback;
  const trailing: string[] = [];
  while (true) {
    try {
      const existing = stripExtendedPathPrefix(await realpathNativeAsync(cur));
      return { existing, trailing: trailing.reverse(), ops, fallback };
    } catch {
      const parent = ops.dirname(cur);
      if (parent === cur) break;
      trailing.push(ops.basename(cur));
      cur = parent;
    }
  }
  return { trailing: [], ops, fallback };
}

async function nearestExistingDirectoryAsync(p: string): Promise<{ path: string; dev: number } | undefined> {
  const { existing, ops } = await splitCanonicalPathAsync(p);
  if (!existing) return undefined;
  let cur = existing;
  while (true) {
    try {
      const st = await stat(cur);
      if (st.isDirectory()) {
        try {
          const real = await realpathNativeAsync(cur);
          return { path: real, dev: (await stat(real)).dev };
        } catch {
          return { path: cur, dev: st.dev };
        }
      }
    } catch { /* walk to the parent */ }
    const parent = ops.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

async function probeCaseInsensitiveWithinSameDevAsync(entryPath: string): Promise<boolean | undefined> {
  const variant = swappedCasePath(entryPath);
  if (!variant) return undefined;
  let orig: Awaited<ReturnType<typeof lstat>>;
  try {
    orig = await lstat(entryPath);
  } catch {
    return undefined;
  }
  try {
    const alt = await lstat(variant);
    return orig.dev === alt.dev && orig.ino === alt.ino;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return undefined;
  }
}

async function darwinVolumeCaseInsensitiveAsync(canonicalPath: string): Promise<boolean> {
  const existing = await nearestExistingDirectoryAsync(canonicalPath);
  if (!existing) return false;
  const cached = darwinCaseCache.get(existing.dev);
  if (cached !== undefined) return cached;

  let cur = existing.path;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) break;
    let parentDev: number;
    try {
      parentDev = (await stat(parent)).dev;
    } catch {
      break;
    }
    if (parentDev !== existing.dev) break;
    const probed = await probeCaseInsensitiveWithinSameDevAsync(cur);
    if (probed !== undefined) {
      darwinCaseCache.set(existing.dev, probed);
      return probed;
    }
    cur = parent;
  }

  try {
    for (const name of await readdir(cur)) {
      const probed = await probeCaseInsensitiveWithinSameDevAsync(join(cur, name));
      if (probed !== undefined) {
        darwinCaseCache.set(existing.dev, probed);
        return probed;
      }
    }
  } catch {
    /* 无目录列举权限时不固化负缓存，允许后续路径重试 */
  }
  return false;
}

/** 异步计算 macOS (`darwin`) 物理路径键（零同步 FS 调用；对未挂载 `/Volumes` / `/System/Volumes` 子路径按大小写敏感 fail-closed）。 */
export async function physicalPathKeyDarwinAsync(p: string): Promise<string> {
  const { existing, trailing, ops, fallback } = await splitCanonicalPathAsync(p);
  if (!existing) return pathIdentityKey(fallback.normalize('NFC'));
  const realNfc = existing.normalize('NFC');
  if (trailing.length === 0) return pathIdentityKey(realNfc);
  const insensitive = isUnmountedDarwinVolumeParent(realNfc)
    ? false
    : await darwinVolumeCaseInsensitiveAsync(realNfc);
  const tail = trailing.map((seg) => (insensitive ? seg.normalize('NFC').toLowerCase() : seg.normalize('NFC')));
  return pathIdentityKey(ops.join(realNfc, ...tail));
}

export function physicalPathKey(p: string, options: PhysicalPathOptions = {}): string {
  if (options.caseInsensitive !== undefined) {
    const canonical = canonicalPathOrAncestorOf(p).normalize('NFC');
    return pathIdentityKey(options.caseInsensitive ? canonical.toLowerCase() : canonical);
  }
  if ((options.platform ?? process.platform) !== 'darwin') {
    return pathIdentityKey(canonicalPathOrAncestorOf(p).normalize('NFC'));
  }
  // macOS 跨卷场景（如大小写敏感卷挂在大小写不敏感的 /Volumes 下）：realpathSync.native 已返回
  // 全部既有祖先段的磁盘规范大小写，保留 existing 原貌、仅对目标卷上尚未落盘的 trailing 段按目标卷
  // 大小写策略归一，避免父子卷策略不同导致 isPathWithinPhysical 假阴性；未挂载外部卷根 fail-closed。
  const { existing, trailing, ops, fallback } = splitCanonicalPath(p);
  if (!existing) return pathIdentityKey(fallback.normalize('NFC'));
  const realNfc = existing.normalize('NFC');
  if (trailing.length === 0) return pathIdentityKey(realNfc);
  const insensitive = isUnmountedDarwinVolumeParent(realNfc)
    ? false
    : darwinVolumeCaseInsensitive(realNfc);
  const tail = trailing.map((seg) => (insensitive ? seg.normalize('NFC').toLowerCase() : seg.normalize('NFC')));
  return pathIdentityKey(ops.join(realNfc, ...tail));
}

export function samePhysicalPath(a: string, b: string, options: PhysicalPathOptions = {}): boolean {
  if (existsSync(a) && existsSync(b) && sameInode(a, b)) return true;
  return physicalPathKey(a, options) === physicalPathKey(b, options);
}

export function isPathWithinPhysical(child: string, root: string, options: PhysicalPathOptions = {}): boolean {
  const childKey = physicalPathKey(child, options);
  const rootKey = physicalPathKey(root, options);
  if (childKey === rootKey) return true;
  return rootKey.endsWith('/') ? childKey.startsWith(rootKey) : childKey.startsWith(`${rootKey}/`);
}

export interface ScopedDirRealpathCacheOptions {
  /** 可注入的目录 realpath 实现（默认 `realpathSync.native`），供单测替换与计数。 */
  realpath?: (dirPath: string) => string;
}

export interface ScopedDirRealpathCache {
  /** 仅缓存祖先目录的物理路径；失败结果（null）只保存在本请求作用域实例内。 */
  realpathDir(dirPath: string): string | null;
  /** 仅解析最近存在祖先目录的物理路径，保留末段叶节点本身（不跟随末段符号链接）。 */
  canonicalizeAncestorDir(absPath: string): string;
}

/** 创建请求作用域的祖先目录 realpath 缓存（仅 Windows 形态折叠大小写，POSIX/darwin 严格区分大小写）。 */
export function createScopedDirRealpathCache(
  options: ScopedDirRealpathCacheOptions = {},
): ScopedDirRealpathCache {
  const realpath = options.realpath ?? ((dirPath: string) => realpathSync.native(dirPath));
  const cache = new Map<string, string | null>();

  const realpathDir = (dirPath: string): string | null => {
    const stripped = stripExtendedPathPrefix(dirPath);
    const resolved = pathOps(stripped).resolve(stripped);
    const key = pathKeyOf(resolved);
    if (cache.has(key)) return cache.get(key) ?? null;
    try {
      const real = stripExtendedPathPrefix(realpath(resolved));
      cache.set(key, real);
      return real;
    } catch {
      cache.set(key, null);
      return null;
    }
  };

  const canonicalizeAncestorDir = (absPath: string): string => {
    const stripped = stripExtendedPathPrefix(absPath);
    const ops = pathOps(stripped);
    const leaf = ops.basename(stripped);
    const startDir = ops.dirname(stripped);
    if (startDir === stripped) return stripped;
    const tail: string[] = [];
    let cur = startDir;
    for (;;) {
      const real = realpathDir(cur);
      if (real !== null) {
        return tail.length > 0 ? ops.join(real, ...tail.reverse(), leaf) : ops.join(real, leaf);
      }
      const parent = ops.dirname(cur);
      if (parent === cur) return stripped;
      tail.push(ops.basename(cur));
      cur = parent;
    }
  };

  return { realpathDir, canonicalizeAncestorDir };
}
