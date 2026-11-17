/**
 * 工具结果叶子（toolResult）—— 浏览器工具统一回执形状的**唯一真源**（契约 448）。
 *
 * 抽出的动机（契约 202）：`PageToolResult` / `textResult` 此前定义在 pageTools.ts（28KB
 * 编排模块）里，而数据类叶子（consoleTool / networkTool / storageTool / mockTools）
 * 只是为了拿这一个形状与一个工厂函数就得反向 import 编排模块。BrowserService 里还并存
 * 一份同形的本地 `ToolResult` 定义。本模块把它们收成一处：
 *
 * - 零运行时依赖（不 import electron / playwright / policy / logger）；
 * - 只导出 MCP content 形状与 `textResult` 工厂，任何工具叶子都可以安全依赖。
 *
 * 依赖方向：pageTools / BrowserService / 各工具叶子 → toolResult（禁止反向）。
 */

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
export interface PageToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

export function textResult(text: string, isError = false): PageToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** 原子写二进制/UTF-8 文件（写临时文件 + rename；目标若为符号链接或非常规文件直接拒写）。 */
export function writeAtomicBinary(targetPath: string, data: Buffer): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const checkTarget = (): void => {
    try {
      const lst = lstatSync(targetPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error("目标路径不是普通文件");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  };
  checkTarget();
  const tmpPath = join(
    dirname(targetPath),
    `.cs-shot-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, data, { flag: "wx" });
    checkTarget();
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}
