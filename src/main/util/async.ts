/**
 * async — 主进程通用异步小工具（全仓唯一实现）。
 *
 * `sleep` 此前在 6 个模块各写一遍一行实现（browser ×3、computer、remote、vision），
 * `withTimeout` 只有 browser 一份。抽出的动机不是省那一行，而是「等待 / 超时口径」
 * 应当只有一处可改 —— 例如将来要统一改成 `.unref()` 不拖住进程退出，或注入可控时钟
 * 供单测快进。
 */

/** 等待 ms 毫秒后 resolve。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
