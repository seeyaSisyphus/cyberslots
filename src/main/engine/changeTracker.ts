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

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { app } from 'electron';

import type { SessionChangeDiff, SessionChangeEntry, SessionRevertResult, UndoPreview, UndoSkipReason } from '@shared/ipc';
import type { ShadowGitSettings, ShadowRefusal, ToolCallStatus } from '@shared/types';
import { isVirtualPath } from '@shared/virtualPath';
import { log } from '../log/logger';
import type { EditReceipt } from './fileMutationRisk';
import { ShadowGit, gitBlobHashHex } from './shadowGit';
import type { FileStatus } from './shadowGit';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';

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
  /** 单调回合序号分配器（下一个待分配的 turnSeq，从 1 起；持久化）。
   *  旧台账无此字段 → 载入时按已有 turnSeq 的最大值 +1 推导。 */
  nextTurnSeq: number;
}

interface PromptMark {
  /** 用户消息 id（renderer 侧 UnifiedMessage.id）。 */
  messageId: string;
  /** 该提问发送前的影子快照 tree hash。 */
  hash: string;
  ts: number;
  /** 该 mark 对应的回合序号（新台账）。旧台账缺省 → undo 回退到 ts 比较。 */
  turnSeq?: number;
  /** steer 提问借用了进行中回合的 seq：回退会一并撤销本回合更早的编辑。
   *  仅提示面使用（undoPreview.sharedTurn），不参与选回合。 */
  sharedTurn?: boolean;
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
  /** E2 内容回执链的「预测-实际」校验结果（纯内容级诚实标记）：
   *  true = 回执链重放后的内容与回合末 blob hash 精确相等；
   *  false/缺省 = 无可重放回执、其它写者存在或校验不可知（绝不臆造 match）。
   *  E3 不产生内容回执 → 恒缺省（list() 按 false 呈现）。 */
  verified?: boolean;
}

interface TurnRecord {
  /** 回合开始时的快照 tree hash（AI 尚未动手）。 */
  before: string;
  /** 回合结束时的快照 tree hash。 */
  after: string;
  /** 该回合内的归属文件（相对 posix 路径；归属仲裁见模块头注释）。 */
  files: string[];
  /** 单调回合序号（新台账；旧台账缺省 → undo 回退到 ts 比较）。 */
  turnSeq?: number;
  /** files 中经编辑事件直报（铁证）的子集；其余为工具窗口兜底归因。
   *  旧台账无此字段 = 全部按兜底归因对待（保守：回退守卫会拒动别会话持有的文件）。 */
  eventFiles?: string[];
  /** 回合结束 ts（undo 修剪/归属仲裁的时间窗口径）。 */
  ts: number;
  /** 逐文件统计（键为相对 posix 路径）。旧台账无此字段 = 现态统计兜底。 */
  stats?: Record<string, TurnFileStat>;
}

/** 「回合 t 是否属于 mark 及其之后」——undo 选择回合的唯一判据。
 *  双方都有 turnSeq 时用单调序号比较；任一侧缺省（旧台账）→ 回退 ts。
 *  单调序号消除同毫秒 / 时钟回拨 / 上一回合扫描在途导致的错选。 */
function turnAfterMark(
  t: Pick<TurnRecord, 'ts' | 'turnSeq'>,
  mark: Pick<PromptMark, 'ts' | 'turnSeq'>,
): boolean {
  if (t.turnSeq !== undefined && mark.turnSeq !== undefined) return t.turnSeq >= mark.turnSeq;
  return t.ts >= mark.ts;
}

/** 「mark m 是否属于 mark 及其之后」（marks 修剪用）。
 *  双方都有 turnSeq 且不等时比 turnSeq >；**同 seq（同一运行回合里的多条
 *  mark）用 ts >= 打破平局** —— 否则回退后来的 mark 会把同一回合更早的
 *  mark 一并删除，用户失去该回合内更早的还原点。任一侧缺省 → 回退 ts。 */
function markAfter(
  m: Pick<PromptMark, 'ts' | 'turnSeq'>,
  mark: Pick<PromptMark, 'ts' | 'turnSeq'>,
): boolean {
  if (m.turnSeq !== undefined && mark.turnSeq !== undefined) {
    if (m.turnSeq !== mark.turnSeq) return m.turnSeq > mark.turnSeq;
    return m.ts >= mark.ts;
  }
  return m.ts >= mark.ts;
}

/** 某文件在 mark 之后**最后一个有统计**的回合落账（undoPreview stale 判定用）。
 *  倒序找「stats 里确有该文件」的回合，而不是只看最后一个归因回合：旧台账
 *  可能只有 files 没有 stats，跳过它们才能找到真正可比较的 afterHash。 */
function lastTurnStat(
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

/** 台账里的回合序号只接受正整数；0 / 负数 / 小数 / NaN 一律视为损坏并丢弃，
 *  否则会污染 nextTurnSeq 推导（Math.max 会把 0 当成合法下界）。 */
function positiveSeq(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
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
  /** toolCallId → 该工具点名的具名路径（noteShellPaths 带 id 时登记）。
   *  工具最终 failed/canceled 时必须能按 **toolCallId** 精确撤销它此前那份
   *  E3 证据 —— 终态帧通常不带 toolKind/command，调用侧无法按 kind 门控
   *  补救（见 noteToolTerminal）。 */
  shellNamedByTool?: Map<string, Set<string>>;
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
  /** rel → 按事件顺序排列的**内容回执**（E2 预测-实际校验用）。
   *  同一工具重复上报同一文件时按 toolCallId 原位去重（保留链上位置）。 */
  receipts?: Map<string, EditReceipt[]>;
  /** 本回合有过成功 E2 直报但**没有可绑定回执**的 rel：无法预测最终内容，
   *  校验一律 unknown（绝不 mismatch）。 */
  receiptless?: Set<string>;
  /** 曾因工具失败/取消被摘除过回执的 rel：链中已缺环，后续补回执也不得
   *  清除 receiptless（否则中间写者的未知内容会被后半条链「洗白」）。 */
  receiptDropped?: Set<string>;
  /** 本回合出现过「内容不可见」的成功写者（子代理 task / 无路径编辑）：
   *  整回合的 E2 回执链都可能被它改写 → 全部 unknown。 */
  opaqueWrites?: boolean;
  /** 回合已结束（turn.ended 已到达，scanTurnEnd 可能仍在排队）。
   *  markPrompt 据此判断「旧 pending 属于已结束的回合」，不再复用它的 seq。 */
  closed?: boolean;
  /** 本回合的单调序号（onTurnStart 分配；旧 pending/rebind 前可能缺省）。 */
  seq?: number;
  /** 本回合登记的可写文件工具窗口（随 pending 走，而非会话级 map）。
   *  为什么必须按回合携带：scanTurnEnd 排在 per-session 串行链上，前面的扫描
   *  可能跑数秒；这期间下一回合已 onTurnStart 并登记了自己的窗口。若扫描在
   *  「轮到它时」才读会话级 map，就会用下一回合的窗口去解释上一回合的 diff，
   *  并把下一回合的在途窗口取走清空。 */
  windows?: Map<string, FileToolWindow>;
}

/** shell/execute 类工具的起止窗口（无 fileChange 事件时的归因证据）。 */
interface FileToolWindow {
  start: number;
  /** null = 工具尚未收到终态；scanTurnEnd 时按回合结束时刻闭合。 */
  end: number | null;
}

/** 跨会话写窗口登记条目（见 writeIntents）。 */
interface WriteIntent {
  sessionId: string;
  rootKey: string;
  start: number;
  /** null = 工具尚未收到终态；窗口按当前时刻外推（只在回合内有效）。 */
  end: number | null;
  /** 登记时的回合对象（身份比较）：扫描排队期间下一回合会登记自己的窗口，
   *  上一回合的 settle 只许收走属于自己 pending 的条目。 */
  owner?: PendingTurn;
}

/** 文件 mtime 与工具窗口对齐的容差：事件到达/文件系统时间戳的毫秒级偏差。 */
const FILE_TOOL_WINDOW_PAD_MS = 1000;

/** 「纯格式分解」不安全的后缀（空白不敏感语义不成立：注释/缩进/换行即语义，
 *  或数据文件本身按空白排版）。这些语言的回合统计只给原始 adds/dels。 */
const UNSAFE_FORMAT_EXTENSIONS = new Set(['.py', '.yml', '.yaml', '.mk', '.md', '.txt']);

/** 模板字面量支持 `${...}` 表达式语义的扩展名（见 multilineLiteralStartLines）。 */
const JS_TEMPLATE_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte']);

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
/** 回执链校验每回合允许读取的「回合前 blob」上限（仅链首为 replace 时需要；
 *  full-first 链零读取）。超过上限 = 内容不可知，保持 unknown（不降级）。 */
const MAX_RECEIPT_BASE_READS = 32;
/** 纯格式行级守卫每回合允许读取的「前后全文」上限：只有 `-w` 整条省略的候选
 *  才需要，但一次全仓 formatter 可能产生上千个候选，而每个候选要两次
 *  `git cat-file`（影子 git 按 root 串行，等于 2N 次进程 spawn）。超过上限的
 *  候选不读原文 → 守卫无法证明其安全 → 保留原始行数（精度优先，绝不臆造
 *  纯格式）。 */
const MAX_FMT_TEXT_READS = 64;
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
    const hash = await this.shadow.snapshot(root);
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
    if (refusal && refusal.reason !== 'scan-timeout') {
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
      const intentKey = `${dirKey(root)}\u0000${sessionId}\u0000${key}`;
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
          rootKey: dirKey(root),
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
      const intentKey = `${dirKey(root)}\u0000${sessionId}\u0000${key}`;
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
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    let dirty = false;
    /** 本回合窗口内归属到本会话的文件；null = 无回合数据（走基线扫描兜底）。 */
    let attributed: Set<string> | null = null;
    // 优先消费 noteTurnEnded 留给本次扫描的那个 pending（FIFO）：本函数排在
    // per-session 串行链上，轮到执行时 pendingTurns 可能已是下一回合的对象。
    // 队列为空 = 直接调用（测试/旧路径），退回当前 pending。
    const closedQueue = this.closedPendings.get(sessionId);
    const queued = closedQueue?.shift();
    if (closedQueue && closedQueue.length === 0) this.closedPendings.delete(sessionId);
    const pending = queued ?? this.pendingTurns.get(sessionId);
    const allowUnattributed = pending ? pending.allowUnattributed : false;
    // 本回合可写文件工具的起止窗口：无文件路径直报的 diff 只能落到这些窗口内。
    // 回合自带窗口时优先用它；绝不读取（更不删除）可能属于下一回合的会话级 map。
    const fileToolWindows = pending?.windows
      ? [...pending.windows.values()].map((w) => ({ start: w.start, end: w.end ?? Date.now() }))
      : this.collectFileToolWindows(sessionId);
    // 排队的是旧回合时，会话级 map（若有）属于当前/下一回合，不得清理。
    if (!queued) this.fileToolWindows.delete(sessionId);
    // 本回合的跨会话写窗口与 pending **保留到归属落账之后**：快照/diff/统计在
    // 大根上可达数秒（冷索引过万文件时更久），入口就清掉会让同根并发会话在
    // 这一段里既看不到本会话的在途写入（windowOfOther），也看不到仍在本回合中
    // 的 pending（claimedByOther），从而把本会话的写入错挂到自己清单
    // （sessions=2 = 错报）；同一窗口里迟到的失败终态也还能回收 E2 乐观归属。
    // 出口只收走**入口这批** intent 条目并按身份守卫删除 pending。
    const settledIntents = this.takeWriteIntents(sessionId, pending);
    const settleTurn = (): void => {
      this.releaseWriteIntents(settledIntents);
      // 身份守卫：扫描 await 期间下一回合可能已开始并写下新 pending，绝不误删。
      if (this.pendingTurns.get(sessionId) === pending) this.pendingTurns.delete(sessionId);
    };
    if (pending) {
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
            if (this.windowOfOther(sessionId, root, times)) {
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
          if (mine.length > 0) {
            const { stats, mismatch } = await this.turnStats(
              root,
              pending.hash,
              after,
              mine,
              tiers,
              pending,
              fileToolWindows,
            );
            // E2 内容回执「预测-实际」不匹配：本回合实际写出的内容与引擎回执
            // 可重放出的内容不一致（截断/错写/工具撒谎）。只有链完整且无其它
            // 写者的窄场景才会走到这里 —— 该 rel 必须先摘除全部归属证据，再按
            // 「具名 shell 兜底」或「审计宽召回」二选一。
            for (const rel of mismatch) {
              pending.files.delete(rel);
              pending.successOwners?.delete(rel);
              pending.receipts?.delete(rel);
              pending.receiptless?.delete(rel);
              // 回执与实际写盘不符 = 该文件的「已接受」旧行也不可信：accepted
              // 是冻结的历史统计，若不清除，list() 会在 touched 被摘掉后用旧
              // 行数/old status 复活该文件，auditList 的 covered(touched ∪ accepted)
              // 又会把它挡在宽召回之外 —— 可疑写入在两条轨上都不可见。
              if (s.accepted.delete(join(root, rel))) {
                this.markLedgerDirty();
                dirty = true;
              }
              const times = this.changedInFileToolWindow(root, rel, fileToolWindows);
              const keepAsE3 =
                pending.shellNamed?.has(rel) === true &&
                times !== null &&
                !this.windowOfOther(sessionId, root, times) &&
                !this.claimedByOther(sessionId, root, rel, pending.ts) &&
                !this.ledgeredByOther(sessionId, root, rel);
              if (keepAsE3) {
                tiers.set(rel, 'E3');
                const st = stats[rel];
                if (st) {
                  st.tier = 'E3';
                  st.verified = false;
                }
              } else {
                const idx = mine.indexOf(rel);
                if (idx >= 0) mine.splice(idx, 1);
                delete stats[rel];
                suspects.push(rel);
                const abs = join(root, rel);
                if (pending.newTouched?.delete(abs)) {
                  s.touched.delete(abs);
                  s.evidence.delete(abs);
                  dirty = true;
                }
              }
            }
            // 落账前按**最新** pending.files 复核 E2：本函数在快照/diff/统计处
            // 多次 await，迟到的失败/取消终态可能已在此期间回收乐观归属
            // （noteToolTerminal → revokeToolAttribution）。不复核就会把已撤销
            // 的「铁证」冻结进回合台账，并让它以 confirmed 进变更清单。
            const settled = mine.filter((rel) => tiers.get(rel) !== 'E2' || pending.files.has(rel));
            if (settled.length > 0) {
              const eventFiles = settled.filter((rel) => pending.files.has(rel));
              s.turns.push({
                before: pending.hash,
                after,
                files: settled,
                eventFiles,
                ts: Date.now(),
                ...(pending.seq !== undefined ? { turnSeq: pending.seq } : {}),
                stats,
              });
              if (s.turns.length > MAX_TURNS) s.turns.splice(0, s.turns.length - MAX_TURNS);
              for (const rel of settled) {
                const abs = join(root, rel);
                s.evidence.set(abs, tiers.get(rel) ?? 'E3');
                // 回退 hash 闸门：afterHash 不可知（raw diff 失败/无常量输出）时
                // **保留上一条已知值**，绝不 delete —— 一次 git 抖动就会把闸门
                // 永久削弱（旧实现如此）。只有「明确已知的删除」（raw 有条目且
                // newHash=null，afterHashKnown=true）才清账。
                const st = stats[rel];
                if (st?.afterHashKnown === false) {
                  // 不可知：保守保留旧值（宁可回退时 blocked，也不放过外部改写）。
                } else if (st?.afterHash) {
                  s.lastWriteHash.set(abs, st.afterHash);
                } else {
                  s.lastWriteHash.delete(abs);
                }
              }
              // 新回合已落账：索引必须重建，末尾 prune 的 turnsFor 才能看到它。
              this.markLedgerDirty();
              dirty = true;
              for (const rel of settled) attributed.add(rel);
            }
          }
          // 审计轨（旧字段）：仍记录被别会话台账持有否决的候选，保持既有台账/
          // 持久化语义；审计口径合并 auditTurns + suspectTurns 去重读取。
          // 放在 mismatch 路由之后：被降级的 E2 文件也进入宽召回。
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
        }
      }
    }
    if (!s.baselineHash) {
      settleTurn();
      if (dirty) this.persist(sessionId); // 回合归因已落账也要持久化（基线缺失不丢）
      return;
    }
    // ok=false（ensure 失败 / 基线悬空 / git 抖动）时 stat 是**不可信空表**，
    // 只能用于「有差异就补」的可见性方向；修剪（把缺席当「已还原」）必须停手。
    const { ok: statOk, changes: stat } = await this.shadow.diffStatChecked(root, s.baselineHash);
    if (!statOk) {
      log.warn('changes', 'diffStat failed — session change list may be incomplete', {
        sessionId,
        root,
        baselineHash: `${s.baselineHash?.slice(0, 8)}...`,
      });
    }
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
    settleTurn();
    if (dirty) this.persist(sessionId);
  }

  /** 回合统计（冻结「本回合」口径）：raw 给状态/afterHash，numstat 给增删；
   *  安全语言再跑一次忽略类 diff 得到「纯格式」**二值**判定（不安全语言省略 fmt 字段）。
   *  git 失败时各 map 为空 → 统计归零，但 afterHash=null 会如实反映「不可知」。
   *
   *  ⚠ `git diff -w --numstat` 对**语义无变化**的文件是**整条省略**（不是输出
   *  `0 0`）：纯空白/缩进/空行改动因此不在 sem 里。把「缺席」当 0 必须带前提 ——
   *  调用方必须知道「忽略类 diff 成功」了；非忽略调用成功只证明 git 能用，
   *  不能替忽略调用作证（它自己 spawn 抖动/失败时同样返回空表）。因此两次
   *  numstat 都走 *Checked 形态，只有 `numOk && semOk` 才允许把缺席读成纯格式。
   *
   *  格式行数只做**整文件二值判定**，绝不拿 plain 与 sem 的两次总数相减：
   *  `-w`/`--ignore-blank-lines` 只要还报出该文件，就说明其中既有格式行也有
   *  语义行 —— 两次总数之差不是可归因 hunk，混合文件一律不输出 fmt 字段
   *  （缺省 = 未知，不是 0）。只有「忽略类 diff 整条省略该文件」才把 plain
   *  统计判为纯格式（fmtOnly=true）。 */
  private async turnStats(
    root: string,
    before: string,
    after: string,
    files: string[],
    tiers: Map<string, EvidenceLevel>,
    pending: PendingTurn | undefined,
    fileToolWindows: Array<{ start: number; end: number }>,
  ): Promise<{ stats: Record<string, TurnFileStat>; mismatch: Set<string> }> {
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
            ignoreBlankLines: true,
            ignoreCrAtEol: true,
          })
        : { ok: true, changes: new Map<string, { adds: number; dels: number }>() };
    const sem = semChecked.changes;
    // 无安全语言文件时压根没跑忽略类 diff：absent 与成败无关（也不会进 fmt 分支）。
    const semOk = safe.length === 0 ? true : semChecked.ok;
    // 「纯格式」候选：安全语言 + 两次 numstat 都成功 + 忽略类 diff 整条省略 +
    // plain 非零。**只有这些**才需要行级 patch 守卫（一次 spawn 批量取回）。
    const fmtCandidates = safe.filter((rel) => {
      const n = num.get(rel);
      return !sem.has(rel) && numOk && semOk && (n?.adds ?? 0) + (n?.dels ?? 0) > 0;
    });
    const fmtCandidateSet = new Set(fmtCandidates);
    const fmtPatch =
      fmtCandidates.length > 0
        ? await this.shadow.diffPatchBetween(root, before, after, fmtCandidates)
        : { ok: true, patches: new Map<string, string>() };
    // 行级守卫还需要两侧原文：`-U0` patch 只有变更行，无法判断该行是否落在
    // 跨行字面量（模板字符串/raw string）内部。只对「忽略类 diff 整条省略」
    // 的少量候选读取，代价有界（每个候选两次 cat-file）。
    const fmtTexts = new Map<string, { from: string | null; to: string | null }>();
    if (fmtCandidates.length > 0 && fmtPatch.ok) {
      // 上限：全仓 formatter 可产生上千候选，逐个读两份全文会把回合扫描拖成
      // 数分钟（shadow 按 root 串行）。未读到原文的候选在守卫里两侧都是 null
      // → 不允许清零，保留原始行数（漏报方向，符合精度原则）。
      const targets = fmtCandidates.slice(0, MAX_FMT_TEXT_READS);
      if (targets.length < fmtCandidates.length) {
        log.debug('changes', 'fmt text read cap reached', {
          candidates: fmtCandidates.length,
          read: targets.length,
        });
      }
      await Promise.all(
        targets.map(async (rel) => {
          const abs = join(root, rel);
          const [fromText, toText] = await Promise.all([
            this.shadow.show(root, before, abs),
            this.shadow.show(root, after, abs),
          ]);
          fmtTexts.set(rel, { from: fromText, to: toText });
        }),
      );
    }
    const stats: Record<string, TurnFileStat> = {};
    const mismatch = new Set<string>();
    const budget = { used: 0 };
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
      // 忽略类 diff 仍报出该文件 = 存在语义行（可能夹带格式行）→ 不提供任何
      // 格式分解。旧实现用 `adds - s.adds` 合成 fmtAdds，会把混合文件编出
      // 一个不属于任何 hunk 的差值，且被 Math.max 静默截断。
      // 行级守卫（B）：只认证「每行仅首尾空白/空行差异」的改动；字符串字面量
      // 内部空白、token 间空白、换行重排等真实语义改动宁可漏报（保留原始行数）。
      if (fmtCandidateSet.has(rel) && fmtPatch.ok) {
        const patch = fmtPatch.patches.get(rel);
        const texts = fmtTexts.get(rel);
        if (patch !== undefined && isEdgeWhitespaceOnlyPatch(patch, rel, texts?.from ?? null, texts?.to ?? null)) {
          entry.fmtAdds = adds;
          entry.fmtDels = dels;
          entry.fmtOnly = true;
        }
      }
      if (entry.tier === 'E2') {
        const verdict = await this.verifyReceiptChain(root, before, rel, entry.afterHash, pending, fileToolWindows, budget);
        if (verdict === 'match') entry.verified = true;
        else if (verdict === 'mismatch') mismatch.add(rel);
        else entry.verified = false;
      }
      stats[rel] = entry;
    }
    return { stats, mismatch };
  }

  /** E2 内容回执链的「预测-实际」精确校验。
   *
   *  以回合开始时的 blob 为基底，按**事件顺序**应用全部可绑定回执，得到一份
   *  确定性的最终内容；再按 git blob 协议（`blob <len>\0<bytes>`）用 afterHash
   *  的长度选择 sha1/sha256 精确比较。只有「链完整、无其它写者、候选全不等」
   *  才返回 mismatch；其余一律 unknown（精度原则：宁漏报，不错报）。
   *
   *  未知条件：无 pending / opaqueWrites / receiptless / 无回执 / 回执被失败
   *  状态过滤 / 未具名 shell 窗口命中（可能有别的写者）/ base 读取超预算 /
   *  非严格 UTF-8 / oldText 出现 0 或 >1 次 / afterHash 非 40/64。 */
  private async verifyReceiptChain(
    root: string,
    before: string,
    rel: string,
    afterHash: string | null,
    pending: PendingTurn | undefined,
    fileToolWindows: Array<{ start: number; end: number }>,
    budget: { used: number },
  ): Promise<'match' | 'mismatch' | 'unknown'> {
    if (!pending || pending.opaqueWrites) return 'unknown';
    if (!afterHash || (afterHash.length !== 40 && afterHash.length !== 64)) return 'unknown';
    if (pending.receiptless?.has(rel)) return 'unknown';
    // 链中任一环被失败工具摘除 = 缺环；不能拿剩余部分猜最终内容。
    if (pending.receiptDropped?.has(rel)) return 'unknown';
    const all = pending.receipts?.get(rel);
    if (!all || all.length === 0) return 'unknown';
    // 未具名 shell 窗口命中 = 可能有别的写者；具名 shell（E3 证据）仍允许校验，
    // mismatch 在 scanTurnEnd 里按 E3 兜底保留可见。
    const times = this.changedInFileToolWindow(root, rel, fileToolWindows);
    if (times && !pending.shellNamed?.has(rel)) return 'unknown';
    const healthy = (list: EditReceipt[]): EditReceipt[] =>
      list.filter((r) => (pending.toolStatus?.get(r.toolCallId) ?? 'success') !== 'failed');
    const receipts = healthy(all);
    // 有回执被失败状态过滤 = 链中间/链尾缺环，重放结果不再是最终内容。
    if (receipts.length !== all.length || receipts.length === 0) return 'unknown';
    let content: string | null = null;
    for (const receipt of receipts) {
      if (receipt.kind === 'full') {
        content = receipt.newText;
        continue;
      }
      if (content === null) {
        // 链首就是 replace：需要回合前内容作基底。每回合最多读 32 个 base，
        // full-first 链零读取（写类工具绝大多数是整文件写入）。
        if (budget.used >= MAX_RECEIPT_BASE_READS) return 'unknown';
        budget.used += 1;
        const base = await this.shadow.showBytes(root, before, join(root, rel));
        if (!base) return 'unknown';
        const decoded = base.toString('utf8');
        // 严格 UTF-8 往返：有任何替换字符就说明字节不可往返，绝不拿它算 hash。
        if (!Buffer.from(decoded, 'utf8').equals(base)) return 'unknown';
        content = decoded;
      }
      if (!receipt.oldText || countOccurrences(content, receipt.oldText) !== 1) return 'unknown';
      // 函数形式替换：newText 里的 `$&` / `$1` 等不得被解释成替换模式。
      content = content.replace(receipt.oldText, () => receipt.newText);
    }
    if (content === null) return 'unknown';
    // await 之后复核：期间可能有新回执/失败终态/opaque 写者到达。
    if (pending.opaqueWrites || pending.receiptless?.has(rel)) return 'unknown';
    const latest = pending.receipts?.get(rel) ?? [];
    if (latest.length !== all.length || healthy(latest).length !== latest.length) return 'unknown';
    const algo = afterHash.length === 64 ? 'sha256' : 'sha1';
    for (const candidate of blobHashCandidates(content)) {
      if (gitBlobHashHex(Buffer.from(candidate, 'utf8'), algo) === afterHash) return 'match';
    }
    return 'mismatch';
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
    const hash = await this.shadow.snapshot(root);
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
    await this.awaitRebind(sessionId);
    this.ensureLoaded(sessionId);
    this.ensureCanonicalPaths(sessionId, root);
    const s = this.state(sessionId);
    const mark = s.marks.find((m) => m.messageId === messageId);
    if (!mark) return null;
    // 预览额外做一次有界的三方合并预检（≤20 个 target）：把「执行时一定会
    // 因冲突跳过」的文件提前解释清楚；超过上限直接跳过预检，绝不臆造结论。
    const { targets, merges, unattributed, skipped: skippedMap } = await this.undoSet(s, sessionId, root, mark, {
      detectConflicts: true,
    });
    const skipped: Record<string, UndoSkipReason> = {};
    for (const abs of [...skippedMap.keys()].sort()) skipped[abs] = skippedMap.get(abs)!;
    const index = this.pathIndexFor(root);
    const files: SessionChangeEntry[] = [];
    for (const [rel, st] of targets) {
      const abs = join(root, rel);
      // 与 list()/accept() 同一语义口径：可证明的纯格式回合按 0 计，避免
      // 「待回退预览显示 +1/-1、接受后变 0」的同文件口径分裂。
      const turnStats = (merges.get(rel) ?? [])
        .map((t) => t.stats?.[rel])
        .filter((x): x is TurnFileStat => !!x);
      const semantic = semanticCounts(turnStats, { adds: st.adds, dels: st.dels });
      files.push({
        path: abs,
        name: basename(abs),
        adds: semantic.adds,
        dels: semantic.dels,
        status: st.status,
        sessions: index.touched.get(rel)?.size ?? 0,
      });
    }
    // 回合后被外部改写提示（D）：只对有回合归因的文件，一次 scoped detailed
    // diff 批量比较「最后回合 afterHash」与当前 newHash。只提示、不阻断。
    // 精度原则：afterHashKnown=false / 旧台账 afterHash 为 null（不可知）/
    // 读取失败一律 unknown，绝不臆造 stale。
    // 已知盲区（漏报方向）：纯 EOL / 文件末尾换行的外部改写会被 diffStat 的
    // M+0/0 过滤挡在 targets 之外（甚至不产生现态条目），不报 stale。
    const stale: string[] = [];
    const unknown: string[] = [];
    // 已从工作树删除的 target 不参与批量检查：scoped `git add -A -- <已删除路径>`
    // 会以 128（pathspec did not match any files）整批失败，把所有文件误报成
    // unknown。删除类本就算「已知盲区」（漏报方向），跳过即可。
    const attributed = [...targets.keys()].filter(
      (rel) => merges.has(rel) && existsSync(join(root, rel)),
    );
    // 本会话还有未结算的回合（turn.ended 已到但 scanTurnEnd 仍在串行链里排队，
    // 或下一回合已开始）：lastTurnStat 会停在更早的回合，拿旧 afterHash 与磁盘
    // 现状比较会把 AI 最新一回合的写入误报成「外部改写」。此时一律降级为
    // unknown（仅提示面，不阻断回退）。
    const unsettled =
      this.pendingTurns.has(sessionId) || (this.closedPendings.get(sessionId)?.length ?? 0) > 0;
    if (unsettled) {
      for (const rel of attributed) unknown.push(join(root, rel));
    } else if (attributed.length > 0) {
      // 与 list() 同口径：路径数 ≤200 时逐路径限定，超限退整树（分批限定会
      // 把 git 调用从 3 次涨到上百次，实测更慢）。
      const scope = this.diffScopeFor(root, attributed.map((rel) => join(root, rel)));
      const checked =
        scope !== undefined && scope.length === 0
          ? // 本根无可比路径（理论上不该发生）→ 无法检查，不能当成「没有 stale」。
            { ok: false, changes: new Map<string, DetailedDiffEntry>() }
          : await this.shadow.diffStatDetailedChecked(root, mark.hash, scope);
      for (const rel of attributed) {
        const abs = join(root, rel);
        if (!checked.ok) {
          unknown.push(abs);
          continue;
        }
        const st = lastTurnStat(s, rel, mark);
        if (!st) {
          // 回合归因但旧台账没有该文件统计 → 回合末内容不可知。
          unknown.push(abs);
          continue;
        }
        if (st.afterHashKnown === false) {
          unknown.push(abs);
          continue;
        }
        // 旧台账可能缺 afterHashKnown 且 afterHash=null：无法区分「回合末删除」
        // 与「raw 不可知」，不得判 stale。只有显式 afterHashKnown=true 才可信。
        if (st.afterHashKnown !== true && st.afterHash === null) {
          unknown.push(abs);
          continue;
        }
        const current = checked.changes.get(rel);
        // 现态无条目：已知盲区（见上），漏报而不臆断。
        if (!current) continue;
        // newHash=null 只有「明确删除」才可信；raw 不可知时 newHash 也是 null。
        if (current.newHash === null && current.status !== 'deleted') {
          unknown.push(abs);
          continue;
        }
        if (st.afterHash === null) {
          // 回合末明确删除；现在又出现 = 回合后被重建 → stale；仍删除则不是。
          if (current.status !== 'deleted') stale.push(abs);
          continue;
        }
        if (!sameBlobHash(current.newHash, st.afterHash)) stale.push(abs);
      }
    }
    return {
      files,
      unattributed,
      ...(stale.length > 0 ? { stale } : {}),
      ...(unknown.length > 0 ? { unknown } : {}),
      ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
      ...(mark.sharedTurn === true ? { sharedTurn: true } : {}),
    };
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
    // 重算，勿复用预览（见上）。执行路径不做合并预检（detectConflicts 缺省）。
    const { targets, merges, skipped } = await this.undoSet(s, sessionId, root, mark);
    log.info('changes', 'undo set planned', { sessionId, targets: targets.size, skipReasons: skipped.size });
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
    // 有 turnSeq 的台账按单调序号修剪（同一运行回合内的多条 mark 用 ts 打
    // 破平局，较早的 mark 保留）；旧台账逐对回退 ts。
    s.marks = s.marks.filter((m) => !markAfter(m, mark));
    s.turns = s.turns.filter((t) => !turnAfterMark(t, mark));
    log.info('changes', 'undo revert applied', { sessionId, reverted: reverted.size, mergeConflicts, skipped: skipped.size });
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
        // 影子 git 不可见（嵌套仓库/目录外）：接受仍要留痕为已接受，
        // 否则条目凭空消失、用户无法确认「这条改动已知晓」。
        if (this.isGitInvisible(root, abs)) {
          s.accepted.set(abs, { path: abs, name: basename(abs), status: 'modified', adds: 0, dels: 0, ts: Date.now() });
        }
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
        const hash = await this.shadow.snapshot(root);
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
      const hashes = this.keepHashes(id);
      for (const h of hashes) hashSet.add(h);
    }
    const hashes = [...hashSet];
    const result = await this.shadow.gc(root, hashes);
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
    const rootKey = dirKey(root);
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
   * 跳过（不动盘，按原因记入 skipped）：纯兜底归因且别会话台账持有的文件
   * （同 revert() 守卫）、无回合归因却被别会话持有的文件（整文件还原会抹掉
   * 他人内容）、回合外被外部改写的文件、影子 git 不可见文件、疑似轨文件，
   * 以及（仅预览）三方合并预检冲突的文件。unattributed 只统计剩余无解释项。
   */
  private async undoSet(
    s: SessionState,
    sessionId: string,
    root: string,
    mark: PromptMark,
    opts?: { detectConflicts?: boolean },
  ): Promise<{
    targets: Map<string, DiffEntry>;
    merges: Map<string, TurnRecord[]>;
    unattributed: number;
    /** 内部 rel → 跳过原因；出口统一转绝对路径（UI/远端投影同形）。 */
    skipped: Map<string, UndoSkipReason>;
  }> {
    const skipped = new Map<string, UndoSkipReason>();
    const eligible = new Set<string>();
    // 历史错挂的别会话文件：先排除出回退集，但**原因延后到 stat 已知之后再记**
    // —— 只有相对 mark 快照确有差异的文件才值得进入「不会回退」清单。旧台账
    // ts=0 条目恒通过 ts 过滤，若在 stat 之前无条件记因，共享 cwd 下每次预览
    // 都会把与本次回退毫无差异的错挂文件刷进清单（旧实现里它们完全不可见）。
    const foreign = new Set<string>();
    for (const [abs, ts] of s.touched) {
      if (ts !== 0 && ts < mark.ts) continue;
      const rel = this.relOf(root, abs);
      if (this.isForeign(sessionId, root, rel, abs)) {
        foreign.add(rel);
        continue;
      }
      eligible.add(rel);
    }
    for (const abs of s.accepted.keys()) eligible.add(this.relOf(root, abs));
    const stat = await this.shadow.diffStat(root, mark.hash);
    const targets = new Map<string, DiffEntry>();
    const merges = new Map<string, TurnRecord[]>();
    for (const [rel, st] of stat) {
      if (foreign.has(rel)) {
        // 错挂的别会话文件确有 mark 后的差异（stat 命中）→ 逐文件解释「不会
        // 回退」的原因，避免静默消失；零差异条目已在上面被排除且不记因。
        skipped.set(rel, 'shared-no-attribution');
        continue;
      }
      if (!eligible.has(rel)) {
        // 疑似轨（E4）：stat 有差异、但从未进 touched/turns（只有工具窗口内
        // 的 mtime/ctime 证据）。不会回退，但比「未归属」更可解释。
        if (!skipped.has(rel) && s.suspectTurns.some((t) => t.ts >= mark.ts && t.files.includes(rel))) {
          skipped.set(rel, 'suspect-only');
        }
        continue;
      }
      const inWindow = (t: IndexedTurn): boolean => turnAfterMark(t.turn, mark);
      const turns = this.turnsFor(root, rel)
        .filter((t) => t.sid === sessionId && inWindow(t))
        .map((t) => t.turn);
      if (turns.length > 0) {
        // 与 revert() 同款守卫：纯兜底归因且别会话持有 → 不动。
        const eventful = this.turnsFor(root, rel).some((t) => t.sid === sessionId && inWindow(t) && t.eventful);
        if (!eventful && this.ledgeredByOther(sessionId, root, rel)) {
          skipped.set(rel, 'shared-no-attribution');
          continue;
        }
        merges.set(rel, turns);
      } else {
        if (this.ledgeredByOther(sessionId, root, rel)) {
          // 无回合归因只能整文件还原，会抹掉别会话持有的内容 → 不动。
          skipped.set(rel, 'shared-no-attribution');
          continue;
        }
        // hash 闸门（与 revert 同口径，但撤销提问没有 force 逃生门）：无回合
        // 归因 = 整文件还原到 mark 快照，台账记过的回合末 hash 与现态不符时
        // 说明回合外有人改过，整恢复会抹掉外部内容 → 跳过。
        const abs = join(root, rel);
        const recorded = s.lastWriteHash.get(abs);
        if (recorded !== undefined) {
          const current = await this.shadow.diffStatDetailed(root, mark.hash, [rel]);
          const entry = current.get(rel);
          // sameBlobHash：兼容存量台账里的缩写 hash（见 shadowGit 注释）。
          if (entry && !sameBlobHash(entry.newHash, recorded)) {
            skipped.set(rel, 'external-after-claim');
            continue;
          }
        }
      }
      targets.set(rel, st);
    }
    // 影子 git 不可见（嵌套仓库/会话目录之外）：diffStat 永远不含它，用户却
    // 在本回合编辑过 —— 明确告知「不会回退」，而不是静默略过。
    for (const rel of eligible) {
      // foreign 条目一律不进清单：它们在 stat 之后才决定是否记因（见上）。
      if (stat.has(rel) || skipped.has(rel) || foreign.has(rel)) continue;
      if (this.isGitInvisible(root, join(root, rel))) skipped.set(rel, 'git-invisible');
    }
    // 有界三方合并预检（仅预览开启；执行路径不传 detectConflicts）。预检异常
    // 不跳过 —— 无法预判时保持原回退计划，绝不凭空标记冲突。
    if (opts?.detectConflicts && targets.size > 0 && targets.size <= 20) {
      for (const [rel, turns] of [...merges]) {
        try {
          const merged = await this.mergeTurnsOut(root, join(root, rel), mark.hash, turns);
          if (merged.kind === 'conflict') {
            skipped.set(rel, 'merge-conflict');
            merges.delete(rel);
            targets.delete(rel);
          }
        } catch {
          /* 预检失败：保留原计划（执行时仍会按真实合并结果处理） */
        }
      }
    }
    // unattributed 只统计「既不会回退、也没有原因解释」的 stat 条目；避免与
    // skipped 双计（同一文件不得既显示「不会回退及原因」又计入未归属）。
    let unattributed = 0;
    for (const rel of stat.keys()) {
      if (targets.has(rel) || skipped.has(rel)) continue;
      unattributed += 1;
    }
    const skippedAbs = new Map<string, UndoSkipReason>();
    for (const [rel, reason] of skipped) skippedAbs.set(join(root, rel), reason);
    return { targets, merges, unattributed, skipped: skippedAbs };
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
        nextTurnSeq?: unknown;
      };
      // touched 双格式：旧 = string 数组（无编辑时刻 → ts=0 恒有效，undo 过滤
      // 退化为纯路径交集）；新 = { path: ts }。只读旧、不丢旧、不阻断。
      const touchedValid = Array.isArray(raw.touched) || (!!raw.touched && typeof raw.touched === 'object');
      // 主对话只有 linked 引用（Builder 变更尚未发生/全部已接受）时可能没有
      // touched 字段 —— 同样要加载，否则重启后挂接关系丢失。
      const linkedValid = !!raw.linked && typeof raw.linked === 'object' && !Array.isArray(raw.linked);
      if (raw && typeof raw === 'object' && (touchedValid || linkedValid)) {
        const marks = Array.isArray(raw.marks)
          ? raw.marks
              .filter(
                (m): m is PromptMark =>
                  !!m && typeof m === 'object' && typeof (m as PromptMark).messageId === 'string' && typeof (m as PromptMark).hash === 'string' && typeof (m as PromptMark).ts === 'number',
              )
              // 逐项清洗 turnSeq：只接受正整数（0/负数/小数视为损坏并丢弃，
              // 否则会污染 nextTurnSeq 推导并把旧 mark 错绑到回合 0）。旧台账
              // 无此字段 → 保持缺省（undo 走 ts 回退）。
              .map((m): PromptMark => {
                const out: PromptMark = { messageId: m.messageId, hash: m.hash, ts: m.ts };
                const seq = positiveSeq((m as { turnSeq?: unknown }).turnSeq);
                if (seq !== undefined) out.turnSeq = seq;
                if ((m as { sharedTurn?: unknown }).sharedTurn === true) out.sharedTurn = true;
                return out;
              })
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
                const seq = positiveSeq((t as { turnSeq?: unknown }).turnSeq);
                if (seq !== undefined) out.turnSeq = seq;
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
        // 单调序号：旧台账无字段 → 从已有 turnSeq 的最大值 +1 续起；有字段时
        // 也必须不小于 max+1（手工损坏/并发写盘不得把序号倒回去）。
        const maxSeq = Math.max(
          0,
          ...marks.map((m) => m.turnSeq ?? 0),
          ...turns.map((t) => t.turnSeq ?? 0),
        );
        // raw.nextTurnSeq 同样只认正整数（损坏值按 0 处理）；至少从
        // max(已有序号)+1 与 1 起步，手工损坏/并发写盘不得把序号倒回去。
        const nextTurnSeq = Math.max(positiveSeq(raw.nextTurnSeq) ?? 0, maxSeq + 1, 1);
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
          nextTurnSeq,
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
          nextTurnSeq: s.nextTurnSeq,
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
    if (typeof e.verified === 'boolean') stat.verified = e.verified;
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

/** needle 在 text 中出现的次数（非重叠；空 needle 视作 0 —— 回执必须非空）。 */
function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = text.indexOf(needle, idx);
    if (found < 0) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

/** 回执重放结果的确定性字节候选（顺序无关；任一 hash 全等即 match）：
 *  原始 / CRLF→LF / LF→CRLF / 去 BOM / 加 BOM。每次比较都是对候选**完整
 *  字节**按 git blob 协议精确计算 hash，不做「归一化后再算」。 */
function blobHashCandidates(content: string): string[] {
  const out = new Set<string>();
  out.add(content);
  const lf = content.replace(/\r\n/g, '\n');
  out.add(lf);
  out.add(lf.replace(/\n/g, '\r\n'));
  for (const variant of [...out]) {
    if (variant.startsWith('\uFEFF')) out.add(variant.slice(1));
    else out.add('\uFEFF' + variant);
  }
  return [...out];
}

/** patch（-U0）里某一侧的变更行号（1-based）。`@@ -a,b +c,d @@` 的 b/d
 *  省略 = 1 行；显式 0 = 该侧无变更行。用于把「变更位置」映射回原文行号，
 *  判断这些行是否落在跨行字面量内部。 */
function hunkChangedLines(patch: string, side: 'from' | 'to'): number[] {
  const out: number[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of patch.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    const start = Number(side === 'from' ? m[1] : m[3]);
    const rawCount = side === 'from' ? m[2] : m[4];
    const count = rawCount === undefined ? 1 : Number(rawCount);
    for (let i = 0; i < count; i += 1) out.push(start + i);
  }
  return out;
}

/** 原文中「行首位于跨行字面量内部」的行号（1-based）。
 *
 *  为什么行级 trim 不够：`-w` 会忽略多行模板字符串/raw string **内部**的空白
 *  （真实语义改动），而变更行本身可能既没有引号也没有反引号（例如模板里的一
 *  行缩进），行级检查无法区分。这里按行维护字面量开关（行首快照），命中即
 *  拒绝清零 —— 宁可漏报，不可错报。
 *
 *  覆盖：反引号（JS/TS 模板字面量、Go raw string）、Rust `r#"…"#`、C# `@"…"`。
 *  注释/普通字符串里的同类记号可能造成误判（把可清零的判成不可清零）——
 *  方向保守，符合精度原则。 */
function multilineLiteralStartLines(text: string, ext: string): Set<number> {
  if (ext === '.rs') return rustRawStringStartLines(text);
  if (ext === '.cs') return verbatimStringStartLines(text);
  // JS 家族按 `${...}` 表达式栈处理嵌套模板；其它反引号语言（Go raw string）
  // 里 `${` 只是普通文本，不能据此切换状态。
  const jsLike = JS_TEMPLATE_EXTENSIONS.has(ext);
  return templateLiteralStartLines(text, jsLike);
}

/** JS/TS（及反引号字符串语言）里「行首位于模板字面量内部」的行号。
 *  用**状态栈**而非「反引号计数奇偶」：`${` 内的嵌套模板会让行内反引号成对
 *  出现，单纯计数会把「仍在字符串内」误判成「已闭合」，从而漏掉跨行内部的
 *  空白改动（正是 R1 要堵的错误方向）。注释/普通引号串里的反引号不参与
 *  状态切换。 */
function templateLiteralStartLines(text: string, expressions: boolean): Set<number> {
  type Frame = { kind: 'code'; brace: number } | { kind: 'template' };
  const out = new Set<number>();
  const stack: Frame[] = [{ kind: 'code', brace: 0 }];
  const inTemplate = (): boolean => stack.some((f) => f.kind === 'template');
  let line = 1;
  let i = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') {
      line += 1;
      if (inTemplate()) out.add(line);
      lineComment = false;
      i += 1;
      continue;
    }
    if (lineComment) {
      i += 1;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && text[i + 1] === '/') {
        blockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    const top = stack[stack.length - 1]!;
    if (top.kind === 'template') {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        continue;
      }
      if (expressions && ch === '$' && text[i + 1] === '{') {
        stack.push({ kind: 'code', brace: 1 });
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    // code（顶层或 `${...}` 表达式）模式：先跳过普通字符串与注释。
    if (quote) {
      if (escaped) {
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      lineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      blockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (ch === '{') {
      top.brace += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (top.brace > 0) top.brace -= 1;
      // 表达式帧的收尾 `}` 返回模板；顶层 code 帧永不弹出。
      if (top.brace === 0 && stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    i += 1;
  }
  return out;
}

/** Rust raw string（`r"…"` / `r#"…"#`，可跨行）的行首内部判定。 */
function rustRawStringStartLines(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split('\n');
  let open: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (open !== null) out.add(i + 1);
    const line = lines[i]!;
    let j = 0;
    while (j < line.length) {
      if (open === null) {
        const m = /^r(#*)"/.exec(line.slice(j));
        if (m) {
          open = m[1]!.length;
          j += m[0].length;
          continue;
        }
        j += 1;
        continue;
      }
      const close = `"${'#'.repeat(open)}`;
      const idx = line.indexOf(close, j);
      if (idx < 0) break;
      j = idx + close.length;
      open = null;
    }
  }
  return out;
}

/** C# verbatim string（`@"…"`，内部 `""` 为转义引号）的行首内部判定。 */
function verbatimStringStartLines(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split('\n');
  let inside = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (inside) out.add(i + 1);
    const line = lines[i]!;
    for (let j = 0; j < line.length; j += 1) {
      if (!inside) {
        if (line[j] === '@' && line[j + 1] === '"') {
          inside = true;
          j += 1;
        }
      } else if (line[j] === '"') {
        if (line[j + 1] === '"') j += 1;
        else inside = false;
      }
    }
  }
  return out;
}

/** 「纯格式」行级守卫（B）：patch（-U0）里每个 hunk 的删除/新增行，去掉纯
 *  空行后 trim 结果的**排序多重集必须完全相等**。
 *
 *  这刻意只认证「行首/行尾空白 + 空行」差异：字符串/模板字面量内部的空白、
 *  token 之间的空白、换行重排都是语义改动，宁可漏报（保留原始行数）也不清零。
 *  两道闸门：
 *   1. 含引号/反引号的变更行一律拒绝（即使只是缩进）——该行里的空白可能落在
 *      单行字符串字面量内，行级 trim 无法区分；
 *   2. 变更行落在**跨行字面量**（模板字符串/raw string/verbatim string）内部
 *      时同样拒绝 —— 这类字面量内部行不必含任何引号，只有按原文行号回看
 *      字面量开关才能识别。
 *  收益是零噪音，代价只是少清零一次。 */
function isEdgeWhitespaceOnlyPatch(
  patch: string,
  rel: string,
  fromText: string | null,
  toText: string | null,
): boolean {
  // 二进制差异没有可逐行比较的文本语义（GIT binary patch 的 base85 行甚至
  // 可能以 '+'/'-' 开头）——直接拒绝，绝不据此清零。
  if (patch.includes('Binary files ') || patch.includes('GIT binary patch')) return false;
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  if (removed.length === 0 && added.length === 0) return false; // 无 hunk
  const changedLines = [...removed, ...added];
  if (changedLines.some((l) => /["'`]/.test(l))) return false;
  const normalized = (lines: string[]): string[] =>
    lines
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .sort();
  const r = normalized(removed);
  const a = normalized(added);
  if (r.length !== a.length) return false;
  for (let i = 0; i < r.length; i++) {
    if (r[i] !== a[i]) return false;
  }
  // 两侧原文都读不到 = 无法证明变更行不在跨行字面量内部 → 拒绝（保守）。
  if (fromText === null && toText === null) return false;
  const ext = extname(rel).toLowerCase();
  if (fromText !== null) {
    const risk = multilineLiteralStartLines(fromText, ext);
    if (hunkChangedLines(patch, 'from').some((n) => risk.has(n))) return false;
  }
  if (toText !== null) {
    const risk = multilineLiteralStartLines(toText, ext);
    if (hunkChangedLines(patch, 'to').some((n) => risk.has(n))) return false;
  }
  return true;
}

/** 文件的语义行数（B）：逐回合把「经行级守卫认证的纯格式回合」按 0 计，
 *  其余回合照加原始 adds/dels。回合统计缺失（旧台账/未归因）才回退到
 *  fallback（现态 diff 或 baseline 原值）。
 *
 *  list() 与 accept() 共用同一口径，避免「接受后行数从 0 跳回格式噪音」。 */
function semanticCounts(
  turnStats: readonly TurnFileStat[],
  fallback: { adds: number; dels: number },
): { adds: number; dels: number } {
  if (turnStats.length === 0) return { adds: fallback.adds, dels: fallback.dels };
  let adds = 0;
  let dels = 0;
  for (const x of turnStats) {
    if (x.fmtOnly === true) continue;
    adds += x.adds;
    dels += x.dels;
  }
  return { adds, dels };
}

/** 诊断方法：返回给定会话的基线健康状态（供调试用）。 */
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
}> {
  // 诊断面必须能读私有台账与影子仓库：集中成一处窄口，避免逐字段断言散落。
  const internals = tracker as unknown as {
    sessions: Map<string, SessionState>;
    shadow: Pick<ShadowGit, 'hasSnapshot'>;
  };
  const s = internals.sessions.get(sessionId);
  if (!s) {
    return {
      sessionId,
      baselineHash: null,
      baselineAlive: false,
      touchedCount: 0,
      turnsCount: 0,
      marksCount: 0,
    };
  }
  const baselineAlive = s.baselineHash && root ? await internals.shadow.hasSnapshot(root, s.baselineHash) : false;
  return {
    sessionId,
    baselineHash: s.baselineHash ?? null,
    baselineAlive,
    touchedCount: s.touched.size,
    turnsCount: s.turns.length,
    marksCount: s.marks.length,
  };
}
