/**
 * executionContextCache —— 宿主层维护每个 webContents 的活 Runtime 执行上下文列表。
 *
 * 解决 `BuiltinCdpBridge` 每次新连 `Runtime.enable` 前先发 `Runtime.disable` 把页面在途
 * promise / 隔离上下文全清掉的问题：缓存非空时可直接按现存上下文合成 `Runtime.executionContextCreated`
 * 重放事件，只在缓存为空时才回落 disable/enable。
 */

export interface CachedExecutionContext {
  id: number;
  origin: string;
  name: string;
  uniqueId?: string;
  auxData?: Record<string, unknown>;
}

const MAX_CONTEXTS_PER_WC = 128;

export class ExecutionContextCache {
  private readonly byWc = new Map<string, Map<number, CachedExecutionContext>>();

  private bucketKey(wcId: number, targetSessionId?: string): string {
    return targetSessionId ? `${wcId}:${targetSessionId}` : `${wcId}`;
  }

  onDebuggerMessage(
    wcId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): void {
    const key = this.bucketKey(wcId, targetSessionId);
    if (method === "Runtime.executionContextCreated") {
      const raw = params.context as Record<string, unknown> | undefined;
      if (!raw || typeof raw.id !== "number" || !Number.isFinite(raw.id)) return;
      let map = this.byWc.get(key);
      if (!map) {
        map = new Map();
        this.byWc.set(key, map);
      }
      const entry: CachedExecutionContext = {
        id: raw.id,
        origin: typeof raw.origin === "string" ? raw.origin : "",
        name: typeof raw.name === "string" ? raw.name : "",
        ...(typeof raw.uniqueId === "string" ? { uniqueId: raw.uniqueId } : {}),
        ...(raw.auxData && typeof raw.auxData === "object" && !Array.isArray(raw.auxData)
          ? { auxData: raw.auxData as Record<string, unknown> }
          : {}),
      };
      map.set(entry.id, entry);
      while (map.size > MAX_CONTEXTS_PER_WC) {
        const oldest = map.keys().next().value as number | undefined;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      return;
    }

    if (method === "Runtime.executionContextDestroyed") {
      const map = this.byWc.get(key);
      if (!map) return;
      const id = params.executionContextId;
      if (typeof id === "number") {
        map.delete(id);
      }
      const uid = params.executionContextUniqueId;
      if (typeof uid === "string") {
        for (const [k, ctx] of map) {
          if (ctx.uniqueId === uid) map.delete(k);
        }
      }
      if (map.size === 0) this.byWc.delete(key);
      return;
    }

    if (method === "Runtime.executionContextsCleared") {
      this.byWc.delete(key);
    }
  }

  list(wcId: number, targetSessionId?: string): CachedExecutionContext[] {
    const map = this.byWc.get(this.bucketKey(wcId, targetSessionId));
    if (!map || map.size === 0) return [];
    return [...map.values()]
      .sort((a, b) => a.id - b.id)
      .map((ctx) => ({
        ...ctx,
        ...(ctx.auxData ? { auxData: { ...ctx.auxData } } : {}),
      }));
  }

  clear(wcId: number, targetSessionId?: string): void {
    if (targetSessionId) {
      this.byWc.delete(this.bucketKey(wcId, targetSessionId));
      return;
    }
    this.byWc.delete(`${wcId}`);
    const prefix = `${wcId}:`;
    for (const key of [...this.byWc.keys()]) {
      if (key.startsWith(prefix)) this.byWc.delete(key);
    }
  }
}
