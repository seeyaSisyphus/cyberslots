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
import type {
  MessageBodyResult,
  MessageHistoryIndex,
  MessagePageRequest,
  MessagePageResult,
} from '@shared/messagePage';
import { foldMessages, tryFoldTailAppend, type FoldCtx } from '@shared/messageFold';
import { diffMessages, MessageDigestAccumulator, type MessageOp } from '@shared/messageOps';
import { sliceRecentTurns } from '@shared/turnSlice';
import type { ChatSelection, EngineEvent, SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { PerfBudgetViolationError } from '@shared/channelPerfPolicy';
import { isTerminalToolStatus } from '@shared/workflowSettle';
import { perfNow } from '@shared/perfWindow';

import { log } from '../log/logger';
import { noteMainActivity } from '../system/mainActivity';
import { reportPersistError, writeJsonArrayAtomic } from '../util/atomicFile';
import {
  backfillMetaIndexIfClean,
  canEvictCleanly,
  canFlushJournalNow,
  clearAllSnapshotTimers,
  clearDegradedAfterReset,
  clearStateForDelete,
  clearTimerHandle,
  classifyRecoveryDegradation,
  degradedStateFields,
  executeJournalFlushTask,
  invalidateMetaIndexIfPersistent,
  isSessionUnsettled,
  pushPendingJournalOps,
  resetJournalFileWithRetry,
  resetJournalRetryDelayMs,
  scheduleBadTailHealTask,
  sealPendingJournalEntries,
  serializePendingJournalBatch,
  shouldArmJournalFlushTimer,
  shouldMarkInitialDirty,
  shouldQueueJournalOps,
  SNAPSHOT_QUIET_COMPACT_DELAY_MS,
  sweepStaleUndoBackups,
  updateMetaIndexAfterSnapshotExact,
  type PendingJournalEntry,
} from './messageJournalBuffer';
import {
  buildSnapshotLogPayload,
  maybeFlushResidentStatsLog,
  noteStoreColdLoad,
  readLatestMtimeMsAsync,
  selectDirtyReclaimCandidates,
  snapshotStoreMessagesAsync,
  type ResidentStatsWindow,
} from './messageStoreStats';
import type { MessageMetaIndexStore } from './messageMetaIndex';
import {
  buildUnsettledIndex,
  removeUnsettledIds,
  syncUnsettledByIds,
  syncUnsettledMessage,
} from './messageUnsettledIndex';
import {
  AUTO_SNAPSHOT_MIN_DELAY_MS,
  decideSnapshotSchedule,
  mergeEarliestDeadline,
  type SnapshotWriteReason,
} from './messageSnapshotPolicy';
import { normalizeKeepTurns, readRecentTurnsFromSnapshotFile } from './messageTailReader';
import {
  appendJournalFileWithRetry,
  collectFlushPassChains,
  computeFileStampAsync,
  diskFullStampFromStats,
  factsFromMessages,
  formatFileStamp,
  isAnyStateBusyForFlush,
  latestMtimeFromStats,
  recoverSnapshotAndJournalAsync,
  readRecentTurnsWithJournalAsync,
  replaySnapshotAndJournal,
  scanColdDigestTail,
  scanJournalFacts,
  scanSnapshotFacts,
  type MessageLoadReconcile,
  type MessageStartupFacts,
  type RecoveryResult,
} from './messageStoreRecovery';
import {
  copyTranscriptSidecars,
  hasOffloadableToolBlobs,
  hasOffloadableTranscript,
  hasSlimmableTerminalProgressTail,
  hydrateMessagesTranscriptsAsync,
  guardUnoffloadedLargeFields,
  hydrateMessagesTranscriptsSync,
  isSafeSessionId,
  isSafeSidecarRef,
  logLargeKnownSubfieldsIfNeeded,
  offloadTerminalToolBlobsAndMerge,
  offloadTerminalTranscripts,
  projectMessagesForDesktop,
  readTranscriptSidecarAsync,
  readTranscriptSidecarSync,
  readToolBlobSidecarSync,
  rehydrateToolCardForFoldSync,
  resolveToolBlobsAsync,
  resolveToolBlobsSync,
  transcriptSidecarDir,
  type ToolBlobPayload,
  type ToolCallMsg,
} from './transcriptSidecar';
import {
  hydrateUserSelectionsAsync,
  hydrateUserSelectionsWithReaderSync,
} from './messageBodySidecar';
import {
  writeColdIndexAfterSnapshotAsync,
  type MessageByteOffset,
} from './messageColdIndex';
import { MessageHistoryIndexService, type MessageHistoryIndexHost } from './messageHistoryIndex';
import {
  ColdReadTokenRegistry,
  hasMessagesColdAwareAsync,
  lastMessageColdAwareAsync,
  messageExistsColdAwareAsync,
  readMessageBodyColdAwareAsync,
  readMessagePageAsync,
  readSingleMessageColdAwareAsync,
  residentSummaryFrom,
  type MessagePageHost,
} from './messagePageReader';

export type { MessageLoadReconcile, MessageStartupFacts };

/** journal 攒批冲刷间隔（流式期的崩溃丢失窗口上限）。 */
const JOURNAL_FLUSH_MS = 250;
/** 存量旧快照首次冷加载命中可外置终态大转录后的后台一次性瘦身延迟（ms）：
 *  既避开 warmup 瞬时扫描即淘汰的短命读，又让用户打开的旧大会话迅速释放百 MB 级堆与磁盘体积。 */
const LEGACY_OFFLOAD_DELAY_MS = 100;
/** 快照观测日志阈值（超过即 warn 留痕，常态记 debug/低频 info 防刷盘）。 */
const SNAPSHOT_SLOW_WARN_MS = 100;
const SNAPSHOT_STRINGIFY_WARN_MS = 50;
const SNAPSHOT_LARGE_WARN_BYTES = 8 * 1024 * 1024;

interface SnapshotWriteMeta {
  reason: SnapshotWriteReason;
  journalOps?: number;
  journalBytes?: number;
  offloadedCards?: number;
  offloadedBytes?: number;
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

interface SessionState {
  messages: UnifiedMessage[];
  /** 读取/恢复存在损坏证据时置位；派生用量缓存不得据此写成健康空结果。 */
  degraded?: boolean;
  /** 仅因 journal 坏尾/锚点异常降级（快照完好且无 IO 读错）；新快照落盘且 journal 重置成功后可解除 `degraded`。 */
  degradedFromBadTailOnly?: boolean;
  /** 修订号：每次变更 +1（缓存失效与对账的单调键）。 */
  rev: number;
  /** 内容最后变更的墙钟时间（用量聚合按时间短路等消费方用——不能把 rev 当时间用）。 */
  lastMutatedAt: number;
  /** 常驻 LRU 的最近使用时刻（`state()` 命中即刷新；淘汰按它取最旧）。 */
  lastUsedAt: number;
  /** 常驻体量估算（加载取快照 JSON 长度、快照时更新）—— 淘汰按字节预算，不按会话数。 */
  bytes: number;
  /** 有未落入快照的变更（journal 里还有有效内容或 resetJournal 尚待重试）。 */
  dirty: boolean;
  /** 已产生但尚未写进 journal 文件的 op 缓冲（支持水位后连续 appendText 合并）。 */
  pendingOps: PendingJournalEntry[];
  /** 自上次快照以来 journal 累计的 op 数与估算字节（阈值压缩用）。 */
  journalOps: number;
  journalBytes: number;
  /** 最近一次全量快照落盘时刻与本会话累计快照次数（大历史冷却与诊断观测用）。 */
  lastSnapshotAt: number;
  snapshotCount: number;
  /** 最近一次成功写盘快照对应的 rev（冷载含 journal/reconcile 时显式为 -1）。 */
  lastSnapshotRev: number;
  /** 最近一次 `replaceAll` 对应的 rev（哨兵 -1 = 尚未调用 `replaceAll`，杜绝与 lastSnapshotRev=-1 碰撞）。 */
  replaceAllRev: number;
  /** 快照已原子写盘但旧 journal 尚未成功重置（唯一清零点：resetJournal 成功或 delete）。 */
  journalResetPending: boolean;
  /** `resetJournal` 连续自动重试计数（上限 6 次）。 */
  resetJournalRetryCount: number;
  /** `flushJournalNow` 在途单飞闸（防退避期间每 250ms 堆叠 st.chain 队头阻塞）。 */
  journalFlushInFlight: boolean;
  flushRequestedWhileInFlight: boolean;
  /** `evictWithOutcome` 单调代号（防 `evict #1 -> revive -> evict #2` 时旧 finalizeEvict 误删 pendingEvict 并清空消息）。 */
  evictGen: number;
  /** 写链在途任务数（enqueue 前同步 +1，回调 finally -1）。 */
  activeWrites: number;
  /** 已有快照在链上排队/执行（`snapshot()` 的在飞闸）。 */
  snapInFlight: boolean;
  /** 最近一遍快照的 `pendingOps` 水位：该水位**之前**的 ops 已进快照。 */
  snapshotWatermark: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** 大历史自动压缩快照冷却定时器与对应截止时间戳。 */
  autoSnapTimer?: ReturnType<typeof setTimeout>;
  autoSnapDeadlineAt?: number;
  /** 大历史 `turn-end` 尾沿静默压缩定时器（新 journal op 重置，到期传 reason:'quiet-compact'）。 */
  quietCompactTimer?: ReturnType<typeof setTimeout>;
  /** `resetJournal` 指数退避自动重试定时器（仅在 states.get(id) === st 时允许挂载）。 */
  resetJournalRetryTimer?: ReturnType<typeof setTimeout>;
  /** 存量旧快照的一次性终态大转录外置定时器（淘汰/删除/退出前立即清理）。 */
  legacyOffloadTimer?: ReturnType<typeof setTimeout>;
  /** 冷却期间是否收到过非 awaitFresh 显式压缩请求。 */
  deferredCompactPending: boolean;
  /** 加载期 reconcile 改写过内容：下一次非 awaitFresh 快照允许一次性绕过大历史 15s 冷却落盘。 */
  reconciledPending?: boolean;
  /** 精确 4 元增量摘要累加器（与 messagesDigest 严格同源，O(1) 回答 turn.ended 对账）。 */
  digestAcc?: MessageDigestAccumulator;
  /** 同构未结算工具/开放交互 ID 索引（全写入口双向维护，绝不在 close/suspend 清零）。 */
  unsettledIds: Set<string>;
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
    private readonly metaIndex?: MessageMetaIndexStore,
    /** 纯内存临时会话判定：跳过 journal/snapshot 落盘与磁盘读取（默认 false，零新增分支）。 */
    private readonly isEphemeral: (sessionId: string) => boolean = () => false,
  ) {}

  private readonly states = new Map<string, SessionState>();
  private readonly historyIndexService = new MessageHistoryIndexService();
  private readonly pageHost: MessagePageHost & MessageHistoryIndexHost = {
    messagesDir: () => this.dir(),
    snapshotFile: (sessionId) => this.snapshotFile(sessionId),
    journalFile: (sessionId) => this.journalFile(sessionId),
    isDeleting: (sessionId) => this.deleting.has(sessionId),
    deleteGenOf: (sessionId) => this.deleteGen.get(sessionId) ?? 0,
    stateGenOf: (sessionId) => this.stateGen.get(sessionId) ?? 0,
    hasPendingEvict: (sessionId) => this.pendingEvict.has(sessionId),
    revFloorOf: (sessionId) => this.revFloor.get(sessionId) ?? 0,
    beginColdRead: (sessionId) =>
      this.coldReadTokens.begin(sessionId, this.deleting.has(sessionId), () => this.pruneDeletedGenIfIdle(sessionId)),
    awaitPendingEvict: async (sessionId) => {
      const p = this.pendingEvict.get(sessionId);
      if (p) await p.chain.catch(() => undefined);
    },
    peekResident: (sessionId) => this.states.get(sessionId),
    readMessagesStampAsync: (sessionId) => this.readMessagesStampAsync(sessionId),
    readMessagesColdAsync: (sessionId) => this.readMessagesColdAsync(sessionId),
  };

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

  /** 在途冷分页/冷索引/存在性读令牌：delete() 入口/出口显式标 abortedByDelete 并保留代数，防 unlinked fd / 缓存复活。 */
  private readonly coldReadTokens = new ColdReadTokenRegistry();
  /** 仅标记已执行过 `delete()` 的待回收代数集合（活跃 rev===0 会话绝不因冷读结束而被抹回 stateGen=0）。 */
  private readonly pendingGenPrune = new Set<string>();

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
  private readonly statsWin: ResidentStatsWindow = {
    lastStatsLogAt: Date.now(),
    snapshotsSinceStats: 0,
    snapshotBytesSinceStats: 0,
    maxSnapshotMsSinceStats: 0,
    maxStringifyMsSinceStats: 0,
    evictionsSinceStats: 0,
    coldLoadsSinceStats: 0,
    maxColdLoadMsSinceStats: 0,
    coldLoadBytesSinceStats: 0,
    evictionRevivalsSinceStats: 0,
    coldLoadWarnsSinceStats: 0,
    lastColdLoadWarnAt: Number.NEGATIVE_INFINITY,
    totalColdLoads: 0,
    totalColdLoadBytes: 0,
    maxColdLoadMs: 0,
  };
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

  private snapshotStateMessagesAsync(sessionId: string): Promise<UnifiedMessage[]> {
    return snapshotStoreMessagesAsync(
      {
        deleting: this.deleting,
        deleteGen: this.deleteGen,
        states: this.states,
        stateAsync: (id) => this.stateAsync(id),
      },
      sessionId,
    );
  }

  /** 会话消息（异步冷加载，避免主进程主线程在首次读大快照时同步阻塞磁盘 IO）。 */
  getAsync(sessionId: string): Promise<UnifiedMessage[]> {
    return this.snapshotStateMessagesAsync(sessionId);
  }

  /** 桌面渲染层水合专用读取：异步冷加载 + 终态大转录按需剥离（首次打开未瘦身旧会话同样秒传）。 */
  async getForDesktopAsync(sessionId: string): Promise<UnifiedMessage[]> {
    const msgs = await this.snapshotStateMessagesAsync(sessionId);
    return projectMessagesForDesktop(msgs);
  }

  /** 热冷统一消息分页读取（严格 ≤512 KiB，冷态不污染常驻缓存）。 */
  getMessagePageAsync(sessionId: string, req?: MessagePageRequest): Promise<MessagePageResult> {
    return readMessagePageAsync(this.pageHost, sessionId, req);
  }

  /** 全史轻索引读取（有界 LRU 缓存，冷态不触发同步读盘与常驻污染）。 */
  getHistoryIndexAsync(sessionId: string): Promise<MessageHistoryIndex> {
    return this.historyIndexService.readAsync(this.pageHost, sessionId);
  }

  /** 按需异步读取单条消息的完整外置正文（工具卡/用户选区/超大文本统一通道）。 */
  readMessageBodyAsync(sessionId: string, messageId: string): Promise<MessageBodyResult | undefined> {
    return readMessageBodyColdAwareAsync(this.pageHost, sessionId, messageId);
  }

  /** 冷态感知单条原始消息读取（供远端 `session.messageBody` 在冷会话上保留结构化元数据，零常驻污染）。 */
  async readMessageColdAwareAsync(sessionId: string, messageId: string): Promise<UnifiedMessage | undefined> {
    const single = await readSingleMessageColdAwareAsync(this.pageHost, sessionId, messageId);
    return single?.message;
  }

  /** 冷态感知的消息存在性查询（零同步读盘、零常驻污染）。 */
  messageExistsAsync(sessionId: string, messageId: string): Promise<boolean> {
    return messageExistsColdAwareAsync(this.pageHost, sessionId, messageId);
  }

  /** 非驻留异步检查会话是否存在消息。 */
  hasMessagesAsync(sessionId: string): Promise<boolean> {
    return hasMessagesColdAwareAsync(this.pageHost, sessionId);
  }

  /** 非驻留异步读取会话最后一条消息。 */
  lastMessageAsync(sessionId: string): Promise<UnifiedMessage | undefined> {
    return lastMessageColdAwareAsync(this.pageHost, sessionId);
  }

  /** 按需同步读取单条用户消息的外置选区（供手机端 `session.messageBody` 复用）。 */
  readUserSelectionsSync(
    sessionId: string,
    msg: Extract<UnifiedMessage, { kind: 'user' }>,
  ): ChatSelection[] | undefined {
    return hydrateUserSelectionsWithReaderSync(
      (ref) => readToolBlobSidecarSync(this.dir(), sessionId, ref),
      msg,
    );
  }

  /** 按需异步读取单条用户消息的外置选区（供 `undoToMessage` 复用）。 */
  hydrateUserSelectionsAsync(
    sessionId: string,
    msg: Extract<UnifiedMessage, { kind: 'user' }>,
  ): Promise<ChatSelection[] | undefined> {
    return hydrateUserSelectionsAsync(this.dir(), sessionId, msg);
  }

  /** 非阻塞读取驻留会话轻摘要（供 `EngineEventEnvelope` 附带 `storeRev`/`totalCount`/`tailId`）。 */
  residentSummaryOfIfResident(
    sessionId: string,
  ): { storeRev: number; totalCount: number; tailId: string | null } | undefined {
    return residentSummaryFrom(this.states.get(sessionId));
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
        messages: projectMessagesForDesktop(sliced.messages.slice()),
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
        this.pruneDeletedGenIfIdle(sessionId);
      }
    }
  }

  private toResidentColdRead(st: SessionState): ColdReadMessagesResult {
    return {
      messages: st.messages.slice(),
      stamp: `r${st.rev}`,
      resident: true,
      ...(st.degraded ? { degraded: true } : {}),
    };
  }

  /**
   * 共享只读非驻留冷读核：绝不写入 `this.states`！
   * 四态分派（resident / pendingEvict / loadingStates / cold），并发期间复核 deleteGen / stateGen / pendingEvictRev / 磁盘戳。
   */
  async readMessagesColdAsync(sessionId: string): Promise<ColdReadMessagesResult> {
    const coldToken = this.coldReadTokens.begin(sessionId, this.deleting.has(sessionId), () => {
      this.pruneDeletedGenIfIdle(sessionId);
    });
    try {
      return await this.readMessagesColdInnerAsync(sessionId, coldToken);
    } finally {
      coldToken.done();
    }
  }

  private isColdReadStopped(
    sessionId: string,
    coldToken: { abortedByDelete: boolean },
    delGenAtStart: number,
  ): boolean {
    return (
      coldToken.abortedByDelete ||
      this.deleting.has(sessionId) ||
      (this.deleteGen.get(sessionId) ?? 0) !== delGenAtStart
    );
  }

  private async readMessagesColdInnerAsync(
    sessionId: string,
    coldToken: { abortedByDelete: boolean },
  ): Promise<ColdReadMessagesResult> {
    const delGenAtStart = this.deleteGen.get(sessionId) ?? 0;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.isColdReadStopped(sessionId, coldToken, delGenAtStart)) {
        return { messages: [], stamp: '0', resident: false };
      }
      const stateGenAtStart = this.stateGen.get(sessionId) ?? 0;

      const resident = this.states.get(sessionId);
      if (resident) return this.toResidentColdRead(resident);
      const pending = this.pendingEvict.get(sessionId);
      if (pending) {
        await pending.chain.catch(() => undefined);
        continue;
      }
      const inflight = this.loadingStates.get(sessionId);
      if (inflight) {
        const st = await inflight;
        if (this.isColdReadStopped(sessionId, coldToken, delGenAtStart)) {
          return { messages: [], stamp: '0', resident: false };
        }
        if (this.states.get(sessionId) !== st) continue;
        return this.toResidentColdRead(st);
      }

      const cold = await recoverSnapshotAndJournalAsync({
        sessionId,
        snapFile: this.snapshotFile(sessionId),
        jrnFile: this.journalFile(sessionId),
        reconcile: this.reconcile,
        retainEvidence: false,
      });
      if (this.isColdReadStopped(sessionId, coldToken, delGenAtStart)) {
        return { messages: [], stamp: '0', resident: false };
      }
      const lateResident = this.states.get(sessionId);
      if (lateResident) return this.toResidentColdRead(lateResident);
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
      if (this.isColdReadStopped(sessionId, coldToken, delGenAtStart)) {
        return { messages: [], stamp: '0', resident: false };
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

    if (this.isColdReadStopped(sessionId, coldToken, delGenAtStart)) {
      return { messages: [], stamp: '0', resident: false };
    }
    const fallbackResident = this.states.get(sessionId);
    if (fallbackResident) return this.toResidentColdRead(fallbackResident);
    return { messages: [], stamp: '0', resident: false, degraded: true };
  }

  /** 异步读取跨驻留态内容戳（零同步 fs、零 states 写入；冷态包含 journal 戳防陈旧命中）。 */
  /** 启动期低优先级异步清扫超 7 天/孤儿 `.undo-bak.json` 备份。 */
  sweepStaleUndoBackupsAsync(liveSessionIds: ReadonlySet<string>): Promise<number> {
    return sweepStaleUndoBackups(this.dir(), liveSessionIds);
  }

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
    return scanColdDigestTail(
      {
        states: this.states,
        pendingEvict: this.pendingEvict,
        deleting: this.deleting,
        deleteGen: this.deleteGen,
        stateGen: this.stateGen,
        snapshotFile: (id) => this.snapshotFile(id),
        journalFile: (id) => this.journalFile(id),
      },
      sessionId,
      isSatisfied,
    );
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

  /** 按需异步读取单张工具卡的外置 `content.diff` / `content.text`（支持内联与外置侧车，数据零截断）。 */
  async readToolBlobsAsync(
    sessionId: string,
    messageId: string,
  ): Promise<ToolBlobPayload | undefined> {
    const st = await this.stateAsync(sessionId);
    return resolveToolBlobsAsync(this.dir(), sessionId, st.messages, messageId);
  }

  /** 按需同步读取单张工具卡的外置 `content.diff` / `content.text`（供手机端 `session.messageBody` 等同步路径）。 */
  readToolBlobsSync(sessionId: string, messageId: string): ToolBlobPayload | undefined {
    const st = this.state(sessionId);
    return resolveToolBlobsSync(this.dir(), sessionId, st.messages, messageId);
  }

  /** 选择性同步还原外置转录（供未完成交接 / JSON 导出等同步主进程路径）。 */
  getHydratedSync(sessionId: string, predicate?: (msg: ToolCallMsg) => boolean): UnifiedMessage[] {
    const st = this.state(sessionId);
    return hydrateMessagesTranscriptsSync(this.dir(), sessionId, st.messages, predicate).slice();
  }

  /** 选择性异步还原外置转录（带 deleting 守卫与 snapRev 有界重试，防把写前旧数组藏在已递增 rev 后返回）。 */
  async getHydratedAsync(
    sessionId: string,
    predicate?: (msg: ToolCallMsg) => boolean,
  ): Promise<UnifiedMessage[]> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.deleting.has(sessionId)) return [];
      const st = await this.stateAsync(sessionId);
      if (this.deleting.has(sessionId)) return [];
      const snapRev = st.rev;
      const hydrated = await hydrateMessagesTranscriptsAsync(this.dir(), sessionId, st.messages, predicate);
      if (this.deleting.has(sessionId)) return [];
      if (st.rev === snapRev && this.states.get(sessionId) === st) {
        return hydrated.slice();
      }
      if (attempt === 2) return hydrated.slice();
    }
    return [];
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

  /** **不触发加载**的墙钟读取（含在途 pendingEvict 防淘汰窗口误跳过；未驻留返回 undefined，调用方改用磁盘 mtime）。 */
  mutatedAtOfIfResident(sessionId: string): number | undefined {
    return (this.states.get(sessionId) ?? this.pendingEvict.get(sessionId))?.lastMutatedAt;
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
  private statSnapshotSync(
    f: string,
  ): { mtimeMs: number; size: number; ino: string } | null | undefined {
    try {
      const s = statSync(f);
      return {
        mtimeMs: Number(s.mtimeMs),
        size: Number(s.size),
        ino: String(s.ino),
      };
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
    }
  }

  diskStamp(sessionId: string): string | undefined {
    const s = this.statSnapshotSync(this.snapshotFile(sessionId));
    if (s === null) return '0';
    if (s === undefined) return undefined;
    return formatFileStamp(s);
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

  /** 异步返回快照与非空 journal 的最新磁盘 mtime（与 `diskLatestMtimeMs` 同口径，零同步 fs、零驻留加载）。 */
  diskLatestMtimeMsAsync(sessionId: string): Promise<number | undefined> {
    return readLatestMtimeMsAsync(this.snapshotFile(sessionId), this.journalFile(sessionId));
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

  /** 是否存在尚未稳定落盘的驻留/淘汰写操作（fail-closed，供 historical recovery 水位门控使用）。 */
  hasUnsettledDiskWrites(sessionId: string): boolean {
    if (this.pendingEvict.has(sessionId)) return true;
    const st = this.states.get(sessionId);
    return st ? isSessionUnsettled(st) : false;
  }

  /** 读取驻留会话未结算工具/开放交互 ID 集合（不触发冷加载）。 */
  unsettledIdsOfIfResident(sessionId: string): ReadonlySet<string> | undefined {
    return this.states.get(sessionId)?.unsettledIds;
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
      invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
      if (st.digestAcc && fast.ops.length === 1 && fast.ops[0]!.op === 'appendText') {
        st.digestAcc.applyAppendTextDelta(
          fast.ops[0]!.id,
          fast.ops[0]!.text.length,
          st.messages[st.messages.length - 1]?.id,
          st.messages,
        );
      } else {
        st.digestAcc?.applyOps(fast.ops, st.messages);
        syncUnsettledByIds(
          st.unsettledIds,
          st.messages,
          fast.ops.flatMap((o) => (o.op === 'truncate' ? [] : [o.id])),
        );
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
    invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
    st.digestAcc?.applyOps(ops, st.messages);
    const touchedIds: string[] = [];
    let needFullUnsettled = false;
    for (const op of ops) {
      if (op.op === 'truncate') {
        needFullUnsettled = true;
        break;
      }
      touchedIds.push(op.id);
    }
    if (needFullUnsettled) st.unsettledIds = buildUnsettledIndex(st.messages);
    else syncUnsettledByIds(st.unsettledIds, st.messages, touchedIds);
    this.queueJournal(sessionId, st, ops);
    return ops;
  }

  /** 直写：尾部追加一条消息（系统公告、用户消息、赛马结果卡等）。 */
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
      invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
      st.digestAcc?.applyUpsert(msg, st.messages);
      syncUnsettledMessage(st.unsettledIds, msg);
      this.queueJournal(sessionId, st, [{ op: 'put', id: msg.id, afterId: null, msg }]);
      return;
    }
    const last = st.messages[st.messages.length - 1];
    const op: MessageOp = { op: 'put', id: msg.id, afterId: last?.id ?? null, msg };
    st.messages = [...st.messages, msg];
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
    st.digestAcc?.applyUpsert(msg, st.messages);
    syncUnsettledMessage(st.unsettledIds, msg);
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
    invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
    st.digestAcc?.applyRemove(removed, st.messages);
    st.unsettledIds.delete(id);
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
    invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
    st.digestAcc?.applyUpsert(next, st.messages);
    syncUnsettledMessage(st.unsettledIds, next);
    this.queueJournal(sessionId, st, [{ op: 'put', id, afterId: null, msg: next }]);
    return true;
  }

  /** 直写：截断到指定消息（含）之后全部删除（undo 形态）。找不到锚 = false。 */
  truncateAfter(sessionId: string, afterId: string): boolean {
    const st = this.state(sessionId);
    const idx = st.messages.findIndex((m) => m.id === afterId);
    if (idx < 0) return false;
    const removed = st.messages.slice(idx + 1);
    st.messages = st.messages.slice(0, idx + 1);
    st.rev += 1;
    st.lastMutatedAt = Date.now();
    invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, this.isEphemeral(sessionId));
    st.digestAcc?.reset(st.messages);
    removeUnsettledIds(st.unsettledIds, removed);
    this.queueJournal(sessionId, st, [{ op: 'truncate', afterId }]);
    return true;
  }

  /** 整包替换（fork/切引擎的历史复制：新会话直接落全量快照，无 journal 积压）。 */
  replaceAll(sessionId: string, messages: UnifiedMessage[], opts?: { copyTranscriptsFrom?: string }): void {
    const st = this.state(sessionId);
    this.bumpStateGen(sessionId);
    this.clearSnapshotTimers(st);
    st.messages = messages.slice();
    st.rev += 1;
    st.replaceAllRev = st.rev;
    st.lastMutatedAt = Date.now();
    st.digestAcc?.reset(st.messages);
    st.unsettledIds = buildUnsettledIndex(st.messages);
    if (this.isEphemeral(sessionId)) return;
    st.dirty = true;
    invalidateMetaIndexIfPersistent(this.metaIndex, sessionId, false);
    st.snapInFlight = true;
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
    st.resetJournalRetryCount = 0;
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
          this.clearQuietCompactTimer(st);
          this.clearResetJournalRetryTimer(st);
          if (failedStateRev.get(st) !== st.rev) {
            st.resetJournalRetryCount = 0;
            this.flushJournalNow(id, st);
          }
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
    st.resetJournalRetryCount = 0;
    const reason: SnapshotWriteReason =
      !opts?.awaitFresh && st.reconciledPending && (opts?.reason === undefined || opts?.reason === 'turn-end')
        ? 'reconciled'
        : (opts?.reason ?? 'explicit');
    const decision = decideSnapshotSchedule({
      mode: 'request',
      now: Date.now(),
      historyBytes: st.bytes,
      journalOps: st.journalOps,
      journalBytes: st.journalBytes,
      dirty: st.dirty,
      lastSnapshotAt: st.lastSnapshotAt,
      snapInFlight: st.snapInFlight,
      deferredCompactPending: st.deferredCompactPending,
      autoSnapDeadlineAt: st.autoSnapDeadlineAt,
      reason,
      awaitFresh: Boolean(opts?.awaitFresh),
      shuttingDown: this.shuttingDown,
      isEphemeral: this.isEphemeral(sessionId),
    });
    if (decision.action === 'skip') return;
    if (decision.action === 'defer-quiet') {
      if (decision.flushJournal) this.flushJournalNow(sessionId, st);
      this.armQuietCompactTimer(sessionId, st, decision.quietDelayMs);
      return;
    }
    if (decision.action === 'defer') {
      if (decision.flushJournal) this.flushJournalNow(sessionId, st);
      st.deferredCompactPending = decision.deferredCompactPending;
      this.armAutoSnapTimer(sessionId, st, decision.deadlineAt);
      return;
    }
    this.clearSnapshotTimers(st);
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
    this.statsWin.evictionsSinceStats += 1;
    this.bumpStateGen(sessionId);
    this.clearSnapshotTimers(st);
    st.resetJournalRetryCount = 0;
    // rev 单调下限：`load()` 会从 0 起算，内容戳因此回退（缓存误命中/签名倒退）。
    const floor = this.revFloor.get(sessionId) ?? 0;
    if (st.rev > floor) this.revFloor.set(sessionId, st.rev);
    // **干净或纯内存 ephemeral 会话**：无需快照，同步释放即可。
    if (canEvictCleanly(st, this.isEphemeral(sessionId))) {
      this.states.delete(sessionId);
      st.messages = [];
      st.pendingOps = [];
      st.unsettledIds.clear();
      return Promise.resolve('evicted');
    }

    // **脏会话或有在飞快照**：移入 pendingEvict 独占串行链，待快照落地并在同一同步
    // finally 块内完成摘表与数组释放（或失败归还 states）。
    const needEvictSnap = st.dirty;
    const myEvictGen = (st.evictGen += 1);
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
        const outcome = this.finalizeEvict(sessionId, st, persistedOk, myEvictGen);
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
    this.coldReadTokens.abort(sessionId);
    this.deleteGen.set(sessionId, (this.deleteGen.get(sessionId) ?? 0) + 1);
    this.bumpStateGen(sessionId);
    try {
      const loading = this.loadingStates.get(sessionId);
      if (loading) {
        await loading.catch(() => undefined);
      }
      // 在飞淘汰的会话也在此收口：同步清零 journalResetPending/pendingOps 与全部定时器，
      // 等写链落地后二次 clearSnapshotTimers，彻底封死 flushJournalNow × evict × delete 僵尸定时器。
      const pending = this.pendingEvict.get(sessionId);
      if (pending) {
        clearStateForDelete(pending);
        await pending.chain.catch(() => undefined);
        this.clearSnapshotTimers(pending);
        if (this.pendingEvict.get(sessionId) === pending) this.pendingEvict.delete(sessionId);
      }
      const st = this.states.get(sessionId);
      if (st) {
        clearStateForDelete(st);
        await st.chain.catch(() => undefined);
        this.clearSnapshotTimers(st);
        if (this.states.get(sessionId) === st) this.states.delete(sessionId);
      }
      this.metaIndex?.delete(sessionId);
      this.historyIndexService.invalidate(sessionId);
      const base = this.snapshotFile(sessionId).replace(/\.json$/, '');
      for (const f of [`${base}.json`, `${base}.journal.jsonl`, `${base}.undo-bak.json`, `${base}.idx.json`]) {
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
      this.coldReadTokens.abort(sessionId);
      this.deleteGen.set(sessionId, (this.deleteGen.get(sessionId) ?? 0) + 1);
      this.bumpStateGen(sessionId);
      this.deleting.delete(sessionId);
      if (!this.states.has(sessionId) && !this.pendingEvict.has(sessionId) && !this.loadingStates.has(sessionId)) {
        this.revFloor.delete(sessionId);
        this.pendingGenPrune.add(sessionId);
        this.pruneDeletedGenIfIdle(sessionId);
      }
    }
  }

  private pruneDeletedGenIfIdle(sessionId: string): void {
    if (
      !this.pendingGenPrune.has(sessionId) ||
      this.coldReadTokens.has(sessionId) ||
      this.activeTailReads.has(sessionId) ||
      this.deleting.has(sessionId) ||
      this.states.has(sessionId) ||
      this.pendingEvict.has(sessionId) ||
      this.loadingStates.has(sessionId) ||
      this.revFloor.has(sessionId)
    ) {
      return;
    }
    this.pendingGenPrune.delete(sessionId);
    this.stateGen.delete(sessionId);
    this.deleteGen.delete(sessionId);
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

  private finalizeEvict(
    sessionId: string,
    st: SessionState,
    persistedOk: boolean,
    myEvictGen: number,
  ): 'evicted' | 'revived' | 'failed' {
    const prevFloor = this.revFloor.get(sessionId) ?? 0;
    if (st.rev > prevFloor) this.revFloor.set(sessionId, st.rev);
    if (myEvictGen !== st.evictGen) {
      if (!persistedOk) st.dirty = true;
      return persistedOk ? 'revived' : 'failed';
    }
    if (this.pendingEvict.get(sessionId) === st) {
      this.pendingEvict.delete(sessionId);
    }
    if (!persistedOk) {
      // 落盘失败（如 ENOSPC / rename 失败）：绝不清空 messages 与 pendingOps，保持脏态；
      // 未删除且无新 state 占位时唯一归还原 st 回 states（并在 journalResetPending 时补挂退避重试定时器）。
      st.dirty = true;
      if (!this.deleting.has(sessionId) && !this.states.has(sessionId)) {
        this.states.set(sessionId, st);
        if (st.journalResetPending && !this.shuttingDown) {
          this.armResetJournalRetryTimer(sessionId, st);
        }
      }
      this.bumpStateGen(sessionId);
      return 'failed';
    }
    // 复活过的对象已在 states 中被正常读写，绝不可清空；未复活者在此同步清空，
    // 且与 pendingEvict.delete 处于同一同步块，彻底消除复活空数组微任务窗。
    if (this.states.get(sessionId) !== st) {
      st.messages = [];
      st.pendingOps = [];
      st.unsettledIds.clear();
      this.bumpStateGen(sessionId);
      return 'evicted';
    }
    return 'revived';
  }

  /** 两阶段快照（snapshot / replaceAll / evict / turn-end / quiet-compact 统一口径）：
   *  - Phase 1（异步）：非 `journalResetPending` 时才先补刷 pendingOps；
   *  - Phase 2（同步捕获 `snapshot` 数组副本）：外部 Buffer 流式原子写盘；
   *  - 写盘成功后同步置 `lastSnapshotRev`/`pendingOps.slice(pendingAtEpoch)`/`journalResetPending = true`，
   *    再执行 `resetJournal`（失败保留 `pendingOps` 与 `journalResetPending = true` 等待串行重试）。 */
  private async runSnapshotPass(
    sessionId: string,
    st: SessionState,
    opts: { reason: SnapshotWriteReason; flushBefore: boolean; copyFrom?: string },
  ): Promise<void> {
    st.snapInFlight = true;
    let inlineAppendFailed = false;
    try {
      if (opts.flushBefore && !st.journalResetPending) {
        await this.appendPendingInline(sessionId, st, 0);
      }
      if (opts.copyFrom) {
        await copyTranscriptSidecars(this.dir(), opts.copyFrom, sessionId, st.messages);
      }
      const txOffloaded = await offloadTerminalTranscripts(this.dir(), sessionId, st.messages);
      const offloaded = await offloadTerminalToolBlobsAndMerge(this.dir(), sessionId, txOffloaded);
      guardUnoffloadedLargeFields(sessionId, offloaded.messages);
      logLargeKnownSubfieldsIfNeeded(sessionId, offloaded.messages);
      // ── Phase 2（严格同步捕获快照切片）──
      this.applyOffloadReplacements(st, offloaded.replacements);
      const snapshot = st.messages.slice();
      const epoch = st.rev;
      const opsAtStart = st.journalOps;
      const bytesAtStart = st.journalBytes;
      const pendingAtEpoch = st.pendingOps.length;
      st.snapshotWatermark = pendingAtEpoch;
      await this.writeSnapshot(
        sessionId,
        snapshot,
        {
          reason: opts.reason,
          journalOps: opsAtStart,
          journalBytes: bytesAtStart,
          offloadedCards: offloaded.offloadedCards,
          offloadedBytes: offloaded.offloadedBytes,
        },
      );
      // writeSnapshot 成功后、await resetJournal 之前同步推进水位与 journalResetPending。
      st.lastSnapshotRev = epoch;
      st.reconciledPending = false;
      st.journalOps = Math.max(0, st.journalOps - opsAtStart);
      st.journalBytes = Math.max(0, st.journalBytes - bytesAtStart);
      st.pendingOps = st.pendingOps.slice(pendingAtEpoch);
      st.snapshotWatermark = 0;
      st.journalResetPending = true;
      st.dirty = true;
      await this.resetJournal(sessionId);
      st.journalResetPending = false;
      st.resetJournalRetryCount = 0;
      this.clearResetJournalRetryTimer(st);
      clearDegradedAfterReset(st);
      if (st.rev !== epoch || st.pendingOps.length > 0 || st.replaceAllRev > st.lastSnapshotRev) {
        st.dirty = true;
        if (st.pendingOps.length > 0) {
          try {
            await this.appendPendingInline(sessionId, st, 0);
          } catch (err) {
            inlineAppendFailed = true;
            throw err;
          }
        }
      } else {
        st.dirty = false;
      }
    } finally {
      st.snapshotWatermark = 0;
      st.snapInFlight = false;
      if (this.states.get(sessionId) === st && !this.deleting.has(sessionId)) {
        if (st.journalResetPending) {
          if (!this.shuttingDown) this.armResetJournalRetryTimer(sessionId, st);
        } else if (st.pendingOps.length > 0 && !inlineAppendFailed) {
          this.flushJournalNow(sessionId, st);
        }
        if (!this.shuttingDown) this.maybeScheduleAutoSnapshot(sessionId, st);
      }
    }
  }

  private noteColdLoad(
    sessionId: string,
    startedAt: number,
    state: SessionState,
    opts?: { sync?: boolean },
  ): void {
    noteStoreColdLoad(this.statsWin, {
      sessionId,
      startedAt,
      bytes: state.bytes,
      degraded: state.degraded,
      messages: state.messages,
      isSidecarOffloaded: (message) =>
        message.kind === 'tool_call' && isSafeSidecarRef(message.content?.progress?.transcriptRef),
      sync: opts?.sync,
    });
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
      this.pendingGenPrune.delete(sessionId);
      reviving.lastUsedAt = Date.now();
      this.states.set(sessionId, reviving);
      this.statsWin.evictionRevivalsSinceStats += 1;
      this.totalEvictionRevivals += 1;
      this.bumpStateGen(sessionId);
      return reviving;
    }
    const startedAt = perfNow();
    const st = this.load(sessionId);
    this.noteColdLoad(sessionId, startedAt, st, { sync: true });
    st.lastUsedAt = Date.now();
    this.pendingGenPrune.delete(sessionId);
    this.states.set(sessionId, st);
    this.bumpStateGen(sessionId);
    this.evictCleanForBudget(sessionId);
    this.scheduleLegacyTranscriptOffload(sessionId, st);
    this.scheduleBadTailHealSnapshot(sessionId, st);
    return st;
  }

  /** 供并发读盘窗口测试注入延迟：委托异步恢复主链（0 额外分支）。 */
  private readRawFilesAsync(sessionId: string): ReturnType<typeof recoverSnapshotAndJournalAsync> {
    return recoverSnapshotAndJournalAsync({
      sessionId,
      snapFile: this.snapshotFile(sessionId),
      jrnFile: this.journalFile(sessionId),
      reconcile: this.reconcile,
      retainEvidence: true,
    });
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
      this.pendingGenPrune.delete(sessionId);
      reviving.lastUsedAt = Date.now();
      this.states.set(sessionId, reviving);
      this.statsWin.evictionRevivalsSinceStats += 1;
      this.totalEvictionRevivals += 1;
      this.bumpStateGen(sessionId);
      return Promise.resolve(reviving);
    }
    const existingLoad = this.loadingStates.get(sessionId);
    if (existingLoad) return existingLoad;
    const startedAt = perfNow();
    const delGenAtStart = this.deleteGen.get(sessionId) ?? 0;
    const stateGenAtStart = this.stateGen.get(sessionId) ?? 0;
    const p = this.readRawFilesAsync(sessionId)
      .then((rec) => {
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
          this.pendingGenPrune.delete(sessionId);
          racedPending.lastUsedAt = Date.now();
          this.states.set(sessionId, racedPending);
          this.statsWin.evictionRevivalsSinceStats += 1;
          this.totalEvictionRevivals += 1;
          this.bumpStateGen(sessionId);
          return racedPending;
        }
        if ((this.stateGen.get(sessionId) ?? 0) !== stateGenAtStart) {
          if (this.loadingStates.get(sessionId) === p) this.loadingStates.delete(sessionId);
          return attempt < 4 ? this.stateAsync(sessionId, attempt + 1) : this.state(sessionId);
        }
        const deg = classifyRecoveryDegradation({
          badTail: rec.badTail,
          snapshotCorrupt: rec.snapshotCorrupt,
          ioErr: rec.ioErr,
          degraded: rec.degraded,
        });
        const loaded = this.stateFromRecovery(
          sessionId,
          rec,
          rec.snapMtimeMs,
          deg.degraded,
          deg.badTailOnly,
        );
        this.noteColdLoad(sessionId, startedAt, loaded);
        loaded.lastUsedAt = Date.now();
        this.pendingGenPrune.delete(sessionId);
        this.states.set(sessionId, loaded);
        this.bumpStateGen(sessionId);
        this.evictCleanForBudget(sessionId);
        this.scheduleLegacyTranscriptOffload(sessionId, loaded);
        this.scheduleBadTailHealSnapshot(sessionId, loaded);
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
    // 先等既有 pendingEvict 落地，避免将待释放字节误判为稳态常驻预算超限。
    if (this.pendingEvict.size > 0) {
      await Promise.allSettled([...this.pendingEvict.values()].map((s) => s.chain));
    }
    // 上限 512 次：防御性护栏，避免 pickVictim 语义变化导致死循环。
    for (let guard = 0; guard < 512; guard++) {
      if (
        this.states.size <= MessageStore.MAX_RESIDENT_SESSIONS &&
        this.activeResidentBytes() <= MessageStore.MAX_RESIDENT_BYTES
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
    const candidates = selectDirtyReclaimCandidates(this.states.entries(), {
      level,
      protectId,
      existingQueue: this.dirtyDrainQueue,
      isSkip: (id) =>
        this.pendingEvict.has(id) || this.deleting.has(id) || Boolean(this.protectedFromEvict?.(id)),
    });
    for (const id of candidates) {
      this.dirtyDrainQueue.push(id);
      this.dirtyDrainScheduled += 1;
    }
    const queuedNow = candidates.length;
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

  /** 活跃常驻体量（仅 `states`，堆估算）。 */
  activeResidentBytes(): number {
    let sum = 0;
    for (const st of this.states.values()) sum += st.bytes * MessageStore.HEAP_BYTES_PER_DISK_BYTE;
    return sum;
  }

  /** 总常驻体量（`states + pendingEvict`，堆估算）。 */
  totalResidentBytes(): number {
    let sum = this.activeResidentBytes();
    for (const st of this.pendingEvict.values()) sum += st.bytes * MessageStore.HEAP_BYTES_PER_DISK_BYTE;
    return sum;
  }

  /** 常驻体量（**按堆估算**，供预算判定与观测）：等价 `activeResidentBytes()`。 */
  residentBytes(): number {
    return this.activeResidentBytes();
  }

  /** 常驻诊断快照（主进程定期日志用）：定位「内存又涨了」时先看这三个数。 */
  residentStats(): { sessions: number; bytes: number; pendingEvict: number; revFloor: number; coldLoads: number; maxColdLoadMs: number; evictionRevivals: number } {
    return {
      sessions: this.states.size,
      bytes: Math.round(this.residentBytes()),
      pendingEvict: this.pendingEvict.size,
      revFloor: this.revFloor.size,
      coldLoads: this.statsWin.totalColdLoads,
      maxColdLoadMs: Math.round(this.statsWin.maxColdLoadMs * 10) / 10,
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
      coldLoads: this.statsWin.totalColdLoads,
      totalBytes: this.statsWin.totalColdLoadBytes,
      maxMs: Math.round(this.statsWin.maxColdLoadMs * 10) / 10,
      evictionRevivals: this.totalEvictionRevivals,
    };
  }

  /** 周期性消费 residentStats() 与主进程 heap 指标：常态每 5 分钟 info，一旦超预算/高频快照/高堆占即按 60s 节流 warn。 */
  private maybeLogResidentStats(): void {
    maybeFlushResidentStatsLog(this.statsWin, this.residentStats(), MessageStore.MAX_RESIDENT_BYTES);
  }

  private pickVictim(protectId?: string, opts?: { cleanOnly?: boolean }): string | undefined {
    let best: string | undefined;
    let bestAt = Infinity;
    for (const [id, st] of this.states) {
      if (id === protectId) continue;
      if (this.pendingEvict.has(id)) continue;
      if (opts?.cleanOnly && !canEvictCleanly(st)) continue;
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

  degradedOf(sessionId: string): boolean {
    return this.states.get(sessionId)?.degraded === true;
  }

  private stateFromRecovery(
    sessionId: string,
    rec: RecoveryResult & { snapStamp?: string },
    snapMtimeMs: number,
    degraded = rec.snapshotCorrupt || rec.badTail,
    degradedFromBadTailOnly = false,
  ): SessionState {
    const rev = this.revFloor.get(sessionId) ?? 0;
    backfillMetaIndexIfClean({ metaIndex: this.metaIndex, sessionId, rec });
    return {
      messages: rec.messages,
      ...degradedStateFields(degraded, degradedFromBadTailOnly),
      rev,
      lastMutatedAt: Date.now(),
      lastUsedAt: Date.now(),
      bytes: rec.snapshotBytes + rec.journalBytes,
      dirty: shouldMarkInitialDirty(rec, degraded, degradedFromBadTailOnly),
      digestAcc: new MessageDigestAccumulator(rec.messages),
      unsettledIds: buildUnsettledIndex(rec.messages),
      pendingOps: [],
      journalOps: 0,
      journalBytes: rec.journalBytes,
      lastSnapshotAt: snapMtimeMs > 0 ? snapMtimeMs : 0,
      snapshotCount: 0,
      lastSnapshotRev: rec.reconciled || rec.replayedJournal ? -1 : rev,
      // 哨兵 -1 = 尚未调用 replaceAll，杜绝与 lastSnapshotRev=-1 碰撞。
      replaceAllRev: -1,
      journalResetPending: false,
      resetJournalRetryCount: 0,
      journalFlushInFlight: false,
      flushRequestedWhileInFlight: false,
      evictGen: 0,
      activeWrites: 0,
      snapInFlight: false,
      snapshotWatermark: 0,
      deferredCompactPending: false,
      reconciledPending: rec.reconciled,
      chain: Promise.resolve(),
    };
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
    const deg = classifyRecoveryDegradation({
      badTail: rec.badTail,
      snapshotCorrupt: rec.snapshotCorrupt,
      ioErr: snapReadErr !== undefined || jrnReadErr !== undefined,
    });
    return this.stateFromRecovery(
      sessionId,
      rec,
      snapMtimeMs,
      deg.degraded,
      deg.badTailOnly,
    );
  }

  /** 仅针对 badTail 恢复态：在下一微任务补一次快照压平坏 journal（避免 replaceAll 同拍双写，无残留定时器句柄）。 */
  private scheduleBadTailHealSnapshot(sessionId: string, st: SessionState): void {
    scheduleBadTailHealTask(
      Boolean(st.degradedFromBadTailOnly),
      () =>
        !this.shuttingDown &&
        !this.deleting.has(sessionId) &&
        !this.isEphemeral(sessionId) &&
        this.states.get(sessionId) === st &&
        !st.snapInFlight &&
        Boolean(st.degradedFromBadTailOnly),
      () => {
        void this.snapshot(sessionId, { reason: 'quiet-compact' }).catch(() => undefined);
      },
    );
  }

  private clearLegacyOffloadTimer(st: SessionState): void {
    if (st.legacyOffloadTimer) {
      clearTimeout(st.legacyOffloadTimer);
      st.legacyOffloadTimer = undefined;
    }
  }

  private hasPendingSidecarOffload(messages: readonly UnifiedMessage[]): boolean {
    return (
      hasOffloadableTranscript(messages) ||
      hasOffloadableToolBlobs(messages) ||
      hasSlimmableTerminalProgressTail(messages)
    );
  }

  /** 存量旧快照含终态大转录或大 diff/text 时，延迟 100ms 经串行队列触发一次性后台外置压缩，避免下次再整包读数十 MB。 */
  private scheduleLegacyTranscriptOffload(sessionId: string, st: SessionState): void {
    if (this.deleting.has(sessionId) || st.legacyOffloadTimer || !this.hasPendingSidecarOffload(st.messages)) return;
    st.legacyOffloadTimer = setTimeout(() => {
      st.legacyOffloadTimer = undefined;
      if (this.deleting.has(sessionId)) return;
      const cur = this.states.get(sessionId);
      if (cur !== st || cur.snapInFlight || !this.hasPendingSidecarOffload(cur.messages)) return;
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
      if (!cur || cur.snapInFlight || !this.hasPendingSidecarOffload(cur.messages)) continue;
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
    st.autoSnapDeadlineAt = undefined;
    st.deferredCompactPending = false;
  }

  private armAutoSnapTimer(sessionId: string, st: SessionState, deadlineAt: number): void {
    const merged = mergeEarliestDeadline(st.autoSnapDeadlineAt, deadlineAt);
    if (merged === undefined || (st.autoSnapTimer && st.autoSnapDeadlineAt === merged)) return;
    if (st.autoSnapTimer) clearTimeout(st.autoSnapTimer);
    st.autoSnapDeadlineAt = merged;
    const delay = Math.max(AUTO_SNAPSHOT_MIN_DELAY_MS, merged - Date.now());
    st.autoSnapTimer = setTimeout(() => {
      st.autoSnapTimer = undefined;
      st.autoSnapDeadlineAt = undefined;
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

  /** 自动压缩快照调度：按当前快照体量自适应阈值 + 大历史（>=4 MiB）最小冷却间隔。 */
  private maybeScheduleAutoSnapshot(sessionId: string, st: SessionState): void {
    const decision = decideSnapshotSchedule({
      mode: 'auto',
      now: Date.now(),
      historyBytes: st.bytes,
      journalOps: st.journalOps,
      journalBytes: st.journalBytes,
      dirty: st.dirty,
      lastSnapshotAt: st.lastSnapshotAt,
      snapInFlight: st.snapInFlight,
      deferredCompactPending: st.deferredCompactPending,
      autoSnapDeadlineAt: st.autoSnapDeadlineAt,
      reason: 'auto',
      awaitFresh: false,
      shuttingDown: this.shuttingDown,
      isEphemeral: this.isEphemeral(sessionId),
    });
    if (decision.action === 'skip') return;
    if (decision.action === 'defer') {
      st.deferredCompactPending = decision.deferredCompactPending;
      this.armAutoSnapTimer(sessionId, st, decision.deadlineAt);
      return;
    }
    this.clearAutoSnapTimer(st);
    void this.snapshot(sessionId, { reason: 'auto' });
  }

  private clearQuietCompactTimer(st: SessionState): void {
    st.quietCompactTimer = clearTimerHandle(st.quietCompactTimer);
  }

  private armQuietCompactTimer(sessionId: string, st: SessionState, delayMs: number): void {
    this.clearQuietCompactTimer(st);
    st.quietCompactTimer = setTimeout(() => {
      st.quietCompactTimer = undefined;
      if (this.shuttingDown || this.deleting.has(sessionId)) return;
      const cur = this.states.get(sessionId);
      if (cur !== st || !cur.dirty || cur.snapInFlight) return;
      void this.snapshot(sessionId, { reason: 'quiet-compact' });
    }, delayMs);
    st.quietCompactTimer.unref?.();
  }

  private clearResetJournalRetryTimer(st: SessionState): void {
    st.resetJournalRetryTimer = clearTimerHandle(st.resetJournalRetryTimer);
  }

  private armResetJournalRetryTimer(sessionId: string, st: SessionState): void {
    st.flushTimer = clearTimerHandle(st.flushTimer);
    if (
      this.shuttingDown ||
      this.deleting.has(sessionId) ||
      this.states.get(sessionId) !== st ||
      st.resetJournalRetryTimer
    ) {
      return;
    }
    const delay = resetJournalRetryDelayMs(st.resetJournalRetryCount);
    if (delay === undefined) return;
    st.resetJournalRetryCount += 1;
    st.resetJournalRetryTimer = setTimeout(() => {
      st.resetJournalRetryTimer = undefined;
      if (this.shuttingDown || this.deleting.has(sessionId) || this.states.get(sessionId) !== st) return;
      this.flushJournalNow(sessionId, st);
    }, delay);
    st.resetJournalRetryTimer.unref?.();
  }

  private clearSnapshotTimers(st: SessionState): void {
    clearAllSnapshotTimers(st);
  }

  /** ops 入队：水位后连续同 ID `appendText` 合并（仅增字节），过自适应阈值调度快照压缩。 */
  private queueJournal(sessionId: string, st: SessionState, ops: MessageOp[]): void {
    if (!shouldQueueJournalOps(ops, this.isEphemeral(sessionId))) return;
    const { addedOps, addedBytes } = pushPendingJournalOps(st.pendingOps, ops, st.snapshotWatermark);
    st.dirty = true;
    st.journalOps += addedOps;
    st.journalBytes += addedBytes;
    if (st.quietCompactTimer) this.armQuietCompactTimer(sessionId, st, SNAPSHOT_QUIET_COMPACT_DELAY_MS);
    if (shouldArmJournalFlushTimer(st, this.isEphemeral(sessionId))) {
      st.flushTimer = setTimeout(() => this.flushJournalNow(sessionId, st), JOURNAL_FLUSH_MS);
      st.flushTimer.unref?.();
    }
    this.maybeScheduleAutoSnapshot(sessionId, st);
  }

  /** 把 pendingOps 的第 from 个起内联追加进 journal（调用方自持顺序；journalResetPending 时跳过防双写）。 */
  private async appendPendingInline(sessionId: string, st: SessionState, from = 0): Promise<void> {
    if (st.journalResetPending) return;
    if (st.pendingOps.length <= from) {
      if (from > 0) st.pendingOps = [];
      return;
    }
    const tail = st.pendingOps.slice(from);
    st.pendingOps = [];
    const lines = serializePendingJournalBatch(tail);
    mkdirSync(this.dir(), { recursive: true });
    try {
      await appendJournalFileWithRetry(this.journalFile(sessionId), lines);
    } catch (err) {
      st.pendingOps = [...sealPendingJournalEntries(tail), ...st.pendingOps];
      st.dirty = true;
      throw err;
    }
  }

  /** 唯一串行收口出口：在途单飞合流 + 链内弹出 `pendingOps`（先清 resetJournal，失败保 FIFO 不堆叠）。 */
  private flushJournalNow(sessionId: string, st: SessionState): void {
    st.flushTimer = clearTimerHandle(st.flushTimer);
    st.resetJournalRetryTimer = clearTimerHandle(st.resetJournalRetryTimer);
    if (!canFlushJournalNow(st, this.isEphemeral(sessionId))) return;
    if (st.journalFlushInFlight) {
      st.flushRequestedWhileInFlight = true;
      return;
    }
    st.journalFlushInFlight = true;
    st.flushRequestedWhileInFlight = false;
    this.enqueue(sessionId, st, () =>
      executeJournalFlushTask({
        sessionId,
        st,
        dir: this.dir(),
        journalFile: this.journalFile(sessionId),
        isDeleting: () => this.deleting.has(sessionId),
        isOwned: () => this.states.get(sessionId) === st || this.pendingEvict.get(sessionId) === st,
        isInStates: () => this.states.get(sessionId) === st,
        armResetRetry: () => this.armResetJournalRetryTimer(sessionId, st),
        followUpFlush: () => this.flushJournalNow(sessionId, st),
      }),
    );
  }

  private async waitForChain(st: SessionState): Promise<void> {
    try {
      await st.chain;
    } catch (err) {
      if (err instanceof PerfBudgetViolationError) throw err;
    }
  }

  private enqueue(sessionId: string, st: SessionState, run: () => Promise<void>): void {
    st.activeWrites += 1;
    const wrapped = async (): Promise<void> => {
      try {
        await run();
      } finally {
        st.activeWrites = Math.max(0, st.activeWrites - 1);
      }
    };
    const next = st.chain.then(wrapped, wrapped);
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
      reportPersistError('messageStore', this.snapshotFile(sessionId), err);
    });
  }

  /** Phase 2 写盘：外部 256 KiB Buffer 流式原子写，成功后同步更新伴生索引（diskFullStamp 直写 newSnapStamp）。 */
  private async writeSnapshot(
    sessionId: string,
    messages: UnifiedMessage[],
    meta?: SnapshotWriteMeta,
  ): Promise<void> {
    noteMainActivity('store:snapshot');
    mkdirSync(this.dir(), { recursive: true });
    const t0 = performance.now();
    const snapFile = this.snapshotFile(sessionId);
    const offsets: MessageByteOffset[] = new Array(messages.length);
    const writeRes = await writeJsonArrayAtomic(snapFile, messages, {
      onItemOffset: (index, byteStart, byteEnd) => {
        offsets[index] = { byteStart, byteEnd };
      },
    });
    await writeColdIndexAfterSnapshotAsync({
      sessionId,
      snapFile,
      messages,
      offsets,
      reconcile: this.reconcile,
    });
    this.bumpStateGen(sessionId);
    const stringifyMs = writeRes.stringifyMs;
    const writeMs = performance.now() - t0;
    const bytes = writeRes.bytes;
    const st = this.states.get(sessionId) ?? this.pendingEvict.get(sessionId);
    let sessionCount = 1;
    if (st) {
      st.bytes = bytes;
      st.lastSnapshotAt = Date.now();
      st.snapshotCount += 1;
      sessionCount = st.snapshotCount;
    }
    updateMetaIndexAfterSnapshotExact({
      metaIndex: this.metaIndex,
      sessionId,
      messages,
      reason: meta?.reason ?? 'explicit',
      snapStat: this.metaIndex ? this.statSnapshotSync(snapFile) : undefined,
      reconcile: this.reconcile,
    });
    this.totalSnapshots += 1;
    this.totalSnapshotBytes += bytes;
    this.totalSnapshotMs += writeMs;
    this.lastSnapshotMs = writeMs;
    this.lastStringifyMs = stringifyMs;
    this.statsWin.snapshotsSinceStats += 1;
    this.statsWin.snapshotBytesSinceStats += bytes;
    if (writeMs > this.statsWin.maxSnapshotMsSinceStats) this.statsWin.maxSnapshotMsSinceStats = writeMs;
    if (stringifyMs > this.statsWin.maxStringifyMsSinceStats) this.statsWin.maxStringifyMsSinceStats = stringifyMs;

    const slowOrLarge =
      writeMs >= SNAPSHOT_SLOW_WARN_MS ||
      stringifyMs >= SNAPSHOT_STRINGIFY_WARN_MS ||
      bytes >= SNAPSHOT_LARGE_WARN_BYTES;
    const data = buildSnapshotLogPayload({
      sessionId,
      reason: meta?.reason ?? 'explicit',
      totalSnapshots: this.totalSnapshots,
      sessionCount,
      messagesLen: messages.length,
      bytes,
      stringifyMs,
      tmpWriteMs: writeRes.tmpWriteMs,
      renameMs: writeRes.renameMs,
      writeMs,
      offloadedCards: meta?.offloadedCards ?? 0,
      offloadedBytes: meta?.offloadedBytes,
      journalOps: meta?.journalOps,
      journalBytes: meta?.journalBytes,
      slowOrLarge,
    });
    if (slowOrLarge) log.warn('messageStore', 'snapshot written (slow or large)', data);
    else log.debug('messageStore', 'snapshot written', data);
  }

  private async resetJournal(sessionId: string): Promise<void> {
    await resetJournalFileWithRetry(this.journalFile(sessionId));
  }
}
