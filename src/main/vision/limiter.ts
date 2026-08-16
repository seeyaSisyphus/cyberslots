/**
 * limiter — 轻量信号量：视觉转写全局并发上限（跨会话共享）。
 *  max 运行时可变（跟随设置）：run() 读取当前值，并发超限的任务排队等待。
 */

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

export class Limiter {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(public max: number) {}

  /** 受控执行：并发未达上限立即执行；超限排队（FIFO）。
   *  可选 signal 已中止时立即 reject；排队等待期间中止则移出队列，
   *  不占并发槽、不执行任务（视觉转写点「停止」无需等前面的请求让路）。 */
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const max = this.max;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (max <= 0) return this.runGuarded(fn);
    if (this.active < max) {
      this.active++;
      return this.runGuarded(fn);
    }
    return new Promise<T>((resolve, reject) => {
      const item = (): void => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          reject(abortReason(signal));
          return;
        }
        this.active++;
        this.runGuarded(fn).then(resolve, reject);
      };
      const onAbort = (): void => {
        const idx = this.queue.indexOf(item);
        if (idx < 0) return;
        this.queue.splice(idx, 1);
        signal?.removeEventListener('abort', onAbort);
        reject(abortReason(signal!));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(item);
    });
  }

  private async runGuarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.active--;
  }

  /** 在途任务数（执行中 + 排队），调试/日志用。 */
  get pending(): number {
    return this.active + this.queue.length;
  }
}
