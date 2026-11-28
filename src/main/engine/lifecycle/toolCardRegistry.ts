/**
 * ToolCardRegistry —— 生命周期内核第一刀：工具卡状态机（终态只能 merge）。
 *
 * 为什么要有它（契约 200 / 架构文档 §2.2 P2）：现在 9 个适配器各自持有
 * `Map<toolCallId, card>`，终态帧由各自手写**重建**整张卡。kimi `7b50f10b`
 * 就是「终态重建把开卡时写入的 diff 冲掉」——事件层看不出来（`tool.upsert` 不带
 * 「补丁 or 全量」语义），`SettledTools` 也只防「settle 之后被非终态打回」，
 * 不防「settle 帧自己缺字段」。本 registry 把「终态合并」做成**结构上做不到丢失**：
 *
 *   · `settle` 只做逐键 merge：开卡时有的 content 键，终态帧不提供就原样保留；
 *   · 嵌套对象（`diff` / `progress` / `retry`）浅合并，终态只补新键也会保留旧键；
 *   · `toolCallId` / `turnId` 不可变（终态帧拿错 id = 开出一张重复卡，直接抛错）；
 *   · 终态之后迟到的非终态帧只更新内容、不改 status（沿用 `SettledTools` 语义）；
 *   · 回合收尾 `sweepOpen` 把仍在途的卡收成 `canceled`，不留 `in_progress`。
 *
 * 采纳顺序（见 `.dev/engine-upgrade-v3/kernel-design.md`）：claude → codex → kimi →
 * omp → 其余；每步以**回放 expected.json 不变**为等价性判据。
 *
 * 本模块刻意无 IO、无引擎名、不 import `EngineEvent`：它是纯状态机，事件仍由适配器
 * 用 `buildToolCard` 构造（G6 内核旁路棘轮落地后再收口）。
 */
import type { ToolCallContent, ToolCallStatus } from '@shared/types';

/** 一张工具卡在 registry 里的状态（与 `ToolCardFrame` 字段对齐，turnId 仍为 number）。 */
export interface ToolCardState {
  toolCallId: string;
  turnId: number;
  toolName?: string;
  /** 已归一化的 toolKind（映射表留适配器）。 */
  toolKind?: string;
  title?: string;
  status: ToolCallStatus;
  content?: ToolCallContent;
  locations?: readonly string[];
  /** 是否已进入终态（终态后只允许内容补丁，不允许状态回退）。 */
  terminal: boolean;
}

/** 一次 upsert / settle 的补丁：只提供要改的键。 */
export interface ToolCardPatch {
  toolName?: string;
  toolKind?: string;
  title?: string;
  status?: ToolCallStatus;
  content?: ToolCallContent;
  locations?: readonly string[];
}

const TERMINAL_STATUSES: ReadonlySet<ToolCallStatus> = new Set<ToolCallStatus>([
  'completed',
  'failed',
  'canceled',
]);

export function isTerminal(status: ToolCallStatus | undefined): boolean {
  return status !== undefined && TERMINAL_STATUSES.has(status);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * content 的逐键合并：undefined = 「本帧不提供」（跳过，绝不置空）；嵌套对象浅合并。
 * 数组（`progress.tail` / `progress.events`）按整值替换 —— 调用方给的就是该字段的
 * 完整快照，逐项合并会把已结束的进度事件复活。
 */
function mergeContent(
  previous: ToolCallContent | undefined,
  patch: ToolCallContent | undefined,
): ToolCallContent | undefined {
  if (patch === undefined) return previous;
  const merged: Record<string, unknown> = { ...(previous ?? {}) };
  const prevWave = previous?.subagent?.wave ?? 1;
  const nextWave = patch.subagent?.wave ?? 1;
  const waveAdvanced = nextWave > prevWave;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const before = merged[key];
    if (isPlainObject(before) && isPlainObject(value)) {
      const next = { ...before, ...value };
      // `subagent.ids` 表示仍在运行中的子代理列表：旧值非空而调用方新发 `subagent` 且不再携带 `ids`
      // 时说明已无运行中子代理（如 omp 完成/收尾），浅合并不得把旧 `ids` 复活进终态快照。
      // 若旧 `ids` 本身为空数组（如 qoder 开卡占位），保持原值不变以免无故改写终态结构。
      if (key === 'subagent' && !('ids' in value) && Array.isArray(before.ids) && before.ids.length > 0) {
        delete next.ids;
      }
      if (key === 'subagent') {
        const maxWave = Math.max(prevWave, nextWave);
        if (maxWave > 1) next.wave = maxWave;
        else delete next.wave;
      }
      merged[key] = next;
    } else {
      merged[key] = value;
    }
  }
  if (waveAdvanced && patch.text === undefined) {
    delete merged.text;
  }
  return Object.keys(merged).length > 0 ? (merged as ToolCallContent) : undefined;
}

/** 回合收尾原因 → 未收尾卡的新状态（`turn-end`/`cancel` 都是 canceled，错误用 failed）。 */
export type SweepReason = 'turn-end' | 'cancel' | 'error';

export class ToolCardRegistry {
  private readonly cards = new Map<string, ToolCardState>();

  /** 开卡或补进度：不存在则建卡，存在则 merge。 */
  upsert(toolCallId: string, turnId: number, patch: ToolCardPatch = {}): ToolCardState {
    const existing = this.cards.get(toolCallId);
    if (existing === undefined) {
      const card: ToolCardState = {
        toolCallId,
        turnId,
        status: patch.status ?? 'in_progress',
        terminal: isTerminal(patch.status),
        ...(patch.toolName === undefined ? {} : { toolName: patch.toolName }),
        ...(patch.toolKind === undefined ? {} : { toolKind: patch.toolKind }),
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.content === undefined ? {} : { content: mergeContent(undefined, patch.content) }),
        ...(patch.locations === undefined ? {} : { locations: patch.locations }),
      };
      this.cards.set(toolCallId, card);
      return card;
    }
    return this.apply(existing, turnId, patch, { requireTerminal: false });
  }

  /**
   * 终态：merge 进已存在的卡。**未开卡就 settle 会抛错** —— 那正是「终态从零重建」
   * 的事故形态；单帧全量型的引擎请显式用 `openAndSettle`，让意图在代码里可见。
   */
  settle(toolCallId: string, turnId: number, patch: ToolCardPatch): ToolCardState {
    if (!isTerminal(patch.status)) {
      throw new Error(`ToolCardRegistry.settle 需要终态 status（${toolCallId} 收到 ${String(patch.status)}）`);
    }
    const existing = this.cards.get(toolCallId);
    if (existing === undefined) {
      throw new Error(
        `ToolCardRegistry.settle 前必须先开卡（${toolCallId}）：终态帧不得从零重建卡片；` +
          '单帧全量型请显式用 openAndSettle()',
      );
    }
    return this.apply(existing, turnId, patch, { requireTerminal: true });
  }

  /** 单帧全量型引擎的显式入口：开卡即终态。 */
  openAndSettle(toolCallId: string, turnId: number, patch: ToolCardPatch): ToolCardState {
    if (!isTerminal(patch.status)) {
      throw new Error(`ToolCardRegistry.openAndSettle 需要终态 status（${toolCallId}）`);
    }
    const existing = this.cards.get(toolCallId);
    if (existing !== undefined) return this.apply(existing, turnId, patch, { requireTerminal: true });
    return this.upsert(toolCallId, turnId, patch);
  }

  /** 只读快照（浅拷贝数组，避免调用方把内部列表改乱）。 */
  snapshot(): readonly ToolCardState[] {
    return [...this.cards.values()];
  }

  /** 某张卡当前状态（不存在返回 undefined）。 */
  get(toolCallId: string): ToolCardState | undefined {
    return this.cards.get(toolCallId);
  }

  /** 回合收尾：把仍在途的卡收成 canceled / failed，返回被收尾的卡。 */
  sweepOpen(reason: SweepReason): readonly ToolCardState[] {
    const nextStatus: ToolCallStatus = reason === 'error' ? 'failed' : 'canceled';
    const swept: ToolCardState[] = [];
    for (const card of this.cards.values()) {
      if (card.terminal) continue;
      card.status = nextStatus;
      card.terminal = true;
      swept.push(card);
    }
    return swept;
  }

  /** 引擎重启 / 新会话起点自愈。 */
  clear(): void {
    this.cards.clear();
  }

  private apply(
    card: ToolCardState,
    turnId: number,
    patch: ToolCardPatch,
    options: { requireTerminal: boolean },
  ): ToolCardState {
    if (card.turnId !== turnId) {
      throw new Error(
        `ToolCardRegistry：${card.toolCallId} 属于 turn ${card.turnId}，不能跨回合写到 turn ${turnId}`,
      );
    }
    const prevWave = card.content?.subagent?.wave ?? 1;
    const nextWave = patch.content?.subagent?.wave ?? 1;
    const waveAdvanced = nextWave > prevWave;
    if (waveAdvanced) {
      // 原卡复醒进入新波次：显式解锁终态，防止取消/快照收尾复活上一波次遗留的 content.text。
      card.terminal = false;
    }
    if (patch.toolName !== undefined) card.toolName = patch.toolName;
    if (patch.toolKind !== undefined) card.toolKind = patch.toolKind;
    if (patch.title !== undefined) card.title = patch.title;
    if (patch.locations !== undefined) card.locations = patch.locations;
    card.content = mergeContent(card.content, patch.content);

    const status = patch.status;
    if (status !== undefined) {
      if (card.terminal && !isTerminal(status)) {
        // 迟到的非终态帧（omp 的 ACP mapper 会把一切 update 标成 in_progress）：
        // 内容照常合并，状态保持终态 —— 与 SettledTools 的既有语义一致。
      } else {
        card.status = status;
        card.terminal = isTerminal(status);
      }
    } else if (options.requireTerminal) {
      // settle 必须带 status（上面已校验），这里只是防御未来改动。
      throw new Error('ToolCardRegistry：终态补丁缺少 status');
    }
    return card;
  }
}
