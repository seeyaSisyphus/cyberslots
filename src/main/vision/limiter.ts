/**
 * limiter — 轻量信号量：视觉转写全局并发上限（跨会话共享）。
 *  max 运行时可变（跟随设置）：run() 读取当前值，并发超限的任务排队等待。
 */

export class Limiter {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(public max: number) {}

  /** 受控执行：并发未达上限立即执行；超限排队（FIFO）。 */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const max = this.max;
    if (max <= 0) return fn();
    if (this.active < max) {
      this.active++;
      return this.runGuarded(fn);
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push(() => {
        this.active++;
        this.runGuarded(fn).then(resolve, reject);
      });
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
