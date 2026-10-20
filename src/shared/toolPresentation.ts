/**
 * toolPresentation — 工具结果的呈现分类与活动组摘要（双端唯一真源，纯函数零平台依赖）。
 *
 * 为什么要有这一份：两端（桌面 `MessageItem` / 手机 `TurnParts`）过去各自用
 * `isWorkflowTool` / `isTaskTool` / `isTeamRosterTool` 等本地判定做 dispatch，
 * `turnFold` 又另有一份「哪些工具入组」的集合。结果是同一个工具在三个地方
 * 有三种归属：ListAgents 被 early-return 成独立卡片，`groupKindOf` 又只认
 * read/search/fetch 与 execute，卡片因此把「Ran 3 commands」切成两段。
 *
 * 本文件把**类别（分派）**、**入组资格**、**活动组摘要**收敛成一份：
 *  · `toolPresentationOf` —— 两端 dispatch 的 switch 唯一来源；
 *  · `isResidentPresentation` —— 折进 Worked for 会藏掉交互入口的常驻卡门控；
 *  · `joinsActivityGroup` —— 唯一入组判定（含后台/带图两个否决条件）；
 *  · `activityCategoryOf` / `summarizeActivity` / `formatActivitySummary` —— 连续活动
 *    组的类别、计数与英文摘要（单复数、混合、只有 agent 都在这里）。
 *
 * 扩展面（如实写清）：新增一种「产物卡」类型仍需动 4 个接点 —— `ToolPresentation`
 * 联合、`toolPresentationOf` 分派、两端 switch、`isResidentPresentation`（仅常驻卡
 * 需要）；它若不满足 `shell|line` 会自动打断活动组，无需再改分组逻辑。新增一个
 * line/agent 工具只需登记 `isAgentToolName` 或工具名→类别映射，不再碰 turnFold。
 *
 * 边界：本文件只依赖 shared 内部纯逻辑（compaction），不触 react / DOM / node /
 * 三方包（守门脚本 R2 强制）。
 */

import { isCompactionTitle } from './compaction';

/** 工具结果的呈现形态：七类卡片 + 命令卡 + 默认工具行。 */
export type ToolPresentation =
  | 'monitor'
  | 'workflow'
  | 'task'
  | 'review'
  | 'skillProposal'
  | 'compact'
  | 'edit'
  | 'shell'
  | 'line';

/**
 * 结构类型：兼容两端消息形状（桌面 `content.*` / 手机顶层投影双载体）。
 * 只声明呈现判定真正读取的字段，调用方传完整消息即可。
 */
export interface ToolPresentationView {
  toolName?: string;
  toolKind?: string;
  title?: string;
  status?: string;
  detail?: string;
  background?: boolean;
  monitor?: unknown;
  skillProposals?: { items?: readonly unknown[] };
  task?: unknown;
  progress?: unknown;
  content?: {
    text?: string;
    monitor?: unknown;
    progress?: unknown;
    skillProposals?: { items?: readonly unknown[] };
    images?: string[];
    background?: boolean;
    /** 后台任务等待卡标记（kimi TaskOutput）：无 toolKind，靠它认 task 形态。 */
    bgWait?: boolean;
  };
}

const itemsLength = (v: { items?: readonly unknown[] } | undefined): number => v?.items?.length ?? 0;

/** 结构化过程判定：`transcript / events / tail` 任一非空数组、或 `activity` 在场。
 *  裸 `line` 不算 —— kimi `tool.progress` 会给普通命令卡写流式末行（输出以 \n
 *  结尾时落库恒为 `{line: ''}`），若认 line 为 task 依据，命令卡会被误判成
 *  子代理任务卡（双端大卡，2026-10-20 用户报障实测：某 kimi 会话 17/17 张
 *  Bash 卡全中招）。空数组同样不算（真实落库存在 `{line:'', tail:[]}`）。 */
function hasStructuredProgress(p: unknown): boolean {
  if (!p || typeof p !== 'object') return false;
  const v = p as { transcript?: unknown; events?: unknown; tail?: unknown; activity?: unknown };
  return (
    (Array.isArray(v.transcript) && v.transcript.length > 0) ||
    (Array.isArray(v.events) && v.events.length > 0) ||
    (Array.isArray(v.tail) && v.tail.length > 0) ||
    v.activity != null
  );
}

/**
 * 呈现分派（**固定顺序即优先级**，同时命中多类时取第一个）：
 * monitor → workflow → review → skillProposal → compact → task → edit → shell → line。
 *
 * 顺序等价于两端现有 dispatch：桌面先看 `content.monitor`、手机先看顶层 `monitor`
 * （这里两者都认）；skillProposal 兼容桌面 `content.skillProposals` 与手机顶层
 * `skillProposals` 两种数据载体。唯一刻意差异是「同一条消息同时带 monitor 与
 * skillProposals」这类病态重叠 —— 真实帧不同时携带两者，以本顺序为准。
 */
export function toolPresentationOf(msg: ToolPresentationView): ToolPresentation {
  if (msg.monitor ?? msg.content?.monitor) return 'monitor';
  const name = (msg.toolName ?? '').toLowerCase();
  if (msg.toolKind === 'workflow' || name === 'workflow') return 'workflow';
  if (msg.toolKind === 'review') return 'review';
  if (
    msg.toolKind === 'skill_proposal' ||
    itemsLength(msg.content?.skillProposals) > 0 ||
    itemsLength(msg.skillProposals) > 0
  ) {
    return 'skillProposal';
  }
  if (msg.toolKind === 'compact' || isCompactionTitle(msg.title)) return 'compact';
  if (
    msg.toolKind === 'task' ||
    name === 'task' ||
    // 等待卡无 toolKind、靠标记认 task 形态（kimi TaskOutput，content.bgWait）。
    !!msg.content?.bgWait ||
    // 结构化过程才算 task；裸 progress.line 不算（见 hasStructuredProgress 注释）。
    // 双载体：桌面在 content.progress，手机投影可能平铺在顶层（与 monitor/task 同款）。
    hasStructuredProgress(msg.progress) ||
    hasStructuredProgress(msg.content?.progress) ||
    !!msg.task
  ) {
    return 'task';
  }
  if (msg.toolKind === 'edit') return 'edit';
  if (msg.toolKind === 'execute') return 'shell';
  return 'line';
}

/** 常驻卡：折进 Worked for 会藏掉交互入口（压缩卡 / 技能提案卡）。 */
export function isResidentPresentation(p: ToolPresentation): boolean {
  return p === 'compact' || p === 'skillProposal';
}

/** 后台跨回合工具：手机投影顶层 `background` / 桌面 `content.background`。 */
export function isBackgroundTool(msg: ToolPresentationView): boolean {
  return msg.background === true || msg.content?.background === true;
}

/** 带图片产物的工具：缩略图在组摘要态不可见，禁止入组。 */
export function hasToolImages(msg: ToolPresentationView): boolean {
  return (msg.content?.images?.length ?? 0) > 0;
}

/**
 * 唯一入组判定：presentation ∈ {shell,line} 且非后台、非带图。
 *
 * 后台工具入组会让整组永久 active（`foldFinishedTurns` 对含进行中条目的组不折叠），
 * 同回合其余过程块再也进不了 Worked for；带图工具的缩略图会被组摘要吞掉。
 * 其余 7 类产物卡天然打断活动组（返回值自动为 false）。
 */
export function joinsActivityGroup(msg: ToolPresentationView): boolean {
  const p = toolPresentationOf(msg);
  if (p !== 'shell' && p !== 'line') return false;
  return !isBackgroundTool(msg) && !hasToolImages(msg);
}

/** 活动组内的工具类别（thinking 行不参与统计）。 */
export type ActivityCategory = 'command' | 'read' | 'search' | 'fetch' | 'agent' | 'other';

/** 活动组条目（turnFold 的组条目带 `kind`）。 */
export interface ActivityEntryView extends ToolPresentationView {
  kind: string;
}

/**
 * 代理间消息类工具名（SendMessage / ListAgents）的唯一集合 —— 新增 agent 工具只改这里。
 * 匹配按**工具名**（小写），不认识的名字自然落到既有兜底路径，无需逐引擎登记。
 */
const AGENT_TOOL_NAMES = new Set(['sendmessage', 'listagents']);

export function isAgentToolName(toolName: string | undefined): boolean {
  return AGENT_TOOL_NAMES.has((toolName ?? '').toLowerCase());
}

/** 工具 → 活动组类别；`execute` 判定优先于工具名（命令即使叫 agent 也是命令）。 */
export function activityCategoryOf(msg: ToolPresentationView): ActivityCategory {
  const kind = msg.toolKind;
  if (kind === 'execute') return 'command';
  if (kind === 'read') return 'read';
  if (kind === 'search') return 'search';
  if (kind === 'fetch') return 'fetch';
  if (isAgentToolName(msg.toolName)) return 'agent';
  return 'other';
}

export interface ActivityCounts {
  commands: number;
  reads: number;
  searches: number;
  fetches: number;
  agents: number;
  others: number;
  /** 工具调用条数（不含 thinking 行）。 */
  total: number;
  failed: number;
}

/** 只统计 `kind === 'tool_call'`：thinking 行不计入任何类别（否则会被算进 others）。 */
export function summarizeActivity(entries: readonly ActivityEntryView[]): ActivityCounts {
  const counts: ActivityCounts = {
    commands: 0,
    reads: 0,
    searches: 0,
    fetches: 0,
    agents: 0,
    others: 0,
    total: 0,
    failed: 0,
  };
  for (const e of entries) {
    if (e.kind !== 'tool_call') continue;
    counts.total += 1;
    if (e.status === 'failed') counts.failed += 1;
    switch (activityCategoryOf(e)) {
      case 'command':
        counts.commands += 1;
        break;
      case 'read':
        counts.reads += 1;
        break;
      case 'search':
        counts.searches += 1;
        break;
      case 'fetch':
        counts.fetches += 1;
        break;
      case 'agent':
        counts.agents += 1;
        break;
      default:
        counts.others += 1;
    }
  }
  return counts;
}

/** 英文单位词（双端共用的活动组摘要；不新增 i18n 键）。 */
const n = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * 活动组摘要（英文短词，与既有 `Ran` / `Explored` 口径一致）。
 *
 * 段序固定：commands → reads → searches → fetches → agents → others。
 * 首段动词只有一条二分规则：
 *  · commands > 0 → `Ran N commands`，其后各段裸词；
 *  · commands === 0 且 read/search/fetch > 0 → 整段以 `Explored ` 开头；
 *  · 否则无动词（agent-only / others-only / 混合）。
 * `total === 0` 返回空串（渲染端不得因此渲染空行）。
 */
export function formatActivitySummary(counts: ActivityCounts): string {
  if (counts.total === 0) return '';
  const segments: string[] = [];
  if (counts.commands > 0) segments.push(n(counts.commands, 'command', 'commands'));
  if (counts.reads > 0) segments.push(n(counts.reads, 'file', 'files'));
  if (counts.searches > 0) segments.push(n(counts.searches, 'search', 'searches'));
  if (counts.fetches > 0) segments.push(n(counts.fetches, 'fetch', 'fetches'));
  if (counts.agents > 0) segments.push(n(counts.agents, 'agent query', 'agent queries'));
  if (counts.others > 0) segments.push(n(counts.others, 'tool', 'tools'));
  const explored = counts.commands === 0 && counts.reads + counts.searches + counts.fetches > 0;
  const prefix = counts.commands > 0 ? 'Ran ' : explored ? 'Explored ' : '';
  return `${prefix}${segments.join(' · ')}`;
}

/** 组图标与进行态动词：有命令走 shell（Running），否则 explore（Exploring）。 */
export function activityLeadKind(counts: ActivityCounts): 'shell' | 'explore' {
  return counts.commands > 0 ? 'shell' : 'explore';
}

/**
 * 穷尽性守卫：两端 dispatch 的 `switch` 之后调用。
 *
 * 新增 `ToolPresentation` 成员而某端漏接线时，`value` 不再是 `never`，**typecheck
 * 直接报错** —— 否则新卡会静默走 `default` 降级成工具行（既无类型错误也无测试红灯）。
 * 运行时不可达；保留 throw 只为防御（例如老 bundle 与新 shared 混跑）。
 */
export function assertNever(value: never): never {
  throw new Error(`unhandled tool presentation: ${String(value)}`);
}
