/**
 * 上传准入（P0-5，spec §5.8）—— 纯判定叶子模块，零 electron / 零 playwright。
 *
 * 边界（契约 448）：本模块只回答「这个绝对路径能不能当 upload_file 的输入」，
 * 不拉起 Chrome、不进审批、不写动作历史（那是 BrowserService 的接线）。真实
 * 路径由本模块**一次**定身份后交回调用方 —— 执行段必须直接用它，禁止再
 * realpath 一次（spec §5.0「上传真实路径」单一真源），否则判定与执行不同源。
 *
 * 授权集由调用方注入（会话工作区根 + 应用下载目录）：纯聊天会话的根就是应用
 * 自管 `scratch/<id>`（SessionManager 侧提供），本模块**不**硬编码 scratch，
 * 以免长出第二份授权真源。
 *
 * 判定顺序不可换（spec §5.8）：no-root → not-absolute → stat-failed / not-file
 * → outside → guard-denied。每步 fail-closed，**绝不**回落 process.cwd()。
 *
 * 已知边界（spec §7.3 接受，与 fsService 同口径）：硬链接不改变 lstat 类型，
 * 「工作区内硬链接指向界外内容」不在本闸口能力内。
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { FsGuardRule } from "@shared/types";

import { L } from "../i18n";
import {
  browserPathKey,
  isBrowserPathKeyWithin,
  normalizeFsGuardForPlatform,
} from "./browserPath";
import { assertFsEditAllowed, realpathResolved } from "../fs/guard";

export type UploadDenyReason =
  | "no-root"
  | "not-absolute"
  | "outside"
  | "not-file"
  | "stat-failed"
  | "guard-denied";

export type UploadVerdict =
  | { ok: true; realPath: string }
  | { ok: false; reason: UploadDenyReason };

export interface UploadAdmissionDeps {
  /** 会话工作区根 + 应用下载目录（显式授权集）；空串/不存在/非目录一律跳过。 */
  roots: readonly string[];
  /** fsGuard 规则（用户 deny 规则必须同样约束上传）。 */
  guardRules?: FsGuardRule[];
}

/**
 * 有效根：非空 + 绝对 + 存在且为目录，随后 realpath 一次对齐身份。
 *
 * 为什么根也要 realpath：路径包含判定必须是**真实路径**（不解析符号链接的
 * 纯词法归一会被父级链接逃逸绕过），而候选文件在下一步会被 realpath。根若
 * 自身含符号链接段（macOS `os.tmpdir()` 的 `/var → /private/var`、用户把
 * 工作区放在链接目录下），词法根与真实文件路径必然不等，合法上传会被一律
 * 误拒。根是调用方给的可信输入，canonical 化只影响「同一目录的两种写法」，
 * 不放宽授权面。
 */
function validRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of roots) {
    if (typeof raw !== "string" || !raw || !isAbsolute(raw)) continue;
    try {
      if (!statSync(raw).isDirectory()) continue;
    } catch {
      continue; // 不存在 / 不可访问：跳过（fail-closed，绝不回落到别处）
    }
    const real = realpathResolved(raw);
    if (seen.has(real)) continue;
    seen.add(real);
    out.push(real);
  }
  return out;
}

/**
 * 上传准入判定（spec §5.8 七步，顺序不可换）。
 *
 * `raw` 必须是用户/agent 原样给的绝对路径；返回的 `realPath` 是本次判定采用的
 * 唯一身份（含 `..` / 符号链接父段的合法路径会被归一成真实路径）。
 */
export function admitUploadPath(
  raw: string,
  deps: UploadAdmissionDeps,
): UploadVerdict {
  // 1) 有效根全空 → no-root。fail-closed：绝不拿 process.cwd() 兜底。
  const roots = validRoots(deps.roots ?? []);
  if (!roots.length) return { ok: false, reason: "no-root" };

  // 2) 只收绝对路径：相对路径按 cwd 解析会让「授权根」失去意义。
  if (typeof raw !== "string" || !raw || !isAbsolute(raw)) {
    return { ok: false, reason: "not-absolute" };
  }

  // 3) lstat 定类型：必须存在（抛错 = stat-failed）且是**普通文件**。
  //    策略明示：符号链接一律拒绝，即使它指向授权根内的文件（spec §7.2
  //    upload.symlink-inside）—— 用 stat 会把链接当目标文件放行。
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(raw);
  } catch {
    return { ok: false, reason: "stat-failed" };
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    return { ok: false, reason: "not-file" };
  }

  // 4) realpath 一次定身份（realpathResolved 自带「祖先 realpath + 拼回尾段」
  //    兜底，正常不抛；仍保留 stat-failed 出口守竞态/权限异常）。
  let real: string;
  try {
    real = realpathResolved(raw);
  } catch {
    return { ok: false, reason: "stat-failed" };
  }

  // 5) 真实路径必须落在某个有效根内（realpath 后比对，`..`/父级链接逃逸无效）。
  //    共享 browserPath（单次预计算 real 键，避免多根循环重复计算）：win32 大小写不敏感，darwin 覆盖 APFS 卷级大小写策略与经 inode 证实的 NFC/NFD 归一，linux 保留字节原貌。
  const realKey = browserPathKey(real);
  if (!roots.some((root) => isBrowserPathKeyWithin(real, realKey, root, browserPathKey(root)))) {
    return { ok: false, reason: "outside" };
  }

  // 6) fsGuard 只认 deny：上传不是「面板编辑」，approve 档（强制人工审批）在
  //    本工具没有对应通道，阻断它只会让合法上传莫名失败（spec §5.8「approve 档
  //    不阻断」）。先滤出 deny，macOS 下统一 NFC 归一防 NFD 路径绕过 NFC deny 规则，
  //    再交给 assertFsEditAllowed —— 命中即抛 = 拒绝，且同路径上的 deny 优先于 approve（安全方向 fail-closed）。
  const denyRules = (deps.guardRules ?? []).filter(
    (r): r is FsGuardRule => !!r && r.effect === "deny",
  );
  if (denyRules.length) {
    try {
      const normalized = normalizeFsGuardForPlatform(real, denyRules);
      assertFsEditAllowed(normalized.rules, normalized.target);
    } catch {
      return { ok: false, reason: "guard-denied" };
    }
  }

  return { ok: true, realPath: real };
}

/**
 * 拒绝文案（**路径无关**）：细分原因码只进日志/动作历史，回执给 agent 的是
 * 可行动指引 —— 任何路径片段、文件名、根目录绝对路径都不出现。
 */
export function uploadDeniedText(reason: UploadDenyReason): string {
  switch (reason) {
    case "no-root":
      return L(
        "上传被拒绝：当前会话没有可用的授权目录（会话工作区或应用下载目录）。",
        "Upload rejected: no authorized directory is available for this session (workspace or downloads directory).",
      );
    case "not-absolute":
      return L(
        "上传被拒绝：path 必须是绝对路径。",
        "Upload rejected: path must be an absolute path.",
      );
    case "outside":
      return L(
        "上传被拒绝：该路径不在允许范围内（只允许会话工作区或应用下载目录内的文件）。",
        "Upload rejected: path is outside allowed directories (only files inside the session workspace or downloads directory are allowed).",
      );
    case "not-file":
      return L(
        "上传被拒绝：只允许普通文件（不接受目录或符号链接）。",
        "Upload rejected: only regular files are allowed (directories and symbolic links are rejected).",
      );
    case "stat-failed":
      return L(
        "上传被拒绝：无法读取该文件（不存在或不可访问）。",
        "Upload rejected: unable to read the file (does not exist or is inaccessible).",
      );
    case "guard-denied":
      return L(
        "上传被拒绝：该路径被用户的受保护目录规则禁止访问。",
        "Upload rejected: path is blocked by user protected-directory rules.",
      );
  }
}

function authorizedScriptDeniedText(label: string, reason: UploadDenyReason): string {
  return uploadDeniedText(reason)
    .replace(/^上传被拒绝：/, `${label} 被拒绝 [${reason}]：`)
    .replace(/^Upload rejected:/, `${label} rejected [${reason}]:`);
}

function authorizedScriptTooLargeText(label: string, detailZh: string, detailEn: string): string {
  return L(
    `${label} 被拒绝 [file-too-large]：${detailZh}`,
    `${label} rejected [file-too-large]: ${detailEn}`,
  );
}

export interface AuthorizedScriptReadOpts {
  roots: readonly string[];
  guardRules?: FsGuardRule[];
  maxBytes: number;
  label: string;
}

export type AuthorizedScriptReadResult =
  | { ok: true; text: string; realPath: string }
  | { ok: false; error: string };

/**
 * 审批前准入校验：复用 `admitUploadPath` + `O_NOFOLLOW` + `fstat` 核查普通文件与声明体积上限，
 * 不读取文件内容，避免审批前把脚本正文读入内存。
 */
export function admitAuthorizedScriptFile(
  rawPath: string,
  opts: AuthorizedScriptReadOpts,
): { ok: true; realPath: string } | { ok: false; error: string } {
  const verdict = admitUploadPath(rawPath.trim(), {
    roots: opts.roots,
    guardRules: opts.guardRules,
  });
  if (!verdict.ok) {
    return { ok: false, error: authorizedScriptDeniedText(opts.label, verdict.reason) };
  }
  let fd: number | undefined;
  try {
    fd = openSync(verdict.realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, error: authorizedScriptDeniedText(opts.label, "not-file") };
    }
    if (st.size > opts.maxBytes) {
      return {
        ok: false,
        error: authorizedScriptTooLargeText(
          opts.label,
          `文件体积超过上限（${st.size} > ${opts.maxBytes} 字节），请缩小脚本后重试`,
          `file exceeds the ${opts.maxBytes}-byte limit (${st.size} bytes); reduce the script size and retry`,
        ),
      };
    }
    return { ok: true, realPath: verdict.realPath };
  } catch {
    return { ok: false, error: authorizedScriptDeniedText(opts.label, "stat-failed") };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 复用 `admitUploadPath` 安全读取会话工作区/下载/payload 目录内的脚本文件（如 `scriptPath` / `initScriptPath`）：
 * O_NOFOLLOW 打开 + fd 体积校验 + 有界 `readSync` 循环（防 fstat 后并发追加突破上限）+ 路径无关拒绝文案。
 */
export function readAuthorizedScriptFile(
  rawPath: string,
  opts: AuthorizedScriptReadOpts,
): AuthorizedScriptReadResult {
  const verdict = admitUploadPath(rawPath.trim(), {
    roots: opts.roots,
    guardRules: opts.guardRules,
  });
  if (!verdict.ok) {
    return { ok: false, error: authorizedScriptDeniedText(opts.label, verdict.reason) };
  }
  let fd: number | undefined;
  try {
    fd = openSync(verdict.realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, error: authorizedScriptDeniedText(opts.label, "not-file") };
    }
    if (st.size > opts.maxBytes) {
      return {
        ok: false,
        error: authorizedScriptTooLargeText(
          opts.label,
          `文件体积超过上限（${st.size} > ${opts.maxBytes} 字节），请缩小脚本后重试`,
          `file exceeds the ${opts.maxBytes}-byte limit (${st.size} bytes); reduce the script size and retry`,
        ),
      };
    }
    const maxTotal = opts.maxBytes + 1;
    const chunkBuf = Buffer.allocUnsafe(Math.min(65_536, maxTotal));
    const chunks: Buffer[] = [];
    let totalRead = 0;
    for (;;) {
      const remaining = maxTotal - totalRead;
      if (remaining <= 0) break;
      const toRead = Math.min(chunkBuf.length, remaining);
      const n = readSync(fd, chunkBuf, 0, toRead, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      totalRead += n;
      if (totalRead > opts.maxBytes) {
        return {
          ok: false,
          error: authorizedScriptTooLargeText(
            opts.label,
            `文件体积超过上限（>${opts.maxBytes} 字节），请缩小脚本后重试`,
            `file exceeds the ${opts.maxBytes}-byte limit; reduce the script size and retry`,
          ),
        };
      }
    }
    const text = Buffer.concat(chunks, totalRead).toString("utf8");
    return { ok: true, text, realPath: verdict.realPath };
  } catch {
    return { ok: false, error: authorizedScriptDeniedText(opts.label, "stat-failed") };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export type SafeRegularFileReadResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: "not-file" | "too-large" | "file-changed" | "read-failed"; size?: number; detail?: string };

/**
 * 已通过路径准入（含 `admitUploadPath` 的 `lstatSync` 非 symlink 复核）的普通文件安全二进制读取：
 * `openSync(O_RDONLY | O_NOFOLLOW)` → 前置 `fstatSync` 核对类型/体积 →
 * 有界 `readSync` 循环（上限 `maxBytes`，绝不先整文件分配内存）→ 后置 `fstatSync` 复核身份与未并发改写。
 */
export function readSafeRegularFileBytes(
  realPath: string,
  maxBytes: number,
  verifyAfterOpen?: () => boolean,
): SafeRegularFileReadResult {
  let fd: number | undefined;
  try {
    fd = openSync(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (verifyAfterOpen && !verifyAfterOpen()) {
      return { ok: false, reason: "file-changed" };
    }
    const stBefore = fstatSync(fd);
    if (!stBefore.isFile()) {
      return { ok: false, reason: "not-file" };
    }
    if (stBefore.size > maxBytes) {
      return { ok: false, reason: "too-large", size: stBefore.size };
    }
    const maxTotal = maxBytes + 1;
    const chunkBuf = Buffer.allocUnsafe(Math.min(65_536, maxTotal));
    const chunks: Buffer[] = [];
    let totalRead = 0;
    for (;;) {
      const remaining = maxTotal - totalRead;
      if (remaining <= 0) break;
      const toRead = Math.min(chunkBuf.length, remaining);
      const n = readSync(fd, chunkBuf, 0, toRead, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      totalRead += n;
      if (totalRead > maxBytes) {
        return { ok: false, reason: "too-large", size: totalRead };
      }
    }
    const stAfter = fstatSync(fd);
    if (
      !stAfter.isFile() ||
      stAfter.dev !== stBefore.dev ||
      stAfter.ino !== stBefore.ino ||
      stAfter.size !== stBefore.size ||
      stAfter.mtimeMs !== stBefore.mtimeMs ||
      stAfter.ctimeMs !== stBefore.ctimeMs ||
      totalRead !== stAfter.size ||
      (verifyAfterOpen && !verifyAfterOpen())
    ) {
      return { ok: false, reason: "file-changed" };
    }
    return { ok: true, buffer: Buffer.concat(chunks, totalRead) };
  } catch (err) {
    return {
      ok: false,
      reason: "read-failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}
