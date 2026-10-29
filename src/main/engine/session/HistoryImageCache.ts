/**
 * SharedHistoryImageCache — 历史图片转写的会话级缓存与在途去重。
 *
 * 状态所有权独立：SessionManager 只提供实际转写函数。每个会话的在途批次串行，
 * 交叠路径在前一批完成后复查，避免重复消费视觉配额；删除用代际阻止旧任务复活。
 */
import type { HistoryImageOutcome } from '../visionBridge';

const MAX_SESSION_ENTRIES = 32;

export class SharedHistoryImageCache {
  private readonly cache = new Map<string, Map<string, HistoryImageOutcome>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();

  async resolve(
    sessionId: string,
    paths: readonly string[],
    transcribe: (missing: string[]) => Promise<Map<string, HistoryImageOutcome>>,
  ): Promise<Map<string, HistoryImageOutcome>> {
    const generation = this.generations.get(sessionId) ?? 0;
    let cached = this.cache.get(sessionId);
    if (cached) this.cache.delete(sessionId);
    else cached = new Map();
    this.cache.set(sessionId, cached);

    // 同会话只让一批在途任务先完成。若另一调用带着不同/更大的路径集合到来，
    // 它在等待后进入下一轮，只补仍缺失的路径；交叠部分不会重复转写。
    for (;;) {
      const missing = paths.filter((path) => !cached!.has(path));
      if (!missing.length) break;
      let task = this.inflight.get(sessionId);
      if (!task) {
        task = (async () => {
          const fresh = await transcribe(missing);
          for (const [path, outcome] of fresh) cached!.set(path, outcome);
        })();
        this.inflight.set(sessionId, task);
      }
      try {
        await task;
      } finally {
        if (this.inflight.get(sessionId) === task) this.inflight.delete(sessionId);
      }
    }

    if ((this.generations.get(sessionId) ?? 0) === generation) {
      const current = this.cache.get(sessionId);
      if (current && current !== cached) {
        // 淘汰后已有新 map：合并而非覆盖，且绝不再挤掉另一个会话。
        for (const [path, outcome] of cached) if (!current.has(path)) current.set(path, outcome);
        cached = current;
      } else if (!current) {
        if (this.cache.size >= MAX_SESSION_ENTRIES) {
          const oldest = this.cache.keys().next().value;
          if (oldest) this.cache.delete(oldest);
        }
        this.cache.set(sessionId, cached);
      } else {
        // 真 LRU：命中刷新最近使用顺序。
        this.cache.delete(sessionId);
        this.cache.set(sessionId, cached);
      }
    }

    const out = new Map<string, HistoryImageOutcome>();
    for (const path of paths) {
      const outcome = cached.get(path);
      if (outcome) out.set(path, outcome);
    }
    return out;
  }

  delete(sessionId: string): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
    this.cache.delete(sessionId);
  }
}
