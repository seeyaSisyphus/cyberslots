/**
 * QuestionRegistry —— 生命周期内核第二刀：提问卡「作答回带」状态机。
 *
 * 为什么要有它（契约 521 / 架构文档 §2.2 P2）：提问卡在引擎侧是**一次交互**，
 * 但在本应用侧是「出卡 → 用户作答 → 收卡」的异步链。kimi `f3183b76` 的事故是
 * 「提问卡答了却显示已跳过」——作答在**收卡时没有被带回**，或者卡在某个终态出口
 * （取消 / dispose / 错误 / 回合结束 / 跳过）被裸事件收掉，状态没结清。事件层
 * 看不出来：`permission.resolved` 不带载荷时，折叠层只能把它解释成「取消」。
 *
 * 本 registry 把「作答不丢」做成**结构上做不到丢失**：
 *
 *   · `answer` 是唯一写入口：选项集 / 自定义文本按最后写入策略落账（pending 内
 *     重复 answer 后写覆盖前写；settled 后拒绝写入，已定格答案不可改）；
 *   · `settle` 永不擦答案：只要账上有答案（含「跳过」= 空 selected 的显式语义），
 *     收卡结论一律由答案推导（非空答案 → `answered`，空答案 → `skipped`），
 *     调用方传 `cancelled` / `skipped` 都不能把已答卡改回「未答」；
 *   · `settle('answered')` 但账上无答案 → 记 `skipped`，绝不凭空宣称「已答」；
 *   · `settleOpen(reason)` 把**未结清**的问题显式收口：回合终态 / 错误 → `skipped`，
 *     取消 / dispose → `cancelled`；绝不留 `pending` 悬空；
 *   · id 带 `turnId` / `flowId` 归属：同一 id 在**另一起回合仍 pending** 时开卡
 *     直接抛错（跨回合串号是事故形态）；settle 之后同 id 可重新开卡（新代），
 *     旧的答案不会串到新代。
 *
 * 本模块刻意无 IO、无引擎名、不 import EngineEvent：纯状态机，和
 * `toolCardRegistry` 一样由适配器驱动、由单测钉死语义。
 */

/** 提问卡收卡结论（`answered` = 带回作答；`skipped` = 用户/系统跳过；`cancelled` = 取消）。 */
export type QuestionOutcome = 'answered' | 'skipped' | 'cancelled';

/** 回合终态 / 取消 / dispose 的结清原因（决定未答问题落成 skipped 还是 cancelled）。 */
export type QuestionSettleReason = 'turn-end' | 'cancel' | 'dispose' | 'error';

/** 提问卡选项视图（结构上兼容 `PermissionOptionView`）。 */
export interface QuestionOptionView {
  optionId: string;
  name: string;
  kind?: string;
}

/** 开卡入参：header 是补充说明，multi 标记多选题，options 是本题可选答案。 */
export interface QuestionOpenInput {
  header?: string;
  multi?: boolean;
  options: readonly QuestionOptionView[];
  /** 所属提问流（一个 flow 可含 1..N 个子问题卡；kimi 用 `${flowId}#${idx}` 命名）。 */
  flowId?: string;
  /** 本地回合 id —— 跨回合 id 串号的硬判据（同 id 另起回合仍 pending 会抛错）。 */
  turnId?: number;
}

/**
 * 作答入参。`selected` 为空数组是**显式的「跳过」语义**（不是「没答」）：
 * 账上仍然记录这条答案（`answer.selected = []`），收卡时结算为 `skipped`。
 */
export interface QuestionAnswerInput {
  selected: string[];
  custom?: string;
}

export interface QuestionAnswerSnapshot {
  selected: readonly string[];
  custom?: string;
}

export type QuestionStatus = 'pending' | 'settled';

/** 一张提问卡在 registry 里的状态（快照为浅拷贝，数组不共享可变引用）。 */
export interface QuestionState {
  requestId: string;
  flowId?: string;
  turnId?: number;
  header?: string;
  multi: boolean;
  options: readonly QuestionOptionView[];
  status: QuestionStatus;
  /** 仅在 settled 后存在。 */
  outcome?: QuestionOutcome;
  /** 用户作答（含显式跳过 = 空 selected）；settle 之后仍保留 —— 这就是「回带」的源。 */
  answer?: QuestionAnswerSnapshot;
  openedAt: number;
  settledAt?: number;
}

/** 已结清卡的保留上限：只需支撑迟到的回带/单测审计，不无界增长。 */
const MAX_SETTLED = 256;

/** 答案是否「非空」：任一选项或自定义文本即视为真实作答。 */
function hasAnswer(answer: QuestionAnswerSnapshot | undefined): answer is QuestionAnswerSnapshot {
  if (answer === undefined) return false;
  return answer.selected.length > 0 || (answer.custom !== undefined && answer.custom.length > 0);
}

/**
 * 收卡结论的唯一推导点：**有答案以答案为准**，无答案才采用调用方口径。
 * - 有非空答案 → answered（即使调用方说 cancelled/skipped）；
 * - 有空答案（显式跳过）→ skipped；
 * - 无答案 + 调用方 said answered → skipped（不得伪造已答）；
 * - 无答案 + cancelled/skipped → 原样。
 */
function outcomeFor(state: QuestionState, requested: QuestionOutcome): QuestionOutcome {
  const answer = state.answer;
  if (answer === undefined) return requested === 'answered' ? 'skipped' : requested;
  return hasAnswer(answer) ? 'answered' : 'skipped';
}

export class QuestionRegistry {
  private readonly questions = new Map<string, QuestionState>();

  /**
   * 开卡（或重开）。幂等：同一 pending 卡重复 open 只返回既有状态，不重置作答。
   * 已结清的同 id 再 open = 新代：清空旧答案（旧答案不会串到新卡）。
   * 同一 id 仍 pending 却换了回合 / 提问流 → 直接抛错（跨回合/跨流串号是事故形态）。
   */
  open(requestId: string, input: QuestionOpenInput): QuestionState {
    if (requestId.length === 0) throw new Error('QuestionRegistry.open 需要非空 requestId');
    const existing = this.questions.get(requestId);
    if (existing !== undefined && existing.status === 'pending') {
      if (
        existing.turnId !== undefined &&
        input.turnId !== undefined &&
        existing.turnId !== input.turnId
      ) {
        throw new Error(
          `QuestionRegistry：${requestId} 仍属于 turn ${existing.turnId}，不能跨回合开到 turn ${input.turnId}`,
        );
      }
      if (
        existing.flowId !== undefined &&
        input.flowId !== undefined &&
        existing.flowId !== input.flowId
      ) {
        throw new Error(
          `QuestionRegistry：${requestId} 仍属于提问流 ${existing.flowId}，不能改挂到 ${input.flowId}`,
        );
      }
      return existing;
    }
    const state: QuestionState = {
      requestId,
      multi: input.multi === true,
      options: [...input.options],
      status: 'pending',
      openedAt: Date.now(),
      ...(input.header === undefined ? {} : { header: input.header }),
      ...(input.flowId === undefined ? {} : { flowId: input.flowId }),
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    };
    // Map 的插入序：先删再插，重开的 id 排到最新（结清卡裁剪按最旧淘汰）。
    this.questions.delete(requestId);
    this.questions.set(requestId, state);
    return state;
  }

  /**
   * 记录作答（唯一写入口）。返回是否命中：
   * - `false`：未知 id 或已 settled（迟到的作答幂等丢弃，已定格答案不改）；
   * - `true`：pending 卡已记录。**最后写入策略**：pending 内重复 answer 后写覆盖前写
   *   （多问流程「回上一题」重答走这条路径）。
   */
  answer(requestId: string, input: QuestionAnswerInput): boolean {
    const state = this.questions.get(requestId);
    if (state === undefined || state.status !== 'pending') return false;
    const custom =
      input.custom === undefined || input.custom.length === 0 ? undefined : input.custom;
    state.answer = {
      selected: [...input.selected],
      ...(custom === undefined ? {} : { custom }),
    };
    return true;
  }

  /**
   * 收卡：`answered` / `skipped` / `cancelled`。
   * 已结清卡的重复 settle 幂等（保留首次结论与答案，不改 settledAt）。
   * 未知 id 返回 `undefined`（适配器可能把审批 id 也送进来，不能炸）。
   * **作答回带的硬约束**：只要账上有答案，结论由答案推导（见 `outcomeFor`）——
   * 传参不能把已答卡擦成未答。
   */
  settle(requestId: string, outcome: QuestionOutcome): QuestionState | undefined {
    const state = this.questions.get(requestId);
    if (state === undefined) return undefined;
    if (state.status === 'settled') return state;
    state.status = 'settled';
    state.outcome = outcomeFor(state, outcome);
    state.settledAt = Date.now();
    this.pruneSettled();
    return state;
  }

  /**
   * 回合终态 / 取消 / dispose 的兜底：把**仍在 pending** 的问题显式结清，绝不悬空。
   * - `turn-end` / `error` → 未答问题落 `skipped`（回合已结束，不可能再作答）；
   * - `cancel` / `dispose` → 未答问题落 `cancelled`（用户/宿主主动放弃）。
   * 已作答的卡按答案结算为 `answered`（答案不因终态出口丢失）。
   * 返回本次真正被结清的卡（已 settled 的不重复返回）。
   */
  settleOpen(reason: QuestionSettleReason): readonly QuestionState[] {
    const requested: QuestionOutcome =
      reason === 'turn-end' || reason === 'error' ? 'skipped' : 'cancelled';
    const settled: QuestionState[] = [];
    for (const state of this.questions.values()) {
      if (state.status === 'settled') continue;
      state.status = 'settled';
      state.outcome = outcomeFor(state, requested);
      state.settledAt = Date.now();
      settled.push(state);
    }
    if (settled.length > 0) this.pruneSettled();
    return settled;
  }

  /** 只读快照（数组/选项已浅拷贝，调用方改不动内部状态）。 */
  snapshot(): readonly QuestionState[] {
    return [...this.questions.values()];
  }

  /** 某张卡当前状态（未知 id 返回 undefined）。 */
  get(requestId: string): QuestionState | undefined {
    return this.questions.get(requestId);
  }

  /** 仍在 pending 的 requestId（生命周期叶子按 flow 前缀收卡用）。 */
  pendingIds(): string[] {
    const ids: string[] = [];
    for (const state of this.questions.values()) {
      if (state.status === 'pending') ids.push(state.requestId);
    }
    return ids;
  }

  pendingCount(): number {
    return this.pendingIds().length;
  }

  /** 引擎重启 / 新会话起点：整代作废（同 toolCardRegistry.clear）。 */
  clear(): void {
    this.questions.clear();
  }

  /** 结清卡有界保留：最旧的先淘汰（只影响审计可见性，不影响进行中的卡）。 */
  private pruneSettled(): void {
    let settled = 0;
    for (const state of this.questions.values()) if (state.status === 'settled') settled += 1;
    if (settled <= MAX_SETTLED) return;
    for (const [requestId, state] of this.questions) {
      if (settled <= MAX_SETTLED) break;
      if (state.status !== 'settled') continue;
      this.questions.delete(requestId);
      settled -= 1;
    }
  }
}
