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

import { cutTail, detachDisplayText } from '../../shared/text';
import { redactAndCutDetached } from '../util/urlRedact';

/** 全级别 console 环形缓冲上限（与 `pwDebugCollector.CONSOLE_LOG_CAP` 对齐）。 */
export const CONSOLE_LOG_CAP = 300;
/** 网络条目上限（原 100 条）。 */
export const NET_LOG_CAP = 1000;
/** 网络正文（响应体 / WS 帧 / SSE 事件）总预算。 */
export const NET_BODY_BUDGET = 8 * 1024 * 1024;
/** agent 标签页正文预算（控制自动调试捕获常驻上限）。 */
export const AGENT_NET_BODY_BUDGET = 2 * 1024 * 1024;
/** 跨组跨标签页正文总高/低水位线。 */
export const GLOBAL_NET_BODY_BUDGET = 24 * 1024 * 1024;
export const GLOBAL_NET_BODY_TARGET = 16 * 1024 * 1024;
/** 单条请求体（postData）保留上限：只是展示/排障用，不占正文预算。 */
export const POST_DATA_MAX = 8192;
/** 全局正文跨 tab 清理的最小净增长步长（64KiB）。 */
export const GLOBAL_TRIM_STEP_BYTES = 64 * 1024;

/** 正文被回收的真实原因；与 bodyTruncated（展示兼容标志）分开保存，避免统一误报为 8MiB 预算。 */
export type NetBodyDropReason = 'tab-budget' | 'old-document' | 'stream-dropped' | 'global-pressure';

export interface NetBodyDropMetadata {
  bodyDropReason?: NetBodyDropReason;
  /** tab-budget 触发时的实际上限（agent 2MiB / user 8MiB）。 */
  bodyDropBudgetBytes?: number;
}

export interface NetBudgetEntry extends NetBodyDropMetadata {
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
  e.bodyDropReason = undefined;
  e.bodyDropBudgetBytes = undefined;
  const prev = bodyBytesOf(e.body);
  const incoming = `${line}\n`;
  if (incoming.length >= maxLen) {
    const truncated = incoming.length > maxLen || Boolean(e.body);
    e.body = maxLen > 0 ? detachDisplayText(cutTail(incoming, maxLen)) : '';
    e.bodyTruncated = e.bodyTruncated || truncated;
    return Math.max(0, prevTotal - prev + bodyBytesOf(e.body));
  }
  const safeIncoming = detachDisplayText(incoming);
  const full = `${e.body ?? ''}${safeIncoming}`;
  const truncated = full.length > maxLen;
  e.body = truncated ? detachDisplayText(cutTail(full, maxLen)) : full;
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
/** 先有界预截断并脱敏再切片剥离父串：避免超长载荷截断漏掩码或 SlicedString 钉死大父串（B2）。 */
export function redactAndCapText(text: string, maxLen: number): { text: string; truncated: boolean } {
  return redactAndCutDetached(text, maxLen, 'full');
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
  e.bodyDropReason = undefined;
  e.bodyDropBudgetBytes = undefined;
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
  e.bodyDropReason = undefined;
  e.bodyDropBudgetBytes = undefined;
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
    e.bodyDropReason = 'tab-budget';
    e.bodyDropBudgetBytes = budget;
  }
  return { evicted, bodyBytes: Math.max(0, bytes) };
}

/**
 * 按条件就地丢弃条目的正文并同步扣减总字节数（条目元数据保留、标 `bodyTruncated=true`）。
 */
export function dropNetBodiesWhere<T extends NetBudgetEntry>(
  entries: readonly T[],
  bodyBytes: number,
  predicate: (entry: T) => boolean,
  reason: Exclude<NetBodyDropReason, 'tab-budget' | 'stream-dropped'>,
): { bodyBytes: number; droppedCount: number; reclaimedBytes: number } {
  let bytes = bodyBytes;
  let droppedCount = 0;
  let reclaimedBytes = 0;
  for (const e of entries) {
    if (e.body === undefined || !predicate(e)) continue;
    const removed = bodyBytesOf(e.body);
    bytes -= removed;
    reclaimedBytes += removed;
    droppedCount++;
    e.body = undefined;
    e.bodyTruncated = true;
    e.bodyDropReason = reason;
    e.bodyDropBudgetBytes = undefined;
  }
  return { bodyBytes: Math.max(0, bytes), droppedCount, reclaimedBytes };
}

/**
 * UTF-8 字节边界与 UTF-16 代理对安全的尾段截断并剥离 V8 父串引用。
 * 二分查找避免对数 MB 载荷反复复制前缀，仅对最终 ≤ maxBytes 尾串做 detach。
 */
export function trimUtf8TailSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return detachDisplayText(text);
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = cutTail(text, mid);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return detachDisplayText(best);
}

export interface StreamRingPushResult {
  /** Accepted (possibly truncated) raw frame bytes; 0 if dropped. */
  bytes: number;
  /** True if the incoming frame itself exceeded `maxBytes` and was truncated. */
  itemTruncated: boolean;
  /** Number of frames evicted or dropped during this push. */
  evictedFrames: number;
  /** Total raw bytes evicted during this push (excluding incoming truncation). */
  evictedBytes: number;
  /** True if the incoming frame could not be stored and was dropped. */
  dropped: boolean;
}

export interface BoundedStreamRingOptions<TRaw = string> {
  /** Total retained raw byte budget (UTF-8 bytes when using default string sizer). */
  maxBytes: number;
  /** Maximum retained frame count (default: Infinity). */
  maxFrames?: number;
  /** Custom byte size function; required for non-string items. */
  byteSize?: (raw: TRaw) => number;
  /** Custom hard truncation hook when a single incoming item exceeds `maxBytes`.
   *  When omitted together with `byteSize`, string items default to `trimUtf8TailSafe`. */
  truncate?: (raw: TRaw, maxBytes: number) => TRaw;
}

export interface StreamRingMaterializeOptions<TRaw = string> {
  /** Transform run lazily ONLY on surviving frames inside the requested window. */
  transform?: (raw: TRaw) => string;
  /** Frame separator when joining transformed strings. Default: `'\n'`. */
  separator?: string;
  /** Append trailing separator when non-empty. Default: `false`. */
  trailingSeparator?: boolean;
  /** Max frames to materialize from the chosen anchor. Default: all retained frames. */
  limit?: number;
  /** Anchor for `limit`/`offset`: `'head'` (oldest first) or `'tail'` (newest window, still emitted oldest→newest). */
  from?: 'head' | 'tail';
  /** Skip this many frames from the anchor before collecting. Default: 0. */
  offset?: number;
}

export interface StreamRingWindowResult {
  text: string;
  frameCount: number;
  totalFrames: number;
  droppedCount: number;
  truncated: boolean;
  bytes: number;
}

const DEFAULT_RING_CAPACITY = 16;
const RING_SHRINK_MIN_CAPACITY = 256;

function defaultStringByteSize<TRaw>(raw: TRaw): number {
  if (typeof raw !== 'string') {
    throw new TypeError('BoundedStreamRing requires byteSize option for non-string items');
  }
  return Buffer.byteLength(raw, 'utf8');
}

function defaultStringTransform<TRaw>(raw: TRaw): string {
  return typeof raw === 'string' ? raw : String(raw);
}

/**
 * 环形流式帧缓冲（head/tail 指针，均摊 O(1) push 与淘汰，延迟物化）。
 *
 * 写入阶段只保存原始帧与增量字节账，不执行正则脱敏或整串拼接；
 * 仅在 `materialize()` / `readWindow()` 时对存活窗口按时间序调用 `transform`。
 */
export class BoundedStreamRing<TRaw = string> {
  public readonly maxBytes: number;
  public readonly maxFrames: number;
  private readonly byteSize: (raw: TRaw) => number;
  private readonly truncate?: (raw: TRaw, maxBytes: number) => TRaw;
  private readonly initialCapacity: number;
  private slots: Array<TRaw | undefined>;
  private slotBytes: number[];
  private head = 0;
  private tail = 0;
  private count = 0;
  private totalBytes = 0;
  private _droppedCount = 0;
  private _truncated = false;

  constructor(options: BoundedStreamRingOptions<TRaw>) {
    if (!Number.isFinite(options.maxBytes) || options.maxBytes < 0) {
      throw new RangeError(`BoundedStreamRing maxBytes must be a finite non-negative number, got ${options.maxBytes}`);
    }
    const maxFrames = options.maxFrames ?? Number.POSITIVE_INFINITY;
    if (Number.isNaN(maxFrames) || maxFrames < 0 || (Number.isFinite(maxFrames) && !Number.isInteger(maxFrames))) {
      throw new RangeError(`BoundedStreamRing maxFrames must be a non-negative integer or Infinity, got ${maxFrames}`);
    }
    this.maxBytes = Math.floor(options.maxBytes);
    this.maxFrames = maxFrames;
    this.byteSize = options.byteSize ?? defaultStringByteSize;
    this.truncate =
      options.truncate ??
      (options.byteSize === undefined
        ? (raw: TRaw, limit: number) => (typeof raw === 'string' ? (trimUtf8TailSafe(raw, limit) as TRaw) : raw)
        : undefined);
    this.initialCapacity =
      this.maxFrames === 0
        ? 1
        : Number.isFinite(this.maxFrames)
          ? Math.max(1, Math.min(DEFAULT_RING_CAPACITY, this.maxFrames))
          : DEFAULT_RING_CAPACITY;
    this.slots = new Array<TRaw | undefined>(this.initialCapacity);
    this.slotBytes = new Array<number>(this.initialCapacity).fill(0);
  }

  get length(): number {
    return this.count;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get droppedCount(): number {
    return this._droppedCount;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  push(raw: TRaw): StreamRingPushResult {
    if (this.maxBytes === 0 || this.maxFrames === 0) {
      this._droppedCount += 1;
      this._truncated = true;
      return { bytes: 0, itemTruncated: false, evictedFrames: 1, evictedBytes: 0, dropped: true };
    }

    let value = raw;
    let bytes = Math.max(0, this.byteSize(value));
    let itemTruncated = false;

    if (bytes > this.maxBytes) {
      if (!this.truncate) {
        this._droppedCount += 1;
        this._truncated = true;
        return { bytes: 0, itemTruncated: false, evictedFrames: 1, evictedBytes: 0, dropped: true };
      }
      value = this.truncate(value, this.maxBytes);
      bytes = Math.max(0, this.byteSize(value));
      itemTruncated = true;
      this._truncated = true;
      if (bytes > this.maxBytes) {
        this._droppedCount += 1;
        return { bytes: 0, itemTruncated: true, evictedFrames: 1, evictedBytes: 0, dropped: true };
      }
    }

    let evictedFrames = 0;
    let evictedBytes = 0;
    while (this.count > 0 && (this.count >= this.maxFrames || this.totalBytes + bytes > this.maxBytes)) {
      evictedBytes += this.evictHead();
      evictedFrames += 1;
    }

    if (this.count === this.slots.length) this.grow();
    this.slots[this.tail] = value;
    this.slotBytes[this.tail] = bytes;
    this.tail = (this.tail + 1) % this.slots.length;
    this.count += 1;
    this.totalBytes += bytes;

    if (
      this.slots.length > Math.max(RING_SHRINK_MIN_CAPACITY, this.initialCapacity * 2) &&
      this.count * 4 <= this.slots.length
    ) {
      this.resize(Math.max(this.initialCapacity, this.slots.length >> 1));
    }

    return { bytes, itemTruncated, evictedFrames, evictedBytes, dropped: false };
  }

  readWindow(opts: StreamRingMaterializeOptions<TRaw> = {}): StreamRingWindowResult {
    const transform = opts.transform ?? defaultStringTransform;
    const separator = opts.separator ?? '\n';
    const trailingSeparator = opts.trailingSeparator ?? false;
    const from = opts.from ?? 'head';
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const limit = opts.limit !== undefined ? Math.max(0, Math.floor(opts.limit)) : undefined;

    if (this.count === 0 || limit === 0 || offset >= this.count) {
      return {
        text: '',
        frameCount: 0,
        totalFrames: this.count,
        droppedCount: this._droppedCount,
        truncated: this._truncated || this.count > 0,
        bytes: this.totalBytes,
      };
    }

    let start: number;
    let end: number;
    if (from === 'tail') {
      end = Math.max(0, this.count - offset);
      start = limit === undefined ? 0 : Math.max(0, end - limit);
    } else {
      start = Math.min(this.count, offset);
      end = limit === undefined ? this.count : Math.min(this.count, start + limit);
    }

    const parts: string[] = [];
    const cap = this.slots.length;
    for (let i = start; i < end; i += 1) {
      parts.push(transform(this.slots[(this.head + i) % cap] as TRaw));
    }
    const text =
      parts.length === 0 ? '' : trailingSeparator ? `${parts.join(separator)}${separator}` : parts.join(separator);

    return {
      text,
      frameCount: parts.length,
      totalFrames: this.count,
      droppedCount: this._droppedCount,
      truncated: this._truncated || start > 0 || end < this.count,
      bytes: this.totalBytes,
    };
  }

  materialize(opts?: StreamRingMaterializeOptions<TRaw>): string {
    return this.readWindow(opts).text;
  }

  toArray(): TRaw[] {
    const out = new Array<TRaw>(this.count);
    const cap = this.slots.length;
    for (let i = 0; i < this.count; i += 1) {
      out[i] = this.slots[(this.head + i) % cap] as TRaw;
    }
    return out;
  }

  clear(): void {
    this.slots = new Array<TRaw | undefined>(this.initialCapacity);
    this.slotBytes = new Array<number>(this.initialCapacity).fill(0);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
    this.totalBytes = 0;
    this._droppedCount = 0;
    this._truncated = false;
  }

  private evictHead(): number {
    const b = this.slotBytes[this.head] ?? 0;
    this.slots[this.head] = undefined;
    this.slotBytes[this.head] = 0;
    this.head = (this.head + 1) % this.slots.length;
    this.count -= 1;
    this.totalBytes = Math.max(0, this.totalBytes - b);
    this._droppedCount += 1;
    this._truncated = true;
    return b;
  }

  private grow(): void {
    const doubled = this.slots.length * 2;
    const nextCap = Number.isFinite(this.maxFrames) ? Math.min(this.maxFrames, doubled) : doubled;
    this.resize(Math.max(this.count + 1, nextCap));
  }

  private resize(nextCap: number): void {
    const nextSlots = new Array<TRaw | undefined>(nextCap);
    const nextBytes = new Array<number>(nextCap).fill(0);
    const cap = this.slots.length;
    for (let i = 0; i < this.count; i += 1) {
      const idx = (this.head + i) % cap;
      nextSlots[i] = this.slots[idx];
      nextBytes[i] = this.slotBytes[idx] ?? 0;
    }
    this.slots = nextSlots;
    this.slotBytes = nextBytes;
    this.head = 0;
    this.tail = this.count % nextCap;
  }
}

export interface NetLogIndexOptions<T> {
  /** Maximum retained entries; pushing past this evicts the oldest entries. Default: `NET_LOG_CAP`. */
  maxEntries?: number;
  /** Stable key extractor (default: `entry.id`). Callers must not mutate an entry's id after push. */
  getId?: (entry: T) => string;
}

export interface NetLogPushResult<T> {
  evicted: T[];
  replaced: boolean;
}

/**
 * 有序有界数组 + `Map<string, T>` 双结构同步索引（O(1) `getById` / 淘汰 / 删除 / 清空）。
 * 用于替换 `netLog.find(...)` 线性扫描，并从单一封装消除数组与 Map 失步风险。
 */
export class NetLogIndex<T extends { id: string } = NetBudgetEntry> {
  private readonly maxEntries: number;
  private readonly getId: (entry: T) => string;
  private readonly byId = new Map<string, T>();
  private ordered: T[] = [];
  private head = 0;

  constructor(options: NetLogIndexOptions<T> = {}) {
    const maxEntries = options.maxEntries ?? NET_LOG_CAP;
    if (!Number.isInteger(maxEntries) || maxEntries < 0) {
      throw new RangeError(`NetLogIndex maxEntries must be a non-negative integer, got ${maxEntries}`);
    }
    this.maxEntries = maxEntries;
    this.getId = options.getId ?? ((entry) => entry.id);
  }

  get size(): number {
    return this.byId.size;
  }

  get capacity(): number {
    return this.maxEntries;
  }

  getById(id: string): T | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  push(entry: T): NetLogPushResult<T> {
    if (this.maxEntries === 0) {
      return { evicted: [entry], replaced: false };
    }
    const id = this.getId(entry);
    if (this.byId.has(id)) {
      this.byId.set(id, entry);
      for (let i = this.head; i < this.ordered.length; i += 1) {
        if (this.getId(this.ordered[i]!) === id) {
          this.ordered[i] = entry;
          break;
        }
      }
      return { evicted: [], replaced: true };
    }
    this.ordered.push(entry);
    this.byId.set(id, entry);
    return { evicted: this.evict(this.maxEntries), replaced: false };
  }

  evict(maxEntries: number = this.maxEntries): T[] {
    if (Number.isNaN(maxEntries) || maxEntries < 0) {
      throw new RangeError(`NetLogIndex evict maxEntries must be non-negative, got ${maxEntries}`);
    }
    const limit = Number.isFinite(maxEntries) ? Math.floor(maxEntries) : this.ordered.length - this.head;
    const evicted: T[] = [];
    while (this.ordered.length - this.head > limit) {
      const gone = this.ordered[this.head]!;
      this.ordered[this.head] = undefined as unknown as T;
      this.head += 1;
      this.byId.delete(this.getId(gone));
      evicted.push(gone);
    }
    this.maybeCompact();
    return evicted;
  }

  delete(id: string): T | undefined {
    if (!this.byId.has(id)) return undefined;
    const existing = this.byId.get(id);
    this.byId.delete(id);
    if (this.head < this.ordered.length && this.getId(this.ordered[this.head]!) === id) {
      this.ordered[this.head] = undefined as unknown as T;
      this.head += 1;
      this.maybeCompact();
      return existing;
    }
    for (let i = this.head + 1; i < this.ordered.length; i += 1) {
      if (this.getId(this.ordered[i]!) === id) {
        this.ordered.splice(i, 1);
        this.maybeCompact();
        break;
      }
    }
    return existing;
  }

  clear(): void {
    this.byId.clear();
    this.ordered = [];
    this.head = 0;
  }

  toArray(): T[] {
    return this.ordered.slice(this.head);
  }

  forEach(fn: (entry: T, index: number) => void): void {
    let idx = 0;
    for (let i = this.head; i < this.ordered.length; i += 1) {
      fn(this.ordered[i]!, idx);
      idx += 1;
    }
  }

  *[Symbol.iterator](): IterableIterator<T> {
    for (let i = this.head; i < this.ordered.length; i += 1) {
      yield this.ordered[i]!;
    }
  }

  private maybeCompact(): void {
    if (this.head === 0) return;
    if (this.head >= this.ordered.length) {
      this.ordered = [];
      this.head = 0;
      return;
    }
    if (this.head >= 64 && this.head * 2 >= this.ordered.length) {
      this.ordered = this.ordered.slice(this.head);
      this.head = 0;
    }
  }
}

/**
 * 字节净增长门控：超过高水位线且距上次检查/清理水位净增长达到步长（默认 64KiB）才放行，
 * 避免活跃正文长期停留在高水位附近时每来一帧就全量扫描所有 tab。
 */
export class ByteWatermarkGate {
  private lastCheckedBytes = 0;

  constructor(
    public readonly highWatermark: number,
    public readonly minGrowthBytes: number = GLOBAL_TRIM_STEP_BYTES,
  ) {}

  shouldRun(currentBytes: number): boolean {
    const clamped = Math.max(0, currentBytes);
    if (clamped < this.lastCheckedBytes) this.lastCheckedBytes = clamped;
    if (clamped <= this.highWatermark) return false;
    return clamped - this.lastCheckedBytes >= this.minGrowthBytes;
  }

  record(postTrimBytes: number): void {
    this.lastCheckedBytes = Math.max(0, postTrimBytes);
  }

  reset(): void {
    this.lastCheckedBytes = 0;
  }
}
