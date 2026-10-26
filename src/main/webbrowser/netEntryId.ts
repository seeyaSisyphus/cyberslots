/**
 * 网络条目 id 的复合键编解码（从 `WebBrowserService` 迁出的叶子模块，契约 209②/§5.7）。
 *
 * 为什么需要复合键：子 target（OOPIF / Worker）的 CDP `requestId` **只在各自 session 内唯一**
 * （页面上两个 target 的 requestId 都可能是 "1234.5"），跨 session 混用会撞条目。故条目 id
 * 采用 `${sessionId}:${requestId}`；sessionId 是 CDP 侧的不透明串，不含 ':'，`indexOf(':')`
 * 反解安全。
 *
 * 两条反解口径**刻意不同**（不要合并）：
 *  - `splitNetEntryId(id, sessions)` 用于「事件刚到、条目还没建」的路径：只有前缀在
 *    `netSessions` 里登记过才认，否则整串当 requestId（防陈旧条目 / 异常形状被切错）。
 *  - `cdpRefOf(entry)` 用于「条目已在缓冲里」的异步取体路径：按**条目自身** `sessionId`
 *    路由，不依赖可变的 `netSessions` —— detach 会清空登记，而条目可能还在缓冲里，
 *    此时再查 map 会把复合 id 当裸 id 发给页面会话（"No resource with given identifier"）。
 */

export interface NetEntryRef {
  requestId: string;
  sessionId?: string;
}

/** 条目 id 编码：页面会话用裸 requestId；子 target 加 sessionId 前缀。 */
export const netEntryId = (sessionId: string | undefined, requestId: string): string =>
  sessionId ? `${sessionId}:${requestId}` : requestId;

/** 复合 id 反解（CDP 调用要回原始 requestId + sessionId）。netSessions 里没有的前缀视为
 *  请求 id 自身（防陈旧条目/异常形状被切错）。 */
export function splitNetEntryId(id: string, sessions: ReadonlyMap<string, string>): NetEntryRef {
  const i = id.indexOf(':');
  if (i < 0) return { requestId: id };
  const sid = id.slice(0, i);
  return sessions.has(sid) ? { requestId: id.slice(i + 1), sessionId: sid } : { requestId: id };
}

/** 子 target 条目的归属标注（面板据此把 OOPIF/Worker 的请求与页面请求区分开）。 */
export function entryScope(
  netSessions: ReadonlyMap<string, string>,
  id: string,
): { sessionId?: string; targetKind?: string } {
  const { sessionId } = splitNetEntryId(id, netSessions);
  return sessionId ? { sessionId, targetKind: netSessions.get(sessionId) } : {};
}

/** 缓冲条目的 CDP 调用引用：**只认条目自身的 sessionId**，与 `netSessions` 的当前状态无关。
 *  条目 id 与 sessionId 不自洽（前缀缺失/被改写）时保留原 id，避免切掉有效字符。 */
export function cdpRefOf(entry: { id: string; sessionId?: string }): NetEntryRef {
  const sid = entry.sessionId;
  if (!sid) return { requestId: entry.id };
  const prefix = `${sid}:`;
  return {
    requestId: entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id,
    sessionId: sid,
  };
}
