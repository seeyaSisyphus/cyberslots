/**
 * 会话代次 / 串行锁 / 在途 abort / 真实写动作屏障（契约 448 叶子）。
 *
 * `ActionScope.run` 的 abort 只释放调用方；这里的页面屏障必须等 actionSettled，
 * 防止旧写动作仍在 CDP 中执行时，新写动作或其他会话认领同一 Page。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import type { ActionScope, ActionScopeOutcome } from "./actionScope";
import type { BuiltinTargetIdentity } from "./builtinTargetPlan";
import { actionAbortedError } from "./toolResult";

/** 单次 execute 的实例身份；outcome 与真实动作 settle 均不进入会话级暂存。 */
export interface ActionPhase {
  readonly write: boolean;
  readonly sessionId?: string;
  readonly epoch?: number;
  active?: boolean;
  outcome?: ActionScopeOutcome;
  actionScope?: ActionScope;
  actionSettled?: boolean;
  expectedInspectOrigin?: string;
  expectedBuiltinTarget?: BuiltinTargetIdentity;
  networkOriginFilter?: { expectedOrigin: string; whitelist?: readonly string[] };
}

export type ExecutionContext = ActionPhase;

interface WriteBarrier {
  readonly sessionId: string;
  readonly pages: Set<Page>;
  aborted: boolean;
  settled: boolean;
}

export class SessionGate {
  readonly locks = new Map<string, Promise<void>>();
  /** 代次有意保留到进程结束：防止 sessionId 复用时旧动作撞回 epoch 0（单条仅数字）。 */
  private readonly epochs = new Map<string, number>();
  private readonly aborts = new Map<string, Set<AbortController>>();
  private readonly phases = new Set<ActionPhase>();
  private readonly writes = new Set<WriteBarrier>();
  private readonly writeByScope = new WeakMap<ActionScope, WriteBarrier>();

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
    this.phases.delete(phase);
  }

  /** 递增会话代次 + 中止该会话全部在途 execute（含排队等待者）。 */
  abort(sessionId: string): void {
    this.epochs.set(sessionId, this.epochOf(sessionId) + 1);
    for (const barrier of this.writes) {
      if (barrier.sessionId === sessionId && !barrier.settled)
        barrier.aborted = true;
    }
    for (const ctl of this.aborts.get(sessionId) ?? []) ctl.abort();
  }

  /** 中止全部会话（stop 用）。 */
  abortAll(): void {
    for (const sessionId of [...this.aborts.keys()]) this.abort(sessionId);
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
    const work = prev.then(() => {
      if (signal?.aborted) throw this.abortError();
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
      if (!workFinished && !execution?.actionSettled)
        rejectOnAbort(this.abortError());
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

  /** 登记一个真实动作；abort 只标记屏障，actionSettled 才摘除它。 */
  trackWrite(sessionId: string, scope: ActionScope): void {
    if (this.writeByScope.has(scope)) return;
    const barrier: WriteBarrier = {
      sessionId,
      pages: new Set([scope.activePage]),
      aborted: scope.signal.aborted,
      settled: false,
    };
    const onAbort = (): void => {
      if (!scope.outcome.dialogOpen || scope.outcome.abortSource !== undefined) {
        barrier.aborted = true;
      }
    };
    this.writes.add(barrier);
    this.writeByScope.set(scope, barrier);
    scope.signal.addEventListener("abort", onAbort, { once: true });
    void scope.actionSettled.then(() => {
      barrier.settled = true;
      scope.signal.removeEventListener("abort", onAbort);
      this.writes.delete(barrier);
      this.writeByScope.delete(scope);
    });
  }

  /** popup 在动作内才被创建，加入同会话当前屏障，避免 release 后被抢先认领。 */
  trackPage(sessionId: string, page: Page): void {
    for (const barrier of this.writes) {
      if (barrier.sessionId === sessionId && !barrier.settled)
        barrier.pages.add(page);
    }
  }

  /** 无 ActionScope 的页面级写屏障（new_page 无旧页时）：finish 在真实页面操作
   *  收尾后调用；abort 只标记，不能让新回合提前接管同一页面。 */
  trackPageBarrier(sessionId: string, page: Page): () => void {
    const barrier: WriteBarrier = {
      sessionId,
      pages: new Set([page]),
      aborted: false,
      settled: false,
    };
    this.writes.add(barrier);
    return () => {
      if (barrier.settled) return;
      barrier.settled = true;
      this.writes.delete(barrier);
    };
  }

  /** 已 abort 但底层未终态时，同会话写调用必须明确失败，不得再次排队死等。 */
  assertWriteAllowed(sessionId: string): void {
    for (const barrier of this.writes) {
      if (
        barrier.sessionId === sessionId &&
        barrier.aborted &&
        !barrier.settled
      ) {
        throw new Error(
          L(
            "上一浏览器动作仍在收口，请待其真实终态后重试",
            "Previous browser action is still settling; wait for it to finish and retry",
          ),
        );
      }
    }
  }

  /** handle_dialog 解除弹窗后短等先前被弹窗阻塞的底层动作完成收口（有上限，不死等）。 */
  async awaitSessionSettled(sessionId: string, capMs = 400): Promise<void> {
    const deadline = Date.now() + capMs;
    while (Date.now() < deadline) {
      let hasUnsettled = false;
      for (const barrier of this.writes) {
        if (barrier.sessionId === sessionId && !barrier.settled) {
          hasUnsettled = true;
          break;
        }
      }
      if (!hasUnsettled) return;
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  /** exceptSessionId 用于 list：本活动页仍可见，其他会话的未终态页必须隐藏。 */
  isPageBlocked(page: Page, exceptSessionId?: string): boolean {
    for (const barrier of this.writes) {
      if (
        !barrier.settled &&
        barrier.pages.has(page) &&
        barrier.sessionId !== exceptSessionId
      )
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
