/**
 * artifactBroker —— 浏览器全模块唯一文件落盘、安全流写盘、上传暂存、原生临时文件与大载荷 Spill 网关（L1）。
 *
 * 硬约束（由 scripts/browser-arch-guard.mjs B5 与 perf-hygiene-guard.mjs 共同守卫）：
 * - 全模块全部文件写盘与临时文件分配统一收敛于本文件，彻底清零所有 os.tmpdir() 兜底；
 * - 异步落盘路径采用 `node:fs/promises` + 异步流（macOS 异步边界校验走 `isBrowserPathWithinAsync` /
 *   `physicalPathKeyDarwinAsync`）；`prepareSavePathCandidate` 与同步 `admitSavePath` 仍依赖 `realpathResolved`；
 * - 沿用 `<userData>/browser-payloads/<sanitize(sessionId)>`（0o700），零破坏 SessionManager 清理与 localLinks 渲染；
 * - LRU 淘汰显式豁免 `uploads/`、`tmp/` 子目录与当次刚写产物；
 * - 严格保持 L1 依赖边界：零 L3 工具导入（物理断 D7 环）。
 *
 * 纯 Node `fs` 威胁边界显式声明：
 * - Node.js `fs` 未暴露 POSIX `openat`/`renameat2` 目录句柄级原子重命名原语；在共享工作区目录中，
 *   理论上仍存在攻击者并发替换祖先目录段的极窄 TOCTOU 窗口。
 * - 因此：自动化/批量落盘一律强制落入应用独享 `0o700` 隔离目录 `<userData>/browser-payloads/<sid>`
 *   （同目录 `O_CREAT|O_EXCL|O_NOFOLLOW` + `link()` 原子非覆写发布）；用户显式指定工作区/下载路径
 *   的新建文件按权限档/父目录记忆授权，缺失快照与覆盖任意既有文件仍恒强制人工 `per_call` 审批（`auto`/`yolo` 亦不得绕过），
 *   并在锁内执行二次 `admitSavePathAsync` + 父目录 `(dev, ino)` 身份校验 + 存在性漂移校验
 *   + Windows `lstat`+`realpath`+`fstat` ReparsePoint/symlink 拦截 + 新建文件 `link()` 非覆写发布 + Windows `EBUSY`/`EPERM` 有界退避重试。
 */

import { randomBytes } from "node:crypto";
import { constants, type Stats, type WriteStream } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";

import { app } from "electron";

import { cutDetachedText } from "@shared/text";
import type { FsGuardRule } from "@shared/types";

import { realpathResolved, realpathResolvedAsync } from "../fs/guard";
import { L } from "../i18n";
import type { SaveTargetLike } from "../infra/approvalGate";
import { log } from "../log/logger";
import { sleep } from "../util/async";
import { isPathWithin } from "../util/pathFlavor";
import {
  assertBrowserFsEditAllowed,
  browserPathKey,
  browserPathKeyAsync,
  isBrowserPathKeyWithin,
  isBrowserPathKeyWithinAsync,
  isBrowserPathWithinAsync,
  isSameBrowserPathAsync,
  resolveRealOrAncestorAsync,
} from "./browserPath";
import { BUDGET } from "./budget";
import { decodeInlineUploadBase64, validateInlineFileName } from "./inlineUploadArgs";

const CANONICAL_PATH_OPTS = { alreadyCanonical: true } as const;

/** 落盘路径一律走 native realpath（与 `realpathResolved` 同口径）。
 *  非 native 的 `fs/promises.realpath` 不展开 Windows 8.3 短名（`RUNNER~1`），
 *  与 `realpathResolved(opts.isolatedRoot)` 混算会把隔离目录自己的子路径判成
 *  「越出隔离根」而拒绝写入。 */
const realpath = realpathResolvedAsync;

/** 每会话落盘目录保留份数（超量按 mtime 淘汰最旧，防无限堆积）。 */
export const PAYLOAD_KEEP_PER_SESSION = 20;

/** 暂存上传文件最长保留窗口（30 分钟）；到期由 unref() 定时器自动回收并在下次暂存兜底修剪。 */
export const INLINE_UPLOAD_TTL_MS = 30 * 60 * 1000;

const RETRY_DELAYS_MS = [25, 75, 150] as const;

export type SaveDenyReason =
  | "invalid"
  | "no-roots"
  | "outside-roots"
  | "symlink"
  | "not-regular"
  | "not-directory"
  | "guard-denied";

export type SaveVerdict =
  | { ok: true; realPath: string }
  | { ok: false; reason: SaveDenyReason };

export interface SavePathDeps {
  /** 允许保存的根目录集合：roots[0] 为会话工作区根（相对路径基准，可为空）。 */
  roots: readonly string[];
  guardRules?: FsGuardRule[];
  allowDirectory?: boolean;
  /** frames 目录导出等场景：要求目标要么不存在、要么是真实目录（拒绝已存在的普通文件）。 */
  requireDirectory?: boolean;
}

/** 审批至落盘期间发生父目录替换或新建→覆写漂移时抛出的哨兵错误。 */
export class ArtifactDriftError extends Error {
  readonly code = "ARTIFACT_DRIFT";
  constructor(message: string) {
    super(message);
    this.name = "ArtifactDriftError";
  }
}

/** 落盘安全校验拒绝（越界 / symlink / 非普通文件 / fsGuard 拦截）时抛出的哨兵错误，严禁调用方静默降级吞错。 */
export class ArtifactSecurityError extends Error {
  readonly code = "ARTIFACT_SECURITY";
  constructor(message: string) {
    super(message);
    this.name = "ArtifactSecurityError";
  }
}

export interface PayloadWriteOptions {
  ext?: "txt" | "json";
  pageId?: string;
}

export type MaybePromise<T> = T | Promise<T>;

export type PayloadWriter = (
  sessionId: string,
  tool: string,
  text: string,
  opts?: PayloadWriteOptions,
) => MaybePromise<string | undefined>;

export type PayloadBinaryExtension = "png" | "jpeg" | "webp";

export interface BinaryPayloadWriteOptions {
  /** 扩展名必须由图像 buffer 魔数识别后的实际格式决定。 */
  ext: PayloadBinaryExtension;
  pageId?: string;
}

export type BinaryPayloadWriter = (
  sessionId: string,
  tool: string,
  data: Buffer,
  opts: BinaryPayloadWriteOptions,
) => MaybePromise<string | undefined>;

export interface BinaryPayloadSpill {
  filePath: string;
  artifactId: string;
  size: number;
  format: PayloadBinaryExtension;
}

export interface WriteAtomicOptions {
  /** 审批期捕获的目标安全快照；存在时锁内强制校验父目录 (dev,ino) 与存在性零漂移。 */
  saveTarget?: SaveTargetLike;
  /** 若传入则在落盘前于锁内重跑 `admitSavePathAsync`。 */
  admitDeps?: SavePathDeps;
  /** 显式指定是否允许覆盖既有普通文件；缺省时由 `saveTarget` 推导（新建/隔离默认 false 走 link()）。 */
  allowOverwrite?: boolean;
  /** 是否属于应用隔离目录（0o700 目录 + 0o600 文件权限）。 */
  isolated?: boolean;
  /** 隔离根目录约束：当 isolated=true 且传入时验证最终目录不逃逸该根。 */
  isolatedRoot?: string;
  /** 临时文件名前缀。 */
  tmpPrefix?: string;
}

export interface SafeWriteStreamOptions extends WriteAtomicOptions {
  encoding?: BufferEncoding;
}

export interface SafeWriteStreamHandle {
  readonly stream: WriteStream;
  readonly tmpPath: string;
  readonly targetPath: string;
  commit: () => Promise<void>;
  abort: () => Promise<void>;
}

export interface AllocatedNativeTempFile {
  readonly sessionId: string;
  readonly filePath: string;
  readonly tmpDirReal: string;
}

export interface AllocatedSameDirTempFile {
  readonly tmpPath: string;
  readonly targetPath: string;
  readonly targetDirReal: string;
  readonly opts?: WriteAtomicOptions;
}

export type StageUploadResult =
  | { ok: true; realPath: string; stagingDir: string; bytes: number }
  | { ok: false; error: string };

/** 落盘目录（`<userData>/browser-payloads/<sanitize(sessionId)>`；与 SessionManager 清理及 localLinks 同源）。 */
export function payloadDirOf(sessionId: string): string {
  return join(
    app.getPath("userData"),
    "browser-payloads",
    sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon",
  );
}

export function saveDeniedText(reason: SaveDenyReason): string {
  switch (reason) {
    case "no-roots":
      return L(
        "拒绝保存截图：当前会话未配置可用工作区或保存根目录（相对路径需工作区根目录）",
        "Screenshot save denied: no workspace or save root configured for this session (relative paths require a workspace root)",
      );
    case "outside-roots":
      return L(
        "拒绝保存截图：目标路径不在会话工作区、下载或浏览器载荷目录内",
        "Screenshot save denied: target path is outside the session workspace, downloads, or browser payloads directory",
      );
    case "symlink":
      return L("拒绝保存截图：不允许写入符号链接目标", "Screenshot save denied: refusing to overwrite a symbolic link");
    case "not-regular":
      return L("拒绝保存截图：目标路径已存在且不是普通文件", "Screenshot save denied: target exists and is not a regular file");
    case "not-directory":
      return L("拒绝保存：frames 格式要求目录路径，目标路径已存在普通文件", "Save denied: frames format requires a directory path, but target is an existing file");
    case "guard-denied":
      return L("拒绝保存截图：目标路径命中安全保护规则（fsGuard）", "Screenshot save denied: target path blocked by fsGuard policy");
    default:
      return L(
        "拒绝保存截图：无效的文件路径参数（请传工作区相对路径如 x.png、工作区/下载目录内的绝对路径，或省略 filePath 由宿主写入隔离目录；勿使用 %VAR%、~ 或 $VAR 占位符）",
        "Screenshot save denied: invalid file path (pass a workspace-relative path like x.png, an absolute path inside the workspace/downloads directory, or omit filePath to save to the isolated directory; do not use %VAR%, ~, or $VAR placeholders)",
      );
  }
}

function validRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of roots) {
    if (typeof r !== "string" || !r.trim()) continue;
    try {
      out.push(realpathResolved(r));
    } catch {
      /* 忽略异常根 */
    }
  }
  return out;
}

/** 检测路径中是否包含未展开的环境变量/家目录占位符（避免在工作区建字面目录或误伤正常含 `%` 文件名）。 */
function hasUnexpandedEnvPlaceholder(rawPath: string): boolean {
  const segments = rawPath.split(/[\\/]+/);
  if (segments.some((seg) => /^%[A-Za-z_][A-Za-z0-9_().-]*%$/.test(seg))) return true;
  const first = segments[0] ?? "";
  return first === "~" || /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(first);
}

/** 共享纯参数与根目录预检（供 `admitSavePathAsync` 与 `screenshotTool.admitSavePath` 单一真源复用）。 */
export function prepareSavePathCandidate(
  rawPath: string,
  deps: SavePathDeps,
): { ok: true; candidate: string; roots: string[] } | { ok: false; reason: SaveDenyReason } {
  if (!rawPath || typeof rawPath !== "string") return { ok: false, reason: "invalid" };
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    /^(?:file|https?):/i.test(trimmed) ||
    hasUnexpandedEnvPlaceholder(trimmed)
  ) {
    return { ok: false, reason: "invalid" };
  }

  let candidate: string;
  if (isAbsolute(trimmed)) {
    candidate = resolve(trimmed);
  } else {
    const wsRoot = deps.roots[0]?.trim();
    if (!wsRoot) return { ok: false, reason: "no-roots" };
    candidate = resolve(wsRoot, trimmed);
  }

  const roots = validRoots(deps.roots);
  if (roots.length === 0) return { ok: false, reason: "no-roots" };
  return { ok: true, candidate, roots };
}

/** 共享文件类型校验（拒绝 symlink 与类型不符目标）。 */
export function checkSaveTargetStats(lst: Stats, deps: SavePathDeps): SaveDenyReason | undefined {
  if (lst.isSymbolicLink()) return "symlink";
  if (deps.requireDirectory) return lst.isDirectory() ? undefined : "not-directory";
  if (lst.isFile() || (deps.allowDirectory === true && lst.isDirectory())) return undefined;
  return "not-regular";
}

/** 共享真实路径根内校验（sync；零同步 lstatSync，macOS 未证实 NFD/NFC 差异时 fail-closed 返回 outside-roots）。 */
export function resolveAdmitTargetWithinRoots(
  candidate: string,
  roots: readonly string[],
): { ok: true; realTarget: string } | { ok: false; reason: SaveDenyReason } {
  let realTarget: string;
  try {
    realTarget = realpathResolved(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const realKey = browserPathKey(realTarget);
  if (!roots.some((r) => isBrowserPathKeyWithin(realTarget, realKey, r, browserPathKey(r)))) {
    return { ok: false, reason: "outside-roots" };
  }
  return { ok: true, realTarget };
}

/** 异步共享真实路径根内校验（macOS 默认走零同步 FS 的 `physicalPathKeyDarwinAsync`）。 */
async function resolveAdmitTargetWithinRootsAsync(
  candidate: string,
  roots: readonly string[],
): Promise<{ ok: true; realTarget: string } | { ok: false; reason: SaveDenyReason }> {
  let realTarget: string;
  try {
    realTarget = await resolveRealOrAncestorAsync(candidate);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const [childKey, rootKeys] = await Promise.all([
    browserPathKeyAsync(realTarget),
    Promise.all(roots.map((r) => browserPathKeyAsync(r))),
  ]);
  for (let i = 0; i < roots.length; i++) {
    if (await isBrowserPathKeyWithinAsync(realTarget, childKey, roots[i]!, rootKeys[i]!)) {
      return { ok: true, realTarget };
    }
  }
  return { ok: false, reason: "outside-roots" };
}

/** 共享 fsGuard 安全保护规则校验（原始形式 + macOS NFC 双检，防 glob 退化与 NFD 绕过）。 */
export function checkSaveGuardRules(realTarget: string, deps: SavePathDeps): SaveDenyReason | undefined {
  if (!deps.guardRules?.length) return undefined;
  try {
    assertBrowserFsEditAllowed(deps.guardRules, realTarget);
    return undefined;
  } catch {
    return "guard-denied";
  }
}

/** 异步路径安全准入（锁内二次复核与 ArtifactBroker 共用；边界比较走异步路径键，`prepareSavePathCandidate` 预检仍走 `realpathResolved`）。 */
export async function admitSavePathAsync(rawPath: string, deps: SavePathDeps): Promise<SaveVerdict> {
  const prep = prepareSavePathCandidate(rawPath, deps);
  if (!prep.ok) return prep;

  try {
    const lst = await lstat(prep.candidate);
    const typeErr = checkSaveTargetStats(lst, deps);
    if (typeErr) return { ok: false, reason: typeErr };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "invalid" };
    }
  }

  const resolved = await resolveAdmitTargetWithinRootsAsync(prep.candidate, prep.roots);
  if (!resolved.ok) return resolved;

  try {
    const realLst = await lstat(resolved.realTarget);
    const typeErr = checkSaveTargetStats(realLst, deps);
    if (typeErr) return { ok: false, reason: typeErr };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "invalid" };
    }
  }

  const guardErr = checkSaveGuardRules(resolved.realTarget, deps);
  if (guardErr) return { ok: false, reason: guardErr };

  return { ok: true, realPath: resolved.realTarget };
}

function isRetryableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

async function retryFsOp<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsError(err) || i === RETRY_DELAYS_MS.length) throw err;
      await sleep(RETRY_DELAYS_MS[i]!);
    }
  }
  throw lastErr;
}

async function assertTargetRegularOrAbsent(targetPath: string): Promise<boolean> {
  try {
    const lst = await lstat(targetPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new ArtifactSecurityError(
        L("目标路径存在符号链接或非普通文件，拒绝写入", "Target path is a symlink or non-regular file; write rejected"),
      );
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

async function verifySaveTargetDrift(
  targetPath: string,
  saveTarget: SaveTargetLike | undefined,
): Promise<boolean> {
  const isRegularFile = await assertTargetRegularOrAbsent(targetPath);
  if (!saveTarget) return isRegularFile;
  if (saveTarget.exists) {
    if (!isRegularFile) {
      throw new ArtifactDriftError(
        L(
          "已审批覆写的目标文件在审批后被删除，拒绝继续写入；请重新核对并审批",
          "Approved target file was deleted after approval; refusing write — please re-verify and approve",
        ),
      );
    }
    if (saveTarget.targetDevIno) {
      const targetSt = await lstat(targetPath);
      if (`${targetSt.dev}:${targetSt.ino}:${targetSt.ctimeMs}:${targetSt.size}` !== saveTarget.targetDevIno) {
        throw new ArtifactDriftError(
          L(
            "目标文件在审批后被替换为其他文件，拒绝覆写；请重新核对并审批",
            "Target file was replaced after approval; refusing overwrite — please re-verify and approve",
          ),
        );
      }
    }
  } else if (isRegularFile) {
    throw new ArtifactDriftError(
      L(
        "目标文件在审批后已存在，拒绝静默覆写；请重新核对并审批",
        "Target file appeared after approval; refusing silent overwrite — please re-verify and approve",
      ),
    );
  }
  const verifyDirIdentity = async (dirPath: string, expectedDevIno: string, labelZh: string, labelEn: string): Promise<void> => {
    try {
      const st = await lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ArtifactDriftError(
          L(`${labelZh}已变为符号链接或非目录，拒绝写入`, `${labelEn} became a symlink or non-directory`),
        );
      }
      if (`${st.dev}:${st.ino}` !== expectedDevIno) {
        throw new ArtifactDriftError(
          L(`${labelZh}在审批后发生变化，拒绝写入；请重新核对并审批`, `${labelEn} changed after approval; refusing write`),
        );
      }
    } catch (err) {
      if (err instanceof ArtifactDriftError) throw err;
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new ArtifactDriftError(
          L(`${labelZh}在审批后已被删除，拒绝写入；请重新核对并审批`, `${labelEn} was deleted after approval; refusing write`),
        );
      }
      throw err;
    }
  };
  if (saveTarget.parentDevIno) {
    await verifyDirIdentity(dirname(targetPath), saveTarget.parentDevIno, "目标父目录", "Target parent directory");
  }
  if (saveTarget.ancestorPath && saveTarget.ancestorDevIno) {
    await verifyDirIdentity(saveTarget.ancestorPath, saveTarget.ancestorDevIno, "目标祖先目录", "Target ancestor directory");
  }
  return isRegularFile;
}

/** 确保会话隔离目录存在且为非 symlink 的 0o700 目录（纯异步）。 */
export async function ensureSafePayloadDir(dir: string): Promise<string> {
  const parent = dirname(dir);
  const userDataDir = dirname(parent);
  try {
    await lstat(userDataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    await mkdir(userDataDir, { recursive: true });
  }
  for (const d of [parent, dir]) {
    try {
      const st = await lstat(d);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(
          L("payload 目录存在符号链接或非目录，拒绝写入", "Payload directory is a symlink or non-directory; write rejected"),
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      await mkdir(d, { mode: 0o700 });
      const created = await lstat(d);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(
          L("payload 目录存在符号链接或非目录，拒绝写入", "Payload directory is a symlink or non-directory; write rejected"),
        );
      }
    }
    try {
      await chmod(d, 0o700);
    } catch {
      /* Windows 等不支持 POSIX mode 的平台静默跳过 */
    }
  }
  const realParent = await realpath(parent);
  const realDir = await realpath(dir);
  if (!(await isBrowserPathWithinAsync(realDir, realParent, CANONICAL_PATH_OPTS))) {
    throw new Error(L("payload 目录越界，拒绝写入", "Payload directory escapes allowed root; write rejected"));
  }
  return realDir;
}

/** 确保隔离目录下的安全子目录（如 uploads/、tmp/、frames 目录）存在且无 symlink 逃逸。 */
export async function ensureSafeChildDir(parentReal: string, name: string): Promise<string> {
  const dir = resolve(parentReal, name);
  if (!isPathWithin(dir, parentReal)) {
    throw new Error(L("子目录路径越界，拒绝创建", "Child directory escaped parent root"));
  }
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(L("子目录存在符号链接或非目录，拒绝写入", "Child directory is a symlink or non-directory"));
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    await mkdir(dir, { mode: 0o700 });
    const created = await lstat(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(L("子目录存在符号链接或非目录，拒绝写入", "Child directory is a symlink or non-directory"));
    }
  }
  try {
    await chmod(dir, 0o700);
  } catch {
    /* Windows 静默跳过 */
  }
  const realDir = await realpath(dir);
  if (!(await isBrowserPathWithinAsync(realDir, parentReal, CANONICAL_PATH_OPTS))) {
    throw new Error(L("子目录真实路径越界，拒绝使用", "Child directory realpath escaped parent root"));
  }
  return realDir;
}

/** 确保任意已准入输出目录（如 frames 导出目录）安全存在，拒绝 symlink 与审批后目录漂移。 */
export async function ensureOutputDirectory(
  targetDir: string,
  opts?: { isolated?: boolean; admitDeps?: SavePathDeps; saveTarget?: SaveTargetLike; isolatedRoot?: string },
): Promise<string> {
  let effectiveDir = targetDir;
  if (opts?.admitDeps) {
    const v = await admitSavePathAsync(targetDir, { ...opts.admitDeps, allowDirectory: true, requireDirectory: true });
    if (!v.ok) throw new ArtifactSecurityError(saveDeniedText(v.reason));
    if (opts.saveTarget && v.realPath !== opts.saveTarget.canonicalRealPath) {
      throw new ArtifactDriftError(
        L(
          "目标目录真实路径在审批后发生漂移，拒绝写入；请重新核对并审批",
          "Target directory real path drifted after approval; refusing write — please re-verify and approve",
        ),
      );
    }
    effectiveDir = v.realPath;
  }
  const checkDirDrift = async (dirPath: string, expectedDevIno: string, labelZh: string, labelEn: string): Promise<void> => {
    try {
      const dirSt = await lstat(dirPath);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new ArtifactDriftError(
          L(`${labelZh}已变为符号链接或非目录，拒绝写入`, `${labelEn} became a symlink or non-directory`),
        );
      }
      if (`${dirSt.dev}:${dirSt.ino}` !== expectedDevIno) {
        throw new ArtifactDriftError(
          L(`${labelZh}在审批后发生变化，拒绝写入；请重新核对并审批`, `${labelEn} changed after approval; refusing write`),
        );
      }
    } catch (err) {
      if (err instanceof ArtifactDriftError) throw err;
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new ArtifactDriftError(
          L(`${labelZh}在审批后已被删除，拒绝写入；请重新核对并审批`, `${labelEn} was deleted after approval; refusing write`),
        );
      }
      throw err;
    }
  };
  if (opts?.saveTarget?.parentDevIno) {
    await checkDirDrift(dirname(effectiveDir), opts.saveTarget.parentDevIno, "目标父目录", "Target parent directory");
  }
  if (opts?.saveTarget?.ancestorPath && opts?.saveTarget?.ancestorDevIno) {
    await checkDirDrift(opts.saveTarget.ancestorPath, opts.saveTarget.ancestorDevIno, "目标祖先目录", "Target ancestor directory");
  }
  try {
    const st = await lstat(effectiveDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ArtifactSecurityError(
        L("目标目录存在符号链接或非目录，拒绝写入", "Target directory is a symlink or non-directory"),
      );
    }
    if (opts?.saveTarget) {
      if (!opts.saveTarget.exists) {
        throw new ArtifactDriftError(
          L(
            "目标目录在审批后已存在，拒绝静默写入；请重新核对并审批",
            "Target directory appeared after approval; refusing silent write — please re-verify and approve",
          ),
        );
      }
      if (
        opts.saveTarget.targetDevIno &&
        `${st.dev}:${st.ino}:${st.ctimeMs}:${st.size}` !== opts.saveTarget.targetDevIno
      ) {
        throw new ArtifactDriftError(
          L(
            "目标目录在审批后被替换为其他目录，拒绝写入；请重新核对并审批",
            "Target directory was replaced after approval; refusing write — please re-verify and approve",
          ),
        );
      }
    }
  } catch (err) {
    if (err instanceof ArtifactDriftError || err instanceof ArtifactSecurityError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    if (opts?.saveTarget?.exists) {
      throw new ArtifactDriftError(
        L(
          "已审批的目标目录在审批后被删除，拒绝继续写入；请重新核对并审批",
          "Approved target directory was deleted after approval; refusing write — please re-verify and approve",
        ),
      );
    }
    await mkdir(effectiveDir, { recursive: true, ...(opts?.isolated ? { mode: 0o700 } : {}) });
  }
  if (opts?.isolated) {
    try {
      await chmod(effectiveDir, 0o700);
    } catch {
      /* ignore */
    }
  }
  const realDir = await realpath(effectiveDir);
  if (opts?.isolated && opts?.isolatedRoot) {
    const realIso = realpathResolved(opts.isolatedRoot);
    if (!(await isBrowserPathWithinAsync(realDir, realIso, CANONICAL_PATH_OPTS))) {
      throw new ArtifactSecurityError(
        L("目标目录越出隔离根目录，拒绝写入", "Target directory escaped isolated root"),
      );
    }
  }
  return realDir;
}

async function ensureParentDirForTarget(
  targetPath: string,
  opts?: WriteAtomicOptions,
): Promise<string> {
  const dir = dirname(targetPath);
  const isolated = opts?.isolated === true || opts?.saveTarget?.isolated === true;
  await mkdir(dir, { recursive: true, ...(isolated ? { mode: 0o700 } : {}) });
  const dirLst = await lstat(dir);
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new ArtifactSecurityError(
      L("目标父目录存在符号链接或非目录，拒绝写入", "Target parent directory is a symlink or non-directory"),
    );
  }
  if (isolated) {
    try {
      await chmod(dir, 0o700);
    } catch {
      /* ignore */
    }
  }
  const realDir = await realpath(dir);
  if (isolated && opts?.isolatedRoot) {
    const realIso = realpathResolved(opts.isolatedRoot);
    if (!(await isBrowserPathWithinAsync(realDir, realIso, CANONICAL_PATH_OPTS))) {
      throw new ArtifactSecurityError(
        L("目标目录越出隔离根目录，拒绝写入", "Target directory escaped isolated root"),
      );
    }
  }
  return realDir;
}

async function waitStreamClosed(stream: WriteStream, timeoutMs = 1_000): Promise<boolean> {
  if (stream.closed) return true;
  return await new Promise<boolean>((resolveWait) => {
    let settled = false;
    const finish = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("close", onClose);
      resolveWait(closed);
    };
    const onClose = (): void => finish(true);
    const timer = setTimeout(() => finish(stream.closed), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    stream.once("close", onClose);
    if (stream.closed) finish(true);
  });
}

async function publishTempFile(
  tmpPath: string,
  targetPath: string,
  opts: {
    allowOverwrite: boolean;
    saveTarget?: SaveTargetLike;
    isolated?: boolean;
    admitDeps?: SavePathDeps;
    isolatedRoot?: string;
  },
): Promise<void> {
  if (opts.admitDeps) {
    const verdict = await admitSavePathAsync(targetPath, opts.admitDeps);
    if (!verdict.ok) {
      throw new ArtifactSecurityError(saveDeniedText(verdict.reason));
    }
    if (verdict.realPath !== targetPath) {
      throw new ArtifactDriftError(
        L(
          "目标路径真实位置在发布前发生漂移，拒绝写入；请重新核对并审批",
          "Target real path drifted before publish; refusing write — please re-verify and approve",
        ),
      );
    }
  }
  if (opts.isolated && opts.isolatedRoot) {
    const realDir = await realpath(dirname(targetPath));
    const realIso = realpathResolved(opts.isolatedRoot);
    if (!(await isBrowserPathWithinAsync(realDir, realIso, CANONICAL_PATH_OPTS))) {
      throw new ArtifactSecurityError(
        L("目标目录越出隔离根目录，拒绝写入", "Target directory escaped isolated root"),
      );
    }
  }
  await verifySaveTargetDrift(targetPath, opts.saveTarget);
  if (!opts.allowOverwrite) {
    // 非覆写模式严格用 hard-link 原子发布：并发创建或 symlink 必抛 EEXIST，绝不静默覆盖。
    try {
      await retryFsOp(() => link(tmpPath, targetPath));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        const msg = L(
          "目标文件在原子发布瞬间已存在，拒绝静默覆写",
          "Target file already existed at atomic publish time; refusing silent overwrite",
        );
        throw opts.saveTarget ? new ArtifactDriftError(msg) : new ArtifactSecurityError(msg);
      }
      throw err;
    }
    await retryFsOp(() => rm(tmpPath, { force: true })).catch(() => undefined);
    return;
  }
  await retryFsOp(() => rename(tmpPath, targetPath));
}

// =========================================================================
// 原语 1：writeAtomic（原子落盘：锁内复核 + O_CREAT|O_EXCL|O_NOFOLLOW + link/rename）
// =========================================================================

export async function writeAtomic(
  targetPath: string,
  data: Buffer | string,
  opts?: WriteAtomicOptions,
): Promise<string> {
  let effectivePath = targetPath;
  if (opts?.admitDeps) {
    const verdict = await admitSavePathAsync(targetPath, opts.admitDeps);
    if (!verdict.ok) throw new ArtifactSecurityError(saveDeniedText(verdict.reason));
    if (opts.saveTarget && verdict.realPath !== opts.saveTarget.canonicalRealPath) {
      throw new ArtifactDriftError(
        L(
          "目标路径真实位置在审批后发生漂移，拒绝写入；请重新核对并审批",
          "Target real path drifted after approval; refusing write — please re-verify and approve",
        ),
      );
    }
    effectivePath = verdict.realPath;
  }

  const isolated = opts?.isolated === true || opts?.saveTarget?.isolated === true;
  await verifySaveTargetDrift(effectivePath, opts?.saveTarget);
  // 缺审批上下文（未传 allowOverwrite 且未传 saveTarget）恒 fail-closed 禁止覆写既有文件。
  const allowOverwrite = opts?.allowOverwrite ?? opts?.saveTarget?.exists ?? false;

  const realDir = await ensureParentDirForTarget(effectivePath, opts);
  const tmpPrefix = opts?.tmpPrefix ?? ".cs-artifact";
  const tmpPath = join(
    realDir,
    `${tmpPrefix}-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
  );
  const openFlags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    (constants.O_NOFOLLOW ?? 0);

  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(tmpPath, openFlags, 0o600);
    // Windows 上 O_NOFOLLOW 为 0，补充 lstat + realpath + fstat 校验拒 ReparsePoint/symlink
    const [tmpLst, tmpFst, tmpReal] = await Promise.all([
      lstat(tmpPath),
      fh.stat(),
      realpath(tmpPath),
    ]);
    if (
      tmpLst.isSymbolicLink() ||
      !tmpLst.isFile() ||
      !tmpFst.isFile() ||
      tmpLst.dev !== tmpFst.dev ||
      tmpLst.ino !== tmpFst.ino ||
      !(await isBrowserPathWithinAsync(tmpReal, realDir, CANONICAL_PATH_OPTS))
    ) {
      throw new ArtifactSecurityError(
        L("临时文件安全校验失败，拒绝写入", "Temp file safety check failed; write rejected"),
      );
    }
    if (isolated) {
      try {
        await fh.chmod(0o600);
      } catch {
        /* best-effort POSIX 0600 */
      }
    }
    await fh.writeFile(data);
    await fh.close();
    fh = undefined;
    await publishTempFile(tmpPath, effectivePath, {
      allowOverwrite,
      saveTarget: opts?.saveTarget,
      isolated,
      admitDeps: opts?.admitDeps,
      isolatedRoot: opts?.isolatedRoot,
    });
    return effectivePath;
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    await retryFsOp(() => rm(tmpPath, { force: true })).catch(() => undefined);
    throw err;
  }
}

// =========================================================================
// 原语 2：createSafeWriteStream（大文件流式原子落盘：O_NOFOLLOW+fstat + close 同步 + 发布前复核）
// =========================================================================

export async function createSafeWriteStream(
  targetPath: string,
  opts?: SafeWriteStreamOptions,
): Promise<SafeWriteStreamHandle> {
  let effectivePath = targetPath;
  if (opts?.admitDeps) {
    const verdict = await admitSavePathAsync(targetPath, opts.admitDeps);
    if (!verdict.ok) throw new ArtifactSecurityError(saveDeniedText(verdict.reason));
    if (opts.saveTarget && verdict.realPath !== opts.saveTarget.canonicalRealPath) {
      throw new ArtifactDriftError(
        L(
          "目标路径真实位置在审批后发生漂移，拒绝写入；请重新核对并审批",
          "Target real path drifted after approval; refusing write — please re-verify and approve",
        ),
      );
    }
    effectivePath = verdict.realPath;
  }

  const isolated = opts?.isolated === true || opts?.saveTarget?.isolated === true;
  await verifySaveTargetDrift(effectivePath, opts?.saveTarget);
  // 缺审批上下文恒 fail-closed 禁止静默覆写。
  const allowOverwrite = opts?.allowOverwrite ?? opts?.saveTarget?.exists ?? false;

  const realDir = await ensureParentDirForTarget(effectivePath, opts);
  const tmpPrefix = opts?.tmpPrefix ?? ".cs-stream";
  const tmpPath = join(
    realDir,
    `${tmpPrefix}-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
  );
  const openFlags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    (constants.O_NOFOLLOW ?? 0);

  let fh: Awaited<ReturnType<typeof open>> | undefined;
  let stream: WriteStream;
  let createdDev: number;
  let createdIno: number;
  try {
    fh = await open(tmpPath, openFlags, 0o600);
    const [tmpLst, tmpFst, tmpReal] = await Promise.all([
      lstat(tmpPath),
      fh.stat(),
      realpath(tmpPath),
    ]);
    if (
      tmpLst.isSymbolicLink() ||
      !tmpLst.isFile() ||
      !tmpFst.isFile() ||
      tmpLst.dev !== tmpFst.dev ||
      tmpLst.ino !== tmpFst.ino ||
      !(await isBrowserPathWithinAsync(tmpReal, realDir, CANONICAL_PATH_OPTS))
    ) {
      throw new ArtifactSecurityError(
        L("临时流文件安全校验失败，拒绝写入", "Temp stream file safety check failed; write rejected"),
      );
    }
    createdDev = tmpFst.dev;
    createdIno = tmpFst.ino;
    try {
      await fh.chmod(0o600);
    } catch {
      /* best-effort POSIX 0600 */
    }
    stream = fh.createWriteStream({
      encoding: opts?.encoding ?? "utf8",
      autoClose: true,
    });
    // 所有权移交 WriteStream
    fh = undefined;
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
    await retryFsOp(() => rm(tmpPath, { force: true })).catch(() => undefined);
    throw err;
  }

  let state: "open" | "committing" | "committed" | "aborted" | "failed" = "open";
  return {
    stream,
    tmpPath,
    targetPath: effectivePath,
    async commit(): Promise<void> {
      if (state === "committed") return;
      if (state !== "open") {
        throw new Error(L("写入流句柄已中止或失败，不可提交", "Write stream handle already aborted or failed"));
      }
      state = "committing";
      try {
        const closed = await waitStreamClosed(stream, 2_000);
        if (!closed || stream.errored) {
          try {
            if (!stream.destroyed && !stream.closed) stream.destroy();
          } catch {
            /* ignore */
          }
          await waitStreamClosed(stream, 500);
          throw (
            stream.errored ??
            new Error(L("写入流未能在时限内关闭，取消原子发布", "Write stream did not close in time; publish aborted"))
          );
        }
        if (opts?.admitDeps) {
          const verdict = await admitSavePathAsync(effectivePath, opts.admitDeps);
          if (!verdict.ok) {
            throw new ArtifactSecurityError(saveDeniedText(verdict.reason));
          }
          if (verdict.realPath !== effectivePath) {
            throw new ArtifactDriftError(
              L(
                "目标路径真实位置在发布前发生漂移，拒绝写入；请重新核对并审批",
                "Target real path drifted before publish; refusing write — please re-verify and approve",
              ),
            );
          }
        }
        const [tmpLst, tmpReal] = await Promise.all([lstat(tmpPath), realpath(tmpPath)]);
        if (
          tmpLst.isSymbolicLink() ||
          !tmpLst.isFile() ||
          tmpLst.dev !== createdDev ||
          tmpLst.ino !== createdIno ||
          !(await isBrowserPathWithinAsync(tmpReal, realDir, CANONICAL_PATH_OPTS))
        ) {
          throw new ArtifactSecurityError(
            L("临时流文件身份校验失败，拒绝发布", "Temp stream file identity check failed"),
          );
        }
        await publishTempFile(tmpPath, effectivePath, {
          allowOverwrite,
          saveTarget: opts?.saveTarget,
          isolated,
          admitDeps: opts?.admitDeps,
          isolatedRoot: opts?.isolatedRoot,
        });
        state = "committed";
      } catch (err) {
        state = "failed";
        await retryFsOp(() => rm(tmpPath, { force: true })).catch(() => undefined);
        throw err;
      }
    },
    async abort(): Promise<void> {
      if (state === "committed" || state === "aborted") return;
      state = "aborted";
      try {
        if (!stream.destroyed && !stream.closed) stream.destroy();
      } catch {
        /* ignore */
      }
      await waitStreamClosed(stream, 500);
      await retryFsOp(() => rm(tmpPath, { force: true })).catch(() => undefined);
    },
  };
}

// =========================================================================
// 原语 3：stageUploadFile + 生命周期清理（uploads/ 豁免 LRU）
// =========================================================================

const stagedTimers = new Map<string, { sessionId: string; timer: ReturnType<typeof setTimeout> }>();

function cancelStagedTimer(dirPath: string | undefined): void {
  if (!dirPath) return;
  const entry = stagedTimers.get(dirPath);
  if (entry) {
    clearTimeout(entry.timer);
    stagedTimers.delete(dirPath);
  }
}

function scheduleUploadTtlCleanup(sessionId: string, stagingDir: string): void {
  cancelStagedTimer(stagingDir);
  const timer = setTimeout(() => {
    stagedTimers.delete(stagingDir);
    void cleanupStagedUpload(sessionId, stagingDir);
  }, INLINE_UPLOAD_TTL_MS);
  (timer as { unref?: () => void }).unref?.();
  stagedTimers.set(stagingDir, { sessionId, timer });
}

/** 停止服务或测试收尾时取消所有未触发的暂存清理定时器。 */
export function clearAllStagedUploadTimers(): void {
  for (const entry of stagedTimers.values()) {
    clearTimeout(entry.timer);
  }
  stagedTimers.clear();
}

async function pruneStagedUploadDirs(uploadsRootReal: string, exemptDir?: string): Promise<void> {
  try {
    const now = Date.now();
    const entries: Array<{ name: string; full: string; mtime: number }> = [];
    for (const name of await readdir(uploadsRootReal)) {
      const full = join(uploadsRootReal, name);
      if (exemptDir && full === exemptDir) continue;
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (now - st.mtimeMs > INLINE_UPLOAD_TTL_MS) {
          cancelStagedTimer(full);
          await rm(full, { recursive: true, force: true });
          continue;
        }
        entries.push({ name, full, mtime: st.mtimeMs });
      } catch {
        /* ignore vanished */
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(PAYLOAD_KEEP_PER_SESSION)) {
      cancelStagedTimer(old.full);
      await rm(old.full, { recursive: true, force: true });
    }
  } catch {
    /* best-effort 清理 */
  }
}

/** 安全删除单次内联上传暂存子目录（严格限定在 `<payloadDirOf(sessionId)>/uploads/` 内）。 */
export async function cleanupStagedUpload(
  sessionId: string,
  stagingDir: string | undefined,
): Promise<void> {
  if (!sessionId || !stagingDir) return;
  cancelStagedTimer(stagingDir);
  try {
    const baseReal = await realpath(payloadDirOf(sessionId));
    const uploadsRoot = resolve(baseReal, "uploads");
    const uploadsSt = await lstat(uploadsRoot);
    if (uploadsSt.isSymbolicLink() || !uploadsSt.isDirectory()) return;
    const uploadsRootReal = await realpath(uploadsRoot);
    const targetSt = await lstat(stagingDir);
    if (targetSt.isSymbolicLink()) return;
    const targetReal = await realpath(stagingDir);
    cancelStagedTimer(targetReal);
    if ((await isSameBrowserPathAsync(targetReal, uploadsRootReal)) || !(await isBrowserPathWithinAsync(targetReal, uploadsRootReal, CANONICAL_PATH_OPTS))) return;
    await rm(targetReal, { recursive: true, force: true });
  } catch {
    /* ENOENT 或路径已不存在时静默忽略 */
  }
}

/** 会话结束 / reset / clear 时清理整桶内联上传暂存目录 `<payloadDirOf(sessionId)>/uploads`。 */
export async function cleanupSessionUploads(sessionId: string): Promise<void> {
  if (!sessionId) return;
  for (const [dir, entry] of stagedTimers) {
    if (entry.sessionId === sessionId) {
      clearTimeout(entry.timer);
      stagedTimers.delete(dir);
    }
  }
  try {
    const baseReal = await realpath(payloadDirOf(sessionId));
    const uploadsRoot = resolve(baseReal, "uploads");
    const st = await lstat(uploadsRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    const uploadsRootReal = await realpath(uploadsRoot);
    if ((await isSameBrowserPathAsync(uploadsRootReal, baseReal)) || !(await isBrowserPathWithinAsync(uploadsRootReal, baseReal, CANONICAL_PATH_OPTS))) return;
    await rm(uploadsRootReal, { recursive: true, force: true });
  } catch {
    /* ENOENT 或未创建时静默忽略 */
  }
}

/** 将 base64 内联上传文件安全暂存至 `<payloadDirOf(sessionId)>/uploads/<randomHex>/<safeName>`。 */
export async function stageUploadFile(
  sessionId: string,
  contentBase64: string,
  fileName: string,
): Promise<StageUploadResult> {
  const nameVerdict = validateInlineFileName(fileName);
  if (!nameVerdict.ok) return nameVerdict;
  const dataVerdict = decodeInlineUploadBase64(contentBase64);
  if (!dataVerdict.ok) return dataVerdict;

  let subReal: string | undefined;
  try {
    const baseReal = await ensureSafePayloadDir(payloadDirOf(sessionId));
    const uploadsRootReal = await ensureSafeChildDir(baseReal, "uploads");
    subReal = await ensureSafeChildDir(uploadsRootReal, randomBytes(16).toString("hex"));
    const target = resolve(subReal, nameVerdict.safeName);
    if (!isPathWithin(target, subReal)) {
      await rm(subReal, { recursive: true, force: true }).catch(() => undefined);
      return {
        ok: false,
        error: L("上传暂存文件名越界，拒绝写入", "Inline upload target escaped staging directory"),
      };
    }
    const flags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      (constants.O_NOFOLLOW ?? 0);
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(target, flags, 0o600);
      try {
        await fh.chmod(0o600);
      } catch {
        /* best-effort */
      }
      await fh.writeFile(dataVerdict.buffer);
    } finally {
      if (fh) await fh.close().catch(() => undefined);
    }
    const [targetLst, realPath] = await Promise.all([lstat(target), realpath(target)]);
    if (targetLst.isSymbolicLink() || !targetLst.isFile() || !(await isBrowserPathWithinAsync(realPath, subReal, CANONICAL_PATH_OPTS))) {
      await rm(subReal, { recursive: true, force: true }).catch(() => undefined);
      return {
        ok: false,
        error: L("上传暂存文件真实路径越界，拒绝使用", "Inline upload real path escaped staging directory"),
      };
    }
    await pruneStagedUploadDirs(uploadsRootReal, subReal);
    scheduleUploadTtlCleanup(sessionId, subReal);
    log.info("browser", "inline upload staged", {
      sessionId,
      bytes: dataVerdict.buffer.byteLength,
      file: realPath,
    });
    return { ok: true, realPath, stagingDir: subReal, bytes: dataVerdict.buffer.byteLength };
  } catch (err) {
    if (subReal) {
      await rm(subReal, { recursive: true, force: true }).catch(() => undefined);
    }
    const msg = err instanceof Error ? err.message : String(err);
    log.warn("browser", "inline upload staging failed", {
      sessionId,
      bytes: dataVerdict.buffer.byteLength,
      error: msg,
    });
    return {
      ok: false,
      error: L(`上传文件暂存失败：${msg}`, `Inline upload staging failed: ${msg}`),
    };
  }
}

// =========================================================================
// 原语 4：allocateNativeTempFile（Electron contentTracing / ffmpeg 独占临时文件）
// =========================================================================

/** 为原生外部进程/宿主 API 在 `<payloadDirOf(sessionId)>/tmp/` 下分配唯一临时文件路径（零 os.tmpdir()）。 */
export async function allocateNativeTempFile(
  sessionId: string,
  prefix: string,
  ext: string,
): Promise<AllocatedNativeTempFile> {
  const baseReal = await ensureSafePayloadDir(payloadDirOf(sessionId));
  const tmpDirReal = await ensureSafeChildDir(baseReal, "tmp");
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "_") || "tmp";
  const safeExt = ext.replace(/[^A-Za-z0-9]/g, "") || "tmp";
  const filePath = resolve(
    tmpDirReal,
    `${safePrefix}-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.${safeExt}`,
  );
  if (!isPathWithin(filePath, tmpDirReal)) {
    throw new Error(L("临时文件路径越界", "Temp file path escaped isolated tmp directory"));
  }
  return { sessionId, filePath, tmpDirReal };
}

/**
 * 校验原生外部写盘返回的 `reportedPath` 归属 `<payloadDir>/tmp/` 且为非 symlink 普通文件后读取 UTF-8 内容。
 * 若归属或身份校验失败立即拒绝，绝不读取、绝不删除任何外部路径。
 */
export async function readVerifiedNativeTempFile(
  allocated: AllocatedNativeTempFile,
  reportedPath?: string,
): Promise<string> {
  const candidate =
    typeof reportedPath === "string" && reportedPath.trim()
      ? reportedPath.trim()
      : allocated.filePath;
  const lst = await lstat(candidate);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(
      L("原生临时产物存在符号链接或非普通文件，拒绝读取", "Native temp artifact is a symlink or non-regular file; read rejected"),
    );
  }
  const realCandidate = await realpath(candidate);
  if (!(await isBrowserPathWithinAsync(realCandidate, allocated.tmpDirReal, CANONICAL_PATH_OPTS))) {
    throw new Error(
      L("原生临时产物路径越出隔离目录，拒绝读取", "Native temp artifact path escaped isolated tmp directory; read rejected"),
    );
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fh = await open(realCandidate, flags);
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
      throw new Error(
        L("原生临时产物读取前身份漂移，拒绝读取", "Native temp artifact identity drifted before read; read rejected"),
      );
    }
    return await fh.readFile({ encoding: "utf8" });
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** 仅清理本次分配的 `allocated.filePath`（严禁清理外部未知路径）。 */
export async function cleanupNativeTempFile(allocated: AllocatedNativeTempFile): Promise<void> {
  try {
    if (!isPathWithin(allocated.filePath, allocated.tmpDirReal)) return;
    await rm(allocated.filePath, { force: true });
  } catch {
    /* ignore */
  }
}

/** 为同文件系统外部编码器（如 ffmpeg）在目标目录分配同目录临时文件，并校验父目录与目标安全。 */
export async function allocateSameDirTempFile(
  targetPath: string,
  prefix: string,
  ext: string,
  opts?: WriteAtomicOptions,
): Promise<AllocatedSameDirTempFile> {
  let effectivePath = targetPath;
  if (opts?.admitDeps) {
    const verdict = await admitSavePathAsync(targetPath, opts.admitDeps);
    if (!verdict.ok) throw new ArtifactSecurityError(saveDeniedText(verdict.reason));
    if (opts.saveTarget && verdict.realPath !== opts.saveTarget.canonicalRealPath) {
      throw new ArtifactDriftError(
        L(
          "目标路径真实位置在审批后发生漂移，拒绝写入；请重新核对并审批",
          "Target real path drifted after approval; refusing write — please re-verify and approve",
        ),
      );
    }
    effectivePath = verdict.realPath;
  }
  await verifySaveTargetDrift(effectivePath, opts?.saveTarget);
  const targetDirReal = await ensureParentDirForTarget(effectivePath, opts);
  const safePrefix = prefix.replace(/[^A-Za-z0-9._-]/g, "_") || ".cs-tmp";
  const safeExt = ext.replace(/[^A-Za-z0-9]/g, "") || "tmp";
  const tmpPath = join(
    targetDirReal,
    `${safePrefix}-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}.${safeExt}`,
  );
  return { tmpPath, targetPath: effectivePath, targetDirReal, opts };
}

/** 将同目录外部进程生成的临时文件经漂移与非 symlink 复核后原子发布至目标路径。 */
export async function publishSameDirTempFile(handle: AllocatedSameDirTempFile): Promise<string> {
  const { tmpPath, targetPath, targetDirReal, opts } = handle;
  const isolated = opts?.isolated === true || opts?.saveTarget?.isolated === true;
  try {
    const [tmpLst, tmpReal] = await Promise.all([lstat(tmpPath), realpath(tmpPath)]);
    if (tmpLst.isSymbolicLink() || !tmpLst.isFile() || !(await isBrowserPathWithinAsync(tmpReal, targetDirReal, CANONICAL_PATH_OPTS))) {
      throw new ArtifactSecurityError(
        L("编码临时产物安全校验失败，拒绝发布", "Encoded temp artifact safety check failed"),
      );
    }
    await verifySaveTargetDrift(targetPath, opts?.saveTarget);
    const allowOverwrite = opts?.allowOverwrite ?? opts?.saveTarget?.exists ?? false;
    await publishTempFile(tmpPath, targetPath, {
      allowOverwrite,
      saveTarget: opts?.saveTarget,
      isolated,
      admitDeps: opts?.admitDeps,
      isolatedRoot: opts?.isolatedRoot,
    });
    return targetPath;
  } catch (err) {
    await retryFsOp(() => rm(tmpPath, { force: true })).catch(() => undefined);
    throw err;
  }
}

export async function cleanupSameDirTempFile(handle: AllocatedSameDirTempFile): Promise<void> {
  await retryFsOp(() => rm(handle.tmpPath, { force: true })).catch(() => undefined);
}

export interface ReservedIsolatedPath {
  readonly path: string;
  readonly isolatedRoot: string;
  release(): void;
}

const reservedIsolatedPaths = new Set<string>();

/**
 * 纯内存隔离落盘路径预留（Step 3.2 `evaluate_script({ saveToFile: true })`）：
 * - 在审批前**绝不在磁盘创建 0 字节占位文件或目录**，确保锁内 `admitSavePathAsync` 与
 *   `buildSaveTarget` 恒见 `exists === false`；
 * - 调用方必须在 `finally` 调用 `release()`；仅在 `writeAtomic` 独占创建并原子发布成功后释放预留。
 */
export function reserveIsolatedOutputPath(
  sessionId: string,
  prefix: string,
  ext: string,
  baseDir?: string,
): ReservedIsolatedPath {
  const rawRoot = baseDir && baseDir.trim() ? baseDir : payloadDirOf(sessionId);
  const isolatedRoot = realpathResolved(rawRoot);
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "_") || "artifact";
  const safeExt = ext.replace(/[^A-Za-z0-9]/g, "") || "txt";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let candidate = "";
  for (let i = 0; i < 16; i++) {
    const next = join(isolatedRoot, `${safePrefix}-${stamp}-${randomBytes(8).toString("hex")}.${safeExt}`);
    if (!reservedIsolatedPaths.has(next)) {
      candidate = next;
      break;
    }
  }
  if (!candidate) {
    candidate = join(isolatedRoot, `${safePrefix}-${Date.now()}-${randomBytes(12).toString("hex")}.${safeExt}`);
  }
  reservedIsolatedPaths.add(candidate);
  let released = false;
  return {
    path: candidate,
    isolatedRoot,
    release: () => {
      if (released) return;
      released = true;
      reservedIsolatedPaths.delete(candidate);
    },
  };
}

/** 生成隔离目录内唯一的默认产物路径（替代全部 os.tmpdir() 兜底）。 */
export async function allocateIsolatedOutputPath(
  sessionId: string,
  prefix: string,
  ext: string,
  baseDir?: string,
): Promise<{ filePath: string; isolatedRoot: string }> {
  const isolatedRoot = baseDir
    ? await ensureOutputDirectory(baseDir, { isolated: true })
    : await ensureSafePayloadDir(payloadDirOf(sessionId));
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "_") || "artifact";
  const safeExt = ext.replace(/[^A-Za-z0-9]/g, "") || "bin";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = randomBytes(4).toString("hex");
  return {
    filePath: join(isolatedRoot, `${safePrefix}-${stamp}-${rand}.${safeExt}`),
    isolatedRoot,
  };
}

/** 为样本帧等 sidecar 产物生成不与已有文件碰撞的唯一路径（纯异步 lstat）。 */
export async function uniqueNonCollidingPath(candidatePath: string): Promise<string> {
  const pathExists = async (p: string): Promise<boolean> => {
    try {
      await lstat(p);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code !== "ENOENT";
    }
  };
  if (!(await pathExists(candidatePath))) return candidatePath;
  const ext = extname(candidatePath);
  const stem = ext ? candidatePath.slice(0, -ext.length) : candidatePath;
  for (let i = 1; i <= 32; i++) {
    const next = `${stem}-${i}${ext}`;
    if (!(await pathExists(next))) return next;
  }
  return `${stem}-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`;
}

// =========================================================================
// 原语 5：spillOrInline / spillBinary / writePayloadFile / prunePayloadDir
// =========================================================================

/** 落盘目录只保留最近 PAYLOAD_KEEP_PER_SESSION 份（mtime 淘汰最旧；显式豁免 uploads/、tmp/ 与当次刚写产物）。 */
export async function prunePayloadDir(dir: string, exemptFile?: string): Promise<void> {
  try {
    const exemptBase = exemptFile ? basename(exemptFile) : undefined;
    const files: Array<{ f: string; mtime: number }> = [];
    for (const f of await readdir(dir)) {
      // 显式豁免子目录（uploads/、tmp/）与当次刚写文件
      if (f === "uploads" || f === "tmp" || (exemptBase && f === exemptBase)) continue;
      if (!/\.(?:txt|json|png|jpe?g|webp)$/i.test(f)) continue;
      try {
        const st = await lstat(join(dir, f));
        if (st.isSymbolicLink() || !st.isFile()) continue;
        files.push({ f, mtime: st.mtimeMs });
      } catch {
        /* ignore vanished file */
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    const keepCount = exemptBase ? Math.max(0, PAYLOAD_KEEP_PER_SESSION - 1) : PAYLOAD_KEEP_PER_SESSION;
    for (const old of files.slice(keepCount)) {
      await rm(join(dir, old.f), { force: true }).catch(() => undefined);
    }
  } catch {
    /* best-effort 清理，不阻塞 */
  }
}

async function writePayloadData(
  sessionId: string,
  tool: string,
  data: string | Buffer,
  opts: { ext: string; pageId?: string },
): Promise<string | undefined> {
  const size = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
  const chars = typeof data === "string" ? data.length : undefined;
  try {
    const dir = payloadDirOf(sessionId);
    const safeDir = await ensureSafePayloadDir(dir);
    const safeTool = String(tool).replace(/[^A-Za-z0-9_-]/g, "_") || "tool";
    const safePageId =
      typeof opts.pageId === "string"
        ? opts.pageId.trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16)
        : "";
    const ext = opts.ext.replace(/[^A-Za-z0-9]/g, "") || "bin";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let file = "";
    const flags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      (constants.O_NOFOLLOW ?? 0);
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = resolve(
        safeDir,
        `${safeTool}${safePageId ? `-${safePageId}` : ""}-${stamp}-${randomBytes(16).toString("hex")}.${ext}`,
      );
      const tmp = resolve(
        safeDir,
        `.cs-payload-${process.pid}-${randomBytes(16).toString("hex")}.tmp`,
      );
      if (!isPathWithin(candidate, safeDir) || !isPathWithin(tmp, safeDir)) {
        throw new Error(L("payload 文件路径越界，拒绝写入", "Payload file path escapes allowed directory; write rejected"));
      }
      let fh: Awaited<ReturnType<typeof open>> | undefined;
      try {
        fh = await open(tmp, flags, 0o600);
        try {
          await fh.chmod(0o600);
        } catch {
          /* best-effort POSIX 0600 */
        }
        await fh.writeFile(data);
        await fh.close();
        fh = undefined;
        // link 而非 rename：已存在的 final（含并发创建与 symlink）必抛 EEXIST，绝不覆写。
        await retryFsOp(() => link(tmp, candidate));
        file = candidate;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 2) continue;
        throw err;
      } finally {
        if (fh) {
          await fh.close().catch(() => undefined);
        }
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    }
    if (!file) return undefined;
    await prunePayloadDir(safeDir, file);
    log.info("browser", "payload spilled to file", {
      sessionId,
      tool,
      ...(chars !== undefined ? { chars } : {}),
      bytes: size,
      file,
    });
    return file;
  } catch (err) {
    log.warn("browser", "payload 落盘失败，调用方回落既有出口", {
      sessionId,
      tool,
      ...(chars !== undefined ? { chars } : {}),
      bytes: size,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** 完整文本载荷写盘（异步）；成功返回绝对路径，失败返回 undefined。 */
export function writePayloadFile(
  sessionId: string,
  tool: string,
  text: string,
  opts?: PayloadWriteOptions,
): Promise<string | undefined> {
  return writePayloadData(sessionId, tool, text, {
    ext: opts?.ext === "json" ? "json" : "txt",
    ...(opts?.pageId !== undefined ? { pageId: opts.pageId } : {}),
  });
}

/** 原生图像二进制写盘（异步）：调用方必须先按魔数确定 ext，绝不写 base64 文本冒充图片。 */
export function writeBinaryPayloadFile(
  sessionId: string,
  tool: string,
  data: Buffer,
  opts: BinaryPayloadWriteOptions,
): Promise<string | undefined> {
  return writePayloadData(sessionId, tool, data, opts);
}

export interface SpillOrInlineOptions extends PayloadWriteOptions {
  headMaxChars?: number;
  thresholdChars?: number;
  writer?: PayloadWriter;
}

/**
 * 统一大载荷落盘判定（唯一原语）：超阈值时写盘并返回头部摘录+路径+分页提示，
 * 未超阈值或写盘失败返回 undefined 由调用方走既有出口兜底。
 */
export async function spillOrInline(
  sessionId: string,
  tool: string,
  text: string,
  opts: SpillOrInlineOptions = {},
): Promise<string | undefined> {
  const threshold = opts.thresholdChars ?? BUDGET.payloadSpillMinChars;
  if (text.length <= threshold) return undefined;
  const write = opts.writer ?? writePayloadFile;
  const hasWriteOpts = opts.ext !== undefined || Boolean(opts.pageId);
  const file = await (hasWriteOpts
    ? write(sessionId, tool, text, {
        ...(opts.ext !== undefined ? { ext: opts.ext } : {}),
        ...(opts.pageId ? { pageId: opts.pageId } : {}),
      })
    : write(sessionId, tool, text));
  if (!file) return undefined;
  const headMaxChars = opts.headMaxChars ?? BUDGET.payloadHeadMaxChars;
  const head = cutDetachedText(text, headMaxChars);
  return L(
    `${head}\n\n[已落盘] 完整内容共 ${text.length} 字符（本结果只含开头 ${head.length} 字符摘录），已写入文件：\n${file}\n` +
      `请用文件读取工具按行/偏移分页查看该文件；不要重复调用本工具取全量。`,
    `${head}\n\n[spilled] Full content (${text.length} chars; excerpt contains first ${head.length} chars) written to:\n${file}\n` +
      `Use file-reading tools with line/offset pagination to inspect it; do not re-call this tool for the full payload.`,
  );
}

/** 统一二进制超预算落盘判定（失败返回 undefined，绝不伪造 artifact）。 */
export async function spillBinary(
  sessionId: string,
  tool: string,
  data: Buffer,
  opts: BinaryPayloadWriteOptions,
  writer: BinaryPayloadWriter = writeBinaryPayloadFile,
): Promise<BinaryPayloadSpill | undefined> {
  if (data.byteLength <= 0) return undefined;
  const filePath = await writer(sessionId, tool, data, opts);
  if (!filePath) return undefined;
  return {
    filePath,
    artifactId: basename(filePath),
    size: data.byteLength,
    format: opts.ext,
  };
}

/**
 * 私有密文存储原子写（Wave 4 Step 4.1）：
 * 仅限 `userData` 下的独立凭据侧车文件，强制 `0o700` 父目录 + `0o600` 独占临时文件（`O_CREAT|O_EXCL|O_NOFOLLOW`）
 * + 拒绝既有目标为 symlink 或非普通文件 + 原子 `rename` 替换。
 */
export async function writePrivateSecretFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = await lstat(filePath).catch(() => undefined);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(
      L(
        "拒绝写入私密凭据存储：目标路径为符号链接或非普通文件",
        "Refusing to write private secret store: target path is a symlink or non-regular file",
      ),
    );
  }
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const flags =
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_WRONLY |
    (constants.O_NOFOLLOW ?? 0);
  const fh = await open(tmpPath, flags, 0o600);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync().catch(() => undefined);
  } catch (err) {
    await fh.close().catch(() => undefined);
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  await fh.close();
  await chmod(tmpPath, 0o600).catch(() => undefined);
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  await chmod(filePath, 0o600).catch(() => undefined);
}

/**
 * 私有密文存储防 symlink TOCTOU 只读打开原语（Wave 4 Step 4.1，统一收口于 artifactBroker 守 B5）：
 * 使用 `O_RDONLY | O_NOFOLLOW` + `fstat` 核验普通文件后读取正文，消除 `lstat -> readFile` 替换窗口。
 */
export async function readPrivateSecretFileSafe(
  filePath: string,
): Promise<{ status: "missing" } | { status: "rejected" } | { status: "ok"; content: string }> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { status: "missing" };
    return { status: "rejected" };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { status: "rejected" };
    const content = await fh.readFile({ encoding: "utf8" });
    return { status: "ok", content };
  } catch {
    return { status: "rejected" };
  } finally {
    await fh.close().catch(() => undefined);
  }
}
