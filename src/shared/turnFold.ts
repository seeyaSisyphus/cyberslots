/**
 * turnFold — 回合流构建与「Worked for」折叠（双端唯一真源，纯函数零平台依赖）。
 *
 * 来源：桌面 MessageList 的 buildStream / foldFinishedTurns / hasVisibleActivity
 * 与 MessageItem 的 toolLabel，以及手机端同构移植（含 todo 工具行跳过、围栏
 * 碎片跳过两处共同修正）。抽取前用 60 组语料对拍两端实现，输出序列逐项相等；
 * 统一入组后新增 2 组语料（后台命令 / agent 混合）共 62 组（见 turnFold.test.ts；
 * 录制脚本已删除）。
 *
 * buildStream（桌面同款规则）：
 *  - 跳过：空 plan、会话级/无回合 plan、已定稿空 text、作答过的授权/提问、
 *    todo 工具行、裸 ``` / ~~~ 围栏碎片（会切断工具分组）；
 *  - 一段连续的活动工具（shell + line）聚成**一个**组；产物卡（workflow/task/
 *    review/edit/monitor/compact/skillProposal）独立渲染并打断分组；后台跨回合
 *    工具不入组（会永久 active），带图工具照常入组且缩略图随行级折叠
 *    （见 @shared/toolPresentation）；
 *  - 相邻活动组合并；紧邻组前的 thinking 回拉并入组头（Thought 行开头）；
 *    工具间隙的思考并入所在组尾（不切断分组）。
 *
 * foldFinishedTurns：回合级二次折叠 —— 只对已有 turn_end 的回合生效：
 * 过程块归入一个「Worked for Xm Xs」可展开行；trailing text（最终结论）、
 * plan 文档卡、error/system/user 气泡保持可见。进行中回合永不折叠。
 * 用户主动停止的回合（isUserStoppedTurn）不折叠 —— 停止即「保留现场」：
 * 喊停多半是要检查干到哪一步，过程块原地保留（工具组/思考块自带二级摘要，
 * 不会全文摊开），统计行同口径显示「已停止」。
 *
 * 第二层（终态任务链）：后台 subagent / tower / goal 自发接续会让一条用户
 * 指令跨多个物理回合；每个回合结束仍按上面的规则各自折成自己的 Worked for
 * （过程态保持现状）。当整条链真正终态时，再把各阶段过程与只读待办快照
 * 整体收进一个外层 Worked for；展开外层，里面逐项就是原来各阶段（各自的
 * 内层 Worked for 原样保留）。最终回合的 trailing text 与统计行留在外层
 * 之外作为交付结论。识别条件与兜底见 foldSegment 注释。
 *
 * 边界：本文件只依赖 shared 内部纯逻辑（mdFence / compaction / toolPresentation），
 * 不触 react / DOM / node / 三方包（守门脚本 R2 强制）。mergeStreamEcho（手机端流式回显对齐 + 思考
 * 收尾）为手机端专有，留在 mobile/src/components/turnFold.ts。
 */

import { isEngineBookkeepingText, isFenceOnlyText } from './mdFence';
import { isToolCallActive, type ToolCallActivityView } from './toolCallActivity';
import { isAbortingTurnStopReason } from './steerPolicy';
import { isResidentPresentation, joinsActivityGroup, toolPresentationOf, type ToolPresentationView } from './toolPresentation';
import type { SessionLinkSystemNotice } from './sessionLink';
import { parseSessionLinkReturnEnvelope } from './sessionLinkReturn';

export {
  agentMessageDetail,
  agentMessageView,
  collapseSnapshotRuns,
  parseAgentRoster,
  snapshotSignature,
  toolGroupSummary,
  toolLabel,
  type AgentMessageView,
  type AgentRoster,
  type CollapsedRow,
  type RosterMember,
} from './turnFoldLabels';

/** 折叠流构建所需的最小消息结构（UnifiedMessage / RemoteMessage 共有字段子集）。 */
export interface StreamMsg {
  kind: string;
  id: string;
  turnId: number;
  text?: string;
  streaming?: boolean;
  planDoc?: boolean;
  continuedAfterStop?: 'todo_reminder';
  sessionLevel?: boolean;
  entries?: Array<{ content: string; status: string; priority?: string }>;
  question?: string;
  answeredOptionId?: string;
  /** system 消息的结构化语义：bgDone = 后台任务完成公告（外层任务链折叠时
   *  作为过程时间线的一部分收进外层，不能留在主流程里打断最终交付）；
   *  sessionLink = 跨对话委派/回传审计卡（始终作为系统卡留在主流程）。 */
  notice?: { type: 'bgDone'; names: string[]; count: number } | SessionLinkSystemNotice;
  toolName?: string;
  toolKind?: string;
  status?: string;
  bgFallbackSettled?: boolean;
  content?: ToolPresentationView['content'];
  task?: ToolCallActivityView['task'];
  /** turn_end 的收尾方式：'cancelled'/'interrupted' = 用户主动停止（折叠门控与
   *  统计行「已停止」前缀的共用判据，见 isUserStoppedTurn）。 */
  stopReason?: string;
  /** turn_end 收尾时引擎侧是否仍有未完结的后台工作。与 `backgroundKind`
   *  一起构成「本回合是否是整条自动接续任务链的终点」的唯一持久判据：
   *  - 终态回合的 `backgroundPending !== true` 才允许把前序阶段收进外层
   *    Worked for；true = 还有任务在跑/待接续，必须保持各阶段独立可读。
   *  - 旧消息缺省（undefined）= 引擎未上报，按「无后台挂起」处理（契约
   *    199 的缺省语义），但 `stopReason='background'` 仍需 `backgroundKind`
   *    证明引擎不会再自起下一轮，否则不折叠（goal 活跃续跑）。 */
  backgroundPending?: boolean;
  /** background 回合细分：'task' / 'goal-idle' = 引擎不会再自起下一轮，
   *  'compact' = 压缩回合；缺省 = goal 活跃，引擎还会继续自起。 */
  backgroundKind?: 'compact' | 'goal-idle' | 'task';
  /** turn.ended 的权威用户停止盖章。与 stopReason 解耦：claude 等引擎在
   *  异步子代理挂起窗/注入回合被 interrupt 时仍可能按 end_turn/background
   *  收尾，stopReason 不可靠；本字段为 true 时任何折叠都必须保留现场。 */
  userStopped?: boolean;
  durationMs?: number;
  createdAt?: number;
}

/** 用户主动停止的回合收尾词汇（omp/codex 'cancelled'、claude 'interrupted'）。
 *  消费点：foldFinishedTurns 的「中断回合不折叠」门控 + 双端统计行「已停止」
 *  前缀（桌面 MessageItem TurnStats / 手机 TurnParts）——判据只许这一份。 */
export function isUserStoppedTurn(stopReason: string | undefined): boolean {
  return stopReason === 'cancelled' || stopReason === 'interrupted';
}

/** foldFinishedTurns 的可选上下文。 */
export interface FoldFinishedTurnsOptions {
  /** **流尾段专用兜底**：当前会话已消停（无运行回合、无后台任务）时，允许
   *  ① 把 `backgroundKind` / `backgroundPending` 均缺失的历史 background 回合
   *  当作任务链终点（新消息只要带任一精确字段，本开关不参与判定）；② 把
   *  终局后的迟到 `bgDone` 公告按迟到处理、留在外层之外。仅作用于其后没有
   *  更新用户消息的流尾段 —— 其后已有更新用户消息的段已永久闭合，按该
   *  持久事实直接放行，不消费本开关：否则入场 warmUp 的 starting 窗口 /
   *  陈旧 status 投影会让历史折叠形态先展开再收起（公告卡/时间线闪变）。 */
  taskRunSettled?: boolean;
  /** 会话当前是否有活跃 goal。旧消息兜底与「goal 活跃时 backgroundKind
   *  缺省」的终态推断都必须排除它，否则会在两轮 goal 之间提前折叠。
   *  同 taskRunSettled：只对流尾段生效，已闭合的历史段不消费。 */
  goalActive?: boolean;
  /** 会话是否有在途自动重试。语义同 goalActive（仅流尾段生效）。 */
  retryPending?: boolean;
  /** 允许生成外层任务链折叠；移动端存在分页 gap 时置 false，避免跨缺口
   *  把不连续的回合误认为同一回合链，也保护 gap 回填锚点。 */
  allowTaskRunFold?: boolean;
  /** 宿主回合是否**真实在途**（running / awaiting）；默认 false。
   *
   *  仅与 `hasTailOpenActivityGroup(messages)` 同时成立时，给最末 `tools`
   *  渲染项打 `holdOpen: true`。冷启动 `starting`、发送前瞬态以及
   *  idle / closed / error 都**不得**传 true —— 否则历史缺 `turn_end` 的
   *  会话会被误判成仍在运行。 */
  turnActive?: boolean;
}

/** 工具调用所需的最小结构：locations / title / toolKind，diff 路径两形态皆容。
 *  `content.text` = 引擎回的结果正文（代理消息类的行标签要从它里面读字段）。 */
export interface ToolCallView extends StreamMsg {
  title: string;
  toolKind: string;
  /** 手机端结果正文载体（与 `content.text` 同口径；桌面保留 `content.text`）。 */
  detail?: string;
  /** 手机端命令原文载体（与 `content.command` 同口径）。 */
  command?: string;
  locations?: string[];
  content?: { text?: string; command?: string; diff?: { path: string; oldText?: string; newText?: string } };
  diff?: { path: string; oldText?: string; newText?: string };
}

/** 工具组条目：思考行或工具调用（思考可回拉/并入组内）。以调用方消息类型
 *  收口，保证组内条目仍可下钻到端内消息的完整字段（content/toolCallId 等）。 */
export type GroupEntryOf<T> = Extract<T, { kind: 'thinking' } | { kind: 'tool_call' }>;

export interface StreamMsgItemOf<T> {
  type: 'msg';
  msg: T;
}

export interface ToolGroupItemOf<T> {
  type: 'tools';
  id: string;
  entries: Array<GroupEntryOf<T>>;
  /**
   * @deprecated 兼容派生字段（仅存量测试/老消费者读取）。
   * 真源是 `@shared/toolPresentation` 的 `summarizeActivity` / `activityLeadKind`：
   * 组的摘要、图标与进行态动词一律由 entries 现算，**严禁**读本字段做分派或摘要。
   *
   * **显式例外（不是「以后删」的口头欠账）**：唯一读者是
   * `test/turnFold.skillProposal.test.ts`，该未跟踪文件属并发会话
   * `.dev/scope-session-skill-proposal.json` 的 allowed 面；按契约 359 本任务
   * 不得改写它，故保留本字段让对方的 `{ type:'tools', gkind:'explore' }` 断言继续成立。
   * 待该会话把断言迁到 `type` + entries 序列后，删除本字段与 buildStream 的 lead 写入。
   */
  gkind?: 'explore' | 'shell';
  /** 流尾驻留（transient render projection）：仅当该组是当前在途回合的最后一个
   *  非透明流项时由 `foldFinishedTurns` 写入 `true`。只存在于渲染投影，**不进入
   *  消息库、协议或持久化**；`undefined` / `false` 等价。 */
  holdOpen?: boolean;
}

/** 流项：单条消息 或 折叠工具组。 */
export type StreamItemOf<T> = StreamMsgItemOf<T> | ToolGroupItemOf<T>;

/** 渲染项：流项 或 回合折叠行（Worked for）。
 *
 *  `worked.items` 是**递归渲染项**：多阶段自动任务在终态会再包一层外层
 *  Worked for，展开后原样复用每个阶段自己的内层 Worked for —— 展开路径与
 *  折叠前完全同构，不引入第二套阶段 UI。 */
export type RenderItemOf<T> =
  | StreamItemOf<T>
  | { type: 'worked'; key: string; durationMs?: number; stageCount?: number; items: Array<RenderItemOf<T>> };

type AnyMsg = StreamMsg | ToolCallView;

/** 工具间隙的**空白流式正文**：必须照旧落成 msg 项（golden 锁定该形态），但
 *  不是可见后继 —— 连续工具/思考不能因为它被拆成两个活动组。 */
function isBlankStreamingText(it: StreamItemOf<AnyMsg>): boolean {
  return (
    it.type === 'msg' &&
    it.msg.kind === 'text' &&
    !it.msg.planDoc &&
    it.msg.streaming === true &&
    !(it.msg.text ?? '').trim()
  );
}

/** 越过尾部空白流式正文，取仍可续写的活动组（视觉上该正文为空，顺序无感）。 */
function trailingActivityGroup<T extends StreamMsg>(items: Array<StreamItemOf<T>>): ToolGroupItemOf<T> | undefined {
  let i = items.length - 1;
  if (items[i]?.type === 'tools') return items[i] as ToolGroupItemOf<T>;
  while (i >= 0 && isBlankStreamingText(items[i] as StreamItemOf<AnyMsg>)) i--;
  const prev = items[i];
  return prev?.type === 'tools' ? prev : undefined;
}

/**
 * 透明 plan 快照判定（不落对话流，也不构成在途或活动组封口信号）：
 * 空条目、会话级同步（`sessionLevel: true`）或未绑号快照（`turnId <= 0`）。
 */
export function isTransparentPlanMsg(m: StreamMsg): boolean {
  return m.kind === 'plan' && ((m.entries ?? []).length === 0 || m.sessionLevel === true || m.turnId <= 0);
}

export function buildStream<T extends StreamMsg>(messages: T[]): Array<StreamItemOf<T>> {
  const returnedNoticeLinkIds = new Set<string>();
  for (const m of messages) {
    if (
      m.kind === 'system' &&
      m.notice &&
      m.notice.type === 'sessionLink' &&
      m.notice.action === 'returned' &&
      m.notice.linkId
    ) {
      returnedNoticeLinkIds.add(m.notice.linkId);
    }
  }
  const items: Array<StreamItemOf<T>> = [];
  for (const m of messages) {
    // SessionLink 自动回传的 `<session_link_return>` user 消息在已有对应 `returned` 系统卡时折叠隐藏，
    // 避免原始 XML 气泡与回传卡双份重复；若无对应通知卡（如崩溃窗口遗留），保留交由视图兜底展示里程碑卡。
    if (m.kind === 'user' && returnedNoticeLinkIds.size > 0) {
      const parsedReturn = parseSessionLinkReturnEnvelope(m.text);
      if (parsedReturn && parsedReturn.items.every((it) => returnedNoticeLinkIds.has(it.linkId))) {
        continue;
      }
    }
    // 空计划不渲染（避免空 wrapper 撑大 flex gap）；会话级待办（sessionLevel / turnId<=0）
    // 不属于任何回合，只喂 PlanWidget，不落对话流。
    if (isTransparentPlanMsg(m)) continue;
    // 已定稿的空 text 段跳过（流式中的保留——golden 锁定该形态；它不切断分组，
    // 见 trailingActivityGroup）。
    if (m.kind === 'text' && !m.streaming && !m.planDoc && !(m.text ?? '').trim()) continue;
    // 裸 ``` / ~~~ 围栏碎片：不是真实代码块，也会切断工具分组。
    if (m.kind === 'text' && !m.planDoc && isFenceOnlyText(m.text ?? '')) continue;
    // 引擎内部记账（omp 自动压缩的 <analysis>/<summary> 摘要器信封）：不是助手
    // 对用户的回复，落进对话流就是助手在长篇复述内部记账（实测 8118 字符）。
    if (m.kind === 'text' && !m.planDoc && isEngineBookkeepingText(m.text ?? '')) continue;
    // 已作答的授权/提问不留痕——授权结果不展示（只在进行中给一行知情提示）。
    if (m.kind === 'permission' && m.answeredOptionId !== undefined) continue;
    // todowrite/todoread 工具行不渲染 —— 内容已由内联 To-dos 卡片呈现。
    if (m.kind === 'tool_call' && (m.toolName ?? '').toLowerCase().includes('todo')) continue;
    if (m.kind === 'tool_call') {
      const tool = m as unknown as ToolCallView;
      // 连续活动（shell + line）共用一个组；产物卡/后台跨回合工具不入组，打断分组
      // （带图工具照常入组，缩略图挂行级折叠）。
      if (joinsActivityGroup(tool)) {
        // 兼容派生值：组内只要出现过命令就是 'shell'（与 activityLeadKind 同口径）。
        const lead = toolPresentationOf(tool) === 'shell' ? 'shell' : 'explore';
        const last = items[items.length - 1];
        // 尾部空白流式正文不切断分组：并回它前面的活动组。
        const open = trailingActivityGroup(items);
        if (open) {
          open.entries.push(m as unknown as GroupEntryOf<T>);
          if (lead === 'shell') open.gkind = 'shell';
          continue;
        }
        // 紧邻的前一段思考回拉并入新组（qoder：组可以 Thought 行开头）。
        if (last && last.type === 'msg' && last.msg.kind === 'thinking') {
          items[items.length - 1] = { type: 'tools', id: `tools-${m.id}`, gkind: lead, entries: [last.msg as unknown as GroupEntryOf<T>, m as unknown as GroupEntryOf<T>] };
          continue;
        }
        items.push({ type: 'tools', id: `tools-${m.id}`, gkind: lead, entries: [m as unknown as GroupEntryOf<T>] });
        continue;
      }
    }
    // 工具间隙的思考不切断分组 — 作为组内 Thought 行继续收集。
    if (m.kind === 'thinking') {
      const open = trailingActivityGroup(items);
      if (open) {
        open.entries.push(m as unknown as GroupEntryOf<T>);
        continue;
      }
    }
    items.push({ type: 'msg', msg: m });
  }
  return items;
}

/** 过程块判定（思考 / 独立工具 / 工具组）— trailing text 分界用。
 *  压缩上下文卡片是系统级维护卡片，不作过程块处理。
 *  技能提案卡是**用户待审的交互卡**（保存按钮在卡内），折进 Worked for 会把它藏起来，
 *  用户看不到「有待审提案」——同样不作过程块处理（与压缩卡同一门控）。 */
function isProcessItem(it: StreamItemOf<AnyMsg>): boolean {
  if (it.type === 'msg' && it.msg.kind === 'tool_call' && isResidentPresentation(toolPresentationOf(it.msg))) {
    return false;
  }
  return it.type === 'tools' || (it.type === 'msg' && (it.msg.kind === 'thinking' || it.msg.kind === 'tool_call'));
}

/** 流项头部消息（组取首个条目）。 */
function itemHead(it: StreamItemOf<AnyMsg>): AnyMsg {
  return it.type === 'msg' ? it.msg : it.entries[0]!;
}

interface TurnEndSummary {
  id: string;
  durationMs?: number;
  createdAt: number;
  stopReason?: string;
  backgroundPending?: boolean;
  backgroundKind?: 'compact' | 'goal-idle' | 'task';
  userStopped?: boolean;
}

/** `stop → todo_reminder` 纯净续跑后缀的阻断项：出现任意工具卡/活动组/交互/错误/系统公告/user/planDoc
 *  说明已进入真实后续执行或异常流，不得把阻断项之前的旧正文按「提醒前已完成交付」保留。 */
function isReminderSuffixBlocker(it: StreamItemOf<AnyMsg>): boolean {
  if (it.type === 'tools') return true;
  const m = it.msg;
  if (m.kind === 'tool_call') return true;
  if (
    m.kind === 'error' ||
    m.kind === 'permission' ||
    m.kind === 'ask_user' ||
    m.kind === 'system' ||
    m.kind === 'user'
  ) {
    return true;
  }
  return m.kind === 'text' && m.planDoc === true;
}

/** 统一分析各已结束回合的「代」边界与 Worked for 之外的最终交付正文 id 集合（单回合折叠、
 *  外层任务链交付提取、双端「复制结论」共用此唯一真源）。 */
function analyzeTurnDeliveries(
  view: Array<StreamItemOf<AnyMsg>>,
  messages: readonly StreamMsg[],
): {
  genOf: Map<string, number>;
  turnEnds: Map<string, TurnEndSummary>;
  baseGenKey: (it: StreamItemOf<AnyMsg>) => string;
  itemGenKey: (it: StreamItemOf<AnyMsg>) => string;
  lastProcessIdx: Map<string, number>;
  lastTextIdx: Map<string, number>;
  deliveryTextIds: Set<string>;
} {
  // 回合「代」划分：同一 turnId 一旦被 turn_end 封闭，之后再出现的同号
  // 消息属于新一代（turn_end 后补到的 plan 快照除外，它仍归刚收尾的一代）——
  // 引擎切换/重启后 turnId 从 1 重计的存量数据会撞号（新数据已由主进程重映射
  // 保证全局唯一，这里兜底存量）；折叠以「代」为单位，进行中的代永不折叠。
  const genOf = new Map<string, number>(); // message.id → 代
  const turnEnds = new Map<string, TurnEndSummary>(); // 代键 → turn_end
  const nextGen = new Map<number, number>();
  for (const m of messages) {
    const gen = nextGen.get(m.turnId) ?? 0;
    // plan/update 是刚收尾回合的快照，可能晚于 turn_end 落库；它本身不开启新回合。
    const itemGen = m.kind === 'plan' && gen > 0 ? gen - 1 : gen;
    genOf.set(m.id, itemGen);
    if (m.kind === 'turn_end') {
      turnEnds.set(`${m.turnId}#${gen}`, {
        id: m.id,
        durationMs: m.durationMs,
        createdAt: m.createdAt ?? 0,
        stopReason: m.stopReason,
        backgroundPending: m.backgroundPending,
        backgroundKind: m.backgroundKind,
        userStopped: m.userStopped,
      });
      nextGen.set(m.turnId, gen + 1);
    }
  }

  const baseGenKey = (it: StreamItemOf<AnyMsg>): string => {
    const head = itemHead(it);
    return `${head.turnId}#${genOf.get(head.id) ?? 0}`;
  };
  if (turnEnds.size === 0) {
    return {
      genOf,
      turnEnds,
      baseGenKey,
      itemGenKey: baseGenKey,
      lastProcessIdx: new Map(),
      lastTextIdx: new Map(),
      deliveryTextIds: new Set(),
    };
  }

  const userSegmentOf = new Map<string, number>();
  const nextUserSegment = new Map<string, number>();
  const nonUserBeforeFirstUser = new Set<string>();
  const splitBaseKeys = new Set<string>();
  for (const message of messages) {
    const base = `${message.turnId}#${genOf.get(message.id) ?? 0}`;
    if (message.kind === 'user') {
      const segment = (nextUserSegment.get(base) ?? 0) + 1;
      nextUserSegment.set(base, segment);
      if (segment > 1 || nonUserBeforeFirstUser.has(base)) splitBaseKeys.add(base);
    } else {
      nonUserBeforeFirstUser.add(base);
    }
    userSegmentOf.set(message.id, nextUserSegment.get(base) ?? 0);
  }
  const itemGenKey = (it: StreamItemOf<AnyMsg>): string => {
    const base = baseGenKey(it);
    return splitBaseKeys.has(base) ? `${base}#u${userSegmentOf.get(itemHead(it).id) ?? 0}` : base;
  };

  // 各回合最后一个过程块的位置 — 之后的 text 是最终结论（pinned）。
  const lastProcessIdx = new Map<string, number>();
  // 各回合最后一个 text 段的位置 — 若该位置在最后一个过程块之后，则
  // 存在真正的 trailing text（最终结论）；否则整段 text 都是中间陈述。
  const lastTextIdx = new Map<string, number>();
  const lastSegmentIdx = new Map<string, number>();
  const turnEndIdxByBase = new Map<string, number>();
  const prefixLastBlocker = new Array<number>(view.length);
  let lastBlocker = -1;

  view.forEach((it, i) => {
    const key = itemGenKey(it);
    const baseKey = baseGenKey(it);
    lastSegmentIdx.set(key, i);
    if (isProcessItem(it)) lastProcessIdx.set(key, i);
    if (it.type === 'msg' && it.msg.kind === 'text' && !it.msg.planDoc) {
      lastTextIdx.set(key, i);
    }
    if (it.type === 'msg' && it.msg.kind === 'turn_end') {
      turnEndIdxByBase.set(baseKey, i);
    }
    if (isReminderSuffixBlocker(it)) {
      lastBlocker = i;
    }
    prefixLastBlocker[i] = lastBlocker;
  });

  // 与 collapsed 同口径的最终交付正文；外层任务链与复制结论按钮均消费此真源，
  // 包括常规 trailing text 以及「stop → todo_reminder 纯净续跑后缀」之前的已完成交付。
  const deliveryTextIds = new Set<string>();
  view.forEach((it, i) => {
    if (it.type !== 'msg' || it.msg.kind !== 'text' || it.msg.planDoc) return;
    const key = itemGenKey(it);
    const baseKey = baseGenKey(it);
    const end = turnEnds.get(baseKey);
    const processIdx = lastProcessIdx.get(key) ?? -1;
    const tailTextIdx = lastTextIdx.get(key) ?? -1;
    if (tailTextIdx > processIdx && i > processIdx) {
      deliveryTextIds.add(it.msg.id);
      return;
    }
    if (
      it.msg.continuedAfterStop === 'todo_reminder' &&
      end !== undefined &&
      end.stopReason !== 'error' &&
      end.stopReason !== 'aborted' &&
      !isUserStoppedTurn(end.stopReason) &&
      end.userStopped !== true
    ) {
      const segEnd = Math.min(lastSegmentIdx.get(key) ?? -1, turnEndIdxByBase.get(baseKey) ?? -1);
      if (segEnd >= i && i > (prefixLastBlocker[segEnd] ?? -1)) {
        deliveryTextIds.add(it.msg.id);
      }
    }
  });

  return { genOf, turnEnds, baseGenKey, itemGenKey, lastProcessIdx, lastTextIdx, deliveryTextIds };
}

/**
 * 回合级二次折叠（codex 桌面版 “Worked for Xm Xs” 同款）：只对「已有
 * turn_end 的回合」生效 — 把该回合的过程块（思考 / 工具组 / 独立工具 /
 * 夹在中间的陈述 text）归入一个 Worked for 折叠行；回合末尾的 trailing
 * text（最终结论）、To-dos / Plan 文档卡、error / system / turn_end / 用户
 * 气泡保持可见。进行中回合（无 turn_end）完全走现状渲染，折叠只在回合
 * 边界发生一次，不破坏活动窗/流式贴底体验。
 */
export function foldFinishedTurns<T extends StreamMsg>(
  items: Array<StreamItemOf<T>>,
  messages: T[],
  options: FoldFinishedTurnsOptions = {},
): Array<RenderItemOf<T>> {
  const view = items as unknown as Array<StreamItemOf<AnyMsg>>;
  const {
    genOf,
    turnEnds,
    baseGenKey,
    itemGenKey,
    lastProcessIdx,
    lastTextIdx,
    deliveryTextIds,
  } = analyzeTurnDeliveries(view, messages);
  if (turnEnds.size === 0) return applyTailHold(items, messages, options.turnActive);

  const collapsed = (it: StreamItemOf<AnyMsg>, i: number): boolean => {
    const key = itemGenKey(it);
    const end = turnEnds.get(baseGenKey(it));
    if (!end) return false; // 进行中回合一律走现状。
    // 用户主动停止的回合不折叠（保留现场）——整回合所有条目原样保留原位。
    // userStopped 是权威盖章：stopReason 在注入回合可能退化成 end_turn/background。
    if (isUserStoppedTurn(end.stopReason) || end.userStopped === true) return false;
    if (it.type === 'tools') {
      // 组内有仍在跑的卡（异步后台工具跨回合执行）→ 整组不折叠，保住实时进度。
      // 泛型体内 EntryOf<AnyMsg> 无法静态收窄，收敛为运行时同口径的局部判定。
      const entries = it.entries as ReadonlyArray<ToolCallActivityView & { kind: string }>;
      return !entries.some((e) => e.kind === 'tool_call' && isToolCallActive(e));
    }
    const m = it.msg;
    // 仍在跑的子代理卡（claude 异步 Agent 跨回合执行是常态）不折叠 —— 折进
    // 「Worked for」会把卡内实时进度行藏起来，用户看不到它还在干活。
    if (m.kind === 'tool_call' && isToolCallActive(m)) return false;
    // 常驻卡（压缩卡 / 技能提案卡）不折入 Worked for：折进去等于藏掉保存入口。
    // 判定只有 isResidentPresentation 一份，数据驱动形态（手机顶层 skillProposals）同源。
    if (m.kind === 'tool_call' && isResidentPresentation(toolPresentationOf(m))) {
      return false;
    }
    if (m.kind === 'thinking' || m.kind === 'tool_call') return true;
    // 中间陈述 text（在末个过程块之前）收进折叠；trailing / 已完成待办提醒前置正文 / planDoc 保持可见。
    // 关键修正：仅当存在真正的 trailing text（最后一个 text 段位于最后一个
    // 过程块之后）时，中间的 text 才折叠。若整段只有一个 text 段（无论前面
    // 是否有工具调用），该 text 就是最终结论，必须保持可见——否则会出现
    // 「Worked for 下面只剩 token 统计、正文全被吞」的过度折叠。
    if (m.kind === 'text' && !m.planDoc) {
      if (deliveryTextIds.has(m.id)) return false;
      const hasTrailing = (lastTextIdx.get(key) ?? -1) > (lastProcessIdx.get(key) ?? -1);
      return hasTrailing && i < (lastProcessIdx.get(key) ?? -1);
    }
    return false; // user / plan / turn_end / system / error / ask_user … 均 pinned。
  };

  type RenderItem = RenderItemOf<T>;
  const firstStreamItem = (it: RenderItem): StreamItemOf<AnyMsg> | undefined => {
    if (it.type !== 'worked') return it as unknown as StreamItemOf<AnyMsg>;
    // 防御空 worked：当前构造点不会产生，但类型允许，后续复用不能崩。
    return it.items.length > 0 ? firstStreamItem(it.items[0]!) : undefined;
  };
  /** 渲染项所属的「回合代」键；system 等 turnId=-1 条目归到 `-1#0`。 */
  const renderItemGenKey = (it: RenderItem): string => {
    const first = firstStreamItem(it);
    if (!first) return '__empty-worked__';
    const head = itemHead(first);
    return `${head.turnId}#${genOf.get(head.id) ?? 0}`;
  };
  const isBgDoneSystem = (it: RenderItem): boolean => {
    if (it.type !== 'msg' || it.msg.kind !== 'system') return false;
    if (it.msg.notice?.type === 'bgDone') return true;
    // 旧消息兼容：历史版本没有结构化 notice，只有定型中文/英文文案。
    const text = (it.msg.text ?? '').trim();
    return /^(?:(?:\d+\s*个)?后台任务已完成|(?:\d+\s+)?Background tasks? finished)/i.test(text);
  };
  const isCompactCard = (it: RenderItem): boolean =>
    it.type === 'msg' && it.msg.kind === 'tool_call' && toolPresentationOf(it.msg) === 'compact';

  const rendered: Array<RenderItem> = [];
  const workedByTurn = new Map<string, { type: 'worked'; key: string; durationMs?: number; items: Array<RenderItem> }>();
  view.forEach((it, i) => {
    if (!collapsed(it, i)) {
      rendered.push(it as unknown as RenderItem);
      return;
    }
    const key = itemGenKey(it);
    let w = workedByTurn.get(key);
    if (!w) {
      const end = turnEnds.get(baseGenKey(it))!;
      // 历史数据缺 durationMs → 退回「首个过程块 → turn_end」时间跨度。
      const start = itemHead(it).createdAt ?? 0;
      const fallback = end.createdAt > start ? end.createdAt - start : undefined;
      w = { type: 'worked', key, durationMs: end.durationMs ?? fallback, items: [] };
      workedByTurn.set(key, w);
      rendered.push(w as RenderItem);
    }
    w.items.push(it as unknown as StreamItemOf<T>);
  });

  /**
   * 终态任务链折叠（外层 Worked for）。
   *
   * 需求形态：后台 subagent / tower 的一次用户指令会驱动多个引擎自发回合，
   * 每个回合结束时已经各自折成自己的 `Worked for`（过程态保持现状）。整条链
   * 真正跑完后，把「首个阶段起点 → 最终阶段最后一个过程块」整体收进一个外层
   * `Worked for`；展开外层，里面逐项就是原来那些阶段（各自的内层 `Worked for`
   * 原样保留）。最终回合的 trailing text 与统计行留在外层之外，作为交付结论。
   *
   * 精确识别（全部条件同时成立才折，任一不满足即保持现状）：
   *  ① 用户边界：以 `user` 消息切段；只有同一条用户消息之后、下一条用户消息
   *     之前的连续助手回合才可能属于同一条任务链，且至少 2 个回合（单回合
   *     由现有回合折叠负责，不套外层）。
   *  ② 全部回合已封闭、非用户停止（stopReason 或权威 userStopped 任一命中）
   *     且非报错；只读 plan 待办快照随过程折叠；段内没有 planDoc / permission /
   *     ask_user / 常驻交互卡 / 进行中工具或思考 —— 这些内容折进去会藏掉用户
   *     需要立即操作的入口或现场。
   *  ③ 末回合是真正的链终点：`stopReason='end_turn'` 且 `backgroundPending
   *     !== true`；或 `stopReason='background'` 且 `backgroundKind` 为
   *     `task`/`goal-idle`（引擎明确不会再自起下一轮）且 `backgroundPending
   *     !== true`。`backgroundKind` 缺省时，仅在会话已消停且无活跃 goal/重试
   *     时，用 `backgroundPending === false` 作为 claude goal 终态的推断证据
   *     （其后已有更新用户消息的已闭合段直接以该持久事实替代「会话已消停」，
   *     ③④ 同此分流）。
   *  ④ 末回合之后没有迟到的 `bgDone` 公告（它意味着下一个接续回合即将开始）；
   *     但已闭合段不受此限（接续只会落在后续段）；终局后的普通 system 公告
   *     （goal 完成等）同样留在外层之外，不阻断折叠。
   *  ⑤ 末回合必须有 trailing text（最终交付正文），否则折了会只剩统计行。
   *
   * 时间：外层 duration 取链内各回合 `durationMs` 之和（缺失时按该回合首个
   * 渲染项到 turn_end 的时间跨度兜底），不把后台任务等待的墙钟时间算成模型
   * 工作时长。
   */
  // hasNewerUser：本段之后是否已有更新的用户消息（持久闭合事实）——其后已
  // 有新用户消息的历史段不消费实时会话状态（taskRunSettled / goalActive /
  // retryPending 仅作用于流尾段），防止历史折叠形态随实时状态闪变。
  const foldSegment = (segment: Array<RenderItem>, hasNewerUser: boolean): Array<RenderItem> => {
    if (segment.length === 0 || options.allowTaskRunFold === false) return segment;

    // 第一遍先确定已闭合回合与 finalEndIdx。必须先把链终点算出来，才能区分
    // 「链中间的系统提示」和「链终点之后的终局公告」：goal 完成公告是普通
    // system 消息，若在第二遍仍按「未知 system 一律 bail」处理，所有 goal 链
    // 都会永远折不了。
    const turnKeys: string[] = [];
    const firstIndexByKey = new Map<string, number>();
    for (let i = 0; i < segment.length; i++) {
      const key = renderItemGenKey(segment[i]!);
      if (!turnEnds.has(key)) continue;
      if (!firstIndexByKey.has(key)) {
        firstIndexByKey.set(key, i);
        turnKeys.push(key);
      }
    }
    if (turnKeys.length < 2) return segment;

    const finalKey = turnKeys[turnKeys.length - 1]!;
    let finalEndIdx = -1;
    for (let i = segment.length - 1; i >= 0; i--) {
      const it = segment[i]!;
      if (it.type === 'msg' && it.msg.kind === 'turn_end' && renderItemGenKey(it) === finalKey) {
        finalEndIdx = i;
        break;
      }
    }
    if (finalEndIdx < 0) return segment;

    // 第二遍校验。终局后的 system 公告（goal 完成等）可以留在外层之外；链中间
    // 的未知 system（切引擎等）仍拒绝折叠；终局后的 bgDone = 下一棒接续，拒绝。
    for (let i = 0; i < segment.length; i++) {
      const it = segment[i]!;
      const key = renderItemGenKey(it);
      if (!turnEnds.has(key)) {
        if (isBgDoneSystem(it)) {
          // 终局后仍出现 bgDone 通常意味着下一棒接续；其后已有更新用户消息
          // 的段接续不可能再落回本段，按持久事实直接当迟到公告放行；只有
          // 流尾段才要求会话已真正消停（调用方确认）。
          if (i > finalEndIdx && !hasNewerUser && options.taskRunSettled !== true) return segment;
          continue;
        }
        if (it.type === 'msg' && it.msg.kind === 'system') {
          // 信息型 system（合流回源公告、上下文同步说明、自动重试、MCP 降级等）不阻断折叠；
          // 仅切引擎分割线（`⇄` 且带 detail）按链边界处理。
          const hasDetail = 'detail' in it.msg && it.msg.detail !== undefined;
          if (i > finalEndIdx || !hasDetail || !it.msg.text?.startsWith('⇄')) continue;
          return segment;
        }
        // 自动压缩/技能提案的回合可能没有 turn_end；compact 是纯记录卡，
        // 不应当把整条长链连坐。skillProposal 仍有保存入口，继续阻断。
        if (isCompactCard(it)) continue;
        return segment;
      }
      const meta = turnEnds.get(key)!;
      if (isAbortingTurnStopReason(meta.stopReason, meta.userStopped)) return segment;
      if (it.type === 'msg') {
        const m = it.msg;
        if (m.kind === 'error' || m.kind === 'permission' || m.kind === 'ask_user') return segment;
        if (m.kind === 'text' && m.planDoc) return segment;
        if (m.kind === 'thinking' && m.streaming) return segment;
        if (m.kind === 'tool_call') {
          if (isToolCallActive(m)) return segment;
          const presentation = toolPresentationOf(m);
          // compact 是纯记录卡（无交互入口），不阻断长链折叠；skillProposal
          // 仍有保存按钮，必须继续阻断。
          if (presentation === 'compact') continue;
          if (isResidentPresentation(presentation)) return segment;
        }
      } else if (it.type === 'tools') {
        const entries = it.entries as ReadonlyArray<ToolCallActivityView & { kind: string }>;
        if (entries.some((e) => e.kind === 'tool_call' && isToolCallActive(e))) return segment;
      }
    }

    const finalMeta = turnEnds.get(finalKey)!;
    // 活跃 goal 是链未终态的上游闸门：background 收尾的流尾段不得收口。
    // 各引擎的 backgroundKind 可靠性并不一致（DSH 曾把 goal 续跑标成 task），
    // 这里用会话级 goal 状态兜底，避免适配器漏标导致提前折叠。其后已有
    // 更新用户消息的段已被用户边界封死，goal 续跑只会落在后续段，不消费
    // 实时 goal 状态 —— 否则用户跑新 goal 时历史时间线会随实时状态闪变。
    if (finalMeta.stopReason === 'background' && options.goalActive === true && !hasNewerUser) return segment;
    // 新消息优先用精确字段；两者都缺失的历史消息才看调用方给的会话已消停态。
    // 其后已有更新用户消息的段由该持久事实直接判已消停（同 bgDone 门控的
    // 段位分流），不随实时会话状态闪变。
    const settledContext =
      hasNewerUser ||
      (options.taskRunSettled === true && options.goalActive !== true && options.retryPending !== true);
    const legacySettled =
      finalMeta.backgroundKind === undefined && finalMeta.backgroundPending === undefined && settledContext;
    // claude 的 goal 链在回合收尾时 goal 仍 active，backgroundKind 为 undefined；
    // 等 30s 后推断 goal 完成时，消息已经落盘。会话已消停且无活跃 goal 时，
    // 用「backgroundPending === false」作为终态证据。
    const settledByContext =
      finalMeta.backgroundKind === undefined && finalMeta.backgroundPending === false && settledContext;
    const finalSettled =
      finalMeta.stopReason === 'background'
        ? (finalMeta.backgroundKind === 'task' ||
            finalMeta.backgroundKind === 'goal-idle' ||
            legacySettled ||
            settledByContext) &&
          finalMeta.backgroundPending !== true
        : !isAbortingTurnStopReason(finalMeta.stopReason, finalMeta.userStopped) &&
          finalMeta.backgroundPending !== true;
    if (!finalSettled) return segment;

    // 末回合真正的交付正文（含常规 trailing text 与待办提醒前已完成正文）才是最终交付；
    // 同区间里的历史待办、阶段汇报和后台公告仍属过程，不能仅因位于最后的 Worked for 之后就留在外面。
    const hasTrailingText = segment.some(
      (it) => it.type === 'msg' && renderItemGenKey(it) === finalKey && deliveryTextIds.has(it.msg.id),
    );
    if (!hasTrailingText) return segment;

    let totalDuration: number | undefined;
    for (const key of turnKeys) {
      const meta = turnEnds.get(key)!;
      let d = meta.durationMs;
      if (d == null) {
        const firstIdx = firstIndexByKey.get(key)!;
        const first = firstStreamItem(segment[firstIdx]!);
        const start = first ? itemHead(first).createdAt ?? 0 : 0;
        if (meta.createdAt > start) d = meta.createdAt - start;
      }
      if (d != null) totalDuration = (totalDuration ?? 0) + d;
    }

    const processTimeline: Array<RenderItem> = [];
    const delivery: Array<RenderItem> = [];
    for (let i = 0; i < segment.length; i++) {
      const it = segment[i]!;
      const finalTurnItem = renderItemGenKey(it) === finalKey;
      const isDelivery =
        it.type === 'msg' &&
        ((finalTurnItem && (deliveryTextIds.has(it.msg.id) || it.msg.kind === 'turn_end')) ||
          (i > finalEndIdx && it.msg.kind === 'system'));
      (isDelivery ? delivery : processTimeline).push(it);
    }
    return [
      { type: 'worked', key: `task-${finalMeta.id}`, durationMs: totalDuration, stageCount: turnKeys.length, items: processTimeline },
      ...delivery,
    ];
  };

  const withTaskRuns: Array<RenderItem> = [];
  let pending: Array<RenderItem> = [];
  let afterUser = false;
  for (const it of rendered) {
    if (it.type === 'msg' && it.msg.kind === 'user') {
      // 本段之后出现新的用户消息 → 段已被用户边界封死（持久闭合事实）。
      withTaskRuns.push(...(afterUser ? foldSegment(pending, true) : pending));
      withTaskRuns.push(it);
      pending = [];
      afterUser = true;
    } else if (it.type === 'msg' && it.msg.kind === 'system' && it.msg.notice?.type === 'sessionLink') {
      // 跨对话委派/回传审计卡始终作为主流程里程碑留在外层 Worked for 之外；
      // returned 卡对应被折叠隐藏的 `<session_link_return>` 用户边界。
      const isReturnBoundary = it.msg.notice.action === 'returned';
      withTaskRuns.push(...(afterUser ? foldSegment(pending, isReturnBoundary) : pending));
      withTaskRuns.push(it);
      pending = [];
      if (isReturnBoundary) afterUser = true;
    } else if (afterUser) {
      pending.push(it);
    } else {
      withTaskRuns.push(it);
    }
  }
  if (afterUser) withTaskRuns.push(...foldSegment(pending, false));
  return applyTailHold(withTaskRuns, messages, options.turnActive);
}

/**
 * 为每个已结束回合提取「Worked for 折叠区之外的最终可见结论」（双端唯一真源）。
 * 规则与 `foldFinishedTurns` 的 `deliveryTextIds` 完全同源：包括最后一个过程块之后的
 * 常规 trailing text，以及命中 `continuedAfterStop === 'todo_reminder'` 纯净续跑保护的前置正文；
 * 无独立结论时返回空字符串。结果按 `turn_end` 消息 id 建表。
 */
export function buildTurnConclusions<T extends StreamMsg>(messages: T[]): Map<string, string> {
  const view = buildStream(messages) as unknown as Array<StreamItemOf<AnyMsg>>;
  const { turnEnds, itemGenKey, deliveryTextIds } = analyzeTurnDeliveries(view, messages);
  const conclusions = new Map<string, string>();
  if (turnEnds.size === 0) return conclusions;

  const textsByKey = new Map<string, string[]>();
  for (const it of view) {
    if (it.type !== 'msg' || it.msg.kind !== 'text' || it.msg.planDoc) continue;
    if (!deliveryTextIds.has(it.msg.id)) continue;
    const text = it.msg.text ?? '';
    if (!text.trim()) continue;
    const key = itemGenKey(it);
    const bucket = textsByKey.get(key);
    if (bucket) bucket.push(text);
    else textsByKey.set(key, [text]);
  }

  for (const it of view) {
    if (it.type !== 'msg' || it.msg.kind !== 'turn_end') continue;
    const key = itemGenKey(it);
    conclusions.set(it.msg.id, (textsByKey.get(key) ?? []).join('\n\n'));
  }
  return conclusions;
}

/** 单条 `turn_end` 对应的最终可见结论；无独立结论时返回空字符串。 */
export function getTurnConclusion<T extends StreamMsg>(
  messages: T[],
  turnEnd: Pick<StreamMsg, 'id'>,
): string {
  return buildTurnConclusions(messages).get(turnEnd.id) ?? '';
}

/**
 * 给「流尾驻留」的活动组打上 `holdOpen`（瞬态渲染投影，不落库）。
 *
 * 双重门控（缺一不可）：
 *  ① `turnActive === true` —— 宿主回合真实在途（冷启动 starting、发送前瞬态、
 *     idle / closed / error 都不算）；
 *  ② `hasTailOpenActivityGroup(messages)` —— 消息流里当前回合尚未被 turn_end
 *     封闭，且最后一个非透明流项是活动组。
 *
 * 只给**最末** top-level `tools` 渲染项写 `holdOpen: true`。未答 permission 与
 * 空白流式正文等透明项可能排在组后，但不会产生第二个 tools 项，故直接倒扫
 * 取最后一个即可。未命中时原样返回（无参 / 旧调用输出保持不变，golden 不漂移）。
 */
function applyTailHold<T extends StreamMsg>(
  items: Array<RenderItemOf<T>>,
  messages: T[],
  turnActive: boolean | undefined,
): Array<RenderItemOf<T>> {
  if (turnActive !== true || !hasTailOpenActivityGroup(messages)) return items;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.type !== 'tools') continue;
    const next = items.slice();
    next[i] = { ...it, holdOpen: true };
    return next;
  }
  return items;
}

/**
 * 流尾是否有可见进行态（同桌面 hasVisibleActivity）：有则 Working… 指示器
 * 静默，避免同词重复。带 bgFallbackSettled 的兜底卡不算可见活动。倒扫遇 turn_end 封闭该回合；user 气泡即止。
 * 与渲染管线两条同规约定（违反即「指示器静默但画面全空」）：
 *  ① todo 工具行不渲染（buildStream 同规）→ 不算可见活动；
 *  ② 已被 turn_end 封闭的「代」折进 Worked 行不可见（foldFinishedTurns 同规）。
 */
export function hasVisibleActivity<T extends StreamMsg>(messages: T[]): boolean {
  const closedTurns = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'turn_end') {
      closedTurns.add(m.turnId);
      continue;
    }
    if (closedTurns.has(m.turnId)) continue;
    if (m.kind === 'user') return false;
    if (m.kind === 'tool_call' && (m.toolName ?? '').toLowerCase().includes('todo')) continue;
    if ((m.kind === 'thinking' || m.kind === 'text') && m.streaming) return true;
    if (m.kind === 'tool_call' && isToolCallActive(m)) return true;
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) return true;
  }
  return false;
}

/**
 * 流尾是否还有**未收尾**的回合（末回合尚未被 turn_end 封闭）——即「消息流里
 * 是否还有一个正在跑的回合」这一**流内事实**，与任何会话状态投影（`session.status`
 * / dispatching）无关。倒扫约定与 hasVisibleActivity 完全同规：turn_end 封闭该
 * turnId 及其之前的所有条目。空流返回 false（无从判定，交由调用方的前置门控）。
 *
 * 用途有二（都是「回合收口时刻」的判据，故必须与 hasVisibleActivity 同源）：
 *  ① shouldShowWorkingTail 的准入；② 手机端尾行卸载后的重绘触发点。
 */
export function hasInFlightTurn<T extends StreamMsg>(messages: T[]): boolean {
  const closedTurns = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    // 会话公告与透明 plan（空条目 / sessionLevel / turnId<=0）可以在 turn_end 前后到达，
    // 均不落对话流、不开启新回合。
    if (m.kind === 'system' || isTransparentPlanMsg(m)) continue;
    // 已作答/已结清的审批卡在 buildStream 里整行不渲染，且外部审批（browser/computer）
    // 固定带 turnId: 0，不得拖累后续已封口回合误判仍在途。
    if (m.kind === 'permission' && m.answeredOptionId !== undefined) continue;
    // 已收口的 compact 纯记录卡在多引擎下走 `!showStats`（不产出 turn_end）或借用前一回合号，
    // 一旦退出活跃态即视为已收口，不得让后续已封口回合被倒扫误判为仍在途。
    if (m.kind === 'tool_call' && toolPresentationOf(m) === 'compact' && !isToolCallActive(m)) continue;
    if (m.kind === 'turn_end') {
      closedTurns.add(m.turnId);
      continue;
    }
    if (closedTurns.has(m.turnId)) continue;
    // 历史未绑号用户回显（turnId <= 0）位于更新的已封口回合之前时，不代表流尾仍在跑。
    if (m.kind === 'user' && m.turnId <= 0 && closedTurns.size > 0) continue;
    return true;
  }
  return false;
}

/**
 * 流尾 Working… 指示器的准入判据（双端唯一真源：桌面 MessageList /
 * 手机 SessionPage、SideChatOverlay 共用，禁止端内各写一份）。
 *
 * 三个正交条件必须同时成立：
 *  ① 流尾**没有可见进行态**（hasVisibleActivity）——思考/工具/正文自带进行态标签时
 *     不再重复同一个词；
 *  ② 流尾**确实还有在跑的回合**（hasInFlightTurn）——回合已被 turn_end 封口即
 *     「本回合结束」，此刻在「已停止 / 已完成」统计行下再造一行 Working… 是**虚假
 *     进行态**：会话状态投影（推送乱序、断线窗口丢帧、旧快照回包）偶尔会晚于消息
 *     流落地，只按 status 门控就会出现「已停止 + Working… 同现」（契约 8 明令禁止）；
 *  ③ 宿主回合真实在途时，流尾活动组**没有驻留**（`turnActive` + 尾组判据）——
 *     组已用 Exploring/Running 顶栏表达进行态，不得再挂第二份。
 *
 * 空流（长度 0）返回 true：此时「有没有回合」无从判定，指示器由调用方自己的
 * 前置门控决定（桌面新建会话首投必须装死等引擎，不能因为列表为空就静默）。
 */
export function shouldShowWorkingTail<T extends StreamMsg>(
  messages: T[],
  opts: { turnActive?: boolean } = {},
): boolean {
  // 流尾驻留：活动组仍在顶上跑（只是工具间隙没有 in_progress 条目），此时
  // 再挂一行 Working… 就是第二份进行态。仅由宿主折算的 turnActive 触发。
  if (opts.turnActive === true && hasTailOpenActivityGroup(messages)) return false;
  if (hasVisibleActivity(messages)) return false;
  if (messages.length === 0) return true;
  return hasInFlightTurn(messages);
}

/**
 * 流尾是否驻留着一个**未封口**的活动组（双端唯一真源）。
 *
 * 判定只依赖消息流，与任何会话状态投影无关：
 *  ① 当前回合尚无 `turn_end`（倒扫约定与 hasVisibleActivity / hasInFlightTurn 同规）；
 *  ② 最后一个**非透明**流项是「会并入活动组」的 tool_call。
 *
 * 透明项（延续 buildStream 的过滤/合并口径，不算永久后继）：
 *  - 尚未作答的 `permission`（批准后整行消失，不能先折叠再展开）；
 *  - 非 planDoc 的空白正文（流式首字未到仍是同一工具阶段）；
 *  - 已定稿空正文 / 裸围栏碎片 / 引擎内部记账文本 / todowrite·todoread；
 *  - 空计划、会话级计划与 turnId<=0 的待办快照；
 *  - thinking（`buildStream` 会把它并入紧邻的 tools 组）。
 *
 * 永久后继（任一到达即返回 false → 组封口）：有实际字符的正文（流式或定稿）、
 * planDoc、非空计划卡、EditCard / TaskCard / WorkflowCard / CompactionCard /
 * SkillProposalCard 等独立产物卡（`joinsActivityGroup` 为 false）、`ask_user`、
 * system / error / user 气泡、`turn_end`。空流或只有透明项同样返回 false。
 */
export function hasTailOpenActivityGroup<T extends StreamMsg>(messages: T[]): boolean {
  const closedTurns = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'turn_end') {
      closedTurns.add(m.turnId);
      continue;
    }
    if (closedTurns.has(m.turnId)) continue;
    // 临时审批：仍渲染，但批准后会被过滤掉 —— 不构成封口。
    if (m.kind === 'permission') continue;
    if (m.kind === 'thinking') continue;
    if (m.kind === 'text') {
      if (m.planDoc) return false;
      const text = m.text ?? '';
      if (!text.trim() || isFenceOnlyText(text) || isEngineBookkeepingText(text)) continue;
      return false;
    }
    if (m.kind === 'plan') {
      // 与 buildStream 同规：空计划 / 会话级待办 / turnId<=0 不落对话流。
      if (isTransparentPlanMsg(m)) continue;
      return false;
    }
    if (m.kind === 'tool_call') {
      if ((m.toolName ?? '').toLowerCase().includes('todo')) continue;
      return joinsActivityGroup(m as unknown as ToolCallView);
    }
    // user / system / error / ask_user 等均为永久可见后继。
    return false;
  }
  return false;
}
