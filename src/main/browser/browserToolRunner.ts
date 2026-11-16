/**
 * browserToolRunner —— BrowserService.run 的核心工具分发实现（页面导航 /
 * DOM 交互 / 截图 / 脚本求值 / 采集与 Mock 路由）。
 */

import type { Page } from "playwright-core";

import { withTimeout } from "../util/async";
import {
  actionConfirmationText,
  actionOutcomeSuffix,
  type ActionKind,
  type ActionScope,
} from "./actionScope";
import type { BrowserScreencast } from "./browserScreencast";
import { settleDomQuiet } from "./domQuiet";
import { isBuiltinHost, type BrowserHostLike } from "./hostTypes";
import { runMockTool } from "./mockTools";
import { gotoResolvingLostLifecycle } from "./navProbe";
import type { PageLedger } from "./pageIdentity";
import type { PageRef } from "./pageRef";
import type { PageExecutionGuard } from "./pageTools";
import type { createPayloadSpiller } from "./payloadSpill";
import { BUDGET, truncate, type BrowserToolDef } from "./policy";
import { SensitiveWriteApprovalRequired, sensitiveWriteBlocked } from "./probePage";
import type { ExecutionContext, SessionGate } from "./sessionGate";
import { searchSnapshot } from "./snapshot";
import { clampChars, clampWaitMs } from "./snapshotWire";
import { textResult, type PageToolResult } from "./toolResult";

export const TOOL_TIMEOUT_MS = 30_000;

/** 审批后页面身份失配的统一文案。 */
export function approvalPageChangedText(tool: string): string {
  return tool === "mock_route"
    ? "审批后页面已变化，未注册 Mock 规则；请重新核对后再试"
    : "敏感审批后页面已变化，未执行写入；请重新核对后再试";
}

export interface BrowserToolRunHost {
  readonly host: BrowserHostLike;
  readonly pages: Map<string, PageRef>;
  readonly ledger: PageLedger;
  readonly sessionGate: SessionGate;
  readonly screencasts: Map<string, BrowserScreencast>;
  readonly payloadSpill: ReturnType<typeof createPayloadSpiller>;
  readonly uploadExecErrors: WeakSet<object>;
  refFor: (sessionId: string) => PageRef;
  pageGuard: (
    sessionId: string,
    epoch: number | undefined,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ) => PageExecutionGuard;
  runListPages: (sessionId: string) => Promise<PageToolResult>;
  runSelectPage: (
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  runClosePage: (
    sessionId: string,
    args: Record<string, unknown>,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  runNewPageScoped: (
    sessionId: string,
    args: Record<string, unknown>,
    execution: ExecutionContext,
    guard?: PageExecutionGuard,
  ) => Promise<PageToolResult>;
  sessionPage: (sessionId: string, ref: PageRef) => Promise<Page>;
  snapshotResilient: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<string>;
  beginActionScope: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
    allowPopups?: boolean,
    pageLifecycle?: boolean,
  ) => ActionScope;
  scoped: <T>(
    sessionId: string,
    ref: PageRef,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ) => Promise<T>;
  clickByUid: (ref: PageRef, page: Page, uid: number) => Promise<string | undefined>;
  fillByUid: (
    ref: PageRef,
    page: Page,
    uid: number,
    value: string,
  ) => Promise<string | undefined>;
  fillBySelector: (
    page: Page,
    selector: string,
    value: string,
  ) => Promise<string | undefined>;
  isBackgroundAgentPage: (sessionId: string, ref: PageRef, page: Page) => boolean;
  maybeAppendSnapshot: (
    ref: PageRef,
    page: Page,
    base: string,
    args: Record<string, unknown>,
  ) => Promise<string>;
  refreshPageInfo: (ref: PageRef, page: Page) => Promise<void>;
  pointerCoords: (ref: PageRef, args: Record<string, unknown>) => { x: number; y: number };
  rectByUid: (
    ref: PageRef,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  captureJpeg: (ref: PageRef, page: Page) => Promise<string | undefined>;
  runConsoleErrors: (sessionId: string, ref: PageRef, page: Page) => Promise<PageToolResult>;
  runNetworkErrors: (sessionId: string, ref: PageRef, page: Page) => Promise<PageToolResult>;
  runGetConsole: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  runGetNetwork: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
  runGetStorage: (
    sessionId: string,
    ref: PageRef,
    page: Page,
    args: Record<string, unknown>,
  ) => Promise<PageToolResult>;
}

/** 在会话串行锁内分发并执行单个 browser 工具动作，保证代次/桶/敏感复核不旁路。 */
export async function runBrowserToolBody(
  h: BrowserToolRunHost,
  sessionId: string,
  def: BrowserToolDef,
  args: Record<string, unknown>,
  uploadRealPath?: string,
  sensitiveApproved = false,
  sessionEpoch?: number,
  signal?: AbortSignal,
  execution: ExecutionContext = { write: true },
  expectedPage?: Page,
): Promise<PageToolResult> {
  execution.actionScope = undefined;
  execution.actionSettled = false;
  execution.outcome = undefined;
  const stale = (): boolean =>
    signal?.aborted === true ||
    (sessionEpoch !== undefined && h.sessionGate.epochOf(sessionId) !== sessionEpoch);
  if (stale()) return textResult("会话已回收或回合已结束，动作未执行", true);
  h.sessionGate.assertWriteAllowed(sessionId);

  const guard = h.pageGuard(sessionId, sessionEpoch, signal, execution);
  if (def.name === "list_pages") return h.runListPages(sessionId);
  if (def.name === "select_page")
    return h.runSelectPage(sessionId, args, guard);
  if (def.name === "close_page")
    return h.runClosePage(sessionId, args, guard);
  if (def.name === "new_page")
    return h.runNewPageScoped(sessionId, args, execution, guard);

  const ref = h.refFor(sessionId);
  if (def.name === "set_mock_enabled" || def.name === "clear_mocks") {
    return runMockTool(sessionId, ref, ref.page, def.name, args, () =>
      !stale() && h.pages.get(sessionId) === ref,
    );
  }
  const page = await h.sessionPage(sessionId, ref);
  if (stale()) return textResult("会话已回收或回合已结束，动作未执行", true);
  if (
    expectedPage &&
    (page !== expectedPage ||
      expectedPage.isClosed() ||
      h.pages.get(sessionId)?.page !== expectedPage)
  )
    return textResult(approvalPageChangedText(def.name), true);

  await h.screencasts.get(sessionId)?.annotate(page, def.name, args);
  const timeout = TOOL_TIMEOUT_MS;
  const outcomeSuffix = (scope: ActionScope, opts?: { skipNav?: boolean }): string =>
    actionOutcomeSuffix(scope.outcome, isBuiltinHost(h.host), (p) => h.ledger.idOf(p), opts);

  switch (def.name) {
    case "navigate_page": {
      const url = String(args.url ?? "");
      if (!/^https?:\/\//i.test(url))
        return textResult(
          "仅允许 http(s) 导航（file:/javascript: 等被禁止）",
          true,
        );
      const scope = h.beginActionScope(sessionId, ref, page, "navigate", false, false);
      await h.scoped(
        sessionId,
        ref,
        scope,
        execution,
        () => gotoResolvingLostLifecycle(page, url, timeout),
        { skipWait: () => true },
      );
      await settleDomQuiet(page);
      await h.refreshPageInfo(ref, page);
      return textResult(
        actionConfirmationText(
          `已导航到 ${page.url()}（${ref.pageTitle ?? ""}）`,
          outcomeSuffix(scope, { skipNav: true }),
          BUDGET.confirmMaxChars,
        ),
      );
    }
    case "snapshot": {
      return textResult(await h.snapshotResilient(sessionId, ref, page, args));
    }
    case "extract_content": {
      const selector =
        typeof args.selector === "string" && args.selector.trim()
          ? args.selector.trim()
          : "";
      const maxChars = clampChars(args.maxChars, BUDGET.extractMaxChars);
      try {
        const text = await page.evaluate(
          `([selector]) => {
            const root = selector ? document.querySelector(selector) : document.body;
            if (!root) return null;
            const clone = root.cloneNode(true);
            for (const el of clone.querySelectorAll('script,style,noscript,svg,path')) el.remove();
            return (clone.innerText || clone.textContent || '').replace(/\\r/g, '').replace(/\\n{3,}/g, '\\n\\n').trim();
          }`,
          [selector],
        );
        if (typeof text !== "string")
          return textResult("extract_content：未找到目标内容", true);
        if (!text) return textResult("extract_content：目标区域没有可见文本");
        const spilled = h.payloadSpill.spillPayloadResult(
          sessionId,
          "extract_content",
          text,
          Math.min(maxChars, BUDGET.payloadHeadMaxChars),
        );
        if (spilled) return textResult(spilled);
        return textResult(truncate(text, maxChars));
      } catch (err) {
        return textResult(
          `extract_content 失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    }
    case "find": {
      const query = String(args.query ?? "");
      if (!query) return textResult("find 需要 query 参数", true);
      if (!ref.lastSnapshotText)
        return textResult("尚无快照可搜索：请先调用 snapshot", true);
      let found;
      try {
        found = searchSnapshot(ref.lastSnapshotText, query, {
          regex: args.regex === true,
          maxChars: BUDGET.findResultMaxChars,
        });
      } catch (err) {
        return textResult(
          `正则非法：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
      if (!found.matches)
        return textResult("最近快照中无匹配行（可先重新 snapshot 再试）");
      return textResult(found.text);
    }
    case "click": {
      const uid = typeof args.uid === "number" ? args.uid : undefined;
      const selector = String(args.selector ?? "");
      if (uid === undefined && !selector)
        return textResult("click 需要 uid 或 selector 参数", true);
      const scope = h.beginActionScope(sessionId, ref, page, "click", args.includeSnapshot === true);
      const uidErr =
        uid !== undefined
          ? await h.scoped(sessionId, ref, scope, execution, () => h.clickByUid(ref, page, uid))
          : undefined;
      if (uid === undefined) {
        await h.scoped(sessionId, ref, scope, execution, () =>
          page.click(selector, {
            timeout: 10_000,
            force: h.isBackgroundAgentPage(sessionId, ref, page),
          }),
        );
      }
      if (uidErr) return textResult(`${uidErr}${outcomeSuffix(scope)}`, true);
      const base = (uid !== undefined ? `已点击 uid=${uid}` : `已点击 ${selector}`) + outcomeSuffix(scope);
      return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
    }
    case "fill": {
      const uid = typeof args.uid === "number" ? args.uid : undefined;
      const selector = String(args.selector ?? "");
      const value = String(args.value ?? "");
      if (uid === undefined && !selector)
        return textResult("fill 需要 uid 或 selector 参数", true);
      const sensitiveBlocked = await sensitiveWriteBlocked(page, def.name, args, sensitiveApproved);
      if (stale()) return textResult("会话已回收或回合已结束，动作未执行", true);
      if (sensitiveBlocked) throw new SensitiveWriteApprovalRequired(page, page.url());
      await h.screencasts.get(sessionId)?.annotate(page, "fill", args, "committed");
      const scope = h.beginActionScope(sessionId, ref, page, "fill", args.includeSnapshot === true);
      const uidErr =
        uid !== undefined
          ? await h.scoped(sessionId, ref, scope, execution, () => h.fillByUid(ref, page, uid, value))
          : await h.scoped(sessionId, ref, scope, execution, () => h.fillBySelector(page, selector, value));
      if (uidErr) return textResult(`${uidErr}${outcomeSuffix(scope)}`, true);
      const base = `已输入 ${uid !== undefined ? `uid=${uid}` : selector}（${value.length} 字符）`;
      return textResult(
        await h.maybeAppendSnapshot(ref, scope.activePage, base + outcomeSuffix(scope), args),
      );
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
      if (!fields.length) return textResult("fill_form 需要非空 fields 数组", true);
      const sensitiveBlocked = await sensitiveWriteBlocked(page, def.name, args, sensitiveApproved);
      if (stale()) return textResult("会话已回收或回合已结束，动作未执行", true);
      if (sensitiveBlocked) throw new SensitiveWriteApprovalRequired(page, page.url());
      const scope = h.beginActionScope(sessionId, ref, page, "fillForm", args.includeSnapshot === true);
      const { filled, failures, unattempted } = await h.scoped(sessionId, ref, scope, execution, async () => {
        let done = 0;
        let attempted = 0;
        const failed: string[] = [];
        for (const field of fields) {
          if (scope.batchInterrupted) break;
          attempted++;
          const value = String(field?.value ?? "");
          const uid = typeof field?.uid === "number" ? field.uid : undefined;
          const selector = typeof field?.selector === "string" ? field.selector : "";
          if (uid !== undefined) {
            const err = await h.fillByUid(ref, page, uid, value);
            if (err) {
              failed.push(err);
              continue;
            }
          } else if (selector) {
            try {
              const err = await h.fillBySelector(page, selector, value);
              if (err) {
                failed.push(err);
                continue;
              }
            } catch (err) {
              failed.push(`${selector}：${err instanceof Error ? err.message : String(err)}`);
              continue;
            }
          } else {
            failed.push("字段缺少 uid/selector");
            continue;
          }
          done++;
        }
        return { filled: done, failures: failed, unattempted: fields.length - attempted };
      });
      const base =
        `已批量填写 ${filled}/${fields.length} 个字段` +
        `（成功 ${filled} 个，失败 ${failures.length} 个，未尝试 ${unattempted} 个）` +
        (scope.batchInterrupted
          ? scope.interrupted
            ? `（被导航中止，剩余 ${unattempted} 个未填）`
            : scope.outcome.dialogTypes.length > 0
              ? `（被弹窗中止，剩余 ${unattempted} 个未填）`
              : `（被中断中止，剩余 ${unattempted} 个未填）`
          : "") +
        (failures.length ? `；首个失败：${truncate(failures[0] ?? "", 120)}` : "") +
        outcomeSuffix(scope);
      return textResult(
        await h.maybeAppendSnapshot(ref, scope.activePage, base, args),
        failures.length > 0 || unattempted > 0 || filled === 0,
      );
    }
    case "scroll_page": {
      const amount = typeof args.amount === "number" ? args.amount : 600;
      const dx = args.direction === "left" ? -amount : args.direction === "right" ? amount : 0;
      const dy = args.direction === "up" ? -amount : args.direction === "down" || !args.direction ? amount : 0;
      const scope = h.beginActionScope(sessionId, ref, page, "scroll", args.includeSnapshot === true);
      await h.scoped(sessionId, ref, scope, execution, () => page.mouse.wheel(dx, dy));
      const base = `已滚动 ${String(args.direction ?? "down")} ${amount}px` + outcomeSuffix(scope);
      return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
    }
    case "go_back":
    case "go_forward": {
      const isBack = def.name === "go_back";
      const label = isBack ? "后退" : "前进";
      const scope = h.beginActionScope(sessionId, ref, page, "history", false, false);
      try {
        await h.scoped(
          sessionId,
          ref,
          scope,
          execution,
          () => (isBack ? page.goBack({ waitUntil: "domcontentloaded", timeout }) : page.goForward({ waitUntil: "domcontentloaded", timeout })),
          { skipWait: () => true },
        );
      } catch (err) {
        return textResult(
          `${label}失败（可能没有历史）：${err instanceof Error ? err.message : String(err)}${outcomeSuffix(scope)}`,
          true,
        );
      }
      await h.refreshPageInfo(ref, page);
      return textResult(
        actionConfirmationText(
          `已${label}到 ${page.url()}（${ref.pageTitle ?? ""}）`,
          outcomeSuffix(scope, { skipNav: true }),
          BUDGET.confirmMaxChars,
        ),
      );
    }
    case "reload": {
      const scope = h.beginActionScope(sessionId, ref, page, "reload", false, false);
      await h.scoped(
        sessionId,
        ref,
        scope,
        execution,
        () => page.reload({ waitUntil: "domcontentloaded", timeout }),
        { skipWait: () => true },
      );
      await settleDomQuiet(page);
      await h.refreshPageInfo(ref, page);
      return textResult(
        actionConfirmationText(
          `已刷新 ${page.url()}（${ref.pageTitle ?? ""}）`,
          outcomeSuffix(scope, { skipNav: true }),
          BUDGET.confirmMaxChars,
        ),
      );
    }
    case "wait_for": {
      const timeoutMs = clampWaitMs(args.timeoutMs, TOOL_TIMEOUT_MS);
      try {
        if (typeof args.selector === "string" && args.selector) {
          await page.waitForSelector(args.selector, { state: "visible", timeout: timeoutMs });
          return textResult(`已等到选择器可见：${truncate(args.selector, BUDGET.confirmMaxChars)}`);
        }
        const text = String(args.text ?? "");
        await page.waitForFunction(
          "(t) => document.body && document.body.innerText.includes(t)",
          text,
          { timeout: timeoutMs },
        );
        return textResult(`已等到页面出现文本（${text.length} 字符）`);
      } catch (err) {
        return textResult(
          `等待超时/失败：${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    }
    case "click_at": {
      const point = h.pointerCoords(ref, args);
      const scope = h.beginActionScope(sessionId, ref, page, "clickAt", args.includeSnapshot === true);
      await h.scoped(sessionId, ref, scope, execution, () => page.mouse.click(point.x, point.y));
      const base = `已点击坐标 (${args.x},${args.y})` + outcomeSuffix(scope);
      return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
    }
    case "hover": {
      const uid = typeof args.uid === "number" ? args.uid : undefined;
      const selector = typeof args.selector === "string" && args.selector ? args.selector : undefined;
      const scope = h.beginActionScope(sessionId, ref, page, "hover", false);
      const err = await h.scoped(sessionId, ref, scope, execution, async (): Promise<string | undefined> => {
        if (uid !== undefined) {
          const rect = await h.rectByUid(ref, page, uid);
          if (!rect) return `uid=${uid} 元素已失效，请重新调用 snapshot`;
          await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
        } else if (selector) {
          await page.hover(selector, {
            timeout: 10_000,
            force: h.isBackgroundAgentPage(sessionId, ref, page),
          });
        } else {
          const point = h.pointerCoords(ref, args);
          await page.mouse.move(point.x, point.y);
        }
        return undefined;
      });
      if (err) return textResult(err, true);
      return textResult("已悬停" + outcomeSuffix(scope));
    }
    case "upload_file": {
      const selector = String(args.selector);
      if (!uploadRealPath) return textResult("上传执行缺少准入路径（内部错误）", true);
      const file = uploadRealPath;
      const scope = h.beginActionScope(sessionId, ref, page, "upload", args.includeSnapshot === true);
      await h.scoped(sessionId, ref, scope, execution, async () => {
        try {
          await page.setInputFiles(selector, file, { timeout: 10_000 });
        } catch (err) {
          if (err !== null && typeof err === "object") h.uploadExecErrors.add(err);
          throw err;
        }
      });
      const base = `已上传文件（${file.length} 字符路径）到 ${selector}` + outcomeSuffix(scope);
      return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
    }
    case "press_key": {
      const keys = String(args.keys ?? "");
      if (!keys) return textResult("press_key 需要 keys 参数", true);
      const scope = h.beginActionScope(sessionId, ref, page, "pressKey", args.includeSnapshot === true);
      await h.scoped(sessionId, ref, scope, execution, () => page.keyboard.press(keys));
      return textResult(truncate(`已按键 ${keys}` + outcomeSuffix(scope), BUDGET.confirmMaxChars));
    }
    case "scroll_to_text": {
      const text = String(args.text ?? "");
      const scope = h.beginActionScope(sessionId, ref, page, "scroll", args.includeSnapshot === true);
      try {
        await h.scoped(sessionId, ref, scope, execution, () =>
          page.getByText(text, { exact: false }).first().scrollIntoViewIfNeeded({ timeout: 10_000 }),
        );
      } catch (err) {
        return textResult(`未找到文本：${err instanceof Error ? err.message : String(err)}`, true);
      }
      const base = `已滚动到文本（${text.length} 字符）` + outcomeSuffix(scope);
      return textResult(await h.maybeAppendSnapshot(ref, scope.activePage, base, args));
    }
    case "take_screenshot": {
      await h.screencasts.get(sessionId)?.hideOverlay();
      const data = await h.captureJpeg(ref, page);
      if (!data) return textResult("截图超出预算上限，已丢弃", true);
      ref.screenshot = `data:image/jpeg;base64,${data}`;
      ref.screenshotAt = Date.now();
      const sc = ref.shotScale;
      const note = sc
        ? `[screenshot] 截图像素 ${sc.shotW}x${sc.shotH}，页面 CSS 视口 ${sc.cssW}x${sc.cssH}。click_at/hover 的 x/y 默认按本图坐标（自动换算为 CSS 坐标）；若使用 CSS 视口坐标请传 space:"css"。`
        : "[screenshot] 已捕获当前页面视口";
      return {
        content: [
          { type: "image", data, mimeType: "image/jpeg" },
          { type: "text", text: note },
        ],
      };
    }
    case "evaluate_script": {
      const script = String(args.script ?? "");
      const timeoutText = `脚本执行超时（${TOOL_TIMEOUT_MS / 1000}s 未返回；脚本内可能有永不 resolve 的 await/轮询）`;
      const scope = h.beginActionScope(sessionId, ref, page, "evaluate", args.includeSnapshot === true);
      let actionTimedOut = false;
      const value = await h.scoped(
        sessionId,
        ref,
        scope,
        execution,
        () =>
          withTimeout(page.evaluate(script), TOOL_TIMEOUT_MS, timeoutText).catch((err: unknown) => {
            actionTimedOut = (err instanceof Error ? err.message : String(err)) === timeoutText;
            throw err;
          }),
        { skipWait: () => actionTimedOut },
      );
      const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
      return textResult(
        await h.maybeAppendSnapshot(
          ref,
          scope.activePage,
          truncate(text, BUDGET.evalResultMaxChars) + outcomeSuffix(scope),
          args,
        ),
      );
    }
    case "get_console_errors":
      return h.runConsoleErrors(sessionId, ref, page);
    case "get_network_errors":
      return h.runNetworkErrors(sessionId, ref, page);
    case "get_console":
      return h.runGetConsole(sessionId, ref, page, args);
    case "get_network":
      return h.runGetNetwork(sessionId, ref, page, args);
    case "get_storage":
      return h.runGetStorage(sessionId, ref, page, args);
    case "mock_route":
    case "list_mocks":
    case "clear_mocks":
    case "set_mock_enabled":
      return runMockTool(sessionId, ref, page, def.name, args, () =>
        !stale() && h.pages.get(sessionId) === ref,
      );
    default:
      return textResult(`未实现的工具：${def.name}`, true);
  }
}
