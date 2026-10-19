/**
 * toolCard — 工具卡（`tool.upsert`）构造的唯一实现。
 *
 * 背景：7 个适配器各自手写工具卡构造，于是同一类坑被独立地写对又写错：
 *   · 标题未过 `shellCommandTitle` 清洗（claude 曾是唯一漏项，opencode / antigravity 至今未接）；
 *   · `content` 里写显式 `undefined` —— 渲染层是 `{...prev, ...next}` 浅合并，
 *     显式 undefined 会**擦掉**已存的键（KAP `content: { text }` 是现存反例）；
 *   · `fillEditCounts` 漏调（codex / dsh 从不调 → 编辑卡没有 +N/−N）；
 *   · 虚拟协议路径（`agent://` `pr://` `local://` `xd://` `conflict://`）漏进 `locations`
 *     → 污染变更台账（只有 omp 在适配器层过滤）；
 *   · 空 `toolCallId` 建卡（claude 结果路径有守卫、开卡侧没有，同源不一致）；
 *   · 终态被迟到的 `in_progress` 帧打回（只有 omp 有防回退台账，注释记载「实测挂死」）。
 *
 * 本模块把这些**结构性地**收口：调用方无法再写出擦键的 content、无法漏调行数补算、
 * 无法把虚拟路径塞进 locations、无法用空 id 建卡。
 *
 * **刻意不做的事**（属协议知识，留在适配器）：
 *   · `toolKind` / `status` 的**引擎词表映射**（各家词汇互不相交：codex `inProgress`
 *     vs omp `awaiting_confirmation` vs opencode `running`）——本模块只接受**已归一化**的值；
 *   · 子代理生命周期状态机、回执文本解析、`displayView` 之类的上游投影；
 *   · 「同一 part 反复到达算不算新帧」的传输层语义。
 */

import { randomUUID } from 'node:crypto';
import type { EngineEvent, ToolCallContent, ToolCallStatus } from '@shared/types';
import { shellCommandTitle } from '@shared/shellCommand';
import { filterLocations } from '@shared/virtualPath';
import { fillEditCounts } from './editCounts';

/** `tool.upsert` 事件类型（`EngineEvent` 联合的成员）。 */
export type ToolUpsertEvent = Extract<EngineEvent, { type: 'tool.upsert' }>;

/**
 * 合成工具卡 id —— **跨适配器代、跨进程全局唯一**，绝不用适配器局部计数器或墙钟合成。
 *
 * 事故（2026-10-02 用户实测，会话「DSH标准模式对接可行性评估」）：claude/omp 的压缩卡
 * 用 `compact-<适配器局部 turnId>` 合成 id，而适配器代是**每次唤醒重建**的（空闲收口/
 * 崩溃热重启），局部 turnId 从 1 重计；`SessionManager.withSessionTurnId` 只映射
 * turnId 字段、不映射 toolCallId。消息折叠（`@shared/messageFold` 的 tool.upsert 分支）
 * **只按 toolCallId 认卡**（不比对 turnId，跨回合配对是刻意契约），于是新压缩帧被并进
 * 几天前的旧卡：手机端点压缩后正文没有新卡、旧卡被就地改写、用量环却已刷新 —— 用户
 * 看到的「压缩没提示，再进来才发现确实压了」。
 *
 * 判据：凡「同一逻辑卡需多帧配对（in_progress → 终态）」或「跨回合/跨代复用同一 id 空间」
 * 的合成 id，一律经本函数取号，调用方把返回值存进适配器字段供配对帧复用。
 * 引擎原生 id（tool_use_id / callId / item.id）不在此列，照常原样透传。
 */
export function syntheticCardId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

/**
 * 引擎内部**虚拟命名空间**的路径判据（`agent://` `pr://` `local://` `xd://` `conflict://` …）。
 *
 * 真源在 `@shared/virtualPath`（渲染层不能 import 主进程模块，只有 shared 能被
 * 适配器 / SessionManager / changeTracker / 渲染层四者共用）。此处**原样再导出**，
 * 让「用 toolCard 构造卡片」的人不必额外记一个模块路径。
 */
export { VIRTUAL_URI_RE, isVirtualPath, filterLocations } from '@shared/virtualPath';

/**
 * `content` 的构造输入。**只有显式传入的字段才会建键** —— 这是本模块的核心纪律：
 * 渲染层 `mergeToolContent` 走 `{...prev, ...next}` 浅合并，显式 `undefined` 会擦掉
 * 上一帧写入的同名键（`taskPrompt` / `subagent` / `progress` 三个键有保活补丁，其余
 * 18 个裸覆盖）。因此「有值才建键」必须在**产出侧**保证。
 *
 * `background` / `receipt` 是**三态**：`undefined` = 不建键（保持现状）；
 * `false` = 显式写 false（用于「终态翻回」——漏了会让卡永远挂着「派发回执」徽标）。
 */
export interface ToolCardContentInput {
  text?: string;
  diff?: { path?: string; oldText?: string; newText?: string };
  patch?: string;
  command?: string;
  /** 进行中已耗时（引擎自报；见 `ToolCallContent.elapsedMs`）。 */
  elapsedMs?: number;
  /** 子代理调用重试微标（见 `ToolCallContent.retry`）。 */
  retry?: ToolCallContent['retry'];
  /** 一批工具调用的一行摘要（见 `ToolCallContent.groupSummary`）。 */
  groupSummary?: string;
  matches?: number;
  exitCode?: number;
  changeKind?: 'add' | 'modify' | 'delete';
  additions?: number;
  deletions?: number;
  progress?: ToolCallContent['progress'];
  subagent?: ToolCallContent['subagent'];
  taskPrompt?: string;
  taskPromptTruncated?: boolean;
  taskPromptMissing?: boolean;
  autoApproved?: boolean;
  background?: boolean;
  receipt?: boolean;
  bgWait?: boolean;
  bgTracking?: 'live' | 'detached';
  images?: string[];
  workflow?: ToolCallContent['workflow'];
  /** Monitor 监控任务视图（见 `ToolCallContent.monitor`）。 */
  monitor?: ToolCallContent['monitor'];
  /** 代码评审结论（见 `ToolCallContent.findings`）。 */
  findings?: ToolCallContent['findings'];
  /** 技能提案（见 `ToolCallContent.skillProposals`）。 */
  skillProposals?: ToolCallContent['skillProposals'];
}

/**
 * 组装 `ToolCallContent`：只建**有值**的键，并在返回前统一补算编辑行数。
 *
 * 返回 `undefined` 表示「这一帧没有任何 content 内容」——调用方据此**不建 content 键**
 * （而非建一个空对象），与既有各家的 `Object.keys(c).length > 0 ? c : undefined` 同义。
 * 例外：`receipt: false` / `background: false` 这类**显式翻回**必须建键，故只要有任何
 * 非 undefined 入参就一定产出对象。
 */
export function buildToolContent(input: ToolCardContentInput): ToolCallContent | undefined {
  const out: ToolCallContent = {};
  const put = <K extends keyof ToolCallContent>(k: K, v: ToolCallContent[K] | undefined): void => {
    if (v !== undefined) out[k] = v;
  };

  put('text', input.text);
  put('patch', input.patch);
  put('command', input.command);
  put('elapsedMs', input.elapsedMs);
  put('retry', input.retry);
  put('groupSummary', input.groupSummary);
  put('matches', input.matches);
  put('exitCode', input.exitCode);
  put('changeKind', input.changeKind);
  put('additions', input.additions);
  put('deletions', input.deletions);
  put('progress', input.progress);
  put('subagent', input.subagent);
  put('taskPrompt', input.taskPrompt);
  put('taskPromptTruncated', input.taskPromptTruncated);
  put('taskPromptMissing', input.taskPromptMissing);
  put('autoApproved', input.autoApproved);
  put('background', input.background);
  put('receipt', input.receipt);
  put('bgWait', input.bgWait);
  put('bgTracking', input.bgTracking);
  put('images', input.images);
  put('workflow', input.workflow);
  put('monitor', input.monitor);
  put('findings', input.findings);
  put('skillProposals', input.skillProposals);

  // diff 的嵌套字段同样「有值才建键」（claude / omp / KAP 都有嵌套 undefined 的历史）。
  // `path` 是全形态**必填**（`ToolCallContent['diff'].path: string`），故这里必有键；
  // `?? ''` 只是类型兜底 —— 各适配器都只在拿到 path 时才构造 diff（无 path 就不建 diff），
  // 所以「先发带 path 的 diff、后发不带 path 的 diff」这条擦键路径构造不出来。
  if (input.diff !== undefined) {
    const d: NonNullable<ToolCallContent['diff']> = { path: input.diff.path ?? '' };
    if (input.diff.oldText !== undefined) d.oldText = input.diff.oldText;
    if (input.diff.newText !== undefined) d.newText = input.diff.newText;
    out.diff = d;
  }

  // 引擎已自报行数的（opencode）不覆盖 —— fillEditCounts 内部保证。
  // 只在**至少一侧有正文**时才补算：两侧都缺（path-only diff，无内容可算）时
  // `countEditLines('', '')` 会得出 0/0，凭空给卡面挂上 `+0 −0` 噪声。
  const diffHasSides =
    input.diff !== undefined && (input.diff.oldText !== undefined || input.diff.newText !== undefined);
  if (diffHasSides) fillEditCounts(out);

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 终态防回退台账。
 *
 * 引擎侧的 `tool_call_update` 常把状态**硬编码**为进行中（omp 的 ACP mapper 对一切
 * update 都发 `in_progress`），于是后台完成回执会把已 `completed` 的卡打回
 * 「Delegating…」并**永久挂住**（omp 注释里的实测事故）。本台账记住首个终态，
 * 迟到的非终态帧不再改写 status（内容照常更新）。
 *
 * 只对**有迟到帧风险**的引擎接线（长连接 + 增量 update 型）；单帧全量型
 * （codex / dsh）与已有等价守卫的（opencode `partSent`）无需接入。
 */
export class SettledTools {
  private readonly settled = new Map<string, ToolCallStatus>();

  /**
   * 登记终态；非终态不入账。
   * **终态 → 终态 允许纠正**（如引擎先报 completed、随后因回执/超时改报 failed）——
   * 旧 omp 的手写台账就是这个语义（后到的终态覆盖先到的），只锁首个终态会把这类
   * 纠正永久冻住（对抗评审实测的行为差异）。被挡住的只有「**非终态**打回终态」。
   */
  mark(id: string, status?: ToolCallStatus): void {
    if (!status || !isTerminalStatus(status)) return;
    this.settled.set(id, status);
  }

  /**
   * 状态守卫：该 id 已锁定终态时，**非终态**一律返回锁定的终态（迟到帧打不回已完成）；
   * **新终态**照常放行并改锁（终态纠正）。调用方把返回值当作要写进事件的状态即可。
   */
  guard(id: string, status?: ToolCallStatus): ToolCallStatus | undefined {
    const locked = this.settled.get(id);
    if (locked === undefined) return status;
    if (isTerminalStatus(status)) {
      this.settled.set(id, status!);
      return status;
    }
    return locked;
  }

  /** 该 id 是否已锁定终态。 */
  has(id: string): boolean {
    return this.settled.has(id);
  }

  /** 撤销登记（登记被回滚时用，例如派发失败）。 */
  delete(id: string): void {
    this.settled.delete(id);
  }

  /** 清空（引擎重启 / 新回合起点自愈）。 */
  clear(): void {
    this.settled.clear();
  }
}

/** 终态判定（与渲染层「未终态工具卡在回合中断时标 canceled」的口径一致）。 */
export function isTerminalStatus(status: ToolCallStatus | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

/** 标题清洗策略：`always` = 一切卡（omp/kimi ACP/dsh 现状）；`execute-only` = 仅命令卡
 *  （claude/codex 现状）；`never` = 不清（opencode/antigravity 现状）。 */
export type TitleCleanPolicy = 'always' | 'execute-only' | 'never';

export interface ToolCardFrame {
  turnId: number;
  toolCallId: string;
  /** 引擎原始工具名（未归一化）。 */
  toolName?: string;
  /** 引擎原始标题（未清洗）——命令卡里通常就是整条命令行。 */
  title?: string;
  /** **已归一化**的 toolKind（映射表留适配器）。 */
  toolKind?: string;
  /** **已归一化**的 status（词表映射留适配器）。 */
  status?: ToolCallStatus;
  content?: ToolCallContent;
  locations?: readonly string[];
}

export interface ToolCardOpts {
  /** 会话 cwd —— 剥引擎自加的 `cd <cwd>;` 前缀用（路径不等于 cwd 时原样保留）。 */
  cwd?: string;
  /** 标题清洗策略，缺省 `'always'`。 */
  cleanTitle?: TitleCleanPolicy;
  /** 终态防回退台账（有迟到帧风险的引擎传入）。 */
  settled?: SettledTools;
  /** 该卡是否命令卡（决定 `execute-only` 策略下是否清洗）；缺省按 `toolKind === 'execute'` 判定。 */
  isExecute?: boolean;
}

/**
 * 构造一帧 `tool.upsert`。
 *
 * 返回 `undefined` 当且仅当 `toolCallId` 为空 —— 空 id 建卡会让渲染层就地刷新锚点失效
 * （每次 upsert 插新卡，一屏重复卡），且无从配对工具结果。
 */
export function buildToolCard(frame: ToolCardFrame, opts: ToolCardOpts = {}): ToolUpsertEvent | undefined {
  const id = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
  if (!id) return undefined;

  const isExecute = opts.isExecute ?? frame.toolKind === 'execute';
  const policy = opts.cleanTitle ?? 'always';
  const shouldClean = policy === 'always' || (policy === 'execute-only' && isExecute);

  const rawTitle = frame.title;
  const title =
    rawTitle !== undefined && rawTitle !== '' && shouldClean
      ? shellCommandTitle(rawTitle, { cwd: opts.cwd }) || rawTitle
      : rawTitle;

  const status = opts.settled ? opts.settled.guard(id, frame.status) : frame.status;
  // 登记终态放在守卫之后：本帧若已是终态，后续迟到帧即受保护。
  opts.settled?.mark(id, status);

  const event: ToolUpsertEvent = { type: 'tool.upsert', turnId: frame.turnId, toolCallId: id };
  // 空标题不建键：既有各家都靠 `|| undefined` / 条件展开规避，统一在此收口。
  if (title !== undefined && title !== '') event.title = title;
  if (frame.toolKind !== undefined) event.toolKind = frame.toolKind;
  if (frame.toolName !== undefined) event.toolName = frame.toolName;
  if (status !== undefined) event.status = status;

  const locations = filterLocations(frame.locations);
  if (locations) event.locations = locations;
  if (frame.content !== undefined) event.content = frame.content;

  return event;
}
