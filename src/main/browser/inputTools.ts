/**
 * inputTools —— Batch 1 输入与对话框增强工具（`drag`、`handle_dialog`、`upload_file` uid/filechooser 适配）。
 */

import type { CDPSession, Dialog, Page } from "playwright-core";

import { L, mainLang } from "../i18n";
import { truncate } from "@shared/text";
import type { ActionKind, ActionScope } from "./actionScope";
import { buildTargetIdentity, formatTargetTag } from "./actionTargetEcho";
import { isIncludeSnapshotRequested } from "./actionDeltaHeader";
import { resolveUidObjectId, SnapshotTargetStaleError } from "./browserDomTools";
import { BUDGET } from "./budget";
import {
  diffDragSnapshots,
  probeDragEndpoints,
  runHtml5CdpDrag,
  type DragDiffSummary,
} from "./dragHtml5";
import { clickInFrames, resolveSelectorPointInFrames, uploadInFrames } from "./frameTools";
import {
  clickButtonBadge,
  formatClickActionVerb,
  normalizeClickOptions,
  runRepeatedClick,
} from "./inputClickOptions";
import {
  isMixedFocusAndMutateKeySequence,
  isTextMutatingKeySequence,
  parseKeySequence,
  unsupportedKeyEnvelope,
} from "./keyAlias";
import { probeActiveElementSensitive, SensitiveWriteApprovalRequired } from "./probePage";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { SessionBucket } from "./sessionBucket";
import type { ExecutionContext } from "./sessionGate";
import {
  completeOutcome,
  deferredOutcome,
  textResult,
  type PageToolResult,
  type ToolRunOutcome,
} from "./toolResult";
import { isDialogBlockedToolSpec } from "./toolSpec";
import {
  summarizeDragArgs,
  summarizeHandleDialogArgs,
  validateDragArgs,
  validateHandleDialogArgs,
  validateUploadFileArgs,
} from "./toolArgSpecs/inputArgs";
export { DRAG_TOOL_DEF, HANDLE_DIALOG_TOOL_DEF } from "./toolDefs";
export {
  summarizeDragArgs,
  summarizeHandleDialogArgs,
  validateDragArgs,
  validateHandleDialogArgs,
  validateUploadFileArgs,
};

export interface PendingDialogEntry {
  page: Page;
  dialog: Dialog;
  type: string;
  openedAt: number;
}

export function isDialogBlockedTool(toolName: string): boolean {
  return isDialogBlockedToolSpec(toolName);
}

/** 清理会话桶或单页会话中残留的未处理对话框（关闭页/切换页/会话回收时防止 Chrome 永久挂起）。 */
export async function dismissPendingDialog(
  target: SessionBucket | PageRuntimeSession,
  onlyForPage?: Page,
): Promise<void> {
  if ("pendingDialogRegistry" in target) {
    for (const entry of target.livePendingDialogs()) {
      if (onlyForPage && entry.page !== onlyForPage) continue;
      target.clearPendingDialog(entry.page, entry.dialog);
      await entry.dialog.dismiss().catch(() => undefined);
    }
    return;
  }
  const pending = target.pendingDialog;
  if (!pending) return;
  if (onlyForPage && pending.page !== onlyForPage) return;
  target.pendingDialog = undefined;
  target.bucket.clearPendingDialog(pending.page, pending.dialog);
  await pending.dialog.dismiss().catch(() => undefined);
}

export interface InputToolsHost {
  beginActionScope: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
  ) => ActionScope;
  scoped: <T>(
    sessionId: string,
    ref: PageRuntimeSession,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ) => Promise<T>;
  outcomeSuffix: (scope: ActionScope) => string;
  maybeAppendSnapshot: (
    ref: PageRuntimeSession,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ) => Promise<string>;
  rectByUid: (
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  pointerCoords: (ref: PageRuntimeSession, args: Record<string, unknown>) => { x: number; y: number };
  clickByUid: (
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
    opts?: { dblClick?: boolean; force?: boolean },
  ) => Promise<string | undefined>;
  cdpSession: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  uploadExecErrors: WeakSet<object>;
  awaitDialogSettle?: (
    sessionId: string,
    opts?: { page?: Page; pageId?: string; owningBarrierId?: string },
  ) => Promise<void>;
  refreshPageInfo?: (ref: PageRuntimeSession, page: Page) => Promise<void>;
  pageIdOf?: (page: Page) => string | undefined;
  getPageTitle?: (ref: PageRuntimeSession, page: Page) => string | undefined;
}

async function resolveDragAnchor(
  h: InputToolsHost,
  ref: PageRuntimeSession,
  page: Page,
  opts: { uid?: number; selector?: string; x?: number; y?: number; space?: unknown },
  roleLabel: string,
): Promise<{ ok: true; x: number; y: number } | { ok: false; error: string }> {
  if (typeof opts.uid === "number") {
    let rect: { x: number; y: number; width: number; height: number } | undefined;
    try {
      rect = await h.rectByUid(ref, page, opts.uid);
    } catch (err) {
      if (err instanceof SnapshotTargetStaleError) return { ok: false, error: err.message };
      throw err;
    }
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
  ref: PageRuntimeSession,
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
        let reRect: { x: number; y: number; width: number; height: number } | undefined;
        try {
          reRect = await h.rectByUid(ref, page, fromUid);
        } catch (err) {
          if (err instanceof SnapshotTargetStaleError) {
            return err.message;
          }
          throw err;
        }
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

export interface HandleDialogOutcomeOptions {
  isCurrent?: () => boolean;
  dialogEpoch?: number;
  owningBarrierId?: string;
  /** Phase 2 屏障收敛后用于串行化 refreshPageInfo + snapshot 的页级锁回调（绝不在 awaitDialogSettle 期间持锁）。 */
  runOnPage?: <T>(pageId: string, fn: () => Promise<T>) => Promise<T>;
}

/**
 * `handle_dialog` 两段延续协议（供 ToolPipeline / browserToolRunner 调用，绝不提前展平）：
 * - Phase 1（救援读锁内）：摘除 pendingDialog 并执行 accept/dismiss，随后立即返回 `deferred` 释放救援锁；
 * - Phase 2（锁外 `resume()`）：有界等待 `owningBarrierId` + 目标页屏障收敛，再按需经 `runOnPage` 串行化
 *   并双检 `sessionFor(targetPage) === ref` / `ref.page === targetPage` / `dialogEpoch` / `!page.isClosed()` / `isCurrent()`
 *   后刷新页面信息并追加快照。
 */
export async function runHandleDialogToolOutcome(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRuntimeSession | undefined,
  args: Record<string, unknown>,
  opts?: HandleDialogOutcomeOptions,
): Promise<ToolRunOutcome> {
  const pending = ref?.pendingDialog;
  if (!ref || !pending) {
    return completeOutcome(
      textResult(
        L(
          "当前页面没有待处理的 JavaScript 对话框（alert/confirm/prompt/beforeunload）",
          "No pending JavaScript dialog (alert/confirm/prompt/beforeunload) on current page",
        ),
        true,
      ),
    );
  }
  const regEntry = ref.bucket.pendingDialogForPage(pending.page);
  const expectedEpoch = opts?.dialogEpoch ?? regEntry?.dialogEpoch;
  const owningBarrierId = opts?.owningBarrierId ?? regEntry?.owningBarrierId;
  const action = args.action as "accept" | "dismiss";
  const promptText = typeof args.promptText === "string" ? args.promptText : undefined;
  ref.pendingDialog = undefined;
  ref.bucket.clearPendingDialog(pending.page, pending.dialog);
  try {
    if (action === "accept") {
      await pending.dialog.accept(promptText);
    } else {
      await pending.dialog.dismiss();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const alreadyGone = /already handled|no dialog is showing/i.test(msg);
    if (!alreadyGone && !pending.page.isClosed() && !ref.pendingDialog) {
      if (regEntry) {
        ref.bucket.restorePendingDialog(regEntry);
      } else {
        ref.pendingDialog = pending;
      }
    }
    return completeOutcome(
      textResult(
        L(
          `处理对话框失败（dialog:${pending.type}）：${msg}`,
          `Failed to handle dialog (dialog:${pending.type}): ${msg}`,
        ),
        true,
      ),
    );
  }

  return deferredOutcome(async () => {
    const targetPage = !pending.page.isClosed() ? pending.page : ref.page;
    const targetPageId = targetPage ? h.pageIdOf?.(targetPage) : undefined;
    if (opts !== undefined) {
      await h.awaitDialogSettle?.(sessionId, {
        ...(targetPage ? { page: targetPage } : {}),
        ...(targetPageId ? { pageId: targetPageId } : {}),
        ...(owningBarrierId ? { owningBarrierId } : {}),
      });
    } else {
      await h.awaitDialogSettle?.(sessionId);
    }

    const stillSafeToRefresh = (): boolean => {
      if (opts?.isCurrent && !opts.isCurrent()) return false;
      if (!targetPage || targetPage.isClosed()) return false;
      if (ref.page !== targetPage || ref.bucket.sessionFor(targetPage) !== ref) return false;
      if (expectedEpoch !== undefined) {
        const latest = ref.bucket.pendingDialogForPage(targetPage);
        if (latest && latest.dialogEpoch !== expectedEpoch) return false;
      }
      return true;
    };

    const makeBaseText = (): string => {
      const actionLabel =
        action === "accept" ? L("已确认（accept）", "Accepted") : L("已取消（dismiss）", "Dismissed");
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
      return (
        L(
          `${actionLabel}对话框 dialog:${pending.type}${promptNote}`,
          `${actionLabel} dialog:${pending.type}${promptNote}`,
        ) + targetTag
      );
    };

    let startedInLock = false;
    const finishRefreshAndSnapshot = async (): Promise<PageToolResult> => {
      startedInLock = true;
      if (stillSafeToRefresh()) {
        await h.refreshPageInfo?.(ref, targetPage);
      }
      const base = makeBaseText();
      // 写入 uidRegistry / lastSnapshotText 前再次复核 sessionFor / dialogEpoch / !page.isClosed() 与 isCurrent()
      if (stillSafeToRefresh()) {
        return textResult(await h.maybeAppendSnapshot(ref, targetPage, base, args));
      }
      return textResult(base);
    };

    if (opts?.runOnPage && targetPageId) {
      if (!stillSafeToRefresh()) return textResult(makeBaseText());
      try {
        return await opts.runOnPage(targetPageId, finishRefreshAndSnapshot);
      } catch {
        // 取锁失败/被取消或锁内刷新异常：绝不回退锁外重复执行有副作用写入，直接降级返回无副作用基础回执
        void startedInLock;
        return textResult(makeBaseText());
      }
    }
    return finishRefreshAndSnapshot();
  });
}

/** 兼容直调单测的扁平包装（管线严禁调用本包装，必须调用 `runHandleDialogToolOutcome`）。 */
export async function runHandleDialogTool(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRuntimeSession | undefined,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const outcome = await runHandleDialogToolOutcome(h, sessionId, ref, args);
  return outcome.kind === "complete" ? outcome.result : outcome.resume();
}

function isNonFileInputError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /not.*<input|not an <input|not a file input|does not accept files/i.test(msg);
}

export async function runUploadFileTool(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRuntimeSession,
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
        const cdp = await h.cdpSession(ref, page);
        let objectId: string;
        try {
          objectId = await resolveUidObjectId(ref, cdp, uid);
        } catch (err) {
          if (err instanceof SnapshotTargetStaleError) return err.message;
          throw err;
        }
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

/** `press_key` 执行入口：前置 `keyAlias` 校验（非法键报 UNSUPPORTED_KEY_NAME），支持别名与多键序列。 */
export async function runPressKeyTool(
  h: InputToolsHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  execution: ExecutionContext,
  sensitiveApproved = false,
): Promise<PageToolResult> {
  const rawKeys = String(args.keys ?? "");
  if (!rawKeys) {
    return unsupportedKeyEnvelope(
      {
        ok: false,
        errorCode: "UNSUPPORTED_KEY_NAME",
        invalidToken: "",
        error: L("press_key 需要 keys 参数", "press_key requires keys parameter"),
      },
      h.pageIdOf?.(page),
    );
  }
  const parsed = parseKeySequence(rawKeys);
  if (!parsed.ok) {
    return unsupportedKeyEnvelope(parsed, h.pageIdOf?.(page));
  }
  if (
    !sensitiveApproved &&
    (isMixedFocusAndMutateKeySequence(parsed.keys) ||
      (isTextMutatingKeySequence(parsed.keys) && (await probeActiveElementSensitive(page))))
  ) {
    let curUrl = "";
    try {
      curUrl = page.url();
    } catch {
      curUrl = "";
    }
    throw new SensitiveWriteApprovalRequired(page, curUrl);
  }
  const scope = h.beginActionScope(
    sessionId,
    ref,
    page,
    "pressKey",
    isIncludeSnapshotRequested(args.includeSnapshot),
  );
  await h.scoped(sessionId, ref, scope, execution, async () => {
    for (const key of parsed.keys) {
      await page.keyboard.press(key);
    }
  });
  const targetTag = formatTargetTag(
    buildTargetIdentity(
      scope.activePage,
      h.pageIdOf?.(scope.activePage),
      h.getPageTitle?.(ref, scope.activePage) ?? ref.pageTitle,
    ),
  );
  const pressedDesc = parsed.keys.join(" ");
  return textResult(
    truncate(
      L(`已按键 ${pressedDesc}`, `Pressed key ${pressedDesc}`) + h.outcomeSuffix(scope),
      BUDGET.confirmMaxChars,
      mainLang(),
    ) + targetTag,
  );
}

export interface ClickToolHost {
  beginActionScope(
    sessionId: string,
    ref: SessionBucket,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
  ): ActionScope;
  scoped<T>(
    sessionId: string,
    ref: SessionBucket,
    scope: ActionScope,
    execution: ExecutionContext,
    fn: () => Promise<T>,
  ): Promise<T>;
  isBackgroundAgentPage(sessionId: string, ref: SessionBucket, page: Page): boolean;
  clickByUid(
    ps: PageRuntimeSession,
    page: Page,
    uid: number,
    opts?: { button?: "left" | "right" | "middle"; dblClick?: boolean; force?: boolean },
  ): Promise<string | undefined>;
  outcomeSuffix(scope: ActionScope): string;
  targetTagOf(page: Page): string;
  psOf(page: Page): PageRuntimeSession;
  maybeAppendSnapshot(
    ps: PageRuntimeSession,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ): Promise<string>;
}

/**
 * `click` 统一执行入口：
 * - 单击（`repeat <= 1`）零额外 async 包装直通 `h.scoped`，保持 `Target closed` 与 `onGone` 同 tick 竞争优先级；
 * - 连续点击（`repeat > 1`）用单个 `ActionScope` 覆盖整段 `runRepeatedClick`，杜绝第 2 轮撞已 dispose scope 的 AbortError，
 *   并在中途导航/弹窗/关页/超时/中止时立即早退。
 */
export async function runClickTool(
  h: ClickToolHost,
  sessionId: string,
  ref: SessionBucket,
  ps: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  execution: ExecutionContext,
  signal?: AbortSignal,
): Promise<PageToolResult> {
  const uid = typeof args.uid === "number" ? args.uid : undefined;
  const selector = String(args.selector ?? "");
  const clickOpts = normalizeClickOptions(args);
  if (uid === undefined && !selector) {
    return textResult(L("click 需要 uid 或 selector 参数", "click requires uid or selector parameter"), true);
  }
  const scope = h.beginActionScope(sessionId, ref, page, "click", isIncludeSnapshotRequested(args.includeSnapshot));
  const clickForce = clickOpts.force || (uid === undefined && h.isBackgroundAgentPage(sessionId, ref, page));
  let clickRun: { completed: number; error?: string; stoppedByTimeCap?: boolean };
  if (clickOpts.repeat <= 1) {
    let singleErr: string | undefined;
    if (uid !== undefined) {
      singleErr = await h.scoped(sessionId, ref, scope, execution, () =>
        h.clickByUid(ps, page, uid, {
          button: clickOpts.button,
          dblClick: clickOpts.dblClick,
          force: clickOpts.force,
        }),
      );
    } else {
      await h.scoped(sessionId, ref, scope, execution, () =>
        clickInFrames(page, selector, {
          button: clickOpts.button,
          dblClick: clickOpts.dblClick,
          timeout: 10_000,
          force: clickForce,
        }),
      );
    }
    clickRun = singleErr ? { completed: 0, error: singleErr } : { completed: 1 };
  } else {
    clickRun = { completed: 0 };
    await h.scoped(sessionId, ref, scope, execution, async () => {
      clickRun = await runRepeatedClick(
        clickOpts.repeat,
        clickOpts.intervalMs,
        async (_idx, remainingMs) => {
          if (uid !== undefined) {
            return h.clickByUid(ps, page, uid, {
              button: clickOpts.button,
              dblClick: clickOpts.dblClick,
              force: clickOpts.force,
            });
          }
          await clickInFrames(page, selector, {
            button: clickOpts.button,
            dblClick: clickOpts.dblClick,
            timeout: Math.min(10_000, remainingMs),
            force: clickForce,
          });
          return undefined;
        },
        () =>
          Boolean(
            scope.outcome.dialogOpen ||
              scope.outcome.pageClosed ||
              scope.outcome.navigated ||
              scope.outcome.popups.length > 0 ||
              signal?.aborted,
          ),
      );
    });
  }
  if (clickRun.error && !scope.outcome.dialogOpen) {
    const partial = clickOpts.repeat > 1 ? ` [completed=${clickRun.completed}/${clickOpts.repeat}]` : "";
    return textResult(
      clickRun.error.startsWith("{") ? clickRun.error : `${clickRun.error}${partial}${h.outcomeSuffix(scope)}`,
      true,
    );
  }
  const verb = formatClickActionVerb(clickOpts);
  const badge = clickButtonBadge({ ...clickOpts, repeat: clickRun.completed });
  const base =
    (uid !== undefined ? `${verb} uid=${uid}` : `${verb} ${selector}`) +
    badge +
    h.outcomeSuffix(scope) +
    h.targetTagOf(scope.activePage);
  return textResult(await h.maybeAppendSnapshot(h.psOf(scope.activePage), scope.activePage, base, args));
}
