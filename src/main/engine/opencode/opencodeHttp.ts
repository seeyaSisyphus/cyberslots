/**
 * opencode HTTP 客户端 — 共享 undici Agent。
 *
 * 根因（2026-08-12 日志实证）：Node 全局 fetch 底层是 undici，其默认
 * `headersTimeout` / `bodyTimeout` 均为 300e3（5 分钟）。opencode 的
 * POST /message 是「挂到回合结束」的长连接 —— 回合超过 5 分钟时，undici 的
 * 计时器会在连接仍存活、只是尚未收到响应头的情况下把它掐断，报
 * HeadersTimeoutError。当天 80 条「发送失败: fetch failed ← Headers Timeout
 * Error」全是这类；无一例 socket hang up / ECONNRESET，证明根因是计时器超时
 * 而非网关重置连接（连接本身是好的）。
 *
 * 对策：显式构造 Agent 把 headers/body 两个超时置 0（undici 语义：0 = 不设置
 * 超时定时器，即完全禁用），让长回合不被网络层硬超时误杀。真僵死由本应用的
 * 回合活性体系兜底（turnWatchdog 默认 30 分钟无 SSE 事件中断、SSE stall 看门狗、
 * host.onExit）。
 *
 * 保留 connectTimeout（10s，短）—— 本地 server 连不上应快速失败；
 * 只有响应阶段的 headers/body 超时不设上限。
 *
 * 测试注意：这里调用全局 fetch 并以 dispatcher 注入 Agent，而非直接 import
 * undici 的 fetch —— 既有单测用 vi.stubGlobal('fetch', …) 拦截依赖仍生效；
 * 测试桩返回的假 Response 不受 Agent 影响。
 *
 * 类型注意：dispatcher 属性不在 @types/node 的 RequestInit 上，且 undici 包自
 * 带类型与 @types/node 内嵌的 undici-types 存在结构差异 —— 这里把 Agent 当作
 * `unknown` 透传，避免两套类型撞车；运行时由 undici fetch 消费。
 */

import { Agent } from 'undici';

// 类型上降级为 unknown：仅作 fetch 的 dispatcher 透传，不经 TS 校验。
export const OPENCODE_AGENT: unknown = new Agent({
  // 0 = 禁用（undici 语义：delay 为 0 不设置超时定时器）。
  headersTimeout: 0,
  bodyTimeout: 0,
  // 连接阶段保留短超时：本地 server 连不上应快速失败，而非无限重试。
  connectTimeout: 10_000,
});

/** 携带共享 Agent 的 fetch：除 dispatcher 注入外与原 fetch 调用形态一致。 */
export function opencodeFetch(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...(init ?? {}), dispatcher: OPENCODE_AGENT } as RequestInit) as Promise<Response>;
}


/**
 * 控制类短请求（health / /config/providers 等）的有限超时封装——原生 fetch 无
 * 默认超时，server 失联挂起时调用方永久阻塞、UI 持续转圈。
 * opencode 的长连接请求（POST /message / command、/event SSE）不走这里，
 * 仍走 opencodeFetch（headers/body 超时 = 0），避免长回合被网络层误杀。
 *
 * 实现：AbortController + setTimeout 到点 abort（抛出 'TimeoutError' DOMException）；
 * Agent 的 headersTimeout=0 不受影响，只有外部信号主动掐断。
 */
export async function opencodeFetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await opencodeFetch(url, { ...(init ?? {}), signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 与 `opencodeFetchWithTimeout` 同源，但**超时覆盖到 body 读取完成**。
 *
 * 为什么需要单独一个：`fetch` 在收到响应头就 resolve，原封装随即 clearTimeout；
 * 若 server 发头后挂起 body，`res.text()` 会无限等待（Agent 的 bodyTimeout=0）。
 * 目录/插件探测必须对「头 + body」整体限时，否则 settle deadline 形同虚设。
 */
export async function opencodeFetchWithTimeoutBody(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<{ res: Response; text: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await opencodeFetch(url, { ...(init ?? {}), signal: ac.signal });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(timer);
  }
}
