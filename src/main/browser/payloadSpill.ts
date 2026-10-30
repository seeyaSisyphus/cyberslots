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
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { app } from "electron";

import { cutText } from "@shared/text";

import { log } from "../log/logger";
import { BUDGET } from "./policy";

/** 每会话落盘目录保留份数（超量按 mtime 淘汰最旧，防无限堆积）。 */
export const PAYLOAD_KEEP_PER_SESSION = 20;

/** 完整载荷写盘：成功返回绝对路径，失败返回 undefined（调用方回落既有出口）。 */
export type PayloadWriter = (
  sessionId: string,
  tool: string,
  text: string,
) => string | undefined;

/** 落盘目录（`<userData>/browser-payloads/<sanitize(sessionId)>`；与 SessionManager
 *  会话删除清理的 sanitize 规则同源）。 */
export function payloadDirOf(sessionId: string): string {
  return join(
    app.getPath("userData"),
    "browser-payloads",
    sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "anon",
  );
}

/** 完整载荷写盘实现；成功返回绝对路径，失败返回 undefined。
 *  只记路径/字符数摘要，payload 正文绝不入日志。 */
export function writePayloadFile(
  sessionId: string,
  tool: string,
  text: string,
): string | undefined {
  try {
    const dir = payloadDirOf(sessionId);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(
      dir,
      `${tool}-${stamp}-${randomBytes(2).toString("hex")}.txt`,
    );
    writeFileSync(file, text, "utf8");
    prunePayloadDir(dir);
    log.info("browser", "payload spilled to file", {
      sessionId,
      tool,
      chars: text.length,
      file,
    });
    return file;
  } catch (err) {
    log.warn("browser", "payload 落盘失败，调用方回落既有出口", {
      sessionId,
      tool,
      chars: text.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** 落盘目录只保留最近 PAYLOAD_KEEP_PER_SESSION 份（mtime 淘汰最旧，防无限堆积；
 *  best-effort，失败不影响主流程）。 */
export function prunePayloadDir(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".txt"))
      .map((f) => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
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
}

export interface PayloadSpiller {
  /** 大载荷落盘判定：超阈值时完整内容写文件，返回「头部摘录 + 文件路径 + 总字符数 +
   *  分页提示」；未超阈值或写文件失败返回 undefined，由调用方走既有出口兜底。 */
  spillPayloadResult(
    sessionId: string,
    tool: string,
    text: string,
    headMaxChars: number,
  ): string | undefined;
}

export function createPayloadSpiller(
  deps: PayloadSpillerDeps = {},
): PayloadSpiller {
  const write = deps.write ?? writePayloadFile;
  return {
    spillPayloadResult(sessionId, tool, text, headMaxChars) {
      if (text.length <= BUDGET.payloadSpillMinChars) return undefined;
      const file = write(sessionId, tool, text);
      if (!file) return undefined;
      const head = cutText(text, headMaxChars);
      return (
        `${head}\n\n[已落盘] 完整内容共 ${text.length} 字符（本结果只含开头 ${head.length} 字符摘录），已写入文件：\n${file}\n` +
        `请用文件读取工具按行/偏移分页查看该文件；不要重复调用本工具取全量。`
      );
    },
  };
}
