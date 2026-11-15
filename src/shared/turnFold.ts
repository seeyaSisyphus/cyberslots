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
import { finalizeToolLabel, resolveDirectToolLabel, resolveToolFileTarget } from './ompTool';
import { isAgentToolName, isResidentPresentation, joinsActivityGroup, splitReadSelector, toolPresentationOf, unwrapReadTitle } from './toolPresentation';
import { formatXAgentMessageView } from './xagentMessageView';

/** 折叠流构建所需的最小消息结构（UnifiedMessage / RemoteMessage 共有字段子集）。 */
export interface StreamMsg {
  kind: string;
  id: string;
  turnId: number;
  text?: string;
  streaming?: boolean;
  planDoc?: boolean;
  sessionLevel?: boolean;
  entries?: Array<{ content: string; status: string; priority?: string }>;
  question?: string;
  answeredOptionId?: string;
  /** system 消息的结构化语义：bgDone = 后台任务完成公告（外层任务链折叠时
   *  作为过程时间线的一部分收进外层，不能留在主流程里打断最终交付）。 */
  notice?: { type: 'bgDone'; names: string[]; count: number };
  toolName?: string;
  toolKind?: string;
  status?: string;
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

export function buildStream<T extends StreamMsg>(messages: T[]): Array<StreamItemOf<T>> {
  const items: Array<StreamItemOf<T>> = [];
  for (const m of messages) {
    // 空计划不渲染（避免空 wrapper 撑大 flex gap）；会话级待办（turnId=0）
    // 不属于任何回合，只喂 PlanWidget，不落对话流。
    if (m.kind === 'plan' && ((m.entries ?? []).length === 0 || m.sessionLevel === true || m.turnId === 0)) continue;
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
  // 回合「代」划分：同一 turnId 一旦被 turn_end 封闭，之后再出现的同号
  // 消息属于新一代（turn_end 后补到的 plan 快照除外，它仍归刚收尾的一代）——
  // 引擎切换/重启后 turnId 从 1 重计的存量数据会撞号（新数据已由主进程重映射
  // 保证全局唯一，这里兜底存量）；折叠以「代」为单位，进行中的代永不折叠。
  const genOf = new Map<string, number>(); // message.id → 代
  const turnEnds = new Map<string, {
    id: string;
    durationMs?: number;
    createdAt: number;
    stopReason?: string;
    backgroundPending?: boolean;
    backgroundKind?: 'compact' | 'goal-idle' | 'task';
    userStopped?: boolean;
  }>(); // 代键 → turn_end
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
  if (turnEnds.size === 0) return applyTailHold(items, messages, options.turnActive);

  const view = items as unknown as Array<StreamItemOf<AnyMsg>>;
  const baseGenKey = (it: StreamItemOf<AnyMsg>): string => {
    const head = itemHead(it);
    return `${head.turnId}#${genOf.get(head.id) ?? 0}`;
  };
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
  view.forEach((it, i) => {
    if (isProcessItem(it)) lastProcessIdx.set(itemGenKey(it), i);
  });
  // 各回合最后一个 text 段的位置 — 若该位置在最后一个过程块之后，则
  // 存在真正的 trailing text（最终结论）；否则整段 text 都是中间陈述。
  const lastTextIdx = new Map<string, number>();
  view.forEach((it, i) => {
    if (it.type === 'msg' && it.msg.kind === 'text' && !it.msg.planDoc) {
      lastTextIdx.set(itemGenKey(it), i);
    }
  });
  // 与 collapsed 同口径的真正 trailing text；外层任务链只把末回合这些正文
  // 当交付，不能把同区间里的历史待办/公告也一并留在外面。
  const trailingTextIds = new Set<string>();
  view.forEach((it, i) => {
    if (it.type !== 'msg' || it.msg.kind !== 'text' || it.msg.planDoc) return;
    const key = itemGenKey(it);
    const processIdx = lastProcessIdx.get(key) ?? -1;
    if (i > processIdx && (lastTextIdx.get(key) ?? -1) > processIdx) trailingTextIds.add(it.msg.id);
  });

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
      const entries = it.entries as ReadonlyArray<{ kind: string; status?: string }>;
      return !entries.some((e) => e.kind === 'tool_call' && (e.status === 'in_progress' || e.status === 'pending'));
    }
    const m = it.msg;
    // 仍在跑的子代理卡（claude 异步 Agent 跨回合执行是常态）不折叠 —— 折进
    // 「Worked for」会把卡内实时进度行藏起来，用户看不到它还在干活。
    if (m.kind === 'tool_call' && (m.status === 'in_progress' || m.status === 'pending')) return false;
    // 常驻卡（压缩卡 / 技能提案卡）不折入 Worked for：折进去等于藏掉保存入口。
    // 判定只有 isResidentPresentation 一份，数据驱动形态（手机顶层 skillProposals）同源。
    if (m.kind === 'tool_call' && isResidentPresentation(toolPresentationOf(m))) {
      return false;
    }
    if (m.kind === 'thinking' || m.kind === 'tool_call') return true;
    // 中间陈述 text（在末个过程块之前）收进折叠；trailing / planDoc 保持可见。
    // 关键修正：仅当存在真正的 trailing text（最后一个 text 段位于最后一个
    // 过程块之后）时，中间的 text 才折叠。若整段只有一个 text 段（无论前面
    // 是否有工具调用），该 text 就是最终结论，必须保持可见——否则会出现
    // 「Worked for 下面只剩 token 统计、正文全被吞」的过度折叠。
    if (m.kind === 'text' && !m.planDoc) {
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
      if (meta.stopReason === 'error' || isUserStoppedTurn(meta.stopReason) || meta.userStopped === true) return segment;
      if (it.type === 'msg') {
        const m = it.msg;
        if (m.kind === 'error' || m.kind === 'permission' || m.kind === 'ask_user') return segment;
        if (m.kind === 'text' && m.planDoc) return segment;
        if (m.kind === 'thinking' && m.streaming) return segment;
        if (m.kind === 'tool_call') {
          if (m.status === 'in_progress' || m.status === 'pending') return segment;
          const presentation = toolPresentationOf(m);
          // compact 是纯记录卡（无交互入口），不阻断长链折叠；skillProposal
          // 仍有保存按钮，必须继续阻断。
          if (presentation === 'compact') continue;
          if (isResidentPresentation(presentation)) return segment;
        }
      } else if (it.type === 'tools') {
        const entries = it.entries as ReadonlyArray<{ kind: string; status?: string }>;
        if (entries.some((e) => e.kind === 'tool_call' && (e.status === 'in_progress' || e.status === 'pending'))) return segment;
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
        : finalMeta.stopReason !== 'error' &&
          !isUserStoppedTurn(finalMeta.stopReason) &&
          finalMeta.userStopped !== true &&
          finalMeta.backgroundPending !== true;
    if (!finalSettled) return segment;

    // 末回合真正的 trailing text 才是最终交付；同区间里的历史待办、阶段汇报和
    // 后台公告仍属过程，不能仅因位于最后的 Worked for 之后就留在外面。
    const hasTrailingText = segment.some(
      (it) => it.type === 'msg' && renderItemGenKey(it) === finalKey && trailingTextIds.has(it.msg.id),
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
        ((finalTurnItem && (trailingTextIds.has(it.msg.id) || it.msg.kind === 'turn_end')) ||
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
 * 静默，避免同词重复。倒扫遇 turn_end 封闭该回合；user 气泡即止。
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
    if (m.kind === 'tool_call' && (m.status === 'in_progress' || m.status === 'pending')) return true;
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
    // 会话公告可以在 turn_end 后到达，但它不开启新回合。
    if (m.kind === 'system') continue;
    if (m.kind === 'turn_end') {
      closedTurns.add(m.turnId);
      continue;
    }
    if (closedTurns.has(m.turnId)) continue;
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
 *  - 空计划、会话级计划与 turnId=0 的待办快照；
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
      // 与 buildStream 同规：空计划 / 会话级待办 / turnId=0 不落对话流。
      if ((m.entries ?? []).length === 0 || m.sessionLevel === true || m.turnId === 0) continue;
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

/** 原始工具名 → 英文过去式动词（qoder/claude code 风格明细行）。 */
const TOOL_VERBS: Array<[RegExp, string]> = [
  // kimi 塔模式（Tower* 工具族）必须**排在表头**：下面 `/todo|plan/` 会匹配
  // `TowerPlan`（含 "plan" 子串）→ 若不抢先，塔的规划动作会被读成普通「Planned」，
  // 丢掉「这是塔在编排」的语义。全部用 `^` 锚定工具名开头，杜绝误伤。
  [/^towerinit/, 'Initialized'],
  [/^towerplan|^towermission/, 'Planned'],
  [/^towerspawn/, 'Delegated'],
  [/^towermerge/, 'Merged'],
  [/^towerreview/, 'Reviewed'],
  [/^towerteardown/, 'Tore down'],
  [/^towersend|^towerinbox/, 'Coordinated'],
  [/^towerfinding/, 'Filed'],
  [/^towerstatus/, 'Checked'],
  // 代码评审结论（claude ReportFindings）：必须在任何包含 "find" 的规则之前。
  [/^report_?findings/, 'Reviewed'],
  [/grep/, 'Grepped'],
  [/glob/, 'Globbed'],
  [/read/, 'Read'],
  [/list|^ls$/, 'Listed'],
  [/web_search/, 'Searched web'],
  [/search/, 'Searched'],
  [/fetch/, 'Fetched'],
  [/todo|plan/, 'Planned'],
  // agy 的 manage_task 是后台任务管理（status/kill/list），不是子代理派发；
  // 必须先于下面的 `/task|agent/` 命中，否则会被读成「Delegated」。
  [/manage_?task/, 'Managed'],
  [/task|agent/, 'Delegated'],
  // omp 扩展工具面（lsp/debug/browser/eval/hub/ast）。
  [/^lsp$/, 'Inspected'],
  [/debug/, 'Debugged'],
  [/browser/, 'Browsed'],
  [/eval|python|notebook/, 'Evaluated'],
  [/^hub$/, 'Coordinated'],
  [/ast_grep/, 'Matched'],
  [/inspect_image|vision/, 'Inspected'],
  [/generate_image/, 'Generated'],
  [/edit|patch/, 'Edited'],
  [/write/, 'Wrote'],
];

/** 动词位 + 对象位（文件类提取纯文件名，防止全路径撑爆排版）。 */
export function toolLabel(msg: ToolCallView): { verb: string; object?: string } {
  // 代理间消息类（SendMessage / ListAgents）的行标签由它们的**结果字段**决定
  // （动词区分「唤醒已在跑的代理」与「发消息」，对象取 CLI 自报的短引用）——
  // 走通用动词表只会得到 'Messaged' + 工具原名当对象，读不出对谁做了什么。
  const agentMsg = agentMessageView(msg);
  if (agentMsg) return { verb: agentMsg.verb, object: agentMsg.object };
  const name = (msg.toolName ?? '').toLowerCase();
  // 命令与搜索行的对象是**主体原文**（命令行 / pattern），不是路径片段：
  // 搜索根与 pattern 里的 `/` 会被 `cleanFile` 截成末段（`src/**/*.ts` → `*.ts`、
  // `grep {pattern, path}` → 目录名），行内读不出「搜了什么 / 跑了什么」
  //（2026-10-18 真机 `Grepped grep` 同族报障）。
  if (msg.toolKind === 'execute') return resolveDirectToolLabel(msg, 'Ran', 'execute', name);
  if (msg.toolKind === 'search') {
    const hit = TOOL_VERBS.find(([re]) => name && re.test(name));
    return resolveDirectToolLabel(msg, hit?.[1] ?? 'Searched', 'search', name);
  }
  const strippedTitle = (msg.title ?? '').replace(/^(?:edit|write|patch|modify|read)(?:\s*:\s*|\s+)/i, '').trim();
  const isRead = msg.toolKind === 'read' || /read/.test(name);
  const rawTarget = resolveToolFileTarget(msg, strippedTitle, isRead, name);
  // read：剥 `[path#hash]` 信封 + 拆尾部内联选择器（`:raw` / `:N+K` / 多区间…），
  // 行内对象 = 文件名 + 选择器（同一文件全文 + 区间不再显示成两行同名）。
  const titleTarget = isRead ? unwrapReadTitle(strippedTitle) : '';
  const target = isRead ? unwrapReadTitle(rawTarget) : rawTarget;
  const targetSplit = isRead ? splitReadSelector(target) : { path: target };
  const titleSplit = isRead ? splitReadSelector(titleTarget) : { path: titleTarget };
  const cleanFile = targetSplit.path.split(/[\\/]/).pop() || targetSplit.path;
  const selector = targetSplit.selector ?? titleSplit.selector;
  const object = isRead && selector ? `${cleanFile}:${selector}` : cleanFile;
  for (const [re, verb] of TOOL_VERBS) if (name && re.test(name)) return finalizeToolLabel(verb, object, name);
  switch (msg.toolKind) {
    case 'read':
      return finalizeToolLabel('Read', object, name);
    case 'edit':
      return finalizeToolLabel('Edited', cleanFile, name);
    case 'write':
      return finalizeToolLabel('Wrote', cleanFile, name);
    case 'search':
      return finalizeToolLabel('Searched', msg.title, name);
    case 'fetch':
      return resolveDirectToolLabel(msg, 'Fetched', 'fetch', name);
    default: {
      const verbMatch = msg.title.match(/^(\w+)\s+(.+)$/);
      if (verbMatch && verbMatch[2] && (verbMatch[2].includes('/') || verbMatch[2].includes('\\'))) {
        const obj = verbMatch[2].split(/[\\/]/).pop() || verbMatch[2];
        return { verb: verbMatch[1]!, object: obj };
      }
      return { verb: msg.title };
    }
  }
}

// ------------------------------------------- 代理间消息类工具（claude 专属工具名）

/**
 * 代理间消息类工具（claude CLI 内建的 `SendMessage` / `ListAgents`）的**人话化** ——
 * 双端唯一实现：行标签（`toolLabel`）与明细正文（`agentMessageDetail`）都从这里出。
 *
 * 为什么需要：这两条工具的结果是**一行 JSON**。实测一条 SendMessage（2026-09-21，
 * 真实会话落盘 `messages/<id>.json`）：
 *   `{"success":true,"message":"Resuming agent a32c245",
 *     "resumedAgentId":"a32c245ddeaa58fd4","pin":{"id":"a32c245ddeaa58fd4",
 *     "name":"a32c245ddeaa58fd4","ref":"737d2d"}}`
 * 旧口径下卡面只有工具原名 + 原始 JSON，用户读到的是「SendMessage {…gibberish…}」：
 * 既看不出**对谁**做了**什么**（唤醒一个已在跑的代理，还是派发新代理？），
 * 也容易把它误当 Task/Agent 的**子代理派发卡** —— 它其实是给**已存在**的代理递消息。
 *
 * 口径（全部取自引擎自报字段，不臆造）：
 *   · 动词：结果带 `resumedAgentId`（或 message 以 `Resuming` 开头）→ `Resumed`；
 *     否则 `Messaged`；`ListAgents` → `Listed`。与其余工具动词同为英文过去式；
 *   · 对象：**短引用优先** —— `pin.ref`（CLI 自己的 6 位别名）→ `pin.name` →
 *     `resumedAgentId`。完整 uuid 会撑爆细行，故 ref 在场就用 ref；
 *   · 明细：引擎自报的 `message`（或 `error`）一行 + `→ 名称 (ref)` 一行；其余顶层
 *     字段按 `k: v` 尾巴兜住（引擎将来加字段也不会被静默吞掉）。
 *
 * **结果缺席或解析不出时只给动词**（行读作「Messaged」，明细交调用方回退原始文本）——
 * 没数据就不编对象与明细，与「有值才建键」同一纪律。`ListAgents` 的结果是**纯文本
 * 花名册**（2026-10-03 本机 112 会话实测，旧注释「无实测样本」已证伪），故其计数走
 * `parseAgentRoster`；解析不出时才回落 `agents`。
 *
 * 动词分流：`resumedAgentId` / `Resuming…` → `Resumed`；`Message queued…` → `Queued`；
 * 其余 → `Messaged`。
 *
 * 引擎归属：这两个工具名只出现在 claude（CLI 内建 agent-team 工具），其它引擎没有
 * 对应物；匹配按**工具名**，不认识的名字自然落到既有兜底路径，无需逐引擎登记。
 */
export interface AgentMessageView {
  /** 行动词（英文过去式，与 `TOOL_VERBS` 同风格）。 */
  verb: string;
  /** 行对象（短引用优先；取不到则不带对象位）。 */
  object?: string;
  /** 明细正文（人话化）；`undefined` = 解析不出来，调用方回退原始文本。 */
  detail?: string;
}

/** 已被明细消费的顶层键（不再重复出现在 `k: v` 尾巴里）。 */
const AGENT_MESSAGE_CONSUMED = new Set(['success', 'message', 'error', 'resumedAgentId', 'pin']);

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function trimmedString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** 解析结果文本为 JSON（对象 / 数组皆可）；非 JSON 或解析失败 → `undefined`。 */
function parseResultJson(text: string | undefined): unknown {
  const s = (text ?? '').trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return undefined;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
}

/** 短引用：`pin.ref` → `pin.name` → `resumedAgentId` → `pin.id`（取到第一个有值的）。 */
function agentMessageRef(rec: Record<string, unknown> | undefined): string | undefined {
  const pin = asRecord(rec?.pin);
  return trimmedString(pin?.ref) ?? trimmedString(pin?.name) ?? trimmedString(rec?.resumedAgentId) ?? trimmedString(pin?.id);
}

/** 值 → 明细尾巴里的一行（对象 / 数组压成单行 JSON，长值截断）。 */
function compactValue(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const one = (s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > 200 ? `${one.slice(0, 200)}…` : one;
}

// ---------------------------------------------------- 花名册（ListAgents 纯文本）

/**
 * 花名册成员（子代理或对等会话）。
 *
 * 字段全部取自引擎原文，**不译不猜**：`state` 是引擎自己的状态词（running /
 * idle / busy / interactive…），`age` 是原文年龄串（`"6m"`）—— 刻意不转成数字，
 * 避免误算与「精确到秒」的假象。缺字段即 `undefined`（「有值才建键」纪律）。
 */
export interface RosterMember {
  kind: 'subagent' | 'peer';
  /** 主名：subagent → 角色名（无角色则回落引擎 id）；peer → 会话名。 */
  name: string;
  /** 引用：subagent → 引擎 id；peer → 6 位短引用（无则 undefined）。 */
  ref?: string;
  /** peer 专属：会话模式词（interactive…），展示时与 state 并置。 */
  mode?: string;
  /** 状态词原文（running / idle / busy / interactive…）。 */
  state?: string;
  /** 原文年龄（`"6m"`，取自 `started <age> ago`）—— 不转数字。 */
  age?: string;
  /** 引擎原文描述（dsh `list_agents` 的 `— <description>` 尾巴；Claude 花名册无此字段）。 */
  description?: string;
}

/**
 * ListAgents 花名册的结构化视图。
 *
 * 真实样本（本机 112 个会话落盘实测）：
 * ```
 * This session is cyberslots-f9 [42ba04] — the name other sessions use to message it (...)
 *
 * Subagents (1):
 *   a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago
 *
 * Peer sessions (3):
 *   cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago
 * ```
 * 注意这是**纯文本**、不是 JSON —— 旧口径（`parseResultJson`）必然解析失败，
 * 花名册信息整块被丢弃（用户只看到「Listed agents」一行）。
 *
 * **dsh `list_agents`（0.2.2-alpha.3 起）是另一种纯文本形态**：没有 header / 小节，
 * 逐行 `name [status] — description`（根恒为 `lead`，后代是 `reviewer/checker`
 * 路径）。两种形态互斥，解析器先试 Claude header/小节，未命中再试 dsh 逐行。
 */
export interface AgentRoster {
  /** 本会话名（`cyberslots-f9`；仅 Claude 花名册有 header）。 */
  sessionName?: string;
  /** 本会话短引用（`42ba04`；仅 Claude 花名册有 header）。 */
  sessionRef?: string;
  /** 花名册形态：claude = header/小节/· 分隔；dsh = 逐行 `name [status] — description`。
   *  缺省按 claude 处理（历史数据）。 */
  format?: 'claude' | 'dsh';
  /** dsh 花名册的根成员（`lead [status] — root agent`）：它不是子代理，单列。 */
  root?: RosterMember;
  subagents: RosterMember[];
  peers: RosterMember[];
  /** 未识别的小节（引擎将来加 section 不被静默吞）。 */
  extras: { title: string; lines: string[] }[];
  /** 小节内无法解析的行（段数不足等）—— 不丢内容。 */
  rawLines: string[];
}

/** 解析一行成员：`\s+·\s+`（U+00B7）切 4 段；段 4 = `started <age> ago`。 */
function parseRosterMemberLine(line: string, kind: 'subagent' | 'peer'): RosterMember | undefined {
  const parts = line.split(/\s+·\s+/).map((p) => p.trim());
  if (parts.length !== 4) return undefined;
  const [a, b, c, d] = parts as [string, string, string, string];
  const ageM = d.match(/^started\s+(.+?)\s+ago$/);
  const age = ageM ? ageM[1] : undefined;
  if (kind === 'subagent') {
    // [id, role, state, started …]
    if (!a) return undefined;
    return { kind, name: b || a, ref: a, state: c || undefined, age };
  }
  // peer：[name [ref], mode, state, started …]
  const nm = a.match(/^(\S+)\s*\[(\w+)\]$/);
  return { kind, name: nm ? nm[1]! : a, ref: nm ? nm[2] : undefined, mode: b || undefined, state: c || undefined, age };
}

/**
 * dsh `list_agents`（0.2.2-alpha.3 起）的逐行花名册：
 *   `<name> [<status>]` 或 `<name> [<status>] — <description>`
 * 根名恒为 `lead`，后代名是 `reviewer/checker` 路径；状态词取引擎原文
 * （running / inactive / corrupt / unsupported / unavailable），**不译不猜**。
 * 名字里可以含 `/`，故按「首个空白 + `[...]`」切，不按 token 数量猜。
 */
function parseDshRosterLine(line: string): RosterMember | undefined {
  // 状态词取 dsh `list_agents` 的协议枚举（running / inactive / corrupt /
  // unsupported / unavailable）—— 收紧到枚举值，避免把任意 `x [y]` 文本误报成成员；
  // 未来新增状态会落 rawLines（不丢内容），而不是被猜成成员。
  const m = /^(\S+)\s+\[(running|inactive|corrupt|unsupported|unavailable)\](?:\s+—\s+(.*))?$/.exec(line);
  if (!m) return undefined;
  const name = m[1]!.trim();
  const state = m[2]!.trim();
  if (!name) return undefined;
  const description = m[3]?.trim();
  return { kind: 'subagent', name, state, ...(description ? { description } : {}) };
}

/**
 * 解析 dsh 花名册：至少一行命中 `name [status]` 才认（避免把任意 `x [y]` 文本
 * 误报成成员）；`lead` 根单列到 `root`，其余进 `subagents`。未命中行落 `rawLines`。
 */
function parseDshRoster(lines: readonly string[]): AgentRoster | undefined {
  const roster: AgentRoster = { format: 'dsh', subagents: [], peers: [], extras: [], rawLines: [] };
  let matched = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const member = parseDshRosterLine(line);
    if (!member) {
      roster.rawLines.push(line);
      continue;
    }
    matched += 1;
    if (roster.root === undefined && member.name === 'lead') roster.root = member;
    else roster.subagents.push(member);
  }
  return matched > 0 ? roster : undefined;
}

/**
 * 解析 ListAgents 的纯文本花名册 → 结构化视图。**双端唯一实现**（契约 24）。
 *
 * 零启发式逐行解析：header 行 → 小节头（`Subagents (N):` / `Peer sessions (N):`）
 * → 成员行。任何解析不出的行都进 `rawLines` / `extras`，**绝不丢内容**。
 *
 * 判定：**header 命中即返回 roster**（即使 0 小节，未识别文本落 `rawLines`）——
 * 空团队的真实回包是 `This session is …` + `No reachable agents…`，旧口径因
 * 「无小节」把它整块判成解析失败，用户只看到「Listed」而看不到原因。有可识别
 * 小节但没有 header 仍返回 roster（保持既有容错）；无 header 且无小节时**再试
 * dsh 的逐行形态**（`name [status] — description`），两者都不命中才返回
 * `undefined`（不把错误页 / 日志误报成空花名册，调用方回退 ToolLine 原文）。
 */
export function parseAgentRoster(text: string | undefined): AgentRoster | undefined {
  const src = (text ?? '').trim();
  if (!src) return undefined;
  const lines = src.split(/\r?\n/);
  const roster: AgentRoster = { subagents: [], peers: [], extras: [], rawLines: [] };
  const header = lines[0]?.match(/^This session is (\S+)\s*\[(\w+)\]/);
  if (header) {
    roster.sessionName = header[1];
    roster.sessionRef = header[2];
  }
  let section: 'subagents' | 'peers' | { extra: { title: string; lines: string[] } } | null = null;
  let sawSection = false;
  for (let i = header ? 1 : 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (!t) continue;
    const sec = t.match(/^(Subagents|Peer sessions)\s*\((\d+)\):\s*$/);
    if (sec) {
      sawSection = true;
      section = sec[1] === 'Subagents' ? 'subagents' : 'peers';
      continue;
    }
    const ext = t.match(/^([A-Z][\w ]*?)\s*\((\d+)\):\s*$/);
    if (ext) {
      sawSection = true;
      const extra = { title: ext[1]!.trim(), lines: [] as string[] };
      roster.extras.push(extra);
      section = { extra };
      continue;
    }
    if (section === 'subagents') {
      const m = parseRosterMemberLine(t, 'subagent');
      if (m) roster.subagents.push(m);
      else roster.rawLines.push(t);
    } else if (section === 'peers') {
      const m = parseRosterMemberLine(t, 'peer');
      if (m) roster.peers.push(m);
      else roster.rawLines.push(t);
    } else if (section && typeof section === 'object') {
      section.extra.lines.push(t);
    } else {
      roster.rawLines.push(t);
    }
  }
  if (header !== null || sawSection) return { ...roster, format: 'claude' };
  // 无 Claude header / 小节：再试 dsh 的逐行 `name [status] — description` 形态。
  // 两种引擎的形态互斥（dsh 没有 header/section），故顺序探测不会互相误判。
  return parseDshRoster(lines);
}

// ------------------------------------------------ 终态快照重复压缩（相邻折叠）

/** 快照折叠只认终态；`proposed` 不是终态（在途提案不能被当成「同一快照」折叠）。 */
const SNAPSHOT_TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);

/** 第一个非空正文（`content.text` 桌面 / `detail` 手机）：空串与纯空白视为缺失。 */
function firstNonEmptyText(...values: Array<string | undefined>): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

/**
 * 终态 ListAgents 快照的稳定签名（`undefined` = 不参与折叠）。
 *
 * 只认 `toolName ∈ {listagents, list_agents}`（小写）且 status ∈ 终态集合
 * `{completed, failed, canceled}`；`pending / in_progress / proposed` 一律 undefined。
 *
 * 正文取 `content.text` 与 `detail` 中**第一个非空者**（空串视为缺失，不能因为
 * 桌面 `content.text === ''` 就丢掉手机 `detail`）。两者都缺失时返回 undefined：
 * 手机端 `detailDeferred` 未取回时，绝不能把不同快照误判成同一签名（宁可少折）。
 *
 * 签名区分状态与原因：
 *  · 花名册解析成功 → 结构化签名，**只忽略 `age`**；`rawLines/extras` 必须进签名
 *    （不同失败原因 / 告警不能被当成同一快照）；
 *  · 解析失败 → `{v, toolName, status, text}`，状态不同不折叠。
 * `age` 随时间自然增长（`started 6m ago` → `started 9m ago`），把它算进签名会让
 * 同一份花名册永远折不起来；其余字段都是引擎快照的稳定内容。
 */
export function snapshotSignature(msg: ToolCallView): string | undefined {
  const toolName = (msg.toolName ?? '').toLowerCase();
  if (toolName !== 'listagents' && toolName !== 'list_agents') return undefined;
  const status = msg.status;
  if (!status || !SNAPSHOT_TERMINAL_STATUSES.has(status)) return undefined;
  const text = firstNonEmptyText(msg.content?.text, msg.detail);
  if (!text) return undefined;
  const roster = parseAgentRoster(text);
  if (!roster) return JSON.stringify({ v: 1, toolName, status, text: text.trim() });
  const member = (m: RosterMember): { name: string; ref?: string; mode?: string; state?: string; description?: string } => ({
    name: m.name,
    ref: m.ref,
    mode: m.mode,
    state: m.state,
    description: m.description,
  });
  return JSON.stringify({
    v: 1,
    toolName,
    status,
    format: roster.format,
    sessionName: roster.sessionName,
    sessionRef: roster.sessionRef,
    root: roster.root ? member(roster.root) : undefined,
    subagents: roster.subagents.map(member),
    peers: roster.peers.map(member),
    extras: roster.extras,
    rawLines: roster.rawLines,
  });
}

/** 折叠后的一行：`entries` 保留被折叠的全部条目（供 `×N` 逐条展开），`repeat` ≥ 1。 */
export interface CollapsedRow<T> {
  entries: T[];
  repeat: number;
}

/**
 * 只折叠**相邻**同签名行：思考或其它工具（签名为 undefined）会打断；`repeat` 初值 1，
 * `repeat === entries.length`。返回的每一行都携带全部被折叠条目（不是只留代表条目）。
 */
export function collapseSnapshotRuns<T extends { kind: string }>(entries: readonly T[]): Array<CollapsedRow<T>> {
  const rows: Array<CollapsedRow<T>> = [];
  let lastSignature: string | undefined;
  for (const e of entries) {
    const signature = e.kind === 'tool_call' ? snapshotSignature(e as unknown as ToolCallView) : undefined;
    const last = rows[rows.length - 1];
    if (signature !== undefined && signature === lastSignature && last) {
      last.entries.push(e);
      last.repeat += 1;
      continue;
    }
    rows.push({ entries: [e], repeat: 1 });
    lastSignature = signature;
  }
  return rows;
}

/**
 * 代理间消息工具 → 行标签 + 人话明细；非该类工具返回 `undefined`。
 *
 * 结果正文的**承载字段两端不同**：桌面消息保留 `content.text`，手机端投影时把它
 * 压平成了 `detail`（见 `remote/protocol.ts` 的 tool_call 视图）。此处两者都认 ——
 * 双端共用这一份实现，谁也不必在自己的投影里再抄一遍解析。
 */
export function agentMessageView(call: { toolName?: string; title?: string; content?: { text?: string }; detail?: string }): AgentMessageView | undefined {
  const raw = call.content?.text ?? call.detail;
  const xagentView = formatXAgentMessageView(
    call.toolName,
    raw,
    {
      asRecord,
      trimmedString,
      parseResultJson,
      compactValue,
    },
    call.title,
  );
  if (xagentView) return xagentView;
  const name = (call.toolName ?? '').toLowerCase();
  if (!isAgentToolName(name)) return undefined;
  if (name === 'listagents' || name === 'list_agents') {
    // ListAgents 的结果是**纯文本花名册**（不是 JSON）—— 走 parseAgentRoster 取计数，
    // 解析成功才带数量；解析不出（在途 / 旧格式）只给动词（调用方回退原文）。
    const roster = parseAgentRoster(raw);
    if (roster) {
      // 与验收文案逐字一致：`Listed 0 agents · 0 peers` / `Listed 1 agent · 3 peers`。
      const count = (v: number, one: string, many: string): string => `${v} ${v === 1 ? one : many}`;
      // dsh 的花名册是**单树**（根 lead + 后代），没有 peer 小节 —— 只报 agent 计数，
      // 不硬凑一个恒 0 的 `· 0 peers`（那会被读成「查过对等会话」）。
      if (roster.format === 'dsh') {
        return { verb: 'Listed', object: count(roster.subagents.length, 'agent', 'agents') };
      }
      return {
        verb: 'Listed',
        object: `${count(roster.subagents.length, 'agent', 'agents')} · ${count(roster.peers.length, 'peer', 'peers')}`,
      };
    }
    const parsed0 = parseResultJson(raw);
    const rec0 = asRecord(parsed0);
    const list0 = Array.isArray(parsed0) ? parsed0 : Array.isArray(rec0?.agents) ? (rec0!.agents as unknown[]) : undefined;
    // 既非 roster 也非 JSON 列表（headerless 裸原因句）：只给动词，不带计数。
    return list0 ? { verb: 'Listed', object: `agents (${list0.length})` } : { verb: 'Listed' };
  }
  const parsed = parseResultJson(raw);
  const rec = asRecord(parsed);
  // 结果还没到（在途）或解析不出：**动词仍按工具名给**（行读作「Messaged」总比
  // 「SendMessage」好读，且这不是编数据 —— 动词来自工具语义），但不带对象与明细
  // （明细由调用方回退原文，绝不吞引擎输出）。
  if (!rec) return { verb: 'Messaged' };
  const line = trimmedString(rec.message) ?? trimmedString(rec.error);
  const resumed = !!trimmedString(rec.resumedAgentId) || /^resuming\b/i.test(line ?? '');
  // 「排队投递」形态（真实样本 90 次）：`Message queued for delivery to <id> at its
  // next tool round.` —— 与「唤醒已在跑的代理」（Resumed）区分开，读作 Queued。
  const queued = /^message queued\b/i.test(line ?? '');
  const ref = agentMessageRef(rec);
  const lines: string[] = [];
  if (line) lines.push(line);
  if (ref) {
    const pin = asRecord(rec.pin);
    const full = trimmedString(pin?.name);
    lines.push(full && full !== ref ? `→ ${full} (${ref})` : `→ ${ref}`);
  }
  for (const [k, v] of Object.entries(rec)) {
    if (AGENT_MESSAGE_CONSUMED.has(k) || v == null) continue;
    lines.push(`${k}: ${compactValue(v)}`);
  }
  return { verb: resumed ? 'Resumed' : queued ? 'Queued' : 'Messaged', object: ref, detail: lines.length ? lines.join('\n') : undefined };
}

/** 明细正文（双端 `ToolLine` 的展开区用）：人话化结果，`undefined` = 回退原始文本。
 *
 * ListAgents 例外：其花名册原文**比「Listed」有用**，但仅在 `parseAgentRoster`
 * **解析成功**时返回原文（真实花名册形态）；非花名册输入（如 JSON 数组）仍返回
 * `undefined`，保住既有「不猜格式」语义。 */
export function agentMessageDetail(call: { toolName?: string; title?: string; content?: { text?: string }; detail?: string }): string | undefined {
  const name = (call.toolName ?? '').toLowerCase();
  if (name === 'listagents' || name === 'list_agents') {
    const raw = call.content?.text ?? call.detail;
    return parseAgentRoster(raw) ? raw : undefined;
  }
  return agentMessageView(call)?.detail;
}

// ---------------------------------------------------------------- 工具组摘要

/**
 * 取工具组的一行引擎摘要（claude `tool_use_summary.summary`）—— 双端唯一实现。
 *
 * 为什么挂在**最后一条带摘要的条目**上而不是组对象：摘要在 wire 上是独立帧，
 * 携带 `preceding_tool_use_ids`；它到达时组可能已收口。按「组内最后一个非空
 * `groupSummary`」取值，既不受到达顺序影响，也能在历史回放（消息库）里原样复原。
 *
 * 只读 `groupSummary`（`content.text` 是工具结果正文，任何摘要都不得覆盖它）。
 * **两种载体都要认**：桌面 `UnifiedMessage(tool_call)` 放在 `content.groupSummary`，
 * 手机端的 `RemoteMessage` 投影把它提到**顶层** `groupSummary` —— 只认前者会让
 * 手机端整条摘要通道静默失效（两端同源调用本函数）。
 */
export function toolGroupSummary<
  T extends { kind: string; content?: { groupSummary?: string }; groupSummary?: string },
>(entries: readonly T[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind !== 'tool_call') continue;
    const text = (e.content?.groupSummary ?? e.groupSummary)?.trim();
    if (text) return text;
  }
  return undefined;
}
