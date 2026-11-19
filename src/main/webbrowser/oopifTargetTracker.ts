/**
 * oopifTargetTracker —— 宿主层跨源 iframe (OOPIF) 子会话追踪器（严格遵守契约 209③）。
 *
 * 只纳管 `targetInfo.type === "iframe"` 的子目标，绝不向 BuiltinCdpBridge / Playwright
 * 暴露 worker / service_worker / shared_worker / other 目标（Playwright 侧对非 iframe
 * 子 target 无断言保护，漏进桥层会直接崩掉协议连接）。
 */

export interface OopifTargetRecord {
  sessionId: string;
  targetId: string;
  type: "iframe";
  url: string;
  title: string;
  browserContextId?: string;
}

export type OopifBridgeEvent =
  | { kind: "attached"; target: OopifTargetRecord }
  | { kind: "detached"; target: OopifTargetRecord }
  | { kind: "event"; targetSessionId: string; method: string; params: Record<string, unknown> };

export class OopifTargetTracker {
  private readonly byWc = new Map<number, Map<string, OopifTargetRecord>>();

  onAttached(wcId: number, params: Record<string, unknown>): OopifTargetRecord | undefined {
    const sid = typeof params.sessionId === "string" ? params.sessionId : "";
    const info = params.targetInfo as Record<string, unknown> | undefined;
    if (!sid || !info || info.type !== "iframe") return undefined;

    const targetId =
      typeof info.targetId === "string" && info.targetId ? info.targetId : sid;
    const rec: OopifTargetRecord = {
      sessionId: sid,
      targetId,
      type: "iframe",
      url: typeof info.url === "string" ? info.url : "",
      title: typeof info.title === "string" ? info.title : "",
      ...(typeof info.browserContextId === "string"
        ? { browserContextId: info.browserContextId }
        : {}),
    };
    let map = this.byWc.get(wcId);
    if (!map) {
      map = new Map();
      this.byWc.set(wcId, map);
    }
    map.set(sid, rec);
    return { ...rec };
  }

  onDetached(wcId: number, params: Record<string, unknown>): OopifTargetRecord | undefined {
    const map = this.byWc.get(wcId);
    if (!map) return undefined;
    const sid = typeof params.sessionId === "string" ? params.sessionId : "";
    let removed: OopifTargetRecord | undefined;
    if (sid && map.has(sid)) {
      removed = map.get(sid);
      map.delete(sid);
    } else if (typeof params.targetId === "string" && params.targetId) {
      for (const [k, rec] of map) {
        if (rec.targetId === params.targetId) {
          removed = rec;
          map.delete(k);
          break;
        }
      }
    }
    if (map.size === 0) this.byWc.delete(wcId);
    return removed ? { ...removed } : undefined;
  }

  onTargetInfoChanged(wcId: number, params: Record<string, unknown>): OopifTargetRecord | undefined {
    const map = this.byWc.get(wcId);
    const info = params.targetInfo as Record<string, unknown> | undefined;
    const targetId = typeof info?.targetId === "string" ? info.targetId : "";
    if (!map || !targetId || !info) return undefined;
    for (const [sid, rec] of map) {
      if (rec.targetId !== targetId) continue;
      const updated: OopifTargetRecord = {
        ...rec,
        ...(typeof info.url === "string" ? { url: info.url } : {}),
        ...(typeof info.title === "string" ? { title: info.title } : {}),
      };
      map.set(sid, updated);
      return { ...updated };
    }
    return undefined;
  }

  hasSession(wcId: number, sessionId: string): boolean {
    if (!sessionId) return false;
    return this.byWc.get(wcId)?.has(sessionId) === true;
  }

  list(wcId: number): OopifTargetRecord[] {
    const map = this.byWc.get(wcId);
    if (!map || map.size === 0) return [];
    return [...map.values()].map((r) => ({ ...r }));
  }

  clear(wcId: number): void {
    this.byWc.delete(wcId);
  }
}
