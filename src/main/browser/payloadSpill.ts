/**
 * browser 大载荷落盘（payloadSpill）—— 从 BrowserService 搬出的叶子模块。
 *
 * 职责单一：输出超阈值时把**完整**内容写进
 * `<userData>/browser-payloads/<sanitize(sessionId)>/<tool>-<时间戳>-<随机>.txt`，
 * 回执只给「头部摘录 + 绝对路径 + 总字符数 + 分页提示」；写盘失败/未超阈值一律
 * 返回 undefined，由调用方回落既有出口（截断/原样）。目录只保留最近
 * `PAYLOAD_KEEP_PER_SESSION` 份（mtime 淘汰最旧，best-effort）。
 *
 * 依赖方向（契约 448 叶子模块）：node:fs / node:path / node:crypto + electron
 * `app.getPath` + logger + `./policy` 的 BUDGET 常量。**零** playwright、
 * 零 BrowserService 反向依赖；不持有任何会话状态。
 *
 * 跨模块契约（**改目录规则必须同源改**）：
 * - `src/main/engine/SessionManager.ts:11052` 的会话删除清理用同一 sanitize 规则
 *   拼 `browser-payloads/<sid>` 目录 —— 两边必须同源，否则永远删不到（该文件
 *   在本次改动面之外，只能以注释钉住这条耦合）。
 * - 落盘路径会被写进工具结果正文并随消息历史持久化，故目录名只能是
 *   `[A-Za-z0-9_-]`（sessionId 其余字符一律 `_`，空串回落 `anon`）。
 *
 * 日志红线（scope browser）：只记路径/字符数摘要，payload 正文绝不入日志。
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { app } from "electron";

import { cutDetachedText } from "@shared/text";

import { L } from "../i18n";
import { log } from "../log/logger";
import { isPathWithin } from "../util/pathFlavor";
import { BUDGET } from "./budget";

/** 每会话落盘目录保留份数（超量按 mtime 淘汰最旧，防无限堆积）。 */
export const PAYLOAD_KEEP_PER_SESSION = 20;

/** 完整载荷写盘：成功返回绝对路径，失败返回 undefined（调用方回落既有出口）。 */
export interface PayloadWriteOptions {
  ext?: "txt" | "json";
  pageId?: string;
}

export type PayloadWriter = (
  sessionId: string,
  tool: string,
  text: string,
  opts?: PayloadWriteOptions,
) => string | undefined;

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
) => string | undefined;

export interface BinaryPayloadSpill {
  filePath: string;
  artifactId: string;
  size: number;
  format: PayloadBinaryExtension;
}

/** 落盘目录（`<userData>/browser-payloads/<sanitize(sessionId)>`；与 SessionManager
 *  会话删除清理的 sanitize 规则同源）。 */
export function payloadDirOf(sessionId: string): string {
  return join(
    app.getPath("userData"),
    "browser-payloads",
    sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon",
  );
}

export function ensureSafePayloadDir(dir: string): string {
  const parent = dirname(dir);
  const userDataDir = dirname(parent);
  try {
    lstatSync(userDataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    mkdirSync(userDataDir, { recursive: true });
  }
  for (const d of [parent, dir]) {
    try {
      const st = lstatSync(d);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(
          L("payload 目录存在符号链接或非目录，拒绝写入", "Payload directory is a symlink or non-directory; write rejected"),
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      mkdirSync(d, { mode: 0o700 });
      const created = lstatSync(d);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error(
          L("payload 目录存在符号链接或非目录，拒绝写入", "Payload directory is a symlink or non-directory; write rejected"),
        );
      }
    }
    try {
      chmodSync(d, 0o700);
    } catch {
      /* Windows 等不支持 POSIX mode 的平台静默跳过 */
    }
  }
  const realParent = realpathSync(parent);
  const realDir = realpathSync(dir);
  if (!isPathWithin(realDir, realParent)) {
    throw new Error(L("payload 目录越界，拒绝写入", "Payload directory escapes allowed root; write rejected"));
  }
  return realDir;
}

/** 文本/二进制共用的安全原子写：先在会话目录内写唯一 tmp，再以 hard-link 原子发布，
 *  目标已存在（含 symlink）时 EEXIST 换名，绝不覆盖；权限与目录规则完全一致。 */
function writePayloadData(
  sessionId: string,
  tool: string,
  data: string | Buffer,
  opts: { ext: string; pageId?: string },
): string | undefined {
  const size = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
  const chars = typeof data === "string" ? data.length : undefined;
  try {
    const dir = payloadDirOf(sessionId);
    const safeDir = ensureSafePayloadDir(dir);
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
      let fd: number | undefined;
      try {
        fd = openSync(tmp, flags, 0o600);
        try {
          fchmodSync(fd, 0o600);
        } catch {
          /* best-effort POSIX 0600 */
        }
        writeFileSync(fd, data);
        closeSync(fd);
        fd = undefined;
        // link 而非 rename：已存在的 final（含并发创建与 symlink）必须 EEXIST，不能被替换。
        linkSync(tmp, candidate);
        file = candidate;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && attempt < 2) continue;
        throw err;
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd);
          } catch {
            /* ignore */
          }
        }
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* best-effort tmp 清理；publish 成功后 final 已原子发布，不影响回执 */
        }
      }
    }
    if (!file) return undefined;
    prunePayloadDir(safeDir);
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

/** 完整文本载荷写盘实现；成功返回绝对路径，失败返回 undefined。 */
export function writePayloadFile(
  sessionId: string,
  tool: string,
  text: string,
  opts?: PayloadWriteOptions,
): string | undefined {
  return writePayloadData(sessionId, tool, text, {
    ext: opts?.ext === "json" ? "json" : "txt",
    ...(opts?.pageId !== undefined ? { pageId: opts.pageId } : {}),
  });
}

/** 原生图像二进制写盘：调用方必须先按魔数确定 ext，绝不写 base64 文本冒充图片。 */
export function writeBinaryPayloadFile(
  sessionId: string,
  tool: string,
  data: Buffer,
  opts: BinaryPayloadWriteOptions,
): string | undefined {
  return writePayloadData(sessionId, tool, data, opts);
}

/** 落盘目录只保留最近 PAYLOAD_KEEP_PER_SESSION 份（mtime 淘汰最旧，防无限堆积；
 *  best-effort，失败不影响主流程；跳过符号链接）。 */
export function prunePayloadDir(dir: string): void {
  try {
    const files: Array<{ f: string; mtime: number }> = [];
    for (const f of readdirSync(dir)) {
      if (!/\.(?:txt|json|png|jpe?g|webp)$/i.test(f)) continue;
      try {
        const st = lstatSync(join(dir, f));
        if (st.isSymbolicLink() || !st.isFile()) continue;
        files.push({ f, mtime: st.mtimeMs });
      } catch {
        /* ignore vanished file */
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(PAYLOAD_KEEP_PER_SESSION))
      rmSync(join(dir, old.f), { force: true });
  } catch {
    /* best-effort 清理，不阻塞 */
  }
}

export interface PayloadSpillerDeps {
  /** 完整载荷写盘；缺省 = `writePayloadFile`。
   *  注入点用于「磁盘写失败 → 回落既有出口」用例（不 mock 整个 node:fs）。 */
  write?: PayloadWriter;
  /** 原生二进制写盘；独立于文本 writer，避免既有文本调用方面被 Buffer 联合类型污染。 */
  writeBinary?: BinaryPayloadWriter;
}

export interface PayloadSpiller {
  /** 大载荷落盘判定：超阈值时完整内容写文件，返回「头部摘录 + 文件路径 + 总字符数 +
   *  分页提示」；未超阈值或写文件失败返回 undefined，由调用方走既有出口兜底。 */
  spillPayloadResult(
    sessionId: string,
    tool: string,
    text: string,
    headMaxChars: number,
    opts?: PayloadWriteOptions,
  ): string | undefined;
}

export interface BinaryPayloadSpiller extends PayloadSpiller {
  /** 已由调用方判定超 inline 预算的原生二进制落盘；失败返回 undefined，绝不伪造 artifact。 */
  spillBinaryPayload(
    sessionId: string,
    tool: string,
    data: Buffer,
    opts: BinaryPayloadWriteOptions,
  ): BinaryPayloadSpill | undefined;
}

export function createPayloadSpiller(
  deps: PayloadSpillerDeps = {},
): BinaryPayloadSpiller {
  const write = deps.write ?? writePayloadFile;
  const writeBinary = deps.writeBinary ?? writeBinaryPayloadFile;
  return {
    spillPayloadResult(sessionId, tool, text, headMaxChars, opts) {
      if (text.length <= BUDGET.payloadSpillMinChars) return undefined;
      const hasOpts = Boolean(opts && (opts.ext !== undefined || opts.pageId));
      const file = hasOpts ? write(sessionId, tool, text, opts) : write(sessionId, tool, text);
      if (!file) return undefined;
      const head = cutDetachedText(text, headMaxChars);
      return L(
        `${head}\n\n[已落盘] 完整内容共 ${text.length} 字符（本结果只含开头 ${head.length} 字符摘录），已写入文件：\n${file}\n` +
          `请用文件读取工具按行/偏移分页查看该文件；不要重复调用本工具取全量。`,
        `${head}\n\n[spilled] Full content (${text.length} chars; excerpt contains first ${head.length} chars) written to:\n${file}\n` +
          `Use file-reading tools with line/offset pagination to inspect it; do not re-call this tool for the full payload.`,
      );
    },
    spillBinaryPayload(sessionId, tool, data, opts) {
      if (data.byteLength <= 0) return undefined;
      const filePath = writeBinary(sessionId, tool, data, opts);
      if (!filePath) return undefined;
      return {
        filePath,
        artifactId: basename(filePath),
        size: data.byteLength,
        format: opts.ext,
      };
    },
  };
}
