/**
 * browserPath —— 浏览器落盘 / 上传 / 隔离边界统一路径包含与规范化辅助（L1-Core）。
 *
 * 边界说明：因传递依赖 `../util/pathIdentity` 与 `node:fs/promises` `lstat`，本模块归属 L1-Core，
 * 不进入 `L0_FILES` 纯叶子集合（由 `scripts/browser-arch-guard.mjs` B2 守卫）；
 * 且零同步 `node:fs` 导入（守卫见 `scripts/perf-hygiene-guard.mjs`）。
 *
 * 分工：
 * - 非 macOS（`win32` / `linux`）：直接委托零 I/O 的词法 `pathFlavor.isPathWithin` /
 *   `pathKeyOf` 与严格字符串相等（保留 Linux 字节级 NFC/NFD 语义；win32 大小写折叠口径与既有实现一致）。
 * - macOS（`darwin`）：复用 `pathIdentity` 的 `physicalPathKey` / `physicalPathKeyDarwinAsync`，
 *   补齐跨 flavor 拒绝（POSIX vs Windows 形态）；仅在底层文件系统经同 `(dev, ino)` 且均为目录证实
 *   NFC/NFD 归一等价时才接受仅靠 NFC 折叠命中的包含判定 —— 对 NFS/SMB/macFUSE 等归一敏感挂载 fail-closed。
 * - 注意：路径漂移校验（`artifactBroker` / `toolPipeline`）必须继续使用严格 `===`（禁走 inode 等价，
 *   防硬链接别名与父目录 symlink 绕过）；`isSameBrowserPathAsync` 仅用于只拒不放的清理根保护。
 */

import { lstat } from "node:fs/promises";
import { basename, dirname, join, posix, resolve } from "node:path";

import type { FsGuardRule } from "@shared/types";

import { assertFsEditAllowed, realpathResolvedAsync } from "../fs/guard";
import { isPathWithin, isWindowsPath, pathKeyOf } from "../util/pathFlavor";
import {
  physicalPathKey,
  physicalPathKeyDarwinAsync,
  type PhysicalPathOptions,
} from "../util/pathIdentity";

export interface BrowserPathOptions extends PhysicalPathOptions {
  /** 调用方已通过 `realpath` 规范化双端路径时置 `true`，跳过 `isBrowserPathWithinAsync` 的重复异步 realpath。 */
  alreadyCanonical?: boolean;
  /** 可选测试注入：判定两条前缀路径是否指向底层文件系统同一 `(dev, ino)` 目录项。 */
  probeSameEntry?: (a: string, b: string) => boolean;
  /** 可选异步测试注入（用于 `isBrowserPathKeyWithinAsync` / `isBrowserPathWithinAsync`）。 */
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

async function defaultSameEntryAsync(a: string, b: string): Promise<boolean> {
  try {
    const [la, lb] = await Promise.all([lstat(a), lstat(b)]);
    // 仅接受目录同 inode 证明（POSIX/APFS/NFS 禁目录硬链接，防普通文件硬链接别名误判 NFC 等价）。
    return la.isDirectory() && lb.isDirectory() && la.dev === lb.dev && la.ino === lb.ino;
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

/** 异步 realpath 兜底：存在直接 `realpath.native`；`ENOENT` 向上找最近已存在祖先并拼回剩余段（零同步 FS）。 */
export async function resolveRealOrAncestorAsync(candidate: string): Promise<string> {
  const tail: string[] = [];
  let cur = resolve(candidate);
  for (;;) {
    try {
      const existing = await realpathResolvedAsync(cur);
      return tail.length > 0 ? join(existing, ...tail) : existing;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      const parent = dirname(cur);
      if (parent === cur) throw err;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

/** 计算浏览器路径比较键（sync；非 macOS 零 I/O，macOS 走 `physicalPathKey`）。 */
export function browserPathKey(p: string, options?: BrowserPathOptions): string {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return pathKeyOf(p);
  return physicalPathKey(p, options);
}

/**
 * 计算浏览器路径比较键（async；macOS 生产默认走零同步 FS 的 `physicalPathKeyDarwinAsync`）。
 * 注：`options.caseInsensitive` 仅限单测覆盖模拟（传入时会回落 sync `physicalPathKey`），生产路径严禁传入。
 */
export async function browserPathKeyAsync(p: string, options?: BrowserPathOptions): Promise<string> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") return pathKeyOf(p);
  if (options?.caseInsensitive !== undefined) {
    return physicalPathKey(p, options);
  }
  return await physicalPathKeyDarwinAsync(p);
}

/**
 * 复用预计算键执行包含判定（sync；供已 realpath 过的多根循环避免重复算键）。
 * 零同步 `lstatSync`（守卫 `perf-hygiene-guard`）：macOS 若出现未证实 NFC-only 命中且未注入 `probeSameEntry`，
 * 固定 fail-closed 返回 `false` —— 这与带异步目录 `lstat` 证明的 `isBrowserPathKeyWithinAsync` 有意不对称（只拒不放）。
 */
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
      return options?.probeSameEntry ? options.probeSameEntry(pair[0], pair[1]) : false;
    }
  }
  return true;
}

/** 复用预计算键执行包含判定（async；macOS 仅在需证明 NFC 等价时执行异步目录 `lstat`）。 */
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

/**
 * 判断 `rawChild` 是否等于 `rawRoot` 或位于 `rawRoot` 之下（async）：
 * - 非 macOS 走零 I/O 词法 `isPathWithin`（调用方若传未解析路径需自行先 realpath）；
 * - macOS 默认先异步 realpath（`options.alreadyCanonical === true` 时跳过重复 realpath）并 fail-closed
 *   捕获规范化异常（返回 `false`），再执行键比较与目录同 inode NFC 证明，防未解析 symlink 绕过 `needsNfcProof`。
 */
export async function isBrowserPathWithinAsync(
  rawChild: string,
  rawRoot: string,
  options?: BrowserPathOptions,
): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "darwin") {
    return isPathWithin(rawChild, rawRoot);
  }
  if (isWindowsPath(rawChild) !== isWindowsPath(rawRoot)) return false;
  let child = rawChild;
  let root = rawRoot;
  if (!options?.alreadyCanonical) {
    try {
      [child, root] = await Promise.all([
        resolveRealOrAncestorAsync(rawChild),
        resolveRealOrAncestorAsync(rawRoot),
      ]);
    } catch {
      return false;
    }
  }
  const [childKey, rootKey] = await Promise.all([
    browserPathKeyAsync(child, options),
    browserPathKeyAsync(root, options),
  ]);
  return await isBrowserPathKeyWithinAsync(child, childKey, root, rootKey, options);
}

/**
 * 清理根保护专用异步键相等比较（**不含** `sameInode` 捷径，避免硬链接别名混淆；
 * 仅用于只拒不放的清理根保护；路径漂移校验严禁调用本函数，须继续使用严格 `===`）。
 */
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
 * 浏览器 `fsGuard` 写/上传校验：先按原始形式校验（保留 `caf*\u0301` 等被 `*` 截断的组合符 glob 命中），
 * macOS 下再按 NFC 归一形式补检一次（防 Finder NFD 路径绕过 UI 输入的 NFC deny 规则）；任一命中即抛错。
 */
export function assertBrowserFsEditAllowed(
  rules: readonly FsGuardRule[] | undefined,
  target: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!rules?.length) return;
  assertFsEditAllowed([...rules], target);
  if (platform !== "darwin") return;
  const nfcRules = rules.map((r) =>
    r && typeof r.pattern === "string"
      ? { ...r, pattern: r.pattern.normalize("NFC") }
      : r,
  );
  assertFsEditAllowed(nfcRules, target.normalize("NFC"));
}
