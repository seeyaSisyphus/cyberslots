/**
 * streamBuffer — 手机端 `session.stream` / `session.thinking` 单调合并与基线自愈纯函数。
 *
 * 解决三类根因问题：
 *  1. 中途进入会话/赛马泳道或后台恢复时，客户端错过了回合前半段增量，若直接拼接新到
 *     增量会导致 `mergeStreamEcho` 前缀失配（整回合冻结到 `turnEnded`）；
 *  2. 并发拉取的活跃流快照与实时增量推送交错到达时，无 `offset` 校验会产生重复文字，
 *     而周期 refetch 若抬高 `floor` 又会让 `useDripText` 整块跳变；
 *  3. 思考段被工具/审批打断时需凭显式 `ended: true` 或消息快照对账立即收尾，防止在
 *     工具行下方合成幽灵思考块。
 */
import type { RemoteMessage, RemoteStreamSnapshot } from '../rpc/protocol';

export interface StreamBufferEntry {
  turnId: number;
  text: string;
  ended?: boolean;
  /** 快照种子已覆盖的前缀长度：供 useDripText 跳过历史前缀，从新字立刻起打。 */
  floor?: number;
  /** 缺口等待态：暂存空洞之后新到的连续尾巴，待快照补齐前缀后拼接。 */
  pendingOffset?: number;
  pendingTail?: string;
  /** 同回合分段序号（思考流收到 `reset: true` 时递增，驱动重算思考走表起点）。 */
  segSeq?: number;
  /** 思考段在主进程落盘消息中的权威 id（复用同 id 避免 refetch 替换导致展开态折叠）。 */
  messageId?: string;
}

export interface StreamChunkInput {
  turnId: number;
  append: string;
  offset?: number;
  reset?: boolean;
  ended?: boolean;
  messageId?: string;
}

export interface SeedStreamOptions {
  /** 显式要求把 floor 抬到快照长度（用于回前台/首次订阅等需要立刻越过已落盘前缀的场景）。 */
  snapFloor?: boolean;
}

export function applyStreamChunk(
  cur: StreamBufferEntry | undefined,
  chunk: StreamChunkInput,
): { next: StreamBufferEntry; needResync: boolean } {
  const { turnId, append, offset, reset, ended, messageId } = chunk;
  const fresh = !cur || cur.turnId !== turnId || reset === true;

  if (fresh) {
    const segSeq = cur && cur.turnId === turnId && reset === true ? (cur.segSeq ?? 0) + 1 : 0;
    const meta = {
      ...(segSeq ? { segSeq } : {}),
      ...(messageId ? { messageId } : {}),
    };
    if (ended === true && !append) {
      return { next: { turnId, text: '', ended: true, ...meta }, needResync: false };
    }
    if (typeof offset === 'number' && offset > 0) {
      if (ended === true) {
        return { next: { turnId, text: '', ended: true, ...meta }, needResync: false };
      }
      return {
        next: { turnId, text: '', pendingOffset: offset, pendingTail: append, ...meta },
        needResync: true,
      };
    }
    return {
      next: { turnId, text: append, ...(ended ? { ended: true } : {}), ...meta },
      needResync: false,
    };
  }

  // 同回合已收口（ended=true）且非新段 reset：拒绝迟到增量复活流式态。
  if (cur.ended) {
    return { next: cur, needResync: false };
  }

  const nextMsgId = messageId ?? cur.messageId;
  const keepMeta = {
    ...(cur.segSeq ? { segSeq: cur.segSeq } : {}),
    ...(nextMsgId ? { messageId: nextMsgId } : {}),
    ...(cur.floor ? { floor: cur.floor } : {}),
  };

  // 空尾收口信号（如工具启动前 closeThinkingSegment 补发的 ended=true 空帧）
  if (ended === true && !append) {
    return {
      next: {
        turnId,
        text: cur.text,
        ended: true,
        ...keepMeta,
      },
      needResync: false,
    };
  }

  // 旧桌面（无 offset 字段）：沿用既有同回合追加语义。
  if (typeof offset !== 'number') {
    return {
      next: {
        turnId,
        text: cur.text + append,
        ...(ended ? { ended: true } : {}),
        ...keepMeta,
      },
      needResync: false,
    };
  }

  // 正在等快照补齐前缀空洞：优先把后续连续增量接在 pendingTail 后，快照一到即完整缝合。
  if (cur.pendingOffset !== undefined) {
    const tail = cur.pendingTail ?? '';
    const tailEnd = cur.pendingOffset + tail.length;
    if (offset <= cur.text.length) {
      const end = offset + append.length;
      if (end <= cur.text.length) {
        return ended ? { next: { ...cur, ended: true, ...(nextMsgId ? { messageId: nextMsgId } : {}) }, needResync: false } : { next: cur, needResync: false };
      }
      const nextText = cur.text + append.slice(cur.text.length - offset);
      if (nextText.length >= cur.pendingOffset) {
        const merged = nextText.length >= tailEnd ? nextText : nextText.slice(0, cur.pendingOffset) + tail;
        return {
          next: { turnId, text: merged, ...(ended ? { ended: true } : {}), ...keepMeta },
          needResync: false,
        };
      }
      return {
        next: { ...cur, text: nextText, ...(ended ? { ended: true } : {}), ...(nextMsgId ? { messageId: nextMsgId } : {}) },
        needResync: false,
      };
    }
    if (offset >= cur.pendingOffset && offset <= tailEnd) {
      const end = offset + append.length;
      const nextTail = end > tailEnd ? tail + append.slice(tailEnd - offset) : tail;
      return {
        next: { ...cur, pendingTail: nextTail, ...(ended ? { ended: true } : {}), ...(nextMsgId ? { messageId: nextMsgId } : {}) },
        needResync: false,
      };
    }
    if (ended) {
      return { next: { turnId, text: cur.text, ended: true, ...keepMeta }, needResync: false };
    }
    return {
      next: { ...cur, pendingOffset: offset, pendingTail: append, ...(nextMsgId ? { messageId: nextMsgId } : {}) },
      needResync: true,
    };
  }

  // 正常连续或重叠（如快照已先带回本段，随后冲刷帧才到）
  if (offset <= cur.text.length) {
    const end = offset + append.length;
    if (end <= cur.text.length) {
      if (ended || (nextMsgId && nextMsgId !== cur.messageId)) {
        return {
          next: { ...cur, ...(ended ? { ended: true } : {}), ...(nextMsgId ? { messageId: nextMsgId } : {}) },
          needResync: false,
        };
      }
      return { next: cur, needResync: false };
    }
    const delta = append.slice(cur.text.length - offset);
    return {
      next: {
        turnId,
        text: cur.text + delta,
        ...(ended ? { ended: true } : {}),
        ...keepMeta,
      },
      needResync: false,
    };
  }

  // offset > cur.text.length：中间缺块（如切后台丢帧），记下尾巴并请求快照自愈。
  if (ended) {
    return { next: { turnId, text: cur.text, ended: true, ...keepMeta }, needResync: false };
  }
  return {
    next: {
      turnId,
      text: cur.text,
      ...keepMeta,
      pendingOffset: offset,
      pendingTail: append,
    },
    needResync: true,
  };
}

/**
 * 将 RPC 拉回的活跃回合快照单调合入本地流缓冲：
 *  - 冷启动 / 新回合 / 缺口缝合 / 分叉修复：设置 `floor = snap.text.length` 跳过历史前缀；
 *  - 同回合常规追赶（无缺口且 `snap.text` 以 `cur.text` 为前缀）：推进 `text` 但**不抬高 `floor`**，
 *    避免周期性 `refetch`（invalidate / 8s 兜底轮询）把正在匀速释放的 `useDripText` 整块拉跳。
 */
export function seedStreamEntry(
  cur: StreamBufferEntry | undefined,
  snap: RemoteStreamSnapshot | undefined,
  opts: SeedStreamOptions = {},
): StreamBufferEntry | undefined {
  if (!snap || !snap.text) return cur;
  if (cur && cur.turnId > snap.turnId) return cur;
  if (cur && cur.turnId === snap.turnId && cur.ended) return cur;

  const msgId = snap.messageId ?? cur?.messageId;
  const keepSeg = cur && cur.turnId === snap.turnId && cur.segSeq ? { segSeq: cur.segSeq } : {};
  const meta = { ...keepSeg, ...(msgId ? { messageId: msgId } : {}) };

  if (!cur || cur.turnId < snap.turnId) {
    return { turnId: snap.turnId, text: snap.text, floor: snap.text.length, ...(snap.messageId ? { messageId: snap.messageId } : {}) };
  }

  // 同回合且存在待缝合的尾部空洞
  if (cur.pendingOffset !== undefined && cur.pendingTail !== undefined) {
    const tailEnd = cur.pendingOffset + cur.pendingTail.length;
    if (snap.text.length >= tailEnd) {
      return { turnId: snap.turnId, text: snap.text, floor: snap.text.length, ...meta };
    }
    if (snap.text.length >= cur.pendingOffset) {
      const stitched = snap.text.slice(0, cur.pendingOffset) + cur.pendingTail;
      return { turnId: snap.turnId, text: stitched, floor: snap.text.length, ...meta };
    }
    if (snap.text.length > cur.text.length) {
      return {
        ...cur,
        text: snap.text,
        floor: Math.max(cur.floor ?? 0, snap.text.length),
        ...(msgId ? { messageId: msgId } : {}),
      };
    }
    return cur;
  }

  // 本地已领先或等长且同源前缀：保持 text 不回退（必要时仅补齐权威 messageId）
  if (cur.text.startsWith(snap.text)) {
    if (msgId && msgId !== cur.messageId) return { ...cur, messageId: msgId };
    return cur;
  }

  // 同回合常规快照领先（无缺口）：平滑推进目标文本但不强行拉高 floor（防周期 refetch 跳字）
  if (snap.text.startsWith(cur.text) && snap.text.length > cur.text.length) {
    const nextFloor = opts.snapFloor ? Math.max(cur.floor ?? 0, snap.text.length) : cur.floor;
    return {
      turnId: snap.turnId,
      text: snap.text,
      ...(nextFloor ? { floor: nextFloor } : {}),
      ...meta,
    };
  }

  // 前缀分叉（如老桌面缺块后拿回完整快照）：以更完整的权威快照修复
  if (snap.text.length >= cur.text.length) {
    return { turnId: snap.turnId, text: snap.text, floor: snap.text.length, ...meta };
  }

  return cur;
}

/**
 * 当尾窗快照明确不含活跃 `thinking` 时，按已落盘消息对账收口陈旧的 `thinkingBySession`：
 * 若该回合已结束或最后一条回合消息已不是流式思考（如已进入工具/正文/已收尾思考），标记 `ended: true`。
 */
export function reconcileThinkingEndedWithItems(
  cur: StreamBufferEntry | undefined,
  items: readonly RemoteMessage[],
): StreamBufferEntry | undefined {
  if (!cur || cur.ended) return cur;
  let lastForTurn: RemoteMessage | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const m = items[i]!;
    if (m.turnId > cur.turnId) return { ...cur, ended: true };
    if (m.turnId === cur.turnId) {
      lastForTurn = m;
      break;
    }
  }
  if (!lastForTurn) return cur;
  if (lastForTurn.kind === 'thinking' && lastForTurn.streaming) return cur;
  if (lastForTurn.kind === 'user') return cur;
  return { ...cur, ended: true };
}
