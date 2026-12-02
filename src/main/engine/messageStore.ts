/**
 * messageStore — 会话消息的**主进程权威存储**：内存数组 + 追加 journal + 降频快照。
 *
 * 为什么存在（2026-09-20 实测事故）：消息持久化此前由渲染层承担——引擎事件经主进程
 * 转发给渲染层，渲染层折叠后每 400ms~2s 把全量数组（大会话 18MB 量级）过 IPC 回传
 * 主进程全量写盘。渲染层一次卡顿/冻结/崩溃，落盘即停摆：引擎与主进程完全健康，
 * 磁盘却停在流式中间快照，手机端轮询读到的就是「截断」。本模块把权威移到主进程：
 * 引擎事件在主进程侧即折叠落库，渲染层只是视图，它的健康状况从此与数据安全无关。
 *
 * 存储模型（每会话两个文件，均在 userData/messages/ 下）：
 *  - `<id>.json`：全量快照（格式与旧版逐字节兼容，所有存量消费方零迁移）；
 *  - `<id>.journal.jsonl`：追加操作日志（一行一个 MessageOp）。
 *
 * 不变量与红线：
 *  1. **未驻留 ⇒ 磁盘快照完整**：淘汰内存前必先快照——磁盘直读方（全局搜索等）
 *     只需看 .json，永远不用追 journal。
 *  2. **快照先于截断**：快照原子写（tmp+rename）完成后才重置 journal，顺序反了
 *     崩溃时 journal 已清而快照是旧的 = 丢数据。
 *  3. **journal 全序可重放**：ops 由 diffMessages 推导（防重排红线在内），加载时
 *     逐行解析、停在首个坏行（容忍崩溃残行）并留证（retainCorruptCopy）。
 *  4. 写路径全部经按会话串行的写链，journal append 与快照永不交错。
 */

import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { appendFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { foldMessages, tryFoldTailAppend, type FoldCtx } from '@shared/messageFold';
import { applyOps, applyOpsTolerant, diffMessages, messagesDigest, type MessageOp } from '@shared/messageOps';
import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { retainCorruptCopy, writeFileAtomic } from '../util/atomicFile';

/** journal 攒批冲刷间隔（流式期的崩溃丢失窗口上限）。 */
const JOURNAL_FLUSH_MS = 250;
/** 快照触发基线阈值：小历史（<=4 MiB）沿用 2000 ops / 1 MiB；大历史按当前快照体量自适应放大，
 *  避免 56 MB 历史每攒 1 MB journal 就触发 ~56 倍写放大。 */
const SNAPSHOT_OPS_THRESHOLD = 2000;
const SNAPSHOT_OPS_MAX_THRESHOLD = 10_000;
const SNAPSHOT_BYTES_THRESHOLD = 1 * 1024 * 1024;
const SNAPSHOT_ADAPTIVE_RATIO = 0.25;
const SNAPSHOT_BYTES_MAX_THRESHOLD = 16 * 1024 * 1024;
/** 大历史自动压缩快照冷却（仅在已有快照 >=4 MiB 时生效；显式 snapshot()/evict() 不受限）。 */
const LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES = 4 * 1024 * 1024;
const AUTO_SNAPSHOT_COOLDOWN_MS = 15_000;
const AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER = 2;
/** 快照与常驻观测日志阈值（超过即 warn 留痕，常态记 debug/低频 info 防刷盘）。 */
const SNAPSHOT_SLOW_WARN_MS = 100;
const SNAPSHOT_STRINGIFY_WARN_MS = 50;
const SNAPSHOT_LARGE_WARN_BYTES = 8 * 1024 * 1024;
const RESIDENT_STATS_INFO_INTERVAL_MS = 5 * 60_000;
const RESIDENT_STATS_WARN_INTERVAL_MS = 60_000;
const RESIDENT_STATS_HEAP_WARN_MB = 512;
const RESIDENT_STATS_SNAP_COUNT_WARN = 10;
const RESIDENT_STATS_SNAP_BYTES_WARN = 32 * 1024 * 1024;

type SnapshotWriteReason = 'explicit' | 'auto' | 'evict' | 'replaceAll';
interface SnapshotWriteMeta {
  reason: SnapshotWriteReason;
  journalOps?: number;
  journalBytes?: number;
}

function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

/** Windows 下 journal 追加的瞬时占用错误（杀软/索引器持句柄）：退避重试。
 *  实证（2026-10-01 本机 `messageStore persist failed` 55 条）：`EPERM: operation
 *  not permitted, open '...journal.jsonl'` 会让**整批 ops 静默丢失** ——
 *  `flushJournalNow` 已在调用前清空 `pendingOps`，重试是这些 ops 唯一的生路。 */
const APPEND_RETRY_DELAYS_MS = [60, 180, 450, 1000];

async function appendFileWithRetry(file: string, lines: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await appendFile(file, lines, 'utf8');
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retriable =
        process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
      if (!retriable || attempt >= APPEND_RETRY_DELAYS_MS.length) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, APPEND_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

function quoteEscaped(raw: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && raw[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

const TAIL_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const TAIL_SCAN_MAX_MESSAGES = 256;

/** 只认对象数组；倒扫时跳过字符串内的括号，损坏或超预算一律按无候选降级。 */
function findLastMessageInSnapshot(
  raw: string,
  accept: (message: UnifiedMessage) => boolean,
): UnifiedMessage | undefined {
  const floor = Math.max(0, raw.length - TAIL_SCAN_MAX_BYTES);
  let candidates = 0;
  let end = raw.length - 1;
  while (end >= floor && raw.charCodeAt(end) <= 32) end--;
  if (raw[end] === ']') end--;
  while (end >= floor) {
    while (end >= floor && raw.charCodeAt(end) <= 32) end--;
    if (end < floor || raw[end] === ']') return undefined;
    if (raw[end] !== '}') return undefined;
    let depth = 0;
    let inString = false;
    let start = -1;
    for (let i = end; i >= floor; i--) {
      const ch = raw[i];
      if (ch === '"' && !quoteEscaped(raw, i)) {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '}') depth++;
      else if (ch === '{') {
        depth--;
        if (depth === 0) {
          start = i;
          break;
        }
      }
    }
    if (start < floor || ++candidates > TAIL_SCAN_MAX_MESSAGES) return undefined;
    let message: UnifiedMessage;
    try {
      message = JSON.parse(raw.slice(start, end + 1)) as UnifiedMessage;
    } catch {
      return undefined;
    }
    if (accept(message)) return message;
    end = start - 1;
    while (end >= floor && raw.charCodeAt(end) <= 32) end--;
    if (raw[end] === ',') end--;
  }
  return undefined;
}

export interface MessageStartupFacts {
  hasHistory: boolean;
  maxTurnId: number;
  message?: UnifiedMessage;
  degraded?: boolean;
}

function factsFromMessages(
  messages: readonly UnifiedMessage[],
  accept: (message: UnifiedMessage) => boolean,
): MessageStartupFacts {
  let maxTurnId = 0;
  for (const message of messages) if (message.turnId > maxTurnId) maxTurnId = message.turnId;
  return { hasHistory: messages.length > 0, maxTurnId, message: messages.findLast(accept) };
}

function maxTurnIdIn(text: string, current: number): number {
  let max = current;
  for (const match of text.matchAll(/"turnId"\s*:\s*(\d+)/g)) {
    const turnId = Number(match[1]);
    if (Number.isSafeInteger(turnId) && turnId <= 10_000_000 && turnId > max) max = turnId;
  }
  return max;
}

async function scanSnapshotFacts(
  file: string,
  accept: (message: UnifiedMessage) => boolean,
): Promise<MessageStartupFacts> {
  let hasHistory = false;
  let maxTurnId = 0;
  let carry = '';
  let tailLength = 0;
  const tailChunks: string[] = [];
  try {
    for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
      const piece = String(chunk);
      if (piece.includes('{')) hasHistory = true;
      maxTurnId = maxTurnIdIn(carry + piece, maxTurnId);
      carry = piece.slice(-32);
      tailChunks.push(piece);
      tailLength += piece.length;
      while (tailLength > TAIL_SCAN_MAX_BYTES && tailChunks.length > 1) {
        tailLength -= tailChunks[0]!.length;
        tailChunks.shift();
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup snapshot read failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  const tail = tailChunks.join('').slice(-TAIL_SCAN_MAX_BYTES);
  return { hasHistory, maxTurnId, message: findLastMessageInSnapshot(tail, accept) };
}

async function scanJournalFacts(
  file: string,
  accept: (message: UnifiedMessage) => boolean,
): Promise<MessageStartupFacts & { blockFallback?: boolean; removedIds?: ReadonlySet<string> }> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup journal read failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  const lines = raw.split('\n');
  const removedIds = new Set<string>();
  let blockFallback = false;
  let message: UnifiedMessage | undefined;
  for (let i = lines.length - 1, scanned = 0; i >= 0 && scanned < TAIL_SCAN_MAX_MESSAGES; i--, scanned++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let op: MessageOp;
    try {
      op = JSON.parse(line) as MessageOp;
    } catch {
      break;
    }
    if (op.op === 'remove') {
      removedIds.add(op.id);
      continue;
    }
    if (op.op === 'truncate') {
      blockFallback = true;
      break;
    }
    if (op.op === 'put' && !removedIds.has(op.id) && accept(op.msg)) {
      message = op.msg;
      break;
    }
  }
  return { hasHistory: lines.some((line) => line.trim().length > 0), maxTurnId: maxTurnIdIn(raw, 0), message, blockFallback, removedIds };
}

interface SessionState {
  messages: UnifiedMessage[];
  /** 修订号：每次变更 +1（缓存失效与对账的单调键）。 */
  rev: number;
  /** 内容最后变更的墙钟时间（用量聚合按时间短路等消费方用——不能把 rev 当时间用）。 */
  lastMutatedAt: number;
  /** 常驻 LRU 的最近使用时刻（`state()` 命中即刷新；淘汰按它取最旧）。 */
  lastUsedAt: number;
  /** 常驻体量估算（加载取快照 JSON 长度、快照时更新）—— 淘汰按字节预算，不按会话数。 */
  bytes: number;
  /** 有未落入快照的变更（journal 里还有有效内容）。 */
  dirty: boolean;
  /** 已产生但尚未写进 journal 文件的预序列化 JSONL 行（避免 queueJournal + flush 双次 stringify）。 */
  pendingLines: string[];
  /** 自上次快照以来 journal 累计的 op 数与估算字节（阈值压缩用）。 */
  journalOps: number;
  journalBytes: number;
  /** 最近一次全量快照落盘时刻与本会话累计快照次数（大历史冷却与诊断观测用）。 */
  lastSnapshotAt: number;
  snapshotCount: number;
  /** 已有快照在链上排队/执行（`snapshot()` 的在飞闸）。
   *  必要性：阈值一旦被越过，`queueJournal` 每个 op 都会再排一个快照 ——
   *  同步突发 1500 条时首次越阈后的 550 条各排一个（实测 605 次全量写）；
   *  流式期则是「单次快照 74ms 窗口内的全部事件」。闸门把这段冗余压成 1 个。 */
  snapInFlight: boolean;
  /** 最近一遍快照的 `pendingLines` 水位：该水位**之前**的 ops 已进快照，
   *  任何后续补写（journal）都必须从水位之后开始，否则 appendText 双倍。 */
  snapshotWatermark: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** 大历史自动压缩快照冷却定时器（冷却到期后复检阈值再决定是否压缩）。 */
  autoSnapTimer?: ReturnType<typeof setTimeout>;
  /** 冷却期间是否收到过非 awaitFresh 显式压缩请求（如大历史 turn.ended）：到期只要仍脏就落一次快照。 */
  deferredCompactPending: boolean;
  /** 按会话串行的写链：journal append 与 snapshot 统一排队，保证顺序。 */
  chain: Promise<void>;
}

/** 加载期整理钩子（孤儿 streaming 收敛、碎段合并等），由 SessionManager 注入；
 *  读路径不再回写磁盘——整理结果标 dirty，随下次快照落地。 */
export type MessageLoadReconcile = (messages: UnifiedMessage[], sessionId: string) => UnifiedMessage[];

export class MessageStore {
  constructor(
    private readonly dir: () => string,
    private readonly reconcile?: MessageLoadReconcile,
    /** 忙碌保护：返回 true 的会话绝不被 LRU 淘汰（在跑回合/在途投递/后台任务等）。
     *  宁可暂时超预算，也不许淘汰正在写的会话 —— 那是数据丢失，不是内存问题。 */
    private readonly protectedFromEvict?: (sessionId: string) => boolean,
  ) {}

  private readonly states = new Map<string, SessionState>();

  /** 常驻上限（双闸：会话数 + 字节预算）。字节闸是主闸 —— 单会话可达数十 MB，
   *  只按条数封顶挡不住「24 个大会话 = 1GB」这种形态（本机实测 514 快照 1283MB）。
   *
   *  **字节按「堆占用」而非磁盘尺寸估**：解析后的对象数组比磁盘 JSON 大约 1.6x
   *  （实测 81MB 快照 → 93MB 堆数组；字符串化时还要再临时翻倍）。预算按磁盘字节
   *  的 1.6 倍折算入账，否则闸门形同虚设（实测 200MB 磁盘闸 → 峰值 1.3GB 堆）。
   *  另留出「一次淘汰 = 一份 JSON.stringify 字符串」的瞬时余量。 */
  private static readonly MAX_RESIDENT_SESSIONS = 16;
  /** 预算按**堆**计：160MB 堆 ≈ 100MB 磁盘快照（1.6x），足够覆盖最活跃的 3~5 个
   *  大会话 + 十余个中等会话，同时把峰值压在 1GB 以内。 */
  private static readonly MAX_RESIDENT_BYTES = 160 * 1024 * 1024;
  /** 磁盘 → 堆的放大系数（预算入账用）。 */
  private static readonly HEAP_BYTES_PER_DISK_BYTE = 1.6;

  /** 已淘汰但写链仍在飞的会话：`state()` 命中即**复活**原对象（同一写链，
   *  天然串行）—— 杜绝「淘汰后立刻重载出第二个 state，两条链并发写同一
   *  snapshot/journal」的数据丢失竞态。写链 settle 后清账。 */
  private readonly pendingEvict = new Map<string, SessionState>();

  /** rev 单调下限（淘汰时记录）：`load()` 归零会让 `r<rev>` 内容戳**回退**，
   *  使 usageRowCache 误命中旧行、手机端签名倒退。 */
  private readonly revFloor = new Map<string, number>();

  /** 快照与常驻统计观测计数（随 writeSnapshot / enforceResidentCapFully 输出结构化日志）。 */
  private totalSnapshots = 0;
  private totalSnapshotBytes = 0;
  private totalSnapshotMs = 0;
  private lastSnapshotMs = 0;
  private lastStringifyMs = 0;
  private lastStatsLogAt = Date.now();
  private snapshotsSinceStats = 0;
  private snapshotBytesSinceStats = 0;
  private maxSnapshotMsSinceStats = 0;
  private maxStringifyMsSinceStats = 0;
  private evictionsSinceStats = 0;

  // ------------------------------------------------------------ 读取

  /** 会话消息（懒加载；返回副本，调用方不得据引用修改内部状态）。 */
  get(sessionId: string): UnifiedMessage[] {
    return this.state(sessionId).messages.slice();
  }

  /** 一次读取启动事实：流式取全历史最大回合号、历史存在性与尾部候选消息。 */
  async readStartupFactsAsync(
    sessionId: string,
    accept: (message: UnifiedMessage) => boolean,
  ): Promise<MessageStartupFacts> {
    const resident = this.states.get(sessionId);
    if (resident) {
      resident.lastUsedAt = Date.now();
      return factsFromMessages(resident.messages, accept);
    }
    const pending = this.pendingEvict.get(sessionId);
    if (pending) await pending.chain.catch(() => undefined);
    const revived = this.states.get(sessionId);
    if (revived) return factsFromMessages(revived.messages, accept);
    const [snapshot, journal] = await Promise.all([
      scanSnapshotFacts(this.snapshotFile(sessionId), accept),
      scanJournalFacts(this.journalFile(sessionId), accept),
    ]);
    const current = this.states.get(sessionId);
    if (current) return factsFromMessages(current.messages, accept);
    const latePending = this.pendingEvict.get(sessionId);
    if (latePending) {
      await latePending.chain.catch(() => undefined);
      return this.readStartupFactsAsync(sessionId, accept);
    }
    return {
      hasHistory: snapshot.hasHistory || journal.hasHistory,
      maxTurnId: Math.max(snapshot.maxTurnId, journal.maxTurnId),
      message: journal.message ?? (journal.blockFallback || journal.removedIds?.has(snapshot.message?.id ?? '') ? undefined : snapshot.message),
      ...(snapshot.degraded || journal.degraded ? { degraded: true as const } : {}),
    };
  }

  revOf(sessionId: string): number {
    return this.state(sessionId).rev;
  }

  /** **不触发加载**的 rev 读取：未驻留返回 undefined。凡「只为比对缓存是否新鲜」
   *  的调用方必须用它 —— 用 revOf 会让一次比对把整份历史 JSON.parse 进堆并
   *  永久常驻（2026-09-29 主进程 OOM 的直接成因：warmup 510 个会话全量驻留 2GB）。 */
  revOfIfResident(sessionId: string): number | undefined {
    return this.states.get(sessionId)?.rev;
  }

  /** 内容最后变更的墙钟时间（驻留会话的 mtime 等价物）。 */
  mutatedAtOf(sessionId: string): number {
    return this.state(sessionId).lastMutatedAt;
  }

  /** **不触发加载**的墙钟读取（未驻留返回 undefined；调用方改用磁盘 mtime）。 */
  mutatedAtOfIfResident(sessionId: string): number | undefined {
    return this.states.get(sessionId)?.lastMutatedAt;
  }

  /** 内容戳 —— **跨驻留态统一**的缓存/对账键：
   *  驻留 = `r<rev>`（rev 经 revFloor 保单调）；未驻留 = 磁盘快照 `m<mtimeMs>:<size>`。
   *  两种形态不得混用（淘汰必先快照 ⇒ 未驻留时磁盘完整，二者等价可靠）。
   *  文件不存在返回 '0'，读取异常返回 undefined（调用方按无戳处理）。 */
  stamp(sessionId: string): string | undefined {
    const st = this.states.get(sessionId) ?? this.pendingEvict.get(sessionId);
    if (st) return `r${st.rev}`;
    return this.diskStamp(sessionId);
  }

  /** **恒为磁盘文件口径**的内容戳（与驻留态无关）：`m<mtimeMs>:<size>`。
   *  用途：驻留期算出的结果也记一份磁盘戳，**冷态查询即可直接命中** ——
   *  否则冷会话每次都判 miss 并重新加载，而加载又挤掉别人，形成「每次查询
   *  全量重解析」的抖动（用量面板跨多会话聚合时尤甚）。 */
  diskStamp(sessionId: string): string | undefined {
    const f = this.snapshotFile(sessionId);
    try {
      if (!existsSync(f)) return '0';
      const s = statSync(f);
      return `m${Math.floor(s.mtimeMs)}:${s.size}`;
    } catch {
      return undefined;
    }
  }

  /** 轻量对账摘要（count:lastId:totalChars）：委托 @shared/messageOps
   *  单一真源（渲染层视图对账用同一实现，防口径分叉）。 */
  digestOf(sessionId: string): string {
    return messagesDigest(this.state(sessionId).messages);
  }

  /** 是否已在内存（SessionManager 的淘汰/统计判定用）。 */
  isResident(sessionId: string): boolean {
    return this.states.has(sessionId);
  }

  /** 在飞淘汰写链尚未落地前的版本号（防冷态读到淘汰前旧快照文件）。 */
  pendingEvictRev(sessionId: string): number | undefined {
    return this.pendingEvict.get(sessionId)?.rev;
  }

  // ------------------------------------------------------------ 折叠与直写

  /** 折叠一条事件进权威数组，返回产出的 ops（供随事件下发渲染层视图）。 */
  fold(sessionId: string, event: EngineEvent, ctx?: FoldCtx): MessageOp[] {
    const st = this.state(sessionId);
    const fast = tryFoldTailAppend(st.messages, event);
    if (fast) {
      st.messages = fast.next;
      st.rev += 1;
      st.lastMutatedAt = Date.now();
      this.queueJournal(sessionId, st, fast.ops);
      return fast.ops;
    }
    const next = foldMessages(st.messages, event, ctx);
    if (next === st.messages) return [];
    const ops = diffMessages(st.messages, next);
    st.messages = next;
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, ops);
    return ops;
  }

  /** 直写：尾部追加一条消息（系统公告、用户消息、赛马结果卡等）。
   *  **按 id 幂等**：同 id 已存在 = 原位替换（announceUser 回显与 prompt 落库
   *  双通道以同一 messageId 到达是合法形态），绝不重复入列。 */
  append(sessionId: string, msg: UnifiedMessage): void {
    const st = this.state(sessionId);
    const existing = st.messages.findIndex((m) => m.id === msg.id);
    if (existing >= 0) {
      if (st.messages[existing] === msg) return;
      const arr = st.messages.slice();
      arr[existing] = msg;
      st.messages = arr;
      st.rev += 1;
    st.lastMutatedAt = Date.now();
      this.queueJournal(sessionId, st, [{ op: 'put', id: msg.id, afterId: null, msg }]);
      return;
    }
    const last = st.messages[st.messages.length - 1];
    const op: MessageOp = { op: 'put', id: msg.id, afterId: last?.id ?? null, msg };
    st.messages = [...st.messages, msg];
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [op]);
  }

  /** 直写：按 id 删除一条（goal 设置失败回滚乐观气泡等）。不存在 = false。 */
  remove(sessionId: string, id: string): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    st.messages = st.messages.filter((m) => m.id !== id);
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [{ op: 'remove', id }]);
    return true;
  }

  /** 直写：按 id 原位更新（审批应答回填、planImplemented 标记等）。找不到 = no-op。 */
  patch(sessionId: string, id: string, updater: (m: UnifiedMessage) => UnifiedMessage): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    const next = updater(st.messages[idx]!);
    if (next === st.messages[idx]) return false;
    const arr = st.messages.slice();
    arr[idx] = next;
    st.messages = arr;
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [{ op: 'put', id, afterId: null, msg: next }]);
    return true;
  }

  /** 直写：截断到指定消息（含）之后全部删除（undo 形态）。找不到锚 = false。 */
  truncateAfter(sessionId: string, afterId: string): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === afterId);
    if (idx < 0) return false;
    st.messages = st.messages.slice(0, idx + 1);
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    this.queueJournal(sessionId, st, [{ op: 'truncate', afterId }]);
    return true;
  }

  /** 整包替换（fork/切引擎的历史复制：新会话直接落全量快照，无 journal 积压）。 */
  replaceAll(sessionId: string, messages: UnifiedMessage[]): void {
    const st = this.state(sessionId);
    this.clearAutoSnapTimer(st);
    st.messages = messages.slice();
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.dirty = true;
    this.enqueue(sessionId, st, async () => {
      // 同 snapshot()：epoch/计数都在任务执行时取，扣除在 epoch 分支之外。
      const epoch = st.rev;
      const opsAtStart = st.journalOps;
      const bytesAtStart = st.journalBytes;
      // 同 snapshot()：本遍快照的 pendingLines 水位（整包替换时 st.messages 已整体
      // 换新，此刻缓冲里的 ops 会随快照落地，不得再重复写进新 journal）。
      const pendingAtEpoch = st.pendingLines.length;
      const snapshot = st.messages;
      await this.writeSnapshot(sessionId, snapshot, {
        reason: 'replaceAll',
        journalOps: opsAtStart,
        journalBytes: bytesAtStart,
      });
      st.journalOps = Math.max(0, st.journalOps - opsAtStart);
      st.journalBytes = Math.max(0, st.journalBytes - bytesAtStart);
      if (st.rev !== epoch) {
        // 链执行窗口内又有新变更。**journal 里含的是「已进快照的 ops」**：
        // 留着会在崩溃重放时让 `appendText`（非幂等）双倍拼接。与 snapshot()
        // 同法：删掉陈旧 journal，只补写快照**之后**新到的 ops。
        await this.resetJournal(sessionId);
        st.dirty = true;
        await this.appendPendingInline(sessionId, st, pendingAtEpoch);
        return;
      }
      await this.resetJournal(sessionId);
      // 审慎处理 await resetJournal 期间新到的 ops：只剥离已进本遍快照的 pendingAtEpoch 之前部分，
      // 新到的保留并立即补写进新 journal，避免无条件清空导致丢数据或误标 clean。
      st.pendingLines = st.pendingLines.slice(pendingAtEpoch);
      if (st.rev !== epoch || st.pendingLines.length > 0) {
        st.dirty = true;
        if (st.pendingLines.length > 0) {
          await this.appendPendingInline(sessionId, st, 0);
        }
      } else {
        st.dirty = false;
      }
    });
  }

  // ------------------------------------------------------------ 落盘

  /** 立即冲刷该会话 journal（turn.ended / 退出前等关键节点）。 */
  flush(sessionId: string): void {
    const st = this.states.get(sessionId);
    if (!st) return;
    this.flushJournalNow(sessionId, st);
  }

  /** 等该会话的写链落地（直写点需要「写完了再应答」语义时用）。
   *  **含在飞淘汰**：淘汰后 state 已摘表，但其快照写链可能仍在跑 —— 只认
   *  `states` 会让调用方误以为已落盘（退出前 flush 尤其致命）。 */
  whenIdle(sessionId: string): Promise<void> {
    return (this.states.get(sessionId) ?? this.pendingEvict.get(sessionId))?.chain ?? Promise.resolve();
  }

  /** 全量冲刷 + 等写链落地（应用退出前调用）。
   *  刻意**不**顺手快照：journal 本身就是完整的崩溃恢复体（重放可还原），
   *  退出时逐会话快照会让大历史会话拖慢退出；快照由 turn.ended/淘汰/阈值负责。 */
  async flushAll(): Promise<void> {
    for (const [id, st] of this.states) {
      this.clearAutoSnapTimer(st);
      this.flushJournalNow(id, st);
    }
    // 在飞淘汰同样要等：它们的快照写链尚未落地，漏等会在退出路径丢尾部数据
    // （evict 现在由常驻预算高频触发，不再是 close/suspend 的稀有时刻）。
    await Promise.allSettled([
      ...[...this.states.values()].map((st) => st.chain),
      ...[...this.pendingEvict.values()].map((st) => st.chain),
    ]);
  }

  /** 全量快照（原子写 .json 完成后才重置 journal —— 顺序红线），串行链尾执行。
   *
   *  `opts.awaitFresh`（默认 false）：**显式调用方**（如 `markPlanImplemented` 的
   *  「await 返回 ⇒ .json 已含该变更」契约）必须置 true —— 此时若已有快照在飞，
   *  不能直接返回：本次调用前完成的变更可能不在那一遍的捕获点内。做法是先等链
   *  排空（含在飞 pass），若期间产生了未落盘变更（dirty）则再排一遍。
   *  阈值路径（`queueJournal` 触发）保持 false：那里重复调用是冗余的，合并掉正是
   *  在飞闸的目的（否则同步突发 1500 条会排 550 个全量快照）。 */
  async snapshot(sessionId: string, opts?: { awaitFresh?: boolean; reason?: SnapshotWriteReason }): Promise<void> {
    const st = this.states.get(sessionId);
    if (!st) return;
    const reason = opts?.reason ?? 'explicit';
    // 大历史（>=4 MiB 且已有磁盘快照）的非 awaitFresh 压缩（含 turn.ended 触发）：
    //  1) 干净态直接零写入跳过（避免 58 MB 空转 stringify/重写）；
    //  2) 15s 冷却窗内且 journal 未破 2x 硬上限时：立即冲刷 journal 保障崩溃安全，并延后到冷却到期再压快照。
    if (!opts?.awaitFresh && st.bytes >= LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES && st.lastSnapshotAt > 0) {
      if (!st.dirty) return;
      const { bytes: bytesLimit } = this.snapshotThresholds(st.bytes);
      const hardBytesLimit = bytesLimit * AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER;
      const elapsed = Date.now() - st.lastSnapshotAt;
      if (elapsed < AUTO_SNAPSHOT_COOLDOWN_MS && st.journalBytes <= hardBytesLimit) {
        this.flushJournalNow(sessionId, st);
        st.deferredCompactPending = true;
        this.armAutoSnapTimer(sessionId, st, AUTO_SNAPSHOT_COOLDOWN_MS - elapsed);
        return;
      }
    }
    this.clearAutoSnapTimer(st);
    // 在飞快照闸：已有快照在链上排队/执行时，本次请求由那一遍覆盖。
    if (st.snapInFlight) {
      await st.chain.catch(() => undefined);
      if (!opts?.awaitFresh) return;
      // 竞态防线（P0）：await 期间若被 evict() 摘出 states，严禁在已淘汰的 st 上再排 S2
      // （evict 尾部会置空 st.messages = []，再排快照会把磁盘 .json 覆盖成 []）；
      // 等 evict 自己的写链落地即可满足 awaitFresh。
      if (this.states.get(sessionId) !== st) {
        await st.chain.catch(() => undefined);
        return;
      }
      if (!st.dirty) return;
      // 若上一遍的 finally 已同步启动新一轮压缩（必然捕获本调用前全部变更），等它落地即可满足 M1。
      if (st.snapInFlight) {
        await st.chain.catch(() => undefined);
        return;
      }
    }
    st.snapInFlight = true;
    this.enqueue(sessionId, st, async () => {
      // try/finally 兜住闸门：writeSnapshot/resetJournal 抛错时若不解锁，
      // 该会话将**永不再快照**（journal 无限增长）—— 比崩溃更隐蔽的故障。
      try {
        // 内联冲刷：相位闸已拦住 flushJournalNow 的排队路径，这里的 pendingLines
        // 必须由本 pass 在**快照之前**落盘 —— 顺序红线（journal 先含全部 ops，
        // 快照才可覆盖它；反了就是「快照含 op 而 journal 没有」的不可重放态）。
        await this.appendPendingInline(sessionId, st);
        // epoch 与快照都在**任务执行时**取（而非调用时）：两者必须同源，否则
        // 「调用后、执行前」到达的 ops 会被误判成「已在快照里」（快照其实含它们，
        // epoch 却是旧的 → 无谓地保留 journal），或反过来把未入快照的 ops 清账。
        const epoch = st.rev;
        // 取快照时点的计数：本遍快照已含这部分内容（st.messages 与随后的
        // JSON.stringify 同处一个同步块，中间不会插进新 op）。
        const opsAtStart = st.journalOps;
        const bytesAtStart = st.journalBytes;
        // **本遍快照的 pendingLines 水位**：此刻仍在缓冲里的 ops（开头冲刷之后新到的）
        // 会随 st.messages 一起进本次快照，但它们**尚未落 journal**。下方补写
        // journal 时只能写**这个水位之后**新到的 —— 否则会把「已进快照的 ops」
        // 重复写进新 journal，崩溃重放时 `appendText` 非幂等（`text + op.text`）
        // 即文本双倍拼接。水位在快照捕获点读，且闸期间只增不减（flush 全被相位闸
        // 拦住，只有本 pass 自己清空 pendingLines）。
        const pendingAtEpoch = st.pendingLines.length;
        st.snapshotWatermark = pendingAtEpoch;
        const snapshot = st.messages;
        await this.writeSnapshot(sessionId, snapshot, {
          reason,
          journalOps: opsAtStart,
          journalBytes: bytesAtStart,
        });
        // 计数扣除**必须在 epoch 分支之外**：流式期 rev 恒变，把它放进分支里
        // 会让计数永不归零 → `queueJournal` 的阈值判据永久超限 → 退化成
        // 「每个引擎事件都排一次全量快照」（2026-09-29 实测主进程 198% CPU / 59.9 MB/s 写入）。
        st.journalOps = Math.max(0, st.journalOps - opsAtStart);
        st.journalBytes = Math.max(0, st.journalBytes - bytesAtStart);
        if (st.rev !== epoch) {
          // 链窗口内又有新变更。**此时 journal 里含的是「已进快照的 ops」**：
          // 删掉陈旧 journal（快照已含其内容），只补写快照**之后**新到的 ops（水位之后的那些）。
          await this.resetJournal(sessionId);
          st.dirty = true;
          await this.appendPendingInline(sessionId, st, pendingAtEpoch);
          return;
        }
        await this.resetJournal(sessionId);
        // 成功路径必须消费掉水位内的 ops（审核阻断项 B2）；若 await resetJournal 期间
        // 又有新 op 到达（rev !== epoch 或 pendingLines 水位后非空），必须保持 dirty=true，
        // 防止被读路径误判干净而跳过快照直接淘汰（违反不变量 1）。
        st.pendingLines = st.pendingLines.slice(st.snapshotWatermark);
        st.dirty = st.rev !== epoch || st.pendingLines.length > 0;
      } finally {
        // 写盘已完成、计数已扣除 → 解锁。
        st.snapInFlight = false;
        // **补臂**：闸期间 `flushJournalNow` 被拦下时**清掉了 flushTimer 且未重排**，
        // 解锁后补一次，确保未进快照的 ops 不会无限期留在内存。
        if (st.pendingLines.length > 0) {
          this.flushJournalNow(sessionId, st);
        }
        // **阈值复检**（审核次要项 m1）：统一经自适应阈值 + 大历史冷却调度，防止慢快照窗内连环重写。
        this.maybeScheduleAutoSnapshot(sessionId, st);
      }
    });
    await st.chain.catch(() => undefined);
  }

  /** 淘汰内存驻留（快照先行，不变量 1；仅在会话不忙时由 SessionManager 调用）。
   *  返回写链 promise —— 调用方/测试需要等落盘完成时可 await。 */
  evict(sessionId: string): Promise<void> {
    const st = this.states.get(sessionId);
    if (!st) return Promise.resolve();
    this.evictionsSinceStats += 1;
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    this.clearAutoSnapTimer(st);
    // rev 单调下限：`load()` 会从 0 起算，内容戳因此回退（缓存误命中/签名倒退）。
    const floor = this.revFloor.get(sessionId) ?? 0;
    if (st.rev > floor) this.revFloor.set(sessionId, st.rev);
    // **干净会话（绝大多数）**：无需快照，同步释放即可。这条快路径必须存在 ——
    // 否则常驻上限会被「在飞淘汰」计数卡住而无法收敛（实测：同步遍历 60 个大会话
    // 时淘汰停滞，常驻涨到 58 个、堆峰值 1.5GB）。
    if (!st.dirty) {
      this.states.delete(sessionId);
      // 有快照 pass 排队时不得立即置空（审核阻断项 B3，实测磁盘快照被清成 []）：
      // pass 在**执行时**才取 st.messages，先置空会让它把空数组写进快照，而
      // journal 已在上一遍被重置 → 无恢复来源。改为推迟到该 pass 落地之后释放。
      if (st.snapInFlight) {
        void st.chain
          .catch(() => undefined)
          .then(() => {
            if (!this.states.has(sessionId)) {
              st.messages = [];
              st.pendingLines = [];
            }
          });
      } else {
        st.messages = [];
        st.pendingLines = [];
      }
      return Promise.resolve();
    }

    // **脏会话**：必须先落快照才能丢内存（不变量 1）。快照引用交给写链独占，
    // 写链落地后再释放 state 的数组（提前释放会让 journal 里尚未冲刷的 ops
    // 失去内容来源 —— 实测：数据静默丢失）。
    this.flushJournalNow(sessionId, st);
    const epoch = st.rev;
    const opsAtStart = st.journalOps;
    const bytesAtStart = st.journalBytes;
    const snapshot = st.messages;
    this.enqueue(sessionId, st, async () => {
      await this.writeSnapshot(sessionId, snapshot, {
        reason: 'evict',
        journalOps: opsAtStart,
        journalBytes: bytesAtStart,
      });
      if (st.rev !== epoch) {
        // 淘汰窗口内又变更：快照已落后，journal 必须保留（不变量 1 靠下一次
        // 淘汰/回合边界快照收敛），dirty 如实保持。
        st.dirty = true;
        return;
      }
      await this.resetJournal(sessionId);
      st.dirty = false;
      st.journalOps = 0;
      st.journalBytes = 0;
      // 写链已落地 → 此刻释放数组是安全的（快照与 journal 都已固化）。
      // 但**复活过的对象绝不能清**（审核阻断项 B1，实测数据丢失）：淘汰在飞期间
      // state() 命中 pendingEvict 会复活原对象并摘出 pendingEvict，此后它已在
      // states 里被正常读写；无条件置空会抹掉复活后的内容，下一次快照把整段历史
      // 写成空（journal 已重置 → 无恢复来源）。以「是否仍在 states」为判据。
      if (!this.states.has(sessionId)) {
        st.messages = [];
        st.pendingLines = [];
      }
    });
    // 写链在飞期间必须留在 pendingEvict：否则 `state()` 会重新 load 出第二份
    // state，与旧链并发写同一 snapshot/journal（互相覆盖 = 丢数据）。
    // 复活时（`state()` 命中 pendingEvict）从磁盘重载 —— 数组已交给写链独占，
    // 这里不能把引用还回去（还了就等于没释放）。
    this.states.delete(sessionId);
    this.pendingEvict.set(sessionId, st);
    const settled = st.chain
      .catch(() => undefined)
      .then(() => {
        if (this.pendingEvict.get(sessionId) === st) this.pendingEvict.delete(sessionId);
        if (this.revFloor.get(sessionId) === undefined || st.rev > (this.revFloor.get(sessionId) ?? 0)) {
          this.revFloor.set(sessionId, st.rev);
        }
      });
    // 返回**包含快照落地**的 promise：调用方 await 后即可从磁盘读到最新内容
    // （返回排入前的 st.chain 会让紧随其后的 get() 读到旧快照 —— 实测数据"消失"）。
    return settled;
  }

  /** 删除会话：连快照、journal 与 undo 备份一起清（修复 .undo-bak 孤儿残留）。 */
  async delete(sessionId: string): Promise<void> {
    // 在飞淘汰的会话也在此收口：先等其写链落地再删文件，否则迟到的快照写会把
    // 刚删掉的文件重新造出来（孤儿复活）。
    const pending = this.pendingEvict.get(sessionId);
    if (pending) {
      await pending.chain.catch(() => undefined);
      this.pendingEvict.delete(sessionId);
    }
    const st = this.states.get(sessionId);
    if (st) {
      if (st.flushTimer) clearTimeout(st.flushTimer);
      this.clearAutoSnapTimer(st);
      st.pendingLines = [];
      st.dirty = false;
      await st.chain.catch(() => undefined);
      this.states.delete(sessionId);
    }
    const base = this.snapshotFile(sessionId).replace(/\.json$/, '');
    for (const f of [`${base}.json`, `${base}.journal.jsonl`, `${base}.undo-bak.json`]) {
      try {
        await rm(f, { force: true });
      } catch (err) {
        log.warn('messageStore', 'delete file failed', { file: f, err: String(err) });
      }
    }
  }

  // ------------------------------------------------------------ 内部实现

  private snapshotFile(sessionId: string): string {
    return join(this.dir(), `${sessionId}.json`);
  }

  private journalFile(sessionId: string): string {
    return join(this.dir(), `${sessionId}.journal.jsonl`);
  }

  /** 懒加载：快照 + journal 重放 + 加载期整理（同步读盘，与旧 getMessages 同形态）。 */
  private state(sessionId: string): SessionState {
    const hit = this.states.get(sessionId);
    if (hit) {
      hit.lastUsedAt = Date.now();
      return hit;
    }
    // 淘汰取消：写链还在飞的会话被重新访问 → 复活**原对象**（同一写链，天然串行）。
    const reviving = this.pendingEvict.get(sessionId);
    if (reviving) {
      this.pendingEvict.delete(sessionId);
      reviving.lastUsedAt = Date.now();
      this.states.set(sessionId, reviving);
      return reviving;
    }
    const st = this.load(sessionId);
    st.lastUsedAt = Date.now();
    this.states.set(sessionId, st);
    // 载入即纳入预算，但**只淘汰干净会话**（零 IO、同步释放）：
    //   脏会话淘汰要 JSON.stringify 整份历史 + 原子写（单会话实测 74ms / 3–5MB）。
    //   读路径（手机端 `session.digests` / `getMessagesTail`、全局搜索等）会在一次
    //   请求里连续加载多个会话，若允许它淘汰脏会话，就形成自激回路：
    //     读 → 加载 → 淘汰脏会话（全量写）→ 内容戳由 `r<rev>` 翻转为磁盘
    //     `m<mtime>:<size>` → `digests` 缓存失效 → 再读 → 再淘汰 …
    //   2026-09-30 实测：读 RPC 0.23/s ↔ 快照重写 0.65/s、写 26.5 MB/s。
    //   脏会话的淘汰留给 30s sweep（`SessionManager` 的 idleAdapterSweep）与
    //   写路径 —— 预算仍会收敛，只是不在读放大期做重活。
    this.evictCleanForBudget(sessionId);
    return st;
  }

  /** 读路径专用的预算闸：**只**淘汰干净会话（零 IO），脏会话一律留给 sweep。
   *  与 `enforceResidentCap` 的区别就是绝不走脏分支 —— 那是读放大的根源。
   *  循环至收敛（审核次要项 m2）：一次读放大载入 N 个会话时，只淘汰 1 个会让
   *  常驻在载入完成前一直超预算（干净淘汰零 IO，循环廉价）。 */
  private evictCleanForBudget(protectId?: string): void {
    for (let guard = 0; guard < 64; guard++) {
      if (
        this.states.size <= MessageStore.MAX_RESIDENT_SESSIONS &&
        this.residentBytes() <= MessageStore.MAX_RESIDENT_BYTES
      ) {
        return;
      }
      const cleanVictim = this.pickVictim(protectId, { cleanOnly: true });
      if (!cleanVictim) return; // 只剩脏会话/保护会话 → 交给 sweep
      this.evict(cleanVictim);
    }
  }

  /** 常驻预算闸（会话数 + 字节双闸）。只在**非保护**会话里按 LRU 取受害者；
   *  受害者不足时宁可暂时超预算（在跑的会话绝不可淘汰）。`protectId` 恒排除。 */
  enforceResidentCap(protectId?: string): void {
    if (
      this.states.size <= MessageStore.MAX_RESIDENT_SESSIONS &&
      this.residentBytes() <= MessageStore.MAX_RESIDENT_BYTES
    ) {
      return;
    }
    // 优先淘汰**干净**会话（同步释放、零 IO）：这类淘汰不受在飞上限约束，
    // 保证常驻上限能即时收敛。脏会话要写整份快照（单会话可达 80MB 磁盘 /
    // 130MB 堆），同时最多放行 2 个，避免大对象叠加成 GB 级峰值
    // （实测：不限量时同步遍历 60 个大会话峰值 1.4GB）。
    //
    // 干净会话**循环淘汰至收敛**（审核主要项 M1）：此前每 tick 只淘汰 1 个，
    // 一次读放大载入 N 个会话后常驻可长时间停在数百 MB～GB（实测 200 个 3MB
    // 会话 → 916MB，5 个 tick 只降到 893MB，收敛需约 100 分钟）。干净淘汰零 IO、
    // 同步释放，循环是廉价的；脏会话仍严格限 2 个在飞（见下）。
    for (let guard = 0; guard < 64; guard++) {
      if (
        this.states.size <= MessageStore.MAX_RESIDENT_SESSIONS &&
        this.residentBytes() <= MessageStore.MAX_RESIDENT_BYTES
      ) {
        return;
      }
      const cleanVictim = this.pickVictim(protectId, { cleanOnly: true });
      if (!cleanVictim) break;
      this.evict(cleanVictim);
    }
    const cleanVictim = this.pickVictim(protectId, { cleanOnly: true });
    if (cleanVictim) {
      this.evict(cleanVictim);
      return;
    }
    if (this.pendingEvict.size >= 2) return;
    const victim = this.pickVictim(protectId);
    if (!victim) return; // 全是保护会话 → 允许超预算
    this.evict(victim);
  }

  /** **收敛式**预算闸（30s sweep 用）：循环淘汰直到回到预算内。
   *
   *  为什么需要它（审核主要项 M1，2026-09-30 实测）：`enforceResidentCap` 每次
   *  调用只淘汰 1 个脏会话（脏分支有「同时最多 2 个在飞」的硬闸，防大对象叠加成
   *  GB 峰值）。而读路径改为只淘汰干净会话后，脏会话全靠 30s sweep 回收 ——
   *  实测 200 个 3MB 会话（加载期 reconcile 标脏，即真实形态）→ 常驻 916MB
   *  （预算 160MB），5 个 tick 只降到 893MB，收敛需约 100 分钟，期间无界超预算。
   *
   *  这里按「淘汰 → **等写链落地** → 再淘汰」串行推进：在飞数仍受 2 的闸约束
   *  （不会同时 stringify 多个大会话），但一个 tick 内能把积压清完。
   *  每次淘汰约 74ms（5MB 会话），200 个约 15s —— 在 30s tick 内可收敛。 */
  async enforceResidentCapFully(protectId?: string): Promise<void> {
    // 上限 512 次：防御性护栏，避免 pickVictim 语义变化导致死循环。
    for (let guard = 0; guard < 512; guard++) {
      if (
        this.states.size <= MessageStore.MAX_RESIDENT_SESSIONS &&
        this.residentBytes() <= MessageStore.MAX_RESIDENT_BYTES
      ) {
        break;
      }
      const cleanVictim = this.pickVictim(protectId, { cleanOnly: true });
      if (cleanVictim) {
        this.evict(cleanVictim);
        continue; // 干净淘汰同步释放，无需等链
      }
      const victim = this.pickVictim(protectId);
      if (!victim) break; // 只剩保护会话 → 允许超预算
      await this.evict(victim).catch(() => undefined);
    }
    this.maybeLogResidentStats();
  }

  /** 按需淘汰（warmup 自清等）：保护会话与在飞淘汰一律跳过。 */
  evictIfIdle(sessionId: string): void {
    if (!this.states.has(sessionId)) return;
    if (this.pendingEvict.has(sessionId)) return;
    if (this.protectedFromEvict?.(sessionId)) return;
    this.evict(sessionId);
  }

  /** 常驻体量（**按堆估算**，供预算判定与观测）：磁盘字节 × 放大系数。 */
  residentBytes(): number {
    let sum = 0;
    for (const st of this.states.values()) sum += st.bytes * MessageStore.HEAP_BYTES_PER_DISK_BYTE;
    return sum;
  }

  /** 常驻诊断快照（主进程定期日志用）：定位「内存又涨了」时先看这三个数。 */
  residentStats(): { sessions: number; bytes: number; pendingEvict: number; revFloor: number } {
    return {
      sessions: this.states.size,
      bytes: Math.round(this.residentBytes()),
      pendingEvict: this.pendingEvict.size,
      revFloor: this.revFloor.size,
    };
  }

  /** 快照写盘累积诊断（次数、总字节、耗时、最近一次耗时）。 */
  snapshotStats(): {
    count: number;
    totalBytes: number;
    totalMs: number;
    lastMs: number;
    lastStringifyMs: number;
  } {
    return {
      count: this.totalSnapshots,
      totalBytes: this.totalSnapshotBytes,
      totalMs: Math.round(this.totalSnapshotMs * 10) / 10,
      lastMs: Math.round(this.lastSnapshotMs * 10) / 10,
      lastStringifyMs: Math.round(this.lastStringifyMs * 10) / 10,
    };
  }

  /** 周期性消费 residentStats() 与主进程 heap 指标：常态每 5 分钟 info，一旦超预算/高频快照/高堆占即按 60s 节流 warn。 */
  private maybeLogResidentStats(): void {
    const now = Date.now();
    const elapsed = now - this.lastStatsLogAt;
    const stats = this.residentStats();
    const mem = process.memoryUsage();
    const heapUsedMb = toMb(mem.heapUsed);
    const elevated =
      stats.bytes > MessageStore.MAX_RESIDENT_BYTES ||
      heapUsedMb >= RESIDENT_STATS_HEAP_WARN_MB ||
      this.snapshotsSinceStats >= RESIDENT_STATS_SNAP_COUNT_WARN ||
      this.snapshotBytesSinceStats >= RESIDENT_STATS_SNAP_BYTES_WARN;
    const minInterval = elevated ? RESIDENT_STATS_WARN_INTERVAL_MS : RESIDENT_STATS_INFO_INTERVAL_MS;
    if (elapsed < minInterval) return;

    this.lastStatsLogAt = now;
    const payload = {
      ...stats,
      heapUsedMb,
      heapTotalMb: toMb(mem.heapTotal),
      rssMb: toMb(mem.rss),
      externalMb: toMb(mem.external),
      snapshots: this.snapshotsSinceStats,
      snapshotBytes: this.snapshotBytesSinceStats,
      maxSnapshotMs: Math.round(this.maxSnapshotMsSinceStats * 10) / 10,
      maxStringifyMs: Math.round(this.maxStringifyMsSinceStats * 10) / 10,
      evictions: this.evictionsSinceStats,
      windowMs: elapsed,
    };
    this.snapshotsSinceStats = 0;
    this.snapshotBytesSinceStats = 0;
    this.maxSnapshotMsSinceStats = 0;
    this.maxStringifyMsSinceStats = 0;
    this.evictionsSinceStats = 0;
    if (elevated) log.warn('messageStore', 'resident stats elevated', payload);
    else log.info('messageStore', 'resident stats', payload);
  }

  private pickVictim(protectId?: string, opts?: { cleanOnly?: boolean }): string | undefined {
    let best: string | undefined;
    let bestAt = Infinity;
    for (const [id, st] of this.states) {
      if (id === protectId) continue;
      if (this.pendingEvict.has(id)) continue;
      if (opts?.cleanOnly && st.dirty) continue;
      if (this.protectedFromEvict?.(id)) continue;
      if (st.lastUsedAt < bestAt) {
        bestAt = st.lastUsedAt;
        best = id;
      }
    }
    return best;
  }

  private load(sessionId: string): SessionState {
    let messages: UnifiedMessage[] = [];
    let snapshotCorrupt = false;
    /** 常驻体量估算：快照原始字节（最接近堆占用的可观测量，且零额外开销）。 */
    let snapshotBytes = 0;
    const snapFile = this.snapshotFile(sessionId);
    if (existsSync(snapFile)) {
      try {
        const raw = readFileSync(snapFile, 'utf8');
        snapshotBytes = raw.length;
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) messages = parsed as UnifiedMessage[];
      } catch (err) {
        // 快照损坏：留证后从空快照起放 journal —— 注意 journal 里快照后的增量
        // （appendText/原位替换）锚在快照内容上，只能宽容重放、能捞多少捞多少。
        snapshotCorrupt = true;
        log.error('messageStore', 'snapshot corrupt, keep evidence and replay journal', { sessionId }, err);
        retainCorruptCopy(snapFile);
      }
    }
    const jrnFile = this.journalFile(sessionId);
    let replayedJournal = false;
    if (existsSync(jrnFile)) {
      let badTail = false;
      try {
        const lines = readFileSync(jrnFile, 'utf8').split('\n');
        const ops: MessageOp[] = [];
        for (const line of lines) {
          const t = line.trim();
          if (!t) continue;
          try {
            ops.push(JSON.parse(t) as MessageOp);
          } catch {
            // 崩溃残行/损坏行：停在这里，之前已解析的 ops 仍是合法前缀。
            badTail = true;
            break;
          }
        }
        if (ops.length > 0) {
          replayedJournal = true;
          if (snapshotCorrupt) {
            messages = applyOpsTolerant(messages, ops, (op) => {
              log.warn('messageStore', 'snapshot lost journal anchor; salvaging complete message', {
                sessionId,
                messageId: op.id,
                afterId: op.afterId,
              });
              return 'append';
            });
          } else {
            // 快照完好 + 锚丢失 = 中间丢 op 的真损坏： strict 重放，抛错则保快照。
            try {
              messages = applyOps(messages, ops);
            } catch (err) {
              badTail = true;
              log.error('messageStore', 'journal strict replay failed; keep snapshot only', { sessionId }, err);
            }
          }
        }
      } catch (err) {
        log.error('messageStore', 'journal read failed', { sessionId }, err);
      }
      if (badTail) {
        log.warn('messageStore', 'journal has corrupt tail/anchor; evidence retained', { sessionId });
        retainCorruptCopy(jrnFile);
      }
    }
    let reconciled = false;
    if (this.reconcile) {
      try {
        const next = this.reconcile(messages, sessionId);
        if (next !== messages) {
          messages = next;
          reconciled = true;
        }
      } catch (err) {
        log.error('messageStore', 'load reconcile failed', { sessionId }, err);
      }
    }
    return {
      messages,
      // rev 必须**单调**：归零会让 `r<rev>` 内容戳回退，usageRowCache 误命中旧行、
      // 手机端签名倒退（跨驻留态缓存键因此统一为 stamp()，rev 仅是同驻留态内的版本）。
      rev: this.revFloor.get(sessionId) ?? 0,
      lastMutatedAt: Date.now(),
      lastUsedAt: Date.now(),
      bytes: snapshotBytes,
      // 整理若有改动 → 标 dirty 随下次快照落地（读路径不回写磁盘：此处只标脏，
      // 真正落盘交给随后的 turn.ended / 淘汰 / 阈值快照）。
      // ⚠ 必须如实标脏：恒 false 会让整理结果**永不落盘**（`evict` 只在 dirty
      // 时快照），于是每次加载都重跑同一份整理 —— 对幂等格无碍，对
      // 「累计口径 → 逐回合增量」这类**依赖原始形态**的修复则是灾难：
      // 内存已是增量、磁盘仍是累计，修复按磁盘原始形态重跑一次，磁盘值被
      // 当成「本次的累计快照」再差分一遍（值被连乘削掉）。见
      // `claude/cumulativeUsageRepair`。
      // journal 重放同样标脏：淘汰前必须把增量固化进快照，维持「未驻留 ⇒ 快照完整」。
      dirty: reconciled || replayedJournal,
      pendingLines: [],
      journalOps: 0,
      journalBytes: 0,
      lastSnapshotAt: 0,
      snapshotCount: 0,
      snapInFlight: false,
      snapshotWatermark: 0,
      deferredCompactPending: false,
      chain: Promise.resolve(),
    };
  }

  private clearAutoSnapTimer(st: SessionState): void {
    if (st.autoSnapTimer) {
      clearTimeout(st.autoSnapTimer);
      st.autoSnapTimer = undefined;
    }
    st.deferredCompactPending = false;
  }

  private armAutoSnapTimer(sessionId: string, st: SessionState, remainingMs: number): void {
    if (st.autoSnapTimer) return;
    const delay = Math.max(50, remainingMs);
    st.autoSnapTimer = setTimeout(() => {
      st.autoSnapTimer = undefined;
      const cur = this.states.get(sessionId);
      if (cur !== st) return;
      if (cur.deferredCompactPending) {
        cur.deferredCompactPending = false;
        if (cur.dirty && !cur.snapInFlight) {
          void this.snapshot(sessionId, { reason: 'auto' });
        }
        return;
      }
      this.maybeScheduleAutoSnapshot(sessionId, cur);
    }, delay);
    st.autoSnapTimer.unref?.();
  }

  private snapshotThresholds(snapshotBytes: number): { ops: number; bytes: number } {
    const bytes = Math.min(
      SNAPSHOT_BYTES_MAX_THRESHOLD,
      Math.max(SNAPSHOT_BYTES_THRESHOLD, Math.round(snapshotBytes * SNAPSHOT_ADAPTIVE_RATIO)),
    );
    const scale = bytes / SNAPSHOT_BYTES_THRESHOLD;
    const ops = Math.min(
      SNAPSHOT_OPS_MAX_THRESHOLD,
      Math.max(SNAPSHOT_OPS_THRESHOLD, Math.round(SNAPSHOT_OPS_THRESHOLD * scale)),
    );
    return { ops, bytes };
  }

  /** 自动压缩快照调度：按当前快照体量自适应阈值 + 大历史（>=4 MiB）最小冷却间隔。 */
  private maybeScheduleAutoSnapshot(sessionId: string, st: SessionState): void {
    if (st.snapInFlight) return;
    const { ops: opsLimit, bytes: bytesLimit } = this.snapshotThresholds(st.bytes);
    if (st.journalOps <= opsLimit && st.journalBytes <= bytesLimit) return;

    if (st.bytes >= LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES && st.lastSnapshotAt > 0) {
      const hardBytesLimit = bytesLimit * AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER;
      const elapsed = Date.now() - st.lastSnapshotAt;
      if (elapsed < AUTO_SNAPSHOT_COOLDOWN_MS && st.journalBytes <= hardBytesLimit) {
        this.armAutoSnapTimer(sessionId, st, AUTO_SNAPSHOT_COOLDOWN_MS - elapsed);
        return;
      }
    }
    this.clearAutoSnapTimer(st);
    void this.snapshot(sessionId, { reason: 'auto' });
  }

  /** ops 入队：预序列化进内存缓冲（250ms 攒批冲刷），过自适应阈值顺手调度快照压缩。 */
  private queueJournal(sessionId: string, st: SessionState, ops: MessageOp[]): void {
    if (ops.length === 0) return;
    let addedBytes = 0;
    for (const op of ops) {
      const line = JSON.stringify(op);
      st.pendingLines.push(line);
      addedBytes += line.length + 1;
    }
    st.dirty = true;
    st.journalOps += ops.length;
    st.journalBytes += addedBytes;
    if (!st.flushTimer) {
      st.flushTimer = setTimeout(() => this.flushJournalNow(sessionId, st), JOURNAL_FLUSH_MS);
      st.flushTimer.unref?.();
    }
    this.maybeScheduleAutoSnapshot(sessionId, st);
  }

  /** 把 pendingLines 的**第 from 个起**内联追加进 journal（**不排队**，调用方自持顺序）。
   *  `from` = 本遍快照的水位（`pendingAtEpoch`）：**只写水位之后的 ops**。
   *  写盘彻底失败时放回缓冲头并标脏，与 flushJournalNow 保持同等数据安全底线。 */
  private async appendPendingInline(sessionId: string, st: SessionState, from = 0): Promise<void> {
    if (st.pendingLines.length <= from) {
      if (from > 0) st.pendingLines = [];
      return;
    }
    const tail = st.pendingLines.slice(from);
    st.pendingLines = [];
    const lines = tail.join('\n') + '\n';
    mkdirSync(this.dir(), { recursive: true });
    try {
      await appendFileWithRetry(this.journalFile(sessionId), lines);
    } catch (err) {
      st.pendingLines = [...tail, ...st.pendingLines];
      st.dirty = true;
      throw err;
    }
  }

  /** 立即把缓冲 ops 追加进 journal 文件（串行链尾）。 */
  private flushJournalNow(sessionId: string, st: SessionState): void {
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    if (st.pendingLines.length === 0) return;
    if (st.snapInFlight) return;
    const batch = st.pendingLines;
    const lines = batch.join('\n') + '\n';
    st.pendingLines = [];
    this.enqueue(sessionId, st, async () => {
      mkdirSync(this.dir(), { recursive: true });
      try {
        await appendFileWithRetry(this.journalFile(sessionId), lines);
      } catch (err) {
        // 落盘彻底失败时把原序列放回缓冲头，由下次冲刷点重试。
        st.pendingLines = [...batch, ...st.pendingLines];
        st.dirty = true;
        throw err;
      }
    });
  }

  private enqueue(sessionId: string, st: SessionState, run: () => Promise<void>): void {
    const next = st.chain.then(run, run);
    st.chain = next;
    next.catch((err) => {
      // 落盘失败只记日志（与旧 saveMessages 同口径：best-effort，不炸引擎事件流）。
      log.error('messageStore', 'persist failed', { sessionId }, err);
    });
  }

  private async writeSnapshot(
    sessionId: string,
    messages: UnifiedMessage[],
    meta?: SnapshotWriteMeta,
  ): Promise<void> {
    mkdirSync(this.dir(), { recursive: true });
    const t0 = performance.now();
    const payload = JSON.stringify(messages);
    const stringifyMs = performance.now() - t0;
    await writeFileAtomic(this.snapshotFile(sessionId), payload);
    const writeMs = performance.now() - t0;
    const bytes = payload.length;
    // 常驻体量与冷却时钟随快照同步：state 可能已被淘汰，现取不到只记全局观测。
    const st = this.states.get(sessionId);
    let sessionCount = 1;
    if (st) {
      st.bytes = bytes;
      st.lastSnapshotAt = Date.now();
      st.snapshotCount += 1;
      sessionCount = st.snapshotCount;
    }
    this.totalSnapshots += 1;
    this.totalSnapshotBytes += bytes;
    this.totalSnapshotMs += writeMs;
    this.lastSnapshotMs = writeMs;
    this.lastStringifyMs = stringifyMs;
    this.snapshotsSinceStats += 1;
    this.snapshotBytesSinceStats += bytes;
    if (writeMs > this.maxSnapshotMsSinceStats) this.maxSnapshotMsSinceStats = writeMs;
    if (stringifyMs > this.maxStringifyMsSinceStats) this.maxStringifyMsSinceStats = stringifyMs;

    const slowOrLarge =
      writeMs >= SNAPSHOT_SLOW_WARN_MS ||
      stringifyMs >= SNAPSHOT_STRINGIFY_WARN_MS ||
      bytes >= SNAPSHOT_LARGE_WARN_BYTES;
    const mem = slowOrLarge ? process.memoryUsage() : undefined;
    const data = {
      sessionId,
      reason: meta?.reason ?? 'explicit',
      count: this.totalSnapshots,
      sessionCount,
      messages: messages.length,
      bytes,
      stringifyMs: Math.round(stringifyMs * 10) / 10,
      writeMs: Math.round(writeMs * 10) / 10,
      ...(meta?.journalOps !== undefined ? { journalOps: meta.journalOps } : {}),
      ...(meta?.journalBytes !== undefined ? { journalBytes: meta.journalBytes } : {}),
      ...(mem ? { heapUsedMb: toMb(mem.heapUsed), rssMb: toMb(mem.rss) } : {}),
    };
    if (slowOrLarge) log.warn('messageStore', 'snapshot written (slow or large)', data);
    else log.debug('messageStore', 'snapshot written', data);
  }

  private async resetJournal(sessionId: string): Promise<void> {
    await rm(this.journalFile(sessionId), { force: true });
  }
}
