/**
 * laneStreamTracker — 赛马角色泳道按需流式订阅账本与活跃回合基线构建（桌面主进程叶子模块）。
 *
 * 为什么独立成叶子模块（契约 452）：
 *  1. 赛马角色会话不入普通会话可见面（`isRemoteEventVisible` 恒排除 `raceId`），绝不能
 *     把全部选手高频增量广播给所有手机连接或污染 `RemoteSessionResume` 回放环；
 *  2. 仅当某连接显式调用 `race.subscribeLane` 查看某个泳道时，登记 `connId ↔ sessionId`
 *     订阅映射并按连接单播，连接断开 / 取消订阅 / LRU 淘汰 / 会话销毁均返回失活列表以便
 *     统一回收残留流缓冲；
 *  3. 中途打开泳道或后台返回前台时，若主进程尚无该回合内存缓冲，从 `SessionManager`
 *     已按 `forkSeedCount` 切片后的内存消息重建精确的正文/思考基线与已见工具集合，
 *     保证后续带 `offset` 的增量推送与手机端 `mergeStreamEcho` 逐字节对齐。
 */
import type { RemoteStreamSnapshot } from '@shared/remote';
import type { UnifiedMessage } from '@shared/types';

/** 单回合活跃流基线内存上限（字符）：防极端大输出长占内存，超限后回退常规落盘对齐。 */
export const MAX_STREAM_ACCUMULATED_CHARS = 200_000;

/** 单连接最多同时订阅的泳道数上限（正常手机同时只开 1 个抽屉，留多页签余量防滥用）。 */
const MAX_SUBS_PER_CONN = 8;

/** 活跃回合思考流缓冲（与 StreamBuffer 同构，但按「单段思考」分段，工具/正文打断后重置）。 */
export interface ThinkingBuffer {
  turnId: number;
  chunks: string[];
  accumulated: string;
  emittedLen: number;
  overflowed?: boolean;
  /** 本段思考是否刚开启（换回合或工具/正文打断后的新一轮思考），下次冲刷带 `reset: true`。 */
  pendingReset: boolean;
  /** 当前是否处于连续 thinking.delta 中；新工具/正文/审批/计划/插话到达即置 false。 */
  active: boolean;
  /** 对应主进程落盘 thinking 消息的真实 id（存在时透传手机，避免 refetch 替换导致展开态折叠）。 */
  messageId?: string;
  /** 最近一条 thinking.delta 的上游 messageId：变化时按 messageFold 同规则切新段。 */
  lastMessageId?: string;
  timer?: NodeJS.Timeout;
}

/** 从内存消息重建活跃未结束回合的正文流基线，供中途订阅 / 回前台对齐。 */
export interface TurnStreamBaseline {
  turnId: number;
  text: string;
  sawDivider: boolean;
  toolIds: Set<string>;
  lastMessageId?: string;
}

/**
 * 每连接按需订阅的赛马泳道会话表（双向索引，O(1) 判活与清理）。
 * 所有可能清空某会话订阅者集合的写方法均返回「刚归零的 sessionId 列表」，
 * 供宿主单点回收对应的流式缓冲。
 * 纯内存、无 Electron 依赖，单测可直跑。
 */
export class LaneStreamTracker {
  private readonly byConn = new Map<string, Set<string>>();
  private readonly bySession = new Map<string, Set<string>>();

  subscribe(connId: string, sessionId: string): string[] {
    if (!connId || !sessionId) return [];
    let sessions = this.byConn.get(connId);
    if (!sessions) {
      sessions = new Set<string>();
      this.byConn.set(connId, sessions);
    }
    if (sessions.has(sessionId)) {
      // 刷新 LRU 顺序（最新订阅移至尾）
      sessions.delete(sessionId);
      sessions.add(sessionId);
      return [];
    }
    const orphaned: string[] = [];
    while (sessions.size >= MAX_SUBS_PER_CONN) {
      const oldest = sessions.values().next().value;
      if (!oldest) break;
      for (const sid of this.unsubscribe(connId, oldest)) orphaned.push(sid);
    }
    sessions.add(sessionId);
    let conns = this.bySession.get(sessionId);
    if (!conns) {
      conns = new Set<string>();
      this.bySession.set(sessionId, conns);
    }
    conns.add(connId);
    return orphaned;
  }

  unsubscribe(connId: string, sessionId?: string): string[] {
    if (!connId) return [];
    if (!sessionId) {
      return this.clearConn(connId);
    }
    const sessions = this.byConn.get(connId);
    if (sessions) {
      sessions.delete(sessionId);
      if (sessions.size === 0) this.byConn.delete(connId);
    }
    const conns = this.bySession.get(sessionId);
    if (conns) {
      conns.delete(connId);
      if (conns.size === 0) {
        this.bySession.delete(sessionId);
        return [sessionId];
      }
    }
    return [];
  }

  clearConn(connId: string): string[] {
    const sessions = this.byConn.get(connId);
    if (!sessions) return [];
    const orphaned: string[] = [];
    for (const sid of sessions) {
      const conns = this.bySession.get(sid);
      if (conns) {
        conns.delete(connId);
        if (conns.size === 0) {
          this.bySession.delete(sid);
          orphaned.push(sid);
        }
      }
    }
    this.byConn.delete(connId);
    return orphaned;
  }

  clearAllConns(): string[] {
    const orphaned = [...this.bySession.keys()];
    this.byConn.clear();
    this.bySession.clear();
    return orphaned;
  }

  dropSession(sessionId: string): void {
    const conns = this.bySession.get(sessionId);
    if (!conns) return;
    for (const connId of conns) {
      const sessions = this.byConn.get(connId);
      if (sessions) {
        sessions.delete(sessionId);
        if (sessions.size === 0) this.byConn.delete(connId);
      }
    }
    this.bySession.delete(sessionId);
  }

  hasSubscribers(sessionId: string): boolean {
    const conns = this.bySession.get(sessionId);
    return !!conns && conns.size > 0;
  }

  subscribersFor(sessionId: string): string[] {
    const conns = this.bySession.get(sessionId);
    return conns ? [...conns] : [];
  }
}

/**
 * 找到当前尚未收尾（无 `turn_end`）的活跃回合消息切片。
 * 跳过 `turnId < 0` 的系统公告/无 turnId 错误哨兵消息，避免回合中途插入的公告截断基线。
 */
function findOpenTurnSlice(messages: readonly UnifiedMessage[]): { turnId: number; slice: UnifiedMessage[] } | null {
  if (messages.length === 0) return null;
  let lastTurnIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (typeof m.turnId === 'number' && m.turnId >= 0) {
      lastTurnIdx = i;
      break;
    }
  }
  if (lastTurnIdx < 0) return null;
  const last = messages[lastTurnIdx]!;
  if (last.kind === 'turn_end') return null;
  const turnId = last.turnId;

  let start = lastTurnIdx;
  while (start > 0) {
    const prev = messages[start - 1]!;
    if (typeof prev.turnId === 'number' && prev.turnId >= 0 && prev.turnId !== turnId) break;
    if (prev.kind === 'turn_end' && prev.turnId === turnId) return null;
    start -= 1;
  }
  const slice = messages.slice(start, lastTurnIdx + 1).filter((m) => m.turnId === turnId);
  if (slice.some((m) => m.kind === 'turn_end')) return null;
  return { turnId, slice };
}

/** 收集活跃未结束回合中已出现的所有 toolCallId（即使尚无任何 text 段也保留，防同 id 刷新误切段）。 */
export function collectOpenTurnToolIds(messages: readonly UnifiedMessage[]): { turnId: number; toolIds: Set<string> } | null {
  const open = findOpenTurnSlice(messages);
  if (!open) return null;
  const toolIds = new Set<string>();
  for (const m of open.slice) {
    if (m.kind === 'tool_call' && m.toolCallId) toolIds.add(m.toolCallId);
  }
  return { turnId: open.turnId, toolIds };
}

/** 查找当前回合尾部正在流式的 thinking 消息真实 id（供 `session.thinking` 透传保活展开态）。 */
export function findTrailingThinkingMessageId(messages: readonly UnifiedMessage[], turnId: number): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.turnId < 0) continue;
    if (m.turnId !== turnId) return undefined;
    if (m.kind === 'thinking') return m.id;
    return undefined;
  }
  return undefined;
}

/**
 * 从已按 `forkSeedCount` 切片的 `SessionManager.getMessages()` 重建当前未结束回合的正文流基线。
 *
 * 与 `RemoteService.noteStreamDelta / noteStreamDivider` 及 `messageFold` 保持同构：
 *  - 跳过 `planDoc`（`plan.document` 不走 `text.delta` 流）；
 *  - 非空 `text` 段之间按 `\n\n` 连接；
 *  - 若最后一条非 `planDoc` 正文之后出现过 `thinking / tool_call / permission / ask_user / plan / user`，
 *    标记 `sawDivider = true`，确保紧随其后的下一条 `text.delta` 自动补段分隔；
 *  - 收集本回合所有已出现 `toolCallId`，防止后续同 id 刷新误切段。
 */
export function buildTurnStreamBaseline(messages: readonly UnifiedMessage[]): TurnStreamBaseline | null {
  const open = findOpenTurnSlice(messages);
  if (!open) return null;
  const textParts: string[] = [];
  const toolIds = new Set<string>();
  let lastTextIdx = -1;
  let lastMessageId: string | undefined;
  let sawDividerAfterLastText = false;

  for (let i = 0; i < open.slice.length; i += 1) {
    const m = open.slice[i]!;
    if (m.kind === 'tool_call') {
      if (m.toolCallId) toolIds.add(m.toolCallId);
      if (lastTextIdx >= 0) sawDividerAfterLastText = true;
    } else if (
      m.kind === 'thinking' ||
      m.kind === 'permission' ||
      m.kind === 'ask_user' ||
      m.kind === 'plan' ||
      m.kind === 'user'
    ) {
      if (lastTextIdx >= 0) sawDividerAfterLastText = true;
    } else if (m.kind === 'text' && !m.planDoc && m.text.length > 0) {
      textParts.push(m.text);
      lastTextIdx = i;
      lastMessageId = m.messageId;
      sawDividerAfterLastText = false;
    }
  }

  if (textParts.length === 0) return null;
  const text = textParts.join('\n\n');
  if (text.length > MAX_STREAM_ACCUMULATED_CHARS) return null;
  return {
    turnId: open.turnId,
    text,
    sawDivider: sawDividerAfterLastText,
    toolIds,
    ...(lastMessageId ? { lastMessageId } : {}),
  };
}

/**
 * 从已按 `forkSeedCount` 切片的 `SessionManager.getMessages()` 重建当前未结束回合尾部正在流式的思考基线。
 * 仅当活跃回合末尾最后一条回合内消息就是 `streaming === true` 的 `thinking` 块时返回快照。
 */
export function buildTurnThinkingBaseline(
  messages: readonly UnifiedMessage[],
): (RemoteStreamSnapshot & { lastMessageId?: string }) | null {
  const open = findOpenTurnSlice(messages);
  if (!open || open.slice.length === 0) return null;
  const tail = open.slice[open.slice.length - 1]!;
  if (tail.kind !== 'thinking' || !tail.streaming || !tail.text) return null;
  if (tail.text.length > MAX_STREAM_ACCUMULATED_CHARS) return null;
  return {
    turnId: open.turnId,
    text: tail.text,
    messageId: tail.id,
    ...(tail.messageId ? { lastMessageId: tail.messageId } : {}),
  };
}
