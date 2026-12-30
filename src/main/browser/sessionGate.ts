/**
 * 会话代次 / 串行锁 / 在途 abort / 单一真实写动作屏障（契约 448 叶子）。
 *
 * `ActionScope.run` 的 abort 只释放调用方；这里的页面屏障必须等 actionSettled，
 * 防止旧写动作仍在 CDP 中执行时，新写动作或其他会话认领同一 Page。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import type { ActionEvidenceDiff } from "./actionDeltaHeader";
import type { ActionScope, ActionScopeOutcome } from "./actionScope";
import type { SavePathDeps } from "./artifactBroker";
import type { BuiltinTargetIdentity } from "./builtinTargetPlan";
import type { ExplicitPageTarget } from "./pageTargetRouter";
import { TaskRunner } from "./taskRunner";
import type { BrowserToolDef } from "./toolDefs";
import { actionAbortedError } from "./toolResult";
import {
  isMetadataReadExemptTool,
  isNonScopeWriteToolSpec,
  isWriteLikeToolSpec,
} from "./toolSpec";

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
  saveAdmitDeps?: SavePathDeps;
  saveIsolatedRoot?: string;
  explicitTarget?: ExplicitPageTarget;
  explicitDownloadOriginTabKey?: string;
  explicitPageId?: string;
  explicitlyApproved?: boolean;
  /** 本次调用审批时用户是否显式选择了 `allow_session` 授予会话级自签证书信任（逐次传参，绝不从共享记忆推断）。 */
  approvedCertSessionScope?: boolean;
  /** Wave 4 Step 4.1：关联的跨层秘密上下文 ID 与污点态标志（供管线/执行器共享，零改函数签名）。 */
  secretContextId?: string;
  taintedContext?: boolean;
  holdsSecretContextWrite?: boolean;
  preparedSecretFill?: unknown;
}

export type ExecutionContext = ActionPhase;

/** 判定工具调用是否可能改变页面/缓冲/视口/mock 状态（唯一真源：toolSpec.ts）。 */
export function isWriteLikeBrowserTool(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
): boolean {
  return isWriteLikeToolSpec(def, args);
}

/** 判定需由外层托管写屏障的无 ActionScope 写/副作用工具（唯一真源：toolSpec.ts）。 */
export function isNonScopeWriteTool(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
): boolean {
  return isNonScopeWriteToolSpec(def, args);
}

export interface WriteBarrierHandle {
  readonly id: string;
  addPage(page: Page, pageId?: string): void;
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
  readonly id: string;
  readonly sessionId: string;
  readonly pages: Set<Page>;
  readonly pageIds: Set<string>;
  aborted: boolean;
  settled: boolean;
  dialogHeld: boolean;
  dispatched: boolean;
  readonly onSettledCbs: Array<() => void>;
}

export class SessionGate {
  private readonly runner = new TaskRunner();
  private barrierSeq = 0;
  /** 代次有意保留到进程结束：防止 sessionId 复用时旧动作撞回 epoch 0（单条仅数字）。 */
  private readonly epochs = new Map<string, number>();
  private readonly aborts = new Map<string, Set<AbortController>>();
  private readonly phases = new Set<ActionPhase>();
  private readonly writes = new Set<WriteBarrier>();
  private readonly writeById = new Map<string, WriteBarrier>();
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

  private runnerHook(execution?: ExecutionContext) {
    if (!execution) return undefined;
    return {
      get actionSettled(): boolean | undefined {
        return execution.actionSettled;
      },
      get secretContextId(): string | undefined {
        return execution.secretContextId;
      },
      get holdsSecretContextWrite(): boolean | undefined {
        return execution.holdsSecretContextWrite;
      },
      onRunningAbort: () => {
        if (execution.barrier) this.markCallAborted(execution);
      },
    };
  }

  /** 获取指定秘密上下文的排他写锁（写者优先：先排空同上下文全部在途读者并阻止新读者进入）。 */
  acquireSecretContextWrite(secretContextId: string, signal?: AbortSignal): Promise<() => void> {
    return this.runner.acquireSecretContextWrite(secretContextId, signal);
  }

  /** 宿主级排他锁（用于宿主模式切换 syncHost，与全部会话任务互斥）。 */
  runHostExclusive<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    return this.runner.runHostExclusive(fn, signal, this.runnerHook(execution));
  }

  /** 会话级排他锁（兼容旧 `withLock` 调用，委托至 `TaskRunner.runSessionExclusive`）。 */
  withLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    return this.runSessionExclusive(sessionId, fn, signal, execution);
  }

  /** 会话级写排他锁（写者优先）。 */
  runSessionExclusive<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    return this.runner.runSessionExclusive(sessionId, fn, signal, this.runnerHook(execution));
  }

  /** 会话级只读锁（与同会话读/页级任务并发，与会话排他写互斥）。 */
  runSessionRead<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    return this.runner.runSessionRead(sessionId, fn, signal, this.runnerHook(execution));
  }

  /** 页级并发通道：先取会话读锁，再解析最新 `pageKey` 入该页 FIFO 队列。 */
  runOnPage<T>(
    sessionId: string,
    resolvePageKey: () => string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    return this.runner.runOnPage(sessionId, resolvePageKey, fn, signal, this.runnerHook(execution));
  }

  /** `handle_dialog` 救援通道：绕过排队写者与页队列立即执行 Phase 1，返回后即释锁。 */
  runDialogRescue<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    return this.runner.runDialogRescue(sessionId, fn, signal, this.runnerHook(execution));
  }

  /** 显式 `pageId` 预解析通道：`handle_dialog` 走救援通道防死锁，其余走页级通道。 */
  runPrepareTarget<T>(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: ExecutionContext,
  ): Promise<T> {
    if (toolName === "handle_dialog") {
      return this.runDialogRescue(sessionId, fn, signal, execution);
    }
    return this.runOnPage(
      sessionId,
      () => (typeof args.pageId === "string" && args.pageId.trim()) || "__default__",
      fn,
      signal,
      execution,
    );
  }

  /** 公开只读查询：当前存在活跃/排队锁的会话 ID 列表。 */
  activeSessionIds(): string[] {
    return this.runner.activeSessionIds();
  }

  /** 清场用只读查询：包含已 clearSession 但仍有在途槽位的全部会话 ID。 */
  inFlightSessionIds(): string[] {
    return this.runner.inFlightSessionIds();
  }

  /** 公开只读查询：指定会话当前是否持锁或排队。 */
  hasSessionLock(sessionId: string): boolean {
    return this.runner.hasSessionLock(sessionId);
  }

  /** 公开只读查询：指定会话当前是否存在排队的会话级写者（如挂起的 `select_page`）。 */
  hasPendingSessionWriter(sessionId: string): boolean {
    return this.runner.hasPendingSessionWriter(sessionId);
  }

  /** 公开只读查询：当前持锁或排队的会话数。 */
  sessionLockCount(): number {
    return this.runner.sessionLockCount();
  }

  /** 等待指定会话全部锁排空归零。 */
  waitForSessionIdle(sessionId: string): Promise<void> {
    return this.runner.waitForSessionIdle(sessionId);
  }

  abortError(): Error {
    return actionAbortedError();
  }

  private readonly handleOfBarrier = new WeakMap<WriteBarrier, WriteBarrierHandle>();

  /** 统一写屏障入口（`trackWrite` 与 `trackPageBarrier` 共用单一表）。 */
  beginBarrier(sessionId: string, page: Page, pageId?: string): WriteBarrierHandle {
    const id = `barrier-${++this.barrierSeq}`;
    const pageIds = new Set<string>();
    if (pageId) pageIds.add(pageId);
    const barrier: WriteBarrier = {
      id,
      sessionId,
      pages: new Set([page]),
      pageIds,
      aborted: false,
      settled: false,
      dialogHeld: false,
      dispatched: false,
      onSettledCbs: [],
    };
    this.writes.add(barrier);
    this.writeById.set(id, barrier);
    const handle: WriteBarrierHandle = {
      id,
      addPage: (p, pid) => {
        if (!barrier.settled) {
          barrier.pages.add(p);
          if (pid) barrier.pageIds.add(pid);
        }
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
        this.writeById.delete(id);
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

  /** 托管无 ActionScope 的页面级写操作，确保 finally 必然置 `execution.actionSettled = true` 并 settle 屏障。 */
  async withManagedBarrier<T>(
    sessionId: string,
    page: Page,
    fn: (barrier: WriteBarrierHandle) => Promise<T>,
    execution?: ExecutionContext,
    pageId?: string,
  ): Promise<T> {
    const barrier = this.beginBarrier(sessionId, page, pageId);
    this.setBarrierManagedActive(barrier, true);
    try {
      return await fn(barrier);
    } finally {
      this.setBarrierManagedActive(barrier, false);
      if (execution) execution.actionSettled = true;
      barrier.settle();
    }
  }

  private readonly managedActiveBarriers = new WeakSet<WriteBarrierHandle>();

  private setBarrierManagedActive(handle: WriteBarrierHandle, active: boolean): void {
    if (active) this.managedActiveBarriers.add(handle);
    else this.managedActiveBarriers.delete(handle);
  }

  /** 登记一个真实动作；abort 只标记屏障，actionSettled 才摘除它。 */
  trackWrite(
    sessionId: string,
    scope: ActionScope,
    execution?: ExecutionContext,
    pageId?: string,
  ): WriteBarrierHandle {
    const existing = this.writeByScope.get(scope);
    if (existing) return existing;
    const handle = this.beginBarrier(sessionId, scope.activePage, pageId);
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

  /** popup 同步归属（契约 879）：已知 barrierId 精准挂载；歧义时仅在 `broadcastIfUnknown !== false` 时广播。 */
  trackPage(
    sessionId: string,
    page: Page,
    pageId?: string,
    barrierId?: string,
    opts?: { broadcastIfUnknown?: boolean },
  ): void {
    if (barrierId) {
      const target = this.writeById.get(barrierId);
      if (target && target.sessionId === sessionId && !target.settled) {
        target.pages.add(page);
        if (pageId) target.pageIds.add(pageId);
        return;
      }
    }
    if (opts?.broadcastIfUnknown === false) return;
    for (const barrier of this.writes) {
      if (barrier.sessionId === sessionId && !barrier.settled) {
        barrier.pages.add(page);
        if (pageId) barrier.pageIds.add(pageId);
      }
    }
  }

  /** 查询指定 `ActionScope` 绑定的写屏障 ID。 */
  barrierIdForScope(scope: ActionScope | undefined): string | undefined {
    return scope ? this.writeByScope.get(scope)?.id : undefined;
  }

  /** 查询指定页面当前归属的未 settle 写屏障 ID（优先最新未 abort 屏障，供 dialog 登记 owningBarrierId）。 */
  barrierIdForPage(sessionId: string, page: Page): string | undefined {
    let fallback: string | undefined;
    let best: string | undefined;
    for (const barrier of this.writes) {
      if (barrier.sessionId !== sessionId || barrier.settled || !barrier.pages.has(page)) continue;
      fallback = barrier.id;
      if (!barrier.aborted) best = barrier.id;
    }
    return best ?? fallback;
  }

  /** 无 ActionScope 的页面级写屏障（new_page 无旧页时）：finish 在真实页面操作收尾后调用。 */
  trackPageBarrier(
    sessionId: string,
    page: Page,
    execution?: ExecutionContext,
    pageId?: string,
  ): () => void {
    const handle = this.beginBarrier(sessionId, page, pageId);
    handle.markDispatched();
    if (execution && !execution.barrier) execution.barrier = handle;
    return () => handle.settle();
  }

  /** 已 abort 但底层未终态时，同页/同会话写调用必须明确失败；纯元信息只读工具与 handle_dialog 放行以免死锁。
   *  传入 canonical `pageId` 时，他页的已 abort 屏障不阻断本页并行执行（aborted A 页与并发 B 页）。
   *  向后兼容签名：支持旧 1/2 参调用，新参 args / pageId 后置。 */
  assertWriteAllowed(
    sessionId: string,
    toolName?: string,
    args?: Record<string, unknown>,
    pageId?: string,
  ): void {
    if (toolName && (isMetadataReadExemptTool(toolName, args) || toolName === "handle_dialog")) return;
    for (const barrier of this.writes) {
      if (
        barrier.sessionId === sessionId &&
        barrier.aborted &&
        !barrier.settled
      ) {
        if (pageId && barrier.pageIds.size > 0 && !barrier.pageIds.has(pageId)) {
          continue;
        }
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

  /** 等待指定写屏障真实 settle（有上限，默认 400ms；供 handle_dialog Phase 2 等 owningBarrierId）。 */
  async awaitBarrierSettled(barrierId: string | undefined, capMs = 400): Promise<void> {
    if (!barrierId) return;
    const barrier = this.writeById.get(barrierId);
    if (!barrier || barrier.settled) return;
    const handle = this.handleOfBarrier.get(barrier);
    if (!handle) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, capMs);
      handle.onSettled(finish);
    });
  }

  /** 仅等待指定页面关联的未 settle 写屏障收敛（替代全会话等待，避免被他页慢动作拖慢）。 */
  async awaitPageSettled(sessionId: string, page: Page, capMs = 400): Promise<void> {
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      let hasUnsettled = false;
      for (const barrier of this.writes) {
        if (barrier.sessionId !== sessionId || barrier.settled || !barrier.pages.has(page)) continue;
        if (!barrier.aborted && this.isActiveManagedBarrier(barrier)) continue;
        hasUnsettled = true;
        break;
      }
      if (!hasUnsettled) return;
      await new Promise((r) => setTimeout(r, 15));
    }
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
    this.runner.clearSession(sessionId);
    this.aborts.delete(sessionId);
    for (const phase of this.phases) {
      if (phase.sessionId === sessionId) this.finishPhase(phase);
    }
  }

  /** stop 清场同理：不能把仍在执行的底层动作伪装成已取消。 */
  clearAll(): void {
    this.runner.clearAll();
    this.aborts.clear();
    for (const phase of this.phases) this.finishPhase(phase);
  }
}
