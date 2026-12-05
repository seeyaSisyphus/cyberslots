/**
 * inputTools —— Batch 1 输入与对话框增强工具（`drag`、`handle_dialog`、`upload_file` uid/filechooser 适配）。
 */

import type { CDPSession, Dialog, Page } from "playwright-core";

import { L } from "../i18n";
import type { ActionKind, ActionScope } from "./actionScope";
import { buildTargetIdentity, formatTargetTag } from "./actionTargetEcho";
import { isIncludeSnapshotRequested } from "./actionDeltaHeader";
import {
  diffDragSnapshots,
  probeDragEndpoints,
  runHtml5CdpDrag,
  type DragDiffSummary,
} from "./dragHtml5";
import { INCLUDE_SNAPSHOT_PROP, PAGE_ID_GUARD_PROP } from "./policyCoreSchemas";
import { resolveSelectorPointInFrames, uploadInFrames } from "./frameTools";
import { decodeInlineUploadBase64, validateInlineFileName } from "./inlineUpload";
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
      pageId: PAGE_ID_GUARD_PROP,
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
      pageId: PAGE_ID_GUARD_PROP,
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
  if (args.clear !== undefined && typeof args.clear !== "boolean") {
    return L("upload_file 的 clear 需为布尔值", "upload_file clear must be a boolean");
  }
  const hasPath = args.path !== undefined;
  const hasInline = args.contentBase64 !== undefined || args.fileName !== undefined;
  const isClear = args.clear === true;
  const modeCount = Number(hasPath) + Number(hasInline) + Number(isClear);
  if (modeCount === 0) {
    return L(
      "upload_file 需要 path、（contentBase64 与 fileName）或 clear=true",
      "upload_file requires path, (contentBase64 and fileName), or clear=true",
    );
  }
  if (modeCount > 1) {
    return L(
      "upload_file 的 path、contentBase64/fileName 与 clear=true 请只选一种传入",
      "Specify only one input mode for upload_file: path, contentBase64/fileName, or clear=true",
    );
  }
  if (hasPath) {
    if (typeof args.path !== "string" || !args.path) {
      return L("upload_file 的 path 需为非空字符串", "upload_file path must be a non-empty string");
    }
    return undefined;
  }
  if (hasInline) {
    const nameVerdict = validateInlineFileName(args.fileName);
    if (!nameVerdict.ok) return nameVerdict.error;
    const b64Verdict = decodeInlineUploadBase64(args.contentBase64);
    if (!b64Verdict.ok) return b64Verdict.error;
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
  pageIdOf?: (page: Page) => string | undefined;
  getPageTitle?: (ref: PageRef, page: Page) => string | undefined;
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
  const fromUid = typeof args.from_uid === "number" ? args.from_uid : undefined;
  const fromSelector = typeof args.from_selector === "string" ? args.from_selector : undefined;
  const toUid = typeof args.to_uid === "number" ? args.to_uid : undefined;
  const toSelector = typeof args.to_selector === "string" ? args.to_selector : undefined;
  const scope = h.beginActionScope(sessionId, ref, page, "drag", isIncludeSnapshotRequested(args.includeSnapshot));
  let dragEcho = "";
  const err = await h.scoped(sessionId, ref, scope, execution, async () => {
    let src = await resolveDragAnchor(
      h,
      ref,
      page,
      { uid: fromUid, selector: fromSelector },
      L("拖拽起点", "Drag source"),
    );
    if (!src.ok) return src.error;

    const dst = await resolveDragAnchor(
      h,
      ref,
      page,
      {
        uid: toUid,
        selector: toSelector,
        x: typeof args.toX === "number" ? args.toX : undefined,
        y: typeof args.toY === "number" ? args.toY : undefined,
        space: args.space,
      },
      L("拖拽落点", "Drag destination"),
    );
    if (!dst.ok) return dst.error;

    // 落点 scrollIntoView 可能改变起点视口坐标：无滚动复测起点，避免把刚滚进视口的落点滚走。
    if ((fromUid !== undefined || fromSelector) && (toUid !== undefined || toSelector)) {
      if (fromSelector) {
        const re = await resolveSelectorPointInFrames(page, fromSelector, undefined, undefined, { noScroll: true });
        if (re && !("error" in re)) src = { ok: true, x: re.x, y: re.y };
      } else if (fromUid !== undefined) {
        const reRect = await h.rectByUid(ref, page, fromUid);
        if (reRect) src = { ok: true, x: reRect.x + reRect.width / 2, y: reRect.y + reRect.height / 2 };
      }
    }

    const before = await probeDragEndpoints(page, src, dst);
    let dragMode: "html5-cdp" | "pointer-fallback" | "pointer" = "pointer";
    let dragIntercepted = false;
    if (before?.isDraggable) {
      const cdp = await h.cdpSession(ref, page);
      const html5Res = await runHtml5CdpDrag(page, cdp, src, dst, steps);
      dragMode = html5Res.mode;
      dragIntercepted = html5Res.dragIntercepted;
    } else {
      await page.mouse.move(src.x, src.y);
      await page.mouse.down();
      try {
        await page.mouse.move(dst.x, dst.y, { steps });
      } finally {
        await page.mouse.up().catch(() => undefined);
      }
    }
    const after = before ? await probeDragEndpoints(page, src, dst) : undefined;
    const diff: DragDiffSummary = diffDragSnapshots(before, after);
    if (before?.isDraggable && !diff.changed) {
      return JSON.stringify({
        ok: false,
        errorCode: "DRAG_NO_EFFECT",
        srcTag: before.srcTag,
        dstTag: before.dstTag,
        isDraggable: true,
        dragIntercepted: Boolean(dragIntercepted),
        diff,
        error: L(
          "检测到 HTML5 draggable 元素，但拖拽后起止点 DOM 无变化；请确认源/目标元素均在视口内或绑定了有效 drag/drop 监听器。",
          "Detected HTML5 draggable element, but no DOM change was observed at source/destination after dragging.",
        ),
      });
    }
    if (before && after) {
      const dstCountPart =
        diff.dstChildCountBefore !== undefined
          ? ` dstChildren:${diff.dstChildCountBefore}->${diff.dstChildCountAfter}`
          : "";
      const movedPart = diff.srcMovedPx !== undefined ? ` srcMovedPx=${diff.srcMovedPx}` : "";
      dragEcho = ` [drag mode=${dragMode} changed=${diff.changed}${dstCountPart}${movedPart}]`;
    }
    return undefined;
  });
  if (err && !scope.interrupted && !scope.outcome.dialogOpen) {
    return textResult(err, true);
  }
  const targetTag = formatTargetTag(
    buildTargetIdentity(
      scope.activePage,
      h.pageIdOf?.(scope.activePage),
      h.getPageTitle?.(ref, scope.activePage) ?? ref.pageTitle,
    ),
  );
  const base =
    L(`已拖拽 ${summarizeDragArgs(args)}`, `Dragged ${summarizeDragArgs(args)}`) +
    dragEcho +
    h.outcomeSuffix(scope) +
    targetTag;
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
  const targetTag =
    targetPage && !targetPage.isClosed()
      ? formatTargetTag(
          buildTargetIdentity(
            targetPage,
            h.pageIdOf?.(targetPage),
            h.getPageTitle?.(ref, targetPage) ?? ref.pageTitle,
          ),
        )
      : "";
  const base = L(
    `${actionLabel}对话框 dialog:${pending.type}${promptNote}`,
    `${actionLabel} dialog:${pending.type}${promptNote}`,
  ) + targetTag;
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
  const isClear = args.clear === true;
  if (!isClear && !uploadRealPath)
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
            await cdp.send("DOM.setFileInputFiles", { files: isClear ? [] : [file!], objectId });
            return undefined;
          }
        } finally {
          await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
        }
        if (isClear) {
          return L(
            "clear: true 仅支持 <input type='file'> 元素",
            "clear: true only works on <input type='file'> elements",
          );
        }
        // 非 <input type="file"> 触发器：监听 filechooser 后点击 uid
        const chooserPromise = page.waitForEvent("filechooser", { timeout: 3_000 });
        chooserPromise.catch(() => undefined);
        const clickErr = await h.clickByUid(ref, page, uid);
        if (clickErr) return clickErr;
        const chooser = await chooserPromise;
        await chooser.setFiles(file!);
        return undefined;
      }

      if (selector) {
        await uploadInFrames(page, selector, isClear ? [] : file!, isNonFileInputError);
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
  const targetTag = formatTargetTag(
    buildTargetIdentity(
      scope.activePage,
      h.pageIdOf?.(scope.activePage),
      h.getPageTitle?.(ref, scope.activePage) ?? ref.pageTitle,
    ),
  );
  const summary = isClear
    ? L(`已清空 ${targetDesc} 的已选文件`, `Cleared uploaded files on ${targetDesc}`)
    : typeof args.path === "string"
      ? L(`已上传文件（${file!.length} 字符路径）到 ${targetDesc}`, `Uploaded file (${file!.length}-char path) to ${targetDesc}`)
      : L(`已上传内联文件到 ${targetDesc}`, `Uploaded inline file to ${targetDesc}`);
  const base = summary + h.outcomeSuffix(scope) + targetTag;
  return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
}
