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

/**
 * 一条消息列表变更操作。
 *
 *  - put：插入或原位替换。id 不存在 = 插入到 afterId 之后（afterId=null 插头部）；
 *    id 已存在 = 原位替换（afterId 无意义，diff 侧恒置 null）。
 *  - appendText：纯文本/思考段的后缀增长（流式热路径）——只带增量文本，
 *    避免长正文流式期每个 delta 都携带整段全文（journal 与 IPC 双重重量）。
 *  - truncate：删除 afterId 之后的全部（afterId='' 空串哨兵 = 清空整表）。
 *  - remove：删除指定 id 一条。
 */
export type MessageOp =
  | { op: 'put'; id: string; afterId: string | null; msg: UnifiedMessage }
  | { op: 'appendText'; id: string; text: string }
  | { op: 'truncate'; afterId: string }
  | { op: 'remove'; id: string };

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
      // 纯文本后缀增长（流式 delta 折叠的形态就是 `{...last, text: last.text + d}`，
      // 其余字段引用全等）→ 降级为 appendText 增量 op，防长正文流式期 O(n²) 放大。
      const appended = pureTextAppend(old, msg);
      if (appended !== undefined) ops.push({ op: 'appendText', id: msg.id, text: appended });
      else ops.push({ op: 'put', id: msg.id, afterId: null, msg });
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
  if (!next.text.startsWith(old.text)) return undefined;
  const keys = new Set([...Object.keys(old), ...Object.keys(next)]);
  for (const k of keys) {
    if (k === 'text') continue;
    if ((old as Record<string, unknown>)[k] !== (next as Record<string, unknown>)[k]) return undefined;
  }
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
export function applyOps(messages: UnifiedMessage[], ops: MessageOp[]): UnifiedMessage[] {
  const arr = messages.slice();
  for (const op of ops) {
    switch (op.op) {
      case 'put': {
        const idx = arr.findIndex((m) => m.id === op.id);
        if (idx >= 0) {
          // 原位替换：位置不变，锚点按契约忽略。
          arr[idx] = op.msg;
          continue;
        }
        if (op.afterId === null) {
          arr.unshift(op.msg);
          continue;
        }
        const anchor = arr.findIndex((m) => m.id === op.afterId);
        if (anchor < 0) throw new Error(`applyOps: put anchor "${op.afterId}" not found`);
        arr.splice(anchor + 1, 0, op.msg);
        continue;
      }
      case 'appendText': {
        const idx = arr.findIndex((m) => m.id === op.id);
        if (idx < 0) throw new Error(`applyOps: appendText target "${op.id}" not found`);
        const m = arr[idx]!;
        if (m.kind !== 'text' && m.kind !== 'thinking') {
          throw new Error(`applyOps: appendText target "${op.id}" is ${m.kind}, not text/thinking`);
        }
        arr[idx] = { ...m, text: m.text + op.text };
        continue;
      }
      case 'truncate': {
        if (op.afterId === '') {
          arr.length = 0;
          continue;
        }
        const idx = arr.findIndex((m) => m.id === op.afterId);
        if (idx < 0) throw new Error(`applyOps: truncate anchor "${op.afterId}" not found`);
        arr.length = idx + 1;
        continue;
      }
      case 'remove': {
        const idx = arr.findIndex((m) => m.id === op.id);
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
        const idx = arr.findIndex((m) => m.id === op.id);
        if (idx >= 0) {
          arr[idx] = op.msg;
          continue;
        }
        if (op.afterId === null) {
          // 空视图才能确认是头部；非空视图缺 id 可能是本地缺消息，先回权威源对齐。
          if (arr.length === 0 || onMissingAnchor?.(op) === 'append') arr.push(op.msg);
          continue;
        }
        const anchor = arr.findIndex((m) => m.id === op.afterId);
        if (anchor < 0) {
          if (onMissingAnchor?.(op) === 'append') arr.push(op.msg);
          continue;
        }
        arr.splice(anchor + 1, 0, op.msg);
        continue;
      }
      case 'appendText': {
        const idx = arr.findIndex((m) => m.id === op.id);
        if (idx < 0) continue;
        const m = arr[idx]!;
        if (m.kind !== 'text' && m.kind !== 'thinking') continue;
        arr[idx] = { ...m, text: m.text + op.text };
        continue;
      }
      case 'truncate': {
        if (op.afterId === '') {
          arr = [];
          continue;
        }
        const idx = arr.findIndex((m) => m.id === op.afterId);
        if (idx >= 0) arr.length = idx + 1;
        continue;
      }
      case 'remove': {
        const idx = arr.findIndex((m) => m.id === op.id);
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
