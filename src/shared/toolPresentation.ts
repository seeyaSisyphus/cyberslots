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
 *  · `joinsActivityGroup` —— 唯一入组判定（后台跨回合是唯一否决条件）；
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

import {
  projectBackgroundActivity,
  type BackgroundTaskView,
} from './backgroundTask';
import { isCompactionTitle } from './compaction';
import { extractXAgentToolName } from './mcpToolName';
import { isToolCallActive } from './toolCallActivity';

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
  bgFallbackSettled?: boolean;
  monitor?: unknown;
  skillProposals?: { items?: readonly unknown[] };
  task?: unknown;
  progress?: unknown;
  /** 部分投影把 diff/patch 平铺在顶层（手机端旧投影）；与 `content.*` 同义。 */
  diff?: { path?: string };
  patch?: string;
  content?: {
    text?: string;
    monitor?: unknown;
    progress?: unknown;
    skillProposals?: { items?: readonly unknown[] };
    images?: string[];
    background?: boolean;
    bgFallbackSettled?: boolean;
    /** 后台任务等待卡标记（kimi TaskOutput）：无 toolKind，靠它认 task 形态。 */
    bgWait?: boolean;
    /** 结构化 diff / patch（编辑结果的强信号）：即使 toolKind 落成 other 也按编辑卡呈现。 */
    diff?: { path?: string };
    patch?: string;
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
  const v = p as {
    transcript?: unknown;
    transcriptRef?: unknown;
    transcriptCount?: unknown;
    events?: unknown;
    tail?: unknown;
    activity?: unknown;
  };
  return (
    (Array.isArray(v.transcript) && v.transcript.length > 0) ||
    (typeof v.transcriptRef === 'string' && v.transcriptRef.length > 0) ||
    (typeof v.transcriptCount === 'number' && v.transcriptCount > 0) ||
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
  // 压缩标题启发式**只对无类型/兜底类生效**：`toolKind` 在场时它是权威分类，
  // 搜索 pattern / 命令原文以压缩标记开头（如 grep `正在压缩上下文`）不得把工具卡
  // 误判成压缩卡（会从活动组消失并伪造「已压缩」状态）。
  if (
    msg.toolKind === 'compact' ||
    ((msg.toolKind === undefined || msg.toolKind === 'other') && isCompactionTitle(msg.title))
  ) {
    return 'compact';
  }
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
  // 引擎给了结构化 diff 就是编辑结果：Qoder 的 ACP `kind` 恒为 `other`，且历史
  // 消息已把 `toolKind` 落成 `other`（2026-11-04 真机：Edit 卡退化成活动组普通行，
  // diff 明明在 content 里却不渲染）。只认 toolKind 会让存量会话永久不修，故 diff
  // 在场一律按编辑卡呈现；`toolKind === 'edit'` 仍是最直接的真源。
  if (msg.toolKind === 'edit' || name === 'edit' || msg.diff || msg.content?.diff || msg.patch || msg.content?.patch) {
    return 'edit';
  }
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

/** 带图片产物的工具（`read_image` / `generate_image` / 插件与 MCP 截图）：
 *  渲染层据此让该行**可展开** —— 缩略图随行折叠，不再以正文兄弟块常驻可见。 */
export function hasToolImages(msg: ToolPresentationView): boolean {
  return (msg.content?.images?.length ?? 0) > 0;
}

/**
 * 唯一入组判定：presentation ∈ {shell,line} 且非后台。
 *
 * 后台工具入组会让整组永久 active（`foldFinishedTurns` 对含进行中条目的组不折叠），
 * 同回合其余过程块再也进不了 Worked for，故仍否决。
 *
 * **带图工具入组**（2026-11-03 用户裁决）：图片是工具结果的呈现细节，不是打断
 * 过程流单独常驻的「正文兄弟块」。入组后缩略图只在该工具行展开时渲染
 * （`ToolLine` 把 `ToolImages` 放进行级折叠），组摘要折叠态不会露出，也就不存在
 * 「缩略图被组摘要吞掉」的问题。
 * 其余 7 类产物卡天然打断活动组（返回值自动为 false）。
 */
export function joinsActivityGroup(msg: ToolPresentationView): boolean {
  const p = toolPresentationOf(msg);
  if (p !== 'shell' && p !== 'line') return false;
  return !isBackgroundTool(msg);
}

/** 活动组内的工具类别（thinking 行不参与统计）。 */
export type ActivityCategory = 'command' | 'read' | 'search' | 'fetch' | 'agent' | 'other';

/** 活动组条目（turnFold 的组条目带 `kind`）。 */
export interface ActivityEntryView extends ToolPresentationView {
  kind: string;
  /** 思考行是否仍在流式写入（仅 `kind === 'thinking'` 使用）。 */
  streaming?: boolean;
  /** 文件类工具的路径（桌面/手机同字段）；read 去重与标签共用。 */
  locations?: readonly string[];
  diff?: { path?: string };
}

/**
 * 代理间消息类工具名（SendMessage / ListAgents）的唯一集合 —— 新增 agent 工具只改这里。
 * 匹配按**工具名**（小写），不认识的名字自然落到既有兜底路径，无需逐引擎登记。
 */
const AGENT_TOOL_NAMES = new Set(['sendmessage', 'listagents', 'send_message', 'list_agents']);

export function isAgentToolName(toolName: string | undefined): boolean {
  if (extractXAgentToolName(toolName) !== undefined) return true;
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
  /** 工具输出图片张数（`read_image` / `generate_image` / MCP 截图）。
   *  与 `reads` 互斥计数：图片不是「读了 N 个文件」，摘要必须如实说 image。 */
  images: number;
  others: number;
  /** 工具调用条数（不含 thinking 行）。 */
  total: number;
  failed: number;
}

/** read 路径内联选择器的一段（omp read 工具语法）：
 *  `N` / `N-M` / `N-` / `N+K` / `-N` / `1-10,20-30` / `raw` / `conflicts` / `img` /
 *  `L` 前缀与 `..` 别名 / 视频时间戳 `1h5m42s`。复合选择器由多段 `:` 拼接。 */
const READ_SELECTOR_SEGMENT =
  /^(?:raw|conflicts|img|-?L?\d+(?:(?:\.\.|[-+])L?\d*)?(?:\s*,\s*-?L?\d+(?:(?:\.\.|[-+])L?\d*)?)*|\d+(?:h\d+m?(?:\d+s)?|m\d+s|s))$/i;

/** 拆出 read 路径尾部的内联选择器：返回 `{ path, selector? }`（selector 不含前导 `:`）。
 *  仅 `artifact://`（旧会话）与 `local://`（omp 19.0.0+）内部 URL 参与剥离；
 *  `http(s)://` 等 URL 的 `:port` 原样保留。 */
export function splitReadSelector(path: string): { path: string; selector?: string } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) && !/^(?:artifact|local):\/\//i.test(path)) return { path };
  const segments: string[] = [];
  let out = path;
  for (;;) {
    const at = out.lastIndexOf(':');
    if (at <= 0) break;
    const seg = out.slice(at + 1);
    if (!READ_SELECTOR_SEGMENT.test(seg)) break;
    segments.unshift(seg);
    out = out.slice(0, at);
  }
  return segments.length ? { path: out, selector: segments.join(':') } : { path };
}

/** 剥掉 read 结果首行的 `[path#hash]` 信封：`#` 后是内容指纹，不是文件身份。
 *  指纹按**最后一个** `#` 切分（路径本身可含 `#`，如 `docs/C#.md`）。 */
export function unwrapReadTitle(raw: string): string {
  const trimmed = raw.trim();
  const inner = /^\[(.+)\]$/.exec(trimmed)?.[1];
  if (inner === undefined) return trimmed;
  const at = inner.lastIndexOf('#');
  if (at > 0 && /^#[0-9A-Fa-f]{3,}$/.test(inner.slice(at))) return inner.slice(0, at);
  return inner;
}

/** read 文件身份：剥信封 + 剥选择器 + 路径归一（分隔符 / `./` / 盘符大小写）。
 *  只认**路径形状**的标题；intent 短语与裸工具名返回 undefined（按调用计，
 *  绝不把不同文件误并）。 */
export function readPathIdentity(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const unwrapped = unwrapReadTitle(trimmed);
  const candidate = splitReadSelector(unwrapped).path.trim();
  if (!candidate) return undefined;
  const pathLike =
    /^\[/.test(trimmed) ||
    /[\\/]/.test(candidate) ||
    /^[A-Za-z]:/.test(candidate) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ||
    /^[^\s]+\.[A-Za-z0-9]{1,8}$/.test(candidate);
  if (!pathLike) return undefined;
  // 分隔符归一 + 折叠重复斜杠（保留 `://`）+ 剥 `./`；盘符路径按小写比较（Windows 大小写不敏感）。
  let out = candidate.replace(/\\/g, '/').replace(/([^:/])\/{2,}/g, '$1/').replace(/^\.\//, '');
  if (/^[A-Za-z]:\//.test(out)) out = out.toLowerCase();
  return out || undefined;
}

/** read 的文件身份：同一文件被读多次（全文 + 行区间）在摘要里只算一个文件。
 *  身份来源优先级：`locations[0]` → diff 路径 → title。 */
function readFileKey(e: ActivityEntryView): string | undefined {
  return readPathIdentity(e.locations?.[0] ?? e.diff?.path ?? e.title);
}

/** 只统计 `kind === 'tool_call'`：thinking 行不计入任何类别（否则会被算进 others）。
 *
 *  **带图工具按图片张数单独计数**（2026-11-03 用户裁决 + 契约 453 口径）：图片结果
 *  不是「读了 N 个文件」——按 file 计会把 `read_image` 读成 `Explored 1 file`（同图
 *  重复读还去重不了，属双错）。图片也不参与 `readFileKey` 去重（无路径身份），
 *  按实际看到的图片张数如实计数；组摘要因此天然带上 `N image(s)` 的发现入口。 */
export function summarizeActivity(entries: readonly ActivityEntryView[]): ActivityCounts {
  const counts: ActivityCounts = {
    commands: 0,
    reads: 0,
    searches: 0,
    fetches: 0,
    agents: 0,
    images: 0,
    others: 0,
    total: 0,
    failed: 0,
  };
  // read 按**唯一文件**计数（同一文件全文 + 行区间读两次 = 1 个文件）；其余类别按调用计。
  const readFiles = new Set<string>();
  for (const e of entries) {
    if (e.kind !== 'tool_call') continue;
    counts.total += 1;
    if (e.status === 'failed') counts.failed += 1;
    // 图片先于类别分流：带图工具不并入 read/other（否则摘要会说「file」/「tool」）。
    if (hasToolImages(e)) {
      counts.images += e.content?.images?.length ?? 0;
      continue;
    }
    switch (activityCategoryOf(e)) {
      case 'command':
        counts.commands += 1;
        break;
      case 'read': {
        const key = readFileKey(e);
        if (key && readFiles.has(key)) break;
        if (key) readFiles.add(key);
        counts.reads += 1;
        break;
      }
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

/** 活动组摘要的展示面：折叠头（默认）与展开后的完整分类。 */
export type ActivitySummaryMode = 'collapsed' | 'expanded';

/** 非零类别数：折叠头的「具体短语 vs N tool calls」与展开态是否出明细都看它。 */
function activeCategoryCount(counts: ActivityCounts): number {
  return [
    counts.commands,
    counts.reads,
    counts.images,
    counts.searches,
    counts.fetches,
    counts.agents,
    counts.others,
  ].filter((c) => c > 0).length;
}

/**
 * 展开态分类段（顺序即展示顺序）：
 * commands → files read → images → searches → fetches → agent queries → other tools。
 */
function categorySegments(counts: ActivityCounts): string[] {
  const segments: string[] = [];
  if (counts.commands > 0) segments.push(n(counts.commands, 'command', 'commands'));
  if (counts.reads > 0) segments.push(`${n(counts.reads, 'file', 'files')} read`);
  if (counts.images > 0) segments.push(n(counts.images, 'image', 'images'));
  if (counts.searches > 0) segments.push(n(counts.searches, 'search', 'searches'));
  if (counts.fetches > 0) segments.push(n(counts.fetches, 'fetch', 'fetches'));
  if (counts.agents > 0) segments.push(n(counts.agents, 'agent query', 'agent queries'));
  if (counts.others > 0) segments.push(n(counts.others, 'other tool', 'other tools'));
  return segments;
}

/**
 * 单类别折叠短语（动宾短语叙事体系）：commands / reads / images / searches / fetches / agents / others
 * 均带过去式完成动词（Ran / Read / Explored / Queried / Used）。调用方保证恰好一个类别非零。
 */
function singleCategorySummary(counts: ActivityCounts): string {
  if (counts.commands > 0) return `Ran ${n(counts.commands, 'command', 'commands')}`;
  if (counts.reads > 0) return `Read ${n(counts.reads, 'file', 'files')}`;
  if (counts.images > 0) return `Explored ${n(counts.images, 'image', 'images')}`;
  if (counts.searches > 0) return `Explored ${n(counts.searches, 'search', 'searches')}`;
  if (counts.fetches > 0) return `Explored ${n(counts.fetches, 'fetch', 'fetches')}`;
  if (counts.agents > 0) return `Queried ${n(counts.agents, 'agent', 'agents')}`;
  return `Used ${n(counts.others, 'tool', 'tools')}`;
}

/**
 * 活动组摘要（动宾短语叙事体系：完成态动词 + 宾语；展开态出同位语分类清单）。
 *
 * `collapsed`（折叠头）：单类别保留具体述职动词（`Ran 1 command` / `Read 1 file` /
 * `Explored 1 image` / …）；多类别统一汇报动作总览 `Used N tools` —— 分类数字之和
 * 因 read 按唯一文件去重会小于 `counts.total`，不得求和（契约 453）。
 * `expanded`（展开态）：仅多类别输出完整非零分类清单（同位语细分），段序见 `categorySegments`；
 * 单类别展开为空串（头部已给同义短语，不再重复一行），零类别同样为空。
 * `total === 0` 两种模式都返回空串（渲染端不得因此渲染空行）。
 */
export function formatActivitySummary(counts: ActivityCounts, mode: ActivitySummaryMode = 'collapsed'): string {
  if (counts.total === 0) return '';
  const categories = activeCategoryCount(counts);
  if (mode === 'expanded') return categories > 1 ? categorySegments(counts).join(' · ') : '';
  if (categories === 1) return singleCategorySummary(counts);
  // 零类别但 total > 0 是手工构造的病态计数：仍报真实调用数，不产空头部。
  return `Used ${n(counts.total, 'tool', 'tools')}`;
}

/** 组图标与进行态动词（已收口折叠头用）：有命令走 shell，否则 explore。 */
export function activityLeadKind(counts: ActivityCounts): 'shell' | 'explore' {
  return counts.commands > 0 ? 'shell' : 'explore';
}

/** 会话是否仍有后台工作在跑：引擎挂起计数（alive + pending > 0）或台账存在非终态任务。 */
export function hasActiveBackgroundWork(
  bg?: { alive: number; pending: number } | null,
  tasks?: readonly (Pick<BackgroundTaskView, 'status'> & Partial<Pick<BackgroundTaskView, 'kind' | 'owner'>>)[] | null,
): boolean {
  return projectBackgroundActivity({
    bgAlive: bg?.alive,
    bgPending: bg?.pending,
    tasks,
  }).anyActive;
}

/** 阻塞等待型工具名（不是命令执行、也不是文件探索；用于把活动窗头从 Running/Exploring 切到 Waiting）。 */
const WAIT_TOOL_RE = /^(?:wait|wait_agents?|wait_tasks?|wait_?for(?:_[a-z0-9_]+)?|waitfor[a-z0-9_]*|task_?output)$/;

/** 判定工具条目是否属于「等待外部/后台任务」而非自主推进（命令始终以 command 为准）。 */
export function isWaitToolEntry(entry: ToolPresentationView): boolean {
  if (entry.toolKind === 'execute') return false;
  if (entry.content?.bgWait === true) return true;
  if (extractXAgentToolName(entry.toolName) === 'agent_wait') return true;
  const name = (entry.toolName ?? '').trim().toLowerCase();
  if (!name) return false;
  return WAIT_TOOL_RE.test(name) || name === 'sleep';
}

export type ActivityWindowMode = 'running' | 'exploring' | 'waiting' | 'working' | 'awaiting';

export interface ActivityWindowHeaderState {
  mode: ActivityWindowMode;
  /** 活动窗顶栏状态词：Running / Exploring / Waiting / Working / Waiting for approval。 */
  label: string;
  /** 左侧状态槽是否渲染品牌星芒 spinner（awaiting 停用旋转，改为静态琥珀点）。 */
  spinning: boolean;
  /** 状态文案是否带 `.activity-text` 双层流光（awaiting 为静态警示，不流光）。 */
  shimmer: boolean;
  /** 1px 分隔线是否带 `.tool-scan` 流动光斑（仅真实进行中扫描，等待/间隙/审批退为静态线）。 */
  scanning: boolean;
  /** 右侧计时器是否按秒递增（仅真实运行期走表；等待/间隙/审批停止计时，保留当前已计时间不动）。 */
  tickElapsed: boolean;
}

export interface ActivityWindowHeaderOptions {
  awaiting?: boolean;
  bgActive?: boolean;
}

function isActivityEntryActive(e: ActivityEntryView): boolean {
  return e.kind === 'tool_call' ? isToolCallActive(e) : Boolean(e.streaming);
}

/**
 * 活动窗顶栏单一真源：按「真实在途条目 + 会话审批 + 后台任务」推导 4 类 5 态，
 * 避免所有工具已结束仅靠 holdOpen 驻留或阻塞等待时仍假报 Running + 扫描线 + 走表。
 */
export function resolveActivityWindowHeader(
  entries: readonly ActivityEntryView[],
  options: ActivityWindowHeaderOptions = {},
): ActivityWindowHeaderState {
  if (options.awaiting) {
    return {
      mode: 'awaiting',
      label: 'Waiting for approval',
      spinning: false,
      shimmer: false,
      scanning: false,
      tickElapsed: false,
    };
  }
  const activeEntries = entries.filter(isActivityEntryActive);
  if (activeEntries.length > 0) {
    const activeTools = activeEntries.filter((e) => e.kind === 'tool_call');
    const hasStreamingThinking = activeEntries.some((e) => e.kind !== 'tool_call');
    if (activeTools.length > 0 && !hasStreamingThinking && activeTools.every(isWaitToolEntry)) {
      return {
        mode: 'waiting',
        label: 'Waiting',
        spinning: true,
        shimmer: true,
        scanning: false,
        tickElapsed: false,
      };
    }
    // 动词只看**当前仍在跑的工具**：前一条 bash 已结束、此刻只剩 read 在跑时
    // 回落到 Exploring，不再粘死在 Running。
    const hasActiveCommand = activeTools.some((t) => !isWaitToolEntry(t) && activityCategoryOf(t) === 'command');
    return {
      mode: hasActiveCommand ? 'running' : 'exploring',
      label: hasActiveCommand ? 'Running' : 'Exploring',
      spinning: true,
      shimmer: true,
      scanning: true,
      tickElapsed: true,
    };
  }
  if (options.bgActive) {
    return {
      mode: 'waiting',
      label: 'Waiting',
      spinning: true,
      shimmer: true,
      scanning: false,
      tickElapsed: false,
    };
  }
  return {
    mode: 'working',
    label: 'Working',
    spinning: true,
    shimmer: true,
    scanning: false,
    tickElapsed: false,
  };
}

/** 活动窗右侧计数/计时文案：`N steps · Xs`（0 步仅 `Xs`）；等待/间隙/审批不再隐藏时间，保持冻结值展示。 */
export function formatActivityWindowMeta(steps: number, elapsedText: string): string {
  const stepText = steps > 0 ? `${steps} ${steps === 1 ? 'step' : 'steps'}` : '';
  if (!elapsedText) return stepText;
  return stepText ? `${stepText} · ${elapsedText}` : elapsedText;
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
