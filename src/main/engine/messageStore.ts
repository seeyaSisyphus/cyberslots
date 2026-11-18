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

import { foldMessages, type FoldCtx } from '@shared/messageFold';
import { applyOps, applyOpsTolerant, diffMessages, messagesDigest, type MessageOp } from '@shared/messageOps';
import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { retainCorruptCopy, writeFileAtomic } from '../util/atomicFile';

/** journal 攒批冲刷间隔（流式期的崩溃丢失窗口上限）。 */
const JOURNAL_FLUSH_MS = 250;
/** 快照触发阈值：journal 未快照部分超过该体量即压缩（防长回合 journal 无限增长）。 */
const SNAPSHOT_OPS_THRESHOLD = 2000;
const SNAPSHOT_BYTES_THRESHOLD = 1 * 1024 * 1024;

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
  /** 已产生但尚未写进 journal 文件的 ops。 */
  pendingOps: MessageOp[];
  /** 自上次快照以来 journal 累计的 op 数与估算字节（阈值压缩用）。 */
  journalOps: number;
  journalBytes: number;
  /** 已有快照在链上排队/执行（`snapshot()` 的在飞闸）。
   *  必要性：阈值一旦被越过，`queueJournal` 每个 op 都会再排一个快照 ——
   *  同步突发 1500 条时首次越阈后的 550 条各排一个（实测 605 次全量写）；
   *  流式期则是「单次快照 74ms 窗口内的全部事件」。闸门把这段冗余压成 1 个。 */
  snapInFlight: boolean;
  /** 最近一遍快照的 `pendingOps` 水位：该水位**之前**的 ops 已进快照，
   *  任何后续补写（journal）都必须从水位之后开始，否则 appendText 双倍。 */
  snapshotWatermark: number;
  flushTimer?: ReturnType<typeof setTimeout>;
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
    st.messages = messages.slice();
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.dirty = true;
    this.enqueue(sessionId, st, async () => {
      // 同 snapshot()：epoch/计数都在任务执行时取，扣除在 epoch 分支之外。
      const epoch = st.rev;
      const opsAtStart = st.journalOps;
      const bytesAtStart = st.journalBytes;
      // 同 snapshot()：本遍快照的 pendingOps 水位（整包替换时 st.messages 已整体
      // 换新，此刻缓冲里的 ops 会随快照落地，不得再重复写进新 journal）。
      const pendingAtEpoch = st.pendingOps.length;
      const snapshot = st.messages;
      await this.writeSnapshot(sessionId, snapshot);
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
      st.dirty = false;
      st.pendingOps = [];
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
    for (const [id, st] of this.states) this.flushJournalNow(id, st);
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
  async snapshot(sessionId: string, opts?: { awaitFresh?: boolean }): Promise<void> {
    const st = this.states.get(sessionId);
    if (!st) return;
    // 在飞快照闸：已有快照在链上排队/执行时，本次请求由那一遍覆盖。
    // 必要性（2026-09-29 实测）：阈值一旦被越过，**后续每个事件都会再排一个
    // 快照**（`queueJournal` 每个 op 都判一次阈值）。同步突发 1500 条时首次
    // 越阈后的 550 条各排一个 → 550 次全量写；流式期则是「单次快照 74ms 窗口
    // 内的全部事件」。闸门把「越阈到首次扣除之间」的冗余入队压成 1 个。
    if (st.snapInFlight) {
      if (!opts?.awaitFresh) return;
      // 显式 await：等含在飞 pass 的链排空；若期间有新变更（dirty）则再排一遍，
      // 保证「本次调用时已完成的变更」一定进快照。
      await st.chain.catch(() => undefined);
      if (!st.dirty || st.snapInFlight) return;
    }
    st.snapInFlight = true;
    this.enqueue(sessionId, st, async () => {
      // try/finally 兜住闸门：writeSnapshot/resetJournal 抛错时若不解锁，
      // 该会话将**永不再快照**（journal 无限增长）—— 比崩溃更隐蔽的故障。
      try {
        // 内联冲刷：相位闸已拦住 flushJournalNow 的排队路径，这里的 pendingOps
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
        // **本遍快照的 pendingOps 水位**：此刻仍在缓冲里的 ops（开头冲刷之后新到的）
        // 会随 st.messages 一起进本次快照，但它们**尚未落 journal**。下方补写
        // journal 时只能写**这个水位之后**新到的 —— 否则会把「已进快照的 ops」
        // 重复写进新 journal，崩溃重放时 `appendText` 非幂等（`text + op.text`）
        // 即文本双倍拼接。水位在快照捕获点读，且闸期间只增不减（flush 全被相位闸
        // 拦住，只有本 pass 自己清空 pendingOps）。
        const pendingAtEpoch = st.pendingOps.length;
        st.snapshotWatermark = pendingAtEpoch;
        const snapshot = st.messages;
        await this.writeSnapshot(sessionId, snapshot);
        // 计数扣除**必须在 epoch 分支之外**：流式期 rev 恒变，把它放进分支里
        // 会让计数永不归零 → `queueJournal` 的阈值判据（2000 ops / 1MB）永久
        // 超限 → 退化成「每个引擎事件都排一次全量快照」（2026-09-29 实测主进程
        // 198% CPU / 59.9 MB/s 写入）。扣除留下的是「取快照之后新到的 ops」，
        // 由下一次阈值/回合边界收敛。
        st.journalOps = Math.max(0, st.journalOps - opsAtStart);
        st.journalBytes = Math.max(0, st.journalBytes - bytesAtStart);
        if (st.rev !== epoch) {
          // 链窗口内又有新变更。**此时 journal 里含的是「已进快照的 ops」**：
          // 直接留着会让崩溃重启时重放它们 —— `put` 幂等所以无害，但
          // `appendText` **非幂等**（`text + op.text`），流式期重启即文本双倍
          // 拼接。正确做法：删掉陈旧 journal（快照已含其内容），只补写快照
          // **之后**新到的 ops（水位之后的那些）。
          await this.resetJournal(sessionId);
          st.dirty = true;
          await this.appendPendingInline(sessionId, st, pendingAtEpoch);
          return;
        }
        await this.resetJournal(sessionId);
        st.dirty = false;
        // 成功路径必须消费掉水位内的 ops（审核阻断项 B2，实测 'AAACCC' → 'AAACCCCCC'）：
        // 它们是「内联冲刷之后、epoch 捕获之前」到达的，**已进本遍快照**，但仍留在
        // pendingOps 里。此刻 journal 已重置、dirty=false，下一个冲刷点（250ms
        // flushTimer / turn.ended 的 flush() / 淘汰）会把它们当成新变更写进 journal
        // → 重放时 appendText 非幂等（text + op.text）即双倍拼接。
        // 水位之前的 ops 已进快照 → 丢弃；水位之后的尚未进快照 → 留给 finally 补臂。
        st.pendingOps = st.pendingOps.slice(st.snapshotWatermark);
      } finally {
        // 写盘已完成、计数已扣除 → 解锁。
        st.snapInFlight = false;
        // **补臂**：闸期间 `flushJournalNow` 被拦下时**清掉了 flushTimer 且未重排**，
        // 若此后没有新 op 到达，那些 pendingOps 会一直留在内存（空闲会话落盘窗口
        // 无界，旧行为恒 ≤250ms）。解锁后补一次：此刻闸已关，走正常排队路径。
        // 此刻 `pendingOps` 里只剩「尚未进快照」的 ops（成功路径上面已按水位 slice、
        // `rev !== epoch` 分支已按水位补写过），故无条件补写是安全的。
        if (st.pendingOps.length > 0) {
          this.flushJournalNow(sessionId, st);
        }
        // **阈值复检**（审核次要项 m1）：扣除后若仍超阈值，说明**本遍写盘窗口内**
        // 又到了一大块（>1MB / >2000 ops）。此前只在「下一个 op 到达」时才重新
        // 触发，若会话随即安静，journal 就停在阈值之上（实测 1.47MB > 1MB 阈值）。
        // 这里补一次复检：不会成环 —— 本遍已扣除，残余只可能来自写窗口内新到的
        // ops，下一遍会把它们纳入快照并再次扣除。
        if (
          !st.snapInFlight &&
          (st.journalOps > SNAPSHOT_OPS_THRESHOLD || st.journalBytes > SNAPSHOT_BYTES_THRESHOLD)
        ) {
          void this.snapshot(sessionId);
        }
      }
    });
    await st.chain.catch(() => undefined);
  }

  /** 淘汰内存驻留（快照先行，不变量 1；仅在会话不忙时由 SessionManager 调用）。
   *  返回写链 promise —— 调用方/测试需要等落盘完成时可 await。 */
  evict(sessionId: string): Promise<void> {
    const st = this.states.get(sessionId);
    if (!st) return Promise.resolve();
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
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
              st.pendingOps = [];
            }
          });
      } else {
        st.messages = [];
        st.pendingOps = [];
      }
      return Promise.resolve();
    }

    // **脏会话**：必须先落快照才能丢内存（不变量 1）。快照引用交给写链独占，
    // 写链落地后再释放 state 的数组（提前释放会让 journal 里尚未冲刷的 ops
    // 失去内容来源 —— 实测：数据静默丢失）。
    this.flushJournalNow(sessionId, st);
    const epoch = st.rev;
    const snapshot = st.messages;
    this.enqueue(sessionId, st, async () => {
      await this.writeSnapshot(sessionId, snapshot);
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
        st.pendingOps = [];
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
      st.pendingOps = [];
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
        return;
      }
      const cleanVictim = this.pickVictim(protectId, { cleanOnly: true });
      if (cleanVictim) {
        this.evict(cleanVictim);
        continue; // 干净淘汰同步释放，无需等链
      }
      const victim = this.pickVictim(protectId);
      if (!victim) return; // 只剩保护会话 → 允许超预算
      await this.evict(victim).catch(() => undefined);
    }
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
      pendingOps: [],
      journalOps: 0,
      journalBytes: 0,
      snapInFlight: false,
      snapshotWatermark: 0,
      chain: Promise.resolve(),
    };
  }

  /** ops 入队：先进内存缓冲（250ms 攒批冲刷），过阈值顺手调度快照压缩。 */
  private queueJournal(sessionId: string, st: SessionState, ops: MessageOp[]): void {
    if (ops.length === 0) return;
    st.pendingOps.push(...ops);
    st.dirty = true;
    st.journalOps += ops.length;
    for (const op of ops) st.journalBytes += JSON.stringify(op).length + 1;
    if (!st.flushTimer) {
      st.flushTimer = setTimeout(() => this.flushJournalNow(sessionId, st), JOURNAL_FLUSH_MS);
      st.flushTimer.unref?.();
    }
    if (st.journalOps > SNAPSHOT_OPS_THRESHOLD || st.journalBytes > SNAPSHOT_BYTES_THRESHOLD) {
      void this.snapshot(sessionId);
    }
  }

  /** 把 pendingOps 的**第 from 个起**内联追加进 journal（**不排队**，调用方自持顺序）。
   *  用于快照 pass 内部：相位闸拦住了 flushJournalNow 的排队路径，且 pass 必须
   *  在「快照之前」或「重置 journal 之后」这两个正确时点落盘。
   *
   *  `from` = 本遍快照的水位（`pendingAtEpoch`）：**只写水位之后的 ops**。
   *  水位之前（含）的那些已进本遍快照，若一并写进新 journal，崩溃重放时
   *  `appendText` 非幂等（`text + op.text`）即文本双倍拼接 —— 这是必须守住的
   *  数据安全红线，不是优化。 */
  private appendPendingInline(sessionId: string, st: SessionState, from = 0): Promise<void> {
    if (st.pendingOps.length <= from) {
      st.pendingOps = from > 0 ? [] : st.pendingOps;
      return Promise.resolve();
    }
    const tail = st.pendingOps.slice(from);
    st.pendingOps = [];
    const lines = tail.map((op) => JSON.stringify(op)).join('\n') + '\n';
    mkdirSync(this.dir(), { recursive: true });
    return appendFile(this.journalFile(sessionId), lines, 'utf8');
  }

  /** 立即把缓冲 ops 追加进 journal 文件（串行链尾）。
   *  **相位闸**：有快照在飞时不另起链任务 —— 否则该 flush 会排在快照任务之后
   *  执行，把「已进快照的 ops」重新写进 journal；而 `appendText` **非幂等**
   *  （`messageOps.ts` 是 `text + op.text`），重放即双倍拼接（真数据损坏）。
   *  这些 ops 留给快照 pass 的**内联冲刷**（在快照之前落盘，顺序才正确）。 */
  private flushJournalNow(sessionId: string, st: SessionState): void {
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    if (st.pendingOps.length === 0) return;
    if (st.snapInFlight) return;
    const ops = st.pendingOps;
    const lines = ops.map((op) => JSON.stringify(op)).join('\n') + '\n';
    st.pendingOps = [];
    this.enqueue(sessionId, st, async () => {
      mkdirSync(this.dir(), { recursive: true });
      try {
        await appendFileWithRetry(this.journalFile(sessionId), lines);
      } catch (err) {
        // **落盘彻底失败时把 ops 放回缓冲**（数据安全底线）：这些 op 尚未进入任何
        // 快照，丢弃即永久丢失（本机 b26049dc 会话的 user turnId 序列缺整个 turn 5
        // 就是这类丢失的实证）。放回后由下一次冲刷点重试；重复放回不会双写 ——
        // 失败的 append 没有写进文件，而 `put` 本身幂等、`appendText` 只在成功
        // 写入后才可能被重放（快照水位与 journal 重置的顺序红线不受影响）。
        st.pendingOps = [...ops, ...st.pendingOps];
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

  private async writeSnapshot(sessionId: string, messages: UnifiedMessage[]): Promise<void> {
    mkdirSync(this.dir(), { recursive: true });
    const payload = JSON.stringify(messages);
    await writeFileAtomic(this.snapshotFile(sessionId), payload);
    // 常驻体量随快照同步（供预算判定）：state 可能已被淘汰（写链自持引用），
    // 故经 states 现取，取不到就只更新磁盘、不动内存估算。
    const st = this.states.get(sessionId);
    if (st) st.bytes = payload.length;
  }

  private async resetJournal(sessionId: string): Promise<void> {
    await rm(this.journalFile(sessionId), { force: true });
  }
}
