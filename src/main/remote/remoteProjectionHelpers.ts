/**
 * RemoteService 信封摄取、Relay 控制帧与投影对账辅助逻辑。
 *
 * 从 RemoteService 拆出，保持信封流、队列投影、listChanged 对账与子代理视角各自纯化，
 * 避免破坏 RemoteService 测试私域桩（push / markUpdated / ingestEnvelope 等）。
 */

import { planModeSupported, type AppSettings, type EngineEventEnvelope, type SessionMeta } from '@shared/types';
import { formatXAgentHostLabel } from '@shared/xagent';
import { isDuplicateInteractionSurface } from '@shared/interactionPolicy';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { subagentCapability } from '@shared/subagentCapabilities';
import {
  advanceEnvelopeCursor,
  envelopeCursorKey,
  isSequenceStale,
  type EnvelopeCursor,
} from '@shared/envelopeSequence';
import {
  applyRuntimeFoldPatch,
  decodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  type SessionRuntimeFoldState,
} from '@shared/sessionRuntimeFold';
import {
  isRemoteEventVisible,
  isRemoteVisible,
  type PendingApproval,
  type RemoteQueueConsumedItem,
  type RemoteQueuedItem,
  type SessionRuntimeView,
} from '@shared/remote';
import type { RemotePushFn } from '@shared/remoteEventContracts';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';
import type { SessionManager } from '../engine/SessionManager';
import type { NotificationCenter } from '../notify/NotificationCenter';
import type { TerminalService } from '../terminal/TerminalService';
import { log } from '../log/logger';
import type { ApprovalTracker } from './approvalTracker';
import type { RelayLeg } from './relayLeg';
import { MAX_SEND_TEXT_CHARS, REMOTE_TERMINAL_PREFIX } from './rpcHandler';
import { projectEnvelopeResync, projectSessionOrderingEvent } from './sessionOrderingProjection';
import {
  pickQueueAttachmentFields,
  pickQueueSelectionFields,
  pickQueueSessionLinkFields,
  pickQueueWebDebugCardFields,
  pickQueueXAgentFields,
} from './settingsProjection';
import type { TaskProgressCoalescer } from './taskProgressCoalescer';
import type { ThinkingBuffer } from './laneStreamTracker';

const SCOPE = 'remote';

/** 流式回显缓冲：turnId 换代清零；sawDivider = 自上次 text 增量后出现过
 *  段边界事件（thinking.delta / 新工具行 / 审批卡），下批 text 前补 \n\n。 */
export interface StreamBuffer {
  turnId: number;
  chunks: string[];
  /** 本回合已累计的正文（含已冲刷与待冲刷、含 \n\n 分隔），供中途进入/回前台对齐基线。 */
  accumulated: string;
  /** 已冲刷下发给客户端的累计字符长度，用作下一次增量帧的 `offset`。 */
  emittedLen: number;
  /** 累计文本超过内存上限时置真，回退常规落盘对齐。 */
  overflowed?: boolean;
  sawDivider: boolean;
  /** 本回合是否产出过正文：段边界只在该标记为真时才生效（回合开头的事件不预留分隔）。 */
  produced: boolean;
  /** 本回合已见 toolCallId：tool.upsert 就地刷新（同 id）不切段，新 id 才切。 */
  toolIds: Set<string>;
  /** 最近一条 text.delta 的上游 messageId：变化时按 messageFold 同规则切新段。 */
  lastMessageId?: string;
  timer?: NodeJS.Timeout;
}

export interface RelayControlHost {
  ensureConn(leg: RelayLeg, connId: string): void;
  removeConn(key: string): void;
}

/** 处理 relay.* 控制帧（client 上线 / snapshot / 断线）。 */
export function handleRelayControlImpl(
  remote: RelayControlHost,
  leg: RelayLeg,
  method: string | undefined,
  params: unknown,
): void {
  const p = (params ?? {}) as { role?: string; conn?: string; clients?: unknown };
  if (method === 'relay.peerConnected') {
    if (p.role === 'client' && typeof p.conn === 'string') {
      remote.ensureConn(leg, p.conn);
      log.info(SCOPE, 'client connected', { leg: leg.tag, conn: p.conn });
    }
    return;
  }
  if (method === 'relay.peerSnapshot') {
    // host 上线/重连后下发现存 client 列表：重建 conn 表与未认证定时器
    //（已存在且已 auth 的状态保留）。
    if (Array.isArray(p.clients)) {
      for (const c of p.clients) {
        if (typeof c === 'string') remote.ensureConn(leg, c);
      }
      log.info(SCOPE, 'peer snapshot applied', { leg: leg.tag, count: p.clients.length });
    }
    return;
  }
  if (method === 'relay.peerGone') {
    if (p.role === 'client' && typeof p.conn === 'string') {
      remote.removeConn(`${leg.tag}:${p.conn}`);
      log.info(SCOPE, 'client gone', { leg: leg.tag, conn: p.conn });
    }
    return;
  }
}

export interface RemoteEnvelopeHost {
  envelopeCursors: Map<string, EnvelopeCursor>;
  runtimeCache: Map<string, SessionRuntimeFoldState>;
  runtimeCacheEngine: Map<string, string>;
  streamBuffers: Map<string, StreamBuffer>;
  thinkingBuffers?: Map<string, ThinkingBuffer>;
  tracker: ApprovalTracker;
  notifications: Pick<NotificationCenter, 'markReadForRequest'>;
  taskProgress: Pick<TaskProgressCoalescer, 'onTurnEnded' | 'noteActivityInvalidate' | 'noteToolUpsert'>;
  metaOf(sessionId: string): SessionMeta | undefined;
  hasStreamConsumer?(sessionId: string, meta?: SessionMeta): boolean;
  runtimeFor(meta: SessionMeta): SessionRuntimeFoldState;
  invalidateRuntime(sessionId: string): void;
  markUpdated(sessionId: string): void;
  pushRuntime(meta: SessionMeta): void;
  hydrateAntigravitySlotRuntime?(meta: SessionMeta): void;
  push: RemotePushFn;
  pushSessionInvalidate?(sessionId: string): void;
  nextRuntimeSeq(sessionId: string): { producerEpoch: number; runtimeSeq: number };
  flushStream(sessionId: string, buf: StreamBuffer): void;
  flushThinking?(sessionId: string, buf: ThinkingBuffer, ended?: boolean): void;
  clearSessionStreamState?(sessionId: string): void;
  scheduleTurnEnded(sessionId: string, turnId: number): void;
  noteStreamDivider(sessionId: string, turnId: number): void;
  noteStreamDelta(sessionId: string, turnId: number, text: string, messageId?: string): void;
  noteThinkingDelta?(sessionId: string, turnId: number, text: string, messageId?: string): void;
  closeThinkingSegment?(sessionId: string, turnId: number): void;
  handleThinkingPromote?(sessionId: string, turnId: number): void;
  noteToolDivider(sessionId: string, turnId: number, toolCallId: string): boolean | void;
  dispatchApprovalPush(card: PendingApproval): void;
}

function hasStreamTarget(remote: RemoteEnvelopeHost, sessionId: string, meta: SessionMeta | undefined): boolean {
  return remote.hasStreamConsumer
    ? remote.hasStreamConsumer(sessionId, meta)
    : Boolean(meta && isRemoteEventVisible(meta));
}

function emitSessionInvalidate(remote: RemoteEnvelopeHost, sessionId: string): void {
  if (remote.pushSessionInvalidate) remote.pushSessionInvalidate(sessionId);
  else remote.push('session.invalidate', { sessionId });
}

/** 处理单条桌面事件信封：更新 runtime 缓存、审批追踪器与流式/刷新推送。 */
export function ingestRemoteEnvelopeImpl(remote: RemoteEnvelopeHost, env: EngineEventEnvelope): void {
  const cursorKey = envelopeCursorKey(env.sessionId, env.lane ?? 'session');
  if (isSequenceStale(remote.envelopeCursors.get(cursorKey), env.producerEpoch, env.seq)) return;
  const ev = env.event;
  const meta = remote.metaOf(env.sessionId);
  if (env.resync) {
    remote.clearSessionStreamState?.(env.sessionId);
    projectEnvelopeResync(meta, env, {
      invalidateRuntime: (id) => remote.invalidateRuntime(id),
      markUpdated: (id) => remote.markUpdated(id),
      invalidate: (id) => remote.push('session.invalidate', { sessionId: id }),
    });
    if ((!meta || !isRemoteEventVisible(meta)) && remote.hasStreamConsumer?.(env.sessionId, meta)) {
      remote.pushSessionInvalidate?.(env.sessionId);
    }
    advanceEnvelopeCursor(remote.envelopeCursors, cursorKey, env.producerEpoch, env.seq);
    return;
  }
  if (meta) {
    if (ev.type === 'session.meta' && typeof ev.patch.engine === 'string') {
      remote.invalidateRuntime(meta.id);
    } else if (env.runtimePatch) {
      const rt = remote.runtimeFor(meta);
      remote.runtimeCache.set(meta.id, applyRuntimeFoldPatch(rt, decodeRuntimeFoldWirePatch(env.runtimePatch)));
    } else {
      const cachedEngine = remote.runtimeCacheEngine.get(meta.id);
      const cur = cachedEngine !== undefined && cachedEngine !== meta.engine
        ? {}
        : (remote.runtimeCache.get(meta.id) ?? {});
      const folded = foldSessionRuntime(cur, ev, {
        planModeAllowed: planModeSupported(meta.engine, meta.agentPreset),
      });
      if (folded.changed) {
        remote.runtimeCache.set(meta.id, folded.state);
        remote.runtimeCacheEngine.set(meta.id, meta.engine);
      }
    }
  }
  switch (ev.type) {
    case 'models.update':
      if (meta) remote.pushRuntime(meta);
      break;
    case 'thinking.update':
      if (meta) remote.pushRuntime(meta);
      break;
    case 'modes.update':
      if (meta) {
        // opencode plan_exit 的 planDocument 卡随退出计划模式解除。
        if (ev.planMode === false) {
          const removed = remote.tracker.clearPlanDocument(meta.id);
          if (removed) {
            remote.notifications.markReadForRequest(removed.sessionId, removed.requestId);
            remote.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
          }
        }
        remote.pushRuntime(meta);
      }
      break;
    case 'background.status':
    case 'background.tasks':
    case 'session.shadowRefusal':
    case 'swarm.snapshot':
    case 'tower.snapshot':
    case 'tower.members':
      // 这些事件不写消息文件签名：需 markUpdated 驱动手机端摘要跟进 + pushRuntime 更新 runtime 投影。
      if (meta) {
        remote.markUpdated(meta.id);
        remote.pushRuntime(meta);
      }
      break;
    case 'goal.update':
    case 'swarm.update':
    case 'tower.update':
      if (meta) remote.pushRuntime(meta);
      break;
    case 'session.meta': {
      if (!meta) break;
      // **任何** meta 补丁都补一次会话投影：unread/interrupted/title/pinned/locked/cronRail 等。
      remote.markUpdated(meta.id);
      const engineChanged = typeof ev.patch.engine === 'string';
      if (engineChanged) remote.markUpdated(meta.id);
      const keys = ['modelId', 'effort', 'capabilities', 'kimiChannel', 'antigravityAccountSlot'] as const;
      if (engineChanged || keys.some((k) => k in ev.patch)) {
        remote.pushRuntime(meta);
        if ('antigravityAccountSlot' in ev.patch) {
          remote.hydrateAntigravitySlotRuntime?.(meta);
        }
      }
      break;
    }
    case 'turn.ended': {
      // 清掉本回合残留审批并补发 resolved（正常应答路径已移除的不会重复推）。
      // 存活判据统一走 shared interactionPolicy：直接传事件 ctx，不在投影层重抄
      // userStopped/stopReason 中止表；只有会话级交互跨回合留存。
      for (const removed of remote.tracker.clearSession(env.sessionId, {
        stopReason: ev.stopReason,
        userStopped: ev.userStopped === true,
      })) {
        remote.notifications.markReadForRequest(removed.sessionId, removed.requestId);
        remote.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
      }
      // 冲刷流式尾巴并结束该会话的实时回显（整页 refetch 收口最终态）。
      const tb = remote.thinkingBuffers?.get(env.sessionId);
      if (tb) {
        if (tb.chunks.length > 0) remote.flushThinking?.(env.sessionId, tb, true);
        clearTimeout(tb.timer);
        remote.thinkingBuffers?.delete(env.sessionId);
      }
      const sb = remote.streamBuffers.get(env.sessionId);
      if (sb) {
        if (sb.chunks.length > 0) remote.flushStream(env.sessionId, sb);
        clearTimeout(sb.timer);
        remote.streamBuffers.delete(env.sessionId);
      }
      remote.clearSessionStreamState?.(env.sessionId);
      // 收口在途 activity invalidate：turnEnded 已带全量 refetch，不再叠加。
      remote.taskProgress.onTurnEnded(env.sessionId);
      remote.markUpdated(env.sessionId);
      // 本轮计时收表（SessionManager 在 turn.ended 已 clear）→ 重推 runtime，
      // 手机端胶囊即刻消失，不留「已收表但界面还在走表」的窗口。
      if (meta) remote.pushRuntime(meta);
      remote.scheduleTurnEnded(env.sessionId, ev.turnId);
      break;
    }
    case 'turn.started':
      remote.markUpdated(env.sessionId);
      break;
    case 'session.status':
      // 计时开表/收表点（SessionManager 的同一对分支）→ 重推 runtime 让手机端
      // 立即拿到新的 turnElapsedMs（undefined 也推：undefined 本身就是「收表」）。
      if (meta) remote.pushRuntime(meta);
      remote.markUpdated(env.sessionId);
      break;
    case 'error':
      remote.markUpdated(env.sessionId);
      break;
    case 'turn.retry.scheduled':
    case 'turn.retry.started':
      if (!meta) break;
      remote.pushRuntime(meta);
      remote.markUpdated(env.sessionId);
      break;
    case 'turn.retry.exhausted':
    case 'turn.retry.recovered':
    case 'turn.retry.cancelled':
      if (!meta) break;
      remote.pushRuntime(meta);
      remote.markUpdated(env.sessionId);
      if (isRemoteVisible(meta)) remote.push('session.invalidate', { sessionId: env.sessionId });
      break;
    case 'permission.request': {
      // 审批/提问卡打断正文流：应答后的续写是新 text 段，先登记段边界并收尾当前思考段。
      remote.closeThinkingSegment?.(env.sessionId, ev.turnId);
      remote.noteStreamDivider(env.sessionId, ev.turnId);
      const duplicateSurface = isDuplicateInteractionSurface(
        remote.tracker.get(env.sessionId, ev.requestId),
        ev,
      );
      const card = remote.tracker.add(meta, env);
      if (card) {
        remote.push('approval.new', card);
        if (!duplicateSurface) remote.dispatchApprovalPush(card);
      }
      if (
        (card !== undefined && !duplicateSurface) ||
        ((!meta || !isRemoteVisible(meta)) && hasStreamTarget(remote, env.sessionId, meta))
      ) {
        emitSessionInvalidate(remote, env.sessionId);
      }
      break;
    }
    case 'permission.resolved': {
      const optionId = Array.isArray(ev.optionId) ? undefined : ev.optionId;
      remote.notifications.markReadForRequest(env.sessionId, ev.requestId);
      const removed = remote.tracker.remove(env.sessionId, ev.requestId);
      if (removed) remote.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId, optionId });
      if (hasStreamTarget(remote, env.sessionId, meta)) {
        emitSessionInvalidate(remote, env.sessionId);
      }
      break;
    }
    case 'plan.document': {
      // 仅 opencode plan_exit（携带挂起提问 requestId）需要移动审批卡；
      // codex 原生 Plan item 无 plan_exit 提问 —— 计划经消息投影的 planDoc
      // 卡到达手机端（卡内自带实施入口），跳过审批卡防挂出一张永不可答的评审卡。
      if (!ev.questionRequestId) break;
      const card = remote.tracker.addPlanDocument(meta, ev.questionRequestId, ev.text);
      if (card) {
        remote.push('approval.new', card);
        remote.dispatchApprovalPush(card);
      }
      break;
    }
    case 'session.dispatching':
      remote.push('session.dispatching', { sessionId: env.sessionId, active: ev.active });
      // 本轮计时（手机端顶栏胶囊）随投递在途开表/收表 —— 与 session.status 同样
      // 必须重推 runtime，否则手机端要等下一次无关推送才看到时长开始走。
      if (meta) remote.pushRuntime(meta);
      break;
    case 'text.delta':
      // 实时回显：可见会话（广播）或被按需订阅的赛马泳道（单播），攒批节流推增量。
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        remote.closeThinkingSegment?.(env.sessionId, ev.turnId);
        remote.noteStreamDelta(env.sessionId, ev.turnId, ev.text, ev.messageId);
      }
      break;
    case 'thinking.delta':
      // 思考流走独立 session.thinking 通道（不污染正文流），同时登记正文段边界与节流 invalidate。
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        remote.noteStreamDivider(env.sessionId, ev.turnId);
        remote.noteThinkingDelta?.(env.sessionId, ev.turnId, ev.text, ev.messageId);
        remote.taskProgress.noteActivityInvalidate(env.sessionId);
      }
      break;
    case 'thinking.promote':
      // omp 将 signed thinking 后缀提升为正文（不走 text.delta）：收尾思考段并使缓冲重同步。
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        remote.handleThinkingPromote?.(env.sessionId, ev.turnId);
      }
      break;
    case 'text.continued':
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        remote.closeThinkingSegment?.(env.sessionId, ev.turnId);
        remote.noteStreamDivider(env.sessionId, ev.turnId);
      }
      break;
    case 'tool.upsert':
      // 执行过程可见性：仅新 toolCallId 才切正文/思考段（同 id 就地刷新不打断思考或正文流）。
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        const isNewTool = remote.noteToolDivider(env.sessionId, ev.turnId, ev.toolCallId);
        if (isNewTool !== false) remote.closeThinkingSegment?.(env.sessionId, ev.turnId);
        remote.taskProgress.noteToolUpsert(env, ev.toolCallId);
        remote.taskProgress.noteActivityInvalidate(env.sessionId);
      }
      break;
    case 'plan.update':
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        if (!ev.sessionLevel && typeof ev.turnId === 'number') {
          remote.closeThinkingSegment?.(env.sessionId, ev.turnId);
          remote.noteStreamDivider(env.sessionId, ev.turnId);
        }
        remote.taskProgress.noteActivityInvalidate(env.sessionId);
      }
      break;
    case 'user.echo':
      // 回合中插话（steer）：与 messageFold 同规则结束当前流式段；订阅的赛马泳道补发 invalidate。
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        remote.closeThinkingSegment?.(env.sessionId, ev.turnId);
        remote.noteStreamDivider(env.sessionId, ev.turnId);
        if (meta && isRemoteEventVisible(meta)) {
          remote.push('session.invalidate', { sessionId: env.sessionId });
        } else if (remote.pushSessionInvalidate) {
          remote.pushSessionInvalidate(env.sessionId);
        }
      }
      break;
    case 'steer.cancelled':
      if (meta && isRemoteEventVisible(meta)) {
        remote.push('session.steerCancelled', {
          sessionId: env.sessionId,
          messageId: ev.messageId,
          reason: ev.reason,
        });
      }
      break;
    case 'usage.update':
      // 上下文占用（手机端 ContextRing 数据源）：已在 foldSessionRuntime 更新 fold.usage，
      // 这里推送 runtime 视图及独立 usage.update 出口。
      if (meta) {
        remote.pushRuntime(meta);
        // 手机端 case 'usage.update' 的独立出口（rpc-wire 门禁曾判「桌面从不 push」）。
        if (isRemoteEventVisible(meta)) {
          remote.push('usage.update', { sessionId: meta.id, used: ev.used, size: ev.size, ...remote.nextRuntimeSeq(meta.id) });
        }
      }
      break;
    case 'session.noteAppended':
      // 主进程直写磁盘的系统公告（自动切号/合流落账等）：
      // 触发手机端三段式 refetch 拉到新公告，不再只在桌面可见。
      if (remote.hasStreamConsumer ? remote.hasStreamConsumer(env.sessionId, meta) : Boolean(meta && isRemoteEventVisible(meta))) {
        if (remote.pushSessionInvalidate) remote.pushSessionInvalidate(env.sessionId);
        else remote.push('session.invalidate', { sessionId: env.sessionId });
      }
      break;
    case 'session.contextLost':
      // 不推给手机；只清审批残留。
      for (const removed of remote.tracker.clearSession(env.sessionId)) {
        remote.notifications.markReadForRequest(removed.sessionId, removed.requestId);
        remote.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
      }
      break;
    default:
      projectSessionOrderingEvent(meta, env, {
        invalidate: (sessionId) => remote.push('session.invalidate', { sessionId }),
        dispatchAborted: (params) => remote.push('session.dispatchAborted', params),
      });
  }
  advanceEnvelopeCursor(remote.envelopeCursors, cursorKey, env.producerEpoch, env.seq);
}

/** 会话子代理投影。 */
export function buildRemoteSubagentsImpl(
  settings: AppSettings,
  meta: SessionMeta,
): SessionRuntimeView['subagents'] {
  const cap = subagentCapability(meta.engine);
  if (cap?.level === 'unified') {
    const cfg = settings.kimiSubagentModel;
    return {
      rows: [],
      unified: { model: cfg?.model ?? 'inherit', force: cfg?.force === true },
      // kimi 的生效靠共享 server 换代（非会话挂起），且对话内只读 ——
      // 别让「需挂起后才换角色模型」的静态提示挂到它头上；真实进度走状态行。
      appliesOnSuspend: false,
    };
  }
  if (cap?.level !== 'per-role') return undefined;
  const isGlobal = cap.scope === 'global';
  const stored = settings.subagentRoles?.[meta.engine] ?? [];
  const rows = mergedSubagentRoles(meta.engine, stored);
  if (rows.length === 0) return undefined;
  const overrides = isGlobal ? {} : (meta.subagentOverrides?.[meta.engine] ?? {});
  return {
    rows: rows.map((r) => {
      const model = overrides[r.slug] ?? r.model;
      return {
        slug: r.slug,
        displayName: r.displayName,
        ...(r.icon ? { icon: r.icon } : {}),
        ...(r.description ? { description: r.description } : {}),
        ...(model && model !== 'inherit' ? { model } : {}),
      };
    }),
    ...(isGlobal ? {} : { overrides }),
    appliesOnSuspend: !cap.hotApply,
  };
}

/** claude 别名槽位 → 配置展示名（同步读 env，不缓存：改配置即时生效）。 */
export function claudeAliasLabelsImpl(): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [alias, mapping] of Object.entries(readClaudeAliasModelMap())) {
    if (mapping.label) labels[alias] = mapping.label;
  }
  return labels;
}

export interface RemoteQueueSyncHost {
  isInactive(): boolean;
  queueMirror: Map<string, RemoteQueuedItem[]>;
  push: RemotePushFn;
}

/** 渲染层队列快照推送（remote:queue-sync IPC）：更新镜像并广播 session.queued。 */
export function handleQueuesSyncImpl(
  remote: RemoteQueueSyncHost,
  entries: Array<{ sessionId: string; items: RemoteQueuedItem[] }>,
): void {
  if (remote.isInactive()) return;
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!entry || typeof entry.sessionId !== 'string' || !Array.isArray(entry.items)) continue;
    const items = entry.items
      .filter((it) => !!it && typeof it.id === 'string' && typeof it.text === 'string')
      .slice(0, 200)
      .map((it) => ({
        id: it.id,
        text: it.text,
        ...pickQueueAttachmentFields(it),
        ...pickQueueSelectionFields(it),
        ...pickQueueWebDebugCardFields(it),
        ...pickQueueXAgentFields(it),
        ...pickQueueSessionLinkFields(it),
        steering: it.steering === true ? true : undefined,
        steerAcked: it.steerAcked === false ? false : undefined,
        goal: it.goal === true ? true : undefined,
      }));
    remote.queueMirror.set(entry.sessionId, items);
    remote.push('session.queued', { sessionId: entry.sessionId, items });
  }
}

/** 渲染层队列项派发消费通知（remote:queue-consumed IPC）：广播 session.queueConsumed。 */
export function handleQueueConsumedImpl(
  remote: RemoteQueueSyncHost,
  entry: { sessionId: string; item: RemoteQueueConsumedItem },
): void {
  if (remote.isInactive()) return;
  if (!entry || typeof entry.sessionId !== 'string' || !entry.item) return;
  const it = entry.item;
  if (typeof it.id !== 'string' || typeof it.text !== 'string') return;
  remote.push('session.queueConsumed', {
    sessionId: entry.sessionId,
    item: {
      id: it.id,
      // 与 sessionSend 的入参闸同口径：该文本正是手机端投递进来的那条，
      // 用同一个上限兜底即「凡被接收的就一定完整回传」，绝不在投影里再砍一刀
      // （旧口径 200_000 会把已收下的长消息截成半截回显）。
      text: it.text.slice(0, MAX_SEND_TEXT_CHARS),
      ...pickQueueAttachmentFields(it),
      ...pickQueueSelectionFields(it),
      ...pickQueueWebDebugCardFields(it),
      ...pickQueueXAgentFields(it),
      ...pickQueueSessionLinkFields(it),
      goal: it.goal === true ? true : undefined,
    },
  });
}

export interface RemoteListChangedHost {
  sessions: SessionManager;
  notifications: NotificationCenter;
  tracker: ApprovalTracker;
  runtimeCache: Map<string, SessionRuntimeFoldState>;
  queueMirror: Map<string, RemoteQueuedItem[]>;
  terminal?: TerminalService;
  attachedTerminals: Map<string, string>;
  getLastListSignature(): string;
  setLastListSignature(sig: string): void;
  invalidateRuntime(sessionId: string): void;
  forgetSessionCursors(sessionId: string): void;
  reconcileScreencast?(): void;
  push: RemotePushFn;
}

/** onMetasChanged 防抖后对账审批/缓存/终端，并在列表结构签名变化时广播 session.listChanged。 */
export function reconcileAndPushListChangedImpl(remote: RemoteListChangedHost): void {
  // 对账：删除不存在/不可见会话的审批残留与 runtime 缓存。
  const metas = remote.sessions.list();
  for (const removed of remote.tracker.reconcile(metas)) {
    remote.notifications.markReadForRequest(removed.sessionId, removed.requestId);
    remote.push('approval.resolved', { sessionId: removed.sessionId, requestId: removed.requestId });
  }
  const alive = new Set(metas.map((m) => m.id));
  for (const id of [...remote.runtimeCache.keys()]) {
    if (!alive.has(id)) {
      remote.invalidateRuntime(id);
      remote.forgetSessionCursors(id);
    }
  }
  for (const id of [...remote.queueMirror.keys()]) {
    if (!alive.has(id)) remote.queueMirror.delete(id);
  }
  remote.reconcileScreencast?.();
  // 远程终端 PTY 对账：会话删除后回收 remote:<sessionId> 残留（桌面 tab 的
  //  uuid key 不受影响）。删除动作也可能来自桌面 — 统一在此兜底。
  if (remote.terminal) {
    const reclaimed = remote.terminal.disposeWhere(
      (key) => key.startsWith(REMOTE_TERMINAL_PREFIX) && !alive.has(key.slice(REMOTE_TERMINAL_PREFIX.length)),
    );
    if (reclaimed.length > 0) log.info(SCOPE, 'remote terminals reclaimed', { count: reclaimed.length });
  }
  // 桌面终端附着对账：会话删除或 PTY 已死（shell 退出/桌面关 tab）的附着摘除。
  for (const [ptyId, sid] of [...remote.attachedTerminals]) {
    if (!alive.has(sid) || !remote.terminal?.has(ptyId)) remote.attachedTerminals.delete(ptyId);
  }
  // 列表签名：只在列表结构真的变了时才推 listChanged（增删、归档进出、重命名、置顶/锁定分组）。
  // ① 只算手机端看得到的会话（sidechat / 赛马 / xagent 不进列表）；② 按 id 排序后拼接；
  // ③ sidechat 虽不进手机列表，但其增删必须触发 listChanged（SideChatOverlay 感知关分支）。
  const sidechatIds = metas
    .filter((m) => m.sidechat)
    .map((m) => m.id)
    .sort()
    .join(',');
  const visible = metas
    .filter((m) => !m.sidechat && !m.raceId && m.derivedKind !== 'xagent')
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const signature = `${sidechatIds}#${visible
    .map((m) => `${m.id}\x01${m.title}\x01${m.archived ? 1 : 0}\x01${m.archivedAt ?? 0}\x01${m.pinned ? 1 : 0}\x01${m.locked ? 1 : 0}`)
    .join('\x02')}`;
  if (signature === remote.getLastListSignature()) return;
  remote.setLastListSignature(signature);
  remote.push('session.listChanged', { reason: 'metas' });
}

/** 将工具底层会话 ID 归属为手机端可见宿主会话：
 *  - xagent 派生子会话：映射到远端可见的宿主父会话，并附带 `引擎 · 角色` 标签；
 *  - 普通可见会话 / sidechat：恒等映射到自身；
 *  - 归档 / 赛马 / 缺失 / 父已归档：返回 undefined（不投影）。 */
export function resolveScreencastHostSession(
  metaOf: (sessionId: string) => SessionMeta | undefined,
  sessionId: string,
): { hostSessionId: string; label?: string } | undefined {
  const meta = metaOf(sessionId);
  if (!meta) return undefined;
  if (meta.derivedKind === 'xagent' && meta.parentId) {
    if (meta.archived) return undefined;
    const parentMeta = metaOf(meta.parentId);
    if (!parentMeta || !isRemoteEventVisible(parentMeta)) return undefined;
    return {
      hostSessionId: parentMeta.id,
      label: formatXAgentHostLabel(meta.engine, meta.title),
    };
  }
  if (!isRemoteEventVisible(meta)) return undefined;
  return { hostSessionId: meta.id };
}
