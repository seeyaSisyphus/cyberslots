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
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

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

/** child 是否等于 root 或位于 root 之下（物理身份口径；realpath 由调用方按需
 *  先做）。extended-length / flavor 判定统一由 `pathFlavor.isPathWithin` 处理。 */
export function isPathWithinIdentity(child: string, root: string): boolean {
  return isPathWithin(child, root);
}

export interface PhysicalPathOptions {
  platform?: NodeJS.Platform;
  caseInsensitive?: boolean;
}

export function canonicalPathOrAncestorOf(rawPath: string): string {
  const stripped = stripExtendedPathPrefix(rawPath);
  const ops = pathOps(stripped);
  let cur = ops.resolve(stripped);
  const trailing: string[] = [];
  while (true) {
    try {
      const real = stripExtendedPathPrefix(realpathSync.native(cur));
      return trailing.length > 0 ? ops.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = ops.dirname(cur);
      if (parent === cur) break;
      trailing.push(ops.basename(cur));
      cur = parent;
    }
  }
  return ops.resolve(stripped);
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

function nearestExistingDirectory(p: string): { path: string; dev: number } {
  let cur = canonicalPathOrAncestorOf(p);
  while (true) {
    try {
      if (statSync(cur).isDirectory()) {
        const real = realpathSync.native(cur);
        return { path: real, dev: statSync(real).dev };
      }
    } catch { /* walk to the parent */ }
    const parent = dirname(cur);
    if (parent === cur) return { path: cur, dev: statSync(cur).dev };
    cur = parent;
  }
}

function darwinVolumeCaseInsensitive(canonicalPath: string): boolean {
  const existing = nearestExistingDirectory(canonicalPath);
  const cached = darwinCaseCache.get(existing.dev);
  if (cached !== undefined) return cached;
  const variant = swappedCasePath(existing.path);
  if (variant && existsSync(variant)) {
    const insensitive = sameInode(existing.path, variant);
    darwinCaseCache.set(existing.dev, insensitive);
    return insensitive;
  }
  try {
    const flags = execFileSync('/usr/bin/stat', ['-f', '%Sf', existing.path], {
      encoding: 'utf8',
      timeout: 1_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (/case-insensitive/i.test(flags)) {
      darwinCaseCache.set(existing.dev, true);
      return true;
    }
    if (/case-sensitive/i.test(flags)) {
      darwinCaseCache.set(existing.dev, false);
      return false;
    }
  } catch {
    // 无法读取卷属性时不固化负缓存，允许下一次调用重试。
  }
  return false;
}

export function pathVolumeCaseInsensitive(p: string, platform = process.platform): boolean {
  return platform === 'darwin' && darwinVolumeCaseInsensitive(canonicalPathOrAncestorOf(p));
}

export function physicalPathKey(p: string, options: PhysicalPathOptions = {}): string {
  const canonical = canonicalPathOrAncestorOf(p).normalize('NFC');
  const insensitive = options.caseInsensitive ?? ((options.platform ?? process.platform) === 'darwin' && darwinVolumeCaseInsensitive(canonical));
  return pathIdentityKey(insensitive ? canonical.toLowerCase() : canonical);
}

export function samePhysicalPath(a: string, b: string, options: PhysicalPathOptions = {}): boolean {
  if (existsSync(a) && existsSync(b) && sameInode(a, b)) return true;
  return physicalPathKey(a, options) === physicalPathKey(b, options);
}

export function isPathWithinPhysical(child: string, root: string, options: PhysicalPathOptions = {}): boolean {
  const childKey = physicalPathKey(child, options);
  const rootKey = physicalPathKey(root, options);
  if (childKey === rootKey) return true;
  return rootKey === '/' ? childKey.startsWith('/') : childKey.startsWith(`${rootKey}/`);
}
