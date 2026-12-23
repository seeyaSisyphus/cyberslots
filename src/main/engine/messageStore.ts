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

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { SessionMessagesTailResult } from '@shared/ipc';
import { foldMessages, tryFoldTailAppend, type FoldCtx } from '@shared/messageFold';
import { diffMessages, MessageDigestAccumulator, type MessageOp } from '@shared/messageOps';
import { sliceRecentTurns } from '@shared/turnSlice';
import type { EngineEvent, SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { PerfBudgetViolationError } from '@shared/channelPerfPolicy';
import { isTerminalToolStatus } from '@shared/workflowSettle';
import { PERF_BUDGETS, PERF_SLOW_OPS_PER_WINDOW, PERF_THROTTLE_MS, perfLoggingEnabled } from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';

import { log } from '../log/logger';
import { reportPersistError, writeJsonArrayStringsAtomic } from '../util/atomicFile';
import { normalizeKeepTurns, readRecentTurnsFromSnapshotFile } from './messageTailReader';
import {
  appendJournalFileWithRetry,
  collectFlushPassChains,
  computeFileStampAsync,
  diskFullStampFromStats,
  factsFromMessages,
  isAnyStateBusyForFlush,
  latestMtimeFromStats,
  readColdRecoveryAsync,
  readRawSnapshotAndJournalAsync,
  readRecentTurnsWithJournalAsync,
  replaySnapshotAndJournal,
  scanJournalFacts,
  scanSnapshotFacts,
  scanSnapshotTailSatisfying,
  type MessageLoadReconcile,
  type MessageStartupFacts,
} from './messageStoreRecovery';
import {
  copyTranscriptSidecars,
  hasOffloadableTranscript,
  hydrateMessagesTranscriptsAsync,
  guardUnoffloadedLargeFields,
  hydrateMessagesTranscriptsSync,
  isSafeSessionId,
  isSafeSidecarRef,
  logLargeKnownSubfieldsIfNeeded,
  offloadTerminalTranscripts,
  projectMessagesForDesktop,
  readTranscriptSidecarAsync,
  readTranscriptSidecarSync,
  rehydrateToolCardForFoldSync,
  transcriptSidecarDir,
  type ToolCallMsg,
} from './transcriptSidecar';

export type { MessageLoadReconcile, MessageStartupFacts };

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
/** 存量旧快照首次冷加载命中可外置终态大转录后的后台一次性瘦身延迟（ms）：
 *  既避开 warmup 瞬时扫描即淘汰的短命读，又让用户打开的旧大会话迅速释放百 MB 级堆与磁盘体积。 */
const LEGACY_OFFLOAD_DELAY_MS = 100;
/** 快照与常驻观测日志阈值（超过即 warn 留痕，常态记 debug/低频 info 防刷盘）。 */
const SNAPSHOT_SLOW_WARN_MS = 100;
const SNAPSHOT_STRINGIFY_WARN_MS = 50;
const SNAPSHOT_LARGE_WARN_BYTES = 8 * 1024 * 1024;
const RESIDENT_STATS_INFO_INTERVAL_MS = 5 * 60_000;
const RESIDENT_STATS_WARN_INTERVAL_MS = 60_000;
const RESIDENT_STATS_HEAP_WARN_MB = 512;
const RESIDENT_STATS_SNAP_COUNT_WARN = 10;
const RESIDENT_STATS_SNAP_BYTES_WARN = 32 * 1024 * 1024;

type SnapshotWriteReason = 'explicit' | 'auto' | 'evict' | 'replaceAll' | 'reconciled' | 'legacy-offload';
interface SnapshotWriteMeta {
  reason: SnapshotWriteReason;
  journalOps?: number;
  journalBytes?: number;
  offloadedCards?: number;
  offloadedBytes?: number;
}

interface SnapshotPrecomputed {
  itemsJson: readonly string[];
  stringifyMs: number;
}

export interface MessageStoreReclaimResult {
  cleanEvicted: number;
  queuedNow: number;
  completedDelta: number;
  scheduled: number;
  pending: number;
  completed: number;
  failed: number;
}

function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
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
  /** 存量旧快照的一次性终态大转录外置定时器（淘汰/删除/退出前立即清理）。 */
  legacyOffloadTimer?: ReturnType<typeof setTimeout>;
  /** 冷却期间是否收到过非 awaitFresh 显式压缩请求（如大历史 turn.ended）：到期只要仍脏就落一次快照。 */
  deferredCompactPending: boolean;
  /** 加载期 reconcile 改写过内容：下一次非 awaitFresh 快照允许一次性绕过大历史 15s 冷却落盘。 */
  reconciledPending?: boolean;
  /** 精确 4 元增量摘要累加器（与 messagesDigest 严格同源，O(1) 回答 turn.ended 对账）。 */
  digestAcc?: MessageDigestAccumulator;
  /** 按会话串行的写链：journal append 与 snapshot 统一排队，保证顺序。 */
  chain: Promise<void>;
}

export interface ColdReadMessagesResult {
  messages: UnifiedMessage[];
  stamp: string;
  resident: boolean;
  mtimeMs?: number;
  degraded?: boolean;
}

/** 加载期整理钩子（孤儿 streaming 收敛、碎段合并等），由 SessionManager 注入；
 *  读路径不再回写磁盘——整理结果标 dirty，随下次快照落地。 */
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

  /** 异步冷加载单飞表：并发 `getAsync` / `getForDesktopAsync` 共享同一读盘 Promise。 */
  private readonly loadingStates = new Map<string, Promise<SessionState>>();
  /** 会话删除代次与正在删除集合：拦截「删会话并发在飞异步读盘」把已删会话重新塞回 states 或复活文件。 */
  private readonly deleteGen = new Map<string, number>();
  private readonly deleting = new Set<string>();
  /** 在途 `getRecentTurnsForDesktopAsync` 会话令牌集：仅标记本会话被 delete() 命中，不受无关会话删除波及。 */
  private readonly activeTailReads = new Map<string, Set<{ abortedByDelete: boolean }>>();
  /** 会话状态代次：同步加载/复活/写入/快照/淘汰/删除时单调递增，防 `stateAsync` 写回陈旧读盘结果。 */
  private readonly stateGen = new Map<string, number>();
  /** 后台存量转录瘦身并发闸（一次最多压 1 个旧大会话，防止多会话冷切换触发堆/IO 尖峰）。 */
  private static readonly MAX_CONCURRENT_LEGACY_OFFLOADS = 1;
  private activeLegacyOffloads = 0;
  private readonly legacyOffloadQueue: string[] = [];
  /** 内存压力单并发脏会话异步淘汰队列与真实成败计数（完成前绝不虚报 reclaimed）。 */
  private readonly dirtyDrainQueue: string[] = [];
  private dirtyDrainActive = false;
  private dirtyDrainPromise: Promise<void> | null = null;
  private dirtyDrainScheduled = 0;
  private dirtyDrainCompleted = 0;
  private dirtyDrainReportedCompleted = 0;
  private dirtyDrainFailed = 0;
  private shuttingDown = false;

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
  private coldLoadsSinceStats = 0;
  private maxColdLoadMsSinceStats = 0;
  private coldLoadBytesSinceStats = 0;
  private evictionRevivalsSinceStats = 0;
  private coldLoadWarnsSinceStats = 0;
  private lastColdLoadWarnAt = Number.NEGATIVE_INFINITY;
  private totalColdLoads = 0;
  private totalColdLoadBytes = 0;
  private maxColdLoadMs = 0;
  private totalEvictionRevivals = 0;

  // ------------------------------------------------------------ 读取

  /** 会话消息（懒加载；返回副本，调用方不得据引用修改内部状态）。 */
  get(sessionId: string): UnifiedMessage[] {
    return this.state(sessionId).messages.slice();
  }

  /** 非阻塞读取内存已加载消息；未冷加载过则返回 undefined（绝不触发同步磁盘 IO）。 */
  peekLoaded(sessionId: string): UnifiedMessage[] | undefined {
    return this.states.get(sessionId)?.messages.slice();
  }

  /** 会话消息（异步冷加载，避免主进程主线程在首次读大快照时同步阻塞磁盘 IO）。 */
  async getAsync(sessionId: string): Promise<UnifiedMessage[]> {
    const cold = this.isColdLoad(sessionId);
    const startedAt = perfNow();
    const state = await this.stateAsync(sessionId);
    if (cold) this.noteColdLoad(sessionId, startedAt, state);
    return state.messages.slice();
  }

  /** 桌面渲染层水合专用读取：异步冷加载 + 终态大转录按需剥离（首次打开未瘦身旧会话同样秒传）。 */
  async getForDesktopAsync(sessionId: string): Promise<UnifiedMessage[]> {
    const cold = this.isColdLoad(sessionId);
    const startedAt = perfNow();
    const st = await this.stateAsync(sessionId);
    if (cold) this.noteColdLoad(sessionId, startedAt, st);
    return projectMessagesForDesktop(st.messages);
  }

  /** 实况卡片专用轻量尾段读取：只返最近 `maxTurns`（默认 2）轮消息，冷态局部读文件尾且不污染常驻缓存。 */
  async getRecentTurnsForDesktopAsync(sessionId: string, maxTurns = 2): Promise<SessionMessagesTailResult> {
    const keepTurns = normalizeKeepTurns(maxTurns);
    const empty: SessionMessagesTailResult = { messages: [], omittedTurns: 0, hasEarlier: false, complete: true };
    const tailToken = { abortedByDelete: false };
    let tokenSet = this.activeTailReads.get(sessionId);
    if (!tokenSet) {
      tokenSet = new Set();
      this.activeTailReads.set(sessionId, tokenSet);
    }
    tokenSet.add(tailToken);

    const sliceResident = (messages: readonly UnifiedMessage[]): SessionMessagesTailResult => {
      const sliced = sliceRecentTurns(messages, keepTurns);
      return {
        messages: projectMessagesForDesktop(sliced.messages),
        omittedTurns: sliced.omittedTurns,
        hasEarlier: sliced.omittedTurns > 0,
        complete: sliced.omittedCount === 0,
      };
    };

    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (this.deleting.has(sessionId) || tailToken.abortedByDelete) return empty;
        const delGenAtStart = this.deleteGen.get(sessionId) ?? 0;
        const stateGenAtStart = this.stateGen.get(sessionId) ?? 0;

        const resident = this.states.get(sessionId);
        if (resident) {
          resident.lastUsedAt = Date.now();
          return sliceResident(resident.messages);
        }
        const pending = this.pendingEvict.get(sessionId);
        if (pending) {
          await pending.chain.catch(() => undefined);
          if (
            this.deleting.has(sessionId) ||
            tailToken.abortedByDelete ||
            (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart
          ) {
            return empty;
          }
          continue;
        }
        const inflight = this.loadingStates.get(sessionId);
        if (inflight) {
          const st = await inflight;
          if (
            this.deleting.has(sessionId) ||
            tailToken.abortedByDelete ||
            (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart
          ) {
            return empty;
          }
          if (this.states.get(sessionId) !== st) continue;
          return sliceResident(st.messages);
        }

        let hasJournal = false;
        try {
          const jrnStat = await stat(this.journalFile(sessionId));
          hasJournal = jrnStat.size > 0;
        } catch {
          hasJournal = false;
        }

        if (this.deleting.has(sessionId) || tailToken.abortedByDelete) return empty;
        const reconcileFn = this.reconcile ? (msgs: UnifiedMessage[]) => this.reconcile!(msgs, sessionId) : undefined;
        const tail = hasJournal
          ? await readRecentTurnsWithJournalAsync(
              this.snapshotFile(sessionId),
              this.journalFile(sessionId),
              keepTurns,
              reconcileFn,
            )
          : await readRecentTurnsFromSnapshotFile(this.snapshotFile(sessionId), keepTurns, reconcileFn);
        if (
          this.deleting.has(sessionId) ||
          tailToken.abortedByDelete ||
          (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart
        ) {
          return empty;
        }
        const racedResident = this.states.get(sessionId);
        if (racedResident) {
          racedResident.lastUsedAt = Date.now();
          return sliceResident(racedResident.messages);
        }
        const latePending = this.pendingEvict.get(sessionId);
        if (latePending) {
          await latePending.chain.catch(() => undefined);
          continue;
        }
        const lateInflight = this.loadingStates.get(sessionId);
        if (lateInflight) {
          const st = await lateInflight;
          if (
            this.deleting.has(sessionId) ||
            tailToken.abortedByDelete ||
            (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart
          ) {
            return empty;
          }
          if (this.states.get(sessionId) !== st) continue;
          return sliceResident(st.messages);
        }
        if ((this.stateGen.get(sessionId) ?? 0) !== stateGenAtStart) {
          continue;
        }
        if (tail) return tail;
        break;
      }

      // 无 journal 快路径全部重试耗尽或文件损坏超出局部窗口：走只读非驻留冷读核（不写入 states，守契约 797）。
      const coldFallback = await this.readMessagesColdAsync(sessionId);
      if (this.deleting.has(sessionId) || tailToken.abortedByDelete) return empty;
      if (coldFallback.degraded) {
        return { messages: [], omittedTurns: null, hasEarlier: true, complete: false };
      }
      return sliceResident(coldFallback.messages);
    } finally {
      tokenSet.delete(tailToken);
      if (tokenSet.size === 0 && this.activeTailReads.get(sessionId) === tokenSet) {
        this.activeTailReads.delete(sessionId);
      }
    }
  }

  /**
   * 共享只读非驻留冷读核：绝不写入 `this.states`！
   * 四态分派（resident / pendingEvict / loadingStates / cold），并发期间复核 deleteGen / stateGen / pendingEvictRev / 磁盘戳。
   */
  async readMessagesColdAsync(sessionId: string): Promise<ColdReadMessagesResult> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.deleting.has(sessionId)) {
        return { messages: [], stamp: '0', resident: false };
      }
      const delGenAtStart = this.deleteGen.get(sessionId) ?? 0;
      const stateGenAtStart = this.stateGen.get(sessionId) ?? 0;

      const resident = this.states.get(sessionId);
      if (resident) {
        return { messages: resident.messages.slice(), stamp: `r${resident.rev}`, resident: true };
      }
      const pending = this.pendingEvict.get(sessionId);
      if (pending) {
        await pending.chain.catch(() => undefined);
        continue;
      }
      const inflight = this.loadingStates.get(sessionId);
      if (inflight) {
        const st = await inflight;
        if (this.deleting.has(sessionId) || (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart) {
          return { messages: [], stamp: '0', resident: false };
        }
        if (this.states.get(sessionId) !== st) continue;
        return { messages: st.messages.slice(), stamp: `r${st.rev}`, resident: true };
      }

      const cold = await readColdRecoveryAsync({
        sessionId,
        snapFile: this.snapshotFile(sessionId),
        jrnFile: this.journalFile(sessionId),
        reconcile: this.reconcile,
      });
      if (this.deleting.has(sessionId) || (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart) {
        return { messages: [], stamp: '0', resident: false };
      }
      const lateResident = this.states.get(sessionId);
      if (lateResident) {
        return { messages: lateResident.messages.slice(), stamp: `r${lateResident.rev}`, resident: true };
      }
      if (
        this.pendingEvict.has(sessionId) ||
        this.loadingStates.has(sessionId) ||
        (this.stateGen.get(sessionId) ?? 0) !== stateGenAtStart
      ) {
        continue;
      }

      const [postSnap, postJrn] = await Promise.all([
        computeFileStampAsync(this.snapshotFile(sessionId)),
        computeFileStampAsync(this.journalFile(sessionId), { emptyAsZero: true }),
      ]);
      if (
        postSnap.stamp !== cold.snapStamp ||
        postJrn.stamp !== cold.jrnStamp ||
        this.pendingEvict.has(sessionId) ||
        (this.stateGen.get(sessionId) ?? 0) !== stateGenAtStart
      ) {
        continue;
      }

      const stamp = `c:${cold.snapStamp ?? 'u'}|${cold.jrnStamp ?? 'u'}`;
      return {
        messages: cold.messages,
        stamp,
        resident: false,
        mtimeMs: cold.latestMtimeMs,
        ...(cold.degraded ? { degraded: true } : {}),
      };
    }

    const fallbackResident = this.states.get(sessionId);
    if (fallbackResident) {
      return { messages: fallbackResident.messages.slice(), stamp: `r${fallbackResident.rev}`, resident: true };
    }
    return { messages: [], stamp: '0', resident: false, degraded: true };
  }

  /** 异步读取跨驻留态内容戳（零同步 fs、零 states 写入；冷态包含 journal 戳防陈旧命中）。 */
  async readMessagesStampAsync(sessionId: string): Promise<string | undefined> {
    const st = this.states.get(sessionId) ?? this.pendingEvict.get(sessionId);
    if (st) return `r${st.rev}`;
    const [snap, jrn] = await Promise.all([
      computeFileStampAsync(this.snapshotFile(sessionId)),
      computeFileStampAsync(this.journalFile(sessionId), { emptyAsZero: true }),
    ]);
    if (snap.stamp === undefined || jrn.stamp === undefined) return undefined;
    return jrn.stamp === '0' ? snap.stamp : `${snap.stamp}|${jrn.stamp}`;
  }

  /** 无 journal 冷快照的有界反向摘要扫描（不满足条件返回 null，绝不误报空 plan）。 */
  async scanColdDigestTailAsync(
    sessionId: string,
    isSatisfied: (reversed: readonly UnifiedMessage[], sawUser: boolean) => boolean,
  ): Promise<{ messages: UnifiedMessage[]; stamp: string } | null> {
    if (this.states.has(sessionId) || this.pendingEvict.has(sessionId) || this.deleting.has(sessionId)) return null;
    const delGenAtStart = this.deleteGen.get(sessionId) ?? 0;
    const stateGenAtStart = this.stateGen.get(sessionId) ?? 0;
    const [snapMeta, jrnMeta] = await Promise.all([
      computeFileStampAsync(this.snapshotFile(sessionId)),
      computeFileStampAsync(this.journalFile(sessionId), { emptyAsZero: true }),
    ]);
    if (jrnMeta.stamp !== '0' || snapMeta.stamp === undefined) return null;
    if (snapMeta.stamp === '0') return { messages: [], stamp: '0' };
    const scan = await scanSnapshotTailSatisfying(this.snapshotFile(sessionId), isSatisfied);
    if (!scan) return null;
    const [postSnap, postJrn] = await Promise.all([
      computeFileStampAsync(this.snapshotFile(sessionId)),
      computeFileStampAsync(this.journalFile(sessionId), { emptyAsZero: true }),
    ]);
    if (
      this.deleting.has(sessionId) ||
      (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart ||
      this.states.has(sessionId) ||
      this.pendingEvict.has(sessionId) ||
      (this.stateGen.get(sessionId) ?? 0) !== stateGenAtStart ||
      postSnap.stamp !== snapMeta.stamp ||
      postJrn.stamp !== '0'
    ) {
      return null;
    }
    return { messages: scan.messages, stamp: snapMeta.stamp };
  }

  /** 按需异步读取单张工具卡的完整子代理转录（支持内联与外置侧车，数据零截断）。 */
  async readTranscriptAsync(
    sessionId: string,
    messageId: string,
  ): Promise<SubagentTranscriptEntry[] | undefined> {
    const st = await this.stateAsync(sessionId);
    const msg = st.messages.find(
      (m): m is ToolCallMsg => m.kind === 'tool_call' && m.id === messageId,
    );
    const progress = msg?.content?.progress;
    if (!progress) return undefined;
    if (progress.transcript?.length) return progress.transcript;
    if (isSafeSidecarRef(progress.transcriptRef)) {
      return readTranscriptSidecarAsync(this.dir(), sessionId, progress.transcriptRef);
    }
    return undefined;
  }

  /** 按需同步读取单张工具卡的完整子代理转录（供同步主进程路径如手机 messageBody 使用）。 */
  readTranscriptSync(sessionId: string, messageId: string): SubagentTranscriptEntry[] | undefined {
    const st = this.state(sessionId);
    const msg = st.messages.find(
      (m): m is ToolCallMsg => m.kind === 'tool_call' && m.id === messageId,
    );
    const progress = msg?.content?.progress;
    if (!progress) return undefined;
    if (progress.transcript?.length) return progress.transcript;
    if (isSafeSidecarRef(progress.transcriptRef)) {
      return readTranscriptSidecarSync(this.dir(), sessionId, progress.transcriptRef);
    }
    return undefined;
  }

  /** 选择性同步还原外置转录（供未完成交接 / JSON 导出等同步主进程路径）。 */
  getHydratedSync(sessionId: string, predicate?: (msg: ToolCallMsg) => boolean): UnifiedMessage[] {
    const st = this.state(sessionId);
    return hydrateMessagesTranscriptsSync(this.dir(), sessionId, st.messages, predicate).slice();
  }

  /** 选择性异步还原外置转录（供 buildAdapter hydrateSubagents / 历史变更补采 / 日志导出等异步路径）。 */
  async getHydratedAsync(
    sessionId: string,
    predicate?: (msg: ToolCallMsg) => boolean,
  ): Promise<UnifiedMessage[]> {
    const st = await this.stateAsync(sessionId);
    return (await hydrateMessagesTranscriptsAsync(this.dir(), sessionId, st.messages, predicate)).slice();
  }

  /** 对已持有的消息快照按需同步还原匹配卡片的外置转录（保持原快照瘦身，仅给序列化种子补回未完成进度）。 */
  hydrateMessagesSync(
    sessionId: string,
    messages: readonly UnifiedMessage[],
    predicate?: (msg: ToolCallMsg) => boolean,
  ): UnifiedMessage[] {
    return hydrateMessagesTranscriptsSync(this.dir(), sessionId, messages, predicate);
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
  private statSnapshotSync(f: string): { mtimeMs: number; size: number } | null | undefined {
    try {
      const s = statSync(f);
      return { mtimeMs: Number(s.mtimeMs), size: Number(s.size) };
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
    }
  }

  diskStamp(sessionId: string): string | undefined {
    const s = this.statSnapshotSync(this.snapshotFile(sessionId));
    if (s === null) return '0';
    if (s === undefined) return undefined;
    return `m${Math.floor(s.mtimeMs)}:${s.size}`;
  }

  /** 冷态完整磁盘内容戳（与 `readMessagesStampAsync` 严格同口径：无/空 journal 返回快照戳，非空 journal 追加 `|jrnStamp`）。 */
  diskFullStamp(sessionId: string): string | undefined {
    return diskFullStampFromStats(
      this.statSnapshotSync(this.snapshotFile(sessionId)),
      this.statSnapshotSync(this.journalFile(sessionId)),
    );
  }

  /** 返回快照与非空 journal 的最新磁盘 mtime（复用既有 statSnapshotSync，零新增同步 fs 签点）。 */
  diskLatestMtimeMs(sessionId: string): number | undefined {
    return latestMtimeFromStats(
      this.statSnapshotSync(this.snapshotFile(sessionId)),
      this.statSnapshotSync(this.journalFile(sessionId)),
    );
  }

  /** 轻量对账摘要（count:lastId:totalChars[:mN]）：驻留期走 O(1) 累加器，与 @shared/messageOps 唯一同源。 */
  digestOf(sessionId: string): string {
    const st = this.state(sessionId);
    if (!st.digestAcc) st.digestAcc = new MessageDigestAccumulator(st.messages);
    return st.digestAcc.digest();
  }

  /** 非阻塞摘要读取：仅在会话驻留时 O(1) 返回；未驻留绝不触发同步冷载（返回 undefined）。 */
  digestOfIfResident(sessionId: string): string | undefined {
    const st = this.states.get(sessionId);
    if (!st) return undefined;
    if (!st.digestAcc) st.digestAcc = new MessageDigestAccumulator(st.messages);
    return st.digestAcc.digest();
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
      if (st.digestAcc && fast.ops.length === 1 && fast.ops[0]!.op === 'appendText') {
        st.digestAcc.applyAppendTextDelta(
          fast.ops[0]!.id,
          fast.ops[0]!.text.length,
          st.messages[st.messages.length - 1]?.id,
          st.messages,
        );
      } else {
        st.digestAcc?.applyOps(fast.ops, st.messages);
      }
      this.queueJournal(sessionId, st, fast.ops);
      return fast.ops;
    }
    const hasIncomingTranscript =
      event.type === 'tool.upsert' && Boolean(event.content?.progress?.transcript?.length);
    const incomingNonTerminal =
      event.type === 'tool.upsert' && event.status !== undefined && !isTerminalToolStatus(event.status);
    const incomingWave = event.type === 'tool.upsert' ? event.content?.subagent?.wave : undefined;
    const baseMessages =
      event.type === 'tool.upsert' && (hasIncomingTranscript || incomingNonTerminal || incomingWave !== undefined)
        ? rehydrateToolCardForFoldSync(
            this.dir(),
            sessionId,
            st.messages,
            event.toolCallId,
            event.content?.subagent?.runEpoch,
            !hasIncomingTranscript && !incomingNonTerminal ? { requireWaveAdvance: incomingWave } : undefined,
          )
        : st.messages;
    const next = foldMessages(baseMessages, event, ctx);
    if (next === baseMessages) return [];
    const ops = diffMessages(st.messages, next);
    st.messages = next;
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.digestAcc?.applyOps(ops, st.messages);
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
      st.digestAcc?.applyUpsert(msg, st.messages);
      this.queueJournal(sessionId, st, [{ op: 'put', id: msg.id, afterId: null, msg }]);
      return;
    }
    const last = st.messages[st.messages.length - 1];
    const op: MessageOp = { op: 'put', id: msg.id, afterId: last?.id ?? null, msg };
    st.messages = [...st.messages, msg];
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.digestAcc?.applyUpsert(msg, st.messages);
    this.queueJournal(sessionId, st, [op]);
  }

  /** 直写：按 id 删除一条（goal 设置失败回滚乐观气泡等）。不存在 = false。 */
  remove(sessionId: string, id: string): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    const removed = st.messages[idx]!;
    st.messages = st.messages.filter((m) => m.id !== id);
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.digestAcc?.applyRemove(removed, st.messages);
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
    st.digestAcc?.applyUpsert(next, st.messages);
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
    st.digestAcc?.reset(st.messages);
    this.queueJournal(sessionId, st, [{ op: 'truncate', afterId }]);
    return true;
  }

  /** 整包替换（fork/切引擎的历史复制：新会话直接落全量快照，无 journal 积压）。 */
  replaceAll(sessionId: string, messages: UnifiedMessage[], opts?: { copyTranscriptsFrom?: string }): void {
    const st = this.state(sessionId);
    this.bumpStateGen(sessionId);
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    this.clearAutoSnapTimer(st);
    this.clearLegacyOffloadTimer(st);
    st.messages = messages.slice();
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    st.dirty = true;
    st.digestAcc?.reset(st.messages);
    const copyFrom = opts?.copyTranscriptsFrom;
    this.enqueue(sessionId, st, () =>
      this.runSnapshotPass(sessionId, st, { reason: 'replaceAll', flushBefore: false, copyFrom }),
    );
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
    this.shuttingDown = true;
    this.dirtyDrainQueue.length = 0;
    let firstError: unknown;
    let quiescent = false;
    /** 按捕获时刻的 `st.rev` 记录失败批次，避免永久豁免失败会话后续新追加的 pendingLines。 */
    const failedStateRev = new Map<SessionState, number>();
    const settledChains = new WeakSet<Promise<void>>();
    try {
      for (let pass = 0; pass < 8; pass += 1) {
        for (const [id, st] of this.states) {
          this.clearAutoSnapTimer(st);
          this.clearLegacyOffloadTimer(st);
          if (failedStateRev.get(st) !== st.rev) this.flushJournalNow(id, st);
        }
        const { captured, chainEntries } = collectFlushPassChains(
          this.states.values(),
          this.pendingEvict.values(),
          this.dirtyDrainPromise,
          settledChains,
        );
        const settled = await Promise.allSettled(chainEntries.map((e) => e.promise));
        for (let i = 0; i < settled.length; i += 1) {
          const entry = chainEntries[i]!;
          settledChains.add(entry.promise);
          const r = settled[i]!;
          if (r.status === 'rejected') {
            firstError ??= r.reason;
            if (entry.st && entry.revAtCapture !== undefined) {
              failedStateRev.set(entry.st, entry.revAtCapture);
            }
          }
        }
        // 捕获首错后绝不提前退出：必须继续排空失败链 finally 新挂入的写链、后续新写入及其他会话直至静止。
        if (
          this.pendingEvict.size === 0 &&
          !this.dirtyDrainActive &&
          !isAnyStateBusyForFlush(this.states.values(), captured, failedStateRev)
        ) {
          quiescent = true;
          break;
        }
      }
    } finally {
      this.shuttingDown = false;
    }
    if (firstError !== undefined) throw firstError;
    if (!quiescent) throw new Error('MessageStore.flushAll did not reach quiescent state');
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
    const reason = opts?.reason ?? (st.reconciledPending ? 'reconciled' : 'explicit');
    const isLegacyOffload = reason === 'legacy-offload';
    // 大历史（>=4 MiB 且已有磁盘快照）的非 awaitFresh 压缩（含 turn.ended 触发）：
    //  1) 干净态直接零写入跳过（避免 58 MB 空转 stringify/重写）；
    //  2) 15s 冷却窗内且 journal 未破 2x 硬上限时：立即冲刷 journal 保障崩溃安全，并延后到冷却到期再压快照。
    //  `legacy-offload` 绕过 !dirty 与冷却；`reconciled` 一次性绕过 15s 冷却把加载期整理尽快落盘。
    if (!opts?.awaitFresh && !isLegacyOffload && st.bytes >= LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES && st.lastSnapshotAt > 0) {
      if (!st.dirty) return;
      if (reason !== 'reconciled') {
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
    }
    this.clearAutoSnapTimer(st);
    // 在飞快照闸：已有快照在链上排队/执行时，本次请求由那一遍覆盖。
    if (st.snapInFlight) {
      await this.waitForChain(st);
      if (!opts?.awaitFresh) return;
      // 竞态防线（P0）：await 期间若被 evict() 摘出 states，严禁在已淘汰的 st 上再排 S2
      // （evict 尾部会置空 st.messages = []，再排快照会把磁盘 .json 覆盖成 []）；
      // 等 evict 自己的写链落地即可满足 awaitFresh。
      if (this.states.get(sessionId) !== st) {
        await this.waitForChain(st);
        return;
      }
      if (!st.dirty) return;
      // 若上一遍的 finally 已同步启动新一轮压缩（必然捕获本调用前全部变更），等它落地即可满足 M1。
      if (st.snapInFlight) {
        await this.waitForChain(st);
        return;
      }
    }
    st.snapInFlight = true;
    this.enqueue(sessionId, st, () =>
      this.runSnapshotPass(sessionId, st, { reason, flushBefore: true }),
    );
    await this.waitForChain(st);
  }

  /** 淘汰内存驻留（快照先行，不变量 1；仅在会话不忙时由 SessionManager 调用）。
   *  返回写链 promise —— 调用方/测试需要等落盘完成时可 await。 */
  evict(sessionId: string): Promise<void> {
    return this.evictWithResult(sessionId).then(() => undefined);
  }

  /** 淘汰内存驻留并返回真实成败：仅当快照完整落盘或会话原本干净时返回 true；
   *  落盘失败时保留原 state 的 messages/pendingLines/dirty 并归还 states（绝不滞留 pendingEvict）。 */
  evictWithResult(sessionId: string): Promise<boolean> {
    return this.evictWithOutcome(sessionId).then((r) => r === 'evicted');
  }

  private evictWithOutcome(sessionId: string): Promise<'evicted' | 'revived' | 'failed'> {
    const st = this.states.get(sessionId);
    if (!st) return Promise.resolve('evicted');
    this.evictionsSinceStats += 1;
    this.bumpStateGen(sessionId);
    if (st.flushTimer) {
      clearTimeout(st.flushTimer);
      st.flushTimer = undefined;
    }
    this.clearAutoSnapTimer(st);
    this.clearLegacyOffloadTimer(st);
    // rev 单调下限：`load()` 会从 0 起算，内容戳因此回退（缓存误命中/签名倒退）。
    const floor = this.revFloor.get(sessionId) ?? 0;
    if (st.rev > floor) this.revFloor.set(sessionId, st.rev);
    // **干净且无在飞快照的会话（绝大多数）**：无需快照，同步释放即可。
    if (!st.dirty && !st.snapInFlight) {
      this.states.delete(sessionId);
      st.messages = [];
      st.pendingLines = [];
      return Promise.resolve('evicted');
    }

    // **脏会话或有在飞快照**：移入 pendingEvict 独占串行链，待快照落地并在同一同步
    // finally 块内完成摘表与数组释放（或失败归还 states）。
    const needEvictSnap = st.dirty;
    this.states.delete(sessionId);
    this.pendingEvict.set(sessionId, st);
    let resolveResult!: (outcome: 'evicted' | 'revived' | 'failed') => void;
    let rejectResult!: (err: unknown) => void;
    const resultPromise = new Promise<'evicted' | 'revived' | 'failed'>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    this.enqueue(sessionId, st, async () => {
      let persistedOk = true;
      let strictErr: unknown;
      try {
        if (st.dirty && (needEvictSnap || this.states.get(sessionId) !== st)) {
          await this.runSnapshotPass(sessionId, st, { reason: 'evict', flushBefore: true });
        }
      } catch (err) {
        persistedOk = false;
        if (err instanceof PerfBudgetViolationError) strictErr = err;
        throw err;
      } finally {
        const outcome = this.finalizeEvict(sessionId, st, persistedOk);
        if (strictErr !== undefined) rejectResult(strictErr);
        else resolveResult(outcome);
      }
    });
    return resultPromise;
  }

  /** 删除会话：连快照、journal、undo 备份与外置转录侧车目录一起清（修复孤儿残留）。 */
  async delete(sessionId: string): Promise<void> {
    this.deleting.add(sessionId);
    const activeReadsOnEntry = this.activeTailReads.get(sessionId);
    if (activeReadsOnEntry) {
      for (const token of activeReadsOnEntry) token.abortedByDelete = true;
    }
    this.deleteGen.set(sessionId, (this.deleteGen.get(sessionId) ?? 0) + 1);
    this.bumpStateGen(sessionId);
    try {
      const loading = this.loadingStates.get(sessionId);
      if (loading) {
        await loading.catch(() => undefined);
      }
      // 在飞淘汰的会话也在此收口：先等其写链落地再删文件，否则迟到的快照写会把
      // 刚删掉的文件重新造出来（孤儿复活）。
      const pending = this.pendingEvict.get(sessionId);
      if (pending) {
        await pending.chain.catch(() => undefined);
        if (this.pendingEvict.get(sessionId) === pending) this.pendingEvict.delete(sessionId);
      }
      const st = this.states.get(sessionId);
      if (st) {
        if (st.flushTimer) clearTimeout(st.flushTimer);
        this.clearAutoSnapTimer(st);
        this.clearLegacyOffloadTimer(st);
        st.pendingLines = [];
        st.dirty = false;
        await st.chain.catch(() => undefined);
        if (this.states.get(sessionId) === st) this.states.delete(sessionId);
      }
      const base = this.snapshotFile(sessionId).replace(/\.json$/, '');
      for (const f of [`${base}.json`, `${base}.journal.jsonl`, `${base}.undo-bak.json`]) {
        try {
          await rm(f, { force: true });
        } catch (err) {
          log.warn('messageStore', 'delete file failed', { file: f, err: String(err) });
        }
      }
      if (isSafeSessionId(sessionId)) {
        const sidecarDir = transcriptSidecarDir(this.dir(), sessionId);
        try {
          await rm(sidecarDir, { recursive: true, force: true });
        } catch (err) {
          log.warn('messageStore', 'delete transcript sidecar dir failed', { sidecarDir, err: String(err) });
        }
      }
    } finally {
      const activeReadsOnExit = this.activeTailReads.get(sessionId);
      if (activeReadsOnExit) {
        for (const token of activeReadsOnExit) token.abortedByDelete = true;
      }
      this.deleteGen.set(sessionId, (this.deleteGen.get(sessionId) ?? 0) + 1);
      this.bumpStateGen(sessionId);
      this.deleting.delete(sessionId);
      if (!this.states.has(sessionId) && !this.pendingEvict.has(sessionId) && !this.loadingStates.has(sessionId)) {
        this.revFloor.delete(sessionId);
        this.stateGen.delete(sessionId);
        this.deleteGen.delete(sessionId);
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

  private bumpStateGen(sessionId: string): void {
    this.stateGen.set(sessionId, (this.stateGen.get(sessionId) ?? 0) + 1);
  }

  private applyOffloadReplacements(
    st: SessionState,
    replacements: Map<UnifiedMessage, UnifiedMessage>,
  ): void {
    if (replacements.size === 0 || st.messages.length === 0) return;
    let nextResident: UnifiedMessage[] | undefined;
    for (let i = 0; i < st.messages.length; i++) {
      const cur = st.messages[i]!;
      const slim = replacements.get(cur);
      if (slim) {
        nextResident ??= st.messages.slice();
        nextResident[i] = slim;
      }
    }
    if (nextResident) st.messages = nextResident;
  }

  private finalizeEvict(sessionId: string, st: SessionState, persistedOk: boolean): 'evicted' | 'revived' | 'failed' {
    const prevFloor = this.revFloor.get(sessionId) ?? 0;
    if (st.rev > prevFloor) this.revFloor.set(sessionId, st.rev);
    if (this.pendingEvict.get(sessionId) === st) {
      this.pendingEvict.delete(sessionId);
    }
    if (!persistedOk) {
      // 落盘失败（如 ENOSPC / rename 失败）：绝不清空 messages 与 pendingLines，保持脏态；
      // 未删除且无新 state 占位时唯一归还原 st 回 states（绝不滞留 pendingEvict）。
      st.dirty = true;
      if (!this.deleting.has(sessionId) && !this.states.has(sessionId)) {
        this.states.set(sessionId, st);
      }
      this.bumpStateGen(sessionId);
      return 'failed';
    }
    // 复活过的对象已在 states 中被正常读写，绝不可清空；未复活者在此同步清空，
    // 且与 pendingEvict.delete 处于同一同步块，彻底消除复活空数组微任务窗。
    if (this.states.get(sessionId) !== st) {
      st.messages = [];
      st.pendingLines = [];
      this.bumpStateGen(sessionId);
      return 'evicted';
    }
    return 'revived';
  }

  /** 两阶段快照（snapshot / replaceAll / evict 统一口径）：
   *  - Phase 1（异步、零状态修改）：按需复制/原子写入不可变侧车文件；
   *  - Phase 2（严格同步、无 await）：先回填未变卡片引用，再同 tick 捕获 epoch / 水位 /
   *    按条同步生成 itemsJson: string[]（无整包 22.7MB 拼串），杜绝状态错位；
   *  - 写盘落地后按水位重置旧 journal，仅补写快照之后新到的 ops。 */
  private async runSnapshotPass(
    sessionId: string,
    st: SessionState,
    opts: { reason: SnapshotWriteReason; flushBefore: boolean; copyFrom?: string },
  ): Promise<void> {
    st.snapInFlight = true;
    try {
      if (opts.flushBefore) {
        await this.appendPendingInline(sessionId, st);
      }
      if (opts.copyFrom) {
        await copyTranscriptSidecars(this.dir(), opts.copyFrom, sessionId, st.messages);
      }
      const offloaded = await offloadTerminalTranscripts(this.dir(), sessionId, st.messages);
      guardUnoffloadedLargeFields(sessionId, st.messages);
      logLargeKnownSubfieldsIfNeeded(sessionId, st.messages);
      // ── Phase 2（严格同步，直到 itemsJson 生成完成前严禁 await）──
      this.applyOffloadReplacements(st, offloaded.replacements);
      const epoch = st.rev;
      const opsAtStart = st.journalOps;
      const bytesAtStart = st.journalBytes;
      const pendingAtEpoch = st.pendingLines.length;
      st.snapshotWatermark = pendingAtEpoch;
      const tStringify = performance.now();
      const itemsJson = st.messages.map((m) => JSON.stringify(m));
      const stringifyMs = performance.now() - tStringify;
      await this.writeSnapshot(
        sessionId,
        st.messages,
        {
          reason: opts.reason,
          journalOps: opsAtStart,
          journalBytes: bytesAtStart,
          offloadedCards: offloaded.offloadedCards,
          offloadedBytes: offloaded.offloadedBytes,
        },
        { itemsJson, stringifyMs },
      );
      st.reconciledPending = false;
      st.journalOps = Math.max(0, st.journalOps - opsAtStart);
      st.journalBytes = Math.max(0, st.journalBytes - bytesAtStart);
      if (st.rev !== epoch) {
        await this.resetJournal(sessionId);
        st.dirty = true;
        await this.appendPendingInline(sessionId, st, pendingAtEpoch);
        return;
      }
      await this.resetJournal(sessionId);
      st.pendingLines = st.pendingLines.slice(st.snapshotWatermark);
      if (st.rev !== epoch || st.pendingLines.length > 0) {
        st.dirty = true;
        if (st.pendingLines.length > 0) {
          await this.appendPendingInline(sessionId, st, 0);
        }
      } else {
        st.dirty = false;
      }
    } finally {
      st.snapInFlight = false;
      if (this.states.get(sessionId) === st) {
        if (st.pendingLines.length > 0) {
          this.flushJournalNow(sessionId, st);
        }
        this.maybeScheduleAutoSnapshot(sessionId, st);
      }
    }
  }

  private isColdLoad(sessionId: string): boolean {
    return !this.states.has(sessionId) && !this.pendingEvict.has(sessionId) && !this.loadingStates.has(sessionId);
  }

  private noteColdLoad(sessionId: string, startedAt: number, state: SessionState): void {
    if (!perfLoggingEnabled()) return;
    const now = perfNow();
    const ms = Math.max(0, now - startedAt);
    const bytes = Math.max(0, state.bytes);
    const sidecarOffloaded = state.messages.some(
      (message) => message.kind === 'tool_call' && isSafeSidecarRef(message.content?.progress?.transcriptRef),
    );
    this.totalColdLoads += 1;
    this.totalColdLoadBytes += bytes;
    this.maxColdLoadMs = Math.max(this.maxColdLoadMs, ms);
    this.coldLoadsSinceStats += 1;
    this.coldLoadBytesSinceStats += bytes;
    this.maxColdLoadMsSinceStats = Math.max(this.maxColdLoadMsSinceStats, ms);
    if (
      (ms >= PERF_BUDGETS['store.coldLoad'].warnMs || bytes >= PERF_BUDGETS['store.coldLoad'].warnBytes) &&
      this.coldLoadWarnsSinceStats < PERF_SLOW_OPS_PER_WINDOW &&
      now - this.lastColdLoadWarnAt >= PERF_THROTTLE_MS.storeColdLoad
    ) {
      this.coldLoadWarnsSinceStats += 1;
      this.lastColdLoadWarnAt = now;
      log.warn('perf.store', 'cold load slow', {
        sessionId,
        ms: Math.round(ms * 10) / 10,
        bytes,
        sidecarOffloaded,
        asyncOnly: true,
      });
    }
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
      this.evictionRevivalsSinceStats += 1;
      this.totalEvictionRevivals += 1;
      this.bumpStateGen(sessionId);
      return reviving;
    }
    const st = this.load(sessionId);
    st.lastUsedAt = Date.now();
    this.states.set(sessionId, st);
    this.bumpStateGen(sessionId);
    this.evictCleanForBudget(sessionId);
    this.scheduleLegacyTranscriptOffload(sessionId, st);
    return st;
  }

  /** 异步懒加载（桌面水合 / 按需转录读取专用）：冷态使用 fs/promises.readFile，不阻塞主线程磁盘 IO。 */
  private stateAsync(sessionId: string, attempt = 0): Promise<SessionState> {
    if (this.deleting.has(sessionId)) {
      return Promise.resolve(this.buildLoadedState(sessionId, undefined, undefined));
    }
    const hit = this.states.get(sessionId);
    if (hit) {
      hit.lastUsedAt = Date.now();
      return Promise.resolve(hit);
    }
    const reviving = this.pendingEvict.get(sessionId);
    if (reviving) {
      this.pendingEvict.delete(sessionId);
      reviving.lastUsedAt = Date.now();
      this.states.set(sessionId, reviving);
      this.evictionRevivalsSinceStats += 1;
      this.totalEvictionRevivals += 1;
      this.bumpStateGen(sessionId);
      return Promise.resolve(reviving);
    }
    const existingLoad = this.loadingStates.get(sessionId);
    if (existingLoad) return existingLoad;
    const delGenAtStart = this.deleteGen.get(sessionId) ?? 0;
    const stateGenAtStart = this.stateGen.get(sessionId) ?? 0;
    const p = this.readRawFilesAsync(sessionId)
      .then((raw) => {
        if (this.deleting.has(sessionId) || (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart) {
          return this.buildLoadedState(sessionId, undefined, undefined);
        }
        const raced = this.states.get(sessionId);
        if (raced) {
          raced.lastUsedAt = Date.now();
          return raced;
        }
        const racedPending = this.pendingEvict.get(sessionId);
        if (racedPending) {
          this.pendingEvict.delete(sessionId);
          racedPending.lastUsedAt = Date.now();
          this.states.set(sessionId, racedPending);
          this.evictionRevivalsSinceStats += 1;
          this.totalEvictionRevivals += 1;
          this.bumpStateGen(sessionId);
          return racedPending;
        }
        if ((this.stateGen.get(sessionId) ?? 0) !== stateGenAtStart) {
          // 异步读盘期间经历过同步写入/快照/淘汰，避免把旧磁盘态灌回 states（也不浪费解析或误留损坏副本）。
          if (this.loadingStates.get(sessionId) === p) this.loadingStates.delete(sessionId);
          return attempt < 4 ? this.stateAsync(sessionId, attempt + 1) : this.state(sessionId);
        }
        const loaded = this.buildLoadedState(
          sessionId,
          raw.snapRaw,
          raw.jrnRaw,
          raw.snapReadErr,
          raw.jrnReadErr,
          raw.snapMtimeMs,
        );
        loaded.lastUsedAt = Date.now();
        this.states.set(sessionId, loaded);
        this.bumpStateGen(sessionId);
        this.evictCleanForBudget(sessionId);
        this.scheduleLegacyTranscriptOffload(sessionId, loaded);
        return loaded;
      })
      .finally(() => {
        if (this.loadingStates.get(sessionId) === p) this.loadingStates.delete(sessionId);
      });
    this.loadingStates.set(sessionId, p);
    return p;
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

  /**
   * 内存压力分级回收：同步释放干净空闲会话，将空闲脏会话入队单并发异步排空器。
   * 显式区分 scheduled / pending / completed / failed，完成前绝不虚报 reclaimed。
   */
  reclaimMemory(level: 'warn' | 'critical', protectId?: string): MessageStoreReclaimResult {
    const completedDelta = this.dirtyDrainCompleted - this.dirtyDrainReportedCompleted;
    this.dirtyDrainReportedCompleted = this.dirtyDrainCompleted;
    if (this.shuttingDown) {
      return {
        cleanEvicted: 0,
        queuedNow: 0,
        completedDelta,
        scheduled: this.dirtyDrainScheduled,
        pending: this.dirtyDrainQueue.length + (this.dirtyDrainActive ? 1 : 0),
        completed: this.dirtyDrainCompleted,
        failed: this.dirtyDrainFailed,
      };
    }
    let cleanEvicted = 0;
    for (let guard = 0; guard < 128; guard += 1) {
      const cleanVictim = this.pickVictim(protectId, { cleanOnly: true });
      if (!cleanVictim) break;
      void this.evict(cleanVictim);
      cleanEvicted += 1;
    }
    const dirtyLimit = level === 'critical' ? Number.POSITIVE_INFINITY : 4;
    let queuedNow = 0;
    for (const [id, st] of this.states) {
      if (queuedNow >= dirtyLimit) break;
      if (id === protectId || !st.dirty || this.pendingEvict.has(id) || this.deleting.has(id)) continue;
      if (this.protectedFromEvict?.(id)) continue;
      if (!this.dirtyDrainQueue.includes(id)) {
        this.dirtyDrainQueue.push(id);
        this.dirtyDrainScheduled += 1;
        queuedNow += 1;
      }
    }
    this.drainDirtyReclaimQueue(protectId);
    return {
      cleanEvicted,
      queuedNow,
      completedDelta,
      scheduled: this.dirtyDrainScheduled,
      pending: this.dirtyDrainQueue.length + (this.dirtyDrainActive ? 1 : 0),
      completed: this.dirtyDrainCompleted,
      failed: this.dirtyDrainFailed,
    };
  }

  private drainDirtyReclaimQueue(protectId?: string): void {
    if (this.shuttingDown || this.dirtyDrainActive || this.dirtyDrainQueue.length === 0) return;
    const nextId = this.dirtyDrainQueue.shift()!;
    const st = this.states.get(nextId);
    if (
      nextId === protectId ||
      this.deleting.has(nextId) ||
      this.protectedFromEvict?.(nextId) ||
      !st ||
      !st.dirty ||
      this.pendingEvict.has(nextId)
    ) {
      this.drainDirtyReclaimQueue(protectId);
      return;
    }
    this.dirtyDrainActive = true;
    const task = this.evictWithOutcome(nextId)
      .then((outcome) => {
        if (outcome === 'evicted') this.dirtyDrainCompleted += 1;
        else if (outcome === 'failed') this.dirtyDrainFailed += 1;
      })
      .catch(() => {
        this.dirtyDrainFailed += 1;
      })
      .finally(() => {
        this.dirtyDrainActive = false;
        if (this.dirtyDrainPromise === task) this.dirtyDrainPromise = null;
        this.drainDirtyReclaimQueue(protectId);
      });
    this.dirtyDrainPromise = task;
  }

  reclaimStats(): { scheduled: number; pending: number; completed: number; failed: number } {
    return {
      scheduled: this.dirtyDrainScheduled,
      pending: this.dirtyDrainQueue.length + (this.dirtyDrainActive ? 1 : 0),
      completed: this.dirtyDrainCompleted,
      failed: this.dirtyDrainFailed,
    };
  }

  /** 常驻体量（**按堆估算**，供预算判定与观测）：磁盘字节 × 放大系数。 */
  residentBytes(): number {
    let sum = 0;
    for (const st of this.states.values()) sum += st.bytes * MessageStore.HEAP_BYTES_PER_DISK_BYTE;
    return sum;
  }

  /** 常驻诊断快照（主进程定期日志用）：定位「内存又涨了」时先看这三个数。 */
  residentStats(): { sessions: number; bytes: number; pendingEvict: number; revFloor: number; coldLoads: number; maxColdLoadMs: number; evictionRevivals: number } {
    return {
      sessions: this.states.size,
      bytes: Math.round(this.residentBytes()),
      pendingEvict: this.pendingEvict.size,
      revFloor: this.revFloor.size,
      coldLoads: this.totalColdLoads,
      maxColdLoadMs: Math.round(this.maxColdLoadMs * 10) / 10,
      evictionRevivals: this.totalEvictionRevivals,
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

  coldLoadStats(): { coldLoads: number; totalBytes: number; maxMs: number; evictionRevivals: number } {
    return {
      coldLoads: this.totalColdLoads,
      totalBytes: this.totalColdLoadBytes,
      maxMs: Math.round(this.maxColdLoadMs * 10) / 10,
      evictionRevivals: this.totalEvictionRevivals,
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
      evictionRevivals: this.evictionRevivalsSinceStats,
      coldLoads: this.coldLoadsSinceStats,
      maxColdLoadMs: Math.round(this.maxColdLoadMsSinceStats * 10) / 10,
      coldLoadBytes: this.coldLoadBytesSinceStats,
      windowMs: elapsed,
    };
    this.snapshotsSinceStats = 0;
    this.snapshotBytesSinceStats = 0;
    this.maxSnapshotMsSinceStats = 0;
    this.maxStringifyMsSinceStats = 0;
    this.evictionsSinceStats = 0;
    this.coldLoadsSinceStats = 0;
    this.maxColdLoadMsSinceStats = 0;
    this.coldLoadBytesSinceStats = 0;
    this.evictionRevivalsSinceStats = 0;
    this.coldLoadWarnsSinceStats = 0;
    if (elevated) log.warn('messageStore', 'resident stats elevated', payload);
    else log.info('messageStore', 'resident stats', payload);
  }

  private pickVictim(protectId?: string, opts?: { cleanOnly?: boolean }): string | undefined {
    let best: string | undefined;
    let bestAt = Infinity;
    for (const [id, st] of this.states) {
      if (id === protectId) continue;
      if (this.pendingEvict.has(id)) continue;
      if (opts?.cleanOnly && (st.dirty || st.snapInFlight)) continue;
      if (this.protectedFromEvict?.(id)) continue;
      if (st.lastUsedAt < bestAt) {
        bestAt = st.lastUsedAt;
        best = id;
      }
    }
    return best;
  }

  private load(sessionId: string): SessionState {
    const snapFile = this.snapshotFile(sessionId);
    let snapRaw: string | undefined;
    let snapReadErr: unknown;
    let snapMtimeMs = 0;
    if (existsSync(snapFile)) {
      try {
        snapMtimeMs = this.statSnapshotSync(snapFile)?.mtimeMs ?? 0;
        snapRaw = readFileSync(snapFile, 'utf8');
      } catch (err) {
        snapReadErr = err;
      }
    }
    const jrnFile = this.journalFile(sessionId);
    let jrnRaw: string | undefined;
    let jrnReadErr: unknown;
    if (existsSync(jrnFile)) {
      try {
        jrnRaw = readFileSync(jrnFile, 'utf8');
      } catch (err) {
        jrnReadErr = err;
      }
    }
    return this.buildLoadedState(sessionId, snapRaw, jrnRaw, snapReadErr, jrnReadErr, snapMtimeMs);
  }

  private async readRawFilesAsync(sessionId: string) {
    return readRawSnapshotAndJournalAsync(this.snapshotFile(sessionId), this.journalFile(sessionId));
  }

  private buildLoadedState(
    sessionId: string,
    snapRaw: string | undefined,
    jrnRaw: string | undefined,
    snapReadErr?: unknown,
    jrnReadErr?: unknown,
    snapMtimeMs = 0,
  ): SessionState {
    const rec = replaySnapshotAndJournal({
      sessionId,
      snapFile: this.snapshotFile(sessionId),
      jrnFile: this.journalFile(sessionId),
      snapRaw,
      jrnRaw,
      snapReadErr,
      jrnReadErr,
      reconcile: this.reconcile,
      retainEvidence: true,
    });
    return {
      messages: rec.messages,
      // rev 必须**单调**：归零会让 `r<rev>` 内容戳回退，usageRowCache 误命中旧行、
      // 手机端签名倒退（跨驻留态缓存键因此统一为 stamp()，rev 仅是同驻留态内的版本）。
      rev: this.revFloor.get(sessionId) ?? 0,
      lastMutatedAt: Date.now(),
      lastUsedAt: Date.now(),
      bytes: rec.snapshotBytes + rec.journalBytes,
      // 整理或 journal 重放均如实标脏，随后续 turn.ended / 淘汰 / 阈值快照落地。
      dirty: rec.reconciled || rec.replayedJournal,
      digestAcc: new MessageDigestAccumulator(rec.messages),
      pendingLines: [],
      journalOps: 0,
      journalBytes: rec.journalBytes,
      lastSnapshotAt: snapMtimeMs > 0 ? snapMtimeMs : 0,
      snapshotCount: 0,
      snapInFlight: false,
      snapshotWatermark: 0,
      deferredCompactPending: false,
      reconciledPending: rec.reconciled,
      chain: Promise.resolve(),
    };
  }

  private clearLegacyOffloadTimer(st: SessionState): void {
    if (st.legacyOffloadTimer) {
      clearTimeout(st.legacyOffloadTimer);
      st.legacyOffloadTimer = undefined;
    }
  }

  /** 存量旧快照含终态大转录时，延迟 100ms 经串行队列触发一次性后台外置压缩，避免下次再整包读百 MB。 */
  private scheduleLegacyTranscriptOffload(sessionId: string, st: SessionState): void {
    if (this.deleting.has(sessionId) || st.legacyOffloadTimer || !hasOffloadableTranscript(st.messages)) return;
    st.legacyOffloadTimer = setTimeout(() => {
      st.legacyOffloadTimer = undefined;
      if (this.deleting.has(sessionId)) return;
      const cur = this.states.get(sessionId);
      if (cur !== st || cur.snapInFlight || !hasOffloadableTranscript(cur.messages)) return;
      if (!this.legacyOffloadQueue.includes(sessionId)) {
        this.legacyOffloadQueue.push(sessionId);
      }
      this.drainLegacyOffloadQueue();
    }, LEGACY_OFFLOAD_DELAY_MS);
    st.legacyOffloadTimer.unref?.();
  }

  private drainLegacyOffloadQueue(): void {
    while (
      this.activeLegacyOffloads < MessageStore.MAX_CONCURRENT_LEGACY_OFFLOADS &&
      this.legacyOffloadQueue.length > 0
    ) {
      const nextId = this.legacyOffloadQueue.shift()!;
      if (this.deleting.has(nextId)) continue;
      const cur = this.states.get(nextId);
      if (!cur || cur.snapInFlight || !hasOffloadableTranscript(cur.messages)) continue;
      this.activeLegacyOffloads += 1;
      void this.snapshot(nextId, { reason: 'legacy-offload' })
        .catch(() => undefined)
        .finally(() => {
          this.activeLegacyOffloads -= 1;
          this.drainLegacyOffloadQueue();
        });
    }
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
    if (this.shuttingDown || st.snapInFlight) return;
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
      addedBytes += Buffer.byteLength(line, 'utf8') + 1;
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
      await appendJournalFileWithRetry(this.journalFile(sessionId), lines);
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
        await appendJournalFileWithRetry(this.journalFile(sessionId), lines);
      } catch (err) {
        // 落盘彻底失败时把原序列放回缓冲头，由下次冲刷点重试。
        st.pendingLines = [...batch, ...st.pendingLines];
        st.dirty = true;
        throw err;
      }
    });
  }

  private async waitForChain(st: SessionState): Promise<void> {
    try {
      await st.chain;
    } catch (err) {
      if (err instanceof PerfBudgetViolationError) throw err;
    }
  }

  private enqueue(sessionId: string, st: SessionState, run: () => Promise<void>): void {
    const next = st.chain.then(run, run);
    st.chain = next;
    next.catch((err) => {
      if (err instanceof PerfBudgetViolationError) {
        log.warn('perf.store', 'perf.strict', {
          sessionId,
          detail: err.detail,
          estimatedBytes: err.estimatedBytes,
          limitBytes: err.limitBytes,
        });
        return;
      }
      // 其他落盘失败记日志并经节流通知器上报（ENOSPC 可见告警；不炸引擎事件流）。
      reportPersistError('messageStore', this.snapshotFile(sessionId), err);
    });
  }

  /** Phase 2 写盘：首个 await 之前同步按条生成 itemsJson，再流式原子落盘（记录分段耗时与真实 UTF-8 字节）。 */
  private async writeSnapshot(
    sessionId: string,
    messages: UnifiedMessage[],
    meta?: SnapshotWriteMeta,
    precomputed?: SnapshotPrecomputed,
  ): Promise<void> {
    mkdirSync(this.dir(), { recursive: true });
    const t0 = performance.now();
    let itemsJson: readonly string[];
    let stringifyMs: number;
    if (precomputed) {
      itemsJson = precomputed.itemsJson;
      stringifyMs = precomputed.stringifyMs;
    } else {
      const tStringify = performance.now();
      itemsJson = messages.map((m) => JSON.stringify(m));
      stringifyMs = performance.now() - tStringify;
    }
    const writeRes = await writeJsonArrayStringsAtomic(this.snapshotFile(sessionId), itemsJson);
    this.bumpStateGen(sessionId);
    const writeMs = precomputed ? stringifyMs + (performance.now() - t0) : performance.now() - t0;
    const bytes = writeRes.bytes;
    const st = this.states.get(sessionId) ?? this.pendingEvict.get(sessionId);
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
    const offloadedCards = meta?.offloadedCards ?? 0;
    const data = {
      sessionId,
      reason: meta?.reason ?? 'explicit',
      count: this.totalSnapshots,
      sessionCount,
      messages: messages.length,
      bytes,
      stringifyMs: Math.round(stringifyMs * 10) / 10,
      tmpWriteMs: Math.round(writeRes.tmpWriteMs * 10) / 10,
      renameMs: Math.round(writeRes.renameMs * 10) / 10,
      writeMs: Math.round(writeMs * 10) / 10,
      ...(offloadedCards > 0
        ? { offloadedCards, offloadedBytes: meta?.offloadedBytes ?? 0 }
        : {}),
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
