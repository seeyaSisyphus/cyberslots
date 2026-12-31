/**
 * browserPath —— 浏览器落盘 / 上传 / 隔离边界统一路径包含与规范化辅助（L1-Core）。
 *
 * 边界说明：因传递依赖 `../util/pathIdentity`（含只读 `node:fs`），本模块归属 L1-Core，
 * 不进入 `L0_FILES` 纯叶子集合（由 `scripts/browser-arch-guard.mjs` B2 守卫）。
 *
 * 分工：
 * - 非 macOS（`win32` / `linux`）：直接委托零 I/O 的词法 `pathFlavor.isPathWithin` /
 *   `pathKeyOf` 与严格字符串相等（保留 Linux 字节级 NFC/NFD 语义；win32 大小写折叠口径与既有实现一致）。
 * - macOS（`darwin`）：复用 `pathIdentity` 的 `physicalPathKey` / `physicalPathKeyDarwinAsync`，
 *   补齐跨 flavor 拒绝（POSIX vs Windows 形态），且**仅在底层文件系统经同 `(dev, ino)` 证实
 *   NFC/NFD 归一等价时**才接受仅靠 NFC 折叠命中的包含判定 —— 对 NFS/SMB/macFUSE 等
 *   归一敏感挂载 fail-closed。
 * - 注意：路径漂移校验（`artifactBroker` / `toolPipeline`）必须继续使用严格 `===`（禁走 inode 等价，
 *   防硬链接别名与父目录 symlink 绕过）；`isSameBrowserPathAsync` 仅用于只拒不放的清理根保护。
 */

import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { posix } from "node:path";

import type { FsGuardRule } from "@shared/types";

import { isPathWithin, isWindowsPath, pathKeyOf } from "../util/pathFlavor";
import {
  physicalPathKey,
  physicalPathKeyDarwinAsync,
  type PhysicalPathOptions,
} from "../util/pathIdentity";

export interface BrowserPathOptions extends PhysicalPathOptions {
  /** 可选测试注入：判定两条前缀路径是否指向底层文件系统同一 `(dev, ino)` 目录项。 */
  probeSameEntry?: (a: string, b: string) => boolean;
  /** 可选异步测试注入（用于 `isBrowserPathKeyWithinAsync`）。 */
  probeSameEntryAsync?: (a: string, b: string) => Promise<boolean>;
}

const NON_ASCII_RE = /[^\x00-\x7f]/;

function differsUnderNfc(p: string): boolean {
  return NON_ASCII_RE.test(p) && p.normalize("NFC") !== p;
}

function splitPosixSegments(p: string): string[] {
  return posix.resolve(p).split("/").filter(Boolean);
}

function prefixPairForNfcProof(child: string, root: string): [string, string] | undefined {
  const rootSegs = splitPosixSegments(root);
  if (rootSegs.length === 0) return undefined;
  const childSegs = splitPosixSegments(child);
  if (childSegs.length < rootSegs.length) return undefined;
  const childPrefix = `/${childSegs.slice(0, rootSegs.length).join("/")}`;
  const rootNorm = `/${rootSegs.join("/")}`;
  return childPrefix === rootNorm ? undefined : [childPrefix, rootNorm];
}

function defaultSameEntrySync(a: string, b: string): boolean {
  try {
    const la = lstatSync(a);
    const lb = lstatSync(b);
    return la.dev === lb.dev && la.ino === lb.ino;
  } catch {
    return false;
  }
}

async function defaultSameEntryAsync(a: string, b: string): Promise<boolean> {
  try {
    const [la, lb] = await Promise.all([lstat(a), lstat(b)]);
    return la.dev === lb.dev && la.ino === lb.ino;
  } catch {
    return false;
  }
}

function keyContains(childKey: string, rootKey: string): boolean {
  if (childKey === rootKey) return true;
  return rootKey.endsWith("/") ? childKey.startsWith(rootKey) : childKey.startsWith(`${rootKey}/`);
}

function needsNfcProof(child: string, root: string, platform: NodeJS.Platform): boolean {
  if (platform !== "darwin") return false;
  if (!differsUnderNfc(child) && !differsUnderNfc(root)) return false;
  return !isPathWithin(child, root);
}

/** 计算浏览器路径比较键（sync；非 macOS 零 I/O，macOS 走 `physicalPathKey`）。 */
export function browserPathKey(p: string, options?: BrowserPathOptions): string {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return pathKeyOf(p);
  return physicalPathKey(p, options);
}

/** 计算浏览器路径比较键（async；macOS 生产默认走零同步 FS 的 `physicalPathKeyDarwinAsync`）。 */
export async function browserPathKeyAsync(p: string, options?: BrowserPathOptions): Promise<string> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return pathKeyOf(p);
  if (options?.caseInsensitive !== undefined) {
    return physicalPathKey(p, options);
  }
  return await physicalPathKeyDarwinAsync(p);
}

/** 复用预计算键执行包含判定（sync），供多根循环避免重复计算 child 键。 */
export function isBrowserPathKeyWithin(
  child: string,
  childKey: string,
  root: string,
  rootKey: string,
  options?: BrowserPathOptions,
): boolean {
  if (isWindowsPath(child) !== isWindowsPath(root)) return false;
  if (!keyContains(childKey, rootKey)) return false;
  const platform = options?.platform ?? process.platform;
  if (needsNfcProof(child, root, platform)) {
    const pair = prefixPairForNfcProof(child, root);
    if (pair) {
      const probe = options?.probeSameEntry ?? defaultSameEntrySync;
      return probe(pair[0], pair[1]);
    }
  }
  return true;
}

/** 复用预计算键执行包含判定（async），macOS 仅在需证明 NFC 等价时执行异步 `lstat`。 */
export async function isBrowserPathKeyWithinAsync(
  child: string,
  childKey: string,
  root: string,
  rootKey: string,
  options?: BrowserPathOptions,
): Promise<boolean> {
  if (isWindowsPath(child) !== isWindowsPath(root)) return false;
  if (!keyContains(childKey, rootKey)) return false;
  const platform = options?.platform ?? process.platform;
  if (needsNfcProof(child, root, platform)) {
    const pair = prefixPairForNfcProof(child, root);
    if (pair) {
      const probe = options?.probeSameEntryAsync ?? (async (a: string, b: string) =>
        options?.probeSameEntry ? options.probeSameEntry(a, b) : await defaultSameEntryAsync(a, b));
      return await probe(pair[0], pair[1]);
    }
  }
  return true;
}

/** 判断 `child` 是否等于 `root` 或位于 `root` 之下（sync）。 */
export function isBrowserPathWithin(
  child: string,
  root: string,
  options?: BrowserPathOptions,
): boolean {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return isPathWithin(child, root);
  }
  if (isWindowsPath(child) !== isWindowsPath(root)) return false;
  const childKey = browserPathKey(child, options);
  const rootKey = browserPathKey(root, options);
  return isBrowserPathKeyWithin(child, childKey, root, rootKey, options);
}

/** 判断 `child` 是否等于 `root` 或位于 `root` 之下（async；macOS 默认零同步 FS）。 */
export async function isBrowserPathWithinAsync(
  child: string,
  root: string,
  options?: BrowserPathOptions,
): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return isPathWithin(child, root);
  }
  if (isWindowsPath(child) !== isWindowsPath(root)) return false;
  const [childKey, rootKey] = await Promise.all([
    browserPathKeyAsync(child, options),
    browserPathKeyAsync(root, options),
  ]);
  return await isBrowserPathKeyWithinAsync(child, childKey, root, rootKey, options);
}

/**
 * 清理根保护专用键相等比较（**不含** `sameInode` 捷径，避免硬链接别名混淆；
 * 路径漂移校验严禁调用本函数，须继续使用严格 `===`）。
 */
export function isSameBrowserPath(
  a: string,
  b: string,
  options?: BrowserPathOptions,
): boolean {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return a === b;
  }
  if (isWindowsPath(a) !== isWindowsPath(b)) return false;
  return browserPathKey(a, options) === browserPathKey(b, options);
}

/** `isSameBrowserPath` 的异步形式（macOS 生产默认零同步 FS，仅用于只拒不放的清理根保护）。 */
export async function isSameBrowserPathAsync(
  a: string,
  b: string,
  options?: BrowserPathOptions,
): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return a === b;
  }
  if (isWindowsPath(a) !== isWindowsPath(b)) return false;
  const [ka, kb] = await Promise.all([
    browserPathKeyAsync(a, options),
    browserPathKeyAsync(b, options),
  ]);
  return ka === kb;
}

/**
 * macOS 下在进入 `fsGuard` 前统一将目标路径与规则 pattern 归一到 NFC（fail-closed，防止 APFS 上
 * Finder NFD 路径绕过 UI 输入的 NFC deny 规则）；非 macOS 保持原样以维持 Linux 字节级语义。
 */
export function normalizeFsGuardForPlatform(
  target: string,
  rules: readonly FsGuardRule[] | undefined,
  platform: NodeJS.Platform = process.platform,
): { target: string; rules: FsGuardRule[] } {
  if (!rules?.length) return { target, rules: [] };
  if (platform !== "darwin") return { target, rules: rules as FsGuardRule[] };
  return {
    target: target.normalize("NFC"),
    rules: rules.map((r) =>
      r && typeof r.pattern === "string"
        ? { ...r, pattern: r.pattern.normalize("NFC") }
        : r,
    ),
  };
}
