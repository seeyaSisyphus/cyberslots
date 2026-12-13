/**
 * messageFoldHelpers — messageFold 的计划文档判定、子代理/工具内容合并与重分支纯函数。
 *
 * 与 messageFold 同属 shared 纯计算核：零 React / DOM / Node / 外部包依赖（R2 守卫）。
 */

import type {
  EngineEvent,
  EngineId,
  SubagentTranscriptEntry,
  ToolCallContent,
  UnifiedMessage,
} from './types';
import { engineManifest, mapEngineManifests } from './engines';
import {
  CANCELLED_INTERACTION_OPTION_ID,
  interactionPersistenceOf,
  isBlockingInteraction,
  survivesTurnEnd,
} from './interactionPolicy';
import { pendingQuestionInsertIndex } from './messageOrder';
import { shallowObjectEqual, valuesEqual } from './messageToolPatch';
import { healWorkflowCardMessage, isTerminalToolStatus, workflowViewHasActiveMembers } from './workflowSettle';

const USAGE_REPAIRED_ON_WRITE = mapEngineManifests((m) => m.usageRepairedOnWrite);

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
  /** 同一 turn.started 可认领的全部边界消息；缺省保持单 owner 兼容。 */
  dispatchOwnerIds?: readonly string[];
}

// ------------------------------------------------------------------ 计划文档

/** 逐引擎**显式表态**：该引擎的计划是否只能靠正文流提升才有卡片。 */
export function planStreamsAsText(engine: EngineId | undefined): boolean {
  return engine ? (engineManifest(engine)?.planStreamsAsText ?? true) : true;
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
export function endStreaming(messages: UnifiedMessage[], now: number): UnifiedMessage[] {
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

/** 任务型工具卡（toolName='task' / toolKind='task' / 卡内携带进度流）。 */
export function isTaskLikeToolCall(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): boolean {
  return (m.toolName ?? '').toLowerCase() === 'task' || m.toolKind === 'task' || !!m.content?.progress;
}

const SUBAGENT_TRANSCRIPT_MAX = 2000;

function findSeqFromTail(list: readonly SubagentTranscriptEntry[], seq: number): number {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.seq === seq) return i;
  }
  return -1;
}

/**
 * 子代理转录合并：适配层下发的条目按其 seq 定位（同 seq = 同一条目在更新），
 * 内容**整体替换** —— 适配层发的是该条目当前的完整正文（不是增量），因此丢帧
 * 不会损坏文本，且节流重发幂等。
 *
 * 写时复制：所有输入条目都已以同内容存在且不超上限时，直接复用 prev 引用，
 * 避免无变化轮询帧在 2000 条转录上反复浅拷贝整数组与建 Map。
 */
export function mergeSubagentTranscript(
  prev: SubagentTranscriptEntry[] | undefined,
  next: SubagentTranscriptEntry[] | undefined,
): SubagentTranscriptEntry[] | undefined {
  if (!next?.length) return prev;
  const base = prev ?? [];
  const useMap = next.length > 8 && base.length > 0;
  let at: Map<number, number> | undefined;
  if (useMap) {
    at = new Map<number, number>();
    for (let i = 0; i < base.length; i++) at.set(base[i]!.seq, i);
  }
  let out: SubagentTranscriptEntry[] | undefined;
  for (const e of next) {
    const cur = out ?? base;
    const i = at ? at.get(e.seq) : findSeqFromTail(cur, e.seq);
    if (i === undefined || i < 0) {
      if (!out) out = [...base];
      if (at) at.set(e.seq, out.length);
      out.push(e);
      continue;
    }
    if (shallowObjectEqual(cur[i], e)) continue;
    if (!out) out = [...base];
    out[i] = e;
  }
  if (!out) {
    if (base.length <= SUBAGENT_TRANSCRIPT_MAX) return prev;
    return base.slice(base.length - SUBAGENT_TRANSCRIPT_MAX);
  }
  if (out.length > SUBAGENT_TRANSCRIPT_MAX) out.splice(0, out.length - SUBAGENT_TRANSCRIPT_MAX);
  return out;
}

function sameToolContent(prev: ToolCallContent, merged: ToolCallContent): boolean {
  const pRec = prev as Record<string, unknown>;
  const mRec = merged as Record<string, unknown>;
  for (const k of Object.keys(mRec)) {
    const pv = pRec[k];
    const mv = mRec[k];
    if (pv === mv) continue;
    // progress / subagent 已在合并阶段归一化引用；text / taskPrompt / patch 等大字符串严格按引用/值相等。
    if (k === 'progress' || k === 'subagent') return false;
    if (!valuesEqual(pv, mv)) return false;
  }
  for (const k of Object.keys(pRec)) {
    if (!(k in mRec) && pRec[k] !== undefined) return false;
  }
  return true;
}

function longestTailOverlap(base: readonly string[], incoming: readonly string[]): number {
  const maxK = Math.min(base.length, incoming.length);
  for (let k = maxK; k >= 1; k--) {
    const offset = base.length - k;
    let match = true;
    for (let i = 0; i < k; i++) {
      if (base[offset + i] !== incoming[i]) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return 0;
}

/**
 * 合并子代理 progress.tail：
 *  - `mode === 'snapshot'`：以最长前后缀重叠去重（供 20 行滑动快照窗口使用，避免 10x 重复）；
 *  - `mode === 'append'`：按真增量逐条追加（不吞掉恰好相同的连续/重复句子）；
 *  - 缺省（未标明模式的历史调用方）：仅跳过首尾单行重复，既兼容增量片段 overlap=1 去重与单行重复幂等，也保留多行重复增量。
 * 无新增行时返回 prevTail 原引用以便上游跳过重渲染。
 */
export function mergeSlidingTail(
  prevTail: string[] | undefined,
  nextTailIn: string[] | undefined,
  maxLen = 200,
  mode?: 'append' | 'snapshot',
  tailReset?: boolean,
): string[] {
  const effectivePrev = tailReset ? undefined : prevTail;
  if (!nextTailIn?.length) {
    if (!effectivePrev) return [];
    return effectivePrev.length > maxLen ? effectivePrev.slice(effectivePrev.length - maxLen) : effectivePrev;
  }
  const base =
    effectivePrev && effectivePrev.length > maxLen ? effectivePrev.slice(effectivePrev.length - maxLen) : (effectivePrev ?? []);
  if (mode === 'append') {
    const out = [...base, ...nextTailIn];
    if (out.length > maxLen) out.splice(0, out.length - maxLen);
    return out;
  }
  const overlap = mode === 'snapshot' ? longestTailOverlap(base, nextTailIn) : 0;
  let copied: string[] | undefined;
  for (let i = overlap; i < nextTailIn.length; i++) {
    const line = nextTailIn[i]!;
    const cur = copied ?? base;
    if (cur[cur.length - 1] !== line) {
      if (!copied) copied = [...base];
      copied.push(line);
    }
  }
  if (copied) {
    if (copied.length > maxLen) copied.splice(0, copied.length - maxLen);
    return copied;
  }
  return base;
}

export function stripProgressTailMode(content: ToolCallContent | undefined): ToolCallContent | undefined {
  if (!content?.progress || (!('tailMode' in content.progress) && !('tailReset' in content.progress))) return content;
  const { tailMode: _tm, tailReset: _tr, ...restProgress } = content.progress;
  return { ...content, progress: restProgress };
}

/** task 卡 content 合并：progress 是增量流，event 未带时保留旧 progress；
 *  其余键保持覆盖语义（text 终态摘要等）。tail 拼接去重上限 200。
 *  无任何实质字段变更时直接返回 prev 引用，使上游 tool.upsert 可零成本跳过 diff/落盘。 */
export function mergeToolContent(
  prev: ToolCallContent | undefined,
  next: ToolCallContent | undefined,
  taskLike: boolean,
  engineTerminal = false,
): ToolCallContent | undefined {
  // 只有状态、没有 content 的终态帧同样是引擎证据：兜底收尾标必须作废。
  if (!next) {
    const kept = engineTerminal && prev?.bgFallbackSettled ? { ...prev, bgFallbackSettled: undefined } : prev;
    return stripProgressTailMode(kept);
  }
  let incoming = next;
  if (prev?.bgFallbackSettled) incoming = { ...incoming, bgFallbackSettled: undefined };
  if (incoming.taskPrompt === undefined && prev?.taskPrompt !== undefined) {
    incoming = { ...incoming, taskPrompt: prev.taskPrompt, taskPromptTruncated: prev.taskPromptTruncated };
  } else if (incoming.taskPrompt !== undefined) {
    incoming = { ...incoming, taskPromptTruncated: incoming.taskPromptTruncated ?? false };
  }
  const epochChanged =
    incoming.subagent?.runEpoch !== undefined &&
    incoming.subagent.runEpoch !== (prev?.subagent?.runEpoch ?? 1);
  const prevWave = prev?.subagent?.wave ?? 1;
  const nextWave = incoming.subagent?.wave ?? 1;
  const waveChanged = !epochChanged && nextWave > prevWave;
  if (incoming.subagent === undefined) {
    if (prev?.subagent) incoming = { ...incoming, subagent: prev.subagent };
  } else if (epochChanged) {
    incoming = { ...incoming, subagent: { ...incoming.subagent } };
  } else {
    const mergedSub = { ...incoming.subagent };
    if (mergedSub.agentType === undefined && prev?.subagent?.agentType !== undefined) {
      mergedSub.agentType = prev.subagent.agentType;
    }
    if (mergedSub.name === undefined && prev?.subagent?.name !== undefined) {
      mergedSub.name = prev.subagent.name;
    }
    if (mergedSub.transcriptIds === undefined && prev?.subagent?.transcriptIds !== undefined) {
      mergedSub.transcriptIds = prev.subagent.transcriptIds;
    }
    if (mergedSub.sessionFile === undefined && prev?.subagent?.sessionFile !== undefined) {
      mergedSub.sessionFile = prev.subagent.sessionFile;
    }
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
    const maxWave = Math.max(prevWave, nextWave);
    if (maxWave > 1) mergedSub.wave = maxWave;
    else delete mergedSub.wave;
    const stableSub = prev?.subagent && valuesEqual(prev.subagent, mergedSub) ? prev.subagent : mergedSub;
    incoming = { ...incoming, subagent: stableSub };
  }
  const clearPrevOutcome = (epochChanged || waveChanged) && incoming.text === undefined;
  if (clearPrevOutcome) {
    incoming = { ...incoming, text: undefined };
  }
  if (epochChanged && incoming.progress === undefined) {
    incoming = { ...incoming, progress: {} };
  }
  const prevProgressAfterWave: ToolCallContent['progress'] =
    waveChanged && prev?.progress
      ? prev.progress.line !== undefined || prev.progress.activity !== undefined
        ? (({ line: _l, activity: _a, ...rest }: NonNullable<ToolCallContent['progress']>): ToolCallContent['progress'] =>
            rest)(prev.progress)
        : prev.progress
      : prev?.progress;
  const prevProgressBase: ToolCallContent['progress'] =
    incoming.progress?.tailReset && prevProgressAfterWave?.line !== undefined
      ? (({ line: _l, ...rest }: NonNullable<ToolCallContent['progress']>): ToolCallContent['progress'] =>
          rest)(prevProgressAfterWave)
      : prevProgressAfterWave;
  if (!taskLike || !incoming.progress) {
    const out = stripProgressTailMode(
      taskLike && prevProgressBase
        ? { ...prev, ...incoming, progress: prevProgressBase }
        : { ...prev, ...incoming },
    )!;
    if (clearPrevOutcome) delete out.text;
    return prev && sameToolContent(prev, out) ? prev : out;
  }
  const prevProgress = prevProgressBase;
  const prevTail = prevProgress?.tail;
  const nextTailIn = incoming.progress.tail;
  const tail = mergeSlidingTail(prevTail, nextTailIn, 200, incoming.progress.tailMode, incoming.progress.tailReset);
  const nextEvents =
    incoming.progress.events === undefined
      ? prevProgress?.events
      : prevProgress?.events && valuesEqual(prevProgress.events, incoming.progress.events)
        ? prevProgress.events
        : incoming.progress.events;
  const nextActivity =
    incoming.progress.activity === undefined
      ? prevProgress?.activity
      : prevProgress?.activity && shallowObjectEqual(prevProgress.activity, incoming.progress.activity)
        ? prevProgress.activity
        : incoming.progress.activity;
  const nextTranscript = epochChanged
    ? incoming.progress.transcript ?? []
    : mergeSubagentTranscript(prevProgress?.transcript, incoming.progress.transcript);
  let progress: NonNullable<ToolCallContent['progress']>;
  if (epochChanged) {
    progress = {
      ...incoming.progress,
      tail: incoming.progress.tail ?? [],
      transcript: nextTranscript,
    };
    delete progress.tailMode;
    delete progress.tailReset;
    delete progress.transcriptRef;
    delete progress.transcriptCount;
  } else {
    const candidate: NonNullable<ToolCallContent['progress']> = {
      ...(prevProgress ?? {}),
      ...incoming.progress,
      tail,
      events: nextEvents,
      transcript: nextTranscript,
      ...(nextActivity !== undefined ? { activity: nextActivity } : {}),
    };
    delete candidate.tailMode;
    delete candidate.tailReset;
    if (nextTranscript && nextTranscript.length > 0) {
      delete candidate.transcriptRef;
      delete candidate.transcriptCount;
    }
    const progressSame =
      prevProgress !== undefined &&
      candidate.line === prevProgress.line &&
      candidate.tail === prevProgress.tail &&
      candidate.events === prevProgress.events &&
      candidate.transcript === prevProgress.transcript &&
      candidate.transcriptRef === prevProgress.transcriptRef &&
      candidate.transcriptCount === prevProgress.transcriptCount &&
      candidate.activity === prevProgress.activity;
    progress = progressSame ? prevProgress : candidate;
  }
  const out: ToolCallContent = { ...prev, ...incoming, progress };
  if (clearPrevOutcome) delete out.text;
  return prev && sameToolContent(prev, out) ? prev : out;
}

/** BYOK 排队状态行：文本前缀是适配器与折叠层共用的唯一标记（两种语言都覆盖）。 */
const QUEUE_NOTICE_RE =
  /^(上游(?:模型)?(?:仍在)?排队|上游已恢复|Upstream (?:model )?(?:is )?(?:still )?(?:queued|queue)|Upstream recovered)/i;

export function isQueueNoticeText(text: string): boolean {
  return QUEUE_NOTICE_RE.test(String(text ?? '').trim());
}

/** 最近一条可合并的排队状态行。用户重新发话即视为新一段，不跨段合并。 */
export function lastQueueNoticeIndex(messages: UnifiedMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'user') return -1;
    if (m.kind === 'system' && isQueueNoticeText(m.text)) return i;
  }
  return -1;
}

/** turn.retry.* 的错误卡脚注定位：优先本回合错误卡；无回合号才退化为无回合哨兵错误卡。 */
export function lastErrorCardIndex(messages: UnifiedMessage[], turnId: number): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.kind === 'error' && m.turnId === turnId) return i;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.kind === 'error' && (turnId < 0 || m.turnId === -1)) return i;
  }
  return -1;
}

// ------------------------------------------------------------------ 重分支纯函数

/** text.delta / thinking.delta 折叠。 */
export function foldDeltaEvent(
  messages: UnifiedMessage[],
  event: Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }>,
  ctx: FoldCtx | undefined,
  now: number,
  uuid: () => string,
): UnifiedMessage[] {
  const kind = event.type === 'text.delta' ? 'text' : 'thinking';
  const engineDuration = event.type === 'thinking.delta' ? event.durationMs : undefined;
  const last = messages[messages.length - 1];
  const lastMessageId =
    last && (last.kind === 'text' || last.kind === 'thinking') ? last.messageId : undefined;
  const segmentBreak =
    event.messageId !== undefined && last?.kind === kind && last?.turnId === event.turnId && lastMessageId !== undefined && lastMessageId !== event.messageId;
  if (last && last.kind === kind && last.turnId === event.turnId && last.streaming && !segmentBreak) {
    const updated =
      last.kind === 'thinking'
        ? { ...last, text: last.text + event.text, durationMs: engineDuration ?? last.durationMs, messageId: event.messageId ?? last.messageId }
        : { ...last, text: last.text + event.text, messageId: event.messageId ?? last.messageId };
    const next = messages.slice();
    next[next.length - 1] = updated;
    return next;
  }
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
  const questionAt = pendingQuestionInsertIndex(base, event.turnId);
  let out: UnifiedMessage[];
  if (questionAt >= 0) {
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
  if (kind === 'text' && ctx?.planMode && planStreamsAsText(ctx.engine)) {
    const tail = out[out.length - 1];
    if (tail && tail.kind === 'text' && !tail.planDoc && looksLikePlanDoc(tail.text)) {
      return collapsePlanDocsPerTurn([...out.slice(0, -1), { ...tail, planDoc: true }], event.turnId).messages;
    }
  }
  return out;
}

/** permission.request 折叠：提问重出复位旧卡 / plan_review 并发 planDoc 正文卡。 */
export function foldPermissionRequestEvent(
  messages: UnifiedMessage[],
  event: Extract<EngineEvent, { type: 'permission.request' }>,
  now: number,
  uuid: () => string,
): UnifiedMessage[] {
  const base = endStreaming(messages, now);
  if (event.isQuestion) {
    const hit = base.findIndex((m) => m.kind === 'ask_user' && m.requestId === event.requestId);
    const prev = hit >= 0 ? base[hit] : undefined;
    if (prev && prev.kind === 'ask_user') {
      // 已答 / 已取消卡的重放：只要不是合法「返回上一题」的显式 reopen，
      // 一律保留答案、不复活。undefined 与 false 同义（普通 requested 省略该键）。
      const previousAnswered =
        prev.answeredOptionId !== undefined || prev.resolvedAt !== undefined;
      if (previousAnswered && event.reopen !== true) return base;
      const background = prev.background === true || event.background === true;
      const blocking = isBlockingInteraction(prev) && isBlockingInteraction(event);
      const persistence =
        interactionPersistenceOf(prev) === 'session' || interactionPersistenceOf(event) === 'session'
          ? 'session'
          : 'turn';
      const next = [...base];
      next[hit] = {
        ...prev,
        question: event.title,
        multiSelect: event.multiSelect,
        canBack: event.canBack,
        body: event.body,
        ...(event.placeholder ? { placeholder: event.placeholder } : {}),
        ...(event.prefill ? { prefill: event.prefill } : {}),
        ...(event.defaultSelected?.length ? { defaultSelected: event.defaultSelected } : {}),
        planReviewIntent: event.planReviewIntent,
        allowFreeText: event.allowFreeText,
        ...(background ? { background: true } : {}),
        ...(prev.blocking !== undefined || event.blocking !== undefined ? { blocking } : {}),
        ...(prev.persistence !== undefined || event.persistence !== undefined ? { persistence } : {}),
        options: event.options,
        answeredOptionId: undefined,
        answeredOptionIds: undefined,
        answeredNote: undefined,
        resolvedAt: undefined,
        createdAt: prev.answeredOptionId === undefined ? prev.createdAt : now,
      };
      return next;
    }
  }
  const planDoc: UnifiedMessage[] =
    event.planReview && event.body && !base.some((m) => m.kind === 'text' && m.planDoc && m.text === event.body)
      ? [{ kind: 'text', id: uuid(), turnId: event.turnId, text: event.body, streaming: false, planDoc: true, createdAt: now }]
      : [];
  const withPlan = planDoc.length ? collapsePlanDocsPerTurn([...base, ...planDoc], event.turnId).messages : base;
  return [
    ...withPlan,
    event.isQuestion
      ? {
          kind: 'ask_user',
          id: uuid(),
          ...(event.placeholder ? { placeholder: event.placeholder } : {}),
          ...(event.prefill ? { prefill: event.prefill } : {}),
          ...(event.defaultSelected?.length ? { defaultSelected: event.defaultSelected } : {}),
          turnId: event.turnId,
          requestId: event.requestId,
          question: event.title,
          multiSelect: event.multiSelect,
          canBack: event.canBack,
          body: event.body,
          planReviewIntent: event.planReviewIntent,
          ...(event.allowFreeText !== undefined ? { allowFreeText: event.allowFreeText } : {}),
          ...(event.background ? { background: true } : {}),
          ...(event.blocking !== undefined ? { blocking: event.blocking } : {}),
          ...(event.persistence !== undefined ? { persistence: event.persistence } : {}),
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
          ...(event.background ? { background: true } : {}),
          ...(event.blocking !== undefined ? { blocking: event.blocking } : {}),
          ...(event.persistence !== undefined ? { persistence: event.persistence } : {}),
          options: event.options,
          origin: event.origin,
          browserAction: event.browserAction,
          computerAction: event.computerAction,
          createdAt: now,
        },
  ];
}

/** permission.resolved 折叠。 */
export function foldPermissionResolvedEvent(
  messages: UnifiedMessage[],
  event: Extract<EngineEvent, { type: 'permission.resolved' }>,
  now: number,
): UnifiedMessage[] {
  return messages.map((m) => {
    if ((m.kind !== 'permission' && m.kind !== 'ask_user') || m.requestId !== event.requestId) return m;
    const effectiveNote = event.note || (m.kind === 'ask_user' ? m.answeredNote : undefined);
    const settled = m.answeredOptionId;
    if (m.kind === 'ask_user') {
      if (Array.isArray(event.optionId)) {
        return {
          ...m,
          answeredOptionIds: event.optionId,
          answeredOptionId: event.optionId[0] ?? settled ?? (effectiveNote ? '__note__' : CANCELLED_INTERACTION_OPTION_ID),
          answeredNote: effectiveNote,
          resolvedAt: now,
        };
      }
      return {
        ...m,
        answeredOptionId: event.optionId ?? settled ?? (effectiveNote ? '__note__' : CANCELLED_INTERACTION_OPTION_ID),
        answeredNote: effectiveNote,
        resolvedAt: now,
      };
    }
    return {
      ...m,
      answeredOptionId: Array.isArray(event.optionId) ? event.optionId[0] ?? settled ?? CANCELLED_INTERACTION_OPTION_ID : event.optionId ?? settled ?? CANCELLED_INTERACTION_OPTION_ID,
      resolvedAt: now,
    };
  });
}

/** 历史落盘的 Kimi 首回合拆号空 active 统计：真实后台回合与空壳在百毫秒级连续收尾，
 *  时长一致；空壳没有自身产出或用量。仅保留倒置旧消息的只读兼容，正常单调新产流不得命中；
 *  主回合同步结清后若再出现该形态，应修适配器而非扩大本兜底。 */
export function isKimiDuplicateEmptyTurnEnd(messages: readonly UnifiedMessage[], index: number): boolean {
  const current = messages[index];
  const previous = messages[index - 1];
  if (current?.kind !== 'turn_end' || previous?.kind !== 'turn_end') return false;
  if (engineManifest(current.engine)?.documentChannel !== 'kimiKap' || engineManifest(previous.engine)?.documentChannel !== 'kimiKap') return false;
  if (current.stopReason !== 'end_turn' || previous.stopReason !== 'background') return false;
  if (current.turnId >= previous.turnId || current.usage !== undefined || previous.usage === undefined) return false;
  if (current.durationMs === undefined || previous.durationMs === undefined) return false;
  if (Math.abs(current.durationMs - previous.durationMs) > 1_000) return false;
  if (Math.abs(current.createdAt - previous.createdAt) > 1_000) return false;
  const hasVisibleOutput = (turnId: number): boolean => messages.some((m) =>
    m.turnId === turnId &&
    (m.kind === 'text' || m.kind === 'thinking' || m.kind === 'tool_call' || m.kind === 'plan' ||
      m.kind === 'permission' || m.kind === 'ask_user' || m.kind === 'error'),
  );
  return hasVisibleOutput(previous.turnId) && !hasVisibleOutput(current.turnId);
}

/** turn.ended 折叠：段末计划卡提升 + 流/工具卡收尾 + turn_end 统计行生成。 */
export function foldTurnEndedEvent(
  messages: UnifiedMessage[],
  event: Extract<EngineEvent, { type: 'turn.ended' }>,
  ctx: FoldCtx | undefined,
  now: number,
  uuid: () => string,
): UnifiedMessage[] {
  const promoted = ((): UnifiedMessage[] => {
    if (!(ctx?.planMode && planStreamsAsText(ctx.engine))) return messages;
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
    if (
      m.kind === 'tool_call' && m.turnId === event.turnId
      && (
        m.status === 'in_progress' || m.status === 'pending'
        || (!!ctx?.aborted && isTerminalToolStatus(m.status)
          && !!m.content?.workflow && workflowViewHasActiveMembers(m.content.workflow))
      )
    ) {
      const elapsed = m.durationMs ?? Math.max(0, now - (m.reopenedAt ?? m.createdAt));
      const { reopenedAt: _reopenedAt, ...baseMsg } = m;
      if (m.content?.workflow && event.stopReason === 'error' && isTerminalToolStatus(m.status)) {
        const healed = healWorkflowCardMessage(m);
        if (healed) return healed;
      }
      if ((m.content?.background || m.content?.monitor || m.content?.workflow) && event.stopReason === 'error') return m;
      if (ctx?.aborted) {
        const nextStatus = m.status === 'in_progress' || m.status === 'pending' ? 'canceled' as const : m.status;
        const aborted = { ...baseMsg, status: nextStatus, durationMs: elapsed };
        return healWorkflowCardMessage(aborted) ?? aborted;
      }
      if (m.content?.background || m.content?.monitor || m.content?.workflow) return m;
      if (isTaskLikeToolCall(m)) {
        return {
          ...baseMsg,
          status: 'completed' as const,
          durationMs: elapsed,
          content: { ...(m.content ?? {}), bgFallbackSettled: true },
        };
      }
      return { ...m, content: { ...(m.content ?? {}), bgFallbackSettled: true } };
    }
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) {
      // 回合收尾的存活判据统一走 shared interactionPolicy：显式中止/上下文丢失/销毁
      // 一律取消；非中止时只有会话级交互留下，普通前台卡照旧诚实收口。
      if (survivesTurnEnd(m, { stopReason: event.stopReason, userStopped: event.userStopped === true })) {
        return m;
      }
      return { ...m, answeredOptionId: CANCELLED_INTERACTION_OPTION_ID };
    }
    return m;
  });
  if ((event.stopReason === 'error' || event.stopReason === 'background') && !event.showStats) return closed;
  const turnEnd: UnifiedMessage = {
    kind: 'turn_end',
    id: uuid(),
    turnId: event.turnId,
    stopReason: event.stopReason,
    ...(event.backgroundPending !== undefined ? { backgroundPending: event.backgroundPending } : {}),
    ...(event.backgroundKind ? { backgroundKind: event.backgroundKind } : {}),
    ...(event.userStopped ? { userStopped: true as const } : {}),
    usage: event.usage,
    durationMs: event.durationMs,
    apiDurationMs: event.apiDurationMs,
    outputDurationMs: event.outputDurationMs,
    subagentDurationMs: event.subagentDurationMs,
    engine: ctx?.engine,
    modelId: ctx?.modelId,
    resolvedModel: event.resolvedModel,
    ...(ctx?.engine && USAGE_REPAIRED_ON_WRITE[ctx.engine] ? { usageRepaired: true as const } : {}),
    createdAt: now,
  };
  if (isKimiDuplicateEmptyTurnEnd([...closed, turnEnd], closed.length)) return closed;
  return [...closed, turnEnd];
}

/** turn.retry.* 折叠：更新本回合或无回合错误卡的 retry 脚注。 */
export function foldTurnRetryEvent(
  messages: UnifiedMessage[],
  event: Extract<
    EngineEvent,
    {
      type:
        | 'turn.retry.scheduled'
        | 'turn.retry.started'
        | 'turn.retry.exhausted'
        | 'turn.retry.cancelled'
        | 'turn.retry.recovered';
    }
  >,
  ctx: FoldCtx | undefined,
): UnifiedMessage[] {
  const idx = lastErrorCardIndex(messages, event.turnId);
  if (idx < 0) return messages;
  const next = [...messages];
  const m = next[idx]!;
  if (m.kind !== 'error') return messages;
  if (event.type === 'turn.retry.scheduled') {
    next[idx] = {
      ...m,
      retry: {
        ...m.retry,
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        nextAt: event.nextAt,
        exhausted: false,
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
        ...(event.canRetryNow !== undefined ? { canRetryNow: event.canRetryNow } : {}),
      },
    };
  } else if (event.type === 'turn.retry.started') {
    next[idx] = {
      ...m,
      retry: {
        ...m.retry,
        attempt: event.attempt,
        nextAt: undefined,
        exhausted: false,
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
        ...(event.canRetryNow !== undefined ? { canRetryNow: event.canRetryNow } : {}),
      },
    };
  } else if (event.type === 'turn.retry.exhausted') {
    next[idx] = { ...m, retry: { ...m.retry, attempt: event.attempts, maxAttempts: m.retry?.maxAttempts ?? event.attempts, nextAt: undefined, exhausted: true, canRetryNow: undefined } };
  } else if (event.type === 'turn.retry.cancelled') {
    next[idx] = { ...m, retry: { ...m.retry, cancelled: true, nextAt: undefined, canRetryNow: undefined } };
  } else {
    const suffix = (ctx?.lang ?? 'zh') === 'zh' ? '（已自动恢复）' : ' (auto-recovered)';
    next[idx] = {
      ...m,
      message: m.message.includes(suffix) ? m.message : `${m.message}${suffix}`,
      retry: { ...m.retry, recovered: true },
    };
  }
  return next;
}
