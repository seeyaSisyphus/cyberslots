/**
 * dshRoute — dsh 宿主 ws 帧的**会话路由**（运行期 wire 采集用）。
 *
 * dsh 的宿主是**单连接多逻辑流**（`$events` + 每个会话/子代理一条 follow 流），
 * 一帧里通常带走 `sessionId`（会话流/事件瀑布），子代理流带 `childId` 但其帧内仍有
 * 父会话 id。采集器是**按会话**存的，所以必须：
 *   1. 从帧里挖出 sessionId（任意深度，键名 `sessionId` / `session_id`）；
 *   2. 只投给对应会话的采集器；
 *   3. **挖不到就丢弃** —— 宁可少记一帧，也绝不把 A 会话的帧塞进 B 会话的导出包。
 */
import type { WireDirection } from './recorder';
import type { RuntimeWireRecorder } from './recorder';

const MAX_DEPTH = 8;
const SESSION_KEYS = new Set(['sessionId', 'session_id']);

/** 从任意帧里挖第一个字符串 sessionId（DFS，深度有界）。 */
export function extractWireSessionId(payload: unknown, depth = 0): string | undefined {
  if (depth > MAX_DEPTH || payload === null || typeof payload !== 'object') return undefined;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractWireSessionId(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (SESSION_KEYS.has(key) && typeof value === 'string' && value.length > 0) return value;
  }
  for (const value of Object.values(record)) {
    const found = extractWireSessionId(value, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 按会话路由一帧：挖不到会话 id 或没有该会话采集器 → 丢弃（返回 false）。 */
export function routeWireFrameBySession(
  recorders: ReadonlyMap<string, RuntimeWireRecorder>,
  direction: WireDirection,
  payload: unknown,
): boolean {
  const sessionId = extractWireSessionId(payload);
  if (sessionId === undefined) return false;
  const recorder = recorders.get(sessionId);
  if (recorder === undefined) return false;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  try {
    recorder.record('ws', direction, payload as Record<string, unknown>);
    return true;
  } catch {
    return false;
  }
}
