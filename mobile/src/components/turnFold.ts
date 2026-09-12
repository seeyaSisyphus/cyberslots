/**
 * turnFold — 回合流构建与「Worked for」折叠（桌面 MessageList buildStream /
 * foldFinishedTurns 的手机端同构移植，纯函数无依赖）。
 *
 * buildStream（桌面同款规则）：
 *  - 跳过：空 plan、已定稿空 text、已作答 permission、todo 工具行；
 *  - read/search/fetch → explore 组；execute → shell 组；其余工具独立渲染；
 *  - 同类组相邻合并；紧邻组前的 thinking 回拉并入组头（Thought 行开头）；
 *    工具间隙的思考并入所在组尾（不切断分组）。
 *
 * foldFinishedTurns：回合级二次折叠 —— 只对已有 turn_end 的回合生效：
 * 过程块归入一个「Worked for Xm Xs」可展开行；trailing text（最终结论）、
 * plan 文档卡、error/system/user 气泡保持可见。进行中回合永不折叠。
 */

import type { RemoteMessage } from '../rpc/protocol';

export type ThinkingMsg = Extract<RemoteMessage, { kind: 'thinking' }>;
export type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;
export type GroupEntry = ThinkingMsg | ToolCallMsg;

export interface ToolGroupItem {
  type: 'tools';
  id: string;
  gkind: 'explore' | 'shell';
  entries: GroupEntry[];
}

export type StreamItem =
  | { type: 'msg'; msg: RemoteMessage }
  | ToolGroupItem;

export type RenderItem =
  | StreamItem
  | { type: 'worked'; key: string; durationMs?: number; items: StreamItem[] };

const EXPLORE_KINDS = new Set(['read', 'search', 'fetch']);

/** 该工具调用归属哪类可折叠组（null = 不入组，单独渲染）。 */
function groupKindOf(m: ToolCallMsg): 'explore' | 'shell' | null {
  if (EXPLORE_KINDS.has(m.toolKind)) return 'explore';
  if (m.toolKind === 'execute') return 'shell';
  return null;
}

/** 判断文本是否只由 Markdown 围栏碎片组成（裸 ``` / ~~~ 行）。
 *  这类文本通常是引擎在工具调用之间吐出的噪音，不是真实代码块。 */
export function isFenceOnlyText(text: string): boolean {
  const nonEmpty = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every((line) => /^(`{3,}|~{3,})/.test(line));
}

export function buildStream(messages: RemoteMessage[]): StreamItem[] {
  const items: StreamItem[] = [];
  for (const m of messages) {
    // 空计划不渲染；已定稿的空 text 段跳过（流式中的保留——正在往里写）；
    // 已作答的授权/提问不留痕；todo 工具行不渲染（内容已由 To-dos 卡呈现）。
    if (m.kind === 'plan' && (m.entries.length === 0 || m.sessionLevel === true || m.turnId === 0)) continue;
    if (m.kind === 'text' && !m.streaming && !m.planDoc && !m.text.trim()) continue;
      // 裸 ``` / ~~~ 围栏碎片：不是真实代码块，也会切断工具分组。
      if (m.kind === 'text' && !m.planDoc && isFenceOnlyText(m.text)) continue;
    if (m.kind === 'permission' && m.answeredOptionId !== undefined) continue;
    if (m.kind === 'tool_call' && (m.toolName ?? '').toLowerCase().includes('todo')) continue;
    if (m.kind === 'tool_call') {
      const gk = groupKindOf(m);
      if (gk) {
        const last = items[items.length - 1];
        if (last && last.type === 'tools' && last.gkind === gk) {
          last.entries.push(m);
          continue;
        }
        // 紧邻的前一段思考回拉并入新组（qoder：组可以 Thought 行开头）。
        if (last && last.type === 'msg' && last.msg.kind === 'thinking') {
          items[items.length - 1] = { type: 'tools', id: `tools-${m.id}`, gkind: gk, entries: [last.msg, m] };
          continue;
        }
        items.push({ type: 'tools', id: `tools-${m.id}`, gkind: gk, entries: [m] });
        continue;
      }
    }
    // 工具间隙的思考不切断分组 — 作为组内 Thought 行继续收集。
    if (m.kind === 'thinking') {
      const last = items[items.length - 1];
      if (last && last.type === 'tools') {
        last.entries.push(m);
        continue;
      }
    }
    items.push({ type: 'msg', msg: m });
  }
  return items;
}

/** 过程块判定（思考 / 独立工具 / 工具组）— trailing text 分界用。 */
const isProcessItem = (it: StreamItem): boolean =>
  it.type === 'tools' || (it.type === 'msg' && isProcessMsg(it.msg));

const isProcessMsg = (m: RemoteMessage): m is ThinkingMsg | ToolCallMsg =>
  m.kind === 'thinking' || m.kind === 'tool_call';

const itemHead = (it: StreamItem): RemoteMessage =>
  it.type === 'msg' ? it.msg : it.entries[0]!;

export function foldFinishedTurns(items: StreamItem[], messages: RemoteMessage[]): RenderItem[] {
  // 回合「代」划分：turnId 被 turn_end 封闭后再出现的同号消息属新一代
  // （引擎切换/重启后 turnId 重计的存量数据兜底）；折叠以代为单位，
  // 进行中的代（其后无 turn_end）永不折叠。
  const genOf = new Map<string, number>();
  const turnEnds = new Map<string, { durationMs?: number; createdAt: number }>();
  const nextGen = new Map<number, number>();
  for (const m of messages) {
    const gen = nextGen.get(m.turnId) ?? 0;
    genOf.set(m.id, gen);
    if (m.kind === 'turn_end') {
      turnEnds.set(`${m.turnId}#${gen}`, { durationMs: m.durationMs, createdAt: m.createdAt });
      nextGen.set(m.turnId, gen + 1);
    }
  }
  if (turnEnds.size === 0) return items;

  const itemGenKey = (it: StreamItem): string => {
    const head = itemHead(it);
    return `${head.turnId}#${genOf.get(head.id) ?? 0}`;
  };

  // 各回合最后一个过程块 / 最后一个 text 段的位置 — 判定是否存在真正的
  // trailing text（最终结论）：仅当最后 text 段在最后过程块之后，中间的
  // text 才是「过程陈述」可折叠；整段只有一个 text 时它就是结论，必须可见
  //（防「Worked for 下面只剩 token 统计、正文全被吞」的过度折叠）。
  const lastProcessIdx = new Map<string, number>();
  items.forEach((it, i) => {
    if (isProcessItem(it)) lastProcessIdx.set(itemGenKey(it), i);
  });
  const lastTextIdx = new Map<string, number>();
  items.forEach((it, i) => {
    if (it.type === 'msg' && it.msg.kind === 'text' && !it.msg.planDoc) lastTextIdx.set(itemGenKey(it), i);
  });

  const collapsed = (it: StreamItem, i: number): boolean => {
    const key = itemGenKey(it);
    if (!turnEnds.has(key)) return false; // 进行中回合一律走现状
    if (it.type === 'tools') {
      // 组内有仍在跑的工具 → 整组不折叠，保住实时进度
      return !it.entries.some((e) => e.kind === 'tool_call' && (e.status === 'in_progress' || e.status === 'pending'));
    }
    const m = it.msg;
    if (m.kind === 'tool_call' && (m.status === 'in_progress' || m.status === 'pending')) return false;
    if (m.kind === 'thinking' || m.kind === 'tool_call') return true;
    if (m.kind === 'text' && !m.planDoc) {
      const hasTrailing = (lastTextIdx.get(key) ?? -1) > (lastProcessIdx.get(key) ?? -1);
      return hasTrailing && i < (lastProcessIdx.get(key) ?? -1);
    }
    return false; // user / plan / turn_end / system / error … 均 pinned
  };

  const rendered: RenderItem[] = [];
  const workedByTurn = new Map<string, Extract<RenderItem, { type: 'worked' }>>();
  items.forEach((it, i) => {
    if (!collapsed(it, i)) {
      rendered.push(it);
      return;
    }
    const key = itemGenKey(it);
    let w = workedByTurn.get(key);
    if (!w) {
      const end = turnEnds.get(key)!;
      // 缺 durationMs 的历史数据退回「首个过程块 → turn_end」时间跨度
      const start = itemHead(it).createdAt;
      const fallback = end.createdAt > start ? end.createdAt - start : undefined;
      w = { type: 'worked', key, durationMs: end.durationMs ?? fallback, items: [] };
      workedByTurn.set(key, w);
      rendered.push(w);
    }
    w.items.push(it);
  });
  return rendered;
}

// ------------------------------------------------------------- 流式回显对齐

/** 对齐结果：base = 应渲染的消息列表（已落盘消息，续写段已原位并入），
 *  live = 追加到列表尾的流式新段（null = 无）。 */
export interface StreamEchoMerge {
  base: RemoteMessage[];
  live: RemoteMessage | null;
}

type TextMsg = Extract<RemoteMessage, { kind: 'text' }>;

const liveBubble = (turnId: number, text: string, createdAt: number): TextMsg => ({
  kind: 'text',
  id: `stream-${turnId}`,
  turnId,
  text,
  streaming: true,
  createdAt,
});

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

/** 流尾是否有可见进行态（同桌面 hasVisibleActivity）：有则 Working… 指示器
 *  静默，避免同词重复。倒扫遇 turn_end 封闭该回合；user 气泡即止。 */
export function hasVisibleActivity(messages: RemoteMessage[]): boolean {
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

// ---------------------------------------------------------------- 格式化

/** 秒值人性化：一位小数精度，整秒去 .0（7 / 7.5 / 12.6）—— 同桌面 fmtSeconds。 */
export function fmtSeconds(s: number): string {
  const v = Math.round(s * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

/** 活动窗计时：一位小数秒 / 1m 2s —— 同桌面 fmtElapsed。 */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${fmtSeconds(s)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

/** 统计行用时表款：1m 05s 补零稳宽 —— 同桌面 fmtDuration。 */
export function fmtDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${fmtSeconds(s)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

/** token 数缩写（12.3K / 120K）—— 同桌面 fmtK。 */
export function fmtK(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

/** 桌面 TOOL_VERBS 原表：按 toolName 正则映射英文过去式动词。 */
const TOOL_VERBS: Array<[RegExp, string]> = [
  [/grep/, 'Grepped'],
  [/glob/, 'Globbed'],
  [/read/, 'Read'],
  [/list|^ls$/, 'Listed'],
  [/web_search/, 'Searched web'],
  [/search/, 'Searched'],
  [/fetch/, 'Fetched'],
  [/todo|plan/, 'Planned'],
  [/task|agent/, 'Delegated'],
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

/** 桌面 toolLabel 同构：动词位 + 对象位（文件类提取纯文件名，防止全路径撑爆排版）。 */
export function toolLabel(m: ToolCallMsg): { verb: string; object?: string } {
  const name = (m.toolName ?? '').toLowerCase();
  const rawTarget = m.locations?.[0] ?? m.diff?.path ?? m.title.replace(/^(?:edit|write|patch|modify|read)\s+/i, '').trim();
  const cleanFile = rawTarget.split(/[\\/]/).pop() || rawTarget;

  for (const [re, verb] of TOOL_VERBS) {
    if (name && re.test(name)) return { verb, object: cleanFile };
  }
  switch (m.toolKind) {
    case 'read':
      return { verb: 'Read', object: cleanFile };
    case 'edit':
      return { verb: 'Edited', object: cleanFile };
    case 'write':
      return { verb: 'Wrote', object: cleanFile };
    case 'search':
      return { verb: 'Searched', object: m.title };
    case 'fetch':
      return { verb: 'Fetched', object: m.title };
    default: {
      const verbMatch = m.title.match(/^(\w+)\s+(.+)$/);
      if (verbMatch && verbMatch[2] && (verbMatch[2].includes('/') || verbMatch[2].includes('\\'))) {
        const obj = verbMatch[2].split(/[\\/]/).pop() || verbMatch[2];
        return { verb: verbMatch[1]!, object: obj };
      }
      return { verb: m.title };
    }
  }
}
