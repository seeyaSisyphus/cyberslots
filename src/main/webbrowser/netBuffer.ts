/**
 * 网络缓冲淘汰策略（纯逻辑，便于单测）：**条目数上限 + 正文总预算**双约束。
 *
 * 为什么是两个而不是一个：条目上限保证「列表装得下一次页面加载 + 一轮轮询」（旧的 100 条
 * 太小，150 并发就只剩最后 100），但单条正文可达 64KB，1000 × 64KB = 64MB 会把常驻内存
 * 吃穿 —— 所以正文单独设预算，超预算时**只丢正文、条目保留**：
 * 用户要的是「看得见确实发过这条请求」（URL/状态/头都还在，重发一次即可），
 * 而请求从列表里消失意味着永远查不到（这正是旧实现的问题）。
 *
 * **记账口径**：`netBodyBytes` 是**真实 UTF-8 字节数**（`Buffer.byteLength`），不是
 * UTF-16 码元数 —— 中文 3 字节/字、emoji 4 字节/码点，按 `.length` 记账会让 8MB
 * 预算实际装进 24~32MB 正文。
 */

import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { cutText, cutTail } from '../../shared/text';
import { redactTextUrls } from '../util/urlRedact';

/** 网络条目上限（原 100 条）。 */
export const NET_LOG_CAP = 1000;
/** 网络正文（响应体 / WS 帧 / SSE 事件）总预算。 */
export const NET_BODY_BUDGET = 8 * 1024 * 1024;
/** 单条请求体（postData）保留上限：只是展示/排障用，不占正文预算。 */
export const POST_DATA_MAX = 8192;

export interface NetBudgetEntry {
  id: string;
  body?: string;
  bodyTruncated?: boolean;
}

/**
 * 正文记账口径：**真实 UTF-8 字节数**（`Buffer.byteLength`），不是 UTF-16 码元数。
 *
 * 为什么不能用 `.length`：预算是内存预算，`'中'.length === 1` 实际占 3 字节、
 * emoji（代理对）`.length === 2` 实际占 4 字节 —— 按码元记账会让 8MB 预算实际
 * 装进 24~32MB 正文，长连接/大响应能把常驻内存顶穿。所有增加/扣减/滑出/清理
 * 路径都必须过这里，口径才能自洽。
 */
function bodyBytesOf(body: string | undefined): number {
  return body ? Buffer.byteLength(body, 'utf8') : 0;
}

/**
 * 追加流式正文（WS 帧 / SSE 事件等）：写入条目并返回**新的正文总量**。
 *
 * **流式追加都必须过这里**（服务侧 `appendStreamBody` 是唯一出口；整段正文如 XHR 响应体
 * 由 onNetFinished 写入，那条路必须先确认条目仍在缓冲里再记账）：记漏 → 预算永不触发、
 * 长连接可以把内存顶穿；记多 → 正文被误当成超预算而整批丢弃。单条上限 `maxLen` 之外的
 * 旧内容按窗口滑出，滑出量也要如实从总量里扣。
 */
export function appendBodyLine(
  e: NetBudgetEntry,
  line: string,
  prevTotal: number,
  maxLen: number,
): number {
  const prev = bodyBytesOf(e.body);
  const full = `${e.body ?? ''}${line}\n`;
  const truncated = full.length > maxLen;
  e.body = truncated ? cutTail(full, maxLen) : full;
  e.bodyTruncated = e.bodyTruncated || truncated;
  return Math.max(0, prevTotal - prev + bodyBytesOf(e.body));
}

/**
 * 异步取体回填（XHR/Fetch 响应体等）：**守卫内建** —— 只有仍确认条目还在缓冲里
 * （`stillBuffered`）才写入并返回新总量；否则原样返回、绝不改记账。
 *
 * 为什么守卫必须在函数里：`getResponseBody` 是 await 出来的，期间条目可能已被淘汰
 * （churn 超上限）或被清空（主帧导航 / 抽屉清空 / view 销毁 —— 「页面还在加载时用户点链接」
 * 是日常动作）。此时任何对总量的加减都作用在一份不存在的正文上：清空场景净虚增、
 * 淘汰场景双向漂移，且陈旧字节没有条目可扣 → 永久虚高 → 累计越过预算后该 tab
 * 所有后续正文都被误判超预算丢掉。把判断做成参数，调用方就没有"忘记检查"的机会。
 */
/** 先脱敏后截断：避免超长载荷截断闭合引号导致掩码正则被绕过（B2）。 */
export function redactAndCapText(text: string, maxLen: number): { text: string; truncated: boolean } {
  const masked = maskSensitiveInlineText(redactTextUrls(text, 'full'));
  const truncated = masked.length > maxLen || text.length > maxLen;
  return {
    text: masked.length > maxLen ? cutText(masked, maxLen) : masked,
    truncated,
  };
}

export function redactAndCapPostData(postData: string | undefined): string | undefined {
  if (typeof postData !== 'string') return undefined;
  return redactAndCapText(postData, POST_DATA_MAX).text;
}

export function applyResponseBody(
  e: NetBudgetEntry,
  text: string,
  prevTotal: number,
  maxLen: number,
  stillBuffered: boolean,
): number {
  if (!stillBuffered) return prevTotal;
  const prev = bodyBytesOf(e.body);
  const capped = redactAndCapText(text, maxLen);
  e.body = capped.text;
  e.bodyTruncated = capped.truncated;
  return Math.max(0, prevTotal - prev + bodyBytesOf(e.body));
}

/**
 * 清空单条响应正文并同步扣减正文总量 —— **重定向续跳等场景的唯一出口**。
 * 只清 `body` 不扣 `netBodyBytes` 会让预算永久虚高（旧正文没有条目可扣），
 * 之后该 tab 的后续正文会被持续误判超预算而丢弃（契约 209 / 审核 P1）。
 */
export function clearResponseBody(e: NetBudgetEntry, prevTotal: number): number {
  const prev = bodyBytesOf(e.body);
  e.body = undefined;
  e.bodyTruncated = undefined;
  return Math.max(0, prevTotal - prev);
}

/**
 * 异步取请求体回填（`Network.getRequestPostData`）：**守卫内建** —— 只有仍确认条目还在
 * 缓冲里（`stillBuffered`）才写入并返回 `true`；否则原样返回 `false`、绝不改条目。
 *
 * 为什么与 `applyResponseBody` 同形：`getRequestPostData` 同样是 await 出来的，期间条目
 * 可能已被淘汰（churn 超上限）或被清空（主帧导航 / 抽屉清空 / view 销毁）。postData 不进
 * `netBodyBytes` 记账（预算是响应正文/流式正文的），所以这里只做「还在不在」的守卫，
 * 不做字节加减；返回 boolean 让调用方据此决定是否推送 —— 否则会推一条已消失条目的幽灵更新。
 */
export function applyPostData(
  e: { postData?: string },
  postData: string | undefined,
  stillBuffered: boolean,
): boolean {
  if (!stillBuffered || typeof postData !== 'string') return false;
  e.postData = redactAndCapPostData(postData);
  return true;
}

/**
 * 就地淘汰：超条目上限丢最旧（返回被丢条目的 id，调用方据此清附属登记），
 * 超正文预算从最旧开始只丢正文。返回新的正文总量。
 */
export function trimNetBuffer(
  entries: NetBudgetEntry[],
  bodyBytes: number,
  cap = NET_LOG_CAP,
  budget = NET_BODY_BUDGET,
): { evicted: string[]; bodyBytes: number } {
  const evicted: string[] = [];
  let bytes = bodyBytes;
  while (entries.length > cap) {
    const gone = entries.shift();
    if (!gone) break;
    evicted.push(gone.id);
    bytes -= bodyBytesOf(gone.body);
  }
  if (bytes <= budget) return { evicted, bodyBytes: Math.max(0, bytes) };
  for (const e of entries) {
    if (bytes <= budget) break;
    if (!e.body) continue;
    bytes -= bodyBytesOf(e.body);
    e.body = undefined;
    // 标记为截断：面板据此显示「正文已丢弃（缓冲预算）」，而不是假装没有响应体
    e.bodyTruncated = true;
  }
  return { evicted, bodyBytes: Math.max(0, bytes) };
}
