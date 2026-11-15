/**
 * messageFold — 「事件 → 消息列表」折叠的唯一真源。
 *
 * 来源：原样抽离自渲染层 `chatStore.foldMessage`（5711-6079），并把 `applyEnvelope`
 * 包裹层里**会改消息**的分支一并并入（planDoc 提升 / usage.update 回填 / session.status
 * 待办收敛 / system.notice / modes.update 计划退出标记 / turn.retry.* 错误卡脚注），
 * 使「改消息」只有一个入口。
 *
 * 为什么收进 shared：消息持久化权威在主进程（messageStore 用本函数折叠引擎事件并
 * 落盘），渲染层只做展示。放 shared 而不是 main 下，是为了让渲染层测试与对拍探针
 * 能直接复用同一实现，从编译期杜绝「双端两份折叠」的分叉可能。
 *
 * 纯度：只依赖入参（messages / event / ctx），不读任何全局状态；唯二副作用源
 * `Date.now` / `crypto.randomUUID` 可经 ctx 注入（测试用，生产缺省即可）。
 * 事件序要求：与线上落盘同源——调用方必须按事件到达顺序逐个喂入。
 */

import type {
  EngineEvent,
  EngineId,
  SubagentTranscriptEntry,
  ToolCallContent,
  UnifiedMessage,
} from './types';
import { planModeSupported } from './types';

const USAGE_REPAIRED_ON_WRITE: Record<EngineId, boolean> = {
  claude: true,
  codex: false,
  kimi: false,
  opencode: false,
  dsh: false,
  omp: false,
  pi: false,
  antigravity: false,
  qoder: false,
};
import { pendingQuestionInsertIndex } from './messageOrder';
import { isEngineProbeNotice } from './engineProbeNotice';
import { buildErrorDetail, normalizeErrorMessage } from './errorDetail';
import { healWorkflowCardMessage, isTerminalToolStatus, workflowViewHasActiveMembers } from './workflowSettle';

/** 折叠上下文：回合/会话级快照，由调用方（主进程 messageStore）按事件时刻构建。 */
export interface FoldCtx {
  /** turn_end 盖章：回合发生时的引擎（中途换引擎不串账）。 */
  engine?: EngineId;
  /** turn_end 盖章：回合发生时的模型 id。 */
  modelId?: string;
  /** 会话 agentPreset（仅 dsh 有值）：Plan 闸口按 preset 分档（planModeSupported）。 */
  agentPreset?: string;
  /** 历史死参（旧 foldMessage 的 stamp.effort）：turn_end 从不写它，保留只是
   *  让旧调用形状（渲染层别名 foldMessage）编译兼容。 */
  effort?: string;
  /** turn.ended 的工具卡兜底收敛口径：回合确为中断终止才标 canceled。 */
  aborted?: boolean;
  /** 事件生效**之前**的 planMode：text.delta 的 planDoc 提升门禁 + modes.update
   *  的 plan→build 跳变判定都用它。 */
  planMode?: boolean;
  /** turn.retry.recovered 的「已自动恢复」后缀语言（主进程取 settings.language）。 */
  lang?: 'zh' | 'en';
  /** 测试注入点：时钟。 */
  now?: () => number;
  /** 测试注入点：id 生成。 */
  uuid?: () => string;
  /** 当前显式 prompt 的唯一认领者；自起/回放回合不得按消息位置猜测。 */
  dispatchOwner?: { messageId: string; origin: string };
}

// ------------------------------------------------------------------ 计划文档

/** 逐引擎**显式表态**：该引擎的计划是否只能靠正文流提升才有卡片。
 *  显式全量表而非排除式黑名单：黑名单的缺省分支是 `true`，新引擎接入时会**静默**
 *  获得「正文流提升成计划卡」的行为（把普通回复误判成计划卡）。
 *
 *  **本表必须与 `engineCapabilities` 的 `planStream` 面同口径**（2026-10-01 收口）：
 *  `planStream` 声明 unsupported 的引擎，其降级说明就是「计划以普通正文流产出
 *  （planStreamsAsText 兜底口径）」—— 即那张卡**只能**由本表的正文提升产出，
 *  故必须为 `true`；**native 但没有 `plan.document` 的引擎同样必须为 `true`**
 *  （例如 opencode 的 plan.update 只承载待办行条）。否则计划模式在界面上
 *  **两头都落空**，用户拿得到方案文本却永远看不到计划卡。
 *
 *  opencode 的专属通道是 **plan.update**（2.2.2 起 `todowrite` 成功帧归一为待办
 *  行条），但它**不产 `plan.document`**：计划模式的长文没有原生文档卡。故
 *  `planStreamsAsText('opencode')` 必须为 `true` —— 否则计划模式会「有待办行条、
 *  却永远没有方案正文卡」。
 */
const PLAN_STREAMS_AS_TEXT: Record<EngineId, boolean> = {
  kimi: false,
  claude: false,
  opencode: true,
  // omp **无 plan 模式**（PLAN_MODE_SUPPORT=false），但它有专属的 todo 轴事件
  //（`plan.update`，按 native 表态，见 `@shared/engineCapabilities` 的 planStream 面）
  // —— 普通回复不该被提升成计划卡，故 false。
  'omp': false,
  antigravity: false,
  codex: false,
  dsh: true,
  // Pi 核心无计划模式/计划通道（PLAN_MODE_SUPPORT=false，planStream 面 unsupported）
  // → 计划只能经正文产出，普通回复不得被提升成计划卡。
  pi: true,
  // Qoder ACP 有原生 plan 帧（session/update.plan）与 ExitPlanMode 计划文档；
  // 计划走原生通道，不靠 planDoc 正文提升（普通回复不得被提升成计划卡）。
  qoder: false,
};

/** 计划是否经正文流产出（= 需要靠 planDoc 提升才有计划卡）。
 *  逐引擎核查过上游：kimi / claude / codex 的计划模式有专属事件通道
 *  （`plan.update` / `plan.document`），正文流只是普通回复 —— 提升会把回复摘要
 *  误判成计划卡。**opencode 不在此列**：它有原生的 `plan.update`（待办行条），
 *  但没有 `plan.document` —— 计划模式的方案正文仍只能经本表提升成卡
 *  （见 `PLAN_STREAMS_AS_TEXT` 的收口说明）。 */
export function planStreamsAsText(engine: EngineId | undefined): boolean {
  // 未知引擎（类型外的脏值）保守取 true —— 与旧实现的缺省同口径。
  return engine ? (PLAN_STREAMS_AS_TEXT[engine] ?? true) : true;
}

/** 计划文档启发式判定：markdown 标题/列表等结构特征，且不是裸 JSON。 */
export function looksLikePlanDoc(text: string): boolean {
  const t = text.trimStart();
  if (!t) return false;
  if (t.startsWith('{') || t.startsWith('[')) return false; // 裸 JSON/工具调用回显
  return /^#{1,4}\s/m.test(t) || /^([-*]|\d+\.)\s/m.test(t) || t.length > 300;
}

/** 同回合只保留最新一张计划文档卡：Plan 模式下模型常先写草案、经工具调用后再写
 *  正式方案，两段「像文档」的文本会各生成一张 💡 Plan 卡。新文本段成为 planDoc 时，
 *  把本回合更早的 planDoc 降级为普通正文；跨回合历史不受影响。 */
export function collapsePlanDocsPerTurn(
  messages: UnifiedMessage[],
  turnId: number,
): { messages: UnifiedMessage[]; demotedIds: string[] } {
  const last = messages[messages.length - 1];
  // 只在「新晋 planDoc 是最后一条」时收敛（由调用方先标记好再调用）。
  if (!last || last.kind !== 'text' || !last.planDoc) return { messages, demotedIds: [] };
  const demotedIds: string[] = [];
  const out = messages.map((m, i) => {
    if (i === messages.length - 1) return m;
    if (m.kind === 'text' && m.planDoc && m.turnId === turnId) {
      demotedIds.push(m.id);
      return { ...m, planDoc: false };
    }
    return m;
  });
  return demotedIds.length ? { messages: out, demotedIds } : { messages, demotedIds };
}

// ------------------------------------------------------------------ 内部辅助

/** 给任意遗留的流式文本/思考段收尾（清 streaming 标志）。
 *  新内容块（工具/计划/权限/另一段）开始时调用，无需等整个回合结束。 */
function endStreaming(messages: UnifiedMessage[], now: number): UnifiedMessage[] {
  if (!messages.some((m) => (m.kind === 'text' || m.kind === 'thinking') && m.streaming)) return messages;
  return messages.map((m) => {
    if ((m.kind === 'text' || m.kind === 'thinking') && m.streaming) {
      // 思考段收尾时定格耗时（首个 delta → 收尾），供折叠头展示。
      if (m.kind === 'thinking') return { ...m, streaming: false, durationMs: m.durationMs ?? now - m.createdAt };
      return { ...m, streaming: false };
    }
    return m;
  });
}

/** 任务型工具卡（toolName='task' / toolKind='task' / 卡内携带进度流）：
 *  异步派发类工具 —— 引擎正常收尾时主循环已拿到 spawn 回执、真实结果
 *  经 wait/read 结果卡呈现，父卡按「完成」收敛，不误标取消。覆盖
 *  kimi KAP / codex 子代理（toolName='subagent'
 *  但 toolKind='task' / content.progress）等（口径与 MessageItem.isTaskTool 一致）。 */
function isTaskLikeToolCall(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): boolean {
  return (m.toolName ?? '').toLowerCase() === 'task' || m.toolKind === 'task' || !!m.content?.progress;
}

/**
 * 子代理转录合并：适配层下发的条目按其 seq 定位（同 seq = 同一条目在更新），
 *  内容**整体替换** —— 适配层发的是该条目当前的完整正文（不是增量），因此丢帧
 *  不会损坏文本，且节流重发幂等。
 *
 *  **这是双端（桌面 + 手机）的合并侧真源**：本窗口比适配层的生产者窗口小的话，
 *  生产者给多少都会被这里再砍一次 —— 故与 `subagentStream.SUBAGENT_TRANSCRIPT_MAX`
 *  取同一值（2026-09-23 一起从 400 提到 2000，用户原则「能不截断则不截断」）。
 *  仍是**整条淘汰**的滚动窗口（防 payload/内存无界），不是把某条正文切成两半；
 *  子代理的最终结果不在窗口里（走 `content.text` 全文）。 */
const SUBAGENT_TRANSCRIPT_MAX = 2000;

export function mergeSubagentTranscript(
  prev: SubagentTranscriptEntry[] | undefined,
  next: SubagentTranscriptEntry[] | undefined,
): SubagentTranscriptEntry[] | undefined {
  if (!next?.length) return prev;
  /** seq → 合并结果下标（seq 单调递增，故下标即相对顺序）。 */
  const at = new Map<number, number>();
  const out: SubagentTranscriptEntry[] = [...(prev ?? [])];
  out.forEach((e, i) => at.set(e.seq, i));
  for (const e of next) {
    const i = at.get(e.seq);
    if (i === undefined) {
      at.set(e.seq, out.length);
      out.push(e);
      continue;
    }
    out[i] = e;
  }
  if (out.length > SUBAGENT_TRANSCRIPT_MAX) out.splice(0, out.length - SUBAGENT_TRANSCRIPT_MAX);
  return out;
}

/** task 卡 content 合并：progress 是增量流，event 未带时保留旧 progress；
 *  其余键保持覆盖语义（text 终态摘要等）。tail 拼接去重上限 40。 */
function mergeToolContent(
  prev: ToolCallContent | undefined,
  next: ToolCallContent | undefined,
  taskLike: boolean,
  engineTerminal = false,
): ToolCallContent | undefined {
  // 只有状态、没有 content 的终态帧同样是**引擎证据**：兜底收尾标（本应用推的结论）
  // 必须作废，否则「未收到终态」会一直挂在已被引擎收卡的卡上。
  if (!next) return engineTerminal && prev?.bgFallbackSettled ? { ...prev, bgFallbackSettled: undefined } : prev;
  // 兜底收尾标是本应用推的结论，不是引擎事实：一旦有新的引擎帧到达（迟到的真终态、
  // 产物回填、模型徽标…）即作废 —— 浅合并里只有显式 undefined 能擦掉 prev 的同名键，
  // 否则「可能仍在跑」的说明会挂在已有真结果的卡上。
  if (prev?.bgFallbackSettled) next = { ...next, bgFallbackSettled: undefined };
  if (next.taskPrompt === undefined && prev?.taskPrompt !== undefined) {
    next = { ...next, taskPrompt: prev.taskPrompt, taskPromptTruncated: prev.taskPromptTruncated };
  } else if (next.taskPrompt !== undefined) {
    next = { ...next, taskPromptTruncated: next.taskPromptTruncated ?? false };
  }
  // 子代理元数据保活：subagent 是整对象浅合并，转录增量帧（只带 progress）
  // 与 { model } 帧都会把派发帧写入的 agentType 顶掉 —— 同 taskPrompt
  // 先例（显式 undefined 也保留）整组沿用旧值；本帧带 subagent 时只补缺的类别，
  // 其余字段维持原有覆盖契约，绝不构造只含 agentType 的对象反噬 model/stats。
  //
  // **拆卡重试（runEpoch）**：同一张成员卡被引擎内部重试/同名再派发复用时，
  // 新 run 的帧带更大的 runEpoch。此时**不得**沿用上一轮 run 的转录/正文/进度/
  // 用量/模型 —— 否则重试卡会同时显示旧过程与新过程。普通路径不写 runEpoch
  // （同卡多成员共享 transcript，逐成员 epoch 会把兄弟成员的过程反复清空）。
  const epochChanged =
    prev?.subagent?.runEpoch !== undefined &&
    next.subagent?.runEpoch !== undefined &&
    prev.subagent.runEpoch !== next.subagent.runEpoch;
  if (next.subagent === undefined) {
    if (prev?.subagent) next = { ...next, subagent: prev.subagent };
  } else if (epochChanged) {
    // 新 run：subagent 整对象以本帧为准（不补旧 stats/model/agentType 等）。
    next = { ...next, subagent: { ...next.subagent } };
  } else {
    // 本帧带 subagent 时只补缺的寻址键与元数据；其余字段维持覆盖契约。
    const mergedSub = { ...next.subagent };
    if (mergedSub.agentType === undefined && prev?.subagent?.agentType !== undefined) {
      mergedSub.agentType = prev.subagent.agentType;
    }
    // 子代理名（dsh catalog v3）只在认领帧出现；后续 model/stats 帧不带它，
    // 不保活会让卡面名字在收口瞬间消失。
    if (mergedSub.name === undefined && prev?.subagent?.name !== undefined) {
      mergedSub.name = prev.subagent.name;
    }
    if (mergedSub.transcriptIds === undefined && prev?.subagent?.transcriptIds !== undefined) {
      mergedSub.transcriptIds = prev.subagent.transcriptIds;
    }
    if (mergedSub.sessionFile === undefined && prev?.subagent?.sessionFile !== undefined) {
      mergedSub.sessionFile = prev.subagent.sessionFile;
    }
    // stats/model 等终态帧可能缺省：不保活会让卡面在收口瞬间丢掉用量/模型徽标。
    if (mergedSub.stats === undefined && prev?.subagent?.stats !== undefined) mergedSub.stats = prev.subagent.stats;
    if (mergedSub.model === undefined && prev?.subagent?.model !== undefined) mergedSub.model = prev.subagent.model;
    if (mergedSub.modelSource === undefined && prev?.subagent?.modelSource !== undefined) {
      mergedSub.modelSource = prev.subagent.modelSource;
    }
    if (mergedSub.configured === undefined && prev?.subagent?.configured !== undefined) {
      mergedSub.configured = prev.subagent.configured;
    }
    if (mergedSub.drift === undefined && prev?.subagent?.drift !== undefined) mergedSub.drift = prev.subagent.drift;
    if (mergedSub.modelsUsed === undefined && prev?.subagent?.modelsUsed !== undefined) {
      mergedSub.modelsUsed = prev.subagent.modelsUsed;
    }
    if (mergedSub.runEpoch === undefined && prev?.subagent?.runEpoch !== undefined) {
      mergedSub.runEpoch = prev.subagent.runEpoch;
    }
    next = { ...next, subagent: mergedSub };
  }
  if (epochChanged && next.text === undefined) {
    // 浅合并里只有显式 undefined 能擦掉 prev.text（同 bgFallbackSettled 先例）。
    // 本帧自带 text 时保留新 run 的正文（新值会覆盖旧值，无需擦）。
    next = { ...next, text: undefined };
  }
  if (epochChanged && next.progress === undefined) {
    // 拆卡每帧应带 progress；万一某条 emit 漏带，也必须走 reset 分支，
    // 不能落进「保留 prev.progress」的兜底把旧 run 的转录/进度留下。
    next = { ...next, progress: {} };
  }
  if (!taskLike || !next.progress) {
    return taskLike && prev?.progress ? { ...prev, ...next, progress: prev.progress } : { ...prev, ...next };
  }
  const tail = [...(prev?.progress?.tail ?? [])];
  for (const line of next.progress.tail ?? []) {
    if (tail[tail.length - 1] !== line) tail.push(line);
  }
  // 进度行尾部窗口：**行数**窗口（每行本身就是单行摘要），不是内容刀口。
  // 2026-09-23 从 40 提到 200：40 行在长任务里会看不到前因，而单行文本的行数
  // 成本很低（200 行 × 常见几十字 ≈ 十几 KB）。
  if (tail.length > 200) tail.splice(0, tail.length - 200);
  const progress = epochChanged
    ? {
        // 新 run：进度/事件/尾部窗口全部以本帧为准，不沿用旧 run。
        ...next.progress,
        tail: next.progress.tail ?? [],
        transcript: next.progress.transcript ?? [],
      }
    : {
        ...(prev?.progress ?? {}),
        ...next.progress,
        tail,
        events: next.progress.events ?? prev?.progress?.events,
        transcript: mergeSubagentTranscript(prev?.progress?.transcript, next.progress.transcript),
      };
  return { ...prev, ...next, progress };
}

/** turn.retry.* 的错误卡脚注定位：优先本回合错误卡；某些适配器的 error 事件
 *  不带 turnId（落 -1）→ 退化为最近一张错误卡。返回 -1 = 没有可打的卡。 */
/** BYOK 排队状态行：文本前缀是适配器与折叠层共用的唯一标记（两种语言都覆盖）。 */
const QUEUE_NOTICE_RE =
  /^(上游(?:模型)?(?:仍在)?排队|上游已恢复|Upstream (?:model )?(?:is )?(?:still )?(?:queued|queue)|Upstream recovered)/i;

function isQueueNoticeText(text: string): boolean {
  return QUEUE_NOTICE_RE.test(String(text ?? '').trim());
}

/** 最近一条可合并的排队状态行。用户重新发话即视为新一段，不跨段合并。 */
function lastQueueNoticeIndex(messages: UnifiedMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'user') return -1;
    if (m.kind === 'system' && isQueueNoticeText(m.text)) return i;
  }
  return -1;
}

function lastErrorCardIndex(messages: UnifiedMessage[], turnId: number): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.kind === 'error' && m.turnId === turnId) return i;
  }
  // 第二遍只认「没有回合号」的错误卡（落 -1），或事件自身也没有回合号。
  // 带真实 turnId 的事件**不得跨回合**改旧卡：opencode 的引擎内重试现在投影成
  // turn.retry.*（本回合没有错误卡），若仍回退到任意旧卡，会把上一回合早已结束
  // 的红卡改成「第 N 次重试中 / 已自动恢复」—— 凭空复活一条旧错误。
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.kind === 'error' && (turnId < 0 || m.turnId === -1)) return i;
  }
  return -1;
}

// ------------------------------------------------------------------ 折叠本体

/**
 * 把一条事件折叠进消息列表，返回新数组（不改入参）。
 * 不处理的事件类型原样返回输入（同一引用）。
 *
 * 刻意**不**覆盖的事件（各有专属通道，别在这里加）：
 *  - `session.noteAppended`：主进程直写公告的回声同步，消息本体已由主进程落库，
 *    渲染层按 id 去重插入即可——进折叠会让主进程双写；
 *  - `goal.update` 完成公告 / `background.status` 合并公告：带状态（暂存窗、合并窗）
 *    的公告组装在主进程 messageStore 侧的胶水层，不在纯折叠里。
 */
export function foldMessages(messages: UnifiedMessage[], event: EngineEvent, ctx?: FoldCtx): UnifiedMessage[] {
  const now = ctx?.now?.() ?? Date.now();
  const uuid = ctx?.uuid ?? (() => crypto.randomUUID());
  switch (event.type) {
    case 'turn.started': {
      const owner = ctx?.dispatchOwner;
      if (!owner) return messages;
      const idx = messages.findIndex((m) => m.id === owner.messageId);
      if (idx < 0) return messages;
      const target = messages[idx]!;
      if (target.kind !== 'user' || (target.turnId !== -1 && target.turnId !== 0)) return messages;
      const next = messages.slice();
      next[idx] = { ...target, turnId: event.turnId };
      return next;
    }

    case 'user.echo': {
      const echoId = event.messageId ?? uuid();
      // **同 id 幂等**（与 messageStore.append 的按 id 幂等对称）：
      // `announceUser`（远程直发 / cron / 赛马，携带 messageId）与 prompt 通道的
      // `appendUserMessageFromPrompt` 会以**同一 id** 双通道到达，这是合法形态。
      // 旧实现无条件追加 → 库里真落两条同 id（视图侧被 tolerant put 按 id 原位
      // 替换而看不出，掩盖症状），快照写盘后下次水合即显形为「同一提问两个气泡」，
      // 且回退按 id 只截断到第一条、第二条永远清不掉。
      // 原位替换语义：后到者以最新文本/附件为准（回显通常先到、落库后到，
      // 两者内容一致；若不一致，后到者即用户可见的权威版本）。
      const existingIdx = messages.findIndex((m) => m.id === echoId);
      const prev = existingIdx >= 0 ? messages[existingIdx]! : undefined;
      const echo: UnifiedMessage = prev?.kind === 'user'
        ? {
            ...prev,
            turnId: event.turnId,
            text: event.text,
            attachments: event.attachments,
            sentAsGoal: event.sentAsGoal || prev.sentAsGoal,
          }
        : {
            kind: 'user',
            id: echoId,
            turnId: event.turnId,
            text: event.text,
            attachments: event.attachments,
            sentAsGoal: event.sentAsGoal || undefined,
            createdAt: now,
          };
      if (
        prev?.kind === 'user' &&
        prev.turnId === echo.turnId &&
        prev.text === echo.text &&
        prev.sentAsGoal === echo.sentAsGoal
      ) {
        return messages;
      }
      if (existingIdx >= 0) {
        const next = messages.slice();
        next[existingIdx] = echo;
        return next;
      }
      return [...endStreaming(messages, now), echo];
    }

    case 'text.delta':
    case 'thinking.delta': {
      const kind = event.type === 'text.delta' ? 'text' : 'thinking';
      // 引擎报的真实思考时长（opencode reasoning part.time）— 优先于墙钟。
      const engineDuration = event.type === 'thinking.delta' ? event.durationMs : undefined;
      const last = messages[messages.length - 1];
      // 引擎 messageId 变化（如自动重试重新生成）→ 强制切段，避免失败尝试的
      // 半截文本与重试正文粘在同一段气泡里（omp P1.2）。
      // messageId 必须随段持久化（见 UnifiedMessage text/thinking 变体）：只从
      // 事件上读而不落段，下一次折叠拿不到上一段的 id，判据永远为 false。
      const lastMessageId =
        last && (last.kind === 'text' || last.kind === 'thinking') ? last.messageId : undefined;
      const segmentBreak =
        event.messageId !== undefined && last?.kind === kind && last?.turnId === event.turnId && lastMessageId !== undefined && lastMessageId !== event.messageId;
      if (last && last.kind === kind && last.turnId === event.turnId && last.streaming && !segmentBreak) {
        const updated =
          last.kind === 'thinking'
            ? { ...last, text: last.text + event.text, durationMs: engineDuration ?? last.durationMs, messageId: event.messageId ?? last.messageId }
            : { ...last, text: last.text + event.text, messageId: event.messageId ?? last.messageId };
        // 尾替换：复制指针数组后原地换末元素，非尾部消息对象引用不变。
        const next = messages.slice();
        next[next.length - 1] = updated;
        return next;
      }
      // 纯时长回填（空 delta）但已没有在流的思考段 → 回填到本回合
      // 最近一段已收尾的思考（time.end 常晚于工具开始到达）。
      if (!event.text) {
        if (kind !== 'thinking' || engineDuration === undefined) return messages;
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i]!;
          if (m.kind === 'thinking' && m.turnId === event.turnId) {
            const next = [...messages];
            next[i] = { ...m, durationMs: engineDuration };
            return next;
          }
        }
        return messages;
      }
      // 开启新的文本/思考段前，先给上一段流式内容收尾。
      const base = endStreaming(messages, now);
      const segment: UnifiedMessage =
        kind === 'thinking'
          ? {
              kind,
              id: uuid(),
              turnId: event.turnId,
              text: event.text,
              streaming: true,
              createdAt: now,
              durationMs: engineDuration,
              ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
            }
          : {
              kind,
              id: uuid(),
              turnId: event.turnId,
              text: event.text,
              streaming: true,
              createdAt: now,
              ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
            };
      // 引擎可能先把 question.asked 发出来、稍后才送达提问前的最后一段
      // 正文快照（opencode 1.18.x 实测）：未应答提问卡之前的同回合文本
      // 是前导正文而不是答复后的续写，插到卡前保持阅读顺序。
      const questionAt = pendingQuestionInsertIndex(base, event.turnId);
      let out: UnifiedMessage[];
      if (questionAt >= 0) {
        // 迟到正文通常分多个 delta 连续到达：若卡前已有同段正文/思考，
        // 续接到既有段上，避免每次 delta 生成一个碎块。
        const prev = questionAt > 0 ? base[questionAt - 1] : undefined;
        if (prev?.kind === kind && prev.turnId === event.turnId) {
          out = base.slice();
          out[questionAt - 1] = prev.kind === 'thinking'
            ? { ...prev, text: prev.text + event.text, streaming: true, durationMs: engineDuration ?? prev.durationMs, messageId: event.messageId ?? prev.messageId }
            : { ...prev, text: prev.text + event.text, streaming: true, messageId: event.messageId ?? prev.messageId };
        } else {
          out = base.slice();
          out.splice(questionAt, 0, segment);
        }
      } else {
        out = [...base, segment];
      }
      // Plan 模式下的正文流标记为计划文档 — 主流只渲染缩略卡片。仅对「像文档」
      // 的文本生效：模型偶尔把工具调用 JSON 当正文吐（e2e 实测），那类内容不该
      // 包成计划卡。引擎限定（planStreamsAsText）：kimi/claude/codex 的计划走
      // 专属事件通道，正文流只是普通回复，提升会把回复摘要误判成计划卡；opencode
      // 的 `plan.update` 只承载待办行条、没有 `plan.document`，方案正文**正是靠
      // 这条兜底**才有计划卡。
      if (kind === 'text' && ctx?.planMode && planStreamsAsText(ctx.engine)) {
        const tail = out[out.length - 1];
        if (tail && tail.kind === 'text' && !tail.planDoc && looksLikePlanDoc(tail.text)) {
          // 同回合只保留最新一张计划文档卡：旧草案降级为普通正文，只留最新一份。
          return collapsePlanDocsPerTurn([...out.slice(0, -1), { ...tail, planDoc: true }], event.turnId).messages;
        }
      }
      return out;
    }

    case 'thinking.promote': {
      // 引擎把「写给用户的正文」当思考块返回（omp `ThinkingContent.narration`：
      // Claude Opus 5.5 在工具调用之间写的答复，上游以 signed thinking 块下发）。
      // 流式期宿主只能按 thinking 落地，`message_end` 才带该标志 —— 这里把已落地的
      // 思考段改判为正文，否则答复会折进「思考」块，回合结束后从正文里消失。
      //
      // 命中判据刻意从紧：同回合 + 同 messageId + **文本后缀**。思考段可能是
      // 「推理 + 正文」的拼接（相邻 thinking 块在流里没有边界），后缀命中即按边界
      // 切开；命不中一律原样返回 —— 宁可少改，绝不把推理内容错当正文塞给用户。
      if (!event.text) return messages;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.kind !== 'thinking' || m.turnId !== event.turnId) continue;
        if (event.messageId !== undefined && m.messageId !== event.messageId) continue;
        if (!m.text.endsWith(event.text)) return messages;
        const head = m.text.slice(0, m.text.length - event.text.length);
        const promoted: UnifiedMessage = {
          kind: 'text',
          id: uuid(),
          turnId: m.turnId,
          text: event.text,
          streaming: m.streaming,
          createdAt: m.createdAt,
          ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
        };
        const next = messages.slice();
        if (head) {
          // 推理前缀留在思考段（该块已结束），正文单独成段插在其后。
          next[i] = { ...m, text: head, streaming: false, durationMs: m.durationMs ?? now - m.createdAt };
          next.splice(i + 1, 0, promoted);
        } else {
          // 整段就是正文：原位换 kind，保住 id（journal 走 put 原位替换）。
          next[i] = { ...promoted, id: m.id };
        }
        return next;
      }
      return messages;
    }

    case 'tool.upsert': {
      // 既有工具卡的就地刷新（状态/进度更新）不插入新块 —— 不得动尾部文本段的
      // streaming：kimi 在正文流式输出途中会对仍在跑的工具高频推 tool_call_update，
      // 每次误收尾都会把一条回复切成几十条碎消息（实测正文中字、行内代码被劈开）。
      const idx = messages.findIndex((m) => m.kind === 'tool_call' && m.toolCallId === event.toolCallId);
      if (idx >= 0) {
        const prev = messages[idx]!;
        if (prev.kind !== 'tool_call') return messages;
        // 首个终态 status 到达时定格工具执行耗时（会话用量「工具调用」栏）。
        const durationMs =
          prev.durationMs ??
          (isTerminalToolStatus(event.status) ? Math.max(0, now - prev.createdAt) : undefined);
        const merged: UnifiedMessage = {
          ...prev,
          title: event.title ?? prev.title,
          toolKind: event.toolKind ?? prev.toolKind,
          toolName: event.toolName ?? prev.toolName,
          status: event.status ?? prev.status,
          content: mergeToolContent(prev.content, event.content, isTaskLikeToolCall(prev), isTerminalToolStatus(event.status)),
          locations: event.locations ?? prev.locations,
          durationMs,
        };
        const next = [...messages];
        next[idx] = merged;
        return next;
      }
      // 新工具调用开始 = 之前的文本流已结束，收尾遗留的流式 caret。
      const base = endStreaming(messages, now);
      return [
        ...base,
        {
          kind: 'tool_call',
          id: uuid(),
          turnId: event.turnId,
          toolCallId: event.toolCallId,
          title: event.title ?? (event.toolKind === 'task' || event.content?.subagent ? '' : event.toolCallId),
          toolKind: event.toolKind ?? 'other',
          toolName: event.toolName,
          status: event.status ?? 'pending',
          content: event.content,
          locations: event.locations,
          durationMs: isTerminalToolStatus(event.status) ? 0 : undefined,
          createdAt: now,
        },
      ];
    }

    case 'plan.update': {
      // 会话级待办回填（引擎持久待办的启动同步，如 opencode resume 拉账）：
      // 不属于任何对话回合，不落内联卡片，只作输入框上方 PlanWidget 的数据源。
      // 每次回填把卡片重挂到尾部 —— PlanWidget 取「数组最后一条 plan」，
      // 不重挂会拿到旧回合的陈旧卡。
      if (event.sessionLevel) {
        const hit = messages.findIndex((m) => m.kind === 'plan' && m.turnId === event.turnId);
        const prev = hit >= 0 ? (messages[hit] as Extract<UnifiedMessage, { kind: 'plan' }>) : undefined;
        const card: UnifiedMessage = {
          kind: 'plan',
          id: prev?.id ?? uuid(),
          turnId: event.turnId,
          entries: event.entries,
          sessionLevel: true,
          createdAt: prev?.createdAt ?? now,
        };
        return [...messages.filter((_, i) => i !== hit), card];
      }
      // 既有计划面板（同回合）的就地刷新不插入新块 —— 同 tool.upsert，不得
      // 误收尾尾部流式文本段。
      const idx = messages.findIndex((m) => m.kind === 'plan' && m.turnId === event.turnId);
      if (idx >= 0) {
        const next = [...messages];
        next[idx] = { ...(next[idx] as Extract<UnifiedMessage, { kind: 'plan' }>), entries: event.entries };
        return next;
      }
      const base = endStreaming(messages, now);
      return [
        ...base,
        { kind: 'plan', id: uuid(), turnId: event.turnId, entries: event.entries, createdAt: now },
      ];
    }

    case 'plan.document': {
      // opencode plan_exit 拦截产出的计划文档 → 落 planDoc 正文卡。
      // 同回合去重（模型可能多次 plan_exit）+ collapsePlanDocsPerTurn 保持单卡。
      const base = endStreaming(messages, now);
      if (base.some((m) => m.kind === 'text' && m.planDoc && m.text === event.text)) return base;
      const doc: UnifiedMessage = {
        kind: 'text',
        id: uuid(),
        turnId: event.turnId,
        text: event.text,
        streaming: false,
        planDoc: true,
        planExitRequestId: event.questionRequestId,
        createdAt: now,
      };
      return collapsePlanDocsPerTurn([...base, doc], event.turnId).messages;
    }

    case 'permission.request': {
      const base = endStreaming(messages, now);
      // 同一 requestId 的提问卡重出（多问流程「回上一题」后改答）：复位旧卡
      // —— 清作答痕迹、刷新题面，不追加重复卡。
      if (event.isQuestion) {
        const hit = base.findIndex((m) => m.kind === 'ask_user' && m.requestId === event.requestId);
        const prev = hit >= 0 ? base[hit] : undefined;
        if (prev && prev.kind === 'ask_user') {
          const next = [...base];
          next[hit] = {
            ...prev,
            question: event.title,
            multiSelect: event.multiSelect,
            canBack: event.canBack,
            body: event.body,
            ...(event.placeholder ? { placeholder: event.placeholder } : {}),
            ...(event.prefill ? { prefill: event.prefill } : {}),
            planReviewIntent: event.planReviewIntent,
            options: event.options,
            answeredOptionId: undefined,
            answeredOptionIds: undefined,
            answeredNote: undefined,
            resolvedAt: undefined,
            createdAt: now,
          };
          return next;
        }
      }
      // plan_review（退出计划模式评审）：计划全文同时落一条 planDoc 正文卡 ——
      // 审批卡作答后建流即过滤（已作答不留痕），计划从此无处可读；正文卡持久
      // 在流内，可开右侧预览。同文去重：模型按批注修改后重交同文计划不重复出卡。
      const planDoc: UnifiedMessage[] =
        event.planReview && event.body && !base.some((m) => m.kind === 'text' && m.planDoc && m.text === event.body)
          ? [{ kind: 'text', id: uuid(), turnId: event.turnId, text: event.body, streaming: false, planDoc: true, createdAt: now }]
          : [];
      // 评审卡是正式方案，落地即把同回合旧 planDoc 降级为普通正文 —— 否则两条
      // 出卡通道各留一张 💡 Plan 并存。
      const withPlan = planDoc.length ? collapsePlanDocsPerTurn([...base, ...planDoc], event.turnId).messages : base;
      return [
        ...withPlan,
        event.isQuestion
          ? {
              kind: 'ask_user',
              id: uuid(),
              ...(event.placeholder ? { placeholder: event.placeholder } : {}),
              ...(event.prefill ? { prefill: event.prefill } : {}),
              turnId: event.turnId,
              requestId: event.requestId,
              question: event.title,
              multiSelect: event.multiSelect,
              canBack: event.canBack,
              body: event.body,
              planReviewIntent: event.planReviewIntent,
              options: event.options,
              createdAt: now,
            }
          : {
              kind: 'permission',
              id: uuid(),
              turnId: event.turnId,
              requestId: event.requestId,
              title: event.title,
              body: event.body,
              toolCallId: event.toolCallId,
              planReview: event.planReview,
              options: event.options,
              origin: event.origin,
              browserAction: event.browserAction,
              computerAction: event.computerAction,
              createdAt: now,
            },
      ];
    }

    case 'permission.resolved':
      return messages.map((m) => {
        if ((m.kind !== 'permission' && m.kind !== 'ask_user') || m.requestId !== event.requestId) return m;
        // 原文回显：`event.note` 不裁（首尾空白 / editor 多行正文原样留档，与
        // PiAdapter 的 `extension_ui_response.value`、SessionManager 落库同源）；
        // 空值由来源语义决定 —— 适配器对纯空白已发 `note: undefined`，其余引擎
        // 本就发 trim 后的值，这里不再做第二次裁剪。
        const effectiveNote = event.note || (m.kind === 'ask_user' ? m.answeredNote : undefined);
        // 已作答卡再收**裸**收卡事件（适配器成功收卡未回带载荷 / 取消 / 对账收卡）
        // 不得回退成「已跳过」：裸事件只对**从未作答**的卡解释为用户取消。否则
        // 单题提问的成功收卡（`resolve()` 只发 requestId）会把刚选好的选项抹成
        // `__cancelled__`（2026-11-09 实测：记录卡显示「已跳过」）。
        const settled = m.answeredOptionId;
        if (m.kind === 'ask_user') {
          if (Array.isArray(event.optionId)) {
            return {
              ...m,
              answeredOptionIds: event.optionId,
              answeredOptionId: event.optionId[0] ?? settled ?? (effectiveNote ? '__note__' : '__cancelled__'),
              answeredNote: effectiveNote,
              resolvedAt: now,
            };
          }
          return {
            ...m,
            answeredOptionId: event.optionId ?? settled ?? (effectiveNote ? '__note__' : '__cancelled__'),
            answeredNote: effectiveNote,
            resolvedAt: now,
          };
        }
        return {
          ...m,
          answeredOptionId: Array.isArray(event.optionId) ? event.optionId[0] ?? settled ?? '__cancelled__' : event.optionId ?? settled ?? '__cancelled__',
          resolvedAt: now,
        };
      });

    case 'turn.ended': {
      // **计划卡兜底提升的第二个（也是真正生效的）时点 —— 段收尾**（2026-10-01 修）。
      //
      // 为什么必须在这里：段起点的提升判据（见下方 `text.delta` 分支）只能看到该段的
      // **首个 delta**（几个字符），`looksLikePlanDoc` 对它永远为假 —— 除非整篇文档在
      // 单个 delta 里到齐。真机实测（opencode 计划模式，40 条 text.delta 流式产出
      // 2019 字方案）：段起点判据一次都没命中 → 计划卡恒不出现，而能力表写的降级
      // 口径正是「计划以普通正文卡呈现（planStreamsAsText 兜底口径）」。
      // 段收尾时文本已完整，判据才成立。同回合仍只保留最新一张（collapsePlanDocsPerTurn）。
      const promoted = ((): UnifiedMessage[] => {
        if (!(ctx?.planMode && planStreamsAsText(ctx.engine))) return messages;
        // 取本回合最后一段已收尾的正文（未被提升过的）。
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i]!;
          if (m.kind !== 'text' || m.turnId !== event.turnId) continue;
          if (m.planDoc || !looksLikePlanDoc(m.text)) return messages;
          return collapsePlanDocsPerTurn(
            [...messages.slice(0, i), { ...m, planDoc: true }, ...messages.slice(i + 1)],
            event.turnId,
          ).messages;
        }
        return messages;
      })();
      const closed = promoted.map((m) => {
        if ((m.kind === 'text' || m.kind === 'thinking') && m.turnId === event.turnId && m.streaming) {
          if (m.kind === 'thinking') return { ...m, streaming: false, durationMs: m.durationMs ?? now - m.createdAt };
          return { ...m, streaming: false };
        }
        // 兜底收敛：回合结束仍未收到终态的工具调用 —— 仅当回合确为中断终止
        // （ctx.aborted：用户停止/引擎取消/报错）才标「取消」，避免永远排进行态；
        // 正常收尾时的残留进行态 = 引擎异步后台仍在跑/派发已完成。
        //
        // 已终态的工作流卡是**例外**：claude `task_notification` 历史缺口只写 run
        // 状态、不落定在途成员（卡头「已取消」+ 成员行永久转圈）。中止回合是最后的
        // 收口机会，按共享判据只落定视图、不翻案消息终态（completed 的 run 不因
        // 后续中止被改写）。
        if (
          m.kind === 'tool_call' && m.turnId === event.turnId
          && (
            m.status === 'in_progress' || m.status === 'pending'
            || (!!ctx?.aborted && isTerminalToolStatus(m.status)
              && !!m.content?.workflow && workflowViewHasActiveMembers(m.content.workflow))
          )
        ) {
          const elapsed = m.durationMs ?? Math.max(0, now - m.createdAt);
          if (ctx?.aborted) {
            const nextStatus = m.status === 'in_progress' || m.status === 'pending' ? 'canceled' as const : m.status;
            const aborted = { ...m, status: nextStatus, durationMs: elapsed };
            // 中止收口必须连聚合视图一起改：只改 msg.status 会让 Rail（读
            // workflow.status）永远转圈并永久抢占选举（真实事故：会话 ea02b5a0 的
            // `ctxmenu-review-v2` 停在 09:03，之后两场完成都看不见）。判据与结局映射
            // 全走 `@shared/workflowSettle`，且用**实际终态**（`healWorkflowCardMessage`
            // 读 m.status）而不是硬编码 canceled —— 本分支也会收到已 completed/failed
            // 的卡，此时只落定残留成员、不翻案消息终态。
            // 若引擎侧其实仍在后台跑，迟到的 workflow 帧是整对象覆盖（浅合并），状态自愈。
            return healWorkflowCardMessage(aborted) ?? aborted;
          }
          // 后台任务豁免（content.background，跨引擎通用标记）：子代理与后台命令卡
          // 跨回合在引擎侧后台运行，真实终态由引擎后续事件驱动 —— 「派发即完成」
          // 收敛会把仍在跑的卡误标 Done。
          if (m.content?.background) return m;
          if (isTaskLikeToolCall(m)) {
            // 兜底收尾必须**留痕**：这不是引擎给的终态。卡面据此渲染一行中性说明
            //（"可能仍在引擎侧继续"）；真终态/迟到产物到达时由 mergeToolContent 擦掉。
            return {
              ...m,
              status: 'completed' as const,
              durationMs: elapsed,
              content: { ...(m.content ?? {}), bgFallbackSettled: true },
            };
          }
          // 普通工具卡（非 task-like、非 background）同样必须留痕：回合已正常收尾却
          // 仍停在 in_progress，唯一可能的成因就是引擎漏发终态帧（丢帧 / 适配器早退），
          // 本应用**从此不再拥有**它的在途产出。这与加载期收敛（`historyRecovery`
          // restart 语义：保留 running + 打 bgFallbackSettled）是同一条不变量，必须
          // 同一口径 —— 两条路径只实现加载侧，就会出现「重启才自愈」的永久转圈：
          //   · `hasUnsettledToolCards` 恒真 → `canSuspendAdapter` 永久 false
          //   · 且它只在消息库**常驻**时才查、而 adapter 活着又让消息库永不淘汰
          //     → 互锁：adapter 永不挂起 → 引擎忙闸恒 ≥1 → CLI 升级排队永不收口
          //     （2026-11-10 事故：一张 `TowerPlan` 卡把 kimi 升级钉在队列 14h+）。
          // 保留 running 而不是像中止那样标 canceled：引擎没报错，本应用无权替它下
          // 「失败/取消」结论；迟到的真终态/产物到达时由 mergeToolContent 显式擦掉该标。
          // 消费方是挂起/停机判据（`hasUnsettledToolCards`）；卡面说明行目前只在子代理
          // 卡（TaskCard）渲染，普通卡保持原样。
          return { ...m, content: { ...(m.content ?? {}), bgFallbackSettled: true } };
        }
        // 回合结束时仍未应答的授权/提问已无意义 — 标记取消，避免停止后弹层残留。
        if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
          return { ...m, answeredOptionId: '__cancelled__' };
        }
        return m;
      });
      // background/error 不产统计行 —— 但引擎自发回合里属用户可见回答的
      // （showStats，如 goal 续跑）例外：照常生成 turn_end，否则无复制回答/token 行。
      if ((event.stopReason === 'error' || event.stopReason === 'background') && !event.showStats) return closed;
      return [
        ...closed,
        {
          kind: 'turn_end',
          id: uuid(),
          turnId: event.turnId,
          stopReason: event.stopReason,
          // 后台任务链终态判据：必须随消息落盘。渲染层只能看到消息，不能
          // 回头查运行时账本；缺了它，最终回合会被误判成仍在等接续。
          ...(event.backgroundPending !== undefined ? { backgroundPending: event.backgroundPending } : {}),
          ...(event.backgroundKind ? { backgroundKind: event.backgroundKind } : {}),
          ...(event.userStopped ? { userStopped: true as const } : {}),
          usage: event.usage,
          durationMs: event.durationMs,
          apiDurationMs: event.apiDurationMs,
          outputDurationMs: event.outputDurationMs,
          // 派生流生成时长（主进程 outputDuration tracker 透出；面板 genMs 口径用，
          // 缺省 = 无派生流）。lossy 回合不到这里（上方已早退），其时长走台账 genMs。
          subagentDurationMs: event.subagentDurationMs,
          engine: ctx?.engine,
          modelId: ctx?.modelId,
          resolvedModel: event.resolvedModel,
          // 写路径产出的 claude 行是**逐回合增量**（`ClaudeAdapter.handleResult` 逐帧
          // `diffCumulative`），与读侧历史修复（`claude/cumulativeUsageRepair`）的产物
          // 同一口径 —— 必须同样打标，否则下次加载的读侧修复会把它当**累计快照**
          // 再差一遍，值被永久削掉（实测 f47c3a47：8.4% 损失、13/33 行受损，且受损
          // 行随即被打标、损失冻结进文件）。幂等契约必须读写两端闭合。
          ...(ctx?.engine && USAGE_REPAIRED_ON_WRITE[ctx.engine] ? { usageRepaired: true as const } : {}),
          createdAt: now,
        },
      ];
    }

    case 'error': {
      // BYOK 上游排队不是错误卡：并入最近一条排队状态行（灰色），避免每次重试
      // 都新增一张红卡。事件本身仍会进入 SessionManager 的重试分类。
      if (event.code === 'qoder-upstream-queue') {
        const text = normalizeErrorMessage(event.message) ?? event.message;
        const idx = lastQueueNoticeIndex(messages);
        if (idx >= 0) {
          const next = [...messages];
          const prev = next[idx] as Extract<UnifiedMessage, { kind: 'system' }>;
          next[idx] = { ...prev, text };
          return next;
        }
        return [
          ...messages,
          {
            kind: 'system',
            id: uuid(),
            turnId: -1,
            text,
            createdAt: now,
          },
        ];
      }
      // 标准错误事实（detail）优先；旧适配器仍只发 source/code/status/raw，
      // 这里兜底归一。原文的脱敏与截断在适配层出口完成（见 @shared/errorDetail），
      // 此处只做形状归一；全空则不带 detail（卡面维持现状，不渲染空 meta 行）。
      const d = event.detail;
      const detail = buildErrorDetail({
        source: d?.source ?? event.source,
        cause: d?.cause,
        impact: d?.impact,
        phase: d?.phase,
        configStage: d?.configStage,
        evidence: d?.evidence,
        messageKey: d?.messageKey,
        messageParams: d?.messageParams,
        code: d?.code ?? event.code,
        status: d?.status ?? event.status,
        raw: d?.raw ?? event.raw,
      });
      return [
        ...messages,
        {
          kind: 'error',
          id: uuid(),
          turnId: event.turnId ?? -1,
          message: normalizeErrorMessage(event.message) ?? event.message,
          ...(detail ? { detail } : {}),
          createdAt: now,
        },
      ];
    }

    // ------------------------------------------------------------ 以下为原 applyEnvelope
    // 包裹层里「会改消息」的分支，并入折叠保证单一入口。

    case 'usage.update': {
      // kimi 的 usage_update 可能晚于 turn.ended 到达 — 回填到刚结束回合的统计行，
      // 避免统计行只剩用时一段（e2e 实测）。
      const last = messages[messages.length - 1];
      if (last && last.kind === 'turn_end' && last.usage?.contextUsed == null && last.usage?.inputTokens == null) {
        return [
          ...messages.slice(0, -1),
          { ...last, usage: { ...last.usage, contextUsed: event.used, contextMax: event.size || undefined } },
        ];
      }
      return messages;
    }

    case 'session.status': {
      // 引擎回到非运行态 → 收敛仍标「进行中」的待办为 pending：模型常在收尾时忘记
      // 再推一次 plan 更新，不收敛的话第一项会永远停在 loading（与重启恢复的
      // 孤儿态收敛同语义；没人在跑 = 不存在进行中）。挂在 status 而非 turn.ended，
      // 连 background 自发回合收尾也一并覆盖。
      if (event.status !== 'idle' && event.status !== 'error' && event.status !== 'closed') return messages;
      let changed = false;
      const next = messages.map((m) => {
        if (m.kind !== 'plan' || !m.entries.some((e) => e.status === 'in_progress')) return m;
        changed = true;
        return { ...m, entries: m.entries.map((e) => (e.status === 'in_progress' ? { ...e, status: 'pending' as const } : e)) };
      });
      return changed ? next : messages;
    }

    case 'system.notice': {
      // 引擎内部「工具面状态回显」（omp `xd://: mounted …`，判据 @shared/engineProbeNotice）
      // **不进消息库**：它随适配器每次重建（idle-sweep 恢复）重发，落库即按恢复次数
      // 线性堆积在会话首屏；对用户零价值（契约 306 瞬态反馈禁持久化）。这里是主进程
      // 唯一的持久化入口 —— 任何引擎重发同一形态都不落库。
      if (isEngineProbeNotice(event.text)) return messages;
      // BYOK 上游排队是可合并的状态行：30s 公告、60s 超时、重试尝试都更新同一条，
      // 不按尝试次数堆叠。
      if (isQueueNoticeText(event.text)) {
        const idx = lastQueueNoticeIndex(messages);
        if (idx >= 0) {
          const next = [...messages];
          const prev = next[idx] as Extract<UnifiedMessage, { kind: 'system' }>;
          next[idx] = { ...prev, text: event.text };
          return next;
        }
      }
      // 主进程/适配器会话内系统公告（MCP 注入面降级提示等）—— 落 kind:'system'
      // 消息（turnId -1 无回合哨兵）。
      return [
        ...messages,
        {
          kind: 'system',
          id: uuid(),
          turnId: -1,
          text: event.text,
          createdAt: now,
        },
      ];
    }

    case 'modes.update': {
      // plan→build 切换（plan_exit approved / 用户发消息触发）：自动标记有
      // planExitRequestId 的 planDoc 卡为已实施（按钮消失）。
      // ctx.planMode 是事件生效前的旧值；引擎不支持 plan 轴时按 false 收敛
      //（planModeSupported 卡口：dsh 按 preset 分档，minimal 收敛 false）。
      const effective = ctx?.engine && !planModeSupported(ctx.engine, ctx.agentPreset) ? false : event.planMode;
      if (effective || !ctx?.planMode) return messages;
      if (!messages.some((m) => m.kind === 'text' && m.planDoc && m.planExitRequestId && !m.planImplemented)) {
        return messages;
      }
      return messages.map((m) =>
        m.kind === 'text' && m.planDoc && m.planExitRequestId && !m.planImplemented
          ? { ...m, planImplemented: true }
          : m,
      );
    }

    case 'turn.retry.scheduled':
    case 'turn.retry.started':
    case 'turn.retry.exhausted':
    case 'turn.retry.cancelled':
    case 'turn.retry.recovered': {
      const idx = lastErrorCardIndex(messages, event.turnId);
      if (idx < 0) return messages;
      const next = [...messages];
      const m = next[idx]!;
      if (m.kind !== 'error') return messages;
      if (event.type === 'turn.retry.scheduled') {
        next[idx] = { ...m, retry: { ...m.retry, attempt: event.attempt, maxAttempts: event.maxAttempts, nextAt: event.nextAt, exhausted: false } };
      } else if (event.type === 'turn.retry.started') {
        next[idx] = { ...m, retry: { ...m.retry, attempt: event.attempt, nextAt: undefined, exhausted: false } };
      } else if (event.type === 'turn.retry.exhausted') {
        // maxAttempts 以既有卡上（scheduled 已落）的为准，丢失才回退 attempts ——
        // 与旧实现读渲染层 turnRetry 状态的口径一致。
        next[idx] = { ...m, retry: { ...m.retry, attempt: event.attempts, maxAttempts: m.retry?.maxAttempts ?? event.attempts, nextAt: undefined, exhausted: true } };
      } else if (event.type === 'turn.retry.cancelled') {
        next[idx] = { ...m, retry: { ...m.retry, cancelled: true, nextAt: undefined } };
      } else {
        // recovered：追加「已自动恢复」后缀（幂等）+ retry.recovered 标记。
        const suffix = (ctx?.lang ?? 'zh') === 'zh' ? '（已自动恢复）' : ' (auto-recovered)';
        next[idx] = {
          ...m,
          message: m.message.includes(suffix) ? m.message : `${m.message}${suffix}`,
          retry: { ...m.retry, recovered: true },
        };
      }
      return next;
    }

    default:
      return messages;
  }
}
