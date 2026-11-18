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

import { existsSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { app } from 'electron';

import type { SessionChangeDiff, SessionChangeEntry, SessionRevertResult, UndoPreview } from '@shared/ipc';
import type { ShadowGitSettings, ShadowRefusal, ToolCallStatus } from '@shared/types';
import * as fallback from './changeTrackerFallback';
import { isVirtualPath } from '@shared/virtualPath';
import { log } from '../log/logger';
import { pathKeyOf, pathOpsForPaths } from '../util/pathFlavor';
import { applyEvidence, mergeChanges, pathsFor, statForAttribution, type EditReceipt } from './fileMutationRisk';
import { ShadowGit, type ShadowOpContext } from './shadowGit';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';
import { absorbInTracker, linkInTracker } from './changeTrackerAbsorb';
import {
  ensureSessionCanonicalPaths,
  loadSessionLedger,
  persistSessionLedger,
  type LedgerCodecHost,
} from './changeTrackerLedgerCodec';
import { normRel, safeRead, sameBlobHash, semanticCounts } from './changeTrackerSemantic';
import { runTurnEndScan, type TurnScanHost } from './changeTrackerTurnScan';
import {
  MAX_MARKS,
  MAX_TURNS,
  type DetailedDiffEntry,
  type DiffEntry,
  type FileToolWindow,
  type IndexedTurn,
  type PathIndex,
  type PendingTurn,
  type SessionState,
  type TurnFileStat,
  type WriteIntent,
} from './changeTrackerTypes';
import {
  runRevert,
  runUndoLastRevert,
  runUndoPreview,
  runUndoRevert,
  type UndoHost,
} from './changeTrackerUndo';

const FILE_TOOL_WINDOW_PAD_MS = 1000;
const REL_MEMO_MAX = 50_000;
const DIFFSTAT_SCOPE_MAX_PATHS = 200;
const MAX_WRITE_INTENTS = 4096;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

export class ChangeTracker {
  private readonly shadow = new ShadowGit();
  private readonly sessions = new Map<string, SessionState>();
  private readonly loaded = new Set<string>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
  /** 已收到 turn.ended、但 scanTurnEnd 仍在串行链里排队的回合（FIFO）。
   *  为什么不能只靠 pendingTurns：扫描轮到执行时，下一回合可能已经 onTurnStart
   *  并安装了新 pending；此时读 pendingTurns 会把「上一回合的结束」扫成下一
   *  回合（起始 hash 错配、序号错配），并顺手删掉新回合的 pending。 */
  private readonly closedPendings = new Map<string, PendingTurn[]>();
  /** 在途 rebindRoot（换根快照是异步的）：onTurnStart/scanTurnEnd/list 必须先等它，
   *  否则「清账 → 快照」窗口内的回合扫描会读到空 pending，整回合归属丢失。 */
  private readonly rebinds = new Map<string, Promise<void>>();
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

  constructor() {
    this.shadow.onRefused = (root, refusal) => this.onShadowRefused?.(root, refusal);
    this.shadow.onRecovered = (root) => this.onShadowRecovered?.(root);
  }

  /** 同步影子 git 容量闸门阈值（settings.shadowGit）。 */
  setLimits(limits: ShadowGitSettings): void {
    this.shadow.limits = { ...limits };
  }

  /** 回合开始（AI 未动手）：拍回合前快照（首个回合同时固化为该会话基线）。 */
  async onTurnStart(sessionId: string, root: string): Promise<void> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    this.fileToolWindows.delete(sessionId);
    // 新回合开始 = 上一回合的窗口全部结束：残留的开放窗口（终态事件丢失）
    // 会按 now 外推，永久压制同根其它会话的归因。
    this.clearWriteIntents(sessionId);
    this.sessionRoots.set(sessionId, root);
    const s = this.state(sessionId);
    let dirty = false;
    // 每回合默认关闭无事件归因：本回合必须真的出现过写文件能力工具才会再打开。
    if (s.fallbackEligible !== false) {
      s.fallbackEligible = false;
      dirty = true;
    }
    // 单调回合序号：**在任何 await 之前同步分配**。snapshot 是异步的（大根上
    // 可达数秒），期间 rebindRoot 可能 clearState 并用新台账重建 pending；
    // 若等到快照返回再从旧 state 对象上取号，会把已被丢弃的旧计数器写回，
    // 「nextTurnSeq 递增」静默丢失且 pending.seq 与新台账编号脱钩。
    const seq = s.nextTurnSeq;
    s.nextTurnSeq = seq + 1;
    dirty = true;
    const hash = await this.shadow.snapshot(root, { sessionId, caller: 'onTurnStart' });
    // 快照期间换根（rebind 已 clearState + 安装自己的新 pending）或会话被删除：
    // 本次回合属于旧根，绝不能覆盖新 pending / 写旧基线。
    if (this.sessions.get(sessionId) !== s || this.sessionRoots.get(sessionId) !== root) {
      if (dirty) this.persist(sessionId);
      return;
    }
    if (!hash) {
      if (dirty) this.persist(sessionId);
      return;
    }
    this.pendingTurns.set(sessionId, {
      hash,
      ts: Date.now(),
      files: new Set(),
      allowUnattributed: false,
      toolPaths: new Map(),
      toolStatus: new Map(),
      shellNamed: new Set(),
      anySuccessfulMutation: false,
      seq,
    });
    // 基线自愈：**悬空的 baselineHash 必须重拍**，否则本会话的变更清单永久失明。
    // 旧实现只在 `!s.baselineHash`（从未拍过）时写入 —— 基线对象被销毁/被 gc 后
    // 引用一直挂着，diffStat 恒 `fatal: bad object` → changesDigest 恒返回空串 →
    // 赛马审计拿到「（无文件改动）」并对空摘要判 FAIL（2026-09-29 事故：影子仓库
    // 因扫描超时被误销毁，527 份台账里 504 份基线悬空）。
    // 代价：一次 cat-file 探针（本回合已跑过整树 add -A，可忽略）。
    const refusal = this.shadow.getRefusalReason(root);
    if (fallback.isPermanentShadowRefusal(refusal)) {
      // 永久判拒（drive-root / too-large）下 `hasSnapshot` 恒 false 属**假阴性**：
      // 重拍只会把台账基线每回合改写成当前树，把「相对基线的变更」永久抹平。
      log.debug('changes', 'baseline check skipped — shadow git refused for root', { sessionId, root, reason: refusal.reason });
    } else {
      const baselineAlive = s.baselineHash ? await this.shadow.hasSnapshot(root, s.baselineHash) : false;
      if (!baselineAlive) {
        const staleBaseline = s.baselineHash ? `${s.baselineHash.slice(0, 8)}...` : undefined;
        const newBaseline = `${hash.slice(0, 8)}...`;
        // 自愈链路的两个时刻都要落事件：detect（发现悬空/首拍）与 reset（已重拍），
        // 共用同一 traceId —— 「哪条基线什么时候悬空、被换成了什么」一条 grep 就能还原。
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
      }
    }
    if (dirty) this.persist(sessionId);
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
    this.ensureLoaded(sessionId);
    const pending = this.pendingTurns.get(sessionId);
    const now = Date.now();
    const terminal = status === 'completed' || status === 'failed' || status === 'canceled';
    // 没有 toolCallId 的引擎事件：只能拿到当前这一次时间点；有终态就按
    // 单点窗口记录，否则记开放窗口（回合结束闭合）。匿名事件用**稳定键** —
    // 随机键会让 in_progress 与终态各开一条记录，开放 intent 永不关闭（长回合
    // 堆到上限后淘汰最老条目会误删别会话的在途窗口）。稳定键让终态能关闭它。
    const key = toolCallId?.trim() || 'anonymous';
    if (pending && status === 'completed') pending.anySuccessfulMutation = true;
    if (kind === 'edit' || kind === 'task') {
      // 路径由编辑事件直报；不建窗口、不打开「无事件归因」。
      if (pending) {
        (pending.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
      }
      this.noteFallbackEligible(sessionId);
      return;
    }
    if (kind === 'other') {
      if (pending) {
        (pending.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
      }
      return;
    }
    // shell / undefined：保留窗口口径。allowUnattributed 只在「成功完成」或
    // 「在途/未知且是 shell」时打开；failed/canceled 绝不打开。
    if (pending) {
      if (
        status === 'completed' ||
        ((status === undefined || status === 'in_progress') && (kind === 'shell' || kind === undefined))
      ) {
        pending.allowUnattributed = true;
      }
    }
    // 窗口按**回合**登记（pending.windows）：scanTurnEnd 可能排队数秒，期间
    // 下一回合已开始；会话级 map 会让上一回合的扫描读走下一回合的窗口。
    // 没有 pending（测试/回合外工具事件）时仍退到会话级 map。
    let windows: Map<string, FileToolWindow>;
    if (pending) {
      windows = pending.windows ??= new Map();
    } else {
      const existing = this.fileToolWindows.get(sessionId);
      if (existing) {
        windows = existing;
      } else {
        windows = new Map();
        this.fileToolWindows.set(sessionId, windows);
      }
    }
    const win = windows.get(key);
    if (!win) {
      windows.set(key, { start: terminal ? now - FILE_TOOL_WINDOW_PAD_MS : now, end: terminal ? now : null });
    } else if (terminal && win.end === null) {
      win.end = now;
    }
    // 跨会话窗口登记：同根并行会话据此避让（见 windowOfOther）。
    const root = this.sessionRoots.get(sessionId);
    if (root) {
      const intentKey = `${pathKeyOf(root)}\u0000${sessionId}\u0000${key}`;
      const intent = this.writeIntents.get(intentKey);
      if (status === 'failed' || status === 'canceled') {
        // 失败 ≠ 没写过：`sed -i ... && exit 1`、构建/格式化部分成功后非零退出
        // 都真实存在。这里**闭合到失败时刻**而不是删除 —— 保留 [start, failure]
        // 的跨会话否决证据（同根别的会话在同一区间内的写入仍须避让）；又不
        // 会像 end=null 那样向未来无限外推（回合边界仍会整体清理）。
        // end 回退一个 PAD：windowOfOther 在末端又会加 PAD，净效果 = 覆盖到失败
        // 时刻为止 —— 失败之后（哪怕只差几毫秒）别的会话的合法写入不得被压制。
        // +1：文件系统 mtime 带亚毫秒小数（如 …870.025），而 Date.now() 截断为
        // 整数毫秒 —— 同一毫秒内先写后失败时，mtime 会“晚于”整数失败时刻。
        if (intent && intent.end === null) intent.end = now - FILE_TOOL_WINDOW_PAD_MS + 1;
      } else if (!intent) {
        if (this.writeIntents.size >= MAX_WRITE_INTENTS) {
          const oldest = this.writeIntents.keys().next();
          if (!oldest.done) this.writeIntents.delete(oldest.value);
        }
        this.writeIntents.set(intentKey, {
          sessionId,
          rootKey: pathKeyOf(root),
          start: terminal ? now - FILE_TOOL_WINDOW_PAD_MS : now,
          end: terminal ? now : null,
          owner: pending,
        });
      } else if (terminal && intent.end === null) {
        intent.end = now;
      }
    }
    this.noteFallbackEligible(sessionId);
  }

  /** fallbackEligible 的落账（旧字段，随首次可写文件工具置 true 并持久化）。 */
  private noteFallbackEligible(sessionId: string): void {
    const s = this.state(sessionId);
    if (s.fallbackEligible === true) return;
    s.fallbackEligible = true;
    this.persist(sessionId);
  }

  /** 登记某工具直报的相对路径与终态（失败路径也记，仅诊断）。 */
  private noteToolPath(pending: PendingTurn, toolCallId: string, rel: string, status: 'success' | 'failed'): void {
    const paths = (pending.toolPaths ??= new Map());
    let set = paths.get(toolCallId);
    if (!set) paths.set(toolCallId, (set = new Set()));
    set.add(rel);
    (pending.toolStatus ??= new Map()).set(toolCallId, status);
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
    const pending = this.pendingTurns.get(sessionId);
    if (!pending || paths.length === 0) return;
    const named = (pending.shellNamed ??= new Set());
    const toolKey = opts?.toolCallId?.trim();
    let byTool: Set<string> | undefined;
    if (toolKey) {
      byTool = (pending.shellNamedByTool ??= new Map()).get(toolKey);
      if (!byTool) {
        byTool = new Set<string>();
        pending.shellNamedByTool.set(toolKey, byTool);
      }
    }
    for (const rawPath of paths) {
      if (!rawPath || isVirtualPath(rawPath)) continue;
      const rel = normRel(root, this.canonicalAbs(root, rawPath));
      named.add(rel);
      byTool?.add(rel);
    }
  }

  async baselineChangedPaths(sessionId: string, root: string): Promise<string[]> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    return pathsFor(this.state(sessionId).baselineHash, root, (r, h) =>
      this.diffStatShared(r, h, undefined, { sessionId, caller: 'baselineChangedPaths' }),
    );
  }

  noteShellEvidence(sessionId: string, rawPath: string, root: string, candidates?: readonly string[]): string[] {
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const { matched, dirty } = applyEvidence(this.state(sessionId), root, rawPath, candidates);
    if (dirty) {
      this.markLedgerDirty();
      this.persist(sessionId);
    }
    return matched;
  }

  /** 工具终态（与 toolKind/toolName/title/command **无关**）：只收证据、不建证据。
   *
   *  为什么需要它：Claude 的通用收卡终态帧只有 {turnId,toolCallId,status,content}，
   *  Kimi 的 tool.result 同样只有 text —— 调用侧的 windowKind/command/editish
   *  门全部跳过。若不在这里按 toolCallId 收口，in_progress 阶段登记的 shell
   *  窗口/具名路径与 E2 归属会永久残留：同回合另一成功 shell 打开
   *  allowUnattributed 后，失败命令点名的文件会以 E3 错挂进本对话清单。
   *
   *  本方法**不创建窗口、不设置 allowUnattributed、不写新证据**（completed 也
   *  不补归属）；找不到任何记录时 no-op。 */
  noteToolTerminal(sessionId: string, toolCallId: string | undefined, status: ToolCallStatus): void {
    if (status !== 'completed' && status !== 'failed' && status !== 'canceled') return;
    this.ensureLoaded(sessionId);
    const key = toolCallId?.trim() || 'anonymous';
    const now = Date.now();
    // ① 关闭本回合该工具的执行窗口（只在已登记时闭合，不新建）。窗口可能登记在
    //    pending.windows（回合内）或会话级 map（回合外/旧路径），两处都查。
    const pendingForWindow = this.pendingTurns.get(sessionId);
    const win = pendingForWindow?.windows?.get(key) ?? this.fileToolWindows.get(sessionId)?.get(key);
    if (win && win.end === null) win.end = now;
    // ② 跨会话在途窗口：无论成败都**闭合到终态时刻**（只改已登记的，不新建）。
    //    失败/取消也必须闭合而不是删除：命令失败不代表没写过（部分成功后非零
    //    退出很常见），删除会把 [start, failure] 的真实执行区间从跨会话证据里
    //    抹掉，让同根并发会话把这段窗口内的写入错挂到自己清单。失败时 end 回
    //    退一个 PAD（windowOfOther 会再加回来）= 覆盖到失败时刻为止，失败之后
    //    对端会话的合法写入不受压制；+1 吸收 mtime 亚毫秒小数与 Date.now()
    //    整数截断的边界（同一毫秒内先写后失败）。
    const root = this.sessionRoots.get(sessionId);
    if (root) {
      const intentKey = `${pathKeyOf(root)}\u0000${sessionId}\u0000${key}`;
      const intent = this.writeIntents.get(intentKey);
      if (intent && intent.end === null) {
        intent.end = status === 'completed' ? now : now - FILE_TOOL_WINDOW_PAD_MS + 1;
      }
    }
    const pending = this.pendingTurns.get(sessionId);
    if (!pending) return;
    (pending.toolStatus ??= new Map()).set(key, status === 'completed' ? 'success' : 'failed');
    if (status === 'completed') {
      pending.anySuccessfulMutation = true;
      return;
    }
    // ③ 失败/取消：先按引用计数撤销该工具点名的 shell 路径（别的工具仍持有
    //    同一 rel 时保留聚合集合），再回收它此前乐观记下的 E2 归属。
    //    内容回执同样按工具回收（失败工具可能在成功后写过盘 → 链尾删除即
    //    receiptless，校验退化为 unknown 而不是拿残缺链判 mismatch）。
    this.dropReceiptsForTool(pending, key);
    const named = pending.shellNamedByTool?.get(key);
    if (named) {
      pending.shellNamedByTool!.delete(key);
      for (const rel of named) {
        let heldElsewhere = false;
        for (const set of pending.shellNamedByTool!.values()) {
          if (set.has(rel)) {
            heldElsewhere = true;
            break;
          }
        }
        if (!heldElsewhere) pending.shellNamed?.delete(rel);
      }
    }
    if (root) this.revokeToolAttribution(sessionId, root, pending, key);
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
    opts?: { toolCallId?: string; status?: ToolCallStatus; receipt?: EditReceipt },
  ): void {
    if (!rawPath || isVirtualPath(rawPath)) return;
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    // 规范化键：Windows 上引擎可能上报正斜杠绝对路径，而 join(root, rel)
    // 是反斜杠 —— 不归一会出现同一文件两份键（变更清单双行/证据丢一份）。
    const canonical = this.canonicalAbs(root, rawPath);
    const rel = normRel(root, canonical);
    const pending = this.pendingTurns.get(sessionId);
    if (opts?.status === 'failed' || opts?.status === 'canceled') {
      // in_progress 阶段已按成功记过这份归属；工具最终失败必须回收，否则同
      // 回合的并发外部写入会被 pending.files 的「铁证」错挂进回合/回退轨。
      if (pending && opts.toolCallId) {
        // 回执也要按工具回收：失败工具可能**成功写过盘后才失败**，因此删到
        // 链尾时必须标 receiptless（未知），绝不能留下一条不完整的链去判 mismatch。
        this.dropReceiptsForTool(pending, opts.toolCallId);
        this.revokeToolAttribution(sessionId, root, pending, opts.toolCallId);
        this.noteToolPath(pending, opts.toolCallId, rel, 'failed');
      }
      return;
    }
    const s = this.state(sessionId);
    const isNew = !s.touched.has(canonical);
    s.touched.set(canonical, Date.now());
    s.evidence.set(canonical, 'E2');
    // 编辑事件直报 = 最硬的归属证据，直接记入进行中回合。
    if (pending) {
      pending.files.add(rel);
      if (opts?.toolCallId) {
        this.noteToolPath(pending, opts.toolCallId, rel, 'success');
        const owners = (pending.successOwners ??= new Map()).get(rel) ?? new Set<string>();
        owners.add(opts.toolCallId);
        pending.successOwners.set(rel, owners);
      }
      // 回执只能绑定本次 noteEdit 的规范路径与同一 toolCallId；location 里的
      // 其它路径（或指向别的文件的 receipt.path）一律不绑定。
      const receipt = opts?.receipt;
      const bindable =
        !!receipt &&
        !!opts?.toolCallId &&
        receipt.toolCallId === opts.toolCallId &&
        this.canonicalAbs(root, receipt.path) === canonical;
      if (bindable) {
        this.addReceipt(pending, rel, receipt);
        this.refreshReceiptless(pending, rel);
      } else {
        // 同一工具先在 tool_use 帧给了回执、终态帧只带 text（Claude 等）时，
        // 不能再把该 rel 标成「无回执写者」——那会让整条链永远 unknown。
        const sameToolHasReceipt =
          !!opts?.toolCallId && (pending.receipts?.get(rel) ?? []).some((r) => r.toolCallId === opts.toolCallId);
        if (!sameToolHasReceipt) (pending.receiptless ??= new Set()).add(rel);
      }
      if (isNew) (pending.newTouched ??= new Set()).add(canonical);
    }
    if (isNew) this.persist(sessionId);
  }

  /** 追加/替换一条内容回执：同一 toolCallId 对同一文件重复上报时**原位**
   *  替换（in_progress → completed 的最终内容），保持事件顺序不变。 */
  private addReceipt(pending: PendingTurn, rel: string, receipt: EditReceipt): void {
    const map = (pending.receipts ??= new Map<string, EditReceipt[]>());
    let list = map.get(rel);
    if (!list) map.set(rel, (list = []));
    const idx = list.findIndex((r) => r.toolCallId === receipt.toolCallId);
    if (idx >= 0) list[idx] = receipt;
    else list.push(receipt);
  }

  /** 回执补全后重算 receiptless：该 rel 的**每个**成功工具都已持有回执时，
   *  清除「无回执写者」标记（早期 in_progress 帧没带 diff 的情况）。
   *  没有按工具归属（无 toolCallId 的历史 note）时保持保守，不擅自清除。 */
  private refreshReceiptless(pending: PendingTurn, rel: string): void {
    // 出现过「回执被失败工具摘除」的 rel：链已缺环，永不自动清除。
    if (pending.receiptDropped?.has(rel)) return;
    const owners = pending.successOwners?.get(rel);
    if (!owners || owners.size === 0) return;
    const withReceipt = new Set((pending.receipts?.get(rel) ?? []).map((r) => r.toolCallId));
    for (const id of owners) if (!withReceipt.has(id)) return;
    pending.receiptless?.delete(rel);
  }

  /** 按 toolCallId 回收内容回执（工具失败/取消）。若被删的是该 rel 的**链尾**
   *  （或删空），说明最终内容已不可预测 → 标 receiptless，让校验退化为
   *  unknown；只删中间回执不记（链前缀仍可重放，断链会在重放时自然 unknown）。 */
  private dropReceiptsForTool(pending: PendingTurn, toolCallId: string): void {
    const map = pending.receipts;
    if (!map) return;
    for (const [rel, list] of [...map]) {
      const last = list[list.length - 1];
      const next = list.filter((r) => r.toolCallId !== toolCallId);
      if (next.length === list.length) continue;
      (pending.receiptDropped ??= new Set()).add(rel);
      if (next.length === 0) map.delete(rel);
      else map.set(rel, next);
      if (next.length === 0 || last?.toolCallId === toolCallId) {
        (pending.receiptless ??= new Set()).add(rel);
      }
    }
  }

  /** 本回合出现过内容不可见的成功写者（子代理任务 / 无路径编辑）：
   *  整回合的 E2 内容回执链都可能被它改写 → 全部按 unknown 处理。 */
  noteOpaqueWrite(sessionId: string): void {
    const pending = this.pendingTurns.get(sessionId);
    if (pending) pending.opaqueWrites = true;
  }

  /** 回合结束（turn.ended 同步到达）：标记 pending 已闭合。scanTurnEnd 可能
   *  仍在串行链里排队，此后的 markPrompt 不得再复用这个已结束回合的 seq。 */
  noteTurnEnded(sessionId: string): void {
    const pending = this.pendingTurns.get(sessionId);
    if (!pending) return;
    pending.closed = true;
    // 把**这个对象**留给稍后轮到的 scanTurnEnd（FIFO，与 turn.ended 顺序一致）：
    // 扫描在串行链上排队期间，下一回合可能已 onTurnStart 并替换 pendingTurns。
    const queue = this.closedPendings.get(sessionId);
    if (!queue) {
      this.closedPendings.set(sessionId, [pending]);
      return;
    }
    if (!queue.includes(pending)) queue.push(pending);
    if (queue.length > MAX_TURNS) queue.splice(0, queue.length - MAX_TURNS);
  }

  /** 工具在 in_progress 阶段直报过路径、随后 failed/canceled：回收它此前的
   *  E2 归属（见 noteEdit 失败分支）。只摘「本回合由该工具新加进 touched」
   *  且「没有别的成功工具仍持有」的路径 —— 回合前的历史归属与其它工具的
   *  成功直报都不受影响。 */
  private revokeToolAttribution(
    sessionId: string,
    root: string,
    pending: PendingTurn,
    toolCallId: string,
  ): void {
    const reported = pending.toolPaths?.get(toolCallId);
    if (!reported || reported.size === 0) return;
    const s = this.state(sessionId);
    let dirty = false;
    for (const rel of reported) {
      const owners = pending.successOwners?.get(rel);
      owners?.delete(toolCallId);
      if (owners && owners.size > 0) continue; // 还有成功工具持有该归属
      pending.files.delete(rel);
      const abs = join(root, rel);
      if (pending.newTouched?.delete(abs)) {
        s.touched.delete(abs);
        s.evidence.delete(abs);
        dirty = true;
      }
    }
    if (dirty) {
      this.markLedgerDirty();
      this.persist(sessionId);
    }
  }

  /** 回合结束扫尾：① 拍回合后快照、树间 diff 做归属仲裁后落账 turns，并把归属
   *  到本会话的文件（含 shell 改动）补进 touched；② 仅当没有回合数据时（重启
   *  丢了进行中回合）才退回基线扫描兜底，且其他会话已认领的不抢 —— 共享 cwd
   *  下绝不能把别会话的文件挂进本对话（旧版无差别全盘挂账的 bug）。 */
  async scanTurnEnd(sessionId: string, root: string): Promise<void> {
    return runTurnEndScan(this.scanHost(), sessionId, root);
  }

  /** diffStat 单飞 + 5s TTL：多端/轮询重复调用只跑一次整仓 add+diff。
   *  paths 给定时按路径限定（缓存键含路径集合，与整树口径分开）—— 见 shadowGit.diffStat。 */
  private diffStatShared(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<Map<string, DiffEntry>> {
    // 契约：paths 未传**或为空数组** = 整树口径（见 shadowGit 的 diffStat 测试）。
    // 「空域 = 本根无物可比」不走这里 —— 调用方 list() 直接跳过，不把空数组透传进来，
    // 否则会为「零条目」白付一次整树扫描（线上曾观测到零条目却耗时 10.6s）。
    const scoped = !!paths && paths.length > 0;
    const key = scoped ? root + '|' + hash + '|' + paths!.join('\u0000') : root + '|' + hash;
    const hit = this.diffStatCache.get(key);
    if (hit && Date.now() - hit.at < 5_000) return Promise.resolve(hit.value);
    const run = this.diffStatInflight.get(key);
    if (run) return run;
    const p = this.shadow.diffStat(root, hash, scoped ? paths : undefined, ctx).then((value) => {
      this.diffStatCache.set(key, { at: Date.now(), value });
      return value;
    }).finally(() => this.diffStatInflight.delete(key));
    this.diffStatInflight.set(key, p);
    return p;
  }

  /** diffStatShared 的空域守卫：`[]` 在 shadowGit 的契约里是**整树口径**（见其
   *  diffStat 测试），而 diffScopeFor 会用空数组表达「本根无物可比」——两者语义
   *  撞车，所以「空域」必须在调用方这里拦掉，不能透传。否则会为一次注定零条目的
   *  查询白扫整棵树（线上实测：零条目却耗时 10.6s）。 */
  private diffStatScoped(
    root: string,
    hash: string,
    scope: string[] | undefined,
    ctx?: ShadowOpContext,
  ): Promise<Map<string, DiffEntry>> {
    if (scope !== undefined && scope.length === 0) return Promise.resolve(new Map<string, DiffEntry>());
    return this.diffStatShared(root, hash, scope, ctx);
  }

  /** diffStatDetailed 的 5s TTL + 单飞缓存（键/口径与 diffStatShared 一致）。
   *
   *  **scoped 时缓存键并入工作树签名**（逐路径 mtime+size）：detailed 结果里
   *  的 afterHash 直接决定 externalModified —— 若只按 TTL 缓存，回合外的一
   *  次外部编辑在 5s 内不会被看见（existing tests 会红，线上则是漏报）。签名
   *  变化即换键，代价只是 touched 规模（≤200）的几次 statSync。 */
  private diffStatDetailedShared(
    root: string,
    hash: string,
    paths?: readonly string[],
    ctx?: ShadowOpContext,
  ): Promise<Map<string, DetailedDiffEntry>> {
    const scoped = !!paths && paths.length > 0;
    const key = scoped
      ? `${root}|${hash}|${paths!.join('\u0000')}|${this.worktreeSignature(root, paths!)}`
      : `${root}|${hash}`;
    const hit = this.diffStatDetailedCache.get(key);
    if (hit && Date.now() - hit.at < 5_000) return Promise.resolve(hit.value);
    const run = this.diffStatDetailedInflight.get(key);
    if (run) return run;
    // 签名换键会留下旧键：粗粒度封顶（清空整表），避免长跑无界增长。
    if (this.diffStatDetailedCache.size >= 64) this.diffStatDetailedCache.clear();
    const p = this.shadow
      .diffStatDetailed(root, hash, scoped ? paths : undefined, ctx)
      .then((value) => {
        this.diffStatDetailedCache.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => this.diffStatDetailedInflight.delete(key));
    this.diffStatDetailedInflight.set(key, p);
    return p;
  }

  /** 工作树签名（mtime+size）：用于让「文件已变」立刻击穿 diff 缓存。 */
  private worktreeSignature(root: string, paths: readonly string[]): string {
    const parts: string[] = [];
    for (const rel of paths) {
      try {
        const st = statSync(join(root, rel));
        parts.push(`${st.mtimeMs}:${st.size}`);
      } catch {
        parts.push('-');
      }
    }
    return parts.join(',');
  }

  /** 变更已落盘：两种 diff 缓存立刻失效（不吃 TTL 陈旧值）。 */
  private clearDiffCaches(): void {
    this.diffStatCache.clear();
    this.diffStatDetailedCache.clear();
  }

  /** list() 的 diffStat 路径域：只要本会话碰过的文件。
   *  整树口径的代价随根规模线性上涨（实测 C:/Users/user/.omp 影子 index 1.39 万
   *  文件 → 单次冷调用 ≈15s），而 touched 的常见规模是个位数；路径数超过上限时
   *  退回整树口径（命令行长度上限 ~32k 字符，且这类会话 touched 以千计，逐路径列
   *  出来并不比整树扫更省事）。touched 为空（仅 accepted）时 stat 本就不被使用 ——
   *  由调用方直接跳过，不在这里表达。 */
  private diffScopeFor(root: string, paths: Iterable<string>): string[] | undefined {
    const rels: string[] = [];
    let over = false;
    for (const abs of paths) {
      const rel = this.relOf(root, abs);
      // 根之外（relOf 会给出 ../ 前缀）不可能出现在本根的任何 diff 口径里，剔除。
      //
      // `isAbsolute(rel)` 这一条不能省：`path.relative` 在**跨盘符**（或 UNC 不匹配）时
      // 不抛错、也**不给 `../` 形式**，而是原样返回绝对路径（Windows 上
      // `relative('D:\a\b','C:\x\y') === 'C:\x\y'`）。只判 `..` 会把这类路径当成「根内」
      // 放进 pathspec，git 随即 `fatal: '<abs>' is outside repository` —— 而 `add -A --`
      // 与 `--name-status` 用的是**同一份 spec**，会一起失败 → diffStat 返回空 map →
      // 变更面板里**该会话根内的文件也一并静默消失**（日志文案「keep name-status
      // fallback entries visible」在这种失败模式下是假的）。
      // 实测（2026-09-25 引入该过滤后）：每天 200+ 次 numstat failed、100% 是
      // `is outside repository`，52 个会话受影响（其中 51 个真走路径限定）。
      // 仓库另有两处同款先例：`config/dataDir.ts`、`engine/ompCodec.ts`（后者注释点名了
      // 这个 Windows 陷阱）。**别改成只判 `..`**。
      //
      // WINDOWS_ABS_RE：`normRel` 会把反斜杠统一成正斜杠，于是 Windows 盘符
      // 路径在 POSIX 上会以 `Z:/...` 的形态出现，而 `path.isAbsolute` 只认
      // 宿主平台格式（Linux 上返回 false）→ 漏进 pathspec 让整条 diff 失败。
      if (rel && !rel.startsWith('..') && !isAbsolute(rel) && !WINDOWS_ABS_RE.test(rel)) rels.push(rel);
      if (rels.length > DIFFSTAT_SCOPE_MAX_PATHS) over = true;
    }
    // 全部 touched 都在本根之外：本根无物可比 → 返回**空域**（调用方据此连 git 都不跑），
    // 而不是退化成整树扫描。旧实现这里返回 undefined（=整树），是「零条目却扫十秒」的成因之一。
    if (rels.length === 0) return [];
    // 路径数超上限 → 整树口径。**这条是实测最优，不是偷懒**：分批限定（200 条/批）会把
    // git 调用从 3 次涨到上百次，而每次调用都要重载整个 index —— 在 11546 文件的影子库
    // 上实测：冷索引整树 16.9s vs 分批 5881 条（90 次调用）60.3s（**慢 3.6 倍**）；
    // 热索引整树约 3.2s(add)+4.8s(numstat)，与线上观测到的 changesList 10.6s 同量级。
    // 想再优化请先复测，别直接改成批处理。
    if (over) return undefined;
    return rels;
  }

  /** 本会话 AI 编辑过、且与基线有差异的文件清单（已接受文件也保留展示）。
   *  引擎事件直报但影子 git 不可见的文件（嵌套 git 仓库/会话目录之外，diffStat
   *  永远不含它们）仍输出，tracked=false 标记 —— 无行数统计、不可回退。 */
  async list(sessionId: string, root: string): Promise<SessionChangeEntry[]> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    if (s.touched.size === 0 && s.accepted.size === 0) return [];
    // 基线缺失（影子 git 整体失败/尚未拍到）= diffStat 恒为空，git 不可见条目照常输出。
    // 只有 touched 路径会查 stat（accepted 用落盘时的存储值）→ 无 touched 时连 diff 都不必跑。
    const scope = s.touched.size > 0 ? this.diffScopeFor(root, s.touched.keys()) : undefined;
    // 只有「回合 stats 需要用 afterHash 判 externalModified」时才走 detailed
    // （多取两侧 blob hash）；纯 touched（无回合）沿用 diffStat 的 5s 单飞缓存，
    // 也保住 changeTracker.emptyScope 对 diffStat 调用的既有契约。
    const { stat, diffUnavailable } = await fallback.loadListDiffState<DiffEntry, DetailedDiffEntry>({
      shadow: this.shadow,
      root,
      baselineHash: s.baselineHash,
      scope,
      touchedSize: s.touched.size,
      needsDetailed: s.touched.size > 0 && this.hasTurnStats(root, sessionId, s.touched.keys()),
      loadDetailed: (hash) => this.diffStatDetailedShared(root, hash, scope, { sessionId, caller: 'list' }),
      loadPlain: (hash) => this.diffStatScoped(root, hash, scope, { sessionId, caller: 'list' }),
    });
    const index = this.pathIndexFor(root); // 建表一次，替代逐文件全表扫描
    const out: SessionChangeEntry[] = [];
    for (const abs of s.touched.keys()) {
      const rel = this.relOf(root, abs);
      const st = stat.get(rel);
      if (!st) {
        const untracked = fallback.untrackedListFallbackEntry(
          abs,
          index.touched.get(rel)?.size ?? 0,
          this.isGitInvisible(root, abs),
          diffUnavailable,
          this.isForeign(sessionId, root, rel, abs),
          s.evidence.get(abs),
        );
        if (untracked) out.push(untracked);
        continue;
      }
      if (this.isForeign(sessionId, root, rel, abs)) continue; // 历史错挂的别会话文件
      // 回合冻结口径：有回合归因的文件用「回合统计」而非现态 —— 回合外
      // 的编辑不得把行数算进本对话；现态只用来判 externalModified。
      const mineTurns = this.turnsFor(root, rel)
        .filter((t) => t.sid === sessionId)
        .map((t) => t.turn);
      // turnStats 是**逐回合 tree-to-tree 增量**（before_N→after_N），跨回合
      // 必须求和：只取最新回合会低估本对话自己的多回合改动（回合1 +5、
      // 回合2 +3 → 应显示 +8 而非 +3）。status 取首回合（本对话引入时的性质）；
      // externalModified 仍锚定最新回合的 afterHash（现态是否越过最后一次落账）。
      const turnStats = mineTurns
        .map((t) => t.stats?.[rel])
        .filter((x): x is TurnFileStat => !!x);
      const latestStats = turnStats[turnStats.length - 1];
      // 语义行数（B）：纯格式回合按 0 计，保留文件在清单里（不隐藏）。这样
      // 首部缩进/空行噪音不再污染变更行数，而字符串/模板字面量内的语义空白
      // 改动不会被清零（fmtOnly 只由行级首尾空白守卫认证）。
      const { adds, dels } = semanticCounts(turnStats, { adds: st.adds, dels: st.dels });
      const status = turnStats.length > 0 ? turnStats[0]!.status : st.status;
      // 内容级诚实标记：只有每个回合都被回执链精确验证过才算 verified。
      // E3（shell 具名路径）/无回执/旧台账 → false 或省略，绝不冒认。
      const verified = turnStats.length > 0 && turnStats.every((x) => x.verified === true);
      const fmtKnown =
        turnStats.length > 0 &&
        turnStats.every((x) => x.fmtAdds !== undefined && x.fmtDels !== undefined && x.fmtOnly !== undefined);
      const formatting = fmtKnown
        ? {
            adds: turnStats.reduce((sum, x) => sum + (x.fmtAdds ?? 0), 0),
            dels: turnStats.reduce((sum, x) => sum + (x.fmtDels ?? 0), 0),
            only: turnStats.every((x) => x.fmtOnly === true),
          }
        : undefined;
      // afterHashKnown === false：回合末 raw diff 没产出该文件（git 失败），
      // afterHash=null 只是「不可知」—— 不能据此断言「回合后已删除」，更不能
      // 退化成 existsSync 把「文件在」误报成外部改动。旧台账缺省 undefined
      // 保持原行为。
      const externalModified =
        latestStats && latestStats.afterHashKnown !== false
          ? latestStats.afterHash !== null
            ? !sameBlobHash(st.newHash, latestStats.afterHash)
            : existsSync(abs)
          : undefined;
      out.push({
        path: abs,
        name: basename(abs),
        adds,
        dels,
        status,
        sessions: index.touched.get(rel)?.size ?? 0,
        confidence: mineTurns.length > 0 ? 'confirmed' : 'legacy',
        ...(formatting ? { formatting } : {}),
        ...(externalModified !== undefined ? { externalModified } : {}),
        ...(mineTurns.length > 0 ? { verified } : {}),
      });
    }
    for (const acc of s.accepted.values()) {
      if (s.touched.has(acc.path)) continue; // 再次被编辑后以待接受状态优先
      out.push({
        path: acc.path,
        name: acc.name,
        adds: acc.adds,
        dels: acc.dels,
        status: 'accepted',
        sessions: index.touched.get(this.relOf(root, acc.path))?.size ?? 0,
        ...(this.isGitInvisible(root, acc.path) ? { tracked: false } : {}),
      });
    }
    return out;
  }

  /** **赛马审计口径**的变更摘要（list() 的宽召回超集）：在保守口径之上，补上
   *  「本会话各回合工具窗口内确有变更、但归属被别会话台账否决」的文件。
   *
   *  为什么需要它：审计员要判「Builder 有没有按方案实施」。共享 cwd 下 Builder
   *  常是后来者，其写入的文件被并发会话的台账先持有（ledgeredByOther），保守
   *  口径恒不认领 → 摘要残缺 → 审计对着缺失主体的证据判 FAIL，修复回环空转
   *  直至配额耗尽（2026-08-19 事故：四轮审计摘要恒为 2 个文件，实际写了 +791
   *  行）。审计轨与回退轨因此分账：本方法**只读** auditTurns，绝不写回
   *  touched/turns/accepted，回退轨（undo/revert/accept/list）行为零变化。
   *
   *  实现取「list() 原样打底 + 仅对未覆盖的 audit-only 文件补条目」：打底保证
   *  与保守口径零分歧（已接受行的冻结统计与 ✓ 渲染、isForeign 过滤时机、顺序
   *  全部保真），补条目只碰保守口径根本没有的 rel。`widened` = 本次补进条目的
   *  数量（0 = 未宽召回，调用方据此决定是否标注「归属存疑」）。 */
  async auditList(sessionId: string, root: string): Promise<{ entries: SessionChangeEntry[]; widened: number }> {
    this.ensureLoaded(sessionId);
    const s = this.state(sessionId);
    const entries = await this.list(sessionId, root);
    // 审计宽召回 = 旧审计轨（被别会话台账否决）+ 新疑似轨（E4：窗口内
    // 无事件/无具名路径）。两条轨都只读，绝不进 touched/turns。
    if (s.auditTurns.length === 0 && s.suspectTurns.length === 0) return { entries, widened: 0 };
    // 已被保守口径覆盖的 rel：touched ∪ accepted。不变式 `turns[].files ⊆
    // touched ∪ accepted` 恒成立（scanTurnEnd 把归属全量回填 touched；accept/
    // revert 经 dropTurnFiles 同步摘 turns），故无需再遍历 turns。
    const covered = new Set<string>();
    for (const abs of s.touched.keys()) covered.add(this.relOf(root, abs));
    for (const abs of s.accepted.keys()) covered.add(this.relOf(root, abs));
    const extra: string[] = [];
    const seen = new Set<string>();
    for (const t of [...s.auditTurns, ...s.suspectTurns]) {
      for (const rel of t.files) {
        if (covered.has(rel) || seen.has(rel)) continue;
        seen.add(rel);
        extra.push(rel);
      }
    }
    if (extra.length === 0) return { entries, widened: 0 };
    const absPaths = extra.map((rel) => join(root, rel));
    // 基准取 baselineHash（由 keepHashes 保活）：auditTurns 不存快照对，故这里
    // 看到的是「相对本会话基线」的现态净变化 —— 已被后续回合还原到基线的文件
    // 自然落空跳过（无净变化 = 无可审计内容），正是想要的口径。
    const stat = s.baselineHash
      ? await this.diffStatScoped(root, s.baselineHash, this.diffScopeFor(root, absPaths), {
          sessionId,
          caller: 'auditList',
        })
      : new Map<string, DiffEntry>();
    let widened = 0;
    for (const rel of extra) {
      const abs = join(root, rel);
      const st = stat.get(rel);
      if (st) {
        // sessions 填 0：本字段只被变更面板消费，审计摘要（changesDigest）不渲染
        // 它 —— 为它单独建索引不值当。
        entries.push({ path: abs, name: basename(rel), adds: st.adds, dels: st.dels, status: st.status, sessions: 0, confidence: 'suspected' });
        widened += 1;
      } else if (this.isGitInvisible(root, abs)) {
        // 引擎直报但影子 git 不可见（嵌套仓库/目录外）：与 list() 同口径输出。
        entries.push({ path: abs, name: basename(rel), adds: 0, dels: 0, status: 'modified', tracked: false, sessions: 0 });
        widened += 1;
      }
    }
    return { entries, widened };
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

  /** 挂接赛马会话引用；同区子会话销毁前用 {@link absorb} 吸纳。 */
  link(hostId: string, srcId: string, srcRoot: string): void {
    linkInTracker(hostId, srcId, srcRoot, this.ledgerHostOps());
  }

  absorb(hostId: string, srcId: string, root?: string): void {
    absorbInTracker(hostId, srcId, root, this.ledgerHostOps());
  }

  async listMerged(sessionId: string, root: string, opts?: { includeSuspects?: boolean }): Promise<SessionChangeEntry[]> {
    const audited = opts?.includeSuspects ? (await this.auditList(sessionId, root)).entries : undefined;
    return mergeChanges({
      own: await this.list(sessionId, root),
      audited,
      linked: this.sessions.get(sessionId)?.linked ?? [],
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
   *  全部挂接 Builder 会话的待接受台账。 */
  async acceptMerged(sessionId: string, root: string, path?: string): Promise<void> {
    this.ensureLoaded(sessionId);
    if (path) {
      const owner = this.resolveOwner(sessionId, path);
      await this.accept(owner, this.rootFor(sessionId, owner, root), path);
      return;
    }
    await this.accept(sessionId, root);
    const host = this.sessions.get(sessionId);
    if (!host) return;
    for (const [sourceId, sourceRoot] of host.linked) {
      if (sourceId !== sessionId && sourceRoot) await this.accept(sourceId, sourceRoot);
    }
  }

  /** 主对话口径的回退：指定路径落到归属会话；全部回退按会话聚合结果。 */
  async revertMerged(sessionId: string, root: string, path?: string, force = false): Promise<SessionRevertResult> {
    this.ensureLoaded(sessionId);
    if (path) {
      const owner = this.resolveOwner(sessionId, path);
      return this.revert(owner, this.rootFor(sessionId, owner, root), path, force);
    }
    const result: SessionRevertResult = { reverted: [], conflicts: [] };
    const blocked: NonNullable<SessionRevertResult['blocked']> = {};
    const collect = (r: SessionRevertResult): void => {
      for (const p of r.reverted) if (!result.reverted.some((x) => pathKeyOf(x) === pathKeyOf(p))) result.reverted.push(p);
      for (const p of r.conflicts) if (!result.conflicts.some((x) => pathKeyOf(x) === pathKeyOf(p))) result.conflicts.push(p);
      if (r.blocked) for (const [p, reason] of Object.entries(r.blocked)) blocked[p] = reason;
    };
    collect(await this.revert(sessionId, root, undefined, force));
    const host = this.sessions.get(sessionId);
    if (host) {
      for (const [sourceId, sourceRoot] of host.linked) {
        if (sourceId !== sessionId && sourceRoot) collect(await this.revert(sourceId, sourceRoot, undefined, force));
      }
    }
    if (Object.keys(blocked).length > 0) result.blocked = blocked;
    return result;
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
  async revert(sessionId: string, root: string, path?: string, force = false): Promise<SessionRevertResult> {
    return runRevert(this.undoHost(), sessionId, root, path, force);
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
    return runUndoRevert(this.undoHost(), sessionId, root, messageId);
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
   *  接受）。单槽消费：成功后清空反悔快照。注意是整文件覆盖式恢复——回退之后
   *  对该文件的新编辑会被回退前内容顶替（UI 二次确认文案需言明）。恢复后的
   *  文件回合归因不重建，再次回退走「无回合记录」路径。 */
  async undoLastRevert(sessionId: string, root: string): Promise<string[]> {
    return runUndoLastRevert(this.undoHost(), sessionId, root);
  }

  /** 接受（保留改动、标记已接受，不动磁盘）；path 省略 = 全部。 */
  async accept(sessionId: string, root: string, path?: string): Promise<void> {
    await this.awaitRebind(sessionId);
    this.clearDiffCaches(); // 变更已落盘：立刻可见，不吃 TTL 陈旧值
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    const { diffAvailable, stat } = await fallback.loadAcceptDiffStat(this.shadow, root, s.baselineHash);
    // 入参路径统一成台账键（renderer/远端可能给正斜杠/相对形态），否则
    // `s.touched.has(abs)` 静默 miss、接受不生效。
    const targets = (path ? [path] : [...s.touched.keys()]).map((p) => this.canonicalAbs(root, p));
    for (const abs of targets) {
      if (!s.touched.has(abs)) continue;
      const rel = normRel(root, abs);
      const st = stat.get(rel);
      // 与 list() 同口径的语义行数（纯格式回合按 0 计）：必须在摘回合归因
      // **之前**取，否则 accept 后的「已接受」行会退回原始 adds/dels。
      const accStats = this.turnsFor(root, rel)
        .filter((t) => t.sid === sessionId)
        .map((t) => t.turn.stats?.[rel])
        .filter((x): x is TurnFileStat => !!x);
      const semantic = semanticCounts(accStats, { adds: st?.adds ?? 0, dels: st?.dels ?? 0 });
      s.touched.delete(abs);
      // 已接受 = 确认保留 —— 摘掉此前的回合归因，避免下次回退把已接受的
      // 旧回合再撤销一遍（此后再被编辑会产生新的回合记录）。
      this.dropTurnFiles(s, rel);
      if (!st) {
        // 影子 git 不可见（嵌套仓库/目录外）或 diff 数据不可用（无基线 / 快照失败）：
        // 接受仍要留痕为已接受，否则条目凭空消失、用户无法确认「这条改动已知晓」。
        const acc = fallback.buildUntrackedAcceptedEntry(abs, this.isGitInvisible(root, abs), diffAvailable);
        if (acc) s.accepted.set(abs, acc);
        continue; // 已回退/与基线一致，不生成已接受记录
      }
      s.accepted.set(abs, {
        path: abs,
        name: basename(abs),
        status: accStats.length > 0 ? accStats[0]!.status : st.status,
        adds: semantic.adds,
        dels: semantic.dels,
        ts: Date.now(),
      });
    }
    this.persist(sessionId);
  }

  /** 会话删除时清理（内存 + 磁盘台账）。 */
  clear(sessionId: string): void {
    // 墓碑：若 rebindRoot 的快照还在途，回来后不得重建已删除会话的孤儿台账。
    this.deleted.add(sessionId);
    this.clearState(sessionId);
  }

  /** 内部清账（rebind 自用，不写墓碑）。 */
  private clearState(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.loaded.delete(sessionId);
    this.pendingTurns.delete(sessionId);
    this.closedPendings.delete(sessionId);
    // 窗口登记与根记忆属于该会话：不清会让丢失终态的开放窗口按 now 外推，
    // 永久压制同根其它会话的归因（map 也随会话删除无界滞留）。回合工具窗口
    // 同理：换根后旧根窗口若残留，会被下一次 scanTurnEnd 以 end=now 收口，
    // 跨根覆盖 [start, now]。
    this.clearWriteIntents(sessionId);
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

  /**
   * 会话被引擎搬到新根（opencode `session_move` / worktree）：丢弃旧根台账；若回合
   * 仍在跑，在**新根**重建基线 + pending 回合，让移动后的编辑仍能归属到当前回合并
   * 可回退。旧根的改动不再出现在本会话台账（新根视角无法安全 diff/revert），由调用
   * 方公告。异步拍快照：失败不阻断会话（下一回合 onTurnStart 会自愈重拍）。
   *
   * **串行化**：rebind 进入 per-session promise 链；onTurnStart/scanTurnEnd 等读取方
   * 先 await 在途 rebind，防「清账 → 快照」窗口内扫描读到空 pending、整回合归属丢失。
   */
  rebindRoot(sessionId: string, root: string, running: boolean): Promise<void> {
    const prev = this.rebinds.get(sessionId) ?? Promise.resolve();
    const next: Promise<void> = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.deleted.has(sessionId)) return;
        this.clearState(sessionId);
        if (!running) return;
        this.ensureLoaded(sessionId);
        // clearState 会删掉 sessionRoots —— 回合中换根后必须立刻重记新根：
        // noteFileCapable/noteToolTerminal 的跨会话 intent key 只认它（snapshot
        // 是异步的，期间到达的 tool.upsert 也要按新根登记），否则换根后同一
        // 回合内 (a) 失败编辑的 E2 回收被 `if (root)` 门控整段跳过（乐观归属
        // 冻结进清单），(b) shell 写窗口一个都不登记（同根并发会话无从避让）。
        this.sessionRoots.set(sessionId, root);
        const hash = await this.shadow.snapshot(root, { sessionId, caller: 'rebindRoot' });
        if (!hash) return;
        // 快照期间会话被删除 → 不重建孤儿台账。
        if (this.deleted.has(sessionId)) return;
        const s = this.state(sessionId);
        s.baselineHash = hash;
        // clearState 已把 nextTurnSeq 重置为 1（新根 = 新台账）；换根后的回合
        // 仍需要一个单调序号供 markPrompt/undo 使用。
        const seq = s.nextTurnSeq;
        s.nextTurnSeq = seq + 1;
        this.pendingTurns.set(sessionId, { hash, ts: Date.now(), files: new Set(), allowUnattributed: false, seq });
        this.persist(sessionId);
      });
    this.rebinds.set(sessionId, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.rebinds.get(sessionId) === next) this.rebinds.delete(sessionId);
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
  keepHashes(sessionId: string, opts?: { root?: string; visited?: Set<string> }): string[] {
    const visited = opts?.visited ?? new Set<string>();
    if (visited.has(sessionId)) return [];
    visited.add(sessionId);
    this.ensureLoaded(sessionId);
    const out = new Set<string>();
    const targetRootKey = opts?.root ? pathKeyOf(opts.root) : undefined;
    const knownRoot = this.sessionRoots.get(sessionId);
    const sameRoot = !targetRootKey || !knownRoot || pathKeyOf(knownRoot) === targetRootKey;
    const s = this.sessions.get(sessionId);
    if (s && sameRoot) {
      if (s.baselineHash) out.add(s.baselineHash);
      for (const m of s.marks) out.add(m.hash);
      for (const t of s.turns) {
        out.add(t.before);
        out.add(t.after);
      }
      if (s.lastUndoSafety) out.add(s.lastUndoSafety.hash);
    }
    if (sameRoot) {
      const pending = this.pendingTurns.get(sessionId);
      if (pending?.hash) out.add(pending.hash);
      for (const p of this.closedPendings.get(sessionId) ?? []) {
        if (p.hash) out.add(p.hash);
      }
    }
    if (s) {
      for (const [sourceId, sourceRoot] of s.linked) {
        if (targetRootKey && (!sourceRoot || pathKeyOf(sourceRoot) !== targetRootKey)) continue;
        for (const h of this.keepHashes(sourceId, { root: opts?.root ?? sourceRoot, visited })) {
          out.add(h);
        }
      }
    }
    return [...out];
  }

  /** 最后一个同 root 会话删除后整仓销毁（引用计数判定在调用方）。 */
  async destroyRoot(root: string): Promise<void> {
    await this.shadow.destroy(root);
    log.info('changes', 'shadow repo destroyed (last session of root deleted)', { root });
  }

  /** 只有显式清理模式才允许删除无活引用的整个影子仓库。 */
  async sweepShadow(
    liveRoots: ReadonlySet<string>,
    opts: { removeOrphans: boolean },
  ): Promise<{ removedRepos: number; removedTmpPacks: number; freedBytes: number; removedRepoNames: string[] }> {
    const liveNames = new Set<string>();
    for (const root of liveRoots) if (root) liveNames.add(ShadowGit.repoNameFor(root));
    let removedTmpPacks = 0, freedBytes = 0;
    const removedRepoNames: string[] = [];
    for (const name of await this.shadow.listRepos()) {
      if (opts.removeOrphans && !liveNames.has(name)) {
        freedBytes += await this.shadow.destroyRepo(name);
        removedRepoNames.push(name);
      } else {
        const t = await this.shadow.cleanStaleTmpPacks(name);
        removedTmpPacks += t.removed;
        freedBytes += t.freedBytes;
      }
    }
    return { removedRepos: removedRepoNames.length, removedTmpPacks, freedBytes, removedRepoNames };
  }

  /** 安全 gc（refs 投影 + gc --prune=now；详见 ShadowGit.gc）。
   *
   *  **sessionId 去重**：同一工作区下多会话共享影子仓库，需合并各会话的
   *  keepHashes 并去重（hash 集合可能重复，如基线相同/回合重叠）。
   *  **日志完备**：传入的 sessionId 列表与最终保活的 hash 数量必须可追溯，
   *  方便排查「某个 hash 是否被漏保导致悬空」的问题（2026-09-30 事故根因）。
   */
  async gcShadow(root: string, keepSessionIds: string[]): Promise<{ beforeBytes: number; afterBytes: number } | null> {
    const hashSet = new Set<string>();
    for (const id of keepSessionIds) {
      const hashes = this.keepHashes(id, { root });
      for (const h of hashes) hashSet.add(h);
    }
    const hashes = [...hashSet];
    const result = await this.shadow.gc(root, hashes, { caller: 'gcShadow' });
    log.info('changes', 'shadow git gc done', {
      root,
      sessionIds: keepSessionIds.length,
      keptHashes: hashes.length,
      beforeBytes: result?.beforeBytes ?? 0,
      afterBytes: result?.afterBytes ?? 0,
    });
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
    if (host.touched.has(abs)) return sessionId;
    for (const [sourceId] of host.linked) {
      this.ensureLoaded(sourceId);
      const source = this.state(sourceId);
      if (source.touched.has(abs)) return sourceId;
    }
    if (host.accepted.has(abs)) return sessionId;
    for (const [sourceId] of host.linked) {
      const source = this.state(sourceId);
      if (source.accepted.has(abs)) return sourceId;
    }
    return sessionId;
  }

  /** 归属会话对应的影子 git 根：主对话用调用方 root，挂接会话用挂接时记录的根。 */
  private rootFor(sessionId: string, ownerId: string, fallbackRoot: string): string {
    if (ownerId === sessionId) return fallbackRoot;
    return this.state(sessionId).linked.get(ownerId) ?? fallbackRoot;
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
    const evidence = this.state(sessionId).evidence.get(abs);
    if (evidence === 'E2' || evidence === 'E3') return false;
    if (this.turnsFor(root, rel).some((t) => t.sid === sessionId)) return false;
    return this.claimedByOther(sessionId, root, rel, 0);
  }

  /** 引擎直报但影子 git 不可见判定：路径位于嵌套 git 仓库内（`git add -A` 只记
   *  gitlink 不下钻，diffStat 永远不含其内文件）或会话目录之外 —— 从 dirname(abs)
   *  逐级向上走到 root（**不含 root 本身**：root 自己的 .git 与影子仓库互不干扰，
   *  算进去会把正常文件全部误判），任一级存在 .git 条目（目录或文件，子模块/
   *  worktree 是文件）即 true。结果按目录缓存（实例级，不持久化）。 */
  private isGitInvisible(root: string, abs: string): boolean {
    const rootKey = pathKeyOf(root);
    let dir = dirname(abs);
    for (;;) {
      const key = pathKeyOf(dir);
      if (key === rootKey) return false; // 到 root（不含）：停止
      const hit = this.gitInvisibleCache.get(key) ?? existsSync(join(dir, '.git'));
      if (!this.gitInvisibleCache.has(key)) this.gitInvisibleCache.set(key, hit);
      if (hit) return true;
      const parent = dirname(dir);
      if (parent === dir) return false; // 文件系统根（路径在 root 之外的情况）
      dir = parent;
    }
  }

  /** 清掉某会话的跨会话写窗口登记（回合边界 / 删会话 / 换根）。
   *  为什么必须清：end=null 的在途窗口在 windowOfOther 里按 now 外推 ——
   *  丢失终态事件（匿名窗口、回合中止、引擎崩溃）的窗口会**永久**覆盖
   *  [start, now]，让同根其它会话从此无法认领任何文件（变更静默消失）；同时
   *  表会随进程生命周期无界增长，而 windowOfOther 每候选文件都要遍历全表。 */
  private clearWriteIntents(sessionId: string): void {
    for (const [key, intent] of [...this.writeIntents]) {
      if (intent.sessionId === sessionId) this.writeIntents.delete(key);
    }
  }

  /** 取走本会话当前的跨会话写窗口条目（键 → 条目引用）。回合末扫描期间这批
   *  条目继续留在表里：同根并发会话的 windowOfOther 仍能看到本会话的在途写入
   *  （入口就清空会造成跨会话错报），出口再按身份收回。 */
  private takeWriteIntents(sessionId: string, pending?: PendingTurn): Array<[string, WriteIntent]> {
    const out: Array<[string, WriteIntent]> = [];
    for (const [key, intent] of this.writeIntents) {
      if (intent.sessionId !== sessionId) continue;
      // 给了 pending = 只收属于这个回合的窗口：排队期间下一回合已登记的
      // intent 不能被上一回合的 settle 提前清掉（同根并发会话会因此失去
      // 避让证据）。无 pending（基线兜底扫描）沿用旧的「全会话」口径。
      if (pending && intent.owner !== pending) continue;
      out.push([key, intent]);
    }
    return out;
  }

  /** 收回 takeWriteIntents 的条目：只按对象身份删除。扫描 await 期间下一回合
   *  可能已登记同名键（匿名工具键稳定），不能把新回合的窗口误删。 */
  private releaseWriteIntents(entries: Array<[string, WriteIntent]>): void {
    for (const [key, intent] of entries) {
      if (this.writeIntents.get(key) === intent) this.writeIntents.delete(key);
    }
  }

  /** 把本会话本回合记录的可写文件工具窗口取出（开放窗口闭合到当前时刻）。
   *  调用方随后清理 fileToolWindows，避免跨回合串台。 */
  private collectFileToolWindows(sessionId: string): Array<{ start: number; end: number }> {
    const windows = this.fileToolWindows.get(sessionId);
    if (!windows) return [];
    const now = Date.now();
    return [...windows.values()].map((w) => ({ start: w.start, end: w.end ?? now }));
  }

  /** 版本库自己的元数据文件（.gitattributes/.gitignore/.git/*）经常由外部
   *  git、编辑器或另一套 WSL/Windows 工具改写，而不是引擎 shell 工具写业务
   *  文件。无 fileChange 事件时不允许时间窗兜底猜归因；显式编辑事件仍会经
   *  pending.files 铁证归因。 */
  private isRepoBookkeepingFile(rel: string): boolean {
    const segments = rel.split(/[\\/]/);
    const base = segments[segments.length - 1]?.toLowerCase() ?? '';
    return (
      segments[0] === '.git' ||
      base === '.gitattributes' ||
      base === '.gitignore' ||
      base === '.gitmodules'
    );
  }

  private changedInFileToolWindow(
    root: string,
    rel: string,
    windows: Array<{ start: number; end: number }>,
  ): { mtimeMs: number; ctimeMs: number } | null {
    if (windows.length === 0) return null;
    const st = statForAttribution(root, rel);
    if (!st) return null;
    // mtime 与 ctime 任一落入窗口即视为「本回合工具窗口内被写」：某些编辑器
    // /工具只推进其中一个（保留 mtime 的原地改写、或 chmod/rename 抬 ctime）。
    const inWindow = (t: number): boolean =>
      windows.some((w) => t >= w.start - FILE_TOOL_WINDOW_PAD_MS && t <= w.end + FILE_TOOL_WINDOW_PAD_MS);
    if (!inWindow(st.mtimeMs) && !inWindow(st.ctimeMs)) return null;
    return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  }

  /** 同根、别的会话的 shell 写窗口是否覆盖该文件时间 → 不认领（并行会话的
   *  shell 写入不能被对端窗口误挂）。end=null 的在途窗口按当前时刻外推。
   *  mtime 与 ctime 任一命中即视为被覆盖：与 changedInFileToolWindow 的窗口
   *  口径对称，保留 mtime 的原地改写（utimes/备份还原/部分编辑器保存）只推进
   *  ctime，只看 mtime 会把对端写入漏过否决、误挂回本会话。
   *  这里只用于否决（降级 E4），不产生任何正向认领。 */
  private windowOfOther(
    sessionId: string,
    root: string,
    times: { mtimeMs: number; ctimeMs: number },
  ): boolean {
    const rootKey = pathKeyOf(root);
    const now = Date.now();
    for (const intent of this.writeIntents.values()) {
      if (intent.sessionId === sessionId || intent.rootKey !== rootKey) continue;
      const end = intent.end ?? now;
      const covered = (t: number): boolean =>
        t >= intent.start - FILE_TOOL_WINDOW_PAD_MS && t <= end + FILE_TOOL_WINDOW_PAD_MS;
      if (covered(times.mtimeMs) || covered(times.ctimeMs)) return true;
    }
    return false;
  }

  /** 兜底归因避让：其他会话台账已持有该文件（turns/touched/accepted，不问
   *  时间窗）→ 不把无事件 diff 归因给本会话。claimedByOther 只挡本回合窗口
   *  内的并发认领，挡不住「文件早归别会话、本回合工具窗口内又被改了一次」
   *  （共享 cwd 并行会话的典型误挂：B 会话编辑的文件 mtime 落进 A 会话的
   *  shell 工具窗口，被 A 的回合末扫描错挂）。宁可不归因，也不错挂。
   *  touched/accepted 混有正/反斜杠绝对路径，统一按 root 规范化再比（同
   *  sessionCount 的既有口径）。 */
  private ledgeredByOther(sessionId: string, root: string, rel: string, index = this.pathIndexFor(root)): boolean {
    for (const id of index.touched.get(rel) ?? []) if (id !== sessionId) return true;
    for (const id of index.accepted.get(rel) ?? []) if (id !== sessionId) return true;
    for (const t of index.turns.get(rel) ?? []) if (t.sid !== sessionId) return true;
    return false;
  }

  /** 该文件是否已被其他会话认领（进行中回合的事件直报 / 时间窗内已落账的
   *  回合记录）—— 并行会话无事件 shell 改动的归属仲裁：宁可不归因也不错抢。 */
  private claimedByOther(sessionId: string, root: string, rel: string, sinceTs: number): boolean {
    for (const [id, p] of this.pendingTurns) {
      if (id !== sessionId && p.files.has(rel)) return true;
    }
    for (const t of this.turnsFor(root, rel)) {
      if (t.sid !== sessionId && t.ts >= sinceTs) return true;
    }
    return false;
  }

  /** 该文件已不再属于本会话的待回退变更（回退/接受后）—— 从各回合归因里
   *  摘掉，避免下次回退把「已还原/已确认保留」的旧回合再撤销一遍。 */
  private dropTurnFiles(s: SessionState, rel: string): void {
    for (const t of s.turns) {
      const i = t.files.indexOf(rel);
      if (i >= 0) t.files.splice(i, 1);
    }
    // 就地改 `t.files`：索引里按 rel 缓存的回合列表随之失真，必须作废。
    // （调用方 accept/revert 末尾也会 persist 置位；这里显式补一次，因为
    //  revert 的循环会在同一个 root 上继续查索引。）
    this.markLedgerDirty();
  }

  /** rel → 归因回合列表（只含调用方要看的会话/时间窗之外的口径裁剪由调用方做）。 */
  private turnsFor(root: string, rel: string): IndexedTurn[] {
    return this.pathIndexFor(root).turns.get(rel) ?? [];
  }

  /** 本会话是否有任一回合计入了该批文件的 stats（决定 list 是否需要 blob hash）。 */
  private hasTurnStats(root: string, sessionId: string, absPaths: Iterable<string>): boolean {
    for (const abs of absPaths) {
      const rel = this.relOf(root, abs);
      for (const t of this.turnsFor(root, rel)) {
        if (t.sid === sessionId && t.turn.stats?.[rel]) return true;
      }
    }
    return false;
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

  /** 台账结构已变（touched/accepted/turns 增删改）→ 索引下次取用时整表重建。
   *  调用点覆盖全部结构写入路径；漏调不致命（下次写入仍会置位），只是可能多跑
   *  一轮旧表 —— 故宁可多调，不可漏调。 */
  private markLedgerDirty(): void {
    this.pathIndexDirty = true;
  }

  /** 取（必要时重建）该 root 的路径索引。 */
  private pathIndexFor(root: string): PathIndex {
    if (!this.pathIndexDirty) {
      const hit = this.pathIndex.get(root);
      if (hit) return hit;
    } else {
      this.pathIndex.clear();
      this.pathIndexDirty = false;
    }
    const touched = new Map<string, Set<string>>();
    const accepted = new Map<string, Set<string>>();
    const turns = new Map<string, IndexedTurn[]>();
    const addTo = (m: Map<string, Set<string>>, rel: string, sid: string): void => {
      let set = m.get(rel);
      if (!set) m.set(rel, (set = new Set()));
      set.add(sid);
    };
    for (const [id, s] of this.sessions) {
      for (const p of s.touched.keys()) addTo(touched, this.relOf(root, p), id);
      for (const p of s.accepted.keys()) addTo(accepted, this.relOf(root, p), id);
      for (const t of s.turns) {
        const eventFiles = t.eventFiles;
        for (const rel of t.files) {
          let arr = turns.get(rel);
          if (!arr) turns.set(rel, (arr = []));
          arr.push({ sid: id, ts: t.ts, eventful: eventFiles ? eventFiles.includes(rel) : false, turn: t });
        }
      }
    }
    const index: PathIndex = { touched, accepted, turns };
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
  private ledgerHost(): LedgerCodecHost {
    return {
      dir: this.dir,
      file: (sessionId) => this.file(sessionId),
      loaded: this.loaded,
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
      pendingTurns: this.pendingTurns,
      fileToolWindows: this.fileToolWindows,
      awaitRebind: (sessionId) => this.awaitRebind(sessionId),
      ensureLoaded: (sessionId) => this.ensureLoaded(sessionId),
      ensureCanonicalPaths: (sessionId, root) => this.ensureCanonicalPaths(sessionId, root),
      state: (sessionId) => this.state(sessionId),
      collectFileToolWindows: (sessionId) => this.collectFileToolWindows(sessionId),
      takeWriteIntents: (sessionId, pending) => this.takeWriteIntents(sessionId, pending),
      releaseWriteIntents: (entries) => this.releaseWriteIntents(entries),
      isRepoBookkeepingFile: (rel) => this.isRepoBookkeepingFile(rel),
      changedInFileToolWindow: (root, rel, windows) => this.changedInFileToolWindow(root, rel, windows),
      windowOfOther: (sessionId, root, times) => this.windowOfOther(sessionId, root, times),
      claimedByOther: (sessionId, root, rel, sinceTs) => this.claimedByOther(sessionId, root, rel, sinceTs),
      ledgeredByOther: (sessionId, root, rel) => this.ledgeredByOther(sessionId, root, rel),
      markLedgerDirty: () => this.markLedgerDirty(),
      persist: (sessionId) => this.persist(sessionId),
      relOf: (root, abs) => this.relOf(root, abs),
      turnsFor: (root, rel) => this.turnsFor(root, rel),
      isGitInvisible: (root, abs) => this.isGitInvisible(root, abs),
    };
  }

  private undoHost(): UndoHost {
    return {
      shadow: this.shadow,
      pendingTurns: this.pendingTurns,
      closedPendings: this.closedPendings,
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
      dropTurnFiles: (s, rel) => this.dropTurnFiles(s, rel),
      persist: (sessionId) => this.persist(sessionId),
      isForeign: (sessionId, root, rel, abs) => this.isForeign(sessionId, root, rel, abs),
      turnsFor: (root, rel) => this.turnsFor(root, rel),
      diffScopeFor: (root, paths) => this.diffScopeFor(root, paths),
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
