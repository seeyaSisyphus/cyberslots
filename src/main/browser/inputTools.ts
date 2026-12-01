/**
 * inputTools —— Batch 1 输入与对话框增强工具（`drag`、`handle_dialog`、`upload_file` uid/filechooser 适配）。
 */

import type { CDPSession, Dialog, Page } from "playwright-core";

import { L } from "../i18n";
import type { ActionKind, ActionScope } from "./actionScope";
import { isIncludeSnapshotRequested } from "./actionDeltaHeader";
import { INCLUDE_SNAPSHOT_PROP } from "./policyCoreSchemas";
import { resolveSelectorPointInFrames, uploadInFrames } from "./frameTools";
import type { PageRef } from "./pageRef";
import type { BrowserToolDef } from "./policy";
import type { ExecutionContext } from "./sessionGate";
import { textResult, type PageToolResult } from "./toolResult";

export interface PendingDialogEntry {
  page: Page;
  dialog: Dialog;
  type: string;
  openedAt: number;
}

const DIALOG_SAFE_TOOLS = new Set([
  "handle_dialog",
  "list_pages",
  "select_page",
  "show_page",
  "close_page",
  "get_console_errors",
  "get_network_errors",
  "get_console",
  "get_network",
  "get_storage",
  "clear_console",
  "list_mocks",
  "set_mock_enabled",
  "clear_mocks",
  "find",
  "performance_analyze_insight",
]);

export function isDialogBlockedTool(toolName: string): boolean {
  return !DIALOG_SAFE_TOOLS.has(toolName);
}

/** 清理桶内残留未处理对话框（关闭页/切换页/会话回收时防止 Chrome 永久挂起）。 */
export async function dismissPendingDialog(
  ref: PageRef,
  onlyForPage?: Page,
): Promise<void> {
  const pending = ref.pendingDialog;
  if (!pending) return;
  if (onlyForPage && pending.page !== onlyForPage) return;
  ref.pendingDialog = undefined;
  await pending.dialog.dismiss().catch(() => undefined);
}

export const DRAG_TOOL_DEF: BrowserToolDef = {
  name: "drag",
  tier: "write",
  description: "Drag source element (from_uid/from_selector) to target element or (toX, toY).",
  inputSchema: {
    type: "object",
    properties: {
      from_uid: { type: "number", description: "Source element uid." },
      from_selector: { type: "string", description: "Source CSS selector." },
      to_uid: { type: "number", description: "Drop target uid." },
      to_selector: { type: "string", description: "Drop target CSS selector." },
      toX: { type: "number", description: "Drop target X." },
      toY: { type: "number", description: "Drop target Y." },
      space: { type: "string", enum: ["shot", "css"], description: "toX/toY space: 'css' (default) or 'shot'." },
      steps: { type: "integer", description: "Mousemove steps (1-50, default 10)." },
      includeSnapshot: INCLUDE_SNAPSHOT_PROP,
    },
    additionalProperties: false,
  },
};

export const HANDLE_DIALOG_TOOL_DEF: BrowserToolDef = {
  name: "handle_dialog",
  tier: "write",
  description: "Accept or dismiss an open JS dialog (alert/confirm/prompt/beforeunload).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["accept", "dismiss"], description: "'accept' or 'dismiss'." },
      promptText: { type: "string", description: "Text for prompt dialog when accepting." },
      includeSnapshot: INCLUDE_SNAPSHOT_PROP,
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function validateDragArgs(args: Record<string, unknown>): string | undefined {
  const hasFromUid = typeof args.from_uid === "number";
  const hasFromSel = typeof args.from_selector === "string" && args.from_selector.length > 0;
  if (!hasFromUid && !hasFromSel)
    return L("drag 需要 from_uid 或 from_selector 参数", "drag requires from_uid or from_selector");
  if (hasFromUid && hasFromSel)
    return L("drag 的 from_uid 与 from_selector 请勿同时传入", "Do not pass both from_uid and from_selector to drag");
  if (hasFromUid && (!Number.isInteger(args.from_uid) || (args.from_uid as number) < 1)) {
    return L("drag 的 from_uid 需为正整数", "drag from_uid must be a positive integer");
  }

  const hasToUid = typeof args.to_uid === "number";
  const hasToSel = typeof args.to_selector === "string" && args.to_selector.length > 0;
  const hasToX = typeof args.toX === "number" && Number.isFinite(args.toX);
  const hasToY = typeof args.toY === "number" && Number.isFinite(args.toY);
  const hasToCoords = args.toX !== undefined || args.toY !== undefined;
  if (hasToCoords && (!hasToX || !hasToY))
    return L("drag 的 toX 与 toY 需成对传入有限数字", "drag toX and toY must be provided together as finite numbers");
  const targetCount = Number(hasToUid) + Number(hasToSel) + Number(hasToCoords);
  if (targetCount === 0)
    return L("drag 需要 to_uid、to_selector 或 toX/toY 参数", "drag requires to_uid, to_selector, or toX/toY");
  if (targetCount > 1)
    return L("drag 的落点目标（to_uid / to_selector / toX,toY）请只传一种", "Specify only one drop target (to_uid, to_selector, or toX/toY)");
  if (hasToUid && (!Number.isInteger(args.to_uid) || (args.to_uid as number) < 1)) {
    return L("drag 的 to_uid 需为正整数", "drag to_uid must be a positive integer");
  }
  if (
    args.steps !== undefined &&
    (typeof args.steps !== "number" ||
      !Number.isInteger(args.steps) ||
      args.steps < 1 ||
      args.steps > 50)
  ) {
    return L("drag 的 steps 需为 1-50 的整数", "drag steps must be an integer between 1 and 50");
  }
  if (args.space !== undefined && args.space !== "css" && args.space !== "shot") {
    return L("drag 的 space 需为 css 或 shot", "drag space must be 'css' or 'shot'");
  }
  return undefined;
}

export function summarizeDragArgs(args: Record<string, unknown>): string {
  const from =
    typeof args.from_uid === "number"
      ? `uid=${args.from_uid}`
      : String(args.from_selector ?? "");
  const to =
    typeof args.to_uid === "number"
      ? `uid=${args.to_uid}`
      : typeof args.to_selector === "string" && args.to_selector
        ? args.to_selector
        : `(${String(args.toX)},${String(args.toY)})`;
  return `${from} -> ${to}`;
}

export function validateHandleDialogArgs(args: Record<string, unknown>): string | undefined {
  if (args.action !== "accept" && args.action !== "dismiss") {
    return L("handle_dialog 需要 action='accept' 或 'dismiss'", "handle_dialog requires action='accept' or 'dismiss'");
  }
  if (args.promptText !== undefined && typeof args.promptText !== "string") {
    return L("handle_dialog 的 promptText 需为字符串", "handle_dialog promptText must be a string");
  }
  return undefined;
}

export function summarizeHandleDialogArgs(args: Record<string, unknown>): string {
  const action = String(args.action ?? "");
  const hasPrompt = typeof args.promptText === "string" && args.promptText.length > 0;
  return hasPrompt ? `action=${action} promptText=len:${args.promptText?.toString().length}` : `action=${action}`;
}

export function validateUploadFileArgs(args: Record<string, unknown>): string | undefined {
  const hasUid = typeof args.uid === "number";
  const hasSel = typeof args.selector === "string" && args.selector.length > 0;
  if (!hasUid && !hasSel) return L("upload_file 需要 uid 或 selector 参数", "upload_file requires uid or selector");
  if (hasUid && hasSel)
    return L("upload_file 的 uid 与 selector 请勿同时传入", "Do not pass both uid and selector to upload_file");
  if (hasUid && (!Number.isInteger(args.uid) || (args.uid as number) < 1)) {
    return L("upload_file 的 uid 需为正整数", "upload_file uid must be a positive integer");
  }
  if (typeof args.path !== "string" || !args.path) {
    return L("upload_file 需要 path 参数", "upload_file requires path");
  }
  return undefined;
}

export interface InputToolsHost {
  beginActionScope: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
  ) => ActionScope;
  scoped: <T>(
    sessionId: string,
    ref: PageRef,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ) => Promise<T>;
  outcomeSuffix: (scope: ActionScope) => string;
  maybeAppendSnapshot: (
    ref: PageRef,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ) => Promise<string>;
  rectByUid: (
    ref: PageRef,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  pointerCoords: (ref: PageRef, args: Record<string, unknown>) => { x: number; y: number };
  clickByUid: (
    ref: PageRef,
    page: Page,
    uid: number,
    opts?: { dblClick?: boolean; force?: boolean },
  ) => Promise<string | undefined>;
  cdpSession: (ref: PageRef, page: Page) => Promise<CDPSession>;
  uploadExecErrors: WeakSet<object>;
  awaitDialogSettle?: (sessionId: string) => Promise<void>;
  refreshPageInfo?: (ref: PageRef, page: Page) => Promise<void>;
}

async function resolveDragAnchor(
  h: InputToolsHost,
  ref: PageRef,
  page: Page,
  opts: { uid?: number; selector?: string; x?: number; y?: number; space?: unknown },
  roleLabel: string,
): Promise<{ ok: true; x: number; y: number } | { ok: false; error: string }> {
  if (typeof opts.uid === "number") {
    const rect = await h.rectByUid(ref, page, opts.uid);
    if (!rect)
      return {
        ok: false,
        error: L(
          `${roleLabel} uid=${opts.uid} 元素已失效，请重新 snapshot`,
          `${roleLabel}: element uid=${opts.uid} is stale; call snapshot again`,
        ),
      };
    return { ok: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }
  if (opts.selector) {
    const pt = await resolveSelectorPointInFrames(page, opts.selector);
    if (!pt)
      return {
        ok: false,
        error: L(
          `${roleLabel} 未找到选择器元素或元素无坐标：${opts.selector}`,
          `${roleLabel}: element not found or has no bounding box: ${opts.selector}`,
        ),
      };
    if ("error" in pt) return { ok: false, error: `${opts.selector}: ${pt.error}` };
    return { ok: true, x: pt.x, y: pt.y };
  }
  if (typeof opts.x === "number" && typeof opts.y === "number") {
    const pt = h.pointerCoords(ref, {
      x: opts.x,
      y: opts.y,
      space: opts.space === "shot" ? "shot" : "css",
    });
    return { ok: true, x: pt.x, y: pt.y };
  }
  return {
    ok: false,
    error: L(`${roleLabel} 缺少有效坐标或元素目标`, `${roleLabel}: missing valid coordinates or target element`),
  };
}

export async function runDragTool(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  execution: ExecutionContext,
): Promise<PageToolResult> {
  const steps = typeof args.steps === "number" ? args.steps : 10;
  const scope = h.beginActionScope(sessionId, ref, page, "drag", isIncludeSnapshotRequested(args.includeSnapshot));
  const err = await h.scoped(sessionId, ref, scope, execution, async () => {
    const src = await resolveDragAnchor(
      h,
      ref,
      page,
      {
        uid: typeof args.from_uid === "number" ? args.from_uid : undefined,
        selector: typeof args.from_selector === "string" ? args.from_selector : undefined,
      },
      L("拖拽起点", "Drag source"),
    );
    if (!src.ok) return src.error;

    const dst = await resolveDragAnchor(
      h,
      ref,
      page,
      {
        uid: typeof args.to_uid === "number" ? args.to_uid : undefined,
        selector: typeof args.to_selector === "string" ? args.to_selector : undefined,
        x: typeof args.toX === "number" ? args.toX : undefined,
        y: typeof args.toY === "number" ? args.toY : undefined,
        space: args.space,
      },
      L("拖拽落点", "Drag destination"),
    );
    if (!dst.ok) return dst.error;

    await page.mouse.move(src.x, src.y);
    await page.mouse.down();
    try {
      await page.mouse.move(dst.x, dst.y, { steps });
    } finally {
      await page.mouse.up().catch(() => undefined);
    }
    return undefined;
  });
  if (err && !scope.interrupted && !scope.outcome.dialogOpen) {
    return textResult(err, true);
  }
  const base = L(`已拖拽 ${summarizeDragArgs(args)}`, `Dragged ${summarizeDragArgs(args)}`) + h.outcomeSuffix(scope);
  return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
}

export async function runHandleDialogTool(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRef,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const pending = ref.pendingDialog;
  if (!pending) {
    return textResult(
      L(
        "当前页面没有待处理的 JavaScript 对话框（alert/confirm/prompt/beforeunload）",
        "No pending JavaScript dialog (alert/confirm/prompt/beforeunload) on current page",
      ),
      true,
    );
  }
  const action = args.action as "accept" | "dismiss";
  const promptText = typeof args.promptText === "string" ? args.promptText : undefined;
  ref.pendingDialog = undefined;
  try {
    if (action === "accept") {
      await pending.dialog.accept(promptText);
    } else {
      await pending.dialog.dismiss();
    }
  } catch (err) {
    return textResult(
      L(
        `处理对话框失败（dialog:${pending.type}）：${err instanceof Error ? err.message : String(err)}`,
        `Failed to handle dialog (dialog:${pending.type}): ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  await h.awaitDialogSettle?.(sessionId);
  const targetPage = !pending.page.isClosed() ? pending.page : ref.page;
  if (targetPage && !targetPage.isClosed()) {
    await h.refreshPageInfo?.(ref, targetPage);
  }
  const actionLabel = action === "accept" ? L("已确认（accept）", "Accepted") : L("已取消（dismiss）", "Dismissed");
  const promptNote =
    action === "accept" && promptText !== undefined
      ? L(`（已输入 ${promptText.length} 字符）`, ` (entered ${promptText.length} chars)`)
      : "";
  const base = L(
    `${actionLabel}对话框 dialog:${pending.type}${promptNote}`,
    `${actionLabel} dialog:${pending.type}${promptNote}`,
  );
  if (targetPage && !targetPage.isClosed()) {
    return textResult(await h.maybeAppendSnapshot(ref, targetPage, base, args));
  }
  return textResult(base);
}

function isNonFileInputError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not.*<input|not an <input|not a file input|does not accept files/i.test(msg);
}

export async function runUploadFileTool(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
  uploadRealPath: string | undefined,
  execution: ExecutionContext,
): Promise<PageToolResult> {
  if (!uploadRealPath)
    return textResult(
      L("上传执行缺少准入路径（内部错误）", "Missing admitted upload path (internal error)"),
      true,
    );
  const file = uploadRealPath;
  const uid = typeof args.uid === "number" ? args.uid : undefined;
  const selector = typeof args.selector === "string" ? args.selector : undefined;
  const targetDesc = uid !== undefined ? `uid=${uid}` : String(selector ?? "");
  const scope = h.beginActionScope(sessionId, ref, page, "upload", isIncludeSnapshotRequested(args.includeSnapshot));

  const errMsg = await h.scoped(sessionId, ref, scope, execution, async (): Promise<string | undefined> => {
    try {
      if (uid !== undefined) {
        const key = ref.uidRegistry.resolve(uid);
        if (!key)
          return L(
            `uid=${uid} 元素已失效，请重新调用 snapshot`,
            `Element uid=${uid} is stale; call snapshot again`,
          );
        const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
        if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) {
          return L(`uid=${uid} 对应节点编号无效`, `Invalid backend node id for uid=${uid}`);
        }
        const cdp = await h.cdpSession(ref, page);
        const { object } = (await cdp
          .send("DOM.resolveNode", { backendNodeId })
          .catch(() => ({}))) as { object?: { objectId?: string } };
        const objectId = object?.objectId;
        if (!objectId)
          return L(
            `uid=${uid} 元素已从当前文档移除，请重新 snapshot`,
            `Element uid=${uid} detached from current document; call snapshot again`,
          );
        let isFileInput = false;
        try {
          const check = (await cdp.send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration:
              'function(){return this && this.tagName && this.tagName.toLowerCase()==="input" && (this.getAttribute("type")||"").toLowerCase()==="file";}',
            returnByValue: true,
          })) as { result?: { value?: boolean } };
          isFileInput = check.result?.value === true;
          if (isFileInput) {
            await cdp.send("DOM.enable").catch(() => undefined);
            await cdp.send("DOM.setFileInputFiles", { files: [file], objectId });
            return undefined;
          }
        } finally {
          await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
        // 非 <input type="file"> 触发器：监听 filechooser 后点击 uid
        const chooserPromise = page.waitForEvent("filechooser", { timeout: 3_000 });
        chooserPromise.catch(() => undefined);
        const clickErr = await h.clickByUid(ref, page, uid);
        if (clickErr) return clickErr;
        const chooser = await chooserPromise;
        await chooser.setFiles(file);
        return undefined;
      }

      if (selector) {
        await uploadInFrames(page, selector, file, isNonFileInputError);
      }
      return undefined;
    } catch (err) {
      if (err !== null && typeof err === "object") h.uploadExecErrors.add(err);
      throw err;
    }
  });

  if (errMsg && !scope.interrupted && !scope.outcome.dialogOpen) {
    return textResult(errMsg, true);
  }
  const base =
    L(
      `已上传文件（${file.length} 字符路径）到 ${targetDesc}`,
      `Uploaded file (${file.length}-char path) to ${targetDesc}`,
    ) + h.outcomeSuffix(scope);
  return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
}
