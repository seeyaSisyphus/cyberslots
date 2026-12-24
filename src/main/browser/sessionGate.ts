/**
 * 会话代次 / 串行锁 / 在途 abort / 单一真实写动作屏障（契约 448 叶子）。
 *
 * `ActionScope.run` 的 abort 只释放调用方；这里的页面屏障必须等 actionSettled，
 * 防止旧写动作仍在 CDP 中执行时，新写动作或其他会话认领同一 Page。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import type { ActionEvidenceDiff } from "./actionEvidence";
import type { ActionScope, ActionScopeOutcome } from "./actionScope";
import type { BuiltinTargetIdentity } from "./builtinTargetPlan";
import type { BrowserToolDef } from "./policy";
import { actionAbortedError } from "./toolResult";

/** 写屏障阻断错误哨兵：调用方据此跳过实时页面环境探针（避免向仍在收口的繁忙页注入脚本）。 */
export class WriteBarrierBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteBarrierBlockedError";
  }
}

export function isWriteBarrierBlockedError(err: unknown): err is WriteBarrierBlockedError {
  return err instanceof WriteBarrierBlockedError;
}

/** 单次 execute 的实例身份；outcome 与真实动作 settle 均不进入会话级暂存。 */
export interface ActionPhase {
  readonly write: boolean;
  readonly sessionId?: string;
  readonly epoch?: number;
  active?: boolean;
  outcome?: ActionScopeOutcome;
  actionScope?: ActionScope;
  actionSettled?: boolean;
  barrier?: WriteBarrierHandle;
  evidenceDiff?: ActionEvidenceDiff;
  expectedInspectOrigin?: string;
  expectedBuiltinTarget?: BuiltinTargetIdentity;
  networkOriginFilter?: { expectedOrigin: string; whitelist?: readonly string[] };
}

export type ExecutionContext = ActionPhase;

const PURE_METADATA_READ_TOOLS = new Set([
  "list_pages",
  "get_capabilities",
  "list_mocks",
  "downloads",
]);

const DIRECT_WRITE_PSEUDO_READ_TOOLS = new Set([
  "hover",
  "set_viewport",
  "clear_console",
  "handle_dialog",
  "set_mock_enabled",
  "clear_mocks",
  "mock_route",
  "emulate",
  "select_page",
  "show_page",
]);

const NON_SCOPE_WRITE_TOOLS = new Set([
  "set_viewport",
  "emulate",
  "clear_console",
  "handle_dialog",
  "mock_route",
  "set_mock_enabled",
  "clear_mocks",
  "screencast_start",
  "screencast_stop",
  "performance_start_trace",
  "performance_stop_trace",
  "code_coverage",
  "verify_page",
  "memory_snapshot",
  "take_screenshot",
  "visual_compare",
  "get_network",
  "get_console",
  "get_console_errors",
  "get_network_errors",
  "get_issues",
]);

/** 判定工具调用是否可能改变页面/缓冲/视口/mock 状态（含伪 read 工具与带副作用参数）。 */
export function isWriteLikeBrowserTool(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
): boolean {
  if (def.tier === "write" || def.tier === "navigate") return true;
  if (DIRECT_WRITE_PSEUDO_READ_TOOLS.has(def.name)) return true;
  if (def.name === "code_coverage") {
    return args.action === "start" || args.action === "stop" || args.reload === true;
  }
  if (def.name === "verify_page" && args.matrix !== undefined) return true;
  if (def.name === "memory_snapshot") {
    return args.mode === "gc" || args.mode === "sampling" || args.mode === "heap";
  }
  if (args.clear === true || args.stabilize === true) return true;
  if (typeof args.filePath === "string" && args.filePath.length > 0) return true;
  if (typeof args.responseFilePath === "string" && args.responseFilePath.length > 0) return true;
  return false;
}

/** 判定需由外层托管写屏障的无 ActionScope 写/副作用工具。 */
export function isNonScopeWriteTool(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
): boolean {
  return NON_SCOPE_WRITE_TOOLS.has(def.name) && isWriteLikeBrowserTool(def, args);
}

export interface WriteBarrierHandle {
  addPage(page: Page): void;
  markDispatched(): void;
  setDialogHeld(held: boolean): void;
  abort(): void;
  onSettled(cb: () => void): void;
  settle(): void;
  readonly isSettled: boolean;
  readonly isDispatched: boolean;
  readonly isAborted: boolean;
  readonly isDialogHeld: boolean;
}

interface WriteBarrier {
  readonly sessionId: string;
  readonly pages: Set<Page>;
  aborted: boolean;
  settled: boolean;
  dialogHeld: boolean;
  dispatched: boolean;
  readonly onSettledCbs: Array<() => void>;
}

export class SessionGate {
  readonly locks = new Map<string, Promise<void>>();
  /** 代次有意保留到进程结束：防止 sessionId 复用时旧动作撞回 epoch 0（单条仅数字）。 */
  private readonly epochs = new Map<string, number>();
  private readonly aborts = new Map<string, Set<AbortController>>();
  private readonly phases = new Set<ActionPhase>();
  private readonly writes = new Set<WriteBarrier>();
  private readonly writeByScope = new WeakMap<ActionScope, WriteBarrierHandle>();

  epochOf(sessionId: string): number {
    return this.epochs.get(sessionId) ?? 0;
  }

  beginPhase(sessionId: string, write: boolean): ActionPhase {
    const phase: ActionPhase = {
      sessionId,
      epoch: this.epochOf(sessionId),
      write,
      active: true,
    };
    this.phases.add(phase);
    return phase;
  }

  recordOutcome(phase: ActionPhase, outcome: ActionScopeOutcome): void {
    if (phase.active === false) return;
    if (
      phase.sessionId !== undefined &&
      phase.epoch !== this.epochOf(phase.sessionId)
    )
      return;
    phase.outcome = outcome;
  }

  finishPhase(phase: ActionPhase): void {
    phase.active = false;
    phase.outcome = undefined;
    phase.actionScope = undefined;
    phase.actionSettled = false;
    phase.barrier = undefined;
    this.phases.delete(phase);
  }

  /** 递增会话代次 + 中止该会话全部在途 execute（含排队等待者；dialogHeld 屏障保留豁免防 handle_dialog 死锁）。 */
  abort(sessionId: string): void {
    this.epochs.set(sessionId, this.epochOf(sessionId) + 1);
    for (const barrier of this.writes) {
      if (barrier.sessionId === sessionId && !barrier.settled && !barrier.dialogHeld) {
        barrier.aborted = true;
      }
    }
    for (const ctl of this.aborts.get(sessionId) ?? []) ctl.abort();
  }

  /** 仅标记当前单调用屏障已取消（不递增 sessionEpoch、不误杀兄弟调用、dialogHeld 豁免）。 */
  markCallAborted(phase: ActionPhase): void {
    if (phase.actionScope?.outcome.dialogOpen && phase.actionScope.outcome.abortSource === undefined) {
      phase.barrier?.setDialogHeld(true);
      return;
    }
    phase.barrier?.abort();
  }

  /** 中止全部会话（stop 用；覆盖已 clearSession 但仍有未终态屏障的会话）。 */
  abortAll(): void {
    const ids = new Set<string>(this.aborts.keys());
    for (const barrier of this.writes) ids.add(barrier.sessionId);
    for (const sessionId of ids) this.abort(sessionId);
  }

  trackAbort(sessionId: string, ctl: AbortController): void {
    let set = this.aborts.get(sessionId);
    if (!set) this.aborts.set(sessionId, (set = new Set()));
    set.add(ctl);
  }

  untrackAbort(sessionId: string, ctl: AbortController): void {
    const set = this.aborts.get(sessionId);
    if (!set) return;
    set.delete(ctl);
    if (set.size === 0) this.aborts.delete(sessionId);
  }

  /** 调用方可随 abort 早退；队列与锁尾只跟随真实 fn，绝不跟随 caller race。
   *  真实 action 已 settle 后，afterAction 的 abort 不再覆盖既有动作结果。 */
  withLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    let started = false;
    const work = prev.then(() => {
      if (signal?.aborted) throw this.abortError();
      started = true;
      return fn();
    });
    let workFinished = false;
    void work.then(
      () => {
        workFinished = true;
      },
      () => {
        workFinished = true;
      },
    );
    const tail = work.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(sessionId, tail);
    void tail.then(() => {
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId);
    });
    if (!signal) return work;

    let rejectOnAbort!: (err: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectOnAbort = reject;
    });
    const onAbort = (): void => {
      if (!workFinished && !execution?.actionSettled) {
        if (started && execution?.barrier) this.markCallAborted(execution);
        rejectOnAbort(this.abortError());
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    return Promise.race([work, aborted]).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }

  abortError(): Error {
    return actionAbortedError();
  }

  private readonly handleOfBarrier = new WeakMap<WriteBarrier, WriteBarrierHandle>();

  /** 统一写屏障入口（`trackWrite` 与 `trackPageBarrier` 共用单一表）。 */
  beginBarrier(sessionId: string, page: Page): WriteBarrierHandle {
    const barrier: WriteBarrier = {
      sessionId,
      pages: new Set([page]),
      aborted: false,
      settled: false,
      dialogHeld: false,
      dispatched: false,
      onSettledCbs: [],
    };
    this.writes.add(barrier);
    const handle: WriteBarrierHandle = {
      addPage: (p) => {
        if (!barrier.settled) barrier.pages.add(p);
      },
      markDispatched: () => {
        barrier.dispatched = true;
      },
      setDialogHeld: (held) => {
        barrier.dialogHeld = held;
      },
      abort: () => {
        if (!barrier.settled && !barrier.dialogHeld) barrier.aborted = true;
      },
      onSettled: (cb) => {
        if (barrier.settled) {
          cb();
          return;
        }
        barrier.onSettledCbs.push(cb);
      },
      settle: () => {
        if (barrier.settled) return;
        barrier.settled = true;
        this.writes.delete(barrier);
        for (const cb of barrier.onSettledCbs.splice(0)) {
          try {
            cb();
          } catch {
            /* ignore cleanup listener error */
          }
        }
      },
      get isSettled(): boolean {
        return barrier.settled;
      },
      get isDispatched(): boolean {
        return barrier.dispatched;
      },
      get isAborted(): boolean {
        return barrier.aborted;
      },
      get isDialogHeld(): boolean {
        return barrier.dialogHeld;
      },
    };
    this.handleOfBarrier.set(barrier, handle);
    return handle;
  }

  /** 托管无 ActionScope 的页面级写操作，确保 finally 必然 settle 屏障。 */
  async withManagedBarrier<T>(sessionId: string, page: Page, fn: (barrier: WriteBarrierHandle) => Promise<T>): Promise<T> {
    const barrier = this.beginBarrier(sessionId, page);
    this.setBarrierManagedActive(barrier, true);
    try {
      return await fn(barrier);
    } finally {
      this.setBarrierManagedActive(barrier, false);
      barrier.settle();
    }
  }

  private readonly managedActiveBarriers = new WeakSet<WriteBarrierHandle>();

  private setBarrierManagedActive(handle: WriteBarrierHandle, active: boolean): void {
    if (active) this.managedActiveBarriers.add(handle);
    else this.managedActiveBarriers.delete(handle);
  }

  /** 登记一个真实动作；abort 只标记屏障，actionSettled 才摘除它。 */
  trackWrite(sessionId: string, scope: ActionScope, execution?: ExecutionContext): WriteBarrierHandle {
    const existing = this.writeByScope.get(scope);
    if (existing) return existing;
    const handle = this.beginBarrier(sessionId, scope.activePage);
    if (scope.outcome.dispatched) handle.markDispatched();
    const isDialogHeldNow = (): boolean =>
      Boolean(scope.outcome.dialogOpen && scope.outcome.abortSource === undefined);
    if (isDialogHeldNow()) handle.setDialogHeld(true);
    if (scope.signal.aborted && !isDialogHeldNow()) {
      handle.abort();
    }
    const onAbort = (): void => {
      const held = isDialogHeldNow();
      handle.setDialogHeld(held);
      if (!held) handle.abort();
    };
    this.writeByScope.set(scope, handle);
    if (execution) execution.barrier = handle;
    scope.setDialogHeldListener?.(() => handle.setDialogHeld(true));
    scope.setDispatchedListener?.(() => handle.markDispatched());
    scope.signal.addEventListener("abort", onAbort, { once: true });
    void scope.actionSettled.then(() => {
      scope.setDialogHeldListener?.(undefined);
      scope.setDispatchedListener?.(undefined);
      scope.signal.removeEventListener("abort", onAbort);
      handle.settle();
      this.writeByScope.delete(scope);
    });
    return handle;
  }

  /** popup 在动作内才被创建，加入同会话当前屏障，避免 release 后被抢先认领。 */
  trackPage(sessionId: string, page: Page): void {
    for (const barrier of this.writes) {
      if (barrier.sessionId === sessionId && !barrier.settled)
        barrier.pages.add(page);
    }
  }

  /** 无 ActionScope 的页面级写屏障（new_page 无旧页时）：finish 在真实页面操作收尾后调用。 */
  trackPageBarrier(sessionId: string, page: Page, execution?: ExecutionContext): () => void {
    const handle = this.beginBarrier(sessionId, page);
    handle.markDispatched();
    if (execution && !execution.barrier) execution.barrier = handle;
    return () => handle.settle();
  }

  /** 已 abort 但底层未终态时，同会话写调用必须明确失败；纯元信息只读工具与 handle_dialog 放行以免死锁。 */
  assertWriteAllowed(sessionId: string, toolName?: string): void {
    if (toolName && (PURE_METADATA_READ_TOOLS.has(toolName) || toolName === "handle_dialog")) return;
    for (const barrier of this.writes) {
      if (
        barrier.sessionId === sessionId &&
        barrier.aborted &&
        !barrier.settled
      ) {
        throw new WriteBarrierBlockedError(
          L(
            "上一浏览器动作仍在收口，请待其真实终态后重试",
            "Previous browser action is still settling; wait for it to finish and retry",
          ),
        );
      }
    }
  }

  private isActiveManagedBarrier(barrier: WriteBarrier): boolean {
    const handle = this.handleOfBarrier.get(barrier);
    return handle !== undefined && this.managedActiveBarriers.has(handle);
  }

  /** handle_dialog 解除弹窗后短等先前被弹窗阻塞的底层动作完成收口（有上限，不死等；跳过当前未 abort 的自身托管屏障）。 */
  async awaitSessionSettled(sessionId: string, capMs = 400): Promise<void> {
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      let hasUnsettled = false;
      for (const barrier of this.writes) {
        if (barrier.sessionId !== sessionId || barrier.settled) continue;
        if (!barrier.aborted && this.isActiveManagedBarrier(barrier)) continue;
        hasUnsettled = true;
        break;
      }
      if (!hasUnsettled) return;
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  /** exceptSessionId 用于 list：本活动页仍可见，其他会话的未终态页必须隐藏。
   *  selfSessionId 用于同会话非 ActionScope 写工具自身进入 sessionPage/bindRefPage：仅放行自身未 abort 的 managed 屏障。 */
  isPageBlocked(page: Page, exceptSessionId?: string, selfSessionId?: string): boolean {
    for (const barrier of this.writes) {
      if (barrier.settled || !barrier.pages.has(page)) continue;
      if (barrier.sessionId === exceptSessionId) continue;
      if (
        selfSessionId &&
        barrier.sessionId === selfSessionId &&
        !barrier.aborted &&
        this.isActiveManagedBarrier(barrier)
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  /** 清理锁、phase 与 abort 登记；未终态写屏障有意保留到 actionSettled。 */
  clearSession(sessionId: string): void {
    this.locks.delete(sessionId);
    this.aborts.delete(sessionId);
    for (const phase of this.phases) {
      if (phase.sessionId === sessionId) this.finishPhase(phase);
    }
  }

  /** stop 清场同理：不能把仍在执行的底层动作伪装成已取消。 */
  clearAll(): void {
    this.locks.clear();
    this.aborts.clear();
    for (const phase of this.phases) this.finishPhase(phase);
  }
}
