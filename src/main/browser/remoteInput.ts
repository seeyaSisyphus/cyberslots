/**
 * 远程用户触控注入（契约 448 叶子）：不产生审批，与 AI 工具共用会话锁、
 * 代次、ActionScope 和真实写屏障；宿主只提供结构能力，不反向 import。
 */

import type { Page } from "playwright-core";

import type { RemoteInputAction } from "@shared/types";

import { log } from "../log/logger";
import type { ActionKind, ActionScope } from "./actionScope";
import type { PageRef } from "./pageRef";
import type { ExecutionContext, SessionGate } from "./sessionGate";

/** BrowserService 的远程输入宿主面。 */
export interface RemoteInputHost {
  readonly sessionGate: SessionGate;
  ensure(): Promise<unknown>;
  refFor(sessionId: string): PageRef;
  sessionPage(sessionId: string, ref: PageRef, mode: "reuse"): Promise<Page>;
  beginActionScope(
    sessionId: string,
    ref: PageRef,
    page: Page,
    kind: ActionKind,
    includeSnapshot: boolean,
  ): ActionScope;
  scoped<T>(
    sessionId: string,
    ref: PageRef,
    scope: ActionScope,
    execution: ExecutionContext,
    action: () => Promise<T>,
    opts?: { skipWait?: () => boolean },
  ): Promise<T>;
  beginActing(sessionId: string): number;
  endActing(sessionId: string, generation: number): void;
  nudgeScreencast?(sessionId: string): void;
}

/** 用户亲自操作通道：坐标为 CSS 视口像素；审计只记摘要与文本长度。 */
export async function runRemoteInput(
  host: RemoteInputHost,
  sessionId: string,
  action: RemoteInputAction,
): Promise<void> {
  const sessionEpoch = host.sessionGate.epochOf(sessionId);
  const abortCtl = new AbortController();
  host.sessionGate.trackAbort(sessionId, abortCtl);
  const execution: ExecutionContext = { write: true };
  const stale = (): boolean =>
    abortCtl.signal.aborted ||
    host.sessionGate.epochOf(sessionId) !== sessionEpoch;
  const assertCurrent = (): void => {
    if (stale()) throw host.sessionGate.abortError();
  };
  try {
    await host.ensure();
    assertCurrent();
    host.sessionGate.assertWriteAllowed(sessionId);
    const t0 = Date.now();
    await host.sessionGate.withLock(sessionId, async () => {
      assertCurrent();
      host.sessionGate.assertWriteAllowed(sessionId);
      const ref = host.refFor(sessionId);
      const page = await host.sessionPage(sessionId, ref, "reuse");
      assertCurrent();
      const kind: ActionKind =
        action.kind === "wheel"
          ? "scroll"
          : action.kind === "key"
            ? "pressKey"
            : action.kind === "text"
              ? "fill"
              : "clickAt";
      const scope = host.beginActionScope(sessionId, ref, page, kind, false);
      const gen = host.beginActing(sessionId);
      try {
        await host.scoped(
          sessionId,
          ref,
          scope,
          execution,
          async () => {
            assertCurrent();
            switch (action.kind) {
              case "click":
                await page.mouse.click(action.x, action.y);
                break;
              case "rightClick":
                await page.mouse.click(action.x, action.y, { button: "right" });
                break;
              case "wheel":
                await page.mouse.move(action.x, action.y);
                await page.mouse.wheel(action.deltaX ?? 0, action.deltaY);
                break;
              case "key":
                await page.keyboard.press(action.key);
                break;
              case "text":
                await page.keyboard.insertText(action.text);
                break;
            }
          },
          { skipWait: () => true },
        );
        host.nudgeScreencast?.(sessionId);
        log.info("browser", "remote input injected", {
          kind: action.kind,
          sessionId,
          durationMs: Date.now() - t0,
          ok: true,
          ...(action.kind === "text" ? { textLength: action.text.length } : {}),
        });
      } catch (err) {
        log.warn("browser", "remote input failed", {
          kind: action.kind,
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        host.endActing(sessionId, gen);
      }
    }, abortCtl.signal, execution);
  } finally {
    host.sessionGate.untrackAbort(sessionId, abortCtl);
  }
}
