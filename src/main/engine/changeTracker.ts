/**
 * ChangeTracker — per-session file-edit ledger with revert ("保命回退")，
 * 底层用影子 git 快照（ShadowGit，对标 opencode）。
 *
 * 每会话在**首个回合开始（AI 尚未动手）**拍一张影子快照（tree hash）作基线
 * —— 含用户未提交手改，race-free。之后：
 *   - 变更清单 = 该会话 touched 的文件 ∩「自基线以来有差异」的文件；
 *   - 无 fileChange 事件的树间 diff（shell 写文件）只在本回合出现过「可能写
 *     文件」的工具时才会归因给本会话（SessionManager → noteFileCapable）；
 *     纯读回合（浏览器/搜索/任务清单）不认领窗口内的并发改动；
 *   - 证据分级（精度优先）：E2 编辑事件直报 / E3 shell 具名路径（noteShellPaths）
 *     进 touched/turns；E4（仅工具窗口 mtime/ctime、无事件无具名）只进
 *     suspectTurns 供 auditList 宽召回，变更清单与回退一律不可见；回合末还会
 *     修剪「编辑后又还原到基线」的永久 touched 假阳性；
 *   - 回退默认**只撤销本会话的改动**（见下）；force/无归因兜底时才整文件恢复
 *     到基线 = `git checkout <baselineHash> -- <file>`（新建文件则删除）；
 *   - diff = 快照里的内容 vs 当前磁盘。
 * 只持久化 { baselineHash, touched{}, accepted{}, marks[], turns[]（含逐文件
 * stats）, auditTurns[], suspectTurns[], evidence{}, lastWriteHash{},
 * lastUndoSafety?, fallbackEligible? }（轻量，非全文）；跨重启仍可回退。
 *
 * 会话级精准回退（按 patch part 思路，但归因到回合）：
 * 每个回合开始/结束各拍一张快照存入 turns[]（before/after tree hash + 归属
 * 到本会话的变更文件清单 + 其中事件直报的子集 eventFiles）。整文件恢复会把
 * 同一文件上其他会话/手改的内容一起抹掉 —— 改为按回合倒序做三方合并
 * （git merge-file：current=磁盘现状，base=本会话回合后，other=回合前），
 * 逐回合撤销本会话的改动、保留他人的：位置不同 → 干净合并（可回退），
 * 位置交叉 → 冲突跳过进 conflicts（**不回退**），由 UI 提供 force 整文件恢复
 * 作显式逃生门。合并路径的破坏面被钉死在本会话回合窗口内的 changeset 上，
 * 窗口外的任何内容（外部编辑器/手改/别会话后续编辑）都碰不到。
 * 两道守卫（均为「仅回退本对话改动」服务）：
 *   - 纯兜底归因（无事件直报铁证）且被别会话台账持有的文件 → 直接拒动进
 *     conflicts（窗口误挂的别会话/外部改动不能合并了事）；
 *   - 合并冲突**不再**对单会话文件兜底整文件恢复到基线——「单会话」不排除
 *     外部编辑器写入，整恢复会把回合窗口外的手改一起抹掉；一律 conflicts。
 * 无回合归因（旧台账）的文件：被别会话持有/多会话共编 → conflicts，否则整
 * 文件恢复到基线。
 * 归属仲裁：回合内树间 diff 的文件，编辑事件直报（noteEdit）优先归自己；
 * 无事件的（shell 改动）若被并行会话认领则让出 —— 宁可不归因，不错抢。
 * 兜底认领另有避让闸口（ledgeredByOther）：只要其他会话台账（turns/touched/
 * accepted，不问时间窗）已持有该文件就不抢——claimedByOther 只挡本回合窗口
 * 内的并发认领，挡不住「文件早归别会话、本回合工具窗口内又被改了一次」
 * （共享 cwd 并行会话的典型误挂）。
 * 多会话：各持自己的不可变基线 hash 与回合台账，回退互不干扰。
 *
 * 「赛马 Builder 归并」：主对话通过 link() 只记 Builder 会话引用（同 cwd），
 * listMerged/diffMerged/acceptMerged/revertMerged 按路径解析回实际归属会话 ——
 * 不复制 touched/turns，主对话接受/回退即直接操作 Builder 台账，两边天然一致。
 *
 * 「回退到某个提问」（undoPreview/undoRevert）的回退集 = diffStat(mark.hash)
 * ∩（touched ∪ accepted），口径与变更面板 list() 一致 —— 只还原本会话动过
 * 的文件；用户手改、构建/依赖副作用、共享 cwd 的其他会话写入一律不动（不
 * 会回退的变更按原因经 preview.skipped 透出，preview.unattributed 只统计
 * 既不在 files 也不在 skipped 的剩余条目）。还原文式按
 * undoSet 计划：mark 后有回合归因的文件逐回合三方合并（只撤本会话 hunk，
 * 保留他人不同位置编辑；位置交叉冲突跳过），无回合归因的整文件还原（别
 * 会话持有时跳过）。
 * undoRevert/revert 动手改盘前会先拍一张反悔快照（undo-the-undo）存入台账
 * lastUndoSafety（单槽覆盖，含本次实际还原文档清单）并写日志 —— 回退会
 * 丢弃 ts ≥ mark.ts 的 marks，被还原文件的「回退前内容」自此失去可查询
 * 引用，这张快照是误确认后的恢复能力。变更面板「撤销回退」入口
 * （undoLastRevert）一键把上次还原文档恢复到回退前内容并重新挂账；手动
 * 恢复路径（影子仓库内容寻址，hash 即全部文件全文）：
 *   git --git-dir "<userData>/shadow-git/<sha1(root)>" --work-tree "<root>" \
 *       checkout <lastUndoSafety.hash> -- <相对路径>
 * （hash 同时见日志 scope=changes 的「undo safety snapshot」行。）
 */

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';

import type { SessionChangeDiff, SessionChangeEntry, SessionRevertResult, UndoPreview } from '@shared/ipc';
import type { RaceBuilderChangeSummary, RaceBuilderRevertResult } from '@shared/race';
import type { ShadowGitSettings, ShadowRefusal, ToolCallStatus } from '@shared/types';
import * as fallback from './changeTrackerFallback';
import { L } from '../i18n';
import { log } from '../log/logger';
import { pathKeyOf, pathOpsForPaths } from '../util/pathFlavor';
import { readBaselineGitHead } from '../worktree/sessionGitState';
import { mergeChanges, pathsFor, type EditReceipt } from './fileMutationRisk';
import {
  buildPathIndex,
  collectSessionKeepHashes,
  dropTurnFilesForRoot,
  executeNoteShellEvidence,
  hasByPathKey,
  loadSiblingLedgersForRoot,
  pruneForeignHistoricalE3Entries,
  relKeyOf,
  type HistoricalRecoveryStats,
  type KeepHashMode,
} from './changeTrackerHistorical';
import { isDriveRoot, ShadowGit, type ShadowOpContext } from './shadowGit';
import { sweepShadowRepos } from './shadowGitGc';
import { collectGcKeepHashesInLock, EphemeralHashPinStore } from './shadowGitStaging';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';
import { absorbInTracker, linkInTracker } from './changeTrackerAbsorb';
import { collectLinkedDescendants } from './changeTrackerClaimArbiter';
import { ownerKeyOfToolId } from './changeTrackerSemantic';
import {
  buildPendingFromInFlight,
  clearSessionWriteIntents,
  collectSessionFileToolWindows,
  createInFlightTurnStart,
  hasWindowOfOtherSession,
  isClaimedByOther,
  isForeignPath,
  isLedgeredByOther,
  isRepoBookkeepingRel,
  recordEdit,
  recordFileCapable,
  recordShellPaths,
  recordToolTerminal,
  releaseInFlightWriteIntents,
  releaseSessionWriteIntents,
  restorePreservedInFlightLedger,
  snapshotPreservedInFlightLedger,
  statChangedInFileToolWindow,
  takeSessionWriteIntents,
  type AttributionHost,
} from './changeTrackerAttribution';
import {
  ensureSessionCanonicalPaths,
  loadSessionLedger,
  persistSessionLedger,
  type LedgerCodecHost,
} from './changeTrackerLedgerCodec';
import {
  computeDiffScopeFor,
  runAcceptChanges,
  runAcceptMerged,
  runAuditListChanges,
  runListChanges,
  runRevertMerged,
  sharedDiffStat,
  type ChangeListHost,
} from './changeTrackerList';
import { isOutsideRootRel, markOpaqueWrite, normRel, routeOpaqueWrite, safeRead } from './changeTrackerSemantic';
import {
  detectRebindIsolateHistory,
  hasInRootPendingPaths,
  inspectForIsolateInTracker,
  type IsolateCheckHost,
} from './changeTrackerIsolate';
import { applySettledOpaqueWrite, runTurnEndScan, type TurnScanHost } from './changeTrackerTurnScan';
import {
  MAX_MARKS,
  MAX_TURNS,
  type DetailedDiffEntry,
  type DiffEntry,
  type FileToolWindow,
  type IndexedTurn,
  type InFlightTurnStart,
  type PathIndex,
  type PendingTurn,
  type SessionIsolateChangeCheck,
  type SessionState,
  type WriteIntent,
} from './changeTrackerTypes';

export type { SessionIsolateChangeCheck };
import {
  computeSessionsTouchedSummary,
  runRevert,
  runRevertSessionsToBaseline,
  runUndoLastRevert,
  runUndoPreview,
  runUndoRevert,
  type UndoHost,
} from './changeTrackerUndo';

const REL_MEMO_MAX = 50_000;

export class ChangeTracker {
  private readonly shadow = new ShadowGit();
  private readonly sessions = new Map<string, SessionState>();
  private readonly loaded = new Set<string>();
  /** 磁盘台账 JSON 解析损坏的会话（fail-closed：隔离前先拒绝，clear/rebind/delete 时清）。 */
  private readonly corruptLedgers = new Set<string>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
  /** 在途回合代次（clearState / discardOpenPendingTurn 递增，用于防在途 onTurnStart 快照写回僵尸 pending）。 */
  private readonly pendingTurnGen = new Map<string, number>();
  /** 关闭/删除代次（仅 discardOpenPendingTurn / clear 递增，rebindRoot 不递增），防 awaitRebind 期间被 discard 后装回僵尸 pending。 */
  private readonly discardGen = new Map<string, number>();
  /** 历史补账生命周期代次：onTurnStart / clear / clearState / prepareRebind / discard / undoRevert 时递增，拦截迟到异步写回。 */
  private readonly lifecycleGen = new Map<string, number>();
  /** onTurnStart / rebindRoot 异步 awaitRebind/snapshot 窗口内的写信号暂存（完成后折叠进 PendingTurn）。 */
  private readonly inFlightTurnStarts = new Map<string, InFlightTurnStart>();
  /** 已收到 turn.ended、但对应 onTurnStart/rebindRoot 快照仍在途的回合（FIFO）：
   *  `scanTurnEnd` 先 await 队首 promise，确保早到 turn.ended 的回合不会丢闭合或留僵尸 pending。 */
  private readonly closedInFlightStarts = new Map<string, InFlightTurnStart[]>();
  /** 已收到 turn.ended、但 scanTurnEnd 仍在串行链里排队的回合（FIFO）。
   *  为什么不能只靠 pendingTurns：扫描轮到执行时，下一回合可能已经 onTurnStart
   *  并安装了新 pending；此时读 pendingTurns 会把「上一回合的结束」扫成下一
   *  回合（起始 hash 错配、序号错配），并顺手删掉新回合的 pending。 */
  private readonly closedPendings = new Map<string, PendingTurn[]>();
  /** 正在异步执行 scanTurnEnd 的回合列表，确保快照/统计阻塞期间迟到的终态与回执仍能路由回原回合。 */
  private readonly scanningPendings = new Map<string, PendingTurn[]>();
  /** 在途 rebindRoot（换根快照是异步的）：onTurnStart/scanTurnEnd/list 必须先等它，
   *  否则「清账 → 快照」窗口内的回合扫描会读到空 pending，整回合归属丢失。 */
  private readonly rebinds = new Map<string, Promise<void>>();
  /** sessionId → 在途/排队中 rebindRoot 的全部目标 root 集合（供并发 GC / 手动清仓判忙）。 */
  private readonly rebindTargets = new Map<string, Set<string>>();
  /** 已删除会话墓碑：rebind 快照期间会话被删除时，不再重建孤儿台账。 */
  private readonly deleted = new Set<string>();
  /** 会话 × toolCallId → 本回合可写文件工具的起止窗口（回合结束消费后清理）。 */
  private readonly fileToolWindows = new Map<string, Map<string, FileToolWindow>>();
  /** 跨会话写窗口登记表（rootKey\0sessionId\0toolCallId → 起止）：同根下别的
   *  会话的 shell 窗口覆盖某次写入时，本会话不认领该文件（避免并行会话的
   *  shell 写入被对端窗口误挂）。 */
  private readonly writeIntents = new Map<string, WriteIntent>();
  /** 会话当前根（onTurnStart 记录）：noteFileCapable 没有 root 入参，跨会话
   *  窗口登记需要按根分账。 */
  private readonly sessionRoots = new Map<string, string>();
  private readonly dir = join(app.getPath('userData'), 'changes');
  /** isGitInvisible 的按目录缓存（目录 → 该级是否存在 .git 条目；实例级，不持久化）。 */
  private readonly gitInvisibleCache = new Map<string, boolean>();
  /** diffStat 结果缓存（5s TTL）与在飞去重，见 diffStatShared()。 */
  private readonly diffStatCache = new Map<string, { at: number; value: Map<string, DiffEntry> }>();
  private readonly diffStatInflight = new Map<string, Promise<Map<string, DiffEntry>>>();
  /** diffStatDetailed 的同款缓存：list() 在有回合 stats 时走 detailed 分支，
   *  而该分支是 scoped `add -A` + raw + numstat 三次 git spawn —— 桌面端与手机端
   *  轮询各自撞进来会重复付整份代价。键/失效口径与 diffStatShared 完全一致。 */
  private readonly diffStatDetailedCache = new Map<string, { at: number; value: Map<string, DetailedDiffEntry> }>();
  private readonly diffStatDetailedInflight = new Map<string, Promise<Map<string, DetailedDiffEntry>>>();
  /** diff 缓存代次：clearDiffCaches 递增以隔离写盘前在飞 promise，防止旧结果回写污染 5s 缓存。 */
  private diffCacheEpoch = 0;
  /** sessionId → 已完成台账路径规范化的根（ensureCanonicalPaths 的幂等标记）。 */
  private readonly canonicalRoots = new Map<string, string>();
  /** 台账路径索引（按 root 分账，脏了整表重建；见 pathIndexFor）。只缓存**当前
   *  一轮查询**需要的投影：一次 O(台账规模) 建表，替代「每个清单文件都全表扫一遍」
   *  的 O(清单文件数 × 台账规模)。 */
  private pathIndex = new Map<string, PathIndex>();
  /** 索引脏标记：任一台账结构变化置位（见 markLedgerDirty），下次取用时整表重建。 */
  private pathIndexDirty = true;
  /** normRel 的记忆化（绝对路径 → 相对 posix）。台账路径形态固定、重复率极高，
   *  纯函数按入参缓存安全；上限封顶防长跑无界增长。 */
  private readonly relMemo = new Map<string, string>();

  /** 影子 git 容量闸门判拒回调（SessionManager 注入做会话公告）。 */
  onShadowRefused?: (root: string, refusal: ShadowRefusal) => void;
  /** 瞬时判拒（scan-timeout）恢复回调：调用方据此撤下陈旧的行条/pill。 */
  onShadowRecovered?: (root: string) => void;
  /** 同工作区兄弟会话清单回调（SessionManager 注入）：重建路径索引前按需加载尚未打开的同根台账，确保跨重启避让与存量自愈可见。 */
  siblingSessionsForRoot?: (root: string) => Iterable<string>;
  /** 会话当前权威 cwd 回调（SessionManager 注入）：跨重启未加载时精确隔离多根工作区回合。 */
  sessionCwdFor?: (sessionId: string) => string | undefined;
  /** 会话当前全部有效工作区根列表回调（SessionManager 注入）：用于 legacy 无 root 回合的跨根隔离与多根保活。 */
  sessionWorkspaceRootsFor?: (sessionId: string) => readonly string[] | undefined;
  /** 会话归档状态回调（SessionManager 注入）：归档会话不参与活跃跨会话冲突仲裁与计数，但仍保留自身历史查看。 */
  isSessionArchived?: (sessionId: string) => boolean;
  /** 锁内 GC 活跃会话快照回调（SessionManager 注入，含派生会话有效归档继承）：消除异步等待与锁排队期间新会话/取消归档会话被误裁。 */
  gcLiveSessionIdsForRoot?: (root: string) => Iterable<string>;
  /** 变更家族根解析回调（SessionChangeRollupCoordinator 注入）：宿主 ↔ Builder ↔ XAgent 同家族免互斥。 */
  changeFamilyRootFor?: (sessionId: string) => string | undefined;
  /** 台账产生可见变化回调（注入协调器做家族上卷 + 250ms 节流失效推送）。 */
  onChangesVisible?: (sessionId: string) => void;
  /** 受控后台原生子代理归因段：复用 onTurnStart/PendingTurn 串行链，独立于主回合开关。 */
  private readonly backgroundAttributions = new Map<string, string>();
  /** 刚拍完但尚在 await 途中未落账的快照 hash 临时固定表（契约 615）。 */
  private readonly ephemeralPins = new EphemeralHashPinStore();

  /** 临时固定一个刚拍好的快照 tree hash；返回的释放函数幂等，必须在 finally 中调用。 */
  pinEphemeralHash(root: string, hash: string | null | undefined): () => void {
    return this.ephemeralPins.pin(root, hash);
  }

  /** 判断某 root 当前是否存在在途回合/换根/扫描/临时固定 hash —— 存在时禁止 GC 清空 index（契约 615）。 */
  private hasActiveTurnWorkForRoot(root: string): boolean {
    return this.ephemeralPins.hasActiveTurnWorkForRoot(root, {
      inFlightTurnStarts: this.inFlightTurnStarts,
      closedInFlightStarts: this.closedInFlightStarts,
      pendingTurns: this.pendingTurns,
      closedPendings: this.closedPendings,
      scanningPendings: this.scanningPendings,
      rebinds: this.rebinds,
      rebindTargets: this.rebindTargets,
      sessionRoots: this.sessionRoots,
      sessionCwdFor: this.sessionCwdFor,
    });
  }

  private hasActiveTurnWorkForRepo(name: string): boolean {
    return this.ephemeralPins.hasActiveTurnWorkForRepoName(name, {
      inFlightTurnStarts: this.inFlightTurnStarts,
      closedInFlightStarts: this.closedInFlightStarts,
      pendingTurns: this.pendingTurns,
      closedPendings: this.closedPendings,
      scanningPendings: this.scanningPendings,
      rebinds: this.rebinds,
      rebindTargets: this.rebindTargets,
      sessionRoots: this.sessionRoots,
      sessionCwdFor: this.sessionCwdFor,
    });
  }

  constructor() {
    this.shadow.onRefused = (root, refusal) => this.onShadowRefused?.(root, refusal);
    this.shadow.onRecovered = (root) => this.onShadowRecovered?.(root);
  }

  /** 同步影子 git 容量闸门阈值（settings.shadowGit）。 */
  setLimits(limits: ShadowGitSettings): void {
    this.shadow.limits = { ...limits };
  }

  private isInFlightOwned(sessionId: string, inFlight: InFlightTurnStart): boolean {
    if (this.inFlightTurnStarts.get(sessionId)?.id === inFlight.id) return true;
    return inFlight.closed === true && (this.closedInFlightStarts.get(sessionId)?.includes(inFlight) ?? false);
  }

  private removeClosedInFlight(sessionId: string, inFlight: InFlightTurnStart): void {
    const queue = this.closedInFlightStarts.get(sessionId);
    if (!queue) return;
    const idx = queue.indexOf(inFlight);
    if (idx >= 0) queue.splice(idx, 1);
    if (queue.length === 0) this.closedInFlightStarts.delete(sessionId);
  }

  private enqueueClosedPending(sessionId: string, pending: PendingTurn): void {
    const queue = this.closedPendings.get(sessionId);
    if (!queue) {
      this.closedPendings.set(sessionId, [pending]);
      return;
    }
    if (!queue.includes(pending)) queue.push(pending);
    if (queue.length > MAX_TURNS) queue.splice(0, queue.length - MAX_TURNS);
  }

  /** 回合开始（AI 未动手）：拍回合前快照（首个回合同时固化为该会话基线）。 */
  onTurnStart(sessionId: string, root: string): Promise<void> {
    this.bumpLifecycleGen(sessionId);
    const startDiscardGen = this.discardGen.get(sessionId) ?? 0;
    const prevClosedTail = this.closedInFlightStarts.get(sessionId)?.at(-1);
    const prevOpenInFlight = this.inFlightTurnStarts.get(sessionId);
    if (prevOpenInFlight) {
      releaseInFlightWriteIntents(this.writeIntents, prevOpenInFlight);
    }
    const inFlight = createInFlightTurnStart(root);
    // 必须在启动 async IIFE 前同步挂载，否则无 await 分支会先跑进 isInFlightOwned() 误判失权。
    this.inFlightTurnStarts.set(sessionId, inFlight);
    const run = (async (): Promise<void> => {
      try {
        if (this.rebinds.has(sessionId)) {
          await this.awaitRebind(sessionId);
        }
        if (prevClosedTail?.promise) {
          await prevClosedTail.promise.catch(() => undefined);
        }
        if (
          (!inFlight.closed && (this.discardGen.get(sessionId) ?? 0) !== startDiscardGen) ||
          this.deleted.has(sessionId) ||
          !this.isInFlightOwned(sessionId, inFlight)
        ) {
          releaseInFlightWriteIntents(this.writeIntents, inFlight);
          return;
        }
        this.ensureLoaded(sessionId);
        this.ensureCanonicalPaths(sessionId, root);
        // 清理上一回合残留的会话级窗口与旧写意图，保留属于当前 inFlight 及已闭合待扫回合的跨会话意图。
        if (!inFlight.closed) this.fileToolWindows.delete(sessionId);
        this.clearWriteIntents(sessionId, { preserveInFlight: inFlight, preserveClosed: true });
        this.sessionRoots.set(sessionId, root);
        const s = this.state(sessionId);
        let dirty = false;
        if (s.fallbackEligible !== false) {
          s.fallbackEligible = false;
          dirty = true;
        }
        const seq = s.nextTurnSeq;
        s.nextTurnSeq = seq + 1;
        dirty = true;
        const gen = this.pendingTurnGen.get(sessionId) ?? 0;
        const baselineHeadPromise = !s.baselineHash ? readBaselineGitHead(root).catch(() => undefined) : undefined;
        const hash = await this.shadow.snapshot(root, { sessionId, caller: 'onTurnStart' });
        const releaseHashPin = this.pinEphemeralHash(root, hash);
        try {
        const isStale = (): boolean =>
          this.sessions.get(sessionId) !== s ||
          this.sessionRoots.get(sessionId) !== root ||
          (!inFlight.closed && (this.pendingTurnGen.get(sessionId) ?? 0) !== gen) ||
          (!inFlight.closed && (this.discardGen.get(sessionId) ?? 0) !== startDiscardGen) ||
          this.deleted.has(sessionId) ||
          !this.isInFlightOwned(sessionId, inFlight);
        if (isStale()) {
          releaseInFlightWriteIntents(this.writeIntents, inFlight);
          if (dirty) this.persist(sessionId);
          return;
        }
        if (!hash) {
          const preWindows = !inFlight.closed ? this.fileToolWindows.get(sessionId) : undefined;
          if (preWindows && preWindows.size > 0) this.fileToolWindows.delete(sessionId);
          if (inFlight.hasMutation || (inFlight.windows?.size ?? 0) > 0 || (preWindows?.size ?? 0) > 0) {
            s.unverifiedClosedTurn = true;
            dirty = true;
          }
          releaseInFlightWriteIntents(this.writeIntents, inFlight);
          if (dirty) this.persist(sessionId);
          return;
        }
        // 先完成基线初始化/自愈，再将 inFlight 交接进 pendingTurns / closedPendings，
        // 确保紧随其后的 scanTurnEnd 永不会观察到悬空或未落定的 baselineHash。
        const refusal = this.shadow.getRefusalReason(root);
        if (fallback.isPermanentShadowRefusal(refusal)) {
          log.debug('changes', 'baseline check skipped — shadow git refused for root', { sessionId, root, reason: refusal.reason });
        } else {
          const baselineAlive = s.baselineHash ? await this.shadow.hasSnapshot(root, s.baselineHash) : false;
          if (!baselineAlive) {
            const staleBaseline = s.baselineHash ? `${s.baselineHash.slice(0, 8)}...` : undefined;
            const newBaseline = `${hash.slice(0, 8)}...`;
            const traceId = generateTraceId();
            shadowEventBus.emitEvent({
              timestamp: Date.now(),
              traceId,
              root,
              scope: 'heal',
              phase: 'detect',
              status: staleBaseline ? 'warn' : 'success',
              sessionId,
              caller: 'onTurnStart',
              staleBaseline,
              newBaseline,
            });
            if (staleBaseline) {
              log.warn('changes', 'baseline snapshot missing — re-baselining this session', {
                sessionId,
                staleBaseline,
                root,
              });
            } else {
              log.debug('changes', 'baseline hash not set — shot initial', { sessionId, root });
            }
            if (this.sessions.get(sessionId) === s && this.sessionRoots.get(sessionId) === root) {
              s.baselineHash = hash;
              dirty = true;
              shadowEventBus.emitEvent({
                timestamp: Date.now(),
                traceId,
                root,
                scope: 'heal',
                phase: 'reset',
                status: 'success',
                sessionId,
                caller: 'onTurnStart',
                staleBaseline,
                newBaseline,
              });
              log.info('changes', 'baseline reset complete', { sessionId, newBaseline });
              const gitHead = staleBaseline
                ? await readBaselineGitHead(root).catch(() => undefined)
                : baselineHeadPromise
                  ? await baselineHeadPromise
                  : await readBaselineGitHead(root).catch(() => undefined);
              if (
                this.sessions.get(sessionId) === s &&
                this.sessionRoots.get(sessionId) === root &&
                s.baselineHash === hash
              ) {
                if (gitHead !== undefined) s.baselineGitHead = gitHead;
                else delete s.baselineGitHead;
                dirty = true;
              }
            }
          }
        }
        if (isStale()) {
          releaseInFlightWriteIntents(this.writeIntents, inFlight);
          if (dirty) this.persist(sessionId);
          return;
        }
        const preWindows = !inFlight.closed ? this.fileToolWindows.get(sessionId) : undefined;
        if (preWindows && preWindows.size > 0) {
          this.fileToolWindows.delete(sessionId);
        }
        const built = buildPendingFromInFlight(this.writeIntents, inFlight, hash, seq, preWindows);
        if (inFlight.closed) {
          built.closed = true;
          this.enqueueClosedPending(sessionId, built);
          this.removeClosedInFlight(sessionId, inFlight);
        } else {
          this.pendingTurns.set(sessionId, built);
          if (this.inFlightTurnStarts.get(sessionId)?.id === inFlight.id) {
            this.inFlightTurnStarts.delete(sessionId);
          }
        }
        if (dirty) this.persist(sessionId);
        } finally {
          releaseHashPin();
        }
      } finally {
        if (this.inFlightTurnStarts.get(sessionId)?.id === inFlight.id) {
          this.inFlightTurnStarts.delete(sessionId);
        }
        this.removeClosedInFlight(sessionId, inFlight);
      }
    })();
    inFlight.promise = run;
    return run;
  }

  /** 本回合出现了可能写工作区文件的工具（execute/edit/task/写类 MCP）。
   *  只有这时 scanTurnEnd 才允许把「没有 fileChange 事件」的树间 diff 归因
   *  给本会话 —— 纯浏览器/搜索/任务清单回合不会抢并发改动。除资格开关外，
   *  还按 toolCallId 记录每个工具的起止窗口，回合末只认领 mtime 落在这些
   *  窗口内的文件，进一步排除「回合内但工具执行窗口外」的外部并发写入。
   *
   *  kind 区分证据强度：shell（或未知）= 保留窗口行为；edit/task 自身有
   *  路径级证据，不建窗口、不打开无事件归因；other 只记状态。 */
  noteFileCapable(
    sessionId: string,
    toolCallId?: string,
    status?: ToolCallStatus,
    kind?: 'shell' | 'edit' | 'task' | 'other',
  ): void {
    recordFileCapable(this.attributionHost(), sessionId, toolCallId, status, kind);
  }

  /** fallbackEligible 的落账（旧字段，随首次可写文件工具置 true 并持久化）。 */
  private noteFallbackEligible(sessionId: string): void {
    const s = this.state(sessionId);
    if (s.fallbackEligible === true) return;
    s.fallbackEligible = true;
    this.persist(sessionId);
  }

  /** shell 输出里具名的文件路径（相对/绝对均可）：只在**本回合窗口**内把
   *  该文件的 diff 提升为 E3；没有具名的窗口内文件一律降级 E4 疑似轨。
   *  opts.toolCallId 给定时同时按工具登记（终态失败时按 id 精确撤销）；
   *  缺省 = 只进回合级聚合集合（兼容旧调用，无法按工具撤销）。 */
  noteShellPaths(
    sessionId: string,
    paths: readonly string[],
    root: string,
    opts?: { toolCallId?: string },
  ): void {
    recordShellPaths(this.attributionHost(), sessionId, paths, root, opts);
  }

  async baselineChangedPaths(sessionId: string, root: string): Promise<string[]> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    return pathsFor(this.state(sessionId).baselineHash, root, (r, h) =>
      this.diffStatShared(r, h, undefined, { sessionId, caller: 'baselineChangedPaths' }),
    );
  }

  noteShellEvidence(
    sessionId: string,
    rawPath: string,
    root: string,
    candidates?: readonly string[],
    stats?: HistoricalRecoveryStats,
  ): string[] {
    const matched = executeNoteShellEvidence(
      {
        deleted: this.deleted,
        ensureLoaded: (id) => this.ensureLoaded(id),
        ensureCanonicalPaths: (id, r) => this.ensureCanonicalPaths(id, r),
        state: (id) => this.state(id),
        pathIndexFor: (r) => this.pathIndexFor(r),
        relOf: (r, abs) => this.relOf(r, abs),
        ledgeredByOther: (id, r, rel, idx) => this.ledgeredByOther(id, r, rel, idx),
        claimedByOther: (id, r, rel, sinceTs) => this.claimedByOther(id, r, rel, sinceTs),
        markLedgerDirty: () => this.markLedgerDirty(),
        persist: (id) => this.persist(id),
      },
      sessionId,
      rawPath,
      root,
      candidates,
      stats,
    );
    if (matched.length > 0) this.notifyChangesVisible(sessionId);
    return matched;
  }

  /** 工具终态（与 toolKind/toolName/title/command **无关**）：只收证据、不建证据。 */
  noteToolTerminal(sessionId: string, toolCallId: string | undefined, status: ToolCallStatus): void {
    recordToolTerminal(this.attributionHost(), sessionId, toolCallId, status);
  }

  private canonicalAbs(root: string, rawPath: string): string {
    const abs = pathOpsForPaths(root, rawPath).resolve(root, rawPath);
    return pathOpsForPaths(root, abs).join(root, normRel(root, abs));
  }

  /** 标记本会话编辑过某文件（fileChange 事件驱动）；重复编辑刷新最后编辑 ts。
   *  status=failed/canceled 只登记工具直报路径（诊断用），不做任何归属 ——
   *  失败的编辑不能把文件拉进变更清单。opts 缺省 = 成功（E2），兼容旧调用。 */
  noteEdit(
    sessionId: string,
    rawPath: string,
    root: string,
    opts?: { toolCallId?: string; status?: ToolCallStatus; receipt?: EditReceipt; created?: boolean },
  ): void {
    recordEdit(this.attributionHost(), sessionId, rawPath, root, opts);
    this.notifyChangesVisible(sessionId);
  }

  /** 非只读 task 卡自身执行时间窗起点（无子转录工具时的审计轨兜底，不干扰 E2 回执校验）。 */
  noteTaskAuditStart(sessionId: string, toolCallId: string | undefined): void {
    const buf = this.pendingTurns.get(sessionId) ?? this.inFlightTurnStarts.get(sessionId);
    if (!buf) return;
    const key = ownerKeyOfToolId(toolCallId);
    const map = (buf.auditWindows ??= new Map());
    if (!map.has(key)) map.set(key, { start: Date.now(), end: null });
    buf.allowUnattributed = true;
  }

  noteTaskAuditEnd(sessionId: string, toolCallId: string | undefined): void {
    const buf = this.pendingTurns.get(sessionId) ?? this.inFlightTurnStarts.get(sessionId);
    if (!buf) return;
    const key = ownerKeyOfToolId(toolCallId);
    const map = (buf.auditWindows ??= new Map());
    const now = Date.now();
    const existing = map.get(key);
    if (existing) existing.end = now;
    else map.set(key, { start: now, end: now });
  }

  /** 本回合出现过内容不可见的成功写者（子代理任务 / 无路径编辑）：
   *  整回合的 E2 内容回执链都可能被它改写 → 全部按 unknown 处理；
   *  重叠未 settle 回合全部 fail-closed；带 toolCallId 时可精确回溯已落账回合。 */
  noteOpaqueWrite(sessionId: string, toolCallId?: string): void {
    this.ensureLoaded(sessionId);
    const active = [
      this.pendingTurns.get(sessionId),
      this.inFlightTurnStarts.get(sessionId),
      ...(this.closedInFlightStarts.get(sessionId) ?? []),
      ...(this.closedPendings.get(sessionId) ?? []),
      ...(this.scanningPendings.get(sessionId) ?? []),
    ].filter((buf): buf is PendingTurn | InFlightTurnStart => buf !== undefined);
    const route = routeOpaqueWrite(active, this.state(sessionId).turns, toolCallId);
    for (const target of route.active) markOpaqueWrite(target, toolCallId);
    const root = this.sessionRoots.get(sessionId);
    if (route.settled && root && applySettledOpaqueWrite(this.state(sessionId), root, route.settled, toolCallId)) {
      this.markLedgerDirty();
      this.persist(sessionId);
    }
  }

  /** 回合结束（turn.ended 同步到达）：同时支持已落成 `PendingTurn` 与尚在快照等待窗的 `InFlightTurnStart`，
   *  均移出在途槽并按 FIFO 入队待扫，避免旧已闭合 pending 遮蔽下一回合在途缓冲或早到 turn.ended 留僵尸 pending。 */
  noteTurnEnded(sessionId: string): void {
    const pending = this.pendingTurns.get(sessionId);
    if (pending) {
      pending.closed = true;
      this.pendingTurns.delete(sessionId);
      this.enqueueClosedPending(sessionId, pending);
      return;
    }
    const inFlight = this.inFlightTurnStarts.get(sessionId);
    if (!inFlight) return;
    inFlight.closed = true;
    this.inFlightTurnStarts.delete(sessionId);
    const queue = this.closedInFlightStarts.get(sessionId);
    if (!queue) {
      this.closedInFlightStarts.set(sessionId, [inFlight]);
      return;
    }
    if (!queue.includes(inFlight)) queue.push(inFlight);
    if (queue.length > MAX_TURNS) queue.splice(0, queue.length - MAX_TURNS);
  }

  /** 等待本会话队首已闭合（或无已闭合但当前在途）的回合起始快照落地，供 `scanTurnEnd` 按序消费同一回合。 */
  private async awaitClosedTurnStart(sessionId: string): Promise<{ allowOpenFallback: boolean }> {
    let awaitedClosed = false;
    for (;;) {
      if ((this.closedPendings.get(sessionId)?.length ?? 0) > 0) {
        return { allowOpenFallback: false };
      }
      const head = this.closedInFlightStarts.get(sessionId)?.[0];
      if (!head?.promise) break;
      awaitedClosed = true;
      await head.promise.catch(() => undefined);
      if (this.closedInFlightStarts.get(sessionId)?.[0] === head) break;
    }
    if (awaitedClosed) return { allowOpenFallback: false };
    if (!this.pendingTurns.has(sessionId)) {
      const active = this.inFlightTurnStarts.get(sessionId);
      if (active?.promise) await active.promise.catch(() => undefined);
    }
    return { allowOpenFallback: true };
  }

  /** 回合结束扫尾：① 拍回合后快照、树间 diff 做归属仲裁后落账 turns，并把归属
   *  到本会话的文件（含 shell 改动）补进 touched；② 仅当没有回合数据时（重启
   *  丢了进行中回合）才退回基线扫描兜底，且其他会话已认领的不抢 —— 共享 cwd
   *  下绝不能把别会话的文件挂进本对话（旧版无差别全盘挂账的 bug）。 */
  async scanTurnEnd(sessionId: string, root: string): Promise<void> {
    await runTurnEndScan(this.scanHost(), sessionId, root);
    this.notifyChangesVisible(sessionId);
  }

  /** diffStat 单飞 + 5s TTL：多端/轮询重复调用只跑一次整仓 add+diff。 */
  private diffStatShared(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<Map<string, DiffEntry>> {
    return sharedDiffStat(this.listHost(), root, hash, paths, ctx);
  }

  /** 变更已落盘：两种 diff 缓存与在飞表代次立刻失效（不吃 TTL 陈旧值，也防写前在飞回写污染）。 */
  private clearDiffCaches(): void {
    this.diffCacheEpoch += 1;
    this.diffStatCache.clear();
    this.diffStatInflight.clear();
    this.diffStatDetailedCache.clear();
    this.diffStatDetailedInflight.clear();
  }

  /** list() 的 diffStat 路径域：只要本会话碰过的文件。 */
  private diffScopeFor(root: string, paths: Iterable<string>): string[] | undefined {
    return computeDiffScopeFor((r, p) => this.relOf(r, p), root, paths);
  }

  /** 本会话 AI 编辑过、且与基线有差异的文件清单（已接受文件也保留展示）。 */
  async list(sessionId: string, root: string): Promise<SessionChangeEntry[]> {
    return runListChanges(this.listHost(), sessionId, root);
  }

  /** **赛马审计口径**的变更摘要（list() 的宽召回超集）。 */
  async auditList(sessionId: string, root: string): Promise<{ entries: SessionChangeEntry[]; widened: number }> {
    return runAuditListChanges(this.listHost(), sessionId, root);
  }

  private ledgerHostOps() {
    return {
      load: (id: string) => this.ensureLoaded(id),
      rootOf: (id: string) => this.sessionRoots.get(id),
      canonPaths: (id: string, r: string) => this.ensureCanonicalPaths(id, r),
      canonAbs: (r: string, p: string) => this.canonicalAbs(r, p),
      stateOf: (id: string) => this.state(id),
      save: (id: string) => this.persist(id),
    };
  }

  private notifyChangesVisible(sessionId: string): void {
    this.onChangesVisible?.(sessionId);
  }

  /** 递归展开本会话全部 `linked` 子会话（任意深度，BFS + visited 防环）。 */
  private linkedEntries(sessionId: string): Array<readonly [string, string]> {
    this.ensureLoaded(sessionId);
    return collectLinkedDescendants(sessionId, (id) => {
      this.ensureLoaded(id);
      return this.sessions.get(id)?.linked;
    });
  }

  /** 只读访问器：本会话递归 `linked` 子会话 id 全集（不含宿主自身）。 */
  linkedSessionIds(hostId: string): string[] {
    return this.linkedEntries(hostId).map(([id]) => id);
  }

  /** 开启受控后台原生子代理归因段（幂等；已有在途回合时不另起）。 */
  beginBackgroundAttribution(sessionId: string, root: string): boolean {
    if (this.backgroundAttributions.has(sessionId)) return false;
    if (this.pendingTurns.has(sessionId) || this.inFlightTurnStarts.has(sessionId)) return false;
    this.backgroundAttributions.set(sessionId, root);
    void this.onTurnStart(sessionId, root).catch((err) => {
      log.warn('changes', 'background attribution turn start failed', { sessionId }, err instanceof Error ? err : undefined);
    });
    return true;
  }

  /** 取出并关闭后台归因段标记（返回根；未开启返回 undefined）。 */
  takeBackgroundAttributionRoot(sessionId: string): string | undefined {
    const root = this.backgroundAttributions.get(sessionId);
    if (root === undefined) return undefined;
    this.backgroundAttributions.delete(sessionId);
    return root || this.sessionRoots.get(sessionId) || this.sessionCwdFor?.(sessionId);
  }

  /** 挂接派生会话台账引用；同区子会话销毁前用 {@link absorb} 吸纳。 */
  link(hostId: string, srcId: string, srcRoot: string): void {
    linkInTracker(hostId, srcId, srcRoot, this.ledgerHostOps());
    this.notifyChangesVisible(hostId);
    this.notifyChangesVisible(srcId);
  }

  absorb(hostId: string, srcId: string, root?: string): void {
    const srcDirtyOpen = Boolean(hostId && srcId && hostId !== srcId && this.hasDirtyOpenTurn(srcId));
    const srcPriorRoot = Boolean(
      hostId &&
        srcId &&
        hostId !== srcId &&
        (this.ensureLoaded(srcId),
        this.corruptLedgers.has(srcId) || this.sessions.get(srcId)?.priorRootChangeRecorded),
    );
    absorbInTracker(hostId, srcId, root, this.ledgerHostOps());
    if (srcDirtyOpen || srcPriorRoot) {
      this.ensureLoaded(hostId);
      const hostState = this.state(hostId);
      let dirty = false;
      if (srcDirtyOpen && !hostState.unverifiedClosedTurn) {
        hostState.unverifiedClosedTurn = true;
        dirty = true;
      }
      if (srcPriorRoot && !hostState.priorRootChangeRecorded) {
        hostState.priorRootChangeRecorded = true;
        dirty = true;
      }
      if (dirty) this.persist(hostId);
    }
    this.notifyChangesVisible(hostId);
  }

  async listMerged(
    sessionId: string,
    root: string,
    opts?: { includeSuspects?: boolean; fresh?: boolean },
  ): Promise<SessionChangeEntry[]> {
    if (opts?.fresh) this.clearDiffCaches();
    // auditList 已内部执行 runListChanges；复用其前缀作为 own，消除 includeSuspects 时的双跑。
    const auditResult = opts?.includeSuspects ? await this.auditList(sessionId, root) : undefined;
    const own = auditResult
      ? auditResult.entries.slice(0, Math.max(0, auditResult.entries.length - auditResult.widened))
      : await this.list(sessionId, root);
    return mergeChanges({
      own,
      audited: auditResult?.entries,
      getLinked: (id) => {
        this.ensureLoaded(id);
        return this.sessions.get(id)?.linked;
      },
      hostSessionId: sessionId,
      list: (sourceId, sourceRoot) => this.list(sourceId, sourceRoot),
    });
  }

  /** 主对话口径的单文件 diff：解析到实际归属会话后取它的基线。 */
  async diffMerged(sessionId: string, root: string, abs: string): Promise<SessionChangeDiff> {
    const owner = this.resolveOwner(sessionId, abs);
    return this.diff(owner, this.rootFor(sessionId, owner, root), abs);
  }

  /** 主对话口径的接受：指定路径只落到归属会话；全部接受则覆盖本会话 +
   *  全部挂接 Builder 会话的待接受台账（excludePaths 可跳过已提交文件）。 */
  async acceptMerged(
    sessionId: string,
    root: string,
    path?: string,
    excludePaths?: ReadonlySet<string>,
  ): Promise<void> {
    return runAcceptMerged(this.listHost(), sessionId, root, path, excludePaths);
  }

  /** 主对话口径的回退：指定路径落到归属会话；全部回退按会话聚合结果（excludePaths 可跳过已提交文件）。 */
  async revertMerged(
    sessionId: string,
    root: string,
    path?: string,
    force = false,
    excludePaths?: ReadonlySet<string>,
  ): Promise<SessionRevertResult> {
    return runRevertMerged(this.listHost(), sessionId, root, path, force, excludePaths);
  }

  /** 读取会话基线时刻记录的真实 Git HEAD sha（'' = 当时为空仓，undefined = 非 Git 仓或旧台账）；
   *  宿主未跑过普通回合时回退查同根挂接子会话（赛马 Builder / XAgent）。 */
  baselineGitHeadFor(sessionId: string, root?: string): string | undefined {
    this.ensureLoaded(sessionId);
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    if (s.baselineGitHead !== undefined) return s.baselineGitHead;
    const hostRoot = root ?? this.sessionRoots.get(sessionId);
    const hostRootKey = hostRoot ? pathKeyOf(hostRoot) : undefined;
    for (const [linkedId, linkedRoot] of this.linkedEntries(sessionId)) {
      if (hostRootKey && linkedRoot && pathKeyOf(linkedRoot) !== hostRootKey) continue;
      this.ensureLoaded(linkedId);
      const linkedHead = this.sessions.get(linkedId)?.baselineGitHead;
      if (linkedHead !== undefined) return linkedHead;
    }
    return undefined;
  }

  /** 汇总本会话与全部挂接子会话按根目录映射的基线 Git HEAD（按 pathKeyOf 去重，优先保留宿主基线）。 */
  baselineGitHeadsFor(sessionId: string, root?: string): Map<string, string> {
    this.ensureLoaded(sessionId);
    const out = new Map<string, string>();
    const seenRootKeys = new Set<string>();
    const s = this.sessions.get(sessionId);
    if (!s) return out;
    const hostRoot = root ?? this.sessionRoots.get(sessionId);
    if (hostRoot && s.baselineGitHead !== undefined) {
      out.set(hostRoot, s.baselineGitHead);
      seenRootKeys.add(pathKeyOf(hostRoot));
    }
    for (const [linkedId, linkedRoot] of this.linkedEntries(sessionId)) {
      if (!linkedRoot) continue;
      const rk = pathKeyOf(linkedRoot);
      if (seenRootKeys.has(rk)) continue;
      this.ensureLoaded(linkedId);
      const linkedHead = this.sessions.get(linkedId)?.baselineGitHead;
      if (linkedHead !== undefined) {
        out.set(linkedRoot, linkedHead);
        seenRootKeys.add(rk);
      }
    }
    return out;
  }

  /** 按文件路径解析归属会话（含同仓挂接子会话如赛马 Builder）并读取该归属会话的基线 Git HEAD。 */
  baselineGitHeadForPath(sessionId: string, abs: string, root: string): string | undefined {
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const owner = this.resolveOwner(sessionId, abs);
    this.ensureLoaded(owner);
    return this.sessions.get(owner)?.baselineGitHead;
  }

  /** 返回本会话及挂接子会话台账中全部 `touched` 规范路径（回退/接受安全闸全集核验，不受 diffStat 缓存影响）。 */
  touchedPathsFor(sessionId: string, root: string): string[] {
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const out: string[] = [];
    const seen = new Set<string>();
    const addFrom = (sid: string, r: string): void => {
      this.ensureLoaded(sid);
      this.ensureCanonicalPaths(sid, r);
      const st = this.sessions.get(sid);
      if (!st) return;
      for (const p of st.touched.keys()) {
        const k = pathKeyOf(p);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(p);
      }
    };
    addFrom(sessionId, root);
    for (const [linkedId, linkedRoot] of this.linkedEntries(sessionId)) {
      addFrom(linkedId, linkedRoot);
    }
    return out;
  }

  /** 单文件的 before(快照)/after(磁盘)，供 diff 视图。 */
  async diff(sessionId: string, root: string, abs: string): Promise<SessionChangeDiff> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    const before = s.baselineHash ? await this.shadow.show(root, s.baselineHash, abs, { sessionId, caller: 'diff' }) : null;
    const after = existsSync(abs) ? safeRead(abs) : null;
    return { path: abs, before, after };
  }

  /**
   * 回退（默认**只撤销本会话的改动**）；path 省略 = 全部。
   *   - 有回合归因：按回合倒序三方合并，逐回合撤销本会话改动、保留其他会话
   *     /用户手改；冲突时多会话共编文件跳过（conflicts 交给 UI force），单
   *     会话文件兜底整文件恢复（与旧行为一致）。
   *   - 无回合归因（旧台账）：单会话文件整文件恢复；多会话共编文件不敢盲动
   *     → conflicts。
   *   - force：无视归因整文件恢复到基线（新建 = 删除）。
   * 返回 { reverted, conflicts }；动手改盘前拍反悔快照（lastUndoSafety）。
   */
  async revert(
    sessionId: string,
    root: string,
    path?: string,
    force = false,
    excludePaths?: ReadonlySet<string>,
  ): Promise<SessionRevertResult> {
    const result = await runRevert(this.undoHost(), sessionId, root, path, force, excludePaths);
    this.notifyChangesVisible(sessionId);
    return result;
  }

  /** 同步汇总多任会话的待处理改动摘要（供赛马换执行者 UI 判定，零 git spawn）。 */
  touchedSummary(
    sessionIds: readonly string[],
    root: string,
    refusedReason?: string,
  ): RaceBuilderChangeSummary | undefined {
    return computeSessionsTouchedSummary(this.undoHost(), sessionIds, root, refusedReason);
  }

  /** 倒序撤销多任赛马执行者会话改动并把反悔快照托管给宿主会话。 */
  revertSessionsToBaseline(
    sessionIds: readonly string[],
    root: string,
    hostSessionId?: string,
  ): Promise<RaceBuilderRevertResult> {
    return runRevertSessionsToBaseline(this.undoHost(), sessionIds, root, hostSessionId);
  }

  /**
   * 提问发送前拍快照 — 记录「回退到此提问」的还原点（AI 未动手，race-free）。
   * 快照是 best-effort：signal 中止（用户停止/投递超时）或 isMessageAlive
   * 判定该提问已被回退/移除时，**丢弃迟到快照**，绝不把孤儿 mark 写进台账
   * （用户实测：发送被取消后立即回退该提问，后台快照仍会补记一个指向已删
   * 消息的 mark）。
   */
  async markPrompt(
    sessionId: string,
    root: string,
    messageId: string,
    opts?: { signal?: AbortSignal; isMessageAlive?: () => boolean; shareRunningTurn?: boolean },
  ): Promise<void> {
    // 同步入口即持活跃操作租约，覆盖 awaitRebind 交接窗与 snapshot 微任务跳，彻底阻断并发 destroyShadowRepo 穿透。
    const releaseActiveOp = this.ephemeralPins.beginActiveOp(root);
    let releaseMarkPin: (() => void) | undefined;
    try {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    // turnSeq 必须在 await snapshot **之前**捕获：快照是异步的，期间可能
    // turn.started / turn.ended（分配或闭合序号），等价于按「发送时刻」定
    // 回合归属。只有 steer 显式 shareRunningTurn=true 才借用运行中的
    // pending.seq —— 普通 prompt 若借用，扫描在途的上一回合会把新提问的
    // mark 错误绑到旧回合（undo 多撤一回合）。
    // pending 已由 turn.ended 闭合（closed）时绝不复用：scanTurnEnd 可能
    // 还在排队，但那个回合已经结束。
    // 已知语义限制：steer 与回合共享 seq，undo 选回合时会把 steer 之前
    // 的部分一并撤销（与既有 ts 行为一致；回合内分段不在本轮实现）。
    const before = this.state(sessionId);
    const pending = this.pendingTurns.get(sessionId);
    const borrowRunning =
      opts?.shareRunningTurn === true &&
      pending !== undefined &&
      pending.closed !== true &&
      pending.seq !== undefined;
    const hash = await this.shadow.snapshot(root, { sessionId, caller: 'markPrompt' });
    releaseMarkPin = this.pinEphemeralHash(root, hash);
    if (!hash) return;
    if (opts?.signal?.aborted) return;
    if (opts?.isMessageAlive && !opts.isMessageAlive()) return;
    // 快照成功后重新取 state：快照期间若发生 rebind，旧对象可能已被清账
    // 丢弃，写入旧对象会静默丢 mark。
    const s = this.state(sessionId);
    // 借用运行回合的 seq 必须在 **await 之后**复核：snapshot 是整树 add +
    // write-tree（大根可达数秒），期间 turn.ended 完全可能到达并把同一个
    // pending.closed 置位（scanTurnEnd 还在排队）。若仍写旧回合的 seq，undo
    // 的 `t.turnSeq >= mark.turnSeq` 会把该已结束回合判成「mark 之后」，撤销
    // 用户提问之前就存在的改动（错报方向的数据丢失）。闭合/被替换 → 用当前
    // 台账的 nextTurnSeq（steer 实际启动的新回合会拿到这个序号）。
    const livePending = this.pendingTurns.get(sessionId);
    const borrowed = borrowRunning && livePending === pending && pending!.closed !== true;
    const turnSeq = borrowed
      ? pending!.seq!
      : borrowRunning
        ? s.nextTurnSeq
        : before.nextTurnSeq;
    s.marks.push({
      messageId,
      hash,
      ts: Date.now(),
      turnSeq,
      // 仅当确实借用了同一未闭合回合的 seq 才标记：回落 nextTurnSeq 的 mark
      // 属于下一回合，不应提示「会连带回退本回合更早编辑」。
      ...(borrowed ? { sharedTurn: true } : {}),
    });
    if (s.marks.length > MAX_MARKS) s.marks.splice(0, s.marks.length - MAX_MARKS);
    this.persist(sessionId);
    } finally {
      releaseMarkPin?.();
      releaseActiveOp();
    }
  }

  /** 丢弃某个提问的快照标记（steer 注入失败时清理孤儿标记，避免台账堆积）。 */
  async dropMark(sessionId: string, messageId: string): Promise<void> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    const s = this.state(sessionId);
    const before = s.marks.length;
    s.marks = s.marks.filter((m) => m.messageId !== messageId);
    if (s.marks.length !== before) this.persist(sessionId);
  }

  /** 回退到该提问将撤销的文件清单（仅本会话改动 ∩ 快照后差异）+ 未归属变更
   *  计数；null = 无快照（旧消息/cron）。 */
  async undoPreview(sessionId: string, root: string, messageId: string): Promise<UndoPreview | null> {
    return runUndoPreview(this.undoHost(), sessionId, root, messageId);
  }

  /** 执行回退：还原回退集内的文件，并丢弃该时点及之后的 marks/turns。
   *  回退集在执行时**重新计算** —— TOCTOU 硬约束：禁止缓存/复用 undoPreview
   *  的结果，预览→点击确认之间磁盘与台账可能已再变。
   *  处置方式按 undoSet 计划：有回合归因的文件走逐回合三方合并（只撤销 mark
   *  之后本会话回合的 changeset，保留他人/外部在不同位置的后续编辑；位置
   *  交叉冲突 → 跳过不动，宁留不毁）；无回合归因的文件整文件还原到 mark
   *  快照（不在快照 = 删除）。 */
  async undoRevert(sessionId: string, root: string, messageId: string): Promise<SessionRevertResult> {
    const result = await runUndoRevert(this.undoHost(), sessionId, root, messageId);
    this.notifyChangesVisible(sessionId);
    return result;
  }

  /** 上次回退的反悔快照信息（「撤销回退」入口的可用性 + 文件数）；null = 不可撤销
   *  （无快照 / 旧台账无文件清单 / 已消费）。 */
  revertSafety(sessionId: string): { files: string[]; ts: number } | null {
    this.ensureLoaded(sessionId);
    const safety = this.sessions.get(sessionId)?.lastUndoSafety;
    return safety?.files && safety.files.length > 0 ? { files: [...safety.files], ts: safety.ts } : null;
  }

  /** 撤销上次回退：把上次实际还原的文件恢复到回退前快照内容，并重新挂账
   *  （与基线重新有差异 → 回到变更清单待接受；accepted 记录不恢复，用户需重新
   *  接受）。仅在全部目标均恢复后清空反悔快照；零恢复原样保留、部分恢复收敛到
   *  未恢复子集（同步过滤 confirmedCreated/deletedFiles），解除阻断后可重试。
   *  对回退后遭外部重建或被修改的文件、以及父目录含 symlink 的路径一律拒覆；
   *  恢复后的文件回合归因不重建，再次回退走「无回合记录」路径。 */
  async undoLastRevert(sessionId: string, root: string): Promise<string[]> {
    const restored = await runUndoLastRevert(this.undoHost(), sessionId, root);
    this.notifyChangesVisible(sessionId);
    return restored;
  }

  /** 接受（保留改动、标记已接受，不动磁盘）；path 省略 = 全部（excludePaths 可跳过已提交文件）。 */
  async accept(
    sessionId: string,
    root: string,
    path?: string,
    excludePaths?: ReadonlySet<string>,
  ): Promise<void> {
    await runAcceptChanges(this.listHost(), sessionId, root, path, excludePaths);
    this.notifyChangesVisible(sessionId);
  }

  /** 会话删除时清理（内存 + 磁盘台账）。 */
  clear(sessionId: string): void {
    // 墓碑：若 rebindRoot 的快照还在途，回来后不得重建已删除会话的孤儿台账。
    this.deleted.add(sessionId);
    this.backgroundAttributions.delete(sessionId);
    this.bumpLifecycleGen(sessionId);
    this.bumpDiscardGen(sessionId);
    this.inFlightTurnStarts.delete(sessionId);
    this.closedInFlightStarts.delete(sessionId);
    this.clearState(sessionId);
  }

  lifecycleGeneration(sessionId: string): number {
    return this.lifecycleGen.get(sessionId) ?? 0;
  }

  private bumpLifecycleGen(sessionId: string): void {
    this.lifecycleGen.set(sessionId, (this.lifecycleGen.get(sessionId) ?? 0) + 1);
  }

  private bumpPendingTurnGen(sessionId: string): void {
    this.pendingTurnGen.set(sessionId, (this.pendingTurnGen.get(sessionId) ?? 0) + 1);
  }

  private bumpDiscardGen(sessionId: string): void {
    this.discardGen.set(sessionId, (this.discardGen.get(sessionId) ?? 0) + 1);
  }

  private hasDirtyOpenTurn(sessionId: string): boolean {
    const inFlight = this.inFlightTurnStarts.get(sessionId);
    if (inFlight?.hasMutation || (inFlight?.windows?.size ?? 0) > 0) return true;
    if ((this.fileToolWindows.get(sessionId)?.size ?? 0) > 0) return true;
    const pending = this.pendingTurns.get(sessionId);
    if (!pending || pending.closed) return false;
    const fallbackRoot = pending.root ?? this.sessionRoots.get(sessionId) ?? this.sessionCwdFor?.(sessionId) ?? '';
    return Boolean(
      pending.allowUnattributed ||
        pending.opaqueWrites === true ||
        pending.anySuccessfulMutation === true ||
        (pending.shellNamed?.size ?? 0) > 0 ||
        hasInRootPendingPaths(pending, fallbackRoot, sessionId, this.sessionWorkspaceRootsFor),
    );
  }

  /** 内部清账（rebind 自用，不写墓碑）；preserveInFlights 存在时保留对应新根等待窗的跨会话写意图与已闭合在途队列。 */
  private clearState(
    sessionId: string,
    preserveInFlights?: ReadonlySet<InFlightTurnStart>,
    preserveClosedInFlights?: InFlightTurnStart[],
  ): void {
    this.bumpLifecycleGen(sessionId);
    this.bumpPendingTurnGen(sessionId);
    this.sessions.delete(sessionId);
    this.loaded.delete(sessionId);
    this.corruptLedgers.delete(sessionId);
    this.pendingTurns.delete(sessionId);
    this.closedPendings.delete(sessionId);
    this.scanningPendings.delete(sessionId);
    if (preserveClosedInFlights && preserveClosedInFlights.length > 0) {
      this.closedInFlightStarts.set(sessionId, preserveClosedInFlights);
    } else {
      this.closedInFlightStarts.delete(sessionId);
    }
    clearSessionWriteIntents(
      this.writeIntents,
      sessionId,
      preserveInFlights && preserveInFlights.size > 0 ? { inFlightOwners: preserveInFlights } : undefined,
    );
    this.fileToolWindows.delete(sessionId);
    this.sessionRoots.delete(sessionId);
    this.canonicalRoots.delete(sessionId);
    this.markLedgerDirty();
    try {
      rmSync(this.file(sessionId), { force: true });
    } catch {
      /* ignore */
    }
  }

  /** 会话挂起/关闭（close）时丢弃内存态未闭环在途回合；若有未扫描写信号则持久化 fail-closed 标记（保留 baselineHash 与 closedPendings/closedInFlightStarts）。 */
  discardOpenPendingTurn(sessionId: string): void {
    this.backgroundAttributions.delete(sessionId);
    this.bumpLifecycleGen(sessionId);
    this.bumpDiscardGen(sessionId);
    this.bumpPendingTurnGen(sessionId);
    const dirtyOpen = this.hasDirtyOpenTurn(sessionId);
    const openInFlight = this.inFlightTurnStarts.get(sessionId);
    if (openInFlight) {
      releaseInFlightWriteIntents(this.writeIntents, openInFlight);
      this.inFlightTurnStarts.delete(sessionId);
    }
    this.fileToolWindows.delete(sessionId);
    this.clearWriteIntents(sessionId, { preserveClosed: true });
    this.pendingTurns.delete(sessionId);
    if (dirtyOpen) {
      this.ensureLoaded(sessionId);
      const s = this.state(sessionId);
      s.unverifiedClosedTurn = true;
      this.persist(sessionId);
    }
  }

  private prepareRebind(
    sessionId: string,
    root: string,
    running: boolean,
    opts?: { preserveIsolateHistory?: boolean },
  ): {
    aborted: boolean;
    rebindInFlight?: InFlightTurnStart;
    startDiscardGen: number;
  } {
    if (this.deleted.has(sessionId)) return { aborted: true, startDiscardGen: 0 };
    this.bumpLifecycleGen(sessionId);
    const rootKey = pathKeyOf(root);
    const existingInFlight = this.inFlightTurnStarts.get(sessionId);
    const preserveOpen =
      existingInFlight && pathKeyOf(existingInFlight.root) === rootKey ? existingInFlight : undefined;
    const existingClosed = this.closedInFlightStarts.get(sessionId) ?? [];
    const preserveClosed = existingClosed.filter((inf) => pathKeyOf(inf.root) === rootKey);
    const preservedList: InFlightTurnStart[] = [...(preserveOpen ? [preserveOpen] : []), ...preserveClosed];
    const preservedSet = new Set<InFlightTurnStart>(preservedList);
    let prevUnverified = false;
    let prevPriorRoot = false;
    if (opts?.preserveIsolateHistory) {
      // 冷会话重启后首次换根前必须先加载旧台账，避免 clearState 直接 rmSync 抹掉历史改动证据。
      ({ prevUnverified, prevPriorRoot } = detectRebindIsolateHistory(
        {
          sessions: this.sessions,
          corruptLedgers: this.corruptLedgers,
          pendingTurns: this.pendingTurns,
          inFlightTurnStarts: this.inFlightTurnStarts,
          closedInFlightStarts: this.closedInFlightStarts,
          fileToolWindows: this.fileToolWindows,
          sessionRoots: this.sessionRoots,
          sessionCwdFor: this.sessionCwdFor,
          sessionWorkspaceRootsFor: this.sessionWorkspaceRootsFor,
          ensureLoaded: (id) => this.ensureLoaded(id),
        },
        sessionId,
        preserveOpen,
        preservedSet,
      ));
    }
    const preservedLedger = snapshotPreservedInFlightLedger(
      this.sessions.get(sessionId),
      root,
      preservedList,
      (r, p) => this.canonicalAbs(r, p),
    );

    if (existingInFlight && !preserveOpen) {
      releaseInFlightWriteIntents(this.writeIntents, existingInFlight);
      this.inFlightTurnStarts.delete(sessionId);
    }
    this.clearState(sessionId, preservedSet, preserveClosed);
    if (preservedLedger || prevUnverified || prevPriorRoot) {
      this.ensureLoaded(sessionId);
      const nextState = this.state(sessionId);
      if (preservedLedger) restorePreservedInFlightLedger(nextState, preservedLedger);
      if (prevUnverified) nextState.unverifiedClosedTurn = true;
      if (prevPriorRoot) nextState.priorRootChangeRecorded = true;
      this.markLedgerDirty();
      if (prevUnverified || prevPriorRoot) this.persist(sessionId);
    }
    if (!running) {
      if (preservedLedger && !prevUnverified && !prevPriorRoot) this.persist(sessionId);
      return { aborted: true, startDiscardGen: 0 };
    }
    this.ensureLoaded(sessionId);
    this.sessionRoots.set(sessionId, root);
    let rebindInFlight: InFlightTurnStart | undefined;
    if (!preserveOpen) {
      rebindInFlight = createInFlightTurnStart(root);
      this.inFlightTurnStarts.set(sessionId, rebindInFlight);
    }
    return {
      aborted: false,
      rebindInFlight,
      startDiscardGen: this.discardGen.get(sessionId) ?? 0,
    };
  }

  /**
   * 会话被引擎搬到新根（opencode `session_move` / worktree / 多根切主目录）：丢弃旧根台账；
   * 多根同工作区切换时通过 `preserveIsolateHistory` 保留 `unverifiedClosedTurn` 与 `priorRootChangeRecorded`。
   */
  rebindRoot(
    sessionId: string,
    root: string,
    running: boolean,
    opts?: { preserveIsolateHistory?: boolean },
  ): Promise<void> {
    const prev = this.rebinds.get(sessionId);
    const finishSnapshot = async (
      rebindInFlight: InFlightTurnStart | undefined,
      startDiscardGen: number,
    ): Promise<void> => {
      let releaseRebindPin: (() => void) | undefined;
      try {
        const [hash, gitHead] = await Promise.all([
          this.shadow.snapshot(root, { sessionId, caller: 'rebindRoot' }).then((h) => {
            // 快照返回瞬间立即 pin，严禁等到 readBaselineGitHead 完成后再固定（防并发 GC 误清松散 tree，契约 615）。
            releaseRebindPin = this.pinEphemeralHash(root, h);
            return h;
          }),
          readBaselineGitHead(root).catch(() => undefined),
        ]);
        if (!hash || this.deleted.has(sessionId)) {
          if (rebindInFlight) {
            if (
              !this.deleted.has(sessionId) &&
              (rebindInFlight.hasMutation || (rebindInFlight.windows?.size ?? 0) > 0)
            ) {
              const s = this.state(sessionId);
              s.unverifiedClosedTurn = true;
              this.persist(sessionId);
            }
            releaseInFlightWriteIntents(this.writeIntents, rebindInFlight);
          }
          return;
        }
        const s = this.state(sessionId);
        s.baselineHash = hash;
        if (gitHead !== undefined) s.baselineGitHead = gitHead;
        else delete s.baselineGitHead;
        if (rebindInFlight) {
          const valid =
            this.isInFlightOwned(sessionId, rebindInFlight) &&
            (rebindInFlight.closed || (this.discardGen.get(sessionId) ?? 0) === startDiscardGen);
          if (valid) {
            const seq = s.nextTurnSeq;
            s.nextTurnSeq = seq + 1;
            const preWindows = !rebindInFlight.closed ? this.fileToolWindows.get(sessionId) : undefined;
            if (preWindows && preWindows.size > 0) this.fileToolWindows.delete(sessionId);
            const built = buildPendingFromInFlight(this.writeIntents, rebindInFlight, hash, seq, preWindows);
            if (rebindInFlight.closed) {
              built.closed = true;
              this.enqueueClosedPending(sessionId, built);
              this.removeClosedInFlight(sessionId, rebindInFlight);
            } else {
              this.pendingTurns.set(sessionId, built);
              if (this.inFlightTurnStarts.get(sessionId)?.id === rebindInFlight.id) {
                this.inFlightTurnStarts.delete(sessionId);
              }
            }
          } else {
            releaseInFlightWriteIntents(this.writeIntents, rebindInFlight);
          }
        }
        this.persist(sessionId);
      } finally {
        releaseRebindPin?.();
        if (rebindInFlight) {
          if (this.inFlightTurnStarts.get(sessionId)?.id === rebindInFlight.id) {
            this.inFlightTurnStarts.delete(sessionId);
          }
          this.removeClosedInFlight(sessionId, rebindInFlight);
        }
      }
    };

    let next: Promise<void>;
    if (!prev) {
      // 无前置在途 rebind 时同步清旧账并立即安装新根 inFlightTurnStart，消除首微任务空窗。
      const prep = this.prepareRebind(sessionId, root, running, opts);
      if (prep.aborted) {
        return Promise.resolve();
      }
      next = finishSnapshot(prep.rebindInFlight, prep.startDiscardGen);
      if (prep.rebindInFlight) prep.rebindInFlight.promise = next;
    } else {
      next = prev
        .catch(() => undefined)
        .then(async () => {
          const prep = this.prepareRebind(sessionId, root, running, opts);
          if (prep.aborted) return;
          if (prep.rebindInFlight) prep.rebindInFlight.promise = next;
          await finishSnapshot(prep.rebindInFlight, prep.startDiscardGen);
        });
    }
    const targetBag = this.rebindTargets.get(sessionId) ?? new Set<string>();
    targetBag.add(root);
    this.rebindTargets.set(sessionId, targetBag);
    this.rebinds.set(sessionId, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.rebinds.get(sessionId) === next) {
          this.rebinds.delete(sessionId);
          this.rebindTargets.delete(sessionId);
        }
      });
    return next;
  }

  /** 等待在途 rebind（读取方入口；失败不阻断）。 */
  private async awaitRebind(sessionId: string): Promise<void> {
    const pending = this.rebinds.get(sessionId);
    if (pending) await pending.catch(() => undefined);
  }

  // ---------------------------------------------------- shadow repo 维护

  /** 该会话台账（含进行中回合、未扫回合与同根挂接子会话）引用的全部快照 tree hash —— 安全 gc 的保活集。 */
  keepHashes(sessionId: string, opts?: { root?: string; visited?: Set<string>; mode?: KeepHashMode }): string[] {
    return collectSessionKeepHashes(sessionId, opts, {
      ensureLoaded: (id) => this.ensureLoaded(id),
      sessions: this.sessions,
      sessionRoots: this.sessionRoots,
      sessionCwdFor: this.sessionCwdFor,
      sessionWorkspaceRootsFor: this.sessionWorkspaceRootsFor,
      pendingTurns: this.pendingTurns,
      closedAndScanningPendings: (id) => this.closedAndScanningPendings(id),
      relOf: (r, abs) => this.relOf(r, abs),
    });
  }

  /** 最后一个同 root 会话删除后整仓销毁（引用计数判定在调用方）。 */
  async destroyRoot(root: string): Promise<void> {
    await this.shadow.destroy(root);
    this.clearDiffCaches();
    log.info('changes', 'shadow repo destroyed (last session of root deleted)', { root });
  }

  /** 磁盘上现存的影子仓库目录名清单（供存储页巡检）。 */
  listShadowRepos(): Promise<string[]> {
    return this.shadow.listRepos();
  }

  /** 按目录名整仓删除指定影子仓库（锁内复核在途回合/回退/换根消 TOCTOU，同步清 diff 缓存并返回真实释放字节数）。 */
  async destroyShadowRepo(name: string): Promise<number> {
    const freed = await this.shadow.destroyRepo(name, {
      beforeRemove: () => {
        if (this.hasActiveTurnWorkForRepo(name)) {
          throw new Error(
            L(
              '该工作区有回合正在执行，请等待结束后再清除快照库',
              'This workspace has an active turn — finish it before clearing snapshots',
            ),
          );
        }
      },
    });
    this.clearDiffCaches();
    return freed;
  }

  /** 只有显式清理模式才允许删除无活引用的整个影子仓库（单仓容错不中止全轮清扫）。 */
  async sweepShadow(
    liveRoots: ReadonlySet<string>,
    opts: { removeOrphans: boolean },
  ): Promise<{ removedRepos: number; removedTmpPacks: number; freedBytes: number; removedRepoNames: string[] }> {
    const res = await sweepShadowRepos({
      liveRoots,
      removeOrphans: opts.removeOrphans,
      listRepos: () => this.shadow.listRepos(),
      hasActiveWorkForRepo: (name) => this.hasActiveTurnWorkForRepo(name),
      destroyRepo: (name) => this.destroyShadowRepo(name),
      cleanStaleTmpPacks: (name) => this.shadow.cleanStaleTmpPacks(name),
    });
    if (res.removedRepos > 0) this.clearDiffCaches();
    return res;
  }

  /** 安全 gc（refs 投影 + gc --prune=now；详见 ShadowGit.gc）。
   *
   *  **锁内动态采集**：把 `keepHashes` 采集做成回调传入 `shadow.gc()`，在 `shadow.lock(root)` 内
   *  连同 `gcLiveSessionIdsForRoot`、`ephemeralPinnedHashes` 与全部在途回合会话现算保活集（契约 615）。
   */
  /** 判定根对应的影子仓库此刻是否正持有串行锁（供启动期 `skipIfBusy` 两段快检）。 */
  isShadowRepoLocked(root: string): boolean {
    return this.shadow.isRepoLocked(ShadowGit.repoNameFor(root));
  }

  async gcShadow(
    root: string,
    keepSessionIds: string[],
    opts?: {
      modes?: ReadonlyMap<string, KeepHashMode>;
      dropSessionIds?: ReadonlySet<string>;
      skipIfUnchanged?: boolean;
      caller?: string;
    },
    control?: {
      signal?: AbortSignal;
      skipIfBusy?: boolean;
    },
  ): Promise<{ beforeBytes: number; afterBytes: number; skippedLowDisk?: boolean; skippedUnchanged?: boolean; skippedBusy?: boolean } | null> {
    let lastHashCount = 0;
    let lastSessionCount = keepSessionIds.length;
    const collect = (): string[] => {
      const { hashes, sessionCount } = collectGcKeepHashesInLock({
        root,
        keepSessionIds,
        modes: opts?.modes,
        dropSessionIds: opts?.dropSessionIds,
        liveSessionIdsForRoot: this.gcLiveSessionIdsForRoot,
        keepHashes: (sid, mode) => this.keepHashes(sid, { root, mode }),
        ephemeralPins: this.ephemeralPins,
        pendingTurns: this.pendingTurns,
        closedPendings: this.closedPendings,
        scanningPendings: this.scanningPendings,
        sessionRoots: this.sessionRoots,
        sessionCwdFor: this.sessionCwdFor,
      });
      lastHashCount = hashes.length;
      lastSessionCount = sessionCount;
      return hashes;
    };
    const result = await this.shadow.gc(
      root,
      collect,
      {
        caller: opts?.caller ?? 'gcShadow',
        canClearEmptyIndex: () => !this.hasActiveTurnWorkForRoot(root),
        skipIfUnchanged: opts?.skipIfUnchanged,
      },
      control,
    );
    if (result?.skippedBusy) {
      log.info('changes', 'shadow git gc skipped (busy)', {
        root,
        skippedBusy: true,
      });
    } else {
      log.info('changes', 'shadow git gc done', {
        root,
        sessionIds: lastSessionCount,
        keptHashes: lastHashCount,
        beforeBytes: result?.beforeBytes ?? 0,
        afterBytes: result?.afterBytes ?? 0,
        ...(result?.skippedLowDisk ? { skippedLowDisk: true } : {}),
        ...(result?.skippedUnchanged ? { skippedUnchanged: true } : {}),
      });
    }
    return result;
  }

  // ------------------------------------------------------------- internals

  private state(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        baselineHash: null,
        touched: new Map(),
        accepted: new Map(),
        marks: [],
        turns: [],
        auditTurns: [],
        suspectTurns: [],
        evidence: new Map(),
        lastWriteHash: new Map(),
        protectedUntracked: new Set(),
        confirmedCreated: new Set(),
        confirmedCreatedMeta: new Map(),
        linked: new Map(),
        nextTurnSeq: 1,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** 解析一条绝对路径在主对话口径下实际归属哪个会话（与 listMerged 合并
   *  策略同序）：主对话待接受 → 挂接 Builder 待接受 → 主对话已接受 →
   *  挂接 Builder 已接受 → 兜底主对话。 */
  private resolveOwner(sessionId: string, abs: string): string {
    this.ensureLoaded(sessionId);
    const host = this.state(sessionId);
    const rootHint = this.sessionRoots.get(sessionId) ?? this.sessionCwdFor?.(sessionId) ?? abs;
    const linked = this.linkedEntries(sessionId);
    if (hasByPathKey(host.touched, abs, rootHint)) return sessionId;
    for (const [sourceId, sourceRoot] of linked) {
      const source = this.state(sourceId);
      if (hasByPathKey(source.touched, abs, sourceRoot || rootHint)) return sourceId;
    }
    if (hasByPathKey(host.accepted, abs, rootHint)) return sessionId;
    for (const [sourceId, sourceRoot] of linked) {
      const source = this.state(sourceId);
      if (hasByPathKey(source.accepted, abs, sourceRoot || rootHint)) return sourceId;
    }
    return sessionId;
  }

  /** 归属会话对应的影子 git 根：主对话用调用方 root，挂接会话用挂接时记录的根。 */
  private rootFor(sessionId: string, ownerId: string, fallbackRoot: string): string {
    if (ownerId === sessionId) return fallbackRoot;
    for (const [id, root] of this.linkedEntries(sessionId)) {
      if (id === ownerId) return root || fallbackRoot;
    }
    return fallbackRoot;
  }

  /** 错挂判定：本会话回合台账从未归属过、且已被其他会话回合认领的文件。
   *  旧版基线扫描不问归属全盘挂账，共享 cwd 下会把别会话的文件挂进本对话
   *  （变更清单/回退预览里冒出本对话没动过的文件）—— 展示与回退时剔除。
   *
   *  **本会话自己的归属证据（E2 编辑直报 / E3 工具窗口具名）不参与错挂判定**：
   *  错挂的形态是「旧版兜底扫描产出的无证据条目」，有证据的条目是本会话真动过
   *  的文件，即便别会话台账也持有同一文件（共享 cwd 并行共编）也必须可见。
   *
   *  现场（2026-10-28 用户报障「输入框上方 N 个文件变更行条不见了」）：会话开着
   *  一个跨小时的长回合，`turn.ended` 还没到 → 本会话 `turns` 里没有这一回合的
   *  记录；同仓另一会话刚收尾了一个改同一对文件的回合 → 旧实现把本会话的 E2
   *  文件判成「历史错挂」整条剔除 → 清单为空 → 行条消失；等本回合收尾又会
   *  冒出来。回退轨不受影响：`revert()` 走 `shared` + `ledgeredByOther` 守卫，
   *  `undoSet()` 另有 `ledgeredByOther` 兜底，放行展示不会整文件还原别人的内容。 */
  private isForeign(sessionId: string, root: string, rel: string, abs: string): boolean {
    return isForeignPath(this.attributionHost(), this.pendingTurns, sessionId, root, rel, abs);
  }

  /** 引擎直报但影子 git 不可见判定（嵌套仓库或位于会话工作区根之外）。 */
  private isGitInvisible(root: string, abs: string): boolean {
    if (!root || isOutsideRootRel(this.relOf(root, abs))) return true;
    const ops = pathOpsForPaths(root, abs);
    const rootKey = pathKeyOf(root);
    let dir = ops.dirname(abs);
    for (;;) {
      const key = pathKeyOf(dir);
      if (key === rootKey) return false; // 到 root（不含）：停止
      const hit = this.gitInvisibleCache.get(key) ?? existsSync(join(dir, '.git'));
      if (!this.gitInvisibleCache.has(key)) this.gitInvisibleCache.set(key, hit);
      if (hit) return true;
      const parent = ops.dirname(dir);
      if (parent === dir) return false; // 文件系统根（路径在 root 之外的情况）
      dir = parent;
    }
  }

  private closedAndScanningPendings(sessionId: string): PendingTurn[] {
    return [
      ...(this.closedPendings.get(sessionId) ?? []),
      ...(this.scanningPendings.get(sessionId) ?? []),
    ];
  }

  private clearWriteIntents(
    sessionId: string,
    opts?: { preserveInFlight?: InFlightTurnStart; preserveClosed?: boolean },
  ): void {
    const owners = opts?.preserveClosed ? new Set(this.closedAndScanningPendings(sessionId)) : undefined;
    const inFlightOwners = new Set<InFlightTurnStart>();
    if (opts?.preserveInFlight) inFlightOwners.add(opts.preserveInFlight);
    if (opts?.preserveClosed) {
      for (const closedStart of this.closedInFlightStarts.get(sessionId) ?? []) inFlightOwners.add(closedStart);
    }
    clearSessionWriteIntents(
      this.writeIntents,
      sessionId,
      owners?.size || inFlightOwners.size
        ? {
            ...(owners?.size ? { owners } : {}),
            ...(inFlightOwners.size ? { inFlightOwners } : {}),
          }
        : undefined,
    );
  }

  private takeWriteIntents(sessionId: string, pending?: PendingTurn): Array<[string, WriteIntent]> {
    if (pending) return takeSessionWriteIntents(this.writeIntents, sessionId, pending);
    const owners = new Set(this.closedAndScanningPendings(sessionId));
    const openPending = this.pendingTurns.get(sessionId);
    if (openPending) owners.add(openPending);
    const inFlightOwners = new Set(this.closedInFlightStarts.get(sessionId));
    const openInFlight = this.inFlightTurnStarts.get(sessionId);
    if (openInFlight) inFlightOwners.add(openInFlight);
    return takeSessionWriteIntents(this.writeIntents, sessionId, undefined, { owners, inFlightOwners });
  }

  private releaseWriteIntents(entries: Array<[string, WriteIntent]>): void {
    releaseSessionWriteIntents(this.writeIntents, entries);
  }

  private collectFileToolWindows(sessionId: string): Array<{ start: number; end: number }> {
    return collectSessionFileToolWindows(this.fileToolWindows, sessionId);
  }

  private isRepoBookkeepingFile(rel: string, root?: string): boolean {
    return isRepoBookkeepingRel(rel, root);
  }

  /** 当前尚未闭合的在途回合里正在新建的路径集合（含 confirmedNewFiles 与 confirmedCreatedOwners，供外部删盘回收跳过写前登记态）。 */
  private activeConfirmedNewFiles(sessionId: string, excludePending?: PendingTurn): ReadonlySet<string> | undefined {
    const out = new Set<string>();
    const collect = (
      buf: { confirmedNewFiles?: Set<string>; confirmedCreatedOwners?: Map<string, Set<string>> } | undefined,
    ): void => {
      if (!buf) return;
      if (buf.confirmedNewFiles) for (const abs of buf.confirmedNewFiles) out.add(abs);
      if (buf.confirmedCreatedOwners) for (const abs of buf.confirmedCreatedOwners.keys()) out.add(abs);
    };
    const pending = this.pendingTurns.get(sessionId);
    if (pending && pending !== excludePending && !pending.closed) collect(pending);
    collect(this.inFlightTurnStarts.get(sessionId));
    for (const closedStart of this.closedInFlightStarts.get(sessionId) ?? []) collect(closedStart);
    return out.size > 0 ? out : undefined;
  }

  private changedInFileToolWindow(
    root: string,
    rel: string,
    windows: Array<{ start: number; end: number }>,
  ): { mtimeMs: number; ctimeMs: number } | null {
    return statChangedInFileToolWindow(root, rel, windows);
  }

  private windowOfOther(
    sessionId: string,
    root: string,
    times: { mtimeMs: number; ctimeMs: number },
  ): boolean {
    return hasWindowOfOtherSession(
      this.writeIntents,
      sessionId,
      root,
      times,
      (id) => this.changeFamilyRootFor?.(id),
      this.isSessionArchived,
    );
  }

  private ledgeredByOther(sessionId: string, root: string, rel: string, index = this.pathIndexFor(root)): boolean {
    return isLedgeredByOther(
      sessionId,
      index,
      rel,
      this.isSessionArchived,
      (id) => this.changeFamilyRootFor?.(id),
    );
  }

  private claimedByOther(sessionId: string, root: string, rel: string, sinceTs: number): boolean {
    return isClaimedByOther(this.pendingTurns, (r, p) => this.turnsFor(r, p), sessionId, root, rel, sinceTs, {
      closedPendings: this.closedPendings,
      scanningPendings: this.scanningPendings,
      inFlightTurnStarts: this.inFlightTurnStarts,
      closedInFlightStarts: this.closedInFlightStarts,
      sessionRoots: this.sessionRoots,
      sessionCwdFor: this.sessionCwdFor,
      isSessionArchived: this.isSessionArchived,
      changeFamilyRootFor: (id) => this.changeFamilyRootFor?.(id),
    });
  }

  /** 该文件已不再属于本会话的待回退变更（回退/接受后）—— 从各回合归因里
   *  摘掉，避免下次回退把「已还原/已确认保留」的旧回合再撤销一遍。 */
  private dropTurnFiles(s: SessionState, rel: string, root?: string): void {
    dropTurnFilesForRoot(s, rel, root);
    this.markLedgerDirty();
  }

  /** rel → 归因回合列表（只含调用方要看的会话/时间窗之外的口径裁剪由调用方做）。 */
  private turnsFor(root: string, rel: string): IndexedTurn[] {
    return this.pathIndexFor(root).turns.get(relKeyOf(root, rel)) ?? [];
  }

  /** 相对 posix 路径（记忆化）。台账路径形态固定、重复率极高，而 relative() 是
   *  逐次字符串解析 —— 5,896 文件的清单里同一批路径会被反复归一。 */
  private relOf(root: string, abs: string): string {
    const key = `${root}\u0000${abs}`;
    const hit = this.relMemo.get(key);
    if (hit !== undefined) return hit;
    const rel = normRel(root, abs);
    if (this.relMemo.size >= REL_MEMO_MAX) this.relMemo.clear(); // 粗粒度封顶：够用且无淘汰开销
    this.relMemo.set(key, rel);
    return rel;
  }

  /** 使跨会话路径索引缓存失效（供会话归档/取消归档状态切换后立即刷新仲裁视口）。 */
  invalidatePathIndex(): void {
    this.markLedgerDirty();
  }

  /** 台账结构已变（touched/accepted/turns 增删改）→ 索引下次取用时整表重建。
   *  调用点覆盖全部结构写入路径；漏调不致命（下次写入仍会置位），只是可能多跑
   *  一轮旧表 —— 故宁可多调，不可漏调。 */
  private markLedgerDirty(): void {
    this.pathIndexDirty = true;
  }

  private pruneForeignHistoricalE3(sessionId: string, root: string): string[] {
    return pruneForeignHistoricalE3Entries(
      this.attributionHost(),
      this.pendingTurns,
      sessionId,
      root,
      (r, abs) => this.relOf(r, abs),
    );
  }

  /** 取（必要时重建）该 root 的路径索引。 */
  private pathIndexFor(root: string): PathIndex {
    if (this.pathIndexDirty || !this.pathIndex.has(root)) {
      loadSiblingLedgersForRoot(
        root,
        this.siblingSessionsForRoot,
        this.loaded,
        this.deleted,
        (sid) => this.ensureLoaded(sid),
      );
    }
    if (!this.pathIndexDirty) {
      const hit = this.pathIndex.get(root);
      if (hit) return hit;
    } else {
      this.pathIndex.clear();
      this.pathIndexDirty = false;
    }
    const index = buildPathIndex(
      this.sessions,
      this.sessionRoots,
      root,
      (r, p) => this.relOf(r, p),
      this.sessionCwdFor,
      {
        isSessionArchived: this.isSessionArchived,
        sessionWorkspaceRootsFor: this.sessionWorkspaceRootsFor,
        changeFamilyRootFor: (id) => this.changeFamilyRootFor?.(id),
      },
    );
    this.pathIndex.set(root, index);
    return index;
  }

  private file(sessionId: string): string {
    return join(this.dir, `${sessionId}.json`);
  }

  /** 台账路径键的一次性规范化迁移（legacy → canonical）。
   *
   *  旧台账的 touched/accepted/evidence/lastWriteHash 可能是正斜杠 / 带 `.`
   *  段的路径，而新写入统一走 canonicalAbs —— 不迁移会在 Windows 上让同一
   *  文件出现两份键（清单双行；回退只摘掉规范键，旧键下次又把文件复活）。
   *  ensureLoaded 时根未知，故在首次拿到 root 的入口惰性执行；同一会话同一
   *  根只跑一次（rebind/清账会重置标记）。 */
  private shadowCheckForRoot(root: string): { refusal: ShadowRefusal | null; unavailable: boolean } {
    if (!root) return { refusal: null, unavailable: false };
    const { refusal: recordedRefusal, diffFailed } = this.shadow.getIsolateShadowStatus(root);
    const driveRootRefusal: ShadowRefusal | null =
      !recordedRefusal && isDriveRoot(root) && !this.shadow.limits.allowDriveRoot
        ? { reason: 'drive-root' }
        : null;
    const refusal = recordedRefusal ?? driveRootRefusal;
    return {
      refusal,
      unavailable: refusal !== null || diffFailed,
    };
  }

  private isolateCheckHost(): IsolateCheckHost {
    return {
      sessions: this.sessions,
      corruptLedgers: this.corruptLedgers,
      pendingTurns: this.pendingTurns,
      inFlightTurnStarts: this.inFlightTurnStarts,
      closedInFlightStarts: this.closedInFlightStarts,
      fileToolWindows: this.fileToolWindows,
      sessionRoots: this.sessionRoots,
      awaitRebind: (sessionId) => this.awaitRebind(sessionId),
      ensureLoaded: (sessionId) => this.ensureLoaded(sessionId),
      shadowCheckForRoot: (root) => this.shadowCheckForRoot(root),
      closedAndScanningPendings: (sessionId) => this.closedAndScanningPendings(sessionId),
      relOf: (root, abs) => this.relOf(root, abs),
    };
  }

  /** 派生隔离 Worktree 前的轻量只读门禁检查（委托 changeTrackerIsolate.ts，不触发慢扫）。 */
  inspectForIsolate(
    sessionId: string,
    root: string,
    extraRoots?: readonly string[],
  ): Promise<SessionIsolateChangeCheck> {
    return inspectForIsolateInTracker(this.isolateCheckHost(), sessionId, root, extraRoots);
  }

  private ledgerHost(): LedgerCodecHost {
    return {
      dir: this.dir,
      file: (sessionId) => this.file(sessionId),
      loaded: this.loaded,
      deleted: this.deleted,
      corruptLedgers: this.corruptLedgers,
      canonicalRoots: this.canonicalRoots,
      sessions: this.sessions,
      canonicalAbs: (root, rawPath) => this.canonicalAbs(root, rawPath),
      markLedgerDirty: () => this.markLedgerDirty(),
    };
  }

  private scanHost(): TurnScanHost {
    return {
      shadow: this.shadow,
      closedPendings: this.closedPendings,
      scanningPendings: this.scanningPendings,
      pendingTurns: this.pendingTurns,
      fileToolWindows: this.fileToolWindows,
      awaitRebind: (sessionId) => this.awaitRebind(sessionId),
      awaitClosedTurnStart: (sessionId) => this.awaitClosedTurnStart(sessionId),
      ensureLoaded: (sessionId) => this.ensureLoaded(sessionId),
      ensureCanonicalPaths: (sessionId, root) => this.ensureCanonicalPaths(sessionId, root),
      state: (sessionId) => this.state(sessionId),
      collectFileToolWindows: (sessionId) => this.collectFileToolWindows(sessionId),
      collectAuditToolWindows: (pending) =>
        [...(pending?.auditWindows?.values() ?? [])].map((w) => ({ start: w.start, end: w.end ?? Date.now() })),
      takeWriteIntents: (sessionId, pending) => this.takeWriteIntents(sessionId, pending),
      releaseWriteIntents: (entries) => this.releaseWriteIntents(entries),
      isRepoBookkeepingFile: (rel, root) => this.isRepoBookkeepingFile(rel, root),
      activeConfirmedNewFiles: (sessionId, excludePending) => this.activeConfirmedNewFiles(sessionId, excludePending),
      changedInFileToolWindow: (root, rel, windows) => this.changedInFileToolWindow(root, rel, windows),
      windowOfOther: (sessionId, root, times) => this.windowOfOther(sessionId, root, times),
      claimedByOther: (sessionId, root, rel, sinceTs) => this.claimedByOther(sessionId, root, rel, sinceTs),
      ledgeredByOther: (sessionId, root, rel) => this.ledgeredByOther(sessionId, root, rel),
      markLedgerDirty: () => this.markLedgerDirty(),
      persist: (sessionId) => this.persist(sessionId),
      relOf: (root, abs) => this.relOf(root, abs),
      turnsFor: (root, rel) => this.turnsFor(root, rel),
      isGitInvisible: (root, abs) => this.isGitInvisible(root, abs),
      pinSnapshotHash: (root, hash) => this.pinEphemeralHash(root, hash),
    };
  }

  private undoHost(): UndoHost {
    return {
      shadow: this.shadow,
      pendingTurns: this.pendingTurns,
      closedPendings: this.closedPendings,
      inFlightTurnStarts: this.inFlightTurnStarts,
      closedInFlightStarts: this.closedInFlightStarts,
      awaitRebind: (sessionId) => this.awaitRebind(sessionId),
      clearDiffCaches: () => this.clearDiffCaches(),
      ensureLoaded: (sessionId) => this.ensureLoaded(sessionId),
      ensureCanonicalPaths: (sessionId, root) => this.ensureCanonicalPaths(sessionId, root),
      state: (sessionId) => this.state(sessionId),
      canonicalAbs: (root, rawPath) => this.canonicalAbs(root, rawPath),
      pathIndexFor: (root) => this.pathIndexFor(root),
      isGitInvisible: (root, abs) => this.isGitInvisible(root, abs),
      relOf: (root, abs) => this.relOf(root, abs),
      ledgeredByOther: (sessionId, root, rel, index) => this.ledgeredByOther(sessionId, root, rel, index),
      dropTurnFiles: (s, rel, root) => this.dropTurnFiles(s, rel, root),
      persist: (sessionId) => this.persist(sessionId),
      isForeign: (sessionId, root, rel, abs) => this.isForeign(sessionId, root, rel, abs),
      turnsFor: (root, rel) => this.turnsFor(root, rel),
      diffScopeFor: (root, paths) => this.diffScopeFor(root, paths),
      activeConfirmedNewFiles: (sessionId) => this.activeConfirmedNewFiles(sessionId),
      pruneForeignHistoricalE3: (sessionId, root) => this.pruneForeignHistoricalE3(sessionId, root),
      bumpLifecycleGen: (sessionId) => this.bumpLifecycleGen(sessionId),
      isSessionArchived: this.isSessionArchived,
      changeFamilyRootFor: (id) => this.changeFamilyRootFor?.(id),
      pinSnapshotHash: (root, hash) => this.pinEphemeralHash(root, hash),
      beginActiveOp: (root) => this.ephemeralPins.beginActiveOp(root),
    };
  }

  private attributionHost(): AttributionHost {
    return {
      sessions: this.sessions,
      deleted: this.deleted,
      pendingTurns: this.pendingTurns,
      closedPendings: this.closedPendings,
      scanningPendings: this.scanningPendings,
      inFlightTurnStarts: this.inFlightTurnStarts,
      closedInFlightStarts: this.closedInFlightStarts,
      fileToolWindows: this.fileToolWindows,
      writeIntents: this.writeIntents,
      sessionRoots: this.sessionRoots,
      sessionCwdFor: this.sessionCwdFor,
      sessionWorkspaceRootsFor: this.sessionWorkspaceRootsFor,
      isSessionArchived: this.isSessionArchived,
      changeFamilyRootFor: (id) => this.changeFamilyRootFor?.(id),
      ensureLoaded: (sessionId) => this.ensureLoaded(sessionId),
      ensureCanonicalPaths: (sessionId, root) => this.ensureCanonicalPaths(sessionId, root),
      state: (sessionId) => this.state(sessionId),
      canonicalAbs: (root, rawPath) => this.canonicalAbs(root, rawPath),
      noteFallbackEligible: (sessionId) => this.noteFallbackEligible(sessionId),
      markLedgerDirty: () => this.markLedgerDirty(),
      persist: (sessionId) => this.persist(sessionId),
      pathIndexFor: (root) => this.pathIndexFor(root),
      turnsFor: (root, rel) => this.turnsFor(root, rel),
    };
  }

  private listHost(): ChangeListHost {
    const self = this;
    return {
      shadow: this.shadow,
      sessions: this.sessions,
      diffStatCache: this.diffStatCache,
      diffStatInflight: this.diffStatInflight,
      diffStatDetailedCache: this.diffStatDetailedCache,
      diffStatDetailedInflight: this.diffStatDetailedInflight,
      get diffCacheEpoch(): number {
        return self.diffCacheEpoch;
      },
      awaitRebind: (sessionId) => this.awaitRebind(sessionId),
      clearDiffCaches: () => this.clearDiffCaches(),
      ensureLoaded: (sessionId) => this.ensureLoaded(sessionId),
      ensureCanonicalPaths: (sessionId, root) => this.ensureCanonicalPaths(sessionId, root),
      state: (sessionId) => this.state(sessionId),
      canonicalAbs: (root, rawPath) => this.canonicalAbs(root, rawPath),
      dropTurnFiles: (s, rel, root) => this.dropTurnFiles(s, rel, root),
      pathIndexFor: (root) => this.pathIndexFor(root),
      relOf: (root, abs) => this.relOf(root, abs),
      turnsFor: (root, rel) => this.turnsFor(root, rel),
      isGitInvisible: (root, abs) => this.isGitInvisible(root, abs),
      isForeign: (sessionId, root, rel, abs) => this.isForeign(sessionId, root, rel, abs),
      isSessionArchived: this.isSessionArchived,
      changeFamilyRootFor: (id) => this.changeFamilyRootFor?.(id),
      linkedEntries: (sessionId) => this.linkedEntries(sessionId),
      resolveOwner: (sessionId, abs) => this.resolveOwner(sessionId, abs),
      rootFor: (sessionId, ownerId, fallbackRoot) => this.rootFor(sessionId, ownerId, fallbackRoot),
      accept: (sessionId, root, path, excludePaths) => this.accept(sessionId, root, path, excludePaths),
      revert: (sessionId, root, path, force, excludePaths) => this.revert(sessionId, root, path, force, excludePaths),
      persist: (sessionId) => this.persist(sessionId),
      activeConfirmedNewFiles: (sessionId) => this.activeConfirmedNewFiles(sessionId),
      pruneForeignHistoricalE3: (sessionId, root) => this.pruneForeignHistoricalE3(sessionId, root),
    };
  }

  private ensureCanonicalPaths(sessionId: string, root: string): void {
    ensureSessionCanonicalPaths(this.ledgerHost(), sessionId, root);
  }

  private ensureLoaded(sessionId: string): void {
    loadSessionLedger(this.ledgerHost(), sessionId);
  }

  private persist(sessionId: string): void {
    persistSessionLedger(this.ledgerHost(), sessionId);
  }
}

/** 诊断方法：返回给定会话的基线与全台账引用链健康状态（供调试与闭环核验用）。 */
export async function diagnoseSessionBaseline(
  tracker: ChangeTracker,
  sessionId: string,
  root: string | null,
): Promise<{
  sessionId: string;
  baselineHash: string | null;
  baselineAlive: boolean;
  touchedCount: number;
  turnsCount: number;
  marksCount: number;
  allRefsCount: number;
  connectivityOk: boolean;
  missingObjects: string[];
  invariantIssues: string[];
}> {
  // 诊断面必须能读私有台账与影子仓库：集中成一处窄口，避免逐字段断言散落。
  const internals = tracker as unknown as {
    sessions: Map<string, SessionState>;
    ensureLoaded?: (sessionId: string) => void;
    keepHashes?: (sessionId: string) => string[];
    relOf?: (root: string, abs: string) => string;
    shadow: Pick<ShadowGit, 'hasSnapshot' | 'verifyTreesConnectivity'>;
  };
  internals.ensureLoaded?.(sessionId);
  const s = internals.sessions.get(sessionId);
  if (!s) {
    return {
      sessionId,
      baselineHash: null,
      baselineAlive: false,
      touchedCount: 0,
      turnsCount: 0,
      marksCount: 0,
      allRefsCount: 0,
      connectivityOk: true,
      missingObjects: [],
      invariantIssues: [],
    };
  }
  const refs = internals.keepHashes ? internals.keepHashes(sessionId) : [
    ...(s.baselineHash ? [s.baselineHash] : []),
    ...s.marks.map((m) => m.hash),
    ...s.turns.flatMap((t) => [t.before, t.after]),
    ...(s.lastUndoSafety ? [s.lastUndoSafety.hash] : []),
  ];
  const validHex = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
  const invariantIssues: string[] = [];
  for (const h of refs) {
    if (!validHex.test(h)) invariantIssues.push(`invalid-ref-hash:${h.slice(0, 16)}`);
  }
  for (const [abs, blobHash] of s.lastWriteHash) {
    if (!/^[0-9a-f]{7,64}$/i.test(blobHash)) invariantIssues.push(`invalid-lastWriteHash:${abs}`);
  }
  if (root) {
    const covered = new Set<string>();
    const relOfFn = internals.relOf ? (p: string) => internals.relOf!(root, p) : (p: string) => normRel(root, p);
    for (const abs of s.touched.keys()) covered.add(relOfFn(abs));
    for (const abs of s.accepted.keys()) covered.add(relOfFn(abs));
    for (let i = 0; i < s.turns.length; i += 1) {
      const t = s.turns[i]!;
      for (const rel of t.files) {
        if (!covered.has(rel)) invariantIssues.push(`orphan-turn-file:t${i}:${rel}`);
      }
      if (t.stats) {
        for (const [rel, st] of Object.entries(t.stats)) {
          if (st.afterHashKnown === false) invariantIssues.push(`degraded-afterHash:t${i}:${rel}`);
        }
      }
    }
  }
  const baselineAlive = s.baselineHash && root ? await internals.shadow.hasSnapshot(root, s.baselineHash) : false;
  const conn =
    root && refs.length > 0
      ? await internals.shadow.verifyTreesConnectivity(root, refs)
      : { ok: refs.length === 0, missingObjects: [] as string[] };
  return {
    sessionId,
    baselineHash: s.baselineHash ?? null,
    baselineAlive,
    touchedCount: s.touched.size,
    turnsCount: s.turns.length,
    marksCount: s.marks.length,
    allRefsCount: refs.length,
    connectivityOk: conn.ok,
    missingObjects: conn.missingObjects,
    invariantIssues,
  };
}
