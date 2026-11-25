/**
 * turnFold（手机端专有部分）— 只保留端内独有的流式回显对齐（mergeStreamEcho）与
 * 思考收尾（endStaleThinking）；buildStream / foldFinishedTurns / hasVisibleActivity /
 * toolLabel 的唯一真源在 @shared/turnFold（消费方直连，端内不再中转）。
 * hasVisibleActivity 的纯逻辑已收敛到共享真源 `@shared/turnFold`（双端唯一实现，
 * 由 scripts/check-reuse.mjs R1 守门）。本文件只保留手机端传输层特有的逻辑：
 *
 * - mergeStreamEcho：stream 通道累积文本与落盘消息的段序前缀对齐 + live 气泡，
 *   桌面无对应实现（桌面走流式事件直写 store，不消费整回合累积文本）；
 * - endStaleThinking：思考卡收尾（桌面 foldMessage 同契约，但触发点在手机端
 *   节流 refetch 与实时 stream 的时序差上）。
 *
 * 消费方请直接 import 纯函数与类型 from '@shared/turnFold'；本文件不做任何中转。
 */

import type { RemoteMessage } from '../rpc/protocol';

// ------------------------------------------------------------- 流式回显对齐

/** 对齐结果：base = 应渲染的消息列表（已落盘消息，续写段已原位并入），
 *  live = 追加到列表尾的流式新段（null = 无）。 */
export interface StreamEchoMerge {
  base: RemoteMessage[];
  live: RemoteMessage | null;
}

type TextMsg = Extract<RemoteMessage, { kind: 'text' }>;
type ThinkingMsg = Extract<RemoteMessage, { kind: 'thinking' }>;

const liveBubble = (turnId: number, text: string, createdAt: number): TextMsg => ({
  kind: 'text',
  id: `stream-${turnId}`,
  turnId,
  text,
  streaming: true,
  createdAt,
});

export interface ThinkingEchoMerge {
  base: RemoteMessage[];
  liveThinking: RemoteMessage | null;
}

const liveThinkingBubble = (turnId: number, text: string, createdAt: number, messageId?: string): ThinkingMsg => ({
  kind: 'thinking',
  id: messageId || `thinking-stream-${turnId}`,
  turnId,
  text,
  streaming: true,
  createdAt,
});

/**
 * 实时思考流对齐（与 mergeStreamEcho 同构）：
 * - 若活跃回合尾部已有 `streaming: true` 的思考块，且实时思考文本领先于落盘快照，
 *   原位扩展该消息正文（保持稳定 message id，不丢失用户已展开的思考阅读态）；
 * - 若尚未落盘当前思考段且思考未结束，经 `liveThinking` 单独返回（由调用方置于乐观
 *   `pending` 提问之后、`liveText` 之前，避免思考行跑到刚发出的问题上方）；
 * - 若更早位置已有该思考段的落盘记录且其后已出现工具/正文，坚决不重复合成幽灵思考块。
 */
export function mergeThinkingEcho(
  messages: RemoteMessage[],
  thinking: { turnId: number; text: string; ended?: boolean; messageId?: string } | null,
  liveCreatedAt: number,
): ThinkingEchoMerge {
  if (!thinking || !thinking.text.trim()) return { base: messages, liveThinking: null };
  const { turnId, text, ended, messageId } = thinking;
  if (messages.some((m) => (m.kind === 'turn_end' && m.turnId === turnId) || m.turnId > turnId)) {
    return { base: messages, liveThinking: null };
  }

  // 定位本回合尾部边界：最后一条非 thinking 消息之后才属于当前活跃思考段。
  let lastNonThinkingIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.turnId !== turnId) continue;
    if (m.kind !== 'thinking') {
      lastNonThinkingIdx = i;
      break;
    }
  }

  let trailingThinking: { msg: ThinkingMsg; idx: number } | null = null;
  for (let i = messages.length - 1; i > lastNonThinkingIdx; i -= 1) {
    const m = messages[i]!;
    if (m.turnId === turnId && m.kind === 'thinking') {
      trailingThinking = { msg: m, idx: i };
      break;
    }
  }

  if (trailingThinking) {
    const { msg, idx } = trailingThinking;
    if (!msg.streaming) return { base: messages, liveThinking: null };
    if (text.length > msg.text.length && (msg.text.length === 0 || text.startsWith(msg.text))) {
      return { base: spliceAt(messages, idx, { ...msg, text, streaming: true }), liveThinking: null };
    }
    return { base: messages, liveThinking: null };
  }

  if (ended) return { base: messages, liveThinking: null };
  // 若按权威 messageId 或前缀/包含关系已能在更早位置定位到同段思考（其后已有工具/正文），绝不重复合成。
  if (
    messages.some(
      (m) =>
        m.turnId === turnId &&
        m.kind === 'thinking' &&
        ((messageId && m.id === messageId) ||
          (m.text.length > 0 && (m.text.startsWith(text) || text.startsWith(m.text)))),
    )
  ) {
    return { base: messages, liveThinking: null };
  }
  return { base: messages, liveThinking: liveThinkingBubble(turnId, text, liveCreatedAt, messageId) };
}

/**
 * 流式回显对齐（手机端段序修复）：stream 通道给的是整回合正文累积（段间
 * \n\n 分隔，remoteService noteStreamDivider 落的段边界），而落盘消息里本
 * 回合 text 段与工具行时序交错。把累积文本按已落盘段做前缀对齐：
 * - 已落盘段原位保留 —— 文字/工具交错不串位（工具组不再被顶到正文上方）；
 * - 剩余尾部以段分隔（\n\n）开头 = 新段 → 作为 live 流式气泡追加列表尾；
 * - 紧接最后一段（无分隔）= 该段续写 → 原位并入最后已落盘段（气泡不重、段不裂；
 *   落盘快照滞后于流式冲刷时最后一段常是截断前缀，此分支兜住）；
 * - 前缀对齐中断（分叉：后台跳块/重连丢 chunk、尾窗截断、turnId 重计、碎段
 *   合并等都会让累积文本不再是落盘段的前缀）——落盘消息才是权威且时序正确的，
 *   绝不整体隐藏置底（旧行为会把整回合正文挪到后续工具/思考之下）。改为从尾部
 *   定位最后落盘段，只把它之后的内容接出：\n\n 开头 = 比全部落盘都新的新段 →
 *   置底气泡；否则 = 末段续写 → 原位并入；连末段都定位不到（含段内子串误命中，
 *   有段边界守卫）→ live=null 静默等 refetch 收口（秒级），不重影不乱序。
 * 同一次对齐顺带做「思考收尾」：实时正文一旦超出快照覆盖范围，就是桌面
 * foldMessage 的「新正文段开启 = 上一段流式内容收尾」时刻，快照里仍在流式的
 * 思考就地收尾成 Thought for Xs（详见 endStaleThinking）。
 * stream 为 null（未在流式 / 消息未加载完）时原样返回。
 */
export function mergeStreamEcho(
  messages: RemoteMessage[],
  stream: { turnId: number; text: string } | null,
  liveCreatedAt: number,
): StreamEchoMerge {
  if (!stream || !stream.text.trim()) return { base: messages, live: null };
  // 已有更新回合落盘时，拒绝把陈旧旧回合的流缓冲拼到列表尾。
  if (messages.some((m) => m.turnId > stream.turnId)) return { base: messages, live: null };
  const live = stream.text;
  // 段带下标：思考收尾要用「实时正文覆盖到哪一条」判定新旧（见 endStaleThinking）。
  const segs: Array<{ msg: TextMsg; idx: number }> = [];
  messages.forEach((m, idx) => {
    if (m.kind === 'text' && m.turnId === stream.turnId && !!m.text.trim()) segs.push({ msg: m, idx });
  });
  let pos = 0;
  let lastMatched: { msg: TextMsg; idx: number } | null = null;
  for (const seg of segs) {
    const start = live.startsWith('\n\n', pos) ? pos + 2 : pos;
    if (!live.startsWith(seg.msg.text, start)) break;
    pos = start + seg.msg.text.length;
    lastMatched = seg;
  }

  if (segs.length > 0 && lastMatched !== segs[segs.length - 1]) {
    // 分叉兜底：见头部注释。lastIndexOf 倒扫 + 段边界守卫（q=0 或前面是 \n\n），
    // 防「末段文本是正文/代码块子串」的误命中；q<pos 的命中落在已对齐前缀里，
    // 属重复段内容，同样拒收。
    const lastSeg = segs[segs.length - 1]!;
    let q = live.lastIndexOf(lastSeg.msg.text);
    while (q >= 0 && !(q >= pos && (q === 0 || live.startsWith('\n\n', q - 2)))) {
      q = q > 0 ? live.lastIndexOf(lastSeg.msg.text, q - 1) : -1;
    }
    if (q < 0) return { base: messages, live: null };
    const rest = live.slice(q + lastSeg.msg.text.length);
    if (!rest.trim()) return { base: messages, live: null };
    if (!rest.startsWith('\n\n')) {
      // 末段续写（落盘是截断前缀）→ 原位并入末段。
      const merged: TextMsg = { ...lastSeg.msg, text: live.slice(q), streaming: true };
      return { base: endStaleThinking(spliceAt(messages, lastSeg.idx, merged), lastSeg.idx), live: null };
    }
    // 末段之后的新段：比所有落盘消息都新，列表尾即正确位置。
    return { base: endStaleThinking(messages, messages.length), live: liveBubble(stream.turnId, rest.slice(2), liveCreatedAt) };
  }

  const tail = live.slice(pos);
  if (tail.trim()) {
    if (lastMatched && !tail.startsWith('\n\n')) {
      // 续写：并入最后已对齐段，原位增长（不新增气泡、段不裂）。
      const merged: TextMsg = { ...lastMatched.msg, text: live.slice(pos - lastMatched.msg.text.length), streaming: true };
      return { base: endStaleThinking(spliceAt(messages, lastMatched.idx, merged), lastMatched.idx), live: null };
    }
    // 新段（段分隔开头 / 尚无任何落盘正文段）：剥掉段分隔后作流式气泡。
    return {
      base: endStaleThinking(messages, messages.length),
      live: liveBubble(stream.turnId, tail.startsWith('\n\n') ? tail.slice(2) : tail, liveCreatedAt),
    };
  }
  return { base: messages, live: null };
}

/** 原位替换第 idx 条（其余元素引用不变 → 下游 memo 可跳过）。 */
function spliceAt(messages: RemoteMessage[], idx: number, replaced: RemoteMessage): RemoteMessage[] {
  const next = messages.slice();
  next[idx] = replaced;
  return next;
}

/**
 * 思考收尾（桌面 foldMessage 同一契约：新正文段开启 = 上一段流式内容收尾）。
 *
 * 手机端思考卡的 streaming 只能来自落盘快照：思考流本身不走实时通道，靠节流
 * invalidate → refetch 拉取（最长滞后数秒），而正文有实时 stream 通道 —— 于是
 * 出现「思考早已结束、正文都写出几个字了，思考行还挂着 Thinking 流光，直到下一次
 * refetch 才翻成 Thought for Xs」的系统性滞后。这里把实时正文当权威证据：一旦它
 * 超出快照覆盖范围（upTo = 快照里最后一条被实时正文覆盖的消息下标），它之前的
 * 流式思考就地收尾。时长按墙钟估算（now - createdAt，与 ThinkingBlock 流式走表
 * 同口径），随后到达的 refetch 落盘值（引擎权威 durationMs）会直接覆盖。
 *
 * upTo 用下标而非「一刀切全列表」：同回合后段思考（正文 → 工具 → 思考2）出现在
 * 正文之后，实时正文位于它之前，不得误收尾。该形态下实时正文恰与落盘正文全等
 * （无可对齐的尾巴），根本不会进到收尾调用点。
 */
function endStaleThinking(messages: RemoteMessage[], upTo: number): RemoteMessage[] {
  let changed = false;
  const next = messages.map((m, i) => {
    if (i >= upTo || m.kind !== 'thinking' || !m.streaming) return m;
    changed = true;
    return { ...m, streaming: false, durationMs: m.durationMs ?? Math.max(0, Date.now() - m.createdAt) };
  });
  return changed ? next : messages;
}
