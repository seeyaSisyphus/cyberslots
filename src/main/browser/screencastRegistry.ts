/** 每会话 screencast 生命周期：start/stop/retarget 串行，旧句柄不得误删新 cast。 */

import type { Page } from "playwright-core";
import type { CaptureOrigin } from "../util/captureSurfacePolicy";
import type { BrowserScreencast } from "./browserScreencast";

/** 状态归一处：cast 映射与 transition 队列不进入 BrowserService 热文件。 */
export class ScreencastRegistry {
  readonly casts = new Map<string, BrowserScreencast>();
  private readonly transitions = new Map<string, Promise<void>>();

  async transition<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.transitions.get(sessionId) ?? Promise.resolve();
    const work = previous.then(fn, fn);
    const tail = work.then(
      () => undefined,
      () => undefined,
    );
    this.transitions.set(sessionId, tail);
    try {
      return await work;
    } finally {
      if (this.transitions.get(sessionId) === tail)
        this.transitions.delete(sessionId);
    }
  }

  /** 仅可在 transition 内调用：停当前 cast 并等待其真正停止。 */
  async stopCurrent(sessionId: string): Promise<void> {
    const cast = this.casts.get(sessionId);
    if (!cast) return;
    this.casts.delete(sessionId);
    await cast.stop();
  }

  /** 外部 stop；transition 内的失败清理只能调 stopCurrent，禁止重入本方法。 */
  async stop(sessionId: string, expected?: BrowserScreencast): Promise<void> {
    await this.transition(sessionId, async () => {
      const current = this.casts.get(sessionId);
      const cast = expected ?? current;
      if (!cast) return;
      if (current === cast) this.casts.delete(sessionId);
      await cast.stop();
    });
  }

  /** 会话活动页切换时串行热迁移远程观测 cast（无观测者时 O(1) 早退）。 */
  async retarget(sessionId: string, page: Page, origin?: CaptureOrigin): Promise<void> {
    if (!this.casts.has(sessionId)) return;
    await this.transition(sessionId, async () => {
      const current = this.casts.get(sessionId);
      if (!current || typeof current.retarget !== "function") return;
      await current.retarget(page, origin).catch(() => undefined);
    });
  }

  /** 触控输入后触发即时补帧。 */
  nudge(sessionId: string): void {
    const current = this.casts.get(sessionId);
    if (current && typeof current.nudge === "function") current.nudge();
  }

  /** 工具活动通知（cast 停流探针触发源）。 */
  notifyActivity(sessionId: string): void {
    const current = this.casts.get(sessionId);
    if (current && typeof current.notifyActivity === "function") current.notifyActivity();
  }
}
