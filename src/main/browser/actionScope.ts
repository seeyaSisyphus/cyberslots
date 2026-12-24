/**
 * 动作作用域（P0-1，spec §5.1）—— 动作**前**同步装监听、动作后**有界**收敛，
 * 全部等待共享一个 AbortSignal。
 *
 * 边界（契约 448）：零 electron、零运行时依赖（playwright-core 仅 type-only）；
 * 不 import BrowserService —— 导航就绪 / DOM 静默 / popup 认领都由调用方注入
 * （叶子 + 注入 deps，与 browserScreencast.ts 同范式）。本模块只决定「何时等、
 * 等到什么程度」，不做第二套页面状态机：状态就是 outcome 上的几个布尔/数组，
 * 事件回调内同步更新，无 await 窗口。
 *
 * 收窄声明（spec §5.2）：本模块**不**替代 Playwright 对 initiated navigation 的
 * 等待；它补的是 ① 延迟导航的观察窗（grace），② popup 事件认领，③ dialog 监听，
 * ④ 非 Playwright 动作（uid/mouse/keyboard/evaluate/upload）的导航观测。
 */

import type { Dialog, Frame, Page } from "playwright-core";

import { cutText, truncate } from "@shared/text";
import { L, mainLang } from "../i18n";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import { sanitizeTargetUrl } from "./actionTargetEcho";
import { actionAbortedError } from "./toolResult";

export type ActionKind =
  | "click"
  | "clickAt"
  | "drag"
  | "fill"
  | "fillForm"
  | "scroll"
  | "pressKey"
  | "upload"
  | "evaluate"
  | "hover"
  | "navigate"
  | "history"
  | "reload"
  | "newPage";

/** 外部收口来源（spec §5.1 全出口「连接断开 / 回合结束 / 会话回收」）。 */
export type ActionAbortSource =
  | "turnEnded"
  | "sessionReleased"
  | "disconnected";

export interface ActionScopeTimings {
  /** 动作 resolve 后等待「延迟导航」的窗口；0 = 不等（导航 API 自己已 await）。 */
  navGraceMs: number;
  /** 导航文档就绪上限（注入的 waitNavigated 内部超时）。 */
  navLoadCapMs: number;
  /** DOM 静默 settle 上限。 */
  settleCapMs: number;
  /** 动作后总预算；到点 abort 并记 timedOut。 */
  totalCapMs: number;
  /** dialog dismiss 上限。 */
  dialogCapMs: number;
  /** CPU/网络仿真超时倍率（1..4，默认 1）。 */
  timeoutMultiplier?: number;
  /** 短请求网络静默预算（ms，默认 500；0 = 跳过）。 */
  networkQuietCapMs?: number;
}

/** 根据当前仿真状态计算动作超时倍率（1..4）。 */
export function emulationTimeoutMultiplier(emulation?: {
  cpuThrottlingRate?: number;
  networkConditions?: string;
}): number {
  if (!emulation) return 1;
  let mult = 1;
  if (typeof emulation.cpuThrottlingRate === "number" && emulation.cpuThrottlingRate > 1) {
    mult = Math.max(mult, Math.min(4, emulation.cpuThrottlingRate >= 4 ? emulation.cpuThrottlingRate / 2 : 1.5));
  }
  const net = emulation.networkConditions;
  if (net === "Slow 3G" || net === "Offline") mult = Math.max(mult, 3);
  else if (net === "Fast 3G" || net === "Regular 4G") mult = Math.max(mult, 2);
  return Math.max(1, Math.min(4, mult));
}

export interface ActionScopeDeps {
  /** 等本次导航的文档就绪（managed/everyday: waitForLoadState；builtin: 轮询探针）。 */
  waitNavigated(page: Page, signal: AbortSignal): Promise<void>;
  /** 有上限 DOM 静默（复用 settleDomQuiet + signal）。 */
  settle(page: Page, capMs: number, signal: AbortSignal): Promise<void>;
  /** 同步认领 popup（分配 pageId/owner、挂监听），必须在事件回调内完成。
   *  activate=false 表示后续 popup：只入账/挂监听，不抢当前活动页。 */
  claimPopup(popup: Page, activate: boolean): void;
  /** 是否装 popup 监听：builtin 桥无 openerId、静态不可能触发 Playwright popup；
   *  app 多页桶由 context 'page' 事件纳管（都不装）。缺省 = 装。 */
  popups?: boolean;
  /** 是否监听作用页的 close/crash。new_page 会主动关闭旧页，不能因此 abort 自己。 */
  pageLifecycle?: boolean;
  /** 可选对话框策略钩子：返回 'held' 表示由宿主暂存交由 handle_dialog（不自动 dismiss）；
   *  返回 'handled' 表示已按工具参数就地 accept/dismiss；未实现则回落默认 dismiss。 */
  onDialog?: (
    dialog: Dialog,
    page: Page,
  ) => "handled" | "held" | void | Promise<"handled" | "held" | void>;
  /** 对话框被暂存时同步回调（立即武装写屏障 dialogHeld 位，消除 15ms abort 竞态窗）。 */
  onDialogHeld?: () => void;
}

export interface ActionScopeOutcome {
  navigated: boolean;
  navUrl?: string;
  popups: Page[];
  dialogTypes: string[];
  /** 对话框被暂存等待 handle_dialog 处理（页面仍暂停，未自动 dismiss）。 */
  dialogOpen?: boolean;
  /** 动作期间页面被关闭/崩溃；只表示结果未知，不代表已重建。 */
  pageClosed: boolean;
  /** 动作体是否已真正开始执行（false = 元素解析/前置校验阶段就失败，页面事件
   *  不能证明动作已派发）。 */
  dispatched: boolean;
  timedOut: boolean;
  /** 外部打断来源（回合结束/会话回收/连接断开）；undefined = 自身 dispose。 */
  abortSource?: ActionAbortSource;
}

export interface ActionScope {
  readonly signal: AbortSignal;
  readonly outcome: ActionScopeOutcome;
  /** 底层 action 的真实终态；abort 只释放调用方，不提前兑现此 Promise。 */
  readonly actionSettled: Promise<void>;
  /** 当前应作用于哪个页：popup 被认领后即新页（快照回灌/后续等待都用它）。 */
  readonly activePage: Page;
  /** 动作期间是否已观察到导航/弹窗/页面关闭（fill_form 逐项中止判据）。 */
  readonly interrupted: boolean;
  /** 批处理专用中断：interrupted + 已出现 dialog + 外部 abort。dialog 必须中止
   *  后续字段（首个字段弹窗后继续填会越过用户确认边界）。 */
  readonly batchInterrupted: boolean;
  run<T>(action: () => Promise<T>): Promise<T>;
  /** 动作后收敛；永不抛错。 */
  afterAction(opts?: { skipWait?: boolean }): Promise<ActionScopeOutcome>;
  /** 外部打断：记录来源并断开 signal（幂等；首次来源为准，dispose 不覆盖）。 */
  abort(source: ActionAbortSource): void;
  /** 注册 dialogOpen 同步通知（供 SessionGate 即时武装写屏障 dialogHeld 位，消除 15ms 竞态）。 */
  setDialogHeldListener?(cb: (() => void) | undefined): void;
  /** 注册 dispatched 同步通知（供 SessionGate 即时武装写屏障 isDispatched 位，消除 catch 漏转 OUTCOME_UNKNOWN）。 */
  setDispatchedListener?(cb: (() => void) | undefined): void;
  /** 移除监听、abort、清定时器、await dialog dismiss；幂等。 */
  dispose(): Promise<void>;
}

/** abort 即收口：注入实现即使忽略 signal，也不会把 afterAction 拖住。 */
function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const onAbort = (): void => finish(undefined);
    const finish = (value?: T): void => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(finish, () => finish(undefined));
  });
}

/** 给 dialog dismiss 加硬上限：dismiss 卡住也不能阻塞回执。 */
function withCap(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const finish = (): void => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(finish, finish);
  });
}

const abortError = actionAbortedError;

export function createActionScope(
  page: Page,
  timings: ActionScopeTimings,
  deps: ActionScopeDeps,
): ActionScope {
  const ctl = new AbortController();
  const signal = ctl.signal;
  const outcome: ActionScopeOutcome = {
    navigated: false,
    popups: [],
    dialogTypes: [],
    pageClosed: false,
    dispatched: false,
    timedOut: false,
  };
  let active = page;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let after: Promise<ActionScopeOutcome> | undefined;
  let disposed: Promise<void> | undefined;
  let resolveActionSettled!: () => void;
  const actionSettled = new Promise<void>((resolve) => {
    resolveActionSettled = resolve;
  });
  /** 观察到的导航轮次：settle 期间再导航 → 回「等导航」（总预算内最多 2 轮）。 */
  let navRound = 0;
  const navWaiters = new Set<() => void>();
  const dialogHoldWaiters = new Set<() => void>();
  let dialogHeldTimer: ReturnType<typeof setTimeout> | undefined;
  let dialogHeldListener: (() => void) | undefined;
  let dispatchedListener: (() => void) | undefined;
  const dialogTasks: Array<Promise<void>> = [];
  const popupListeners = new Map<
    Page,
    { dialog: (dialog: Dialog) => void; gone: () => void }
  >();
  const mainFrame = page.mainFrame();
  const popups = deps.popups !== false;
  const pageLifecycle = deps.pageLifecycle !== false;

  const wakeDialogHeld = (): void => {
    for (const wake of [...dialogHoldWaiters]) wake();
  };

  const onNav = (frame: Frame): void => {
    if (frame !== mainFrame) return; // 只认主 frame（子 frame 导航不算动作导航）
    outcome.navigated = true;
    outcome.navUrl = page.url();
    navRound++;
    for (const wake of [...navWaiters]) wake();
  };
  const onDialog = (dialog: Dialog): void => {
    outcome.dialogTypes.push(dialog.type()); // 只记 type，message 绝不读取/落盘
    if (deps.onDialog) {
      const targetPage = dialog.page?.() ?? active;
      try {
        const ret = deps.onDialog(dialog, targetPage);
        if (ret && typeof (ret as Promise<unknown>).then === "function") {
          dialogTasks.push(
            withCap(
              (ret as Promise<"handled" | "held" | void>).then((v) => {
                if (v === "held") {
                  outcome.dialogOpen = true;
                  deps.onDialogHeld?.();
                  dialogHeldListener?.();
                  wakeDialogHeld();
                }
              }),
              timings.dialogCapMs,
            ),
          );
          return;
        }
        if (ret === "held") {
          outcome.dialogOpen = true;
          deps.onDialogHeld?.();
          dialogHeldListener?.();
          dialogHeldTimer = setTimeout(wakeDialogHeld, 15);
          return;
        }
        if (ret === "handled") return;
      } catch {
        /* fallback dismiss below */
      }
    }
    dialogTasks.push(
      withCap(dialog.dismiss().catch(() => undefined), timings.dialogCapMs),
    );
  };
  const onGone = (): void => {
    outcome.pageClosed = true;
    ctl.abort();
  };
  const watchPopup = (popup: Page): void => {
    const onPopupDialog = (dialog: Dialog): void => onDialog(dialog);
    const onPopupGone = (): void => {
      // 后续 popup 的关闭不应冒充当前活动页关闭；活动 popup 与 opener 同等纳入 outcome。
      if (popup === active) onGone();
    };
    popupListeners.set(popup, { dialog: onPopupDialog, gone: onPopupGone });
    popup.on("dialog", onPopupDialog);
    popup.on("close", onPopupGone);
    popup.on("crash", onPopupGone);
  };
  const onPopup = (popup: Page): void => {
    const first = outcome.popups.length === 0;
    // 每个 popup 都必须同步入账（否则后续 popup 不在 Ledger，可能被其他会话认领）；
    // 只有第一个成为活动页，后续只挂监听/记 pageId。
    deps.claimPopup(popup, first);
    if (first) active = popup;
    outcome.popups.push(popup);
    watchPopup(popup);
  };

  page.on("framenavigated", onNav);
  if (popups) page.on("popup", onPopup);
  page.on("dialog", onDialog);
  if (pageLifecycle) {
    page.on("close", onGone);
    page.on("crash", onGone);
  }

  const mult = Math.max(1, Math.min(4, timings.timeoutMultiplier ?? 1));
  const scaledGraceMs = Math.round(timings.navGraceMs * mult);
  const scaledSettleMs = Math.round(timings.settleCapMs * mult);
  const scaledTotalMs = Math.round(timings.totalCapMs * mult);
  const netCapMs = timings.networkQuietCapMs ?? 500;
  const inflightNet = new Set<unknown>();
  const netWaiters = new Set<() => void>();
  const onReq = (req: { resourceType?: () => string }): void => {
    try {
      const rt = req.resourceType?.();
      if (rt === "xhr" || rt === "fetch") inflightNet.add(req);
    } catch { /* ignore */ }
  };
  const onReqDone = (req: unknown): void => {
    if (!inflightNet.delete(req) || inflightNet.size > 0) return;
    for (const wake of [...netWaiters]) wake();
  };
  const pageWithReq = page as unknown as {
    on?: (ev: string, fn: (arg: never) => void) => void;
    off?: (ev: string, fn: (arg: never) => void) => void;
  };
  pageWithReq.on?.("request", onReq as (arg: never) => void);
  pageWithReq.on?.("requestfinished", onReqDone as (arg: never) => void);
  pageWithReq.on?.("requestfailed", onReqDone as (arg: never) => void);

  const waitShortNetworkQuiet = (): Promise<void> => {
    if (netCapMs <= 0 || inflightNet.size === 0 || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(t);
        netWaiters.delete(finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const t = setTimeout(finish, netCapMs);
      netWaiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
    });
  };

  /** 延迟导航观察窗：命中导航 / abort / 到点都提前醒（单一定时器）。 */
  const waitGrace = (): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        navWaiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, scaledGraceMs);
      navWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });

  const waitNav = async (): Promise<void> => {
    await untilAborted(deps.waitNavigated(active, signal), signal);
  };

  const afterAction = (opts?: {
    skipWait?: boolean;
  }): Promise<ActionScopeOutcome> => {
    if (after) return after;
    after = (async () => {
      if (opts?.skipWait || outcome.pageClosed || outcome.dialogOpen || signal.aborted) {
        return outcome;
      }
      // 总预算只在动作之后计时（动作本身有自己的超时，不吃这份预算）。
      totalTimer = setTimeout(() => {
        outcome.timedOut = true;
        ctl.abort();
      }, scaledTotalMs);
      try {
        if (outcome.navigated || outcome.popups.length > 0) {
          await waitNav();
        } else if (scaledGraceMs > 0) {
          const before = navRound;
          await waitGrace();
          if (navRound !== before) await waitNav();
        }
        await waitShortNetworkQuiet();
        // settle 期间再收导航 → 回「等导航」；总预算内最多 2 轮。
        for (let round = 0; round < 2 && !signal.aborted; round++) {
          const before = navRound;
          await untilAborted(
            deps.settle(active, scaledSettleMs, signal),
            signal,
          );
          if (navRound === before || signal.aborted) break;
          await waitNav();
        }
      } catch {
        /* 永不抛错：等待失败/超时只影响回执附注 */
      }
      return outcome;
    })();
    return after;
  };

  return {
    signal,
    outcome,
    actionSettled,
    get activePage() {
      return active;
    },
    get interrupted() {
      // 只认「动作期间观察到的事件」：外部 abortSource 只用于回执 warning，
      // 不能算中断 —— 否则 turnEnded/断连期间 uid 失效会被误判成「导航带走元素」
      // 而把错误改写成功文案。
      return (
        outcome.navigated || outcome.popups.length > 0 || outcome.pageClosed
      );
    },
    get batchInterrupted() {
      // fill_form 专用：dialog 是用户确认边界，必须中止后续字段；外部 abort
      // 同样不能继续写（signal 已断开）。
      return (
        outcome.navigated ||
        outcome.popups.length > 0 ||
        outcome.pageClosed ||
        outcome.dialogTypes.length > 0 ||
        signal.aborted
      );
    },
    // abort 只释放调用方；actionSettled 始终跟随底层 action，不把 Promise.race
    // 的提前返回误当成底层已取消。监听必须先装，再复查 signal，最后才调用 action：
    // action 内同步 close/crash 导致永久 pending 时也不能错过 abort。
    run: async (action) => {
      let actionFinished = false;
      let rejectOnAbort!: (err: Error) => void;
      const aborted = new Promise<never>((_, reject) => {
        rejectOnAbort = reject;
      });
      let resolveOnHeld!: (val: unknown) => void;
      const held = new Promise<unknown>((resolve) => {
        resolveOnHeld = resolve;
      });
      const onDialogHeld = (): void => {
        if (!actionFinished) resolveOnHeld(undefined);
      };
      const finishAction = (): void => {
        actionFinished = true;
        if (dialogHeldTimer !== undefined) {
          clearTimeout(dialogHeldTimer);
          dialogHeldTimer = undefined;
        }
        resolveActionSettled();
      };
      const onAbort = (): void => {
        // 底层已终态、调用方尚未恢复时，保留原动作结果；abort 只中断 afterAction。
        if (!actionFinished) rejectOnAbort(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      dialogHoldWaiters.add(onDialogHeld);
      try {
        if (signal.aborted) {
          resolveActionSettled();
          throw abortError();
        }
        outcome.dispatched = true;
        dispatchedListener?.();
        let actionPromise: ReturnType<typeof action>;
        try {
          actionPromise = Promise.resolve(action());
        } catch (err) {
          actionPromise = Promise.reject(err);
        }
        void actionPromise.then(finishAction, finishAction);
        return (await Promise.race([actionPromise, aborted, held])) as Awaited<ReturnType<typeof action>>;
      } finally {
        signal.removeEventListener("abort", onAbort);
        dialogHoldWaiters.delete(onDialogHeld);
      }
    },
    abort: (source) => {
      // 来源只认首次：releaseSession 先标 sessionReleased，随后的 turnEnded 兜底
      // abort 不得把来源改写成 turnEnded（回执文案要指向真正触发者）。
      if (outcome.abortSource === undefined) outcome.abortSource = source;
      ctl.abort();
    },
    setDialogHeldListener: (cb) => {
      dialogHeldListener = cb;
    },
    setDispatchedListener: (cb) => {
      dispatchedListener = cb;
    },
    afterAction,
    dispose: () => {
      if (disposed) return disposed;
      disposed = (async () => {
        page.off("framenavigated", onNav);
        pageWithReq.off?.("request", onReq as (arg: never) => void);
        pageWithReq.off?.("requestfinished", onReqDone as (arg: never) => void);
        pageWithReq.off?.("requestfailed", onReqDone as (arg: never) => void);
        for (const wake of [...netWaiters]) wake();
        if (popups) page.off("popup", onPopup);
        page.off("dialog", onDialog);
        if (pageLifecycle) {
          page.off("close", onGone);
          page.off("crash", onGone);
        }
        for (const [popup, listeners] of popupListeners) {
          popup.off("dialog", listeners.dialog);
          popup.off("close", listeners.gone);
          popup.off("crash", listeners.gone);
        }
        popupListeners.clear();
        if (totalTimer !== undefined) clearTimeout(totalTimer);
        if (dialogHeldTimer !== undefined) {
          clearTimeout(dialogHeldTimer);
          dialogHeldTimer = undefined;
        }
        for (const wake of [...navWaiters]) wake();
        wakeDialogHeld();
        ctl.abort();
        await Promise.all(dialogTasks);
      })();
      return disposed;
    },
  };
}

/**
 * 动作体执行 + 失败作用域登记（热文件零增长的叶子出口）：execute catch 需要按
 * `scope.outcome` 改写失败回执，但错误可能是原始值（throw "x"）——非对象直接忽略。
 */
export async function runTrackedAction<T>(
  scope: ActionScope,
  action: () => Promise<T>,
  failed: WeakMap<object, ActionScope>,
): Promise<T> {
  try {
    return await scope.run(action);
  } catch (err) {
    if (err && (typeof err === "object" || typeof err === "function"))
      failed.set(err as object, scope);
    throw err;
  }
}

/** 动作后刷新页面信息：作用页已不是活动页（new_page 换页）时不得覆盖新页。 */
export function refreshActivePage(
  activePage: Page | undefined,
  scope: ActionScope,
  refresh: (page: Page) => void,
): void {
  if (activePage === scope.activePage) refresh(scope.activePage);
}

/** popup 监听准入：builtin 桥无 openerId、app 页由 context 纳管、导航/新建页档
 *  只负责 dialog（spec §5.2）。 */
export function shouldWatchPopups(
  allow: boolean,
  origin: string | undefined,
  builtinHost: boolean,
): boolean {
  return allow && origin !== "app" && !builtinHost;
}

/** 仍有在途页才可作为动作作用页（已关/未建返回 undefined）。 */
export function livePageOf(page: Page | undefined): Page | undefined {
  return page && !page.isClosed() ? page : undefined;
}

/** 外部 abort 的回执附注（spec §5.1 全出口第 10 行）：只给结论，不落正文。 */
export function actionAbortWarning(
  source: ActionAbortSource | undefined,
): string {
  if (source === "turnEnded")
    return L("；回合已结束，动作等待已中断", "; turn ended, action wait interrupted");
  if (source === "sessionReleased")
    return L("；会话已回收，动作等待已中断", "; session recycled, action wait interrupted");
  if (source === "disconnected")
    return L("；浏览器连接已断开，动作等待已中断", "; browser disconnected, action wait interrupted");
  return "";
}

/** 动作回执附注（从 BrowserService 抽出的叶子；popup pageId 由调用方注入）。 */
export function actionOutcomeSuffix(
  outcome: ActionScopeOutcome,
  builtinHost: boolean,
  pageIdOf: (page: Page) => string | undefined,
  opts?: { skipNav?: boolean },
): string {
  let out = "";
  if (!opts?.skipNav && outcome.navigated && outcome.navUrl) {
    const url = cutText(sanitizeTargetUrl(outcome.navUrl), 200);
    out += L(`；已导航到 ${url}`, `; navigated to ${url}`);
  }
  if (outcome.popups.length > 0) {
    const first = outcome.popups[0];
    const id = first ? pageIdOf(first) : undefined;
    const popupUrl = cutText(sanitizeTargetUrl(first?.url() ?? ""), 80);
    out += L(
      `；检测到新标签页并已切换${id ? `（pageId=${id}）` : ""}（${popupUrl}）`,
      `; new tab detected and focused${id ? ` (pageId=${id})` : ""} (${popupUrl})`,
    );
    if (outcome.popups.length > 1)
      out += L(
        `；另有 ${outcome.popups.length - 1} 个弹窗未切换`,
        `; ${outcome.popups.length - 1} more popup(s) left open`,
      );
  }
  if (outcome.dialogTypes.length > 0) {
    const types = [...new Set(outcome.dialogTypes)].map((t) => `dialog:${t}`);
    const typeList = types.join(",");
    out += outcome.dialogOpen
      ? L(
          `；弹出对话框 ${typeList}（页面已暂停等待处理，请调用 handle_dialog）`,
          `; dialog opened ${typeList} (page paused awaiting handle_dialog)`,
        )
      : L(`；已关闭对话框 ${typeList}`, `; dialog dismissed ${typeList}`);
  }
  if (outcome.pageClosed)
    out += builtinHost
      ? L("；内置浏览器页面已关闭/崩溃（结果未知）", "; built-in browser page closed/crashed (outcome unknown)")
      : L("；页面已关闭/崩溃（结果未知）", "; page closed/crashed (outcome unknown)");
  if (outcome.timedOut)
    out += L("；动作后等待超时（已返回当前状态）", "; post-action wait timed out (returning current state)");
  out += actionAbortWarning(outcome.abortSource);
  return out;
}

/** 回执总长受控，同时优先保住 dialog/pageClosed/abort 等后缀事实。 */
export function actionConfirmationText(
  base: string,
  suffix: string,
  maxChars: number,
): string {
  const lang = mainLang();
  if (!suffix) return truncate(base, maxChars, lang);
  if (suffix.length >= maxChars) return truncate(suffix, maxChars, lang);
  return `${truncate(base, maxChars - suffix.length, lang)}${suffix}`;
}

export interface ActionFailureReceipt {
  text: string;
  /** 审计/日志用错误文案（upload 已脱敏）。 */
  error: string | undefined;
  isError: boolean;
  /** 保留统一回执形状；页面关闭/崩溃不走成功结算。 */
  ok: boolean;
}

/** 失败动作回执（spec §5.1 全出口）：upload 脱敏 → 其余失败附已观察事件
 *  （导航 URL/dialog/页面关闭）；页面事件只给结果未知，不替代成功凭据。 */
export function actionFailureReceipt(input: {
  err: unknown;
  failed: WeakMap<object, ActionScope>;
  error: string;
  uploadPathChars?: number;
  suffix: (scope: ActionScope) => string;
  builtinHost: boolean;
}): ActionFailureReceipt {
  const { err, failed, error, uploadPathChars, suffix, builtinHost } = input;
  const scope =
    err && typeof err === "object" ? failed.get(err as object) : undefined;
  if (uploadPathChars !== undefined) {
    const redacted = L(
      `上传失败：文件不可读或已被移动（${uploadPathChars} 字符路径）`,
      `Upload failed: file is unreadable or was moved (${uploadPathChars}-char path)`,
    );
    return {
      text: `${redacted}${scope ? suffix(scope) : ""}`,
      error: redacted,
      isError: true,
      ok: false,
    };
  }
  const safeError = maskSensitiveInlineText(redactTextUrls(error, "full"));
  // 页面关闭/崩溃不等于动作成功：动作可能未派发、只执行了一半，或只是用户
  // 手关/渲染进程崩溃。保留「结果未知」错误，要求调用方重新核对，绝不宣称已重建。
  if (scope?.outcome.pageClosed) {
    const reason = builtinHost
      ? L("内置浏览器页面已关闭/崩溃", "Built-in browser page closed/crashed")
      : L("页面已关闭/崩溃", "Page closed/crashed");
    const text = L(
      `动作结果未知：${reason}，请重新核对页面状态后再试${suffix(scope)}（原始错误：${safeError}）`,
      `Action outcome unknown: ${reason}; re-check page state and retry${suffix(scope)} (original error: ${safeError})`,
    );
    return {
      text,
      error: text,
      isError: true,
      ok: false,
    };
  }
  return {
    text: L(
      `执行失败：${safeError}${scope ? suffix(scope) : ""}`,
      `Execution failed: ${safeError}${scope ? suffix(scope) : ""}`,
    ),
    error: safeError,
    isError: true,
    ok: false,
  };
}
