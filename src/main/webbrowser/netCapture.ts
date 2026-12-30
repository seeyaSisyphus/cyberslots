/**
 * 网络采集事件处理 + 批量正文取体（S4 从 `WebBrowserService` 搬出的叶子模块）。
 *
 * 为什么独立：`WebBrowserService.ts` 的 arch budget 已零余量（§4.4：与基线逐项相等），
 * S4 的取体接线必须先做减法换空间 —— 本文件就是 §4.4 指定的 P0-4 落点（`netCapture.ts`）。
 *
 * 边界：入参是 tab 的最小结构面（`NetCaptureTab`）与条目推送回调，**不** import
 * WebBrowserService、不持有 Electron 实例（只用类型）；事件语义与原实现逐行等价，
 * 除 §5.7 明确裁决的四点：
 *   1. 复合 id 反解改用 `cdpRefOf(entry)` —— 按条目自身 `sessionId` 路由，不查可变的
 *      `netSessions`（detach 会清登记，条目却可能还在缓冲里；I15）；
 *   2. postData 回填走 `netBuffer.applyPostData`（守卫内建，不再直接写；I16/契约 209⑤）；
 *   3. `netFinished` 记录结束事件（`still-loading` 判据；shared `WebNetworkEntry` 不可加字段），
 *      **键按 (id, hop)**：续跳复用 requestId，只按 id 记会让 await 中的续跳把新 hop 误判已结束；
 *   4. `netMime` 不再在 finish/fail 时删除（取体分类要用），交 `trimNetLog`/`clearNetBuffers` 统一回收。
 *
 * 网络采集的时序纪律（本文件的核心难点，改这里前先读）：
 *  - **单跳语义**：status / resHeaders 永远只属于当前 hop。续跳整幅替换，不跨跳合并；
 *  - **ExtraInfo 按 hop 归属**：请求侧早到暂存/续跳重放，响应侧一律等到本跳 responseReceived
 *    用 statusCode 对账再并入（上一跳迟到的头就地丢弃，绝不污染新 hop）；
 *  - **异步回填统一复核**：任何 await 之后写条目/取响应体之前都要复核「条目仍在缓冲 + hop 未变」。
 */

import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { cutTail, detachDisplayText } from '../../shared/text';
import { L } from '../i18n';
import type { WebNetworkEntry } from '../../shared/webBrowser';
import { withDeadline } from '../util/async';
import { eventNavigationId, isPreviousDocument, type DocumentScoped } from '../util/documentEvidence';
import { redactTextUrls, redactUrlForTool } from '../util/urlRedact';
import { CDP_NET_ENABLE_PARAMS } from './captureDebugger';
import {
  AGENT_NET_BODY_BUDGET, BoundedStreamRing, ByteWatermarkGate, GLOBAL_NET_BODY_BUDGET, GLOBAL_NET_BODY_TARGET,
  NET_BODY_BUDGET, NET_LOG_CAP, appendBodyLine, applyPostData, applyResponseBody, clearResponseBody,
  dropNetBodiesWhere, redactAndCapPostData, redactAndCapText, trimNetBuffer, trimUtf8TailSafe,
  type NetBodyDropMetadata,
} from './netBuffer';
import type { NetAgentStreamDir, NetAgentStreamFrame, NetAgentStreamState } from './webBrowserTypes';
export type { NetAgentStreamDir, NetAgentStreamFrame, NetAgentStreamState };
import { cdpRefOf, entryScope } from './netEntryId';
import {
  bodyFailureText, decodeStrictUtf8Text, decodeUnknownBase64Text, droppedNetBodyFailure, effectiveResponseMime, isTextMime,
  planNetBodyFetch, runNetBodyFetch, shouldAutoFetchBody,
  type NetBodyFailureCode, type NetBodyFetchOptions, type NetBodyPlanItem,
} from './netBodyFetch';
import { wsClosedText, wsFrameErrorText, wsFrameText } from './wsFrameFormat';

/** WebSocket/SSE 单条目正文缓冲上限：完整保存最新数据，超限丢最旧。 */
const STREAM_BODY_MAX = 512 * 1024;
/** 响应正文单条上限（与既有口径一致：64KB）。 */
const RESPONSE_BODY_MAX = 65536;
/** 子 target `Network.enable` / 放行的等待上限：CDP 命令悬挂时也必须走到 finally 放行
 *  （子 target 带 waitForDebuggerOnStart，不放行 = worker/iframe 永久卡死）。 */
export const SUBTARGET_ENABLE_TIMEOUT_MS = 5_000;
/** ExtraInfo 记账上限：条目缓冲（`NET_LOG_CAP`）+ 还没建条目的早到头。 */
const EXTRA_RECORD_MAX = NET_LOG_CAP + 256;

/** ExtraInfo 暂存与 hop 归属记账（按条目 id）。
 *
 *  - `req` / `res`：**还没落到任何一跳**的早到头（建条目 / 续跳 / 本跳 responseReceived
 *    时重放或结算）；
 *  - `reqHop` / `resHop`：暂存头所属的 hop 代次 —— 续跳只重放**本跳**的，旧 hop 迟到的
 *    头直接丢（不得污染新 hop）；
 *  - `resStatus`：响应侧 ExtraInfo 的 `statusCode`，与 `responseReceived.status` 对账；
 *    不符 = 上一跳迟到 → 丢弃；
 *  - `resSeenHop`：已收到 `responseReceived` 的 hop 代次 —— 决定 loadingFinished 兜底时
 *    能否用 `status` 对账（没收到响应时 status 只是上一跳的 redirect 基线，不能当判据）；
 *  - `appliedReqHop`：已吸收请求侧 ExtraInfo 的 hop 代次。同一跳再来一条在 CDP 里不正常，
 *    实际都是**下一跳早到**（续跳的 requestWillBeSent 还没处理）→ 暂存给 hop+1。 */
export interface NetExtraRecord {
  req?: Record<string, string>;
  res?: Record<string, string>;
  reqHop?: number;
  resHop?: number;
  resStatus?: number;
  resSeenHop?: number;
  appliedReqHop?: number;
}

/** 网络正文取体结果（与 `browser/dataTools.NetworkBodyOutcome` 结构兼容，可直接喂给
 *  `formatNetworkResult`；失败文案的单一真源是 `netBodyFetch.bodyFailureText`）。
 *  `code` 供工具日志摘要 `failures:{code:n}` 计数（`countNetworkBodyFailures` 只认它）。 */
export type NetBodyOutcome =
  | {
      body: string;
      base64Encoded: boolean;
      truncated?: boolean;
      wsFrameCount?: number;
      wsCapturedFrameCount?: number;
      wsTruncated?: boolean;
    }
  | { unavailable: string; code?: NetBodyFailureCode };

const AGENT_STREAM_MAX_BYTES = 128 * 1024;
const AGENT_STREAM_TAB_BUDGET = 2 * 1024 * 1024;
const STREAM_REDACT_PRECAP_MARGIN = 65_536;
const STREAM_PRECAP_SEVER_GUARD = 4_096;
const NET_TOMBSTONE_MAX = 4096;

export interface NetTimingInfo {
  dnsMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  waitTtfbMs?: number;
  downloadMs?: number;
  totalMs?: number;
  protocol?: string;
  priority?: string;
  encodedDataLength?: number;
  requestTime?: number;
  receiveHeadersEndMs?: number;
}

/** net 采集所需的最小 tab 面（`WebTab` 结构满足它；测试可直造字面量）。 */
export type NetCaptureEntry = DocumentScoped<WebNetworkEntry> & NetBodyDropMetadata;

export interface NetCaptureTab {
  netLog: NetCaptureEntry[];
  netMime: Map<string, string>;
  netExtra: Map<string, NetExtraRecord>;
  netSessions: Map<string, string>;
  netDisabledSessions: Set<string>;
  /** 已结束标记：键是 `finishedKey(id, hop)` —— **必须按 (id, hop) 记账**（见 `finishedKey`）。 */
  netFinished: Set<string>;
  /** requestId → 重定向 hop 代次：续跳时递增，异步回填必须核对代次（旧跳迟到结果不得覆盖新跳）。 */
  netHop: Map<string, number>;
  netTimings?: Map<string, NetTimingInfo>;
  netBodyBytes: number;
  netAgentStreams?: Map<string, NetAgentStreamState>;
  netAgentStreamBytes?: number;
  /** 已清空/淘汰的 requestId 墓碑（防迟到 responseReceived/ExtraInfo 复活已清条目，定界 4096）。 */
  netTombstones?: Set<string>;
  networkClearVersion?: number;
  networkLastPartialClearCutoff?: number;
  netSeq?: number;
  netEvictedSeq?: number;
  netAbortedIds?: Set<string>;
  netNavPending: boolean;
  debugDocumentSeq?: number;
  debugPendingDocumentSeq?: number;
  netRequestDocuments?: Map<string, number>;
  owner?: 'user' | 'agent';
  debugPreserve?: boolean;
  recording?: boolean;
  lastActiveAt?: number;
  captureReady: boolean;
  dbg: Electron.Debugger | null;
}

/** 条目增量推送（调用方绑定到 debugPush 的 network 分支）。 */
export type NetEntryPush = (entry: WebNetworkEntry) => void;

/** 消费「导航开始」标记：只挂在导航后的第一条条目上（页面自己的 document 请求）。 */
export function takeNavMark(tab: NetCaptureTab): boolean | undefined {
  if (!tab.netNavPending) return undefined;
  tab.netNavPending = false;
  return true;
}

/** 结束标记的记账键：**按 (id, hop)** 记账。
 *
 * 为什么不能只按 id：重定向续跳复用同一个 requestId。`onNetFinished` 在 `await`
 * （postData / getResponseBody）期间若发生续跳，只按 id 记的「已结束」会被新 hop
 * 继承 —— 取体规划据此把还没生成正文的新 hop 判成可取，拿回上一跳的旧正文。
 * 用不可打印分隔符拼键，避免与 requestId / 复合 id 里的字符撞车。 */
export function finishedKey(id: string, hop: number): string {
  return `${id}\u0000${hop}`;
}

/** 当前 hop 代次（无续跳记录 = 0）。 */
const hopOf = (tab: NetCaptureTab, id: string): number => tab.netHop.get(id) ?? 0;

const isFinished = (tab: NetCaptureTab, id: string, hop: number): boolean =>
  tab.netFinished.has(finishedKey(id, hop));

const markFinished = (tab: NetCaptureTab, id: string, hop: number): void => {
  tab.netFinished.add(finishedKey(id, hop));
};

/** 摘掉某条目全部 hop 的结束标记（淘汰 / 续跳换 hop 时用）。 */
function clearFinishedOf(tab: NetCaptureTab, id: string): void {
  const prefix = `${id}\u0000`;
  for (const key of tab.netFinished) if (key.startsWith(prefix)) tab.netFinished.delete(key);
}

/** ExtraInfo 记账（懒建 + 定界）：条目被淘汰/清空时随 `trimNetLog` / `clearNetBuffers` 回收。 */
function extraRecord(tab: NetCaptureTab, id: string): NetExtraRecord {
  const existing = tab.netExtra.get(id);
  if (existing) return existing;
  if (tab.netExtra.size >= EXTRA_RECORD_MAX) {
    const oldest = tab.netExtra.keys().next();
    if (!oldest.done) tab.netExtra.delete(oldest.value);
  }
  const rec: NetExtraRecord = {};
  tab.netExtra.set(id, rec);
  return rec;
}

/** 把**本跳**早到的请求侧 ExtraInfo 重放进 `reqHeaders`（extra 是网络栈真发的头，覆盖近似值）。 */
function replayPendingReq(tab: NetCaptureTab, entry: WebNetworkEntry, hop: number): boolean {
  const rec = tab.netExtra.get(entry.id);
  if (!rec?.req || (rec.reqHop ?? 0) !== hop) return false;
  entry.reqHeaders = { ...entry.reqHeaders, ...rec.req };
  delete rec.req;
  delete rec.reqHop;
  rec.appliedReqHop = hop;
  return true;
}

/** 取走本跳暂存的响应侧 ExtraInfo（Set-Cookie / 网络栈真发头的唯一来源）。
 *
 * 归属判据：暂存 hop 必须是**本跳**；`verified` 时用 `statusCode` 与真实响应状态对账
 * （不符 = 上一跳迟到 → 丢弃）；未 `verified`（本跳 responseReceived 缺失）时只有连
 * `status` 都未知才敢采用 —— 有 status 说明它是上一跳的 redirect 基线，无法归属，
 * **宁丢头也不污染新 hop**。 */
function takePendingRes(
  tab: NetCaptureTab,
  id: string,
  hop: number,
  status: number | undefined,
  verified: boolean,
): Record<string, string> | undefined {
  const rec = tab.netExtra.get(id);
  if (!rec?.res) return undefined;
  const hopMatches = (rec.resHop ?? 0) === hop;
  const attributable = hopMatches && (
    verified
      ? rec.resStatus === undefined || status === undefined || rec.resStatus === status
      : status === undefined
  );
  const headers = attributable ? rec.res : undefined;
  delete rec.res;
  delete rec.resHop;
  delete rec.resStatus;
  return headers;
}

/** 续跳换 hop：旧 hop 的暂存头一律作废（旧 hop 迟到的 ExtraInfo 不得重放进新 hop）。
 *  请求侧只有**本跳**早到的那条（`reqHop === hop`）保留 —— 重定向第二跳起 Cookie
 *  概率性丢失的根因就是它在续跳时被整幅覆盖掉。响应侧新 hop 的响应还没发生，一律丢。 */
function dropStaleExtras(tab: NetCaptureTab, id: string, hop: number): void {
  const rec = tab.netExtra.get(id);
  if (!rec) return;
  if ((rec.reqHop ?? 0) !== hop) {
    delete rec.req;
    delete rec.reqHop;
  }
  delete rec.res;
  delete rec.resHop;
  delete rec.resStatus;
}

/** 清理单个网络条目的全部附属状态（淘汰、局部 clear、重定向均可共用）。 */
export function purgeNetEntryMeta(tab: NetCaptureTab, id: string): void {
  tab.netMime.delete(id);
  tab.netExtra.delete(id);
  clearFinishedOf(tab, id);
  if (tab.netAbortedIds?.size) {
    const prefix = `${id}\u0000`;
    for (const k of [...tab.netAbortedIds]) {
      if (k === id || k.startsWith(prefix)) tab.netAbortedIds.delete(k);
    }
  }
  tab.netHop.delete(id);
  tab.netRequestDocuments?.delete(id);
  tab.netTimings?.delete(id);
  const st = tab.netAgentStreams?.get(id);
  if (st) {
    tab.netAgentStreamBytes = Math.max(0, (tab.netAgentStreamBytes ?? 0) - st.ring.bytes);
    tab.netAgentStreams!.delete(id);
  }
}

/** 登记已清空/淘汰的 requestId 墓碑，防止迟到响应/ExtraInfo 复活幽灵条目（B-M1）。 */
export function markNetTombstone(tab: NetCaptureTab, id: string): void {
  const set = (tab.netTombstones ??= new Set());
  if (set.has(id)) {
    set.delete(id);
  } else if (set.size >= NET_TOMBSTONE_MAX) {
    const oldest = set.values().next();
    if (!oldest.done) set.delete(oldest.value);
  }
  set.add(id);
}

/** 网络缓冲淘汰（策略见 netBuffer 纯模块）：条目数超上限丢最旧 + 正文超预算只丢正文。
 *  被丢 id 的附属登记（mime / ExtraInfo 暂存 / 结束标记 / hop）一并摘除 —— 漏删会让 preserve
 *  长挂的会话里这些 Map/Set 单调增长。 */
export function trimNetLog(tab: NetCaptureTab): void {
  const budget = tab.owner === 'agent' ? AGENT_NET_BODY_BUDGET : NET_BODY_BUDGET;
  const r = trimNetBuffer(tab.netLog, tab.netBodyBytes, NET_LOG_CAP, budget);
  if (r.evicted.length > 0) {
    tab.netEvictedSeq = (tab.netEvictedSeq ?? 0) + r.evicted.length;
  }
  for (const id of r.evicted) {
    purgeNetEntryMeta(tab, id);
    markNetTombstone(tab, id);
  }
  tab.netBodyBytes = r.bodyBytes;
}

/** 清网络缓冲：条目、mime 暂存、ExtraInfo 暂存、结束标记、**正文字节记账**一起清。
 *  三处调用点（导航清空 / 抽屉清空 / 视图销毁）都必须走这里 —— 漏清 netBodyBytes 会让
 *  正文预算永久误判（陈旧字节没有对应条目可扣），之后每条响应都被当成超预算丢掉。
 *  `netSessions` / `netDisabledSessions`（子 target 登记）**不在此列**：清的是条目缓冲，
 *  不是存活 target 的登记。 */
export function clearNetBuffers(tab: NetCaptureTab): void {
  for (const e of tab.netLog) markNetTombstone(tab, e.id);
  for (const id of tab.netExtra.keys()) markNetTombstone(tab, id);
  for (const id of tab.netHop.keys()) markNetTombstone(tab, id);
  for (const id of tab.netMime.keys()) markNetTombstone(tab, id);
  tab.netLog = [];
  tab.netBodyBytes = 0;
  tab.netEvictedSeq = 0;
  tab.networkClearVersion = (tab.networkClearVersion ?? 0) + 1;
  tab.networkLastPartialClearCutoff = undefined;
  tab.netMime.clear();
  tab.netExtra.clear();
  tab.netFinished.clear();
  tab.netAbortedIds?.clear();
  tab.netHop.clear();
  tab.netRequestDocuments?.clear();
  tab.netTimings?.clear();
  tab.netAgentStreams?.clear();
  tab.netAgentStreamBytes = 0;
}

function r1Ms(n: number): number {
  return Math.round(n * 10) / 10;
}

function recordCdpTimingFromResponse(
  tab: NetCaptureTab,
  id: string,
  response: { timing?: Record<string, number>; protocol?: string; priority?: string },
): void {
  const t = response.timing;
  const info: NetTimingInfo = {};
  if (typeof response.protocol === 'string' && response.protocol) info.protocol = response.protocol;
  if (typeof response.priority === 'string' && response.priority) info.priority = response.priority;
  if (t && typeof t === 'object') {
    if (typeof t.dnsStart === 'number' && typeof t.dnsEnd === 'number' && t.dnsStart >= 0 && t.dnsEnd >= t.dnsStart) {
      info.dnsMs = r1Ms(t.dnsEnd - t.dnsStart);
    }
    if (
      typeof t.sslStart === 'number' &&
      typeof t.sslEnd === 'number' &&
      t.sslStart >= 0 &&
      t.sslEnd >= t.sslStart
    ) {
      info.tlsMs = r1Ms(t.sslEnd - t.sslStart);
    }
    if (
      typeof t.connectStart === 'number' &&
      typeof t.connectEnd === 'number' &&
      t.connectStart >= 0 &&
      t.connectEnd >= t.connectStart
    ) {
      const tlsPart =
        typeof t.sslStart === 'number' && t.sslStart >= t.connectStart && typeof t.sslEnd === 'number' && t.sslEnd >= t.sslStart
          ? t.sslEnd - t.sslStart
          : 0;
      info.tcpMs = r1Ms(Math.max(0, t.connectEnd - t.connectStart - tlsPart));
    }
    if (typeof t.sendEnd === 'number' && t.sendEnd >= 0) {
      const hdrStart =
        typeof t.receiveHeadersStart === 'number' && t.receiveHeadersStart >= t.sendEnd
          ? t.receiveHeadersStart
          : typeof t.receiveHeadersEnd === 'number' && t.receiveHeadersEnd >= t.sendEnd
            ? t.receiveHeadersEnd
            : undefined;
      if (hdrStart !== undefined) info.waitTtfbMs = r1Ms(hdrStart - t.sendEnd);
    }
    if (typeof t.requestTime === 'number' && t.requestTime > 0) info.requestTime = t.requestTime;
    if (typeof t.receiveHeadersEnd === 'number' && t.receiveHeadersEnd >= 0) {
      info.receiveHeadersEndMs = t.receiveHeadersEnd;
    }
  }
  if (Object.keys(info).length > 0) {
    (tab.netTimings ??= new Map()).set(id, { ...(tab.netTimings?.get(id) ?? {}), ...info });
  }
}

function extractInitiatorFields(
  initiator: unknown,
): { initiatorType?: string; initiatorUrl?: string } | undefined {
  if (!initiator || typeof initiator !== 'object') return undefined;
  const rec = initiator as {
    type?: unknown;
    url?: unknown;
    stack?: { callFrames?: Array<{ url?: unknown }> };
  };
  const initiatorType =
    typeof rec.type === 'string' && rec.type.trim() ? rec.type.trim() : undefined;
  let rawUrl =
    typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined;
  if (!rawUrl && Array.isArray(rec.stack?.callFrames)) {
    for (const frame of rec.stack.callFrames) {
      if (typeof frame?.url === 'string' && frame.url.trim()) {
        rawUrl = frame.url.trim();
        break;
      }
    }
  }
  const initiatorUrl = rawUrl ? redactUrlForTool(rawUrl) : undefined;
  if (!initiatorType && !initiatorUrl) return undefined;
  return {
    ...(initiatorType ? { initiatorType } : {}),
    ...(initiatorUrl ? { initiatorUrl } : {}),
  };
}

export function onNetRequest(tab: NetCaptureTab, params: Record<string, unknown>, push: NetEntryPush): void {
  const p = params as {
    requestId?: string;
    type?: string;
    initiator?: unknown;
    redirectResponse?: { status?: number; headers?: Record<string, string> };
    request?: { method?: string; url?: string; headers?: Record<string, string>; postData?: string };
  };
  if (!p.requestId || !p.request?.url) return;
  const initFields = extractInitiatorFields(p.initiator);
  const existing = tab.netLog.find((e) => e.id === p.requestId);
  if (existing) {
    const redirect = p.redirectResponse;
    // 同跳补全（**不是**续跳）：`responseReceived` 先于 `requestWillBeSent` 到达时，
    // onNetResponse 建了一条 `partial` stub；随后到的 request 事件属于**同一跳**，
    // 没有 redirectResponse 就绝不能按续跳处理 —— 那会把刚采集到的 status / resHeaders /
    // mime / 正文全部清掉，并把 hop+1 让结束标记与取体规划错位（真机：极端时序下
    // 响应面整条丢失，面板显示「未收到响应」）。这里只补请求面，响应面一个字节都不动。
    if (!redirect && existing.partial) {
      const sameHop = hopOf(tab, p.requestId);
      // stub 的 reqHeaders 里可能已并入早到的请求侧 ExtraInfo（Cookie / Sec-Fetch-*）：
      // 与正常建条目同序 —— request.headers 为底、ExtraInfo 覆盖，不得整幅覆盖丢掉 Cookie。
      existing.reqHeaders = {
        ...(p.request.headers ?? {}),
        ...(existing.reqHeaders ?? {}),
      };
      existing.method = p.request.method ?? existing.method;
      existing.url = p.request.url;
      if (p.type) existing.type = p.type;
      if (initFields?.initiatorType) existing.initiatorType = initFields.initiatorType;
      if (initFields?.initiatorUrl) existing.initiatorUrl = initFields.initiatorUrl;
      replayPendingReq(tab, existing, sameHop);
      existing.navigationId = eventNavigationId(tab);
      (tab.netRequestDocuments ??= new Map()).set(p.requestId, existing.navigationId);
      delete existing.partial; // 真方法/真头已到，stub 的「未采集」标记不再成立
      push({ ...existing });
      return;
    }
    // redirectResponse 场景：同 requestId 续发新一跳。
    // **单跳语义**：status / resHeaders 整幅让位给本跳（本事件带的 redirectResponse 是
    // 本跳能拿到的那一份），绝不与上一跳已合并的 resHeaders 叠加 —— 那会把上一跳的
    // Set-Cookie / Location 残留到新一跳；本跳自己的响应等本跳 responseReceived 到达再填。
    const hop = hopOf(tab, p.requestId) + 1;
    tab.netHop.set(p.requestId, hop);
    clearFinishedOf(tab, p.requestId); // 上一跳的结束标记不随新 hop 存活
    // 续跳是同一 requestId 的新 hop：上一跳的正文/请求体/mime/错误必须清空，
    // 否则新一跳仍在加载时会缓冲命中旧正文，POST→303 GET 也会把旧 POST 留在 GET 上。
    tab.netBodyBytes = clearResponseBody(existing, tab.netBodyBytes);
    existing.postData = undefined;
    existing.error = undefined;
    tab.netMime.delete(p.requestId);
    tab.netTimings?.delete(p.requestId);
    const oldStream = tab.netAgentStreams?.get(p.requestId);
    if (oldStream) {
      tab.netAgentStreamBytes = Math.max(0, (tab.netAgentStreamBytes ?? 0) - oldStream.ring.bytes);
      tab.netAgentStreams!.delete(p.requestId);
    }
    existing.method = p.request.method ?? existing.method;
    existing.url = p.request.url;
    if (p.type) existing.type = p.type;
    if (initFields?.initiatorType) existing.initiatorType = initFields.initiatorType;
    if (initFields?.initiatorUrl) existing.initiatorUrl = initFields.initiatorUrl;
    existing.reqHeaders = p.request.headers ?? {};
    // 旧 hop 的暂存头作废后，把**本跳**早到的 ExtraInfo 重放回来：重定向链第二跳起
    // Cookie / Sec-Fetch-* 概率性丢失，就是它在整幅覆盖 reqHeaders 时被抹掉的。
    dropStaleExtras(tab, p.requestId, hop);
    replayPendingReq(tab, existing, hop);
    delete existing.partial; // 续跳带来了真方法/真头，stub 的「未采集」标记不再成立
    if (typeof p.request.postData === 'string') existing.postData = redactAndCapPostData(p.request.postData);
    existing.status = redirect?.status;
    existing.resHeaders = redirect?.headers ? { ...redirect.headers } : undefined;
    existing.ts = Date.now();
    push({ ...existing });
    return;
  }
  if (tab.netTombstones?.has(p.requestId)) return;
  const navigationId = eventNavigationId(tab);
  const entry: DocumentScoped<WebNetworkEntry> = {
    id: p.requestId,
    method: p.request.method ?? 'GET',
    url: p.request.url,
    type: p.type ?? '',
    reqHeaders: p.request.headers ?? {},
    postData: redactAndCapPostData(p.request.postData),
    ts: Date.now(),
    navigationId,
    navStart: takeNavMark(tab),
    ...(initFields ?? {}),
    ...entryScope(tab.netSessions, p.requestId),
  };
  // ExtraInfo 可能早于本次事件到达：建条目时把暂存的请求头并进来（Cookie/Sec-Fetch-* 在那边）。
  replayPendingReq(tab, entry, hopOf(tab, p.requestId));
  (tab.netRequestDocuments ??= new Map()).set(p.requestId, navigationId);
  tab.netSeq = (tab.netSeq ?? 0) + 1;
  tab.netLog.push(entry);
  trimNetLog(tab);
  push({ ...entry });
}

/**
 * ExtraInfo 头合并（缺陷：「请求头里永远没有 Cookie」的根因）。
 *
 * CDP 的 `requestWillBeSent.request.headers` 只带 UA 等少数头，**Cookie、Sec-Fetch-*、
 * Accept-*、Host、Connection、Priority 这些由网络栈后加的头只在 ExtraInfo 里**，
 * 响应侧的 Set-Cookie 同理只在 `responseReceivedExtraInfo`。而且 ExtraInfo **可能早于**
 * 对应事件到达（真机实测：先来的那一条 requestId 还没建条目），所以两侧都要兜：
 * 条目不在就暂存进 `tab.netExtra`，建条目 / 续跳 / 本跳 responseReceived 时重放或结算。
 *
 * **归属按 hop 记账**（`NetExtraRecord` 的注释）：续跳只重放本跳早到的头；响应侧一律
 * 暂存到「本跳 responseReceived」时用 `statusCode` 对账结算 —— 上一跳迟到的 ExtraInfo
 * 状态码对不上，就地丢弃，绝不把旧 hop 的 Set-Cookie 并进新 hop。
 */
export function onNetExtraInfo(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  side: 'req' | 'res',
  push: NetEntryPush,
): void {
  const p = params as { requestId?: string; headers?: Record<string, string>; statusCode?: number };
  if (!p.requestId || !p.headers) return;
  const id = p.requestId;
  const hop = hopOf(tab, id);
  const e = tab.netLog.find((x) => x.id === id);
  if (!e && tab.netTombstones?.has(id)) return;
  const rec = extraRecord(tab, id);
  if (side === 'req') {
    if (e && rec.appliedReqHop !== hop) {
      // 本跳第一次请求侧 ExtraInfo：并入（extra 是网络栈真发的头，覆盖近似值）。
      e.reqHeaders = { ...e.reqHeaders, ...p.headers };
      rec.appliedReqHop = hop;
      push({ ...e });
      return;
    }
    // 条目缺席（早于 requestWillBeSent）或本跳已吸收过一条：暂存给「将要到来的那一跳」。
    // 同跳出现第二条请求侧 ExtraInfo 在 CDP 里不正常，实际都是**下一跳早到**
    // （续跳的 requestWillBeSent 还没被处理）—— 暂存到 hop+1，续跳时由 replayPendingReq 重放。
    rec.req = { ...(rec.req ?? {}), ...p.headers };
    rec.reqHop = e ? hop + 1 : hop;
    return;
  }
  // 响应侧：**不直接并**。迟到与否只能由 statusCode 与真实响应状态对账判定，而真实状态
  // 要到本跳 responseReceived（或 loadingFinished 兜底）才知道。
  rec.res = { ...(rec.res ?? {}), ...p.headers };
  rec.resHop = hop;
  rec.resStatus = p.statusCode;
}

/**
 * 子 target 挂载（OOPIF / Worker）：给它 enable Network 域，然后**无条件放行**。
 * 因为 `Target.setAutoAttach` 带了 `waitForDebuggerOnStart`，此刻子 target 正暂停在
 * 第一个脚本之前；只 enable 不放行 = worker/iframe 永久卡死（页面直接坏掉），
 * 所以放行放在 finally，且失败也要继续尝试放行。
 * `Runtime.runIfWaitingForDebugger` 对未暂停的 target 是 no-op，重复调用安全。
 *
 * enable / 放行都带 **deadline**：CDP 命令可能永不 settle（空 target / 半死会话），
 * 没有 deadline 时 `finally` 永远不会被执行 —— 暂停中的 target 就永久卡住。
 * enable 失败（或没有 dbg 可发）的 session 记进 `netDisabledSessions`：取体时给
 * `session-unsupported`，而不是拿它去发一条注定失败的 CDP 命令；**不允许**静默留成
 * 「看起来已启用」的错误状态。
 */
export async function onAttachedToTarget(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  opts?: {
    beforeIframeResume?: (
      sessionId: string,
      targetUrl?: string,
      waitingForDebugger?: boolean,
    ) => Promise<boolean>;
    isTainted?: () => boolean;
    onResumed?: (sessionId: string) => void;
    onRejected?: (sessionId: string) => void;
  },
): Promise<boolean> {
  const p = params as {
    sessionId?: string;
    targetInfo?: { type?: string; url?: string };
    waitingForDebugger?: boolean;
  };
  if (!p.sessionId) return false;
  const sid = p.sessionId;
  const targetType = p.targetInfo?.type ?? 'unknown';
  const targetUrl = typeof p.targetInfo?.url === 'string' ? p.targetInfo.url : undefined;
  const waitingForDebugger = typeof p.waitingForDebugger === 'boolean' ? p.waitingForDebugger : undefined;
  tab.netSessions.set(sid, targetType);
  const dbg = tab.dbg;
  if (!dbg) {
    // 无 dbg：既不能 enable 也不能放行。如实登记为不可取体（下游给出可行动文案），
    // 而不是静默返回让状态停在「未知」。
    tab.netDisabledSessions.add(sid);
    return false;
  }
  const isWorker =
    targetType === 'worker' || targetType === 'service_worker' || targetType === 'shared_worker';
  const enableConsoleDomains = isWorker || targetType === 'iframe';
  const safeEnable = (method: string, cmdParams: Record<string, unknown> = {}): Promise<unknown> =>
    withDeadline(
      Promise.resolve().then(() => dbg.sendCommand(method, cmdParams, sid)),
      SUBTARGET_ENABLE_TIMEOUT_MS,
      () => new Error(L(`${method} 超时`, `${method} timed out`)),
    );
  let skipResume = false;
  let resumedOk = false;
  try {
    if (targetType === 'iframe' && opts?.beforeIframeResume) {
      const guardOk = await opts.beforeIframeResume(sid, targetUrl, waitingForDebugger).catch(() => false);
      if (!guardOk) {
        // 隔离页签跨站 OOPIF 无论预 taint 还是已 tainted，只要剪贴板守卫安装失败一律 fail-closed：
        // 不启用 Runtime/Network、不放行脚本、清除 netSessions 与上下文缓存，绝不暴露给 Playwright。
        skipResume = true;
        tab.netSessions.delete(sid);
        tab.netDisabledSessions.add(sid);
        opts.onRejected?.(sid);
        return false;
      }
    }
    if (enableConsoleDomains) {
      const [netRes] = await Promise.allSettled([
        safeEnable('Network.enable', CDP_NET_ENABLE_PARAMS),
        safeEnable('Runtime.enable').catch(() => undefined),
        safeEnable('Log.enable').catch(() => undefined),
      ]);
      if (netRes.status === 'fulfilled') {
        tab.netDisabledSessions.delete(sid);
      } else {
        tab.netDisabledSessions.add(sid);
      }
    } else {
      await safeEnable('Network.enable', CDP_NET_ENABLE_PARAMS);
      tab.netDisabledSessions.delete(sid);
    }
  } catch {
    /* 该 target 无 Network 域（如 pure worker 的某些类型）/ enable 悬挂：登记为不可取体，仍然要放行 */
    tab.netDisabledSessions.add(sid);
  } finally {
    if (!skipResume) {
      let resumeTimedOut = false;
      try {
        await withDeadline(
          dbg.sendCommand('Runtime.runIfWaitingForDebugger', {}, sid),
          SUBTARGET_ENABLE_TIMEOUT_MS,
          () => {
            resumeTimedOut = true;
            return new Error(L('runIfWaitingForDebugger 超时', 'runIfWaitingForDebugger timed out'));
          },
        );
        resumedOk = true;
      } catch {
        // 非超时错误（未暂停 / 不支持）视为已放行；若真实超时（底层 CDP 命令仍在途），
        // 绝不触发 onResumed 暴露给 Playwright，并立即清理 netSessions/缓存防陈旧会话残留。
        if (!resumeTimedOut) {
          resumedOk = true;
        } else {
          tab.netSessions.delete(sid);
          tab.netDisabledSessions.add(sid);
          opts?.onRejected?.(sid);
        }
      }
      if (resumedOk && tab.netSessions.has(sid)) {
        opts?.onResumed?.(sid);
      }
    }
  }
  return !skipResume && resumedOk;
}

export function onNetResponse(tab: NetCaptureTab, params: Record<string, unknown>, push: NetEntryPush): void {
  const p = params as {
    requestId?: string;
    type?: string;
    response?: { url?: string; status?: number; headers?: Record<string, string>; mimeType?: string };
  };
  if (!p.requestId || !p.response) return;
  const id = p.requestId;
  const hop = hopOf(tab, id);
  let e = tab.netLog.find((x) => x.id === id);
  if (!e && tab.netTombstones?.has(id)) return;
  if (!e && p.response.url) {
    // 兜底：极端时序下 responseReceived 先于 requestWillBeSent 被收到
    // （或 request 事件漏采）——用响应侧信息建一条 stub，避免状态码/响应头永久缺失。
    // partial 标记让面板能如实说明「请求头未采集」，而不是让用户以为抓包失效。
    e = {
      id,
      method: '?',
      url: p.response.url,
      type: p.type ?? '',
      status: p.response.status,
      reqHeaders: {},
      partial: true,
      ts: Date.now(),
      navigationId: 0,
      navStart: takeNavMark(tab),
      ...entryScope(tab.netSessions, id),
    } as DocumentScoped<WebNetworkEntry>;
    // 请求事件漏采时，早到的请求侧 ExtraInfo 仍要显示（Cookie/Sec-Fetch-* 只在那边）。
    replayPendingReq(tab, e, hop);
    tab.netSeq = (tab.netSeq ?? 0) + 1;
    tab.netLog.push(e);
    trimNetLog(tab);
  }
  if (!e) return;
  if (p.response.status !== undefined) e.status = p.response.status;
  // **单跳语义**：本事件是「本跳响应」的真源 —— resHeaders 整幅替换（上一跳 redirectResponse
  // 的头 / 上一跳的 Set-Cookie 不得残留），再把本跳暂存的 ExtraInfo 按 statusCode 对账并入
  // （响应侧 ExtraInfo 是 Set-Cookie 的唯一来源，绝不能被 responseReceived 覆盖）。
  const pendingRes = takePendingRes(tab, id, hop, p.response.status, true);
  const base = p.response.headers;
  e.resHeaders = (base || pendingRes) ? { ...(base ?? {}), ...(pendingRes ?? {}) } : undefined;
  // 本跳 response 已到：记下来，供 loadingFinished 兜底判断「status 是不是真响应状态」。
  extraRecord(tab, id).resSeenHop = hop;
  if (p.type) e.type = p.type;
  const resolvedMime = effectiveResponseMime(p.response.mimeType, e.resHeaders);
  if (resolvedMime) tab.netMime.set(id, resolvedMime);
  recordCdpTimingFromResponse(
    tab,
    id,
    p.response as { timing?: Record<string, number>; protocol?: string; priority?: string },
  );
  push({ ...e });
}

const COMPRESSED_SIZE_FACTOR = 6;

function knownResponseSizeBytes(entry: WebNetworkEntry, encodedDataLength?: number): number | undefined {
  let headerBytes = 0;
  let compressed = false;
  if (entry.resHeaders) {
    for (const [k, v] of Object.entries(entry.resHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'content-length') {
        const trimmed = v.trim();
        if (/^\d+$/.test(trimmed)) {
          const parsed = Number(trimmed);
          if (Number.isSafeInteger(parsed) && parsed >= 0) headerBytes = parsed;
        }
      } else if (lower === 'content-encoding') {
        const enc = v.trim().toLowerCase();
        if (enc && enc !== 'identity') compressed = true;
      }
    }
  }
  const encodedBytes = typeof encodedDataLength === 'number' && Number.isFinite(encodedDataLength) && encodedDataLength > 0
    ? encodedDataLength
    : 0;
  const raw = Math.max(headerBytes, encodedBytes);
  if (raw <= 0) return undefined;
  return compressed ? raw * COMPRESSED_SIZE_FACTOR : raw;
}

export async function onNetFinished(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  push: NetEntryPush,
  onBodyUpdated?: () => void,
): Promise<void> {
  const p = params as { requestId?: string; timestamp?: number; encodedDataLength?: number };
  const id = p.requestId;
  const e = id ? tab.netLog.find((x) => x.id === id) : undefined;
  if (!e || !id) return;
  const existingTiming = tab.netTimings?.get(id);
  if (existingTiming) {
    if (typeof p.encodedDataLength === 'number' && p.encodedDataLength >= 0) {
      existingTiming.encodedDataLength = p.encodedDataLength;
    }
    if (
      typeof p.timestamp === 'number' &&
      typeof existingTiming.requestTime === 'number' &&
      p.timestamp >= existingTiming.requestTime
    ) {
      const totalMs = r1Ms((p.timestamp - existingTiming.requestTime) * 1000);
      existingTiming.totalMs = totalMs;
      if (typeof existingTiming.receiveHeadersEndMs === 'number') {
        existingTiming.downloadMs = r1Ms(Math.max(0, totalMs - existingTiming.receiveHeadersEndMs));
      }
    }
  }
  const hop = hopOf(tab, id);
  // 结束标记必须在任何 await 之前落：取体规划用它判 still-loading（晚落 = 并发工具调用误报）。
  // 键按 (id, hop) 记：await 期间续跳时，新 hop 绝不能继承上一跳的「已结束」。
  markFinished(tab, id, hop);
  // responseReceived 缺失时，响应侧 ExtraInfo 会一直停在暂存里：这里按本跳兜底结算。
  // 只有本跳响应确实到过才敢用 status 对账；否则 status 只是上一跳的 redirect 基线，
  // 无法归属 → takePendingRes 会丢（宁丢头也不污染新 hop）。
  const responseSeen = tab.netExtra.get(id)?.resSeenHop === hop;
  const lateRes = takePendingRes(tab, id, hop, e.status, responseSeen);
  if (lateRes) {
    e.resHeaders = { ...(e.resHeaders ?? {}), ...lateRes };
    push({ ...e });
  }
  // CDP 的 requestWillBeSent 未必带 postData：非 GET 请求在此兜底补拉一次。
  if (!e.postData && e.method !== 'GET') {
    // 异步回填的复核口径统一：await 之后、写之前必须确认「条目仍在缓冲 + hop 未变」。
    const stillCurrent = (): boolean => hopOf(tab, id) === hop && tab.netLog.includes(e);
    try {
      const ref = cdpRefOf(e);
      const pd = await tab.dbg?.sendCommand('Network.getRequestPostData', { requestId: ref.requestId }, ref.sessionId) as
        { postData?: string } | undefined;
      // 守卫：await 期间条目可能被淘汰/清空，或同 requestId 已续跳到新 hop —— 都不写、不推。
      if (!stillCurrent()) return;
      if (applyPostData(e, pd?.postData, tab.netLog.includes(e))) push({ ...e });
    } catch {
      /* 请求体已不可取：交给下面的统一复核决定是否继续取响应体 */
    }
  }
  // 统一复核（postData 成功/失败之后、响应取体之前）：条目必须仍在缓冲里、hop 未变。
  if (hopOf(tab, id) !== hop || !tab.netLog.includes(e)) return;
  // 仅跳过严格早于当前已提交文档的旧请求：待提交导航（navId > debugDocumentSeq）
  // 与响应先到的 stub（navId === 0）不得误伤。
  const reqNavId = (e as DocumentScoped<WebNetworkEntry>).navigationId;
  if (
    !tab.debugPreserve &&
    !tab.recording &&
    reqNavId !== undefined &&
    reqNavId > 0 &&
    tab.debugDocumentSeq !== undefined &&
    reqNavId < tab.debugDocumentSeq
  ) {
    return;
  }
  // 不删 netMime：取体分类（binary / 文本）还要用；交 trimNetLog / clearNetBuffers 统一回收。
  const mime = effectiveResponseMime(tab.netMime.get(id), e.resHeaders);
  if (mime && !tab.netMime.get(id)) tab.netMime.set(id, mime);
  // 自动取体准入是 netBodyFetch.shouldAutoFetchBody 的单一真源：类型不在取体面、
  // 或**mime 已知非文本**、或已知原始体积超过自动抓取上限时，一条 getResponseBody 都不发；
  // 只有缺 mime 的 XHR/Fetch 才探取。
  const knownSize = knownResponseSizeBytes(e, p.encodedDataLength);
  if (!shouldAutoFetchBody(e.type, mime, knownSize)) return;
  try {
    const ref = cdpRefOf(e);
    const res = await tab.dbg?.sendCommand('Network.getResponseBody', { requestId: ref.requestId }, ref.sessionId) as
      { body?: string; base64Encoded?: boolean } | undefined;
    if (typeof res?.body !== 'string') return;
    // 续跳代次复核：上一跳的迟到正文绝不能写进新 hop。
    if (hopOf(tab, id) !== hop) return;
    // **取体是异步的**：await 期间条目可能已被淘汰（>1000 条 churn）或被清空
    // （主帧导航 / 抽屉清空 / view 销毁 —— 「页面还在加载时用户点链接」是日常动作）。
    // 此时再写 netBodyBytes 就是对着一份不存在的正文加减：清空场景净虚增（最多 64KB/次）、
    // 淘汰场景双向漂移，且陈旧字节没有条目可扣 → 永久虚高 → 累计越过预算后该 tab
    // 所有后续正文都被误判超预算丢掉。所以触摸字节计数前必须先确认条目还在缓冲里。
    // base64 只在**文本 mime** 时解码；缺失 mime + base64 视为二进制，绝不按 UTF-8
    // 解码（与 netBodyFetch.classify 的判据同源）。
    const base64PreTruncated = Boolean(res.base64Encoded && res.body.length > RESPONSE_BODY_MAX * 2);
    const encoded = res.base64Encoded ? res.body.slice(0, RESPONSE_BODY_MAX * 2) : res.body;
    let text: string;
    if (res.base64Encoded) {
      if (isTextMime(mime)) {
        text = Buffer.from(encoded, 'base64').toString('utf8');
      } else if (!mime) {
        const decoded = decodeUnknownBase64Text(encoded, base64PreTruncated);
        if (decoded === null) return;
        text = decoded;
      } else {
        return;
      }
    } else {
      if (!mime) {
        const verified = decodeStrictUtf8Text(Buffer.from(encoded, 'utf8'), false);
        if (verified === null) return;
        text = verified;
      } else {
        text = encoded;
      }
    }
    // 守卫内建在 applyResponseBody 里（stillBuffered=false 时一个字节都不动）。
    tab.netBodyBytes = applyResponseBody(e, text, tab.netBodyBytes, RESPONSE_BODY_MAX, tab.netLog.includes(e));
    if (!tab.netLog.includes(e)) return; // 条目已消失：不推事件（快照口径里它已经不该存在）
    if (base64PreTruncated) e.bodyTruncated = true;
    trimNetLog(tab);
    onBodyUpdated?.();
    push({ ...e });
  } catch { /* body 已不可取（缓存淘汰/导航）静默 */ }
}

export function onNetFailed(tab: NetCaptureTab, params: Record<string, unknown>, push: NetEntryPush): void {
  const p = params as { requestId?: string; errorText?: string };
  const e = p.requestId ? tab.netLog.find((x) => x.id === p.requestId) : undefined;
  if (!e || !p.requestId) return;
  // 结束标记先落（与 onNetFinished 同一判据，同样按 (id, hop) 记账）；
  // ERR_ABORTED 是主动取消/导航覆盖，不是错误。
  const hop = hopOf(tab, p.requestId);
  markFinished(tab, p.requestId, hop);
  if (p.errorText === 'net::ERR_ABORTED') {
    (tab.netAbortedIds ??= new Set()).add(finishedKey(p.requestId, hop));
    return;
  }
  // 失败正文可能夹带完整 URL（含 query token）与行内凭据（Authorization/Bearer/token=…）：
  // 与取体出口（netBodyFetch 的 cdp-error）同一套真源 —— 先剥 URL query/hash，再掩码密钥。
  e.error = detachDisplayText(maskSensitiveInlineText(redactTextUrls(p.errorText ?? 'failed', 'error')));
  push({ ...e });
}

function pushNetEntry(tab: NetCaptureTab, entry: WebNetworkEntry, push: NetEntryPush): void {
  tab.netSeq = (tab.netSeq ?? 0) + 1;
  tab.netLog.push(entry);
  trimNetLog(tab);
  push({ ...entry });
}

/** WS 建连：创建 type=WebSocket 的条目；后续握手/帧事件按 requestId 更新。 */
export function onNetWebSocketCreated(tab: NetCaptureTab, params: Record<string, unknown>, push: NetEntryPush): void {
  const p = params as { requestId?: string; url?: string; initiator?: unknown };
  if (!p.requestId || !p.url) return;
  const navigationId = eventNavigationId(tab);
  const initFields = extractInitiatorFields(p.initiator);
  const entry: DocumentScoped<WebNetworkEntry> = {
    id: p.requestId,
    method: 'WS',
    url: p.url,
    type: 'WebSocket',
    reqHeaders: {},
    ts: Date.now(),
    navigationId,
    navStart: takeNavMark(tab),
    ...(initFields ?? {}),
    ...entryScope(tab.netSessions, p.requestId),
  };
  (tab.netRequestDocuments ??= new Map()).set(p.requestId, navigationId);
  pushNetEntry(tab, entry, push);
}

export function onNetWebSocketHandshakeRequest(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  push: NetEntryPush,
): void {
  const p = params as { requestId?: string; request?: { headers?: Record<string, string> } };
  const e = tab.netLog.find((x) => x.id === p.requestId);
  if (!e || !p.requestId) return;
  e.reqHeaders = p.request?.headers ?? {};
  push({ ...e });
}

export function onNetWebSocketHandshakeResponse(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  push: NetEntryPush,
): void {
  const p = params as { requestId?: string; response?: { status?: number; headers?: Record<string, string> } };
  const e = tab.netLog.find((x) => x.id === p.requestId);
  if (!e || !p.requestId) return;
  e.status = p.response?.status;
  e.resHeaders = p.response?.headers;
  push({ ...e });
}

function redactStreamText(text: string): string {
  return maskSensitiveInlineText(redactTextUrls(text, 'full'));
}

/** 超限单帧（>128KiB）先从尾侧有界预截断（max(2×maxBytes, maxBytes+64KiB)）并脱敏，
 *  若发生过预截断再丢弃被劈开的前缘保护区（4KiB，防止 URL 剥离把载荷压到 ≤maxBytes 后
 *  把 offset 0 处失键凭据暴露进尾窗），最后按 UTF-8 字节边界安全裁尾并标 masked=true（契约 846）。 */
function truncateOversizedStreamFrame(frame: NetAgentStreamFrame, maxBytes: number): NetAgentStreamFrame {
  const preCap = Math.max(maxBytes * 2, maxBytes + STREAM_REDACT_PRECAP_MARGIN);
  const wasPreCapped = frame.raw.length > preCap;
  const preWindow = wasPreCapped ? cutTail(frame.raw, preCap) : frame.raw;
  const redacted = frame.skipMask ? preWindow : redactStreamText(preWindow);
  const safeTail = wasPreCapped ? cutTail(redacted, Math.max(0, redacted.length - STREAM_PRECAP_SEVER_GUARD)) : redacted;
  const raw = trimUtf8TailSafe(safeTail, maxBytes);
  return {
    ...frame,
    raw,
    bytes: Buffer.byteLength(raw, 'utf8'),
    masked: frame.skipMask ? frame.masked : true,
  };
}

function materializeStreamFrame(frame: NetAgentStreamFrame): string {
  if (frame.masked || frame.skipMask) return frame.raw;
  return redactStreamText(frame.raw);
}

function createAgentStreamState(): NetAgentStreamState {
  const ring = new BoundedStreamRing<NetAgentStreamFrame>({
    maxBytes: AGENT_STREAM_MAX_BYTES,
    byteSize: (frame) => frame.bytes,
    truncate: truncateOversizedStreamFrame,
  });
  return {
    ring,
    get frames() {
      return ring.toArray();
    },
    get totalBytes() {
      return ring.bytes;
    },
    capturedFrames: 0,
  };
}

/** WS/SSE 完整正文追加：单帧/单事件不截断；单条缓冲 512KB 上限，超限丢最旧、保留最新
 *  （Chrome 同样保留完整帧，只是有总量上限）。**tab 必填**：漏传会让字节记账与真实正文脱钩。 */
function appendStreamBody(
  tab: NetCaptureTab,
  e: WebNetworkEntry,
  line: string,
  opts: { dir: NetAgentStreamDir; skipMask?: boolean },
): void {
  tab.netBodyBytes = appendBodyLine(e, line, tab.netBodyBytes, STREAM_BODY_MAX);
  const isDataFrame = opts.dir !== 'meta';
  const skipMask = opts.skipMask === true;
  const streams = (tab.netAgentStreams ??= new Map());
  let st = streams.get(e.id);
  if (!st) {
    st = createAgentStreamState();
    streams.set(e.id, st);
  }
  if (isDataFrame) st.capturedFrames++;
  st.dropped = false;
  const rawBytes = Buffer.byteLength(line, 'utf8');
  const frame: NetAgentStreamFrame = {
    ts: Date.now(),
    dir: opts.dir,
    raw: rawBytes <= AGENT_STREAM_MAX_BYTES ? detachDisplayText(line) : line,
    bytes: rawBytes,
    ...(skipMask ? { skipMask: true } : {}),
  };
  const beforeBytes = st.ring.bytes;
  const pushRes = st.ring.push(frame);
  tab.netAgentStreamBytes = Math.max(0, (tab.netAgentStreamBytes ?? 0) - beforeBytes + st.ring.bytes);
  if (pushRes.itemTruncated || pushRes.evictedFrames > 0 || pushRes.dropped) {
    st.truncated = true;
    e.bodyTruncated = true;
  }
  if ((tab.netAgentStreamBytes ?? 0) > AGENT_STREAM_TAB_BUDGET) {
    for (const candidate of tab.netLog) {
      if ((tab.netAgentStreamBytes ?? 0) <= AGENT_STREAM_TAB_BUDGET) break;
      if (candidate.id === e.id) continue;
      const other = streams.get(candidate.id);
      if (!other || other.ring.length === 0) continue;
      tab.netAgentStreamBytes = Math.max(0, (tab.netAgentStreamBytes ?? 0) - other.ring.bytes);
      other.ring.clear();
      other.dropped = true;
      other.truncated = true;
      candidate.bodyTruncated = true;
      candidate.bodyDropReason = 'stream-dropped';
      candidate.bodyDropBudgetBytes = AGENT_STREAM_TAB_BUDGET;
    }
  }
  trimNetLog(tab);
}

/** WS 帧：完整 payload 追加进正文（格式规则见 wsFrameFormat：Text/Binary/Ping/Pong/Close 标签、
 *  二进制按解码后字节数标注 base64、Close 帧解出状态码与原因）。 */
export function onNetWebSocketFrame(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  dir: 'sent' | 'received',
  push: NetEntryPush,
): void {
  const p = params as { requestId?: string; response?: { opcode?: number; payloadData?: string } };
  const e = tab.netLog.find((x) => x.id === p.requestId);
  if (!e || !p.requestId) return;
  const op = p.response?.opcode;
  const isBinary = op === 2 || op === 9 || op === 10;
  appendStreamBody(tab, e, wsFrameText(dir, op, p.response?.payloadData ?? ''), {
    dir,
    skipMask: isBinary,
  });
  push({ ...e });
}

/** WS 帧错误（协议/分片错误）：补一行错误，**不动 status/error** —— 那是连接级失败的口径，
 *  帧错误对齐 Chrome：行仍显示 101，错误只在 Frames/流里呈现。 */
export function onNetWebSocketFrameError(
  tab: NetCaptureTab,
  params: Record<string, unknown>,
  push: NetEntryPush,
): void {
  const p = params as { requestId?: string; errorMessage?: string };
  const e = tab.netLog.find((x) => x.id === p.requestId);
  if (!e || !p.requestId) return;
  appendStreamBody(tab, e, wsFrameErrorText(p.errorMessage), { dir: 'meta' });
  push({ ...e });
}

/** WS 关闭：CDP 该事件只给 requestId/timestamp（关闭码在 Close 帧里，已由帧行呈现），
 *  这里补一行存活时长，让"什么时候断的"在流里有落点；同时记结束标记（取体判据）。 */
export function onNetWebSocketClosed(tab: NetCaptureTab, params: Record<string, unknown>, push: NetEntryPush): void {
  const p = params as { requestId?: string };
  const e = tab.netLog.find((x) => x.id === p.requestId);
  if (!e || !p.requestId) return;
  markFinished(tab, p.requestId, hopOf(tab, p.requestId));
  appendStreamBody(tab, e, wsClosedText(Date.now() - e.ts), { dir: 'meta', skipMask: true });
  push({ ...e });
}

/** SSE 事件：完整 event + data。 */
export function onNetEventSourceMessage(tab: NetCaptureTab, params: Record<string, unknown>, push: NetEntryPush): void {
  const p = params as { requestId?: string; eventName?: string; data?: string };
  const e = tab.netLog.find((x) => x.id === p.requestId);
  if (!e || !p.requestId) return;
  const name = p.eventName || 'message';
  appendStreamBody(tab, e, `SSE ${name}\n${String(p.data ?? '')}`, { dir: 'received' });
  push({ ...e });
}

/** 条目已滑出缓冲 / 已不在采集面时的统一结果。 */
const evictedOutcome = (): NetBodyOutcome => ({
  unavailable: bodyFailureText({ code: 'entry-evicted' }),
  code: 'entry-evicted',
});

/** 规划项 → 取体结果（失败码文案单一真源 `bodyFailureText`；code 供日志摘要计数）。 */
function outcomeOf(item: NetBodyPlanItem): NetBodyOutcome {
  return item.failure
    ? { unavailable: bodyFailureText(item.failure), code: item.failure.code }
    : {
        body: item.body ?? '',
        base64Encoded: false,
        ...(item.truncated ? { truncated: true } : {}),
      };
}

/**
 * 批量取正文（§5.7 / I14-I16）：缓冲优先 → 失败分类 → 有界并发取体 → 末次存活复核。
 *
 * **不**调用 `ensureDebugger`：采集未就绪是确定性失败码（`capture-not-ready`），
 * 在工具调用里再等一次冷启动只会把会话锁拖长（§5.7 步骤 5）。
 * 返回 Map 与入参 id 一一对应（重复 id 去重；缺失/取体期间被清 → `entry-evicted`）。
 */
export async function collectNetworkBodies(
  tab: NetCaptureTab | undefined,
  ids: readonly string[],
  opts?: NetBodyFetchOptions,
): Promise<Map<string, NetBodyOutcome>> {
  const out = new Map<string, NetBodyOutcome>();
  if (!tab) {
    for (const id of ids) out.set(id, evictedOutcome());
    return out;
  }
  const index = new Map(tab.netLog.map((e) => [e.id, e]));
  const present: NetCaptureEntry[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const e = index.get(id);
    if (!e) {
      out.set(id, evictedOutcome());
      continue;
    }
    const agentStream = tab.netAgentStreams?.get(e.id);
    if (agentStream && agentStream.ring.length > 0 && e.body !== undefined) {
      let retainedDataFrames = 0;
      const body = agentStream.ring.materialize({
        trailingSeparator: true,
        transform: (frame) => {
          if (frame.dir !== 'meta') retainedDataFrames++;
          return materializeStreamFrame(frame);
        },
      });
      out.set(id, {
        body,
        base64Encoded: false,
        wsFrameCount: retainedDataFrames,
        wsCapturedFrameCount: agentStream.capturedFrames,
        ...(agentStream.truncated || agentStream.ring.truncated ? { wsTruncated: true } : {}),
      });
      continue;
    }
    const lowerType = (e.type ?? '').toLowerCase();
    if (agentStream || lowerType === 'websocket' || lowerType === 'eventsource') {
      if (agentStream?.dropped || e.bodyTruncated || e.body !== undefined) {
        const failure = droppedNetBodyFailure(e, agentStream?.dropped === true);
        out.set(id, { code: failure.code, unavailable: bodyFailureText(failure) });
      } else if (e.error) {
        out.set(id, { code: 'request-failed', unavailable: bodyFailureText({ code: 'request-failed', detail: e.error }) });
      } else if (!isFinished(tab, e.id, hopOf(tab, e.id))) {
        out.set(id, {
          code: 'still-loading',
          unavailable:
            lowerType === 'websocket'
              ? L('WebSocket 连接尚未收发数据帧', 'WebSocket connection has not exchanged data frames yet')
              : L('EventSource 流尚未收到消息', 'EventSource stream has not received any messages yet'),
        });
      } else {
        out.set(id, {
          code: 'body-dropped',
          unavailable:
            lowerType === 'websocket'
              ? L('WebSocket 连接已关闭且未收发数据帧', 'WebSocket closed with no data frames exchanged')
              : L('EventSource 连接已关闭且未收到消息', 'EventSource closed with no messages received'),
        });
      }
      continue;
    }
    present.push(e);
  }
  if (present.length > 0) {
    const plan = planNetBodyFetch(present, {
      liveSessions: new Set(tab.netSessions.keys()),
      disabledSessions: tab.netDisabledSessions,
      mimeOf: (e) =>
        effectiveResponseMime(
          tab.netMime.get(e.id),
          (e as { resHeaders?: Record<string, string> }).resHeaders,
        ),
      // 结束判据按 (id, hop)：续跳后的新 hop 不继承上一跳的结束标记。
      isFinished: (e) => isFinished(tab, e.id, hopOf(tab, e.id)),
      captureReady: tab.captureReady,
    });
    let items: NetBodyPlanItem[] = plan.items;
    if (plan.viaCdp.length > 0) {
      const dbg = tab.captureReady ? tab.dbg : null;
      if (dbg?.isAttached()) {
        const liveDbg = dbg;
        items = await runNetBodyFetch(plan, async (entry) => {
          const ref = cdpRefOf(entry);
          const hop = hopOf(tab, entry.id);
          const res = await liveDbg.sendCommand('Network.getResponseBody', { requestId: ref.requestId }, ref.sessionId) as
            { body?: string; base64Encoded?: boolean } | undefined;
          // 取体期间条目被清空/淘汰：类型化 entry-evicted（不是「协议异常」cdp-error）。
          if (!tab.netLog.includes(entry)) return { body: '', failure: { code: 'entry-evicted' } };
          // 取体期间同 requestId 续跳到新 hop：旧正文作废，**新 hop 还在加载** ——
          // 类型化 still-loading（而不是 cdp-error / 把上一跳正文回传给 agent）。
          if (hopOf(tab, entry.id) !== hop) return { body: '', failure: { code: 'still-loading' } };
          if (typeof res?.body !== 'string') return undefined;
          const mime = effectiveResponseMime(tab.netMime.get(entry.id), entry.resHeaders);
          if (mime && !tab.netMime.get(entry.id)) tab.netMime.set(entry.id, mime);
          // CDP 返回后再次分类：已知非文本 mime 直接按二进制拒绝；完全缺 mime 时仅严格无 NUL UTF-8 放行。
          const base64PreTruncated = Boolean(res.base64Encoded && res.body.length > RESPONSE_BODY_MAX * 2);
          const encoded = res.base64Encoded ? res.body.slice(0, RESPONSE_BODY_MAX * 2) : res.body;
          let decoded: string;
          if (res.base64Encoded) {
            if (isTextMime(mime)) {
              decoded = Buffer.from(encoded, 'base64').toString('utf8');
            } else if (!mime) {
              const maybeText = decodeUnknownBase64Text(encoded, base64PreTruncated);
              if (maybeText === null) return { body: '', binary: true, mime };
              decoded = maybeText;
            } else {
              return { body: '', binary: true, mime };
            }
          } else {
            decoded = encoded;
          }
          const capped = redactAndCapText(decoded, RESPONSE_BODY_MAX);
          return {
            body: capped.text,
            ...(base64PreTruncated || capped.truncated ? { truncated: true } : {}),
          };
        }, opts);
      } else {
        // 采集未就绪 / dbg 已 detach：不发命令（不 ensure），全部给确定性失败码。
        items = plan.items.map((it): NetBodyPlanItem => (
          it.source === 'cdp'
            ? { id: it.id, source: 'failed', failure: { code: 'capture-not-ready' } }
            : it
        ));
      }
    }
    for (const item of items) out.set(item.id, outcomeOf(item));
  }
  // 末次存活复核（跨 await）：buffer 命中也要复核 —— 它在取体期间同样可能被清空。
  const live = new Set(tab.netLog.map((e) => e.id));
  for (const id of out.keys()) if (!live.has(id)) out.set(id, evictedOutcome());
  return out;
}

function clearStreamEntry(
  tab: NetCaptureTab,
  st: NetAgentStreamState,
  entry: NetCaptureEntry | undefined,
  reason: 'old-document' | 'global-pressure',
): number {
  if (st.ring.length === 0) return 0;
  const reclaimed = st.ring.bytes;
  tab.netAgentStreamBytes = Math.max(0, (tab.netAgentStreamBytes ?? 0) - reclaimed);
  st.ring.clear();
  st.dropped = true;
  st.truncated = true;
  if (entry) {
    entry.bodyTruncated = true;
    entry.bodyDropReason = reason;
    entry.bodyDropBudgetBytes = undefined;
  }
  return reclaimed;
}

/** 释放旧文档的网络响应正文与流式帧，同时保留网络条目元数据与 navigationId（契约 595）。 */
export function dropPreviousDocumentNetBodies(
  tab: NetCaptureTab,
  currentNavigationId: number,
): { droppedEntries: number; reclaimedBodyBytes: number; reclaimedStreamBytes: number } {
  const bodyDrop = dropNetBodiesWhere(
    tab.netLog,
    tab.netBodyBytes,
    (e) => isPreviousDocument(e as DocumentScoped<WebNetworkEntry>, currentNavigationId),
    'old-document',
  );
  tab.netBodyBytes = bodyDrop.bodyBytes;
  let reclaimedStreamBytes = 0;
  if (tab.netAgentStreams && tab.netAgentStreams.size > 0) {
    for (const e of tab.netLog) {
      if (!isPreviousDocument(e, currentNavigationId)) continue;
      const st = tab.netAgentStreams.get(e.id);
      if (st) reclaimedStreamBytes += clearStreamEntry(tab, st, e, 'old-document');
    }
  }
  return {
    droppedEntries: bodyDrop.droppedCount,
    reclaimedBodyBytes: bodyDrop.reclaimedBytes,
    reclaimedStreamBytes,
  };
}

/** 清空单标签页的全部网络正文与流式帧（保留条目元数据与 capturedFrames）。 */
export function reclaimTabNetBodies(
  tab: NetCaptureTab,
): { droppedEntries: number; reclaimedBodyBytes: number; reclaimedStreamBytes: number } {
  const bodyDrop = dropNetBodiesWhere(tab.netLog, tab.netBodyBytes, () => true, 'global-pressure');
  tab.netBodyBytes = bodyDrop.bodyBytes;
  let reclaimedStreamBytes = 0;
  if (tab.netAgentStreams && tab.netAgentStreams.size > 0) {
    const byId = new Map(tab.netLog.map((e) => [e.id, e]));
    for (const [id, st] of tab.netAgentStreams) {
      reclaimedStreamBytes += clearStreamEntry(tab, st, byId.get(id), 'global-pressure');
    }
  }
  tab.netAgentStreamBytes = 0;
  return {
    droppedEntries: bodyDrop.droppedCount,
    reclaimedBodyBytes: bodyDrop.reclaimedBytes,
    reclaimedStreamBytes,
  };
}

/** 跨组全局网络正文高低水位淘汰：优先清理旧文档，再按最久未用淘汰其他非录制标签页正文。 */
export function trimGlobalGroupsNetBodies(
  groups: Iterable<{ tabs: readonly NetCaptureTab[] }>,
  protectTab?: NetCaptureTab,
  highWaterBytes = GLOBAL_NET_BODY_BUDGET,
  lowWaterBytes = GLOBAL_NET_BODY_TARGET,
  gate?: ByteWatermarkGate,
): { tabsTouched: number; reclaimedBytes: number } {
  let total = 0;
  const candidates: NetCaptureTab[] = [];
  for (const g of groups) {
    for (const tab of g.tabs) {
      const used = tab.netBodyBytes + (tab.netAgentStreamBytes ?? 0);
      total += used;
      if (used > 0) candidates.push(tab);
    }
  }
  if (total <= highWaterBytes) {
    gate?.shouldRun(total);
    return { tabsTouched: 0, reclaimedBytes: 0 };
  }
  if (gate && !gate.shouldRun(total)) return { tabsTouched: 0, reclaimedBytes: 0 };

  candidates.sort((a, b) => {
    const recDiff = Number(Boolean(a.recording)) - Number(Boolean(b.recording));
    if (recDiff !== 0) return recDiff;
    const protDiff = Number(a === protectTab) - Number(b === protectTab);
    if (protDiff !== 0) return protDiff;
    return (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0);
  });

  const touched = new Set<NetCaptureTab>();
  let reclaimedBytes = 0;

  for (const tab of candidates) {
    if (total <= lowWaterBytes) break;
    if (tab.recording || tab.debugDocumentSeq === undefined) continue;
    const r = dropPreviousDocumentNetBodies(tab, tab.debugDocumentSeq);
    const delta = r.reclaimedBodyBytes + r.reclaimedStreamBytes;
    if (delta > 0) {
      touched.add(tab);
      reclaimedBytes += delta;
      total = Math.max(0, total - delta);
    }
  }

  for (const tab of candidates) {
    if (total <= lowWaterBytes) break;
    if (tab.recording) continue;
    const r = reclaimTabNetBodies(tab);
    const delta = r.reclaimedBodyBytes + r.reclaimedStreamBytes;
    if (delta > 0) {
      touched.add(tab);
      reclaimedBytes += delta;
      total = Math.max(0, total - delta);
    }
  }

  gate?.record(total);
  return { tabsTouched: touched.size, reclaimedBytes };
}

export type WebMemoryReclaimResult = {
  tabsTouched: number;
  droppedBodyEntries: number;
  reclaimedBodyBytes: number;
  reclaimedStreamBytes: number;
  trimmedConsoleEntries: number;
};

export type MemoryReclaimableTab = NetCaptureTab & {
  consoleLog?: unknown[];
  consoleLogEvictedSeq?: number;
  recentConsoleFingerprints?: Map<string, number[]>;
  debugWatch?: boolean;
  debugPending?: { console: unknown[]; network: unknown[] };
};

const SEVERE_CONSOLE_KEEP = 50;
const WARN_GLOBAL_NET_BODY_BUDGET = 8 * 1024 * 1024;
const WARN_GLOBAL_NET_BODY_TARGET = 4 * 1024 * 1024;

/** 内存压力主动释放：warn 仅回收旧文档并在总缓冲超 8MiB 时压至 4MiB（保留当前调试抽屉）；severe 全量回收并裁剪 console。 */
export function reclaimWebGroupsMemory(
  groups: Iterable<{ tabs: ReadonlyArray<MemoryReclaimableTab> }>,
  severe = false,
): WebMemoryReclaimResult {
  const groupList = Array.from(groups);
  const touchedTabs = new Set<MemoryReclaimableTab>();
  let droppedBodyEntries = 0;
  let reclaimedBodyBytes = 0;
  let reclaimedStreamBytes = 0;
  let trimmedConsoleEntries = 0;

  for (const g of groupList) {
    for (const tab of g.tabs) {
      if (tab.recording) {
        if (severe && tab.debugDocumentSeq !== undefined) {
          const r = dropPreviousDocumentNetBodies(tab, tab.debugDocumentSeq);
          if (r.droppedEntries > 0 || r.reclaimedStreamBytes > 0) touchedTabs.add(tab);
          droppedBodyEntries += r.droppedEntries;
          reclaimedBodyBytes += r.reclaimedBodyBytes;
          reclaimedStreamBytes += r.reclaimedStreamBytes;
        }
      } else if (severe) {
        const r = reclaimTabNetBodies(tab);
        if (r.droppedEntries > 0 || r.reclaimedStreamBytes > 0) touchedTabs.add(tab);
        droppedBodyEntries += r.droppedEntries;
        reclaimedBodyBytes += r.reclaimedBodyBytes;
        reclaimedStreamBytes += r.reclaimedStreamBytes;
      } else if (tab.debugDocumentSeq !== undefined) {
        const r = dropPreviousDocumentNetBodies(tab, tab.debugDocumentSeq);
        if (r.droppedEntries > 0 || r.reclaimedStreamBytes > 0) touchedTabs.add(tab);
        droppedBodyEntries += r.droppedEntries;
        reclaimedBodyBytes += r.reclaimedBodyBytes;
        reclaimedStreamBytes += r.reclaimedStreamBytes;
      }
      if (tab.recentConsoleFingerprints && tab.recentConsoleFingerprints.size > 0) {
        tab.recentConsoleFingerprints.clear();
      }
      if (!tab.debugWatch && tab.debugPending && (tab.debugPending.console.length > 0 || tab.debugPending.network.length > 0)) {
        tab.debugPending = { console: [], network: [] };
        touchedTabs.add(tab);
      }
      if (severe && tab.consoleLog && tab.consoleLog.length > SEVERE_CONSOLE_KEEP) {
        const dropCount = tab.consoleLog.length - SEVERE_CONSOLE_KEEP;
        tab.consoleLog.splice(0, dropCount);
        // consoleEvictedSeq 仅跟踪 consoleErrorEntries 淘汰；全量 console 淘汰记入独立的 consoleLogEvictedSeq。
        tab.consoleLogEvictedSeq = (tab.consoleLogEvictedSeq ?? 0) + dropCount;
        trimmedConsoleEntries += dropCount;
        touchedTabs.add(tab);
      }
    }
  }

  if (!severe) {
    const before = new Map<MemoryReclaimableTab, { body: number; stream: number; bodiesWithText: number }>();
    for (const g of groupList) {
      for (const tab of g.tabs) {
        before.set(tab, {
          body: tab.netBodyBytes,
          stream: tab.netAgentStreamBytes ?? 0,
          bodiesWithText: tab.netLog.reduce((n, e) => n + (e.body !== undefined ? 1 : 0), 0),
        });
      }
    }
    trimGlobalGroupsNetBodies(groupList, undefined, WARN_GLOBAL_NET_BODY_BUDGET, WARN_GLOBAL_NET_BODY_TARGET);
    for (const [tab, prev] of before) {
      const bodyDelta = Math.max(0, prev.body - tab.netBodyBytes);
      const streamDelta = Math.max(0, prev.stream - (tab.netAgentStreamBytes ?? 0));
      if (bodyDelta > 0 || streamDelta > 0) {
        reclaimedBodyBytes += bodyDelta;
        reclaimedStreamBytes += streamDelta;
        const afterBodiesWithText = tab.netLog.reduce((n, e) => n + (e.body !== undefined ? 1 : 0), 0);
        droppedBodyEntries += Math.max(0, prev.bodiesWithText - afterBodiesWithText);
        touchedTabs.add(tab);
      }
    }
  }

  return {
    tabsTouched: touchedTabs.size,
    droppedBodyEntries,
    reclaimedBodyBytes,
    reclaimedStreamBytes,
    trimmedConsoleEntries,
  };
}
