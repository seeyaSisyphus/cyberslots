/**
 * messageOps — 消息列表「全量覆写 → 增量日志」重构的地基件（纯函数，零平台依赖）。
 *
 * 背景：消息列表落盘此前每次改动全量覆写整份 JSON（大会话达 18MB 量级）。
 * 重构后主进程把每次折叠产生的变更推导为一串 ops 追加到 journal（JSONL），
 * 崩溃后按 ops 全序重放即可恢复现场。本模块提供这对互逆原语：
 *
 *  - diffMessages(prev, next)：由「旧数组 → 新数组」推导最小变更 ops；
 *  - applyOps(messages, ops)：把 ops 应用到一份数组上（不改入参，返新数组）。
 *
 * 核心不变量（随机往返测试锚定）：applyOps(prev, diffMessages(prev, next))
 * 必须与 next 逐条同引用且顺序一致 —— journal 重放与直接落盘必须等价，
 * 否则崩溃恢复后的内存态与落盘态会出现不可察觉的漂移。
 *
 * 防重排红线：消息 id 的顺序是会话事实（对话时序），diff 只允许表达
 * 「插入 / 删除 / 原位替换」三类变更；一旦发现既有 id 的相对顺序在 next 中
 * 被颠倒（说明上游折叠逻辑出 bug，而不是真实用户意图），直接抛错巨响失败 ——
 * 宁可让调用方当场炸出来，也不产出一串重放后悄悄错序的 ops。
 *
 * 边界：本文件只依赖 ./types 的类型，不触 node / react / electron / DOM。
 */

import type { UnifiedMessage } from './types';
import { applyToolCallPatch, diffToolCall, type ToolCallPatch } from './messageToolPatch';

export type { ToolCallPatch, ToolProgressPatch, ToolTranscriptAppend } from './messageToolPatch';

/**
 * 一条消息列表变更操作。
 *
 *  - put：插入或原位替换。id 不存在 = 插入到 afterId 之后（afterId=null 插头部）；
 *    id 已存在 = 原位替换（afterId 无意义，diff 侧恒置 null）。
 *  - appendText：纯文本/思考段的后缀增长（流式热路径）——只带增量文本，
 *    避免长正文流式期每个 delta 都携带整段全文（journal 与 IPC 双重重量）。
 *  - patchTool：子代理/任务型工具卡的原位增量补丁（仅带变更字段与 transcript/tail 增量），
 *    避免 500KB+ 活跃子代理卡每次 progress 刷新重写整卡。
 *  - truncate：删除 afterId 之后的全部（afterId='' 空串哨兵 = 清空整表）。
 *  - remove：删除指定 id 一条。
 */
export type MessageOp =
  | { op: 'put'; id: string; afterId: string | null; msg: UnifiedMessage }
  | { op: 'appendText'; id: string; text: string }
  | { op: 'patchTool'; id: string; patch: ToolCallPatch }
  | { op: 'truncate'; afterId: string }
  | { op: 'remove'; id: string };

const FAST_DIFF_MAX_MUTATIONS = 8;

function diffChangedMessage(old: UnifiedMessage, msg: UnifiedMessage): MessageOp {
  // 纯文本后缀增长（流式 delta 折叠的形态就是 `{...last, text: last.text + d}`，
  // 其余字段引用全等）→ 降级为 appendText 增量 op，防长正文流式期 O(n²) 放大。
  const appended = pureTextAppend(old, msg);
  if (appended !== undefined) return { op: 'appendText', id: msg.id, text: appended };
  // 子代理/任务型工具卡原位更新 → 降级为 patchTool 增量 op，避免百 KB 级卡反复整卡落盘与过 IPC。
  const toolPatch = diffToolCall(old, msg);
  if (toolPatch !== undefined) return { op: 'patchTool', id: msg.id, patch: toolPatch };
  return { op: 'put', id: msg.id, afterId: null, msg };
}

/** 快路径：覆盖 99% 热路径（原位改少数条 / 尾部追加少数条 / 尾部截断），
 *  零 Map/Set 分配，将 13k+ 长会话单次 diff 从 ~6ms 压到 <0.05ms；不命中回落通用算法。 */
function tryFastDiff(prev: UnifiedMessage[], next: UnifiedMessage[]): MessageOp[] | undefined {
  const prevLen = prev.length;
  const nextLen = next.length;

  // 1) 同长度：仅少量原位替换（id 一一对应，不可能重排或删除）。
  if (prevLen === nextLen) {
    const changed: number[] = [];
    for (let i = 0; i < prevLen; i++) {
      const o = prev[i]!;
      const n = next[i]!;
      if (o === n) continue;
      if (o.id !== n.id || changed.length >= FAST_DIFF_MAX_MUTATIONS) return undefined;
      changed.push(i);
    }
    if (changed.length === 0) return [];
    const ops: MessageOp[] = [];
    for (const i of changed) ops.push(diffChangedMessage(prev[i]!, next[i]!));
    return ops;
  }

  // 2) 尾部追加少量新消息（允许前缀少量原位修改，如 endStreaming）。
  const addedCount = nextLen - prevLen;
  if (addedCount > 0 && addedCount <= FAST_DIFF_MAX_MUTATIONS) {
    const changed: number[] = [];
    for (let i = 0; i < prevLen; i++) {
      const o = prev[i]!;
      const n = next[i]!;
      if (o === n) continue;
      if (o.id !== n.id || changed.length >= FAST_DIFF_MAX_MUTATIONS) return undefined;
      changed.push(i);
    }
    // 核验新增 id 不与 prev 中任何 id 冲突（否则可能是重排或重复 id，交通用算法判定）。
    if (addedCount === 1) {
      const newId = next[prevLen]!.id;
      for (let i = 0; i < prevLen; i++) {
        if (prev[i]!.id === newId) return undefined;
      }
    } else {
      const addedIds = new Set<string>();
      for (let i = prevLen; i < nextLen; i++) {
        const id = next[i]!.id;
        if (addedIds.has(id)) return undefined;
        addedIds.add(id);
      }
      for (let i = 0; i < prevLen; i++) {
        if (addedIds.has(prev[i]!.id)) return undefined;
      }
    }
    const ops: MessageOp[] = [];
    for (const i of changed) ops.push(diffChangedMessage(prev[i]!, next[i]!));
    for (let i = prevLen; i < nextLen; i++) {
      const msg = next[i]!;
      ops.push({ op: 'put', id: msg.id, afterId: i > 0 ? next[i - 1]!.id : null, msg });
    }
    return ops;
  }

  // 3) 纯尾部截断（保留前缀逐引用相同）。
  if (nextLen < prevLen) {
    for (let i = 0; i < nextLen; i++) {
      if (prev[i] !== next[i]) return undefined;
    }
    return [{ op: 'truncate', afterId: nextLen > 0 ? next[nextLen - 1]!.id : '' }];
  }

  return undefined;
}

/**
 * 由 prev → next 推导增量 ops。消息对象按**引用**比较判断内容是否变化
 * （渲染层折叠管线每次变更都会为新内容建出新对象，引用相等即未动）。
 *
 * 产出顺序：删除类（truncate/remove）在前、put 类在后（按 next 的顺序）。
 * 为什么必须先删后插：put 的锚点 afterId 取自「next 中该条的前一条 id」，
 * 该前一条必然在 next 中存活、绝不会被删除类 op 波及；而反过来若先插后删，
 * 「prev 全灭 + next 全新」（truncate ''）会把刚插入的新消息一并抹掉。
 *
 * @throws 既有 id 的相对顺序在 next 中发生变化（重排）时抛错。
 */
export function diffMessages(prev: UnifiedMessage[], next: UnifiedMessage[]): MessageOp[] {
  if (prev === next) return [];
  const fast = tryFastDiff(prev, next);
  if (fast !== undefined) return fast;

  const prevById = new Map<string, UnifiedMessage>();
  const prevIndex = new Map<string, number>();
  for (let i = 0; i < prev.length; i++) {
    const m = prev[i]!;
    prevById.set(m.id, m);
    prevIndex.set(m.id, i);
  }

  const ops: MessageOp[] = [];

  // 第一趟：防重排检查 + 收集删除集。next 中「也在 prev 里的 id」构成的
  // 序列必须是 prev id 序列的保序子序列 —— 用 prev 下标单调递增来判定；
  // 一旦回退即存在相对顺序颠倒。替换（同 id 新对象）不改变 id 序列，不算重排。
  const nextIds = new Set<string>();
  let lastPrevIdx = -1;
  for (const msg of next) {
    nextIds.add(msg.id);
    const idx = prevIndex.get(msg.id);
    if (idx === undefined) continue; // 新 id，不参与顺序约束
    if (idx < lastPrevIdx) {
      throw new Error(`diffMessages: reorder detected (id "${msg.id}" moved before an earlier survivor)`);
    }
    lastPrevIdx = idx;
  }

  // 删除集：prev 有而 next 无。若被删下标恰好构成 prev 的一个尾部后缀，
  // 收敛为单条 truncate（尾部截断是消息流最常见的删法 —— 回退/重试都是砍尾，
  // 一条 op 顶 N 条 remove，journal 更短）；否则逐条 remove。
  const deletedIdx: number[] = [];
  for (let i = 0; i < prev.length; i++) {
    if (!nextIds.has(prev[i]!.id)) deletedIdx.push(i);
  }
  if (deletedIdx.length > 0) {
    const isSuffix = deletedIdx[deletedIdx.length - 1] === prev.length - 1
      && deletedIdx.length === prev.length - deletedIdx[0]!;
    if (isSuffix) {
      const keepIdx = deletedIdx[0]! - 1;
      // 无幸存者（keepIdx<0）用空串哨兵表达清空 —— 不限于 next 为空的情形：
      // 「prev 全灭 + next 全新」同样只能先清空再插，删除类先行的产出顺序
      // 保证了重放正确（见函数头注释）。
      ops.push({ op: 'truncate', afterId: keepIdx >= 0 ? prev[keepIdx]!.id : '' });
    } else {
      for (const i of deletedIdx) ops.push({ op: 'remove', id: prev[i]!.id });
    }
  }

  // 第二趟：按 next 顺序产出 put。插入锚点 = next 中前一条的 id（头部为 null）；
  // 原位替换的 afterId 无意义，恒置 null（applyOps 对已存在 id 忽略锚点）。
  for (let i = 0; i < next.length; i++) {
    const msg = next[i]!;
    const old = prevById.get(msg.id);
    if (old === undefined) {
      ops.push({ op: 'put', id: msg.id, afterId: i > 0 ? next[i - 1]!.id : null, msg });
    } else if (old !== msg) {
      ops.push(diffChangedMessage(old, msg));
    }
    // 引用相同 = 未动，跳过。
  }

  return ops;
}

/** 判定「next 相对 old 只是 text 字段做了后缀追加」：两者均为 text/thinking 段、
 *  next.text 以 old.text 为前缀且**真变长**（内容全等但引用不同的场景若放行会产生
 *  空 appendText —— 重放侧重建对象造成引用漂移，破坏 diff/重放的引用恒等约定）、
 *  其余键逐一引用相等。命中返回追加的增量文本，否则返回 undefined（回退 put）。 */
function pureTextAppend(old: UnifiedMessage, next: UnifiedMessage): string | undefined {
  if (old.kind !== next.kind) return undefined;
  if (old.kind !== 'text' && old.kind !== 'thinking') return undefined;
  if (next.kind !== 'text' && next.kind !== 'thinking') return undefined;
  if (next.text.length <= old.text.length) return undefined;
  const oRec = old as unknown as Record<string, unknown>;
  const nRec = next as unknown as Record<string, unknown>;
  // 先比廉价标量键（零 Set 分配），确认其他字段全等后再做 startsWith，避免不命中时白扁平化 ConsString。
  for (const k in oRec) {
    if (k === 'text') continue;
    if (oRec[k] !== nRec[k]) return undefined;
  }
  for (const k in nRec) {
    if (k === 'text') continue;
    if (!(k in oRec) && nRec[k] !== undefined) return undefined;
  }
  if (!next.text.startsWith(old.text)) return undefined;
  return next.text.slice(old.text.length);
}

/**
 * 把一串 ops 应用到消息数组上，返回新数组（不修改入参）。
 *
 * 所有锚点（put.afterId / truncate.afterId / remove.id）找不到时一律抛错 ——
 * journal 必须全序可重放，锚丢失 = 中间丢了 op 或重放起点错了，是数据损坏，
 * 静默跳过后续重放只会把错误越滚越大。
 *
 * put 的 msg 按原样引用复用（绝不深拷贝 —— 引用相等是 diffMessages 的
 * 「未变化」判据，拷贝会让下一次 diff 把所有消息误判为全量替换）。
 */
/** 从尾部倒扫按 id 定位（流式增量/活跃工具卡集中在尾部，长会话由 O(N) 降至 O(1)）。 */
function findLastIndexById(arr: readonly UnifiedMessage[], id: string): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i]!.id === id) return i;
  }
  return -1;
}

export function applyOps(messages: UnifiedMessage[], ops: MessageOp[]): UnifiedMessage[] {
  const arr = messages.slice();
  for (const op of ops) {
    switch (op.op) {
      case 'put': {
        const idx = findLastIndexById(arr, op.id);
        if (idx >= 0) {
          // 原位替换：位置不变，锚点按契约忽略。
          arr[idx] = op.msg;
          continue;
        }
        if (op.afterId === null) {
          arr.unshift(op.msg);
          continue;
        }
        const anchor = findLastIndexById(arr, op.afterId);
        if (anchor < 0) throw new Error(`applyOps: put anchor "${op.afterId}" not found`);
        arr.splice(anchor + 1, 0, op.msg);
        continue;
      }
      case 'appendText': {
        const idx = findLastIndexById(arr, op.id);
        if (idx < 0) throw new Error(`applyOps: appendText target "${op.id}" not found`);
        const m = arr[idx]!;
        if (m.kind !== 'text' && m.kind !== 'thinking') {
          throw new Error(`applyOps: appendText target "${op.id}" is ${m.kind}, not text/thinking`);
        }
        arr[idx] = { ...m, text: m.text + op.text };
        continue;
      }
      case 'patchTool': {
        const idx = findLastIndexById(arr, op.id);
        if (idx < 0) throw new Error(`applyOps: patchTool target "${op.id}" not found`);
        const m = arr[idx]!;
        if (m.kind !== 'tool_call') {
          throw new Error(`applyOps: patchTool target "${op.id}" is ${m.kind}, not tool_call`);
        }
        arr[idx] = applyToolCallPatch(m, op.patch, true);
        continue;
      }
      case 'truncate': {
        if (op.afterId === '') {
          arr.length = 0;
          continue;
        }
        const idx = findLastIndexById(arr, op.afterId);
        if (idx < 0) throw new Error(`applyOps: truncate anchor "${op.afterId}" not found`);
        arr.length = idx + 1;
        continue;
      }
      case 'remove': {
        const idx = findLastIndexById(arr, op.id);
        if (idx < 0) throw new Error(`applyOps: remove target "${op.id}" not found`);
        arr.splice(idx, 1);
        continue;
      }
    }
  }
  return arr;
}

/**
 * 容错重放：永不抛错。正常 journal 仍必须走 applyOps 严格重放。
 *
 * 视图缺锚时不盲插尾部，而是报告调用方触发权威重水合；truncate/remove
 * 锚丢失跳过。只有损坏快照的恢复方才允许经回调显式返回 'append'，
 * 捞回 msg 自包含的增量；渲染层不得选择该恢复语义。
 */
export function applyOpsTolerant(
  messages: UnifiedMessage[],
  ops: MessageOp[],
  onMissingAnchor?: (op: Extract<MessageOp, { op: 'put' }>) => 'append' | void,
): UnifiedMessage[] {
  let arr = messages.slice();
  for (const op of ops) {
    switch (op.op) {
      case 'put': {
        const idx = findLastIndexById(arr, op.id);
        if (idx >= 0) {
          arr[idx] = op.msg;
          continue;
        }
        if (op.afterId === null) {
          // 空视图才能确认是头部；非空视图缺 id 可能是本地缺消息，先回权威源对齐。
          if (arr.length === 0 || onMissingAnchor?.(op) === 'append') arr.push(op.msg);
          continue;
        }
        const anchor = findLastIndexById(arr, op.afterId);
        if (anchor < 0) {
          if (onMissingAnchor?.(op) === 'append') arr.push(op.msg);
          continue;
        }
        arr.splice(anchor + 1, 0, op.msg);
        continue;
      }
      case 'appendText': {
        const idx = findLastIndexById(arr, op.id);
        if (idx < 0) continue;
        const m = arr[idx]!;
        if (m.kind !== 'text' && m.kind !== 'thinking') continue;
        arr[idx] = { ...m, text: m.text + op.text };
        continue;
      }
      case 'patchTool': {
        const idx = findLastIndexById(arr, op.id);
        if (idx < 0) continue;
        const m = arr[idx]!;
        if (m.kind !== 'tool_call') continue;
        arr[idx] = applyToolCallPatch(m, op.patch, false);
        continue;
      }
      case 'truncate': {
        if (op.afterId === '') {
          arr = [];
          continue;
        }
        const idx = findLastIndexById(arr, op.afterId);
        if (idx >= 0) arr.length = idx + 1;
        continue;
      }
      case 'remove': {
        const idx = findLastIndexById(arr, op.id);
        if (idx >= 0) arr.splice(idx, 1);
        continue;
      }
    }
  }
  return arr;
}

/**
 * 对账摘要（count:lastId:totalChars）：主进程消息库与渲染层视图同源比对用
 * （弱校验，查分叉不查内容）。主进程 messageStore.digestOf 与渲染层
 * applyEnvelope 的 turn.ended 对账共用本实现，严禁两处各写一份。
 */
export function messagesDigest(messages: UnifiedMessage[]): string {
  let chars = 0;
  let metaCount = 0;
  for (const m of messages) {
    const t = (m as { text?: string }).text ?? (m as { message?: string }).message;
    if (typeof t === 'string') chars += t.length;
    const sels = (m as { selections?: readonly unknown[] }).selections;
    if (Array.isArray(sels)) metaCount += sels.length;
    if ((m as { webDebugCard?: unknown }).webDebugCard) metaCount += 1;
  }
  const base = `${messages.length}:${messages[messages.length - 1]?.id ?? ''}:${chars}`;
  return metaCount > 0 ? `${base}:m${metaCount}` : base;
}
