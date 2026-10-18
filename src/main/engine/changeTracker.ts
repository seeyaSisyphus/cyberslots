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
 * 的文件；用户手改、构建/依赖副作用、共享 cwd 的其他会话写入一律不动（未
 * 归属 + 不安全跳过数经 preview.unattributed 透出给用户）。还原文式按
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

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { app } from 'electron';

import type { SessionChangeDiff, SessionChangeEntry, SessionRevertResult, UndoPreview } from '@shared/ipc';
import type { ShadowGitSettings, ShadowRefusal, ToolCallStatus } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { log } from '../log/logger';
import { ShadowGit } from './shadowGit';
import type { FileStatus } from './shadowGit';

interface SessionState {
  /** 基线快照 tree hash（首个回合开始时拍；null = 尚未拍到）。 */
  baselineHash: string | null;
  /** 本会话编辑过的绝对路径 → 最后编辑 ts（供变更清单过滤到「本对话」范围）。
   *  undo 过滤只认 ts ≥ mark.ts 的文件；ts=0 = 旧格式台账载入，视为恒有效。 */
  touched: Map<string, number>;
  /** 已接受文件快照（保留改动并展示为已接受，直到再次被编辑/回退）。 */
  accepted: Map<string, AcceptedChange>;
  /** 逐提问快照（发送前拍）——「回退到某个提问」的还原点。 */
  marks: PromptMark[];
  /** 逐回合快照对 + 归属文件清单 —— 会话级精准回退的归因依据。 */
  turns: TurnRecord[];
  /** 审计口径候选（见 AuditTurnRecord）：本回合窗口内有变更、但归属被别
   *  会话台账否决的文件。**独立于 turns**，回退轨（undo/revert/accept）一律
   *  不读它；只供 auditList 出赛马审计摘要，避免「审计要全、回退要准」两个
   *  口径互相污染。 */
  auditTurns: AuditTurnRecord[];
  /** 疑似轨（E4：只有「工具窗口内有 mtime/ctime」，没有事件直报也没有
   *  shell 具名路径）：与 auditTurns 同形、同消费面（只供 auditList 宽召回），
   *  **绝不进 touched/turns**，回退轨零可见。 */
  suspectTurns: AuditTurnRecord[];
  /** 规范化绝对路径 → 归属证据等级（见 EvidenceLevel）。E2/E3 才有；
   *  旧台账无此表 = 全部按 legacy 展示。 */
  evidence: Map<string, EvidenceLevel>;
  /** 回合落账时该文件的 blob hash（afterHash）；用于 list() 判定「回合外又被改」
   *  （externalModified）。key 与 touched 同为规范化绝对路径。 */
  lastWriteHash: Map<string, string>;
  /** 反悔快照（undoRevert/revert 动手前的全 tree hash + 本次实际还原文档清单，
   *  单槽覆盖）——误确认恢复用；files 供变更面板「撤销回退」入口（undoLastRevert）。 */
  lastUndoSafety?: { hash: string; ts: number; files?: string[] };
  /** 最近/当前回合是否出现过可能写工作区文件的工具。仅 true 时才允许
   *  把无编辑事件的树间 diff 归因给本会话；旧台账缺省 undefined 按 true
   *  兼容（不改变历史数据语义）。 */
  fallbackEligible?: boolean;
  /** 本会话作为主对话时归并展示的子会话（赛马 Builder）台账：
   *  子会话 id → 子会话影子 git 根目录。查询/接受/回退按路径解析到
   *  实际归属会话，保持单一事实来源，避免把 Builder 改动复制进主对话
   *  台账后产生双份归因。 */
  linked: Map<string, string>;
}

interface PromptMark {
  /** 用户消息 id（renderer 侧 UnifiedMessage.id）。 */
  messageId: string;
  /** 该提问发送前的影子快照 tree hash。 */
  hash: string;
  ts: number;
}

/** 单文件归属证据等级（精度优先的归因核心）：
 *   - E1：保留位（当前未产出；未来「引擎显式回执」等更强证据）。
 *   - E2：编辑事件直报（fileChange / noteEdit）= 铁证。
 *   - E3：工具窗口 + shell 具名路径（noteShellPaths 解析出的文件名）。
 *   - E4：只有工具窗口内的 mtime/ctime，没有事件也没有具名路径 ——
 *     **疑似轨**，只进 auditList，绝不进 touched/turns（变更清单与回退不可见）。 */
type EvidenceLevel = 'E1' | 'E2' | 'E3' | 'E4';

/** 回合落账时逐文件的统计（供 list() 冻结「本回合」口径，避免回合外
 *  编辑把 adds/dels 算进本对话）。 */
interface TurnFileStat {
  adds: number;
  dels: number;
  status: FileStatus;
  /** 回合后快照里的 blob hash（null = 回合后该文件不存在/不可见）。 */
  afterHash: string | null;
  /** afterHash 是否来自**可信的 raw diff 条目**。false = 回合末 raw diff 没有
   *  产出该文件（git 失败等）→ afterHash 为 null 是「不可知」而非「已删除」，
   *  externalModified 必须留空（不能按「文件存在即外部改过」臆造）。
   *  旧台账无此字段 = 沿用旧行为。 */
  afterHashKnown?: boolean;
  tier: EvidenceLevel;
  /** 语义行（剔空白/格式噪音后）之外的「纯格式」增删近似；缺失 = 语言不安全
   *  或 numstat 未给出（调用方不得臆造）。 */
  fmtAdds?: number;
  fmtDels?: number;
  fmtOnly?: boolean;
}

interface TurnRecord {
  /** 回合开始时的快照 tree hash（AI 尚未动手）。 */
  before: string;
  /** 回合结束时的快照 tree hash。 */
  after: string;
  /** 该回合内归属到本会话的变更文件（相对 posix 路径；归属仲裁见模块头注释）。 */
  files: string[];
  /** files 中经编辑事件直报（铁证）的子集；其余为工具窗口兜底归因。
   *  旧台账无此字段 = 全部按兜底归因对待（保守：回退守卫会拒动别会话持有的文件）。 */
  eventFiles?: string[];
  /** 回合结束 ts（undo 修剪/归属仲裁的时间窗口径）。 */
  ts: number;
  /** 逐文件统计（键为相对 posix 路径）。旧台账无此字段 = 现态统计兜底。 */
  stats?: Record<string, TurnFileStat>;
}

/** 审计口径候选（**只供 auditList / 赛马审计摘要消费**）：本回合工具窗口内
 *  确有变更、但归属被别会话台账否决（ledgeredByOther）的文件。
 *
 *  为什么不并入 TurnRecord.files：`files` 是**回退轨**的归属依据，口径必须
 *  宁缺毋滥（共享 cwd 下错挂会让 revert 误伤别会话的文件）。审计轨相反 ——
 *  漏掉 Builder 真实产出 = 审计对着残缺摘要判 FAIL（2026-08-19 实证：一场
 *  赛马四轮审计的摘要恒为 2 个文件，而 Builder 实际写了 +791 行，耗尽修复
 *  配额后终止未交付）。两条轨因此分账：本记录**不进 turns 索引**，不参与
 *  undo/revert 的任何计算，也不需要保活快照 hash（auditList 以 baselineHash
 *  为基准做 diffStat，基线由 keepHashes 保活）；淘汰按自己的 MAX_TURNS 上限
 *  独立进行（不挤占 turns 的配额）。 */
interface AuditTurnRecord {
  /** 本回合窗口内确有变更、但被别会话台账持有的文件（相对 posix 路径）。 */
  files: string[];
  /** 回合结束 ts（与 TurnRecord.ts 同口径，供审计摘要按时间取舍）。 */
  ts: number;
}

interface AcceptedChange {
  /** 已接受文件绝对路径。 */
  path: string;
  /** 接受时的文件名（路径变化不影响列表展示）。 */
  name: string;
  /** 接受时的原始变更类型。 */
  status: 'modified' | 'added' | 'deleted';
  adds: number;
  dels: number;
  ts: number;
}

/** 进行中回合的内存态（不落盘）：开始前快照 + 本回合编辑事件直报的文件。 */
interface PendingTurn {
  hash: string;
  ts: number;
  files: Set<string>;
  /** 本回合是否出现过可能写文件的工具（execute/edit/task/写类 MCP）。
   *  false 的纯读回合不把窗口内并发 diff 归因给本会话。 */
  allowUnattributed: boolean;
  /** toolCallId → 该工具直报过的相对路径（failed 也要记：用于诊断，不进归属）。 */
  toolPaths?: Map<string, Set<string>>;
  /** toolCallId → 终态成败（完成 = success；failed/canceled = failed）。 */
  toolStatus?: Map<string, 'success' | 'failed'>;
  /** 本回合 shell 输出里**具名**的文件（noteShellPaths 解析）；窗口内 diff
   *  只有命中这里才是 E3，否则降级 E4 疑似轨。 */
  shellNamed?: Set<string>;
  /** rel → 本回合以 E2 成功直报过该路径的 toolCallIds（失败回收时判断
   *  「是否还有别的成功工具持有该归属」）。
   *  in_progress 先按成功记（乐观），若同一工具随后 failed/canceled 必须能
   *  精确回收它此前那份归属。 */
  successOwners?: Map<string, Set<string>>;
  /** 本回合**新加进 touched** 的规范绝对路径（失败回收的候选）：回合前就已
   *  在 touched 的历史归属，不得因本回合某工具失败被摘掉。 */
  newTouched?: Set<string>;
  /** 本回合是否出现过成功完成的写类工具（供后续收紧策略；当前只记录）。 */
  anySuccessfulMutation?: boolean;
}

/** shell/execute 类工具的起止窗口（无 fileChange 事件时的归因证据）。 */
interface FileToolWindow {
  start: number;
  /** null = 工具尚未收到终态；scanTurnEnd 时按回合结束时刻闭合。 */
  end: number | null;
}

/** 文件 mtime 与工具窗口对齐的容差：事件到达/文件系统时间戳的毫秒级偏差。 */
const FILE_TOOL_WINDOW_PAD_MS = 1000;

/** 「纯格式分解」不安全的后缀（空白不敏感语义不成立：注释/缩进/换行即语义，
 *  或数据文件本身按空白排版）。这些语言的回合统计只给原始 adds/dels。 */
const UNSAFE_FORMAT_EXTENSIONS = new Set(['.py', '.yml', '.yaml', '.mk', '.md', '.txt']);

/** diffStat 的单条变更（相对 posix 路径 → 增删/类型）。 */
type DiffEntry = { adds: number; dels: number; status: FileStatus };

/** diffStatDetailed 的单条变更：额外带两侧 blob hash（externalModified 闸门）。 */
type DetailedDiffEntry = DiffEntry & { oldHash: string | null; newHash: string | null };

/** 台账路径索引（按 root 分账，见 `pathIndexFor`）：把「文件 → 持有它的会话/
 *  回合」从「每个文件全表扫一遍」降到「每次结构变化建一次表」。
 *
 *  为什么必须有（2026-09-24 实证）：`sessionCount` 原实现对**每个**清单文件遍历
 *  **全部**会话的全部 touched 并逐条 normRel —— 5,896 文件的台账在加载 5 个会话后
 *  单次 `list()` 外推 ≈ 96 s（20 会话 ≈ 340 s），全程**同步**跑在主进程事件循环上。
 *  手机端两条 `session.changesList` 轮询撞进来即 76.5 s 完全停摆（`device.ping`
 *  一并断供、r0/r1 两条中继腿同时心跳超时），用户侧看到的就是「局域网和 VPS 都
 *  一直重连、延迟高」。 */
interface PathIndex {
  /** rel → 持有该文件的会话 id 集（touched / accepted 分账，语义同旧实现）。 */
  touched: Map<string, Set<string>>;
  accepted: Map<string, Set<string>>;
  /** rel → 归因到该文件的回合（按 this.sessions / turns 的既有遍历次序）。 */
  turns: Map<string, IndexedTurn[]>;
}

interface IndexedTurn {
  sid: string;
  ts: number;
  /** 该回合是否由事件直报（铁证）归属此文件（= 旧实现的 `eventFiles.includes`）。 */
  eventful: boolean;
  /** 原回合记录引用：改它即改台账本身（dropTurnFiles 依赖这一点）。 */
  turn: TurnRecord;
}

/** 精准回退的单文件结果：noop=无净变化 / write=写回合并内容 / delete=撤销新建 / conflict=放弃。 */
type ScopedMerge = { kind: 'noop' } | { kind: 'write'; content: string } | { kind: 'delete' } | { kind: 'conflict' };

/** marks 滚动上限 — 超出丢最旧（快照对象本身在影子仓库里，无需清理）。 */
const MAX_MARKS = 100;
/** turns 滚动上限 — 同上。 */
const MAX_TURNS = 200;
/** normRel 记忆化上限（超出整表清空 —— 粗粒度但零淘汰开销，命中率重建即恢复）。 */
const REL_MEMO_MAX = 50_000;
/** list() 的 diffStat 路径限定阈值：touched 不超过它就走逐路径口径（整树口径在
 *  大根上要十几秒，见 shadowGit.diffStat）；超过则回退整树（命令行长度上限）。 */
const DIFFSTAT_SCOPE_MAX_PATHS = 200;
/** 跨会话写窗口登记表上限：会话级清扫（回合边界/删会话）是主路径，这里只做
 *  兜底 —— 防「终态事件丢失 + 长进程」把表涨到无界（windowOfOther 每候选文件
 *  都要遍历全表）。 */
const MAX_WRITE_INTENTS = 4096;
/** Windows 盘符绝对路径（`Z:/…` / `Z:\…`）。`path.isAbsolute` 只认宿主平台
 *  格式，而 `normRel` 会把反斜杠统一成正斜杠 —— 跨平台台账里必须显式拦掉。 */
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

export class ChangeTracker {
  private readonly shadow = new ShadowGit();
  private readonly sessions = new Map<string, SessionState>();
  private readonly loaded = new Set<string>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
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
  private readonly writeIntents = new Map<string, { sessionId: string; rootKey: string; start: number; end: number | null }>();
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
    const hash = await this.shadow.snapshot(root);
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
    });
    // 基线自愈：**悬空的 baselineHash 必须重拍**，否则本会话的变更清单永久失明。
    // 旧实现只在 `!s.baselineHash`（从未拍过）时写入 —— 基线对象被销毁/被 gc 后
    // 引用一直挂着，diffStat 恒 `fatal: bad object` → changesDigest 恒返回空串 →
    // 赛马审计拿到「（无文件改动）」并对空摘要判 FAIL（2026-09-29 事故：影子仓库
    // 因扫描超时被误销毁，527 份台账里 504 份基线悬空）。
    // 代价：一次 cat-file 探针（本回合已跑过整树 add -A，可忽略）。
    const baselineAlive = s.baselineHash ? await this.shadow.hasSnapshot(root, s.baselineHash) : false;
    if (!baselineAlive) {
      if (s.baselineHash) {
        log.warn('changes', 'baseline snapshot missing — re-baselining this session', {
          sessionId,
          staleBaseline: s.baselineHash,
          newBaseline: hash,
        });
      }
      s.baselineHash = hash;
      dirty = true;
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
    // 单点窗口记录，否则记开放窗口（回合结束闭合）。随机 key 防同回合冲突。
    const key = toolCallId?.trim() || `anonymous:${now}:${Math.random().toString(16).slice(2)}`;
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
    let windows = this.fileToolWindows.get(sessionId);
    if (!windows) {
      windows = new Map();
      this.fileToolWindows.set(sessionId, windows);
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
      const intentKey = `${dirKey(root)}\u0000${sessionId}\u0000${key}`;
      if (status === 'failed' || status === 'canceled') {
        // 失败/取消的工具没有写成功，不构成跨会话避让窗口：必须清掉它在
        // in_progress 时登记的在途 intent，否则同根其它会话在 [start, now+PAD]
        // 内的合法写入会被永久压制（文件从别会话清单里静默消失）。
        this.writeIntents.delete(intentKey);
      } else {
        const intent = this.writeIntents.get(intentKey);
        if (!intent) {
          if (this.writeIntents.size >= MAX_WRITE_INTENTS) {
            const oldest = this.writeIntents.keys().next();
            if (!oldest.done) this.writeIntents.delete(oldest.value);
          }
          this.writeIntents.set(intentKey, {
            sessionId,
            rootKey: dirKey(root),
            start: terminal ? now - FILE_TOOL_WINDOW_PAD_MS : now,
            end: terminal ? now : null,
          });
        } else if (terminal && intent.end === null) {
          intent.end = now;
        }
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
   *  该文件的 diff 提升为 E3；没有具名的窗口内文件一律降级 E4 疑似轨。 */
  noteShellPaths(sessionId: string, paths: readonly string[], root: string): void {
    const pending = this.pendingTurns.get(sessionId);
    if (!pending || paths.length === 0) return;
    const named = (pending.shellNamed ??= new Set());
    for (const rawPath of paths) {
      if (!rawPath || isVirtualPath(rawPath)) continue;
      named.add(normRel(root, this.canonicalAbs(root, rawPath)));
    }
  }

  /** 台账路径键的规范形（`join(root, normRel(root, raw))`）：引擎可能上报正
   *  斜杠/相对/大小写不一的路径，而 touched/evidence/lastWriteHash 以绝对路径
   *  为键 —— 不归一会出现同一文件多份键（清单双行、回退摘不掉账）。 */
  private canonicalAbs(root: string, rawPath: string): string {
    const abs = isAbsolute(rawPath) ? rawPath : join(root, rawPath);
    return join(root, normRel(root, abs));
  }

  /** 标记本会话编辑过某文件（fileChange 事件驱动）；重复编辑刷新最后编辑 ts。
   *  status=failed/canceled 只登记工具直报路径（诊断用），不做任何归属 ——
   *  失败的编辑不能把文件拉进变更清单。opts 缺省 = 成功（E2），兼容旧调用。 */
  noteEdit(
    sessionId: string,
    rawPath: string,
    root: string,
    opts?: { toolCallId?: string; status?: ToolCallStatus },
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
      if (isNew) (pending.newTouched ??= new Set()).add(canonical);
    }
    if (isNew) this.persist(sessionId);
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
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    let dirty = false;
    /** 本回合窗口内归属到本会话的文件；null = 无回合数据（走基线扫描兜底）。 */
    let attributed: Set<string> | null = null;
    const pending = this.pendingTurns.get(sessionId);
    const allowUnattributed = pending ? pending.allowUnattributed : false;
    // 本回合可写文件工具的起止窗口：无文件路径直报的 diff 只能落到这些窗口内。
    const fileToolWindows = this.collectFileToolWindows(sessionId);
    this.fileToolWindows.delete(sessionId);
    // 本回合结束 = 本会话的跨会话窗口全部终结；残留的开放窗口（丢失终态
    // 事件/回合被中止）会按 now 外推，永久压制同根其它会话的归因。
    this.clearWriteIntents(sessionId);
    if (pending) {
      this.pendingTurns.delete(sessionId);
      const after = await this.shadow.snapshot(root);
      // 快照失败 = 窗口情况未知，attributed 保持 null；下面不再做无证据兜底。
      if (after) {
        attributed = new Set();
        if (after !== pending.hash) {
          const changed = await this.shadow.diffNames(root, pending.hash, after);
          const shellNamed = pending.shellNamed ?? new Set<string>();
          // 单遍候选集（C5：changedInFileToolWindow 的 statSync 每文件只跑一次）：
          // 事件直报 / 非版本库元数据 / 有写文件资格 / 落在工具窗口内 /
          // 无跨会话窗口覆盖 / 本回合窗口内无并发认领。这是两条轨共同的候选面。
          const candidate: string[] = [];
          // 被别会话 shell 窗口覆盖的文件不能归自己，但也**不能直接丢弃**——
          // 共享 cwd 的并行写入（如 Builder 写、Auditor 窗口开）会因此从审计
          // 口径彻底消失。它们降级进 E4 疑似轨（只供 auditList 宽召回）。
          const windowSuppressed: string[] = [];
          for (const rel of changed) {
            if (pending.files.has(rel)) {
              candidate.push(rel); // 事件直报：铁证归自己
              continue;
            }
            if (this.isRepoBookkeepingFile(rel)) continue; // 外部 git/编辑器常写的版本库元数据不猜归因
            if (!allowUnattributed) continue; // 纯只读回合：并发 diff 不归本会话
            const times = this.changedInFileToolWindow(root, rel, fileToolWindows);
            if (!times) continue; // 外部并发写入 / 工具窗口外不认领
            if (this.windowOfOther(sessionId, root, times.mtimeMs)) {
              windowSuppressed.push(rel);
              continue;
            }
            if (this.claimedByOther(sessionId, root, rel, pending.ts)) continue; // 本回合窗口内有人认领
            candidate.push(rel);
          }
          // 三路分账（精度优先）：
          //  - E2 = pending.files（编辑事件直报）；
          //  - E3 = 工具窗口内 + shell 具名路径（noteShellPaths）；
          //  - E4 = 其余候选（含被别会话台账持有 ledgeredByOther 的）。
          //    E4 只进 suspectTurns（审计宽召回），绝不进 mine/turns/touched。
          const mine: string[] = [];
          const suspects: string[] = [...windowSuppressed];
          const tiers = new Map<string, EvidenceLevel>();
          for (const rel of candidate) {
            if (pending.files.has(rel)) {
              mine.push(rel);
              tiers.set(rel, 'E2');
            } else if (!this.ledgeredByOther(sessionId, root, rel) && shellNamed.has(rel)) {
              mine.push(rel);
              tiers.set(rel, 'E3');
            } else {
              suspects.push(rel);
            }
          }
          for (const rel of mine) attributed.add(rel);
          // 审计轨（旧字段）：仍记录被别会话台账持有否决的候选，保持既有台账/
          // 持久化语义；审计口径合并 auditTurns + suspectTurns 去重读取。
          const auditOnly = suspects.filter((rel) => this.ledgeredByOther(sessionId, root, rel));
          if (auditOnly.length > 0) {
            s.auditTurns.push({ files: auditOnly, ts: Date.now() });
            if (s.auditTurns.length > MAX_TURNS) s.auditTurns.splice(0, s.auditTurns.length - MAX_TURNS);
            dirty = true;
          }
          // 疑似轨：跨回合按 rel 去重（审计只关心「见过」），独立上限。
          if (suspects.length > 0) {
            const seen = new Set<string>();
            for (const t of s.suspectTurns) for (const rel of t.files) seen.add(rel);
            const fresh = suspects.filter((rel) => !seen.has(rel));
            if (fresh.length > 0) {
              s.suspectTurns.push({ files: fresh, ts: Date.now() });
              if (s.suspectTurns.length > MAX_TURNS) s.suspectTurns.splice(0, s.suspectTurns.length - MAX_TURNS);
              dirty = true;
            }
          }
          if (mine.length > 0) {
            const eventFiles = mine.filter((rel) => pending.files.has(rel));
            const stats = await this.turnStats(root, pending.hash, after, mine, tiers);
            s.turns.push({ before: pending.hash, after, files: mine, eventFiles, ts: Date.now(), stats });
            if (s.turns.length > MAX_TURNS) s.turns.splice(0, s.turns.length - MAX_TURNS);
            for (const rel of mine) {
              const abs = join(root, rel);
              s.evidence.set(abs, tiers.get(rel) ?? 'E3');
              const afterHash = stats[rel]?.afterHash ?? null;
              if (afterHash) s.lastWriteHash.set(abs, afterHash);
              else s.lastWriteHash.delete(abs);
            }
            // 新回合已落账：索引必须重建，末尾 prune 的 turnsFor 才能看到它。
            this.markLedgerDirty();
            dirty = true;
          }
        }
      }
    }
    if (!s.baselineHash) {
      if (dirty) this.persist(sessionId); // 回合归因已落账也要持久化（基线缺失不丢）
      return;
    }
    // ok=false（ensure 失败 / 基线悬空 / git 抖动）时 stat 是**不可信空表**，
    // 只能用于「有差异就补」的可见性方向；修剪（把缺席当「已还原」）必须停手。
    const { ok: statOk, changes: stat } = await this.shadow.diffStatChecked(root, s.baselineHash);
    // ① 回合归因补 touched：shell 具名路径（E3）没有 fileChange 事件，这是它们
    //    进变更清单的唯一路径（事件直报的早在 noteEdit 就位，has 判断跳过）。
    if (attributed) {
      for (const rel of attributed) {
        const abs = join(root, rel);
        const acc = s.accepted.get(abs);
        const st = stat.get(rel);
        // 已接受且统计未变化 = 仍是同一份已接受改动，不要重新变成待接受。
        if (acc && st && acc.status === st.status && acc.adds === st.adds && acc.dels === st.dels) continue;
        if (!s.touched.has(abs)) {
          s.touched.set(abs, Date.now());
          dirty = true;
        }
      }
    } else {
      // ② 无回合数据（重启丢失 pending）时不再做全基线兜底归因——没有工具起止
      //    窗口可校验，无法区分「本会话 shell 写入」与外部并发写入；宁可不归因，
      //    也不错挂。fileChange 直报路径（noteEdit）仍会照常进清单。
    }
    // ③ 修剪永久 touched 假阳性：本次编辑后被还原到基线、且没有任何回合/
    //    接受/不可见证据的路径不再常驻变更清单（旧实现只在 noteEdit 增键）。
    //    statOk=false 时不做任何修剪 —— 空表可能只是 git 抖动，把合法变更
    //    （含回合外 noteEdit 直报、after 快照失败未落账的 E2 文件）永久清账
    //    后 git 恢复也不会回来。
    if (statOk) {
      for (const abs of [...s.touched.keys()]) {
        const rel = this.relOf(root, abs);
        if (stat.has(rel)) continue; // 仍与基线有差异
        if (s.accepted.has(abs)) continue; // 已接受行继续展示
        if (this.turnsFor(root, rel).length > 0) continue; // 有回合归因（可能待回退）
        if (this.isGitInvisible(root, abs)) continue; // 影子 git 不可见：无 stat 是常态
        s.touched.delete(abs);
        s.evidence.delete(abs);
        s.lastWriteHash.delete(abs);
        dirty = true;
      }
    }
    if (dirty) this.persist(sessionId);
  }

  /** 回合统计（冻结「本回合」口径）：raw 给状态/afterHash，numstat 给增删；
   *  安全语言再跑一次 `-w` 得到「纯格式」近似（不安全语言省略 fmt 字段）。
   *  git 失败时各 map 为空 → 统计归零，但 afterHash=null 会如实反映「不可知」。
   *
   *  ⚠ `git diff -w --numstat` 对**语义无变化**的文件是**整条省略**（不是输出
   *  `0 0`）：纯空白/缩进改动因此不在 sem 里。把「缺席」当 0 必须带前提 ——
   *  调用方必须知道 `-w` 那次 diff **成功**了；非 `-w` 调用成功只证明 git 能用，
   *  不能替 `-w` 调用作证（-w 自己 spawn 抖动/失败时同样返回空表）。因此两次
   *  numstat 都走 *Checked 形态，只有 `numOk && semOk` 才允许把缺席读成纯格式。
   */
  private async turnStats(
    root: string,
    before: string,
    after: string,
    files: string[],
    tiers: Map<string, EvidenceLevel>,
  ): Promise<Record<string, TurnFileStat>> {
    const raw = await this.shadow.diffRawBetween(root, before, after, files);
    // --ignore-cr-at-eol：与 diffStat/diffStatDetailed 同一 EOL 口径 —— 否则
    // autocrlf/外部工具的整文件行尾翻转会被冻结进回合统计（每行都算增删）。
    const numChecked = await this.shadow.diffNumstatBetweenChecked(root, before, after, files, {
      ignoreCrAtEol: true,
    });
    const num = numChecked.changes;
    const numOk = numChecked.ok;
    const safe = files.filter((rel) => !UNSAFE_FORMAT_EXTENSIONS.has(extname(rel).toLowerCase()));
    const semChecked =
      safe.length > 0
        ? await this.shadow.diffNumstatBetweenChecked(root, before, after, safe, {
            ignoreWhitespace: true,
            ignoreCrAtEol: true,
          })
        : { ok: true, changes: new Map<string, { adds: number; dels: number }>() };
    const sem = semChecked.changes;
    // 无安全语言文件时压根没跑 `-w`：absent 与成败无关（也不会进 fmt 分支）。
    const semOk = safe.length === 0 ? true : semChecked.ok;
    const safeSet = new Set(safe);
    const stats: Record<string, TurnFileStat> = {};
    for (const rel of files) {
      const n = num.get(rel);
      const adds = n?.adds ?? 0;
      const dels = n?.dels ?? 0;
      const r = raw.get(rel);
      const entry: TurnFileStat = {
        adds,
        dels,
        status: r?.status ?? 'modified',
        afterHash: r?.newHash ?? null,
        // raw diff 没有该条目（命令失败/无输出）= afterHash 不可知；有条目时
        // modified/added/deleted 的 newHash 都可信（deleted 时为 null）。
        afterHashKnown: raw.has(rel),
        tier: tiers.get(rel) ?? 'E3',
      };
      const s = sem.get(rel);
      if (s) {
        entry.fmtAdds = Math.max(0, adds - s.adds);
        entry.fmtDels = Math.max(0, dels - s.dels);
        entry.fmtOnly = adds + dels > 0 && s.adds === 0 && s.dels === 0;
      } else if (numOk && semOk && safeSet.has(rel)) {
        // 安全语言 + **两次 numstat 都成功** + `-w` 省略 = 语义变更 0（纯格式）。
        // 只有成功的 `-w` 调用才允许把「缺席」解释成纯格式；调用失败时 sem 是
        // 不可信空表，此处必须保持 fmt 缺省，绝不臆造「全是格式」。
        entry.fmtAdds = adds;
        entry.fmtDels = dels;
        entry.fmtOnly = adds + dels > 0;
      }
      stats[rel] = entry;
    }
    return stats;
  }

  /** diffStat 单飞 + 5s TTL：多端/轮询重复调用只跑一次整仓 add+diff。
   *  paths 给定时按路径限定（缓存键含路径集合，与整树口径分开）—— 见 shadowGit.diffStat。 */
  private diffStatShared(root: string, hash: string, paths?: readonly string[]): Promise<Map<string, DiffEntry>> {
    // 契约：paths 未传**或为空数组** = 整树口径（见 shadowGit 的 diffStat 测试）。
    // 「空域 = 本根无物可比」不走这里 —— 调用方 list() 直接跳过，不把空数组透传进来，
    // 否则会为「零条目」白付一次整树扫描（线上曾观测到零条目却耗时 10.6s）。
    const scoped = !!paths && paths.length > 0;
    const key = scoped ? root + '|' + hash + '|' + paths!.join('\u0000') : root + '|' + hash;
    const hit = this.diffStatCache.get(key);
    if (hit && Date.now() - hit.at < 5_000) return Promise.resolve(hit.value);
    const run = this.diffStatInflight.get(key);
    if (run) return run;
    const p = this.shadow.diffStat(root, hash, scoped ? paths : undefined).then((value) => {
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
  ): Promise<Map<string, DiffEntry>> {
    if (scope !== undefined && scope.length === 0) return Promise.resolve(new Map<string, DiffEntry>());
    return this.diffStatShared(root, hash, scope);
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
      .diffStatDetailed(root, hash, scoped ? paths : undefined)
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
    const needsDetailed = s.touched.size > 0 && this.hasTurnStats(root, sessionId, s.touched.keys());
    let stat: Map<string, DetailedDiffEntry>;
    if (s.baselineHash && s.touched.size > 0) {
      if (scope !== undefined && scope.length === 0) {
        stat = new Map<string, DetailedDiffEntry>();
      } else if (needsDetailed) {
        // 与 diffStat 同款 5s TTL + 单飞：桌面端与手机端轮询重复命中同一份
        // scoped add/raw/numstat，未缓存时每次都要付三次 git spawn。
        stat = await this.diffStatDetailedShared(root, s.baselineHash, scope);
      } else {
        const plain = await this.diffStatScoped(root, s.baselineHash, scope);
        stat = new Map([...plain].map(([rel, e]) => [rel, { ...e, oldHash: null, newHash: null }]));
      }
    } else {
      stat = new Map<string, DetailedDiffEntry>();
    }
    const index = this.pathIndexFor(root); // 建表一次，替代逐文件全表扫描
    const out: SessionChangeEntry[] = [];
    for (const abs of s.touched.keys()) {
      const rel = this.relOf(root, abs);
      const st = stat.get(rel);
      if (!st) {
        // 无差异（已回退 / 与基线一致）—— 但引擎直报且影子 git 不可见的文件
        // 永远落在这个分支，仍要进清单（否则面板对本对话的改动完全失明）。
        if (this.isGitInvisible(root, abs)) {
          out.push({ path: abs, name: basename(abs), adds: 0, dels: 0, status: 'modified', tracked: false, sessions: index.touched.get(rel)?.size ?? 0 });
        }
        continue;
      }
      if (this.isForeign(sessionId, root, rel)) continue; // 历史错挂的别会话文件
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
      const adds = turnStats.length > 0 ? turnStats.reduce((sum, x) => sum + x.adds, 0) : st.adds;
      const dels = turnStats.length > 0 ? turnStats.reduce((sum, x) => sum + x.dels, 0) : st.dels;
      const status = turnStats.length > 0 ? turnStats[0]!.status : st.status;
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
      ? await this.diffStatScoped(root, s.baselineHash, this.diffScopeFor(root, absPaths))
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

  /**
   * 把赛马 Builder 会话的变更台账挂到主对话（只记引用，不复制 touched/
   * turns）。主对话查询/接受/回退时按路径解析回 Builder 会话，保持单一
   * 事实来源；接受/回退后两边台账天然一致，不会出现「主对话已接受、
   * Builder 面板仍待接受」的双份账。幂等：重复挂接（重试/重启恢复）安全。
   */
  link(hostSessionId: string, builderSessionId: string, builderRoot: string): void {
    if (!hostSessionId || !builderSessionId || !builderRoot || hostSessionId === builderSessionId) return;
    this.ensureLoaded(hostSessionId);
    this.ensureLoaded(builderSessionId);
    const host = this.state(hostSessionId);
    if (host.linked.get(builderSessionId) === builderRoot) return;
    host.linked.set(builderSessionId, builderRoot);
    this.persist(hostSessionId);
  }

  /** 主对话口径的变更清单：本会话条目 + 已挂接 Builder 条目（按绝对路径去重）。
   *  合并策略与 resolveOwner 严格一致：待接受条目优先于已接受条目；双方
   *  同为待接受时保留主对话条目（主对话自己的归因永远优先展示）。 */
  async listMerged(sessionId: string, root: string): Promise<SessionChangeEntry[]> {
    const merged = new Map<string, SessionChangeEntry>();
    for (const e of await this.list(sessionId, root)) merged.set(changePathKey(e.path), e);
    const host = this.sessions.get(sessionId);
    if (!host) return [...merged.values()];
    for (const [sourceId, sourceRoot] of host.linked) {
      if (sourceId === sessionId || !sourceRoot) continue;
      for (const e of await this.list(sourceId, sourceRoot)) {
        const key = changePathKey(e.path);
        const prev = merged.get(key);
        if (!prev || (prev.status === 'accepted' && e.status !== 'accepted')) merged.set(key, e);
      }
    }
    return [...merged.values()];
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
      for (const p of r.reverted) if (!result.reverted.some((x) => changePathKey(x) === changePathKey(p))) result.reverted.push(p);
      for (const p of r.conflicts) if (!result.conflicts.some((x) => changePathKey(x) === changePathKey(p))) result.conflicts.push(p);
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
    const before = s.baselineHash ? await this.shadow.show(root, s.baselineHash, abs) : null;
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
    await this.awaitRebind(sessionId);
    this.clearDiffCaches(); // 变更已落盘：立刻可见，不吃 TTL 陈旧值
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    const result: SessionRevertResult = { reverted: [], conflicts: [] };
    // 回退 hash 闸门：无回合归因的整文件恢复前，若台账记过该文件的回合末
    // blob hash，且现态已被回合外改动（hash 漂移），整恢复会抹掉别人的改动 →
    // 拒动并给出原因（UI 可提示「文件已被外部修改」）。
    const blocked: NonNullable<SessionRevertResult['blocked']> = {};
    if (!s.baselineHash) return result;
    // 入参路径可能是正斜杠/相对形态（renderer/远端投影），统一成台账键，
    // 否则 `s.touched.delete(abs)` 摘不掉账、同一文件下次回退又冒出来。
    const targets = (path ? [path] : [...s.touched.keys()]).map((p) => this.canonicalAbs(root, p));
    if (targets.length === 0) return result;
    // 反悔快照（undo-the-undo）：动手改盘前先拍全 tree hash，实际还原完成后
    // 连同还原文档清单落台账（空回退不覆盖旧槽，见方法尾）。
    const safety = await this.shadow.snapshot(root);
    const safetyTs = Date.now();
    // 循环内会就地改台账（dropTurnFiles 摘回合文件），索引随之作废 —— 但重建
    // 是 O(台账规模)，放进循环就是新的 O(N²)。故开头取一份快照视图，循环里只
    // 读它；本函数结束时的 persist 会把索引置脏，下一次查询自然重建。
    const revertIndex = this.pathIndexFor(root);
    const touchedIndex = revertIndex.touched;
    const ownerTurns = new Map<string, TurnRecord[]>();
    for (const [rel, list] of revertIndex.turns) {
      const mine = list.filter((t) => t.sid === sessionId).map((t) => t.turn);
      if (mine.length) ownerTurns.set(rel, mine);
    }
    for (const abs of targets) {
      // 影子 git 不可见（嵌套仓库/会话目录之外）的文件硬跳过：revertFile 会把它
      // 当「快照里没有的新建文件」误删 —— 不进 reverted 也不进 conflicts。
      if (this.isGitInvisible(root, abs)) {
        log.info('changes', 'revert skipped: git-invisible path', { sessionId, path: abs });
        continue;
      }
      const rel = this.relOf(root, abs);
      const shared = (touchedIndex.get(rel)?.size ?? 0) > 1;
      const turns = ownerTurns.get(rel) ?? [];
      let done = false;
      if (!force && turns.length > 0) {
        // 回退守卫：全部回合均为兜底归因（无事件直报铁证）且别会话台账已持有
        // → 很可能是工具窗口误挂的别会话/外部改动，拒动进 conflicts（force 除
        // 外）。合并只能撤销本会话回合窗口内的 changeset，而误挂文件的窗口
        // changeset 恰是别人的工作，不能合并了事。
        const eventful = turns.some((t) => t.eventFiles?.includes(rel));
        if (!eventful && this.ledgeredByOther(sessionId, root, rel, revertIndex)) {
          log.info('changes', 'revert refused: fallback-only attribution held by other session', { sessionId, path: abs });
          result.conflicts.push(abs);
          continue;
        }
        const merged = await this.mergeTurnsOut(root, abs, s.baselineHash, turns);
        if (merged.kind === 'noop') {
          done = true; // 本会话改动已无净残留（如已被他人还原），只摘账
        } else if (merged.kind === 'delete') {
          try {
            rmSync(abs, { force: true });
            done = true;
          } catch {
            /* ignore */
          }
        } else if (merged.kind === 'write') {
          try {
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, merged.content, 'utf8');
            done = true;
          } catch (err) {
            log.warn('changes', 'scoped revert write failed', { sessionId, path: abs }, err);
          }
        }
        // conflict = 回合 changeset 与现状在相同位置分叉（位置交叉）→ 一律跳过
        // 进 conflicts 等用户 force；不再对单会话文件兜底整文件恢复：「单会话」
        // 不排除外部编辑器/手改，整恢复会把回合窗口外的内容一起抹掉。
      } else if (force || !shared) {
        // hash 闸门（force 除外）：台账记过「回合落账时的 blob hash」而现态
        // 已不同 = 回合外有人改过这份文件；无回合归因的整文件恢复会把这些
        // 外部改动一起抹掉。宁可不回退，也不毁别人的工作。
        if (!force && s.lastWriteHash.has(abs)) {
          const recorded = s.lastWriteHash.get(abs);
          const current = await this.shadow.diffStatDetailed(root, s.baselineHash, [normRel(root, abs)]);
          const entry = current.get(normRel(root, abs));
          // sameBlobHash：存量台账可能存的是旧版缩写 hash（见 shadowGit 注释）。
          if (entry && recorded !== undefined && !sameBlobHash(entry.newHash, recorded)) {
            log.info('changes', 'revert blocked: file changed after ledger claim', { sessionId, path: abs });
            result.conflicts.push(abs);
            blocked[abs] = 'external-after-claim';
            continue;
          }
        }
        // 只在磁盘真动了才算回退成功：快照缺失/命令异常时 revertFile 返回 false，
        // 此时不得记进 reverted（否则「没回退却报成功」并把文件从台账摘掉）。
        if (await this.shadow.revertFile(root, s.baselineHash, abs)) done = true;
      }
      if (!done) {
        result.conflicts.push(abs);
        continue;
      }
      result.reverted.push(abs);
      s.touched.delete(abs);
      s.accepted.delete(abs);
      this.dropTurnFiles(s, rel);
    }
    // 反悔快照落台账：只记本次实际还原的文件（供「撤销回退」恢复）；空回退不覆盖旧槽。
    if (safety && result.reverted.length > 0) s.lastUndoSafety = { hash: safety, ts: safetyTs, files: [...result.reverted] };
    if (Object.keys(blocked).length > 0) result.blocked = blocked;
    log.info('changes', 'revert applied', { sessionId, force, scoped: !force, reverted: result.reverted.length, conflicts: result.conflicts.length, blocked: Object.keys(blocked).length });
    this.persist(sessionId);
    return result;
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
    opts?: { signal?: AbortSignal; isMessageAlive?: () => boolean },
  ): Promise<void> {
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const hash = await this.shadow.snapshot(root);
    if (!hash) return;
    if (opts?.signal?.aborted) return;
    if (opts?.isMessageAlive && !opts.isMessageAlive()) return;
    const s = this.state(sessionId);
    s.marks.push({ messageId, hash, ts: Date.now() });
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
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    const mark = s.marks.find((m) => m.messageId === messageId);
    if (!mark) return null;
    const { targets, unattributed } = await this.undoSet(s, sessionId, root, mark);
    const index = this.pathIndexFor(root);
    const files: SessionChangeEntry[] = [];
    for (const [rel, st] of targets) {
      const abs = join(root, rel);
      files.push({ path: abs, name: basename(abs), adds: st.adds, dels: st.dels, status: st.status, sessions: index.touched.get(rel)?.size ?? 0 });
    }
    return { files, unattributed };
  }

  /** 执行回退：还原回退集内的文件，并丢弃该时点及之后的 marks/turns。
   *  回退集在执行时**重新计算** —— TOCTOU 硬约束：禁止缓存/复用 undoPreview
   *  的结果，预览→点击确认之间磁盘与台账可能已再变。
   *  处置方式按 undoSet 计划：有回合归因的文件走逐回合三方合并（只撤销 mark
   *  之后本会话回合的 changeset，保留他人/外部在不同位置的后续编辑；位置
   *  交叉冲突 → 跳过不动，宁留不毁）；无回合归因的文件整文件还原到 mark
   *  快照（不在快照 = 删除）。 */
  async undoRevert(sessionId: string, root: string, messageId: string): Promise<SessionRevertResult> {
    // 换根在途时必须先等快照：否则会对着即将被 clearState 抹掉的旧台账
    // 静默 no-op（mark 找不到）或把写盘结果落进注定作废的状态。
    await this.awaitRebind(sessionId);
    this.clearDiffCaches(); // 本方法会改写磁盘：立刻失效，不吃 TTL 陈旧值
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    // 与 revert() 同形的阻断表（当前该路径的 hash 闸门只做跳过、不落具体原因，
    // 保留返回值位以便调用方统一消费）。
    const blocked: NonNullable<SessionRevertResult['blocked']> = {};
    const mark = s.marks.find((m) => m.messageId === messageId);
    if (!mark) return { reverted: [], conflicts: [] };
    const { targets, merges, unattributed } = await this.undoSet(s, sessionId, root, mark); // 重算，勿复用预览（见上）
    // 反悔快照（undo-the-undo）：动手改盘前先拍全树快照，hash 留台账 + 日志。
    // 回退会丢弃 ts ≥ mark.ts 的 marks，被还原文件的「回退前内容」自此失去
    // 可查询引用 —— 误确认后的手动恢复路径见模块头注释。
    const safety = await this.shadow.snapshot(root);
    const safetyTs = Date.now();
    if (safety) {
      log.info('changes', 'undo safety snapshot', { sessionId, hash: safety.slice(0, 12) });
    }
    const reverted = new Set<string>();
    const conflicts: string[] = [];
    let mergeConflicts = 0;
    for (const rel of targets.keys()) {
      const abs = join(root, rel);
      const turns = merges.get(rel);
      if (!turns) {
        // 同上：只有真动了才计入 reverted（该集合会写进「撤销回退」的安全槽）。
        if (await this.shadow.revertFile(root, mark.hash, abs)) reverted.add(rel);
        continue;
      }
      const merged = await this.mergeTurnsOut(root, abs, mark.hash, turns);
      if (merged.kind === 'conflict') {
        mergeConflicts++;
        conflicts.push(abs);
        log.warn('changes', 'undo merge conflict, file left untouched', { sessionId, path: abs });
        continue;
      }
      if (merged.kind === 'delete') {
        try {
          rmSync(abs, { force: true });
        } catch {
          /* ignore */
        }
      } else if (merged.kind === 'write') {
        try {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, merged.content, 'utf8');
        } catch (err) {
          log.warn('changes', 'undo scoped write failed', { sessionId, path: abs }, err);
          continue;
        }
      }
      // noop = 本会话改动已无净残留，无需动手但照常摘账
      reverted.add(rel);
    }
    // 反悔快照落台账：只记本次实际还原的文件（供「撤销回退」恢复）；空回退不覆盖旧槽。
    if (safety && reverted.size > 0) s.lastUndoSafety = { hash: safety, ts: safetyTs, files: [...reverted].map((rel) => join(root, rel)) };
    // accepted 精确清理：只删被实际还原文件的记录（mark 之前已 accepted 的
    // 改动本就在快照里，不受影响），不再全清。
    for (const abs of [...s.accepted.keys()]) {
      if (reverted.has(normRel(root, abs))) s.accepted.delete(abs);
    }
    // 该提问及其后的消息已被移除 — 对应还原点/回合归因一并作废。
    s.marks = s.marks.filter((m) => m.ts < mark.ts);
    s.turns = s.turns.filter((t) => t.ts < mark.ts);
    log.info('changes', 'undo revert applied', { sessionId, reverted: reverted.size, mergeConflicts, skipped: unattributed });
    this.persist(sessionId);
    const result: SessionRevertResult = { reverted: [...reverted].map((rel) => join(root, rel)), conflicts };
    if (Object.keys(blocked).length > 0) result.blocked = blocked;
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
   *  接受）。单槽消费：成功后清空反悔快照。注意是整文件覆盖式恢复——回退之后
   *  对该文件的新编辑会被回退前内容顶替（UI 二次确认文案需言明）。恢复后的
   *  文件回合归因不重建，再次回退走「无回合记录」路径。 */
  async undoLastRevert(sessionId: string, root: string): Promise<string[]> {
    await this.awaitRebind(sessionId);
    this.clearDiffCaches(); // 本方法会改写磁盘：立刻失效，不吃 TTL 陈旧值
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    const safety = s.lastUndoSafety;
    if (!safety?.files?.length) return [];
    const restored: string[] = [];
    for (const abs of safety.files) {
      // 影子 git 不可见路径硬跳过（同 revert 的保护）。
      if (this.isGitInvisible(root, abs)) continue;
      // 只有真还原了才计入 restored（返回值会驱动 UI 刷新与台账）。
      if (!(await this.shadow.revertFile(root, safety.hash, abs))) continue;
      restored.push(abs);
      s.touched.set(abs, Date.now());
    }
    // 反悔槽位消费语义不变（一次性）：即便一个都没还原成功也清掉 —— 否则同一份
    // 失效快照会被反复重试。上面已如实过滤 restored，UI 不会谎报。
    s.lastUndoSafety = undefined;
    log.info('changes', 'undo-last-revert applied', { sessionId, restored: restored.length });
    this.persist(sessionId);
    return restored;
  }

  /** 接受（保留改动、标记已接受，不动磁盘）；path 省略 = 全部。 */
  async accept(sessionId: string, root: string, path?: string): Promise<void> {
    await this.awaitRebind(sessionId);
    this.clearDiffCaches(); // 变更已落盘：立刻可见，不吃 TTL 陈旧值
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    if (!s.baselineHash) return;
    const stat = await this.shadow.diffStat(root, s.baselineHash);
    // 入参路径统一成台账键（renderer/远端可能给正斜杠/相对形态），否则
    // `s.touched.has(abs)` 静默 miss、接受不生效。
    const targets = (path ? [path] : [...s.touched.keys()]).map((p) => this.canonicalAbs(root, p));
    for (const abs of targets) {
      if (!s.touched.has(abs)) continue;
      const rel = normRel(root, abs);
      const st = stat.get(rel);
      s.touched.delete(abs);
      // 已接受 = 确认保留 —— 摘掉此前的回合归因，避免下次回退把已接受的
      // 旧回合再撤销一遍（此后再被编辑会产生新的回合记录）。
      this.dropTurnFiles(s, rel);
      if (!st) {
        // 影子 git 不可见（嵌套仓库/目录外）：接受仍要留痕为已接受，
        // 否则条目凭空消失、用户无法确认「这条改动已知晓」。
        if (this.isGitInvisible(root, abs)) {
          s.accepted.set(abs, { path: abs, name: basename(abs), status: 'modified', adds: 0, dels: 0, ts: Date.now() });
        }
        continue; // 已回退/与基线一致，不生成已接受记录
      }
      s.accepted.set(abs, { path: abs, name: basename(abs), status: st.status, adds: st.adds, dels: st.dels, ts: Date.now() });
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
    // 窗口登记与根记忆属于该会话：不清会让丢失终态的开放窗口按 now 外推，
    // 永久压制同根其它会话的归因（map 也随会话删除无界滞留）。
    this.clearWriteIntents(sessionId);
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
        const hash = await this.shadow.snapshot(root);
        if (!hash) return;
        // 快照期间会话被删除 → 不重建孤儿台账。
        if (this.deleted.has(sessionId)) return;
        const s = this.state(sessionId);
        s.baselineHash = hash;
        this.pendingTurns.set(sessionId, { hash, ts: Date.now(), files: new Set(), allowUnattributed: false });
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

  /** 该会话台账引用的全部快照 tree hash —— 安全 gc 的保活集。 */
  keepHashes(sessionId: string): string[] {
    this.ensureLoaded(sessionId);
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    const out: string[] = [];
    if (s.baselineHash) out.push(s.baselineHash);
    for (const m of s.marks) out.push(m.hash);
    for (const t of s.turns) out.push(t.before, t.after);
    if (s.lastUndoSafety) out.push(s.lastUndoSafety.hash);
    return out;
  }

  /** 最后一个同 root 会话删除后整仓销毁（引用计数判定在调用方）。 */
  async destroyRoot(root: string): Promise<void> {
    await this.shadow.destroy(root);
    log.info('changes', 'shadow repo destroyed (last session of root deleted)', { root });
  }

  /** 孤儿清扫：删除无任何活会话引用的影子仓库 + 各仓库陈旧 tmp_pack 垃圾。 */
  async sweepShadow(liveRoots: ReadonlySet<string>): Promise<{ removedRepos: number; removedTmpPacks: number; freedBytes: number }> {
    const liveNames = new Set<string>();
    for (const root of liveRoots) if (root) liveNames.add(ShadowGit.repoNameFor(root));
    let removedRepos = 0;
    let removedTmpPacks = 0;
    let freedBytes = 0;
    for (const name of await this.shadow.listRepos()) {
      if (liveNames.has(name)) {
        const t = await this.shadow.cleanStaleTmpPacks(name);
        removedTmpPacks += t.removed;
        freedBytes += t.freedBytes;
      } else {
        freedBytes += await this.shadow.destroyRepo(name);
        removedRepos++;
      }
    }
    if (removedRepos > 0 || removedTmpPacks > 0) {
      log.info('changes', 'shadow repo sweep done', { removedRepos, removedTmpPacks, freedBytes });
    }
    return { removedRepos, removedTmpPacks, freedBytes };
  }

  /** 安全 gc（refs 投影 + gc --prune=now；详见 ShadowGit.gc）。 */
  async gcShadow(root: string, keepSessionIds: string[]): Promise<{ beforeBytes: number; afterBytes: number } | null> {
    const hashes: string[] = [];
    for (const id of keepSessionIds) hashes.push(...this.keepHashes(id));
    return this.shadow.gc(root, hashes);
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

  /**
   * 三方合并逐回合撤销本会话改动（倒序：current=磁盘现状，base=回合后，
   * other=回合前，base→other 即「撤销该回合」）。返回 noop/write/delete 之一；
   * conflict = 合并冲突或二进制（未写盘），调用方按共编与否决定兜底或跳过。
   */
  private async mergeTurnsOut(root: string, abs: string, baselineHash: string, turns: TurnRecord[]): Promise<ScopedMerge> {
    const original = existsSync(abs) ? safeRead(abs) : null;
    let current = original ?? '';
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i]!;
      const base = await this.shadow.show(root, t.after, abs);
      const other = await this.shadow.show(root, t.before, abs);
      if (base === null && other === null) continue; // 快照两边都不存在此文件
      if (isBinaryish(current) || (base !== null && isBinaryish(base)) || (other !== null && isBinaryish(other))) {
        return { kind: 'conflict' }; // 二进制不可文本合并
      }
      const merged = await this.shadow.merge3(current, base ?? '', other ?? '');
      if (merged.conflicts > 0) return { kind: 'conflict' };
      current = merged.content;
    }
    if (original !== null && current === original) return { kind: 'noop' };
    // 撤销后内容为空且基线本就不存在 = 本会话的新建被撤空 → 删除文件。
    if (current === '' && (await this.shadow.show(root, baselineHash, abs)) === null) return { kind: 'delete' };
    return { kind: 'write', content: current };
  }

  /** 错挂判定：本会话回合台账从未归属过、且已被其他会话回合认领的文件。
   *  旧版基线扫描不问归属全盘挂账，共享 cwd 下会把别会话的文件挂进本对话
   *  （变更清单/回退预览里冒出本对话没动过的文件）—— 展示与回退时剔除。 */
  private isForeign(sessionId: string, root: string, rel: string): boolean {
    if (this.turnsFor(root, rel).some((t) => t.sid === sessionId)) return false;
    return this.claimedByOther(sessionId, root, rel, 0);
  }

  /** 引擎直报但影子 git 不可见判定：路径位于嵌套 git 仓库内（`git add -A` 只记
   *  gitlink 不下钻，diffStat 永远不含其内文件）或会话目录之外 —— 从 dirname(abs)
   *  逐级向上走到 root（**不含 root 本身**：root 自己的 .git 与影子仓库互不干扰，
   *  算进去会把正常文件全部误判），任一级存在 .git 条目（目录或文件，子模块/
   *  worktree 是文件）即 true。结果按目录缓存（实例级，不持久化）。 */
  private isGitInvisible(root: string, abs: string): boolean {
    const rootKey = dirKey(root);
    let dir = dirname(abs);
    for (;;) {
      const key = dirKey(dir);
      if (key === rootKey) return false; // 到 root（不含）：停止
      const cached = this.gitInvisibleCache.get(key);
      const hit = cached ?? existsSync(join(dir, '.git'));
      if (cached === undefined) this.gitInvisibleCache.set(key, hit);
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

  /** 文件 mtime 或 ctime 是否落在任一可写文件工具执行窗口内（含容差）。
   *  命中返回该文件的两种时间（供跨会话窗口否决复用同一次 stat）；文件已不
   *  存在（删除类 diff）拿不到时间证据 → null，不归因，宁缺毋滥。 */
  private changedInFileToolWindow(
    root: string,
    rel: string,
    windows: Array<{ start: number; end: number }>,
  ): { mtimeMs: number; ctimeMs: number } | null {
    if (windows.length === 0) return null;
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(join(root, rel));
    } catch {
      return null;
    }
    // mtime 与 ctime 任一落入窗口即视为「本回合工具窗口内被写」：某些编辑器
    // /工具只推进其中一个（保留 mtime 的原地改写、或 chmod/rename 抬 ctime）。
    const inWindow = (t: number): boolean =>
      windows.some((w) => t >= w.start - FILE_TOOL_WINDOW_PAD_MS && t <= w.end + FILE_TOOL_WINDOW_PAD_MS);
    if (!inWindow(st.mtimeMs) && !inWindow(st.ctimeMs)) return null;
    return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  }

  /** 同根、别的会话的 shell 写窗口是否覆盖该文件时间 → 不认领（并行会话的
   *  shell 写入不能被对端窗口误挂）。end=null 的在途窗口按当前时刻外推。 */
  private windowOfOther(sessionId: string, root: string, fileMtimeMs: number): boolean {
    const rootKey = dirKey(root);
    const now = Date.now();
    for (const intent of this.writeIntents.values()) {
      if (intent.sessionId === sessionId || intent.rootKey !== rootKey) continue;
      const end = intent.end ?? now;
      if (
        fileMtimeMs >= intent.start - FILE_TOOL_WINDOW_PAD_MS &&
        fileMtimeMs <= end + FILE_TOOL_WINDOW_PAD_MS
      ) {
        return true;
      }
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

  /**
   * 回退集 = diffStat(root, mark.hash) ∩（touched ∪ accepted）—— undoPreview
   * 与 undoRevert 共用同一计算，口径与变更面板 list() 一致。
   * 路径统一规范化为相对 posix 再比较（touched 混有引擎上报的正斜杠绝对路径
   * 与 join(root, rel) 拼出的反斜杠路径，不规范化会在 Windows 上静默 miss）。
   * touched 追加 ts ≥ mark.ts（只认「该提问之后本会话动过」的文件，剔除 mark
   * 之前的历史编辑残留；ts=0 旧格式视为恒有效）；accepted 不参与 ts 比较
   * （无编辑时刻语义，且被接受的文件本就是本会话确认的变更），视为恒有效。
   * 每个目标文件的处置计划（merges）：mark 之后有回合归因 → 逐回合三方合并
   * （位置感知，保留他人不同位置编辑）；无回合归因 → 整文件还原到 mark 快照。
   * 跳过（计入 unattributed，不动盘）：纯兜底归因且别会话台账持有的文件
   * （同 revert() 守卫），以及无回合归因却被别会话持有的文件（整文件还原会
   * 抹掉他人内容）。
   */
  private async undoSet(
    s: SessionState,
    sessionId: string,
    root: string,
    mark: PromptMark,
  ): Promise<{ targets: Map<string, DiffEntry>; merges: Map<string, TurnRecord[]>; unattributed: number }> {
    const eligible = new Set<string>();
    for (const [abs, ts] of s.touched) {
      if (ts !== 0 && ts < mark.ts) continue;
      const rel = this.relOf(root, abs);
      if (this.isForeign(sessionId, root, rel)) continue; // 历史错挂的别会话文件不参与回退
      eligible.add(rel);
    }
    for (const abs of s.accepted.keys()) eligible.add(this.relOf(root, abs));
    const stat = await this.shadow.diffStat(root, mark.hash);
    const targets = new Map<string, DiffEntry>();
    const merges = new Map<string, TurnRecord[]>();
    for (const [rel, st] of stat) {
      if (!eligible.has(rel)) continue;
      const turns = this.turnsFor(root, rel)
        .filter((t) => t.sid === sessionId && t.ts >= mark.ts)
        .map((t) => t.turn);
      if (turns.length > 0) {
        // 与 revert() 同款守卫：纯兜底归因且别会话持有 → 不动。
        const eventful = this.turnsFor(root, rel).some((t) => t.sid === sessionId && t.ts >= mark.ts && t.eventful);
        if (!eventful && this.ledgeredByOther(sessionId, root, rel)) continue;
        merges.set(rel, turns);
      } else {
        if (this.ledgeredByOther(sessionId, root, rel)) {
          continue; // 无回合归因只能整文件还原，会抹掉别会话持有的内容 → 不动
        }
        // hash 闸门（与 revert 同口径，但撤销提问没有 force 逃生门）：无回合
        // 归因 = 整文件还原到 mark 快照，台账记过的回合末 hash 与现态不符时
        // 说明回合外有人改过，整恢复会抹掉外部内容 → 跳过（计入 unattributed）。
        const abs = join(root, rel);
        const recorded = s.lastWriteHash.get(abs);
        if (recorded !== undefined) {
          const current = await this.shadow.diffStatDetailed(root, mark.hash, [rel]);
          const entry = current.get(rel);
          // sameBlobHash：兼容存量台账里的缩写 hash（见 shadowGit 注释）。
          if (entry && !sameBlobHash(entry.newHash, recorded)) continue;
        }
      }
      targets.set(rel, st);
    }
    return { targets, merges, unattributed: stat.size - targets.size };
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
  private ensureCanonicalPaths(sessionId: string, root: string): void {
    if (this.canonicalRoots.get(sessionId) === root) return;
    this.canonicalRoots.set(sessionId, root);
    const s = this.sessions.get(sessionId);
    if (!s) return;
    let dirty = false;
    const migrate = (abs: string): string => {
      const canonical = this.canonicalAbs(root, abs);
      if (canonical === abs) return abs;
      dirty = true;
      return canonical;
    };
    if (s.touched.size > 0) {
      const next = new Map<string, number>();
      for (const [abs, ts] of s.touched) {
        const key = migrate(abs);
        const prev = next.get(key);
        next.set(key, prev === undefined ? ts : Math.max(prev, ts));
      }
      s.touched = next;
    }
    if (s.accepted.size > 0) {
      const next = new Map<string, AcceptedChange>();
      for (const [abs, acc] of s.accepted) {
        const key = migrate(abs);
        const prev = next.get(key);
        // 同一文件两形态并存时保留较新的接受记录（避免旧统计覆盖新统计）。
        next.set(key, prev && prev.ts > acc.ts ? prev : { ...acc, path: key });
      }
      s.accepted = next;
    }
    if (s.evidence.size > 0) {
      const next = new Map<string, EvidenceLevel>();
      for (const [abs, level] of s.evidence) next.set(migrate(abs), level);
      s.evidence = next;
    }
    if (s.lastWriteHash.size > 0) {
      const next = new Map<string, string>();
      for (const [abs, hash] of s.lastWriteHash) next.set(migrate(abs), hash);
      s.lastWriteHash = next;
    }
    if (s.lastUndoSafety?.files) {
      s.lastUndoSafety = { ...s.lastUndoSafety, files: s.lastUndoSafety.files.map(migrate) };
    }
    if (dirty) {
      this.markLedgerDirty();
      this.persist(sessionId);
    }
  }

  private ensureLoaded(sessionId: string): void {
    if (this.loaded.has(sessionId)) return;
    this.loaded.add(sessionId);
    try {
      const f = this.file(sessionId);
      if (!existsSync(f)) return;
      const raw = JSON.parse(readFileSync(f, 'utf8')) as {
        baselineHash?: unknown;
        touched?: unknown;
        accepted?: unknown;
        marks?: unknown;
        turns?: unknown;
        auditTurns?: unknown;
        suspectTurns?: unknown;
        evidence?: unknown;
        lastWriteHash?: unknown;
        lastUndoSafety?: unknown;
        fallbackEligible?: unknown;
        linked?: unknown;
      };
      // touched 双格式：旧 = string 数组（无编辑时刻 → ts=0 恒有效，undo 过滤
      // 退化为纯路径交集）；新 = { path: ts }。只读旧、不丢旧、不阻断。
      const touchedValid = Array.isArray(raw.touched) || (!!raw.touched && typeof raw.touched === 'object');
      // 主对话只有 linked 引用（Builder 变更尚未发生/全部已接受）时可能没有
      // touched 字段 —— 同样要加载，否则重启后挂接关系丢失。
      const linkedValid = !!raw.linked && typeof raw.linked === 'object' && !Array.isArray(raw.linked);
      if (raw && typeof raw === 'object' && (touchedValid || linkedValid)) {
        const marks = Array.isArray(raw.marks)
          ? raw.marks.filter(
              (m): m is PromptMark =>
                !!m && typeof m === 'object' && typeof (m as PromptMark).messageId === 'string' && typeof (m as PromptMark).hash === 'string' && typeof (m as PromptMark).ts === 'number',
            )
          : [];
        const turns = Array.isArray(raw.turns)
          ? raw.turns
              .filter((t): t is TurnRecord => {
                if (!t || typeof t !== 'object') return false;
                const r = t as TurnRecord;
                if (typeof r.before !== 'string' || typeof r.after !== 'string' || typeof r.ts !== 'number') return false;
                if (!Array.isArray(r.files) || !r.files.every((x) => typeof x === 'string')) return false;
                if (r.eventFiles !== undefined && (!Array.isArray(r.eventFiles) || !r.eventFiles.every((x) => typeof x === 'string'))) return false;
                return true;
              })
              // 新 stats 字段按项校验：坏项丢弃而不是整回合丢弃（旧台账无此字段）。
              .map((t): TurnRecord => {
                const stats = normalizeTurnStats((t as { stats?: unknown }).stats);
                const out: TurnRecord = { before: t.before, after: t.after, files: t.files, ts: t.ts };
                if (t.eventFiles) out.eventFiles = t.eventFiles;
                if (stats) out.stats = stats;
                return out;
              })
          : [];
        // 审计轨候选：旧台账无此字段（= 该特性上线前的历史数据）按空数组兜底
        // —— 审计摘要退化为旧口径（只列回退轨归属），不会误报也不会报错。
        const auditTurns = Array.isArray(raw.auditTurns)
          ? raw.auditTurns.filter((t): t is AuditTurnRecord => {
              if (!t || typeof t !== 'object') return false;
              const r = t as AuditTurnRecord;
              if (typeof r.ts !== 'number') return false;
              if (!Array.isArray(r.files) || !r.files.every((x) => typeof x === 'string')) return false;
              return true;
            })
          : [];
        // 疑似轨（E4）：旧台账无此字段 → 空数组（审计口径退化为旧行为）。
        const suspectTurns = Array.isArray(raw.suspectTurns)
          ? raw.suspectTurns.filter((t): t is AuditTurnRecord => {
              if (!t || typeof t !== 'object') return false;
              const r = t as AuditTurnRecord;
              if (typeof r.ts !== 'number') return false;
              if (!Array.isArray(r.files) || !r.files.every((x) => typeof x === 'string')) return false;
              return true;
            })
          : [];
        const evidence = new Map<string, EvidenceLevel>();
        if (raw.evidence && typeof raw.evidence === 'object' && !Array.isArray(raw.evidence)) {
          for (const [p, value] of Object.entries(raw.evidence as Record<string, unknown>)) {
            if (value === 'E1' || value === 'E2' || value === 'E3' || value === 'E4') evidence.set(p, value);
          }
        }
        const lastWriteHash = new Map<string, string>();
        if (raw.lastWriteHash && typeof raw.lastWriteHash === 'object' && !Array.isArray(raw.lastWriteHash)) {
          for (const [p, value] of Object.entries(raw.lastWriteHash as Record<string, unknown>)) {
            if (typeof value === 'string' && value) lastWriteHash.set(p, value);
          }
        }
        const accepted = new Map<string, AcceptedChange>();
        if (raw.accepted && typeof raw.accepted === 'object' && !Array.isArray(raw.accepted)) {
          for (const [path, value] of Object.entries(raw.accepted as Record<string, unknown>)) {
            const a = value as Partial<AcceptedChange> | null;
            if (
              a &&
              typeof a === 'object' &&
              typeof a.path === 'string' &&
              typeof a.name === 'string' &&
              (a.status === 'modified' || a.status === 'added' || a.status === 'deleted') &&
              typeof a.adds === 'number' &&
              typeof a.dels === 'number'
            ) {
              accepted.set(path, a as AcceptedChange);
            }
          }
        }
        const touched = new Map<string, number>();
        if (Array.isArray(raw.touched)) {
          for (const x of raw.touched) if (typeof x === 'string') touched.set(x, 0);
        } else if (raw.touched && typeof raw.touched === 'object') {
          for (const [p, ts] of Object.entries(raw.touched as Record<string, unknown>)) {
            if (typeof ts === 'number') touched.set(p, ts);
          }
        }
        const rawSafety = raw.lastUndoSafety as Partial<{ hash: unknown; ts: unknown; files: unknown }> | null;
        const lastUndoSafety =
          rawSafety && typeof rawSafety === 'object' && typeof rawSafety.hash === 'string' && typeof rawSafety.ts === 'number'
            ? {
                hash: rawSafety.hash,
                ts: rawSafety.ts,
                // files 缺省（旧台账）= 不可一键撤销，但快照本身仍在，手动恢复路径不受影响。
                ...(Array.isArray(rawSafety.files) && rawSafety.files.every((x) => typeof x === 'string')
                  ? { files: rawSafety.files as string[] }
                  : {}),
              }
            : undefined;
        const linked = new Map<string, string>();
        if (raw.linked && typeof raw.linked === 'object' && !Array.isArray(raw.linked)) {
          for (const [sourceId, sourceRoot] of Object.entries(raw.linked as Record<string, unknown>)) {
            if (sourceId && typeof sourceRoot === 'string' && sourceRoot) linked.set(sourceId, sourceRoot);
          }
        }
        this.sessions.set(sessionId, {
          baselineHash: typeof raw.baselineHash === 'string' ? raw.baselineHash : null,
          touched,
          accepted,
          marks,
          turns,
          auditTurns,
          suspectTurns,
          evidence,
          lastWriteHash,
          lastUndoSafety,
          fallbackEligible: typeof raw.fallbackEligible === 'boolean' ? raw.fallbackEligible : undefined,
          linked,
        });
        // 从磁盘装入的台账同样是「结构变化」——索引必须重建（否则首次查询会
        // 拿到装入前的空表）。
        this.markLedgerDirty();
      }
    } catch (err) {
      // 台账损坏 = 视作无记录，不阻断；但留痕（变更面板莫名变空时可溯源）。
      log.warn('changes', 'change ledger corrupted, treating as empty', { sessionId }, err);
    }
  }

  private persist(sessionId: string): void {
    // 台账结构写盘 = 索引必然过期（touched/accepted/turns 都可能刚变过）。
    // 这里是全部「结构已变」路径的公共出口（accept/revert/undo/scanTurnEnd/
    // noteEdit 新增键…），比逐个调用点补标记更不容易漏。
    this.markLedgerDirty();
    try {
      const s = this.sessions.get(sessionId);
      if (
        !s ||
        (!s.baselineHash &&
          s.touched.size === 0 &&
          s.accepted.size === 0 &&
          s.marks.length === 0 &&
          s.turns.length === 0 &&
          // 审计/疑似轨是独立证据（不属 touched/turns），不得因回退轨为空被清账。
          s.auditTurns.length === 0 &&
          s.suspectTurns.length === 0 &&
          s.linked.size === 0 &&
          s.fallbackEligible !== true)
      ) {
        rmSync(this.file(sessionId), { force: true });
        return;
      }
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(
        this.file(sessionId),
        JSON.stringify({
          baselineHash: s.baselineHash,
          touched: Object.fromEntries(s.touched),
          accepted: Object.fromEntries(s.accepted),
          marks: s.marks,
          turns: s.turns,
          auditTurns: s.auditTurns,
          suspectTurns: s.suspectTurns,
          evidence: Object.fromEntries(s.evidence),
          lastWriteHash: Object.fromEntries(s.lastWriteHash),
          lastUndoSafety: s.lastUndoSafety,
          fallbackEligible: s.fallbackEligible,
          linked: Object.fromEntries(s.linked),
        }),
        'utf8',
      );
    } catch (err) {
      log.error('changes', 'change ledger persist failed', { sessionId }, err);
    }
  }
}

/** blob hash 相等判定（null = 该侧不存在）。
 *
 *  为什么不能只做字符串全等：旧版 `git diff --raw` 未带 `--no-abbrev`，
 *  台账里可能存着 `core.abbrev` 缩写 hash，而缩写位宽会随对象数增长自动
 *  升位 —— 同一 blob 的新旧缩写长度不同，全等比较会恒不等（回退被永久
 *  误拦 / externalModified 恒 true）。存量台账因此退化为双向前缀匹配；
 *  缩写下限 7 字符（git 的最小值）防短串假相等。新落账一律 40 字符全量。 */
function sameBlobHash(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 7 && long.startsWith(short);
}

/** 绝对路径比较键：分隔符统一；Windows 大小写不敏感。 */
function changePathKey(p: string): string {
  const key = p.split('/').join('\\');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

/** 回合 stats 的载入校验：逐项丢弃坏条目（旧台账 / 手工损坏不阻断整回合）。 */
function normalizeTurnStats(value: unknown): Record<string, TurnFileStat> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, TurnFileStat> = {};
  for (const [rel, raw] of Object.entries(value as Record<string, unknown>)) {
    const e = raw as Partial<TurnFileStat> | null;
    if (!e || typeof e !== 'object') continue;
    if (typeof e.adds !== 'number' || typeof e.dels !== 'number') continue;
    if (e.status !== 'modified' && e.status !== 'added' && e.status !== 'deleted') continue;
    if (e.afterHash !== null && typeof e.afterHash !== 'string') continue;
    if (e.tier !== 'E1' && e.tier !== 'E2' && e.tier !== 'E3' && e.tier !== 'E4') continue;
    const stat: TurnFileStat = {
      adds: e.adds,
      dels: e.dels,
      status: e.status,
      afterHash: e.afterHash,
      tier: e.tier,
    };
    if (typeof e.afterHashKnown === 'boolean') stat.afterHashKnown = e.afterHashKnown;
    if (typeof e.fmtAdds === 'number') stat.fmtAdds = e.fmtAdds;
    if (typeof e.fmtDels === 'number') stat.fmtDels = e.fmtDels;
    if (typeof e.fmtOnly === 'boolean') stat.fmtOnly = e.fmtOnly;
    out[rel] = stat;
  }
  return out;
}

/** 绝对路径 → 相对 root 的 posix 形式。touched 里混有引擎上报的正斜杠绝对
 *  路径与 join(root, rel) 拼出的反斜杠路径，统一规范化后再比较（relative
 *  本身先归一两边分隔符）——不规范化在 Windows 上会静默 miss。 */
function normRel(root: string, abs: string): string {
  return relative(root, abs).split('\\').join('/');
}

/** 目录比较键：分隔符统一 + 小写化（Windows 大小写不敏感）——touched 里
 *  引擎上报的路径与 root 可能分隔符/盘符大小写不一，直接字符串比较会让
 *  isGitInvisible 的 root 终止条件静默失效。 */
function dirKey(p: string): string {
  return p.split('/').join('\\').toLowerCase();
}

function safeRead(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** 含 NUL 即视为二进制 —— 文本三方合并不适用（merge-file 会产出乱码）。 */
function isBinaryish(content: string): boolean {
  return content.includes('\0');
}
