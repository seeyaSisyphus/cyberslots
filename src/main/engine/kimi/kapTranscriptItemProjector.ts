/**
 * kapTranscriptItemProjector —— KAP step/item/feed/cold-seed 投影操作集。
 * 从 kapTranscriptIngressBase.ts 抽出，通过只读宿主端口与 KapTranscriptIngressBase 协作，
 * 保持严格的单向依赖（不反向 import kapTranscriptIngressBase）。
 */
import type { GoalInfo } from '@shared/types';

import type { KapAuditSummary } from './kapCommon';
import { kapRecord, parseKapJsonValue } from './dialect/wireParse';
import {
  goalToLegacySnapshot,
  idOf,
  IDLE_SETTLE_GRACE_MS,
  lastLine,
  MAIN_AGENT_ID,
  mergeGoal,
  normalizeStepUsage,
  numOf,
  retryStepIdOf,
  safeJsonKey,
  strOf,
  stringifyFull,
  sumUsage,
  ZERO_USAGE,
  type AgentProjection,
  type Json,
  type KapConvAgentState,
  type KapStoredTurn,
  type KapTranscriptIngressDeps,
  type StepUsage,
  type SubagentViewState,
} from './kapTranscriptHelpers';
import type {
  ConversationAgentRef,
  ConversationItem,
  ConversationStepSummary,
  ConversationToolCallItem,
  KapAgentFeedFrame,
  KapGoalFeedFrame,
} from './kapTranscriptTypes';
import { isKapDetachedQuestionToolItem } from './kimiWireDecoder';

export interface KapProjectorContext {
  readonly deps: KapTranscriptIngressDeps;
  emit(type: string, payload: Record<string, unknown>): void;
  route(agentId: string, type: string, payload: Record<string, unknown>): void;
  audit(kind: string, summary: KapAuditSummary): void;
  now(): number;
  ordinal(agentId: string, wireTurnId: string): number;
  projection(agentId: string): AgentProjection;
  subagentView(agentId: string): SubagentViewState;
  hasLiveTurn(agentId: string): boolean;
  hasNonUserLiveTurn(agentId: string): boolean;
  hasSpawnedWithoutRef(agentId: string): boolean;
  isReplayTurn(agentId: string, state: Readonly<KapConvAgentState> | undefined, wireTurnId: string): boolean;
  ensureStarted(agentId: string, wireTurnId: string, promptId?: string, originKind?: string): number;
  startRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  /** 后台非阻塞提问的**元信息**：只标记 detached/background，绝不据此收卡或写 tombstone。 */
  noteDetachedQuestion(toolCallId: string, interactionId?: string): void;
  /** 工具 failed/interrupted：请求一次权威 reconcile，由服务端裁决 interaction 终态。 */
  requestInteractionReconcile(interactionId: string): void;
  flushPendingSpawns(now: number, forceDue: boolean): void;
}

export function extractKapToolArgs(item: ConversationToolCallItem): { args?: unknown; description?: string } {
  if (item.input !== undefined && item.input !== null) return { args: item.input };
  if (item.input_text) {
    try {
      return { args: parseKapJsonValue(item.input_text) };
    } catch {
      return { description: item.input_text };
    }
  }
  return {};
}

export function seedTurnItemsSilent(proj: AgentProjection, stored: KapStoredTurn): void {
  for (const itemId of stored.itemOrder) {
    const item = stored.items.get(itemId);
    if (!item) continue;
    if (item.type === 'assistant_message' || item.type === 'reasoning') {
      if (item.text) {
        proj.frameEmitted.set(item.item_id, item.text);
        proj.frameLastText.set(item.item_id, item.text);
      }
    } else if (item.type === 'tool_call') {
      proj.toolOpened.add(item.item_id);
      if (item.input != null || item.display !== undefined) proj.toolEnriched.add(item.item_id);
      if (item.status === 'ended') proj.toolClosed.add(item.item_id);
    } else if (item.type === 'user_message' && item.placement === 'steer') {
      proj.steerSeen.add(item.item_id);
    } else if (item.type === 'system' && item.kind === 'compaction' && item.status === 'ended') {
      proj.compactionCompletedIds.add(item.item_id);
    }
  }
}

export function seedTurnStepsSilent(proj: AgentProjection, stored: KapStoredTurn): void {
  for (const step of stored.header.steps) {
    const usage = normalizeStepUsage(step.usage);
    if (!usage) continue;
    proj.stepUsage.set(`${stored.header.turn_id}:step:${step.index}`, usage);
  }
}

export function scanToolMetadata(
  ctx: KapProjectorContext,
  agentId: string,
  stored: KapStoredTurn,
  discoverChild: boolean,
): void {
  for (const itemId of stored.itemOrder) {
    const item = stored.items.get(itemId);
    if (!item || item.type !== 'tool_call') continue;
    if (Array.isArray(item.agent_refs) && item.agent_refs.length > 0) {
      recordToolAgentRefs(ctx, agentId, item.item_id, item.agent_refs, kapRecord(item.display), discoverChild);
    }
    // tool_call 的 ended/failed/interrupted 只说明派发工具自身，不是 interaction 终态：
    // 正常 ended 仅登记 detached 元信息；failed/interrupted 才请求一次权威对账。
    if (isKapDetachedQuestionToolItem(item)) {
      ctx.noteDetachedQuestion(item.item_id, item.interaction_id);
    }
    if (item.interaction_id && isKapToolFailureOutcome(item)) {
      ctx.requestInteractionReconcile(item.interaction_id);
    }
  }
}

function isKapToolFailureOutcome(item: ConversationToolCallItem): boolean {
  return item.status === 'ended' && (item.outcome === 'failed' || item.outcome === 'interrupted');
}

export function emitStepUsage(
  ctx: KapProjectorContext,
  agentId: string,
  proj: AgentProjection,
  turnId: string,
  step: ConversationStepSummary,
): void {
  const usage = normalizeStepUsage(step.usage) ?? ZERO_USAGE;
  const stepKey = `${turnId}:step:${step.index}`;
  const prev = proj.stepUsage.get(stepKey);
  const engineTurnId = ctx.ordinal(agentId, turnId);
  if (!prev) {
    const total = sumUsage(usage);
    if (total === 0) {
      // main 仍需通知 step 级 steer 边界；calls:0 避免计入空 usage。
      if (agentId === MAIN_AGENT_ID) {
        proj.stepUsage.set(stepKey, usage);
        ctx.route(agentId, 'turn.step.completed', { agentId, turnId: engineTurnId, usage: ZERO_USAGE, calls: 0 });
      }
      return;
    }
    proj.stepUsage.set(stepKey, usage);
    ctx.route(agentId, 'turn.step.completed', { agentId, turnId: engineTurnId, usage: { ...usage }, calls: 1 });
    return;
  }
  const delta: StepUsage = {
    inputOther: Math.max(0, usage.inputOther - prev.inputOther),
    inputCacheRead: Math.max(0, usage.inputCacheRead - prev.inputCacheRead),
    inputCacheCreation: Math.max(0, usage.inputCacheCreation - prev.inputCacheCreation),
    output: Math.max(0, usage.output - prev.output),
  };
  proj.stepUsage.set(stepKey, {
    inputOther: Math.max(prev.inputOther, usage.inputOther),
    inputCacheRead: Math.max(prev.inputCacheRead, usage.inputCacheRead),
    inputCacheCreation: Math.max(prev.inputCacheCreation, usage.inputCacheCreation),
    output: Math.max(prev.output, usage.output),
  });
  if (sumUsage(delta) === 0) return;
  ctx.route(agentId, 'turn.step.completed', { agentId, turnId: engineTurnId, usage: delta, calls: 0 });
}

export function projectSystemItem(
  ctx: KapProjectorContext,
  agentId: string,
  proj: AgentProjection,
  item: ConversationItem,
): void {
  if (item.type !== 'system' || item.kind !== 'compaction' || agentId !== MAIN_AGENT_ID) return;
  if (item.status === 'running') {
    if (!proj.compactionActive && !ctx.hasLiveTurn(agentId)) {
      proj.compactionActive = true;
      ctx.emit('compaction.started', {});
    }
    return;
  }
  proj.compactionActive = false;
  if (proj.compactionCompletedIds.has(item.item_id)) return;
  proj.compactionCompletedIds.add(item.item_id);
  // kimi-code 2.9.0 起，压缩失败（`full_compaction.cancel` 带 error）会在会话里落一条
  // `outcome: 'failed'` + `error` 的 compaction item（2.8.1 只清状态、不落 item）。
  // 失败 item 绝不能投影成 `compaction.completed` —— 那会把失败压缩显示成成功卡。
  // 引擎自己在同一记录上必发 `compaction.cancelled`（cancelActive 两条都发），
  // 这里同口径补投一次：已有卡片/合成回合时收成「引擎端取消」，已收过则幂等无副作用。
  if (item.outcome === 'failed' || item.outcome === 'interrupted' || item.error !== undefined) {
    ctx.emit('compaction.cancelled', {});
    return;
  }
  ctx.emit('compaction.completed', {
    result: {
      tokensBefore: numOf(item.tokens_before) ?? 0,
      tokensAfter: numOf(item.tokens_after) ?? 0,
    },
  });
}

function projectUserItem(
  ctx: KapProjectorContext,
  agentId: string,
  proj: AgentProjection,
  stored: KapStoredTurn,
  item: Extract<ConversationItem, { type: 'user_message' }>,
): void {
  const promptIds = Array.isArray(item.prompt_ids) ? item.prompt_ids : [];
  if (item.placement === 'opener') {
    const started = proj.startedTurns.get(stored.header.turn_id);
    const originKind = strOf(kapRecord(item.origin)?.kind);
    if (started && originKind) started.originKind = originKind;
    if (promptIds[0] && started && !started.promptId) {
      started.promptId = promptIds[0];
      ctx.deps.bindTranscriptTurn(agentId, stored.header.turn_id, promptIds[0], stored.header.ordinal);
    }
    if (agentId === MAIN_AGENT_ID && promptIds.length > 0) {
      const localTurn = started?.localTurn ?? ctx.ensureStarted(agentId, stored.header.turn_id);
      ctx.deps.consumeSteerPrompt?.(agentId, localTurn, promptIds, 'opener');
    }
    return;
  }
  if (item.placement === 'steer' && agentId === MAIN_AGENT_ID && !proj.steerSeen.has(item.item_id)) {
    proj.steerSeen.add(item.item_id);
    const localTurn = ctx.ensureStarted(agentId, stored.header.turn_id);
    ctx.deps.consumeSteerPrompt?.(agentId, localTurn, promptIds, 'steer');
    // `prompt.steered` 只说明引擎已受理并脱离旧回合，绝不作为模型消费确认。
    ctx.emit('prompt.steered', {
      agentId,
      itemId: item.item_id,
      promptIds: item.prompt_ids,
    });
  }
}

function projectTextItem(
  ctx: KapProjectorContext,
  agentId: string,
  turnId: string,
  proj: AgentProjection,
  item: Extract<ConversationItem, { type: 'assistant_message' | 'reasoning' }>,
): void {
  const committed = item.text ?? '';
  if (committed === '') return;
  const emitted = proj.frameEmitted.get(item.item_id) ?? '';
  if (committed === emitted) return;
  if (committed.startsWith(emitted)) {
    const delta = committed.slice(emitted.length);
    if (delta) {
      proj.frameEmitted.set(item.item_id, committed);
      proj.frameLastText.set(item.item_id, committed);
      ctx.route(agentId, item.type === 'reasoning' ? 'thinking.delta' : 'assistant.delta', {
        agentId,
        turnId: ctx.ordinal(agentId, turnId),
        delta,
      });
    }
    return;
  }
  if (emitted.startsWith(committed) || proj.frameLastText.get(item.item_id) !== committed) {
    proj.frameLastText.set(item.item_id, committed);
    ctx.audit('transcript-frame-rewrite', {
      agentId,
      id: item.item_id,
      expected: emitted.length,
      got: committed.length,
    });
  }
}

export function recordToolAgentRefs(
  ctx: KapProjectorContext,
  agentId: string,
  toolCallId: string,
  refs: readonly ConversationAgentRef[],
  display: Json | undefined,
  discoverChild: boolean,
): void {
  const proj = ctx.projection(agentId);
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i];
    const refAgentId = ref ? idOf(ref.agent_id) : undefined;
    if (!ref || !refAgentId) continue;
    if (discoverChild) ctx.deps.onChildAgentDiscovered?.(refAgentId);
    if (proj.parentRefs.has(refAgentId)) continue;
    if (ctx.subagentView(refAgentId).spawned && ctx.hasSpawnedWithoutRef(refAgentId)) {
      ctx.audit('subagent-late-ref', { agentId: refAgentId });
    }
    proj.parentRefs.set(refAgentId, {
      parentToolCallId: toolCallId,
      role: ref.role === 'member' ? 'member' : 'child',
      parentAgentId: agentId,
      order: ref.swarm_index ?? i,
      displayName: strOf(display?.agent_name),
    });
  }
}

function projectToolCallItem(
  ctx: KapProjectorContext,
  agentId: string,
  proj: AgentProjection,
  turnId: string,
  item: ConversationToolCallItem,
): void {
  const toolCallId = item.item_id;
  if (!toolCallId || proj.toolClosed.has(toolCallId)) return;
  const display = kapRecord(item.display);
  const displayKind = strOf(display?.kind);
  if (item.name === 'TodoList' || displayKind === 'todo_list') return;

  if (isKapDetachedQuestionToolItem(item)) {
    ctx.noteDetachedQuestion(toolCallId, item.interaction_id);
  }
  // 普通 ended 只登记元信息，不据此收卡/写 tombstone；failed/interrupted 交给权威对账。
  if (item.interaction_id && isKapToolFailureOutcome(item)) {
    ctx.requestInteractionReconcile(item.interaction_id);
  }
  const hadRefs = Array.isArray(item.agent_refs) && item.agent_refs.length > 0;
  if (hadRefs) recordToolAgentRefs(ctx, agentId, toolCallId, item.agent_refs!, display, true);

  const engineTurnId = ctx.ordinal(agentId, turnId);
  const terminal = item.status === 'ended';
  const hasStructuredStart = item.input != null || display !== undefined;
  if (
    (!terminal || hasStructuredStart) &&
    (!proj.toolOpened.has(toolCallId) || (hasStructuredStart && !proj.toolEnriched.has(toolCallId)))
  ) {
    proj.toolOpened.add(toolCallId);
    if (hasStructuredStart) proj.toolEnriched.add(toolCallId);
    const args = extractKapToolArgs(item);
    ctx.route(agentId, 'tool.call.started', {
      agentId,
      turnId: engineTurnId,
      toolCallId,
      name: item.name,
      ...(args.args === undefined ? {} : { args: args.args }),
      ...(item.display === undefined ? {} : { display: item.display }),
      ...(args.description === undefined ? {} : { description: args.description }),
      ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
    });
  }
  if (hadRefs) ctx.flushPendingSpawns(ctx.now(), false);

  const rawProgress =
    strOf(item.note) ??
    strOf(kapRecord(item.fields)?.progress) ??
    strOf(kapRecord(item.fields)?.text) ??
    (!terminal ? strOf(item.output) : undefined);
  const progressLine = rawProgress ? lastLine(rawProgress) : '';
  if (progressLine && proj.toolProgress.get(toolCallId) !== progressLine) {
    proj.toolProgress.set(toolCallId, progressLine);
    ctx.route(agentId, 'tool.progress', {
      agentId,
      turnId: engineTurnId,
      toolCallId,
      update: { text: progressLine },
    });
  }
  if (terminal && !proj.toolClosed.has(toolCallId)) {
    proj.toolClosed.add(toolCallId);
    const output = stringifyFull(item.output ?? item.error);
    ctx.route(agentId, 'tool.result', {
      agentId,
      turnId: engineTurnId,
      toolCallId,
      name: item.name,
      ...(output === undefined ? {} : { output }),
      isError: item.outcome === 'failed' || item.outcome === 'interrupted' || Boolean(item.error),
      ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
    });
  }
}

export function projectItem(
  ctx: KapProjectorContext,
  agentId: string,
  proj: AgentProjection,
  state: Readonly<KapConvAgentState> | undefined,
  stored: KapStoredTurn,
  item: ConversationItem,
): void {
  const turnId = stored.header.turn_id;
  if (item.type === 'system') {
    projectSystemItem(ctx, agentId, proj, item);
    return;
  }
  if (stored.header.kind === 'system' || ctx.isReplayTurn(agentId, state, turnId)) return;

  if (item.type === 'user_message') {
    projectUserItem(ctx, agentId, proj, stored, item);
    return;
  }
  if (item.type === 'notification') return;

  ctx.ensureStarted(agentId, turnId);
  const rStepId = retryStepIdOf(turnId);
  if (proj.retryKernel.getByStep(rStepId)) ctx.startRetry(agentId, proj, rStepId);

  if (item.type === 'assistant_message' || item.type === 'reasoning') {
    projectTextItem(ctx, agentId, turnId, proj, item);
    return;
  }
  if (item.type === 'tool_call') {
    projectToolCallItem(ctx, agentId, proj, turnId, item);
  }
}

export function noteSubagentModel(ctx: KapProjectorContext, agentId: string, model: string | undefined): void {
  if (agentId === MAIN_AGENT_ID || model === undefined || model === '') return;
  const view = ctx.subagentView(agentId);
  if (view.model === model) return;
  view.model = model;
  if (!view.spawned || view.terminal) return;
  ctx.route(agentId, 'subagent.model.updated', { subagentId: agentId, model });
}

export function emitGoalIfChanged(ctx: KapProjectorContext, proj: AgentProjection, goal: GoalInfo | null): void {
  const snapshot = goalToLegacySnapshot(goal);
  const key = safeJsonKey(snapshot);
  if (key === proj.goalKey) return;
  proj.goalKey = key;
  ctx.emit('goal.updated', { snapshot });
}

export function projectAgentFeed(
  ctx: KapProjectorContext,
  agentId: string,
  frame: KapAgentFeedFrame,
): void {
  const { next } = ctx.deps.store.applyAgentFeed(agentId, frame);
  if (agentId !== MAIN_AGENT_ID) {
    noteSubagentModel(ctx, agentId, next.model);
    return;
  }
  const proj = ctx.projection(agentId);
  const nextModes = {
    plan: next.plan_mode === true,
    swarm: next.swarm_mode === true,
    tower: next.tower_mode === true,
  };
  const prevModes = proj.modes ?? { plan: false, swarm: false, tower: false };
  const status: Json = { agentId };
  if (nextModes.plan !== prevModes.plan) status.planMode = nextModes.plan;
  if (nextModes.swarm !== prevModes.swarm) status.swarmMode = nextModes.swarm;
  if (nextModes.tower !== prevModes.tower) status.towerMode = nextModes.tower;
  proj.modes = nextModes;
  if (next.model && next.model !== proj.model) {
    proj.model = next.model;
    status.model = next.model;
  }
  if (next.permission_mode && next.permission_mode !== proj.permission) {
    proj.permission = next.permission_mode;
    status.permission = next.permission_mode;
  }
  if (Object.keys(status).length > 1) ctx.emit('agent.status.updated', status);

  if (next.compacting && !proj.compactionActive) {
    if (!ctx.hasLiveTurn(agentId)) {
      proj.compactionActive = true;
      ctx.emit('compaction.started', {});
    }
  } else if (!next.compacting && proj.compactionActive) {
    proj.compactionActive = false;
  }

  if (next.status === 'running') {
    proj.idleGraceAt = undefined;
  } else if (next.status === 'idle' || next.status === 'ended') {
    if (ctx.hasNonUserLiveTurn(agentId)) proj.idleGraceAt = ctx.now() + IDLE_SETTLE_GRACE_MS;
  }
}

export function projectGoalFeed(
  ctx: KapProjectorContext,
  agentId: string,
  frame: KapGoalFeedFrame,
): void {
  if (agentId !== MAIN_AGENT_ID) return;
  const proj = ctx.projection(agentId);
  if (!frame.goal) {
    if (proj.goal !== undefined && proj.goal !== null) {
      proj.goal = null;
      proj.goalKey = 'null';
      ctx.emit('goal.updated', { snapshot: null });
    }
    return;
  }
  const merged = mergeGoal(proj.goal ?? null, {
    objective: frame.goal.objective,
    status: frame.goal.status,
    budgetUsed: frame.goal.tokens_used,
  });
  if (merged && numOf(frame.goal.wall_clock_ms) !== undefined) {
    merged.timeUsedSeconds = Math.max(0, Math.round(frame.goal.wall_clock_ms / 1000));
  }
  proj.goal = merged;
  emitGoalIfChanged(ctx, proj, merged);
}
