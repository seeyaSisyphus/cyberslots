import type { ShadowRefusal } from '@shared/types';
import type { EditReceipt } from './fileMutationRisk';
import type { FileStatus } from './shadowGit';

export interface SessionIsolateChangeCheck {
  readonly shadowUnavailable: boolean;
  readonly shadowRefusal: ShadowRefusal | null;
  readonly ledgerUnavailable: boolean;
  /** 已结束待扫描的回合队列非空（或当前 pending 已标 closed）—— 任何模式都必拒 busy。 */
  readonly closedScanPending: boolean;
  /** 存在尚未 turn.ended 的在途回合（非 Plan 模式必拒 busy；Plan awaiting 下结合 openTurnUnverifiedWrite 判定）。 */
  readonly openTurnPending: boolean;
  /** 在途回合里已触发可写 shell / 不透明写 / 成功写文件工具 —— Plan awaiting 下也必须 fail-closed 拒绝。 */
  readonly openTurnUnverifiedWrite: boolean;
  /** 存在尚未 turn.ended 却因会话关闭被丢弃的脏在途回合 —— fail-closed 拒绝隔离派生。 */
  readonly unverifiedClosedTurn?: boolean;
  /** 多根会话切主目录或同工作区移动前曾记录过改动（或旧台账损坏） —— 多根零改动通道 fail-closed。 */
  readonly priorRootChangeRecorded?: boolean;
  /** 向后兼容聚合位：`closedScanPending || openTurnPending` */
  readonly inFlightScan: boolean;
  readonly hasBaseline: boolean;
  readonly missingBaselineAfterTurns: boolean;
  readonly changedCount: number;
  /** 本会话（含挂接子会话）记录到的变更文件规范绝对路径集合（供 git 已提交校验使用）。 */
  readonly changedAbsPaths?: readonly string[];
}

export interface SettledPathSummary {
  tier: EvidenceLevel;
  status: FileStatus;
  ts: number;
}

export interface SessionState {
  /** 基线快照 tree hash（首个回合开始时拍；null = 尚未拍到）。 */
  baselineHash: string | null;
  /** 基线快照时刻真实 Git 仓库的 HEAD sha（'' = 当时为空仓无 commit，undefined = 非 Git 仓或旧台账）。 */
  baselineGitHead?: string;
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
   *  不读它；只供 auditList 出赛马审计摘要。 */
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
  /** 最近一次已结算回合的归属摘要（独立于 MAX_TURNS 截断与删除态 afterHash 缺失，防超 200 回合删除文件自愈盲区）。 */
  settledPaths?: Map<string, SettledPathSummary>;
  /** 已知无影子基线的受保护文件（规范化绝对路径，如基线前已被 .gitignore 忽略的 E2 文件）：
   *  即使后续取消忽略或加否定规则，回退轨（revert / undoRevert / race）也绝不允许将其当作新建删除或按空基线合并。 */
  protectedUntracked: Set<string>;
  /** 已证实由本会话新建的文件（规范化绝对路径，仅凭写前磁盘确无此文件 / 新建 patch 回执 / 显式创建语义登记）：
   *  用于区分「新建时恰好在 .gitignore 中、后取消忽略」的明确新文件与「基线存在性不可知」的预存文件。 */
  confirmedCreated: Set<string>;
  /** `confirmedCreated` 对应的文件身份签名（防两次巡检之间「外部删盘+同名重建」ABA 误删外部文件）。 */
  confirmedCreatedMeta: Map<string, CreatedFileIdentity>;
  /** 反悔快照（undoRevert/revert 动手前的全 tree hash + 本次实际还原文档清单，
   *  单槽覆盖）——误确认恢复用；files 供变更面板「撤销回退」入口（undoLastRevert）；
   *  confirmedCreated 记录本次被回退删盘的新建文件，供 undoLastRevert 恢复新建豁免；
   *  deletedFiles 记录本次被回退删盘的全部文件，供 undoLastRevert 拒绝覆盖回退后外部新建文件。 */
  lastUndoSafety?: { hash: string; ts: number; files?: string[]; confirmedCreated?: string[]; deletedFiles?: string[] };
  /** 最近/当前回合是否出现过可能写工作区文件的工具。 */
  fallbackEligible?: boolean;
  /** 存在尚未 turn.ended 却因会话关闭被丢弃的脏在途回合（跨重启持久化，fail-closed）。 */
  unverifiedClosedTurn?: boolean;
  /** 多根会话换主目录/同工作区移动前曾记录过改动或旧台账不可读（跨重启持久化，多根零改动通道 fail-closed）。 */
  priorRootChangeRecorded?: boolean;
  /** 本会话作为主对话时归并展示的子会话（赛马 Builder）台账。 */
  linked: Map<string, string>;
  /** 单调回合序号分配器（下一个待分配的 turnSeq，从 1 起；持久化）。 */
  nextTurnSeq: number;
}

export interface PromptMark {
  /** 用户消息 id（renderer 侧 UnifiedMessage.id）。 */
  messageId: string;
  /** 该提问发送前的影子快照 tree hash。 */
  hash: string;
  ts: number;
  /** 该 mark 对应的回合序号（新台账）。旧台账缺省 → undo 回退到 ts 比较。 */
  turnSeq?: number;
  /** steer 提问借用了进行中回合的 seq。 */
  sharedTurn?: boolean;
}

/** 单文件归属证据等级（精度优先的归因核心）。 */
export type EvidenceLevel = 'E1' | 'E2' | 'E3' | 'E4';

/** 回合落账时逐文件的统计。 */
export interface TurnFileStat {
  adds: number;
  dels: number;
  status: FileStatus;
  afterHash: string | null;
  afterHashKnown?: boolean;
  tier: EvidenceLevel;
  fmtAdds?: number;
  fmtDels?: number;
  fmtOnly?: boolean;
  verified?: boolean;
}

export interface TurnRecord {
  before: string;
  after: string;
  files: string[];
  turnSeq?: number;
  eventFiles?: string[];
  ts: number;
  root?: string;
  stats?: Record<string, TurnFileStat>;
  toolKeys?: string[];
  verifiedCreatedFiles?: string[];
}

/** 审计口径候选。 */
export interface AuditTurnRecord {
  files: string[];
  ts: number;
  root?: string;
}

export interface AcceptedChange {
  path: string;
  name: string;
  status: 'modified' | 'added' | 'deleted';
  adds: number;
  dels: number;
  ts: number;
  /** 影子 git 无基线（嵌套仓/目录外/被 .gitignore 排除的强跟文件）：保留 accepted 留痕但绝不伪装成有影子 diff。 */
  tracked?: false;
}

/** 回合内归因缓冲（`PendingTurn` 与 `onTurnStart` 快照等待窗 `InFlightTurnStart` 共用，确保无损折叠与失败回收同构）。 */
export interface TurnAttributionBuffer {
  files: Set<string>;
  allowUnattributed: boolean;
  toolPaths?: Map<string, Set<string>>;
  toolStatus?: Map<string, 'success' | 'failed'>;
  mutationTools?: Set<string>;
  shellNamed?: Set<string>;
  shellNamedByTool?: Map<string, Set<string>>;
  successOwners?: Map<string, Set<string>>;
  completedEditOwners?: Map<string, Set<string>>;
  opaqueWriterKeys?: Set<string>;
  /** 非只读 task 卡无任何子转录工具时的自身执行时间窗（仅审计/疑似轨兜底，不参与 E2 校验）。 */
  auditWindows?: Map<string, FileToolWindow>;
  newTouched?: Set<string>;
  confirmedNewFiles?: Set<string>;
  confirmedCreatedOwners?: Map<string, Set<string>>;
  /** 写前 !existsSync 登记的新建工具集合（一次性补采 confirmedCreatedMeta 凭证，消费即删）。 */
  pendingCreateStampOwners?: Map<string, Set<string>>;
  /** 写前 in_progress 已通过 matchesFileIdentity 复核的工具集合（一次性刷新 confirmedCreatedMeta 凭证，消费即删）。 */
  reconfirmedCreatedOwners?: Map<string, Set<string>>;
  /** 写前 in_progress 通过身份复核时缓存的 UTF-8 原文，用于终态时即时校验 replace/patch 回执（防终态前 ABA）。 */
  reconfirmedCreatedPreText?: Map<string, string>;
  anySuccessfulMutation?: boolean;
  receipts?: Map<string, EditReceipt[]>;
  receiptless?: Set<string>;
  receiptDropped?: Set<string>;
  /** 同路径曾有多个写者并发处于未终态（落盘顺序不可确定，含回执时禁止按登记序回放洗白）。 */
  concurrentEditPaths?: Set<string>;
  opaqueWrites?: boolean;
}

/** 进行中回合的内存态（不落盘）：开始前快照 + 本回合编辑事件直报的文件。 */
export interface PendingTurn extends TurnAttributionBuffer {
  hash: string;
  ts: number;
  root?: string;
  closed?: boolean;
  seq?: number;
  intentId?: number;
  windows?: Map<string, FileToolWindow>;
}

export interface CreatedFileIdentity {
  dev: number;
  ino: number;
  birthtimeMs: number;
  ctimeMs: number;
  mtimeMs: number;
  size: number;
  contentHash: string;
}

/** `onTurnStart` / `rebindRoot` 异步快照等待窗内暂存的回合写信号与工具归因，快照完成后无损折叠进 `PendingTurn`。 */
export interface InFlightTurnStart extends TurnAttributionBuffer {
  readonly id: symbol;
  readonly intentId?: number;
  readonly root: string;
  readonly createdAt: number;
  opaqueWrites: boolean;
  anySuccessfulMutation: boolean;
  hasMutation: boolean;
  closed?: boolean;
  readonly mutationTools: Set<string>;
  readonly shellNamed: Set<string>;
  readonly files: Set<string>;
  windows?: Map<string, FileToolWindow>;
  promise?: Promise<void>;
}

export interface FileToolWindow {
  start: number;
  end: number | null;
}

export interface WriteIntent {
  sessionId: string;
  rootKey: string;
  start: number;
  end: number | null;
  owner?: PendingTurn;
  /** 尚未安装成 PendingTurn 的在途启动/换根归属；安装 PendingTurn 时原子迁移到 `owner`。 */
  inFlightOwner?: InFlightTurnStart;
}

export type DiffEntry = { adds: number; dels: number; status: FileStatus };
export type DetailedDiffEntry = DiffEntry & { oldHash: string | null; newHash: string | null };

export interface PathIndex {
  root: string;
  touched: Map<string, Set<string>>;
  accepted: Map<string, Set<string>>;
  turns: Map<string, IndexedTurn[]>;
  e2: Map<string, Set<string>>;
  strongHeld: Map<string, Set<string>>;
}

export interface IndexedTurn {
  sid: string;
  ts: number;
  eventful: boolean;
  turn: TurnRecord;
}

export type ScopedMerge =
  | { kind: 'noop' }
  | { kind: 'write'; content: string; expectedIdentity?: CreatedFileIdentity | null }
  | { kind: 'delete'; expectedIdentity?: CreatedFileIdentity | null }
  | { kind: 'conflict' };

export const MAX_MARKS = 100;
export const MAX_TURNS = 200;
export const MAX_RECEIPT_BASE_READS = 32;
export const MAX_FMT_TEXT_READS = 64;
export const UNSAFE_FORMAT_EXTENSIONS = new Set(['.py', '.yml', '.yaml', '.mk', '.md', '.txt']);
export const JS_TEMPLATE_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte']);

/** 「回合 t 是否属于 mark 及其之后」——undo 选择回合的唯一判据。 */
export function turnAfterMark(
  t: Pick<TurnRecord, 'ts' | 'turnSeq'>,
  mark: Pick<PromptMark, 'ts' | 'turnSeq'>,
): boolean {
  if (t.turnSeq !== undefined && mark.turnSeq !== undefined) return t.turnSeq >= mark.turnSeq;
  return t.ts >= mark.ts;
}

/** 「mark m 是否属于 mark 及其之后」（marks 修剪用）。 */
export function markAfter(
  m: Pick<PromptMark, 'ts' | 'turnSeq'>,
  mark: Pick<PromptMark, 'ts' | 'turnSeq'>,
): boolean {
  if (m.turnSeq !== undefined && mark.turnSeq !== undefined) {
    if (m.turnSeq !== mark.turnSeq) return m.turnSeq > mark.turnSeq;
    return m.ts >= mark.ts;
  }
  return m.ts >= mark.ts;
}

/** 某文件在 mark 之后**最后一个有统计**的回合落账（undoPreview stale 判定用）。 */
export function lastTurnStat(
  s: Pick<SessionState, 'turns'>,
  rel: string,
  mark: Pick<PromptMark, 'ts' | 'turnSeq'>,
): TurnFileStat | undefined {
  for (let i = s.turns.length - 1; i >= 0; i -= 1) {
    const t = s.turns[i]!;
    if (!turnAfterMark(t, mark)) continue;
    const st = t.stats?.[rel];
    if (st) return st;
  }
  return undefined;
}

/** 台账里的回合序号只接受正整数。 */
export function positiveSeq(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}
