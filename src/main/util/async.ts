/**
 * async — 主进程通用异步小工具（全仓唯一实现）。
 *
 * `sleep` 此前在多个模块各写一遍一行实现（browser ×3、computer、remote 等），
 * `withTimeout` 只有 browser 一份。抽出的动机不是省那一行，而是「等待 / 超时口径」
 * 应当只有一处可改 —— 例如将来要统一改成 `.unref()` 不拖住进程退出，或注入可控时钟
 * 供单测快进。
 */

/** 若信号已中止则抛出其 reason（缺省 AbortError）。
 *
 *  可选入参的形态（而非原生 `signal?.throwIfAborted()`）是为了让调用点保持
 *  `throwIfAborted(signal)` 一行、语义单一：已中止 → 抛 `signal.reason`，
 *  否则静默返回。主进程投递链路（引擎启动/落库/mark/下发前）共用此实现。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

/** 等待 ms 毫秒后 resolve；传入 signal 时，中途 abort 会**立刻 resolve**（供轮询循环尽快复核）。 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 给 promise 加硬预算。只用于「卡住也不会取消」的探测路径：超时后调用方先
 * 收口（锁 / acting / HTTP 响应都能结束），被放弃的原任务由自身 finally 或
 * 错误路径兜底，不得再向调用方写入结果。
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * 给 promise 加硬性 deadline。超时**先调 `onTimeout`**（允许副作用，如 `host.stop()`），
 * 再以其返回的 Error 拒绝；promise 先 settle 则清定时器并**原样透传**（不包装拒绝值）。
 *
 * 与 `withTimeout` 的分工：前者收「现成文案」、拒绝值统一归一成 Error，用于探测类路径；
 * 它做不到的是「超时那一刻才决定文案并先收口」—— 引擎启动链路要在超时瞬间杀宿主
 * 进程（`this.host.stop()`）再给可行动错误，故单列这一支。两个函数都只负责「拒绝」，
 * 被放弃的原任务仍由自身 finally / 错误路径兜底（与 `withTimeout` 同一纪律）。
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
