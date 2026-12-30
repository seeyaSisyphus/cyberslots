/**
 * 网络正文取体的纯规划 / 分类 / 有界并发（S0b 只建模块，S4 才接进 `WebBrowserService`）。
 *
 * 设计约束（§5.7 / I14 / I15 / I16）：
 *  - **缓冲优先**：`onNetFinished` 已把文本响应体写进 `e.body`（单条 ≤64KB），有 body 的条目
 *    零 CDP 调用直接出；只有 `body === undefined` 且类型可取的条目才进 `viaCdp`。
 *  - **失败必须可行动**：12+ 个失败码各有单一判据与文案（`classifyNetBodyFailure` /
 *    `bodyFailureText`），不要把「取不到」折叠成一句 cdp-error。
 *  - **有界并发 + 熔断**：并发 4、单条 2s、总预算 6s、**首条超时即熔断**（不再发起新命令）。
 *    为什么必须熔断：`withTimeout/withDeadline` 只放弃结果、不取消底层；4 条同时超时后继续
 *    补发会在共享 debugger 命令队列上堆悬挂命令（契约 209① 记录过空 view 上 CDP 永久挂起）。
 *  - 结果**按输入顺序**返回；`now` 可注入，超时类测试用假时钟（不靠「测试超时」变红）。
 */

import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { withDeadline } from '../util/async';
import { redactTextUrls } from '../util/urlRedact';
import {
  AGENT_NET_BODY_BUDGET,
  NET_BODY_BUDGET,
  NET_LOG_CAP,
  type NetBodyDropMetadata,
} from './netBuffer';
import { L } from '../i18n';

/** 并发取体上限。 */
export const NET_BODY_CONCURRENCY = 4;
/** 单条取体上限（ms）。 */
export const NET_BODY_TIMEOUT_MS = 2_000;
/** 一次工具调用内取体总预算（ms）：预算用尽后剩余条目直接记 budget。 */
export const NET_BODY_BUDGET_MS = 6_000;
/** 错误文案里保留的 CDP / 网络错误字符上限。 */
export const NET_BODY_MAX_ERROR_CHARS = 120;

/** 取不到正文的失败码（单一真源；新增失败形态必须归入其一）。 */
export type NetBodyFailureCode =
  | 'entry-evicted'
  | 'body-dropped'
  | 'old-document'
  | 'stream-dropped'
  | 'global-pressure'
  | 'still-loading'
  | 'binary'
  | 'type-unsupported'
  | 'session-gone'
  | 'session-unsupported'
  | 'capture-not-ready'
  | 'timeout'
  | 'budget'
  | 'circuit-open'
  | 'cdp-error'
  | 'request-failed';

export interface NetBodyFailure {
  code: NetBodyFailureCode;
  /** 附加事实（mime / 错误正文 / 说明），`bodyFailureText` 负责裁剪与拼装。 */
  detail?: string;
  /** 实际触发回收的字节预算；未知时不猜 2/8MiB。 */
  budgetBytes?: number;
}

/** 规划输入的最小条目面（结构兼容 shared `WebNetworkEntry`）。 */
export interface NetBodyCandidate extends NetBodyDropMetadata {
  id: string;
  body?: string;
  bodyTruncated?: boolean;
  type?: string;
  error?: string;
  /** 子 target 归属（复合 id 的前缀）；异步取体按它路由，不查可变的 netSessions。 */
  sessionId?: string;
  /** 取体返回的编码标记（规划阶段未知；分类函数可直接判）。 */
  base64Encoded?: boolean;
}

export interface NetBodyClassifyContext {
  /** 仍存活的子 target session（detach 后移除）。 */
  liveSessions: ReadonlySet<string>;
  /** 已挂载但 Network 域 enable 失败的子 target session。 */
  disabledSessions: ReadonlySet<string>;
  mimeOf: (entry: NetBodyCandidate) => string | undefined;
  /** 结束判据：**按 (id, hop) 记账**（`netCapture.finishedKey`）。
   *  为什么不是一个 id 集合：重定向续跳会复用同一个 requestId，取体 await 期间续跳后
   *  新 hop 还没有正文，只按 id 记账会把新 hop 误判成「已结束」而去取上一跳的旧正文。 */
  isFinished: (entry: NetBodyCandidate) => boolean;
  /** 采集是否就绪；缺省 true（false 时非缓冲条目一律 capture-not-ready，**不**触发 ensure）。 */
  captureReady?: boolean;
}

/** 不提供正文的请求类型（图片/字体/音视频/预检/长连接由各自事件流承载）。 */
const UNSUPPORTED_TYPES = new Set(['image', 'font', 'media', 'preflight', 'websocket', 'eventsource']);

/** 会自动缓冲响应正文的类型（`onNetFinished` 的取体准入面）。 */
const AUTO_BODY_TYPES = new Set(['xhr', 'fetch', 'document', 'stylesheet', 'script']);

/** 自动抓取响应正文的原始体积上限：数据/文档 1 MiB，脚本/样式 256 KiB（超限只留元数据，显式 includeBody 仍可按需现取）。 */
export const AUTO_BODY_MAX_BYTES_DATA = 1 * 1024 * 1024;
export const AUTO_BODY_MAX_BYTES_ASSET = 256 * 1024;

export function autoBodyMaxBytesForType(type: string): number {
  const t = type.toLowerCase();
  if (t === 'script' || t === 'stylesheet') return AUTO_BODY_MAX_BYTES_ASSET;
  if (t === 'xhr' || t === 'fetch' || t === 'document') return AUTO_BODY_MAX_BYTES_DATA;
  return 0;
}

import {
  decodeStrictUtf8Text,
  decodeUnknownBase64Text,
  effectiveResponseMime,
  isTextMime,
  normalizeBareMime,
} from '../util/responseBodyText';
export {
  decodeStrictUtf8Text,
  decodeUnknownBase64Text,
  effectiveResponseMime,
  isTextMime,
  normalizeBareMime,
};

/**
 * 「loadingFinished 后是否自动取体」的准入判据（单一真源，`onNetFinished` 只调它）。
 *
 * 规则：
 *  1. 类型不在 `AUTO_BODY_TYPES`（图片/字体/媒体/WS/SSE/预检…）→ 不取；
 *  2. 已知原始大小（`Content-Length` / `encodedDataLength`）超过该类型的自动抓取上限 → 不取；
 *  3. **mime 已知且非文本** → 不取（已知二进制还发一次 `Network.getResponseBody`
 *     只是白跑一趟 CDP，还会把 64KB 二进制读进主进程再丢掉）；
 *  4. **mime 缺失** 时只有 XHR/Fetch 才探取（responseReceived 漏采时仍可能拿到正文），
 *     其余类型缺 mime 无法证明是文本，按二进制处理（与 `classifyNetBodyFailure` 同口径）。
 *
 * mime 判定一律走 `isTextMime`，**不得**在调用方再写一份正则。
 */
export function shouldAutoFetchBody(type: string, mime: string, knownSizeBytes?: number): boolean {
  const t = type.toLowerCase();
  if (!AUTO_BODY_TYPES.has(t)) return false;
  if (typeof knownSizeBytes === 'number' && Number.isFinite(knownSizeBytes) && knownSizeBytes > autoBodyMaxBytesForType(t)) {
    return false;
  }
  if (mime.length > 0) return isTextMime(mime);
  return t === 'xhr' || t === 'fetch';
}

/** 非空且非文本 → 二进制。 */
function isBinaryMime(mime: string): boolean {
  return mime.length > 0 && !isTextMime(mime);
}

/** 错误正文裁剪：折叠空白、限长（CDP/网络错误可能带 URL，调用方负责先脱敏）。 */
function clipDetail(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, NET_BODY_MAX_ERROR_CHARS);
}

/** 已丢正文条目 → 类型化失败；流与 HTTP 共用回收原因，不让旧文档/全局压力落入页签预算文案。 */
export function droppedNetBodyFailure(
  entry: Pick<NetBodyCandidate, 'bodyDropReason' | 'bodyDropBudgetBytes'>,
  stream = false,
): NetBodyFailure {
  const budgetBytes = entry.bodyDropBudgetBytes;
  switch (entry.bodyDropReason) {
    case 'old-document':
      return { code: 'old-document' };
    case 'global-pressure':
      return { code: 'global-pressure' };
    case 'stream-dropped':
      return { code: 'stream-dropped', ...(budgetBytes !== undefined ? { budgetBytes } : {}) };
    case 'tab-budget':
      return { code: 'body-dropped', ...(budgetBytes !== undefined ? { budgetBytes } : {}) };
    default:
      return {
        code: stream ? 'stream-dropped' : 'body-dropped',
        ...(budgetBytes !== undefined ? { budgetBytes } : {}),
      };
  }
}

/**
 * 单条目失败分类（单一真源）。返回 null = 可走 CDP 取体。
 *
 * 判据顺序即优先级（写死在此，调用方不得另写一份）：
 * 无条目 → 正文已丢 → 请求失败 → session 失效 → 采集未就绪 → 类型不支持 → 二进制 → 未结束。
 * 「请求失败」必须先于「未结束」：失败请求永远等不到 loadingFinished，否则会被误报 still-loading。
 * 「类型/二进制」先于「未结束」：图片/字体/二进制是确定性结论，不该因为还在加载就报 still-loading。
 */
export function classifyNetBodyFailure(
  entry: NetBodyCandidate | undefined,
  ctx: NetBodyClassifyContext,
): NetBodyFailure | null {
  if (!entry) return { code: 'entry-evicted' };
  // 缓冲优先：有正文（哪怕被截断）就直接交付，不再回 CDP 重取。
  if (entry.body !== undefined) return null;
  if (entry.bodyTruncated) return droppedNetBodyFailure(entry);
  if (entry.error) return { code: 'request-failed', detail: entry.error };
  const sid = entry.sessionId;
  if (sid) {
    if (!ctx.liveSessions.has(sid)) return { code: 'session-gone' };
    if (ctx.disabledSessions.has(sid)) return { code: 'session-unsupported' };
  }
  if (ctx.captureReady === false) return { code: 'capture-not-ready' };
  const type = (entry.type ?? '').toLowerCase();
  if (UNSUPPORTED_TYPES.has(type)) return { code: 'type-unsupported' };
  const mime = ctx.mimeOf(entry) ?? '';
  // base64 且 mime 非文本 = 二进制（mime 缺失时无法证明是文本，按二进制处理更安全）。
  if (isBinaryMime(mime) || (entry.base64Encoded === true && !isTextMime(mime))) {
    return { code: 'binary', detail: mime || undefined };
  }
  if (!ctx.isFinished(entry)) return { code: 'still-loading' };
  return null;
}

export type NetBodyPlanSource = 'buffer' | 'cdp' | 'failed';

export interface NetBodyPlanItem {
  id: string;
  source: NetBodyPlanSource;
  body?: string;
  truncated?: boolean;
  failure?: NetBodyFailure;
}

export interface NetBodyFetchPlan<T extends NetBodyCandidate = NetBodyCandidate> {
  /** 与输入同序：buffer 直接交付 / failed 带失败码 / cdp 待取。 */
  items: NetBodyPlanItem[];
  /** 需要 CDP 取体的条目（与 items 里 source==='cdp' 一一对应、同序）。
   *  泛型参数让调用方保留自己的条目类型（如 `WebNetworkEntry`），取体回调里可做**对象身份**
   *  复核（同 id 的新条目不得被当成旧条目）。 */
  viaCdp: T[];
}

/** 规划：缓冲优先，其余按失败码分流，剩下才进 CDP 取体队列。零副作用。 */
export function planNetBodyFetch<T extends NetBodyCandidate>(
  present: readonly T[],
  ctx: NetBodyClassifyContext,
): NetBodyFetchPlan<T> {
  const items: NetBodyPlanItem[] = [];
  const viaCdp: T[] = [];
  for (const entry of present) {
    if (entry.body !== undefined) {
      items.push({
        id: entry.id,
        source: 'buffer',
        body: entry.body,
        ...(entry.bodyTruncated ? { truncated: true } : {}),
      });
      continue;
    }
    const failure = classifyNetBodyFailure(entry, ctx);
    if (failure) {
      items.push({ id: entry.id, source: 'failed', failure });
      continue;
    }
    items.push({ id: entry.id, source: 'cdp' });
    viaCdp.push(entry);
  }
  return { items, viaCdp };
}

/** 单条 CDP 取体结果（`Network.getResponseBody` 的正文面）。 */
export interface NetBodyFetchResult {
  body: string;
  truncated?: boolean;
  base64Encoded?: boolean;
  /** CDP 返回 base64 且 mime 非文本：按二进制拒绝，绝不 UTF-8 解码。 */
  binary?: boolean;
  mime?: string;
  /** 取体**期间**已确定不可交付的类型化原因（如重定向续跳导致旧正文作废）。
   *  必须原样采用，不能被折叠成 `cdp-error` —— 那是「协议异常」的口径。 */
  failure?: NetBodyFailure;
}

export type NetBodyFetchOne = (entry: NetBodyCandidate) => Promise<NetBodyFetchResult | undefined>;

export interface NetBodyFetchOptions {
  concurrency?: number;
  perItemMs?: number;
  budgetMs?: number;
  /** 时钟注入（默认 Date.now）；超时类测试用假时钟时无需覆盖。 */
  now?: () => number;
}

/**
 * 执行取体队列：并发 ≤4、单条 deadline、总预算、首超熔断，结果按输入顺序。
 *
 * 失败映射：单条 deadline（预算未紧）→ timeout + 熔断；预算紧导致的 deadline → budget；
 * fetchOne 返回的**类型化失败**（`res.failure`）原样采用（如续跳导致的 `still-loading`）；
 * fetchOne reject / 无正文 → cdp-error。已熔断后剩余条目 → circuit-open（不再发命令）。
 */
export async function runNetBodyFetch<T extends NetBodyCandidate>(
  plan: NetBodyFetchPlan<T>,
  fetchOne: (entry: T) => Promise<NetBodyFetchResult | undefined>,
  opts: NetBodyFetchOptions = {},
): Promise<NetBodyPlanItem[]> {
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? NET_BODY_CONCURRENCY));
  const perItemMs = Math.max(1, Math.floor(opts.perItemMs ?? NET_BODY_TIMEOUT_MS));
  const budgetMs = Math.max(1, Math.floor(opts.budgetMs ?? NET_BODY_BUDGET_MS));
  const now = opts.now ?? Date.now;

  const outcomes: NetBodyPlanItem[] = plan.items.map((item) => ({ ...item }));
  // fetchOne 必须拿到**原始条目**（`viaCdp`，带 sessionId/type 等路由信息），而不是
  // `plan.items` 里的投影 —— 投影只有 id/source，按它反解复合 id 会丢 sessionId
  // （I15：OOPIF/Worker 取体必须按条目自身 sessionId 路由）。viaCdp 与 cdp 项同序（规划保证）。
  const tasks: Array<{ index: number; entry: T }> = [];
  for (let index = 0; index < plan.items.length; index++) {
    const item = plan.items[index];
    if (!item || item.source !== 'cdp') continue;
    const entry = plan.viaCdp[tasks.length];
    if (entry) tasks.push({ index, entry });
  }
  if (tasks.length === 0) return outcomes;

  const startedAt = now();
  let cursor = 0;
  let circuitOpen = false;

  const fail = (index: number, failure: NetBodyFailure): void => {
    const out = outcomes[index];
    if (!out) return;
    out.source = 'failed';
    out.failure = failure;
    out.body = undefined;
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const slot = cursor++;
      const task = tasks[slot];
      if (!task) return;
      if (circuitOpen) {
        fail(task.index, { code: 'circuit-open' });
        continue;
      }
      const elapsed = now() - startedAt;
      if (elapsed >= budgetMs) {
        fail(task.index, { code: 'budget' });
        continue;
      }
      const remaining = budgetMs - elapsed;
      const budgetBound = remaining < perItemMs;
      const timeoutMs = Math.min(perItemMs, remaining);
      const deadline = new Error(L(`取正文超时（${timeoutMs}ms）`, `Fetching body timed out (${timeoutMs}ms)`));
      try {
        const res = await withDeadline(fetchOne(task.entry), timeoutMs, () => deadline);
        if (res?.failure) {
          // 取体期间已判定的类型化原因（续跳/条目消失）：原样采用，不折叠成 cdp-error。
          fail(task.index, res.failure);
          continue;
        }
        if (res?.binary) {
          fail(task.index, { code: 'binary', detail: res.mime || undefined });
          continue;
        }
        if (!res || typeof res.body !== 'string') {
          fail(task.index, { code: 'cdp-error', detail: L('CDP 未返回正文', 'CDP returned no body') });
          continue;
        }
        const out = outcomes[task.index];
        if (!out) continue;
        out.source = 'cdp';
        out.body = res.body;
        if (res.truncated) out.truncated = true;
        out.failure = undefined;
      } catch (err) {
        if (err === deadline) {
          if (budgetBound) fail(task.index, { code: 'budget' });
          else {
            fail(task.index, { code: 'timeout' });
            // 首超熔断：不再发起新命令，剩余条目全部 circuit-open（在途命令仍可自然收尾）。
            circuitOpen = true;
          }
        } else {
          // 错误原文可能含 URL query token（CDP 的 message 常回显请求 URL）。
          // 出口统一脱敏：先掩码 key=value/Bearer，再剥 URL query/hash，最后截断。
          const detail = maskSensitiveInlineText(
            redactTextUrls(err instanceof Error ? err.message : String(err), 'error'),
          );
          fail(task.index, { code: 'cdp-error', detail: clipDetail(detail) });
        }
      }
    }
  };

  const workers = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return outcomes;
}

/** 失败码 → 用户可行动文案（单一真源；面板 / 工具回执共用）。 */
export function bodyFailureText(failure: NetBodyFailure): string {
  switch (failure.code) {
    case 'entry-evicted':
      return L(
        `条目已滑出采集缓冲（上限 ${NET_LOG_CAP}）或页面已导航；需要正文请重新触发该请求`,
        `Entry evicted from capture buffer (cap ${NET_LOG_CAP}) or page navigated; re-trigger the request if body is needed`,
      );
    case 'body-dropped': {
      if (failure.budgetBytes === AGENT_NET_BODY_BUDGET) {
        return L(
          '该条正文因 agent 标签页 2 MiB 正文预算被丢弃（条目与 navigationId 保留）；减少读取条数或重新触发',
          'Body dropped by the 2 MiB agent-tab body budget (entry and navigationId kept); fetch fewer items or re-trigger',
        );
      }
      if (failure.budgetBytes === NET_BODY_BUDGET) {
        return L(
          '该条正文因 user 标签页 8 MiB 正文预算被丢弃（条目与 navigationId 保留）；减少读取条数或重新触发',
          'Body dropped by the 8 MiB user-tab body budget (entry and navigationId kept); fetch fewer items or re-trigger',
        );
      }
      if (typeof failure.budgetBytes === 'number') {
        return L(
          `该条正文因 ${failure.budgetBytes} 字节页签预算被丢弃（条目保留）；减少读取条数或重新触发`,
          `Body dropped by the ${failure.budgetBytes}-byte tab budget (entry kept); fetch fewer items or re-trigger`,
        );
      }
      return L(
        '该条正文已从采集缓冲回收（条目仍在，具体预算未知）；请重新触发请求',
        'Body was reclaimed from the capture buffer (entry kept; exact budget unknown); re-trigger the request',
      );
    }
    case 'old-document':
      return L(
        '跨文档导航已回收旧文档正文（条目与 navigationId 保留）；请在新文档重新触发请求',
        'Previous-document cleanup reclaimed this body (entry and navigationId kept); re-trigger the request in the new document',
      );
    case 'stream-dropped':
      return L(
        `流帧因流缓冲预算被丢弃${typeof failure.budgetBytes === 'number' ? `（${failure.budgetBytes} 字节）` : ''}；条目与累计帧数保留`,
        `Stream frames were dropped by the stream buffer budget${typeof failure.budgetBytes === 'number' ? ` (${failure.budgetBytes} bytes)` : ''}; entry and cumulative frame count kept`,
      );
    case 'global-pressure':
      return L(
        '全局网络缓冲内存压力回收了该条正文（条目与 navigationId 保留）；请重新触发请求',
        'Global network-buffer memory pressure reclaimed this body (entry and navigationId kept); re-trigger the request',
      );
    case 'still-loading':
      return L(
        '请求仍在加载（未收到 loadingFinished）；稍后重试',
        'Request is still loading (loadingFinished not received); retry later',
      );
    case 'binary':
      return L(
        `二进制响应（mime ${failure.detail ?? 'unknown'}），正文不回传`,
        `Binary response (mime ${failure.detail ?? 'unknown'}); body omitted`,
      );
    case 'type-unsupported':
      return L('该请求类型不提供正文', 'Response body is not available for this request type');
    case 'session-gone':
      return L('子 target 会话已分离，正文不可再取', 'Child target session detached; body no longer available');
    case 'session-unsupported':
      return L('该子 target 未启用 Network 域', 'Network domain not enabled on child target');
    case 'capture-not-ready':
      return L(
        '采集未就绪（页面可能尚未加载完成）；稍后重试',
        'Capture not ready yet (page may still be loading); retry later',
      );
    case 'timeout':
      return L(
        `取正文超时（${NET_BODY_TIMEOUT_MS / 1000}s），已跳过该条`,
        `Fetching body timed out (${NET_BODY_TIMEOUT_MS / 1000}s); entry skipped`,
      );
    case 'budget':
    case 'circuit-open':
      return L(
        '本次取正文总预算用尽（或已熔断），降低 limit 后重试',
        'Total body fetch time budget exhausted (or circuit-broken); lower limit and retry',
      );
    case 'cdp-error':
      return L(
        `CDP 错误：${clipDetail(maskSensitiveInlineText(redactTextUrls(failure.detail ?? 'unknown', 'error')))}`,
        `CDP error: ${clipDetail(maskSensitiveInlineText(redactTextUrls(failure.detail ?? 'unknown', 'error')))}`,
      );
    case 'request-failed':
      return L(
        `请求失败：${clipDetail(maskSensitiveInlineText(redactTextUrls(failure.detail ?? 'unknown', 'error')))}`,
        `Request failed: ${clipDetail(maskSensitiveInlineText(redactTextUrls(failure.detail ?? 'unknown', 'error')))}`,
      );
    default:
      return L('正文不可用', 'Response body unavailable');
  }
}
