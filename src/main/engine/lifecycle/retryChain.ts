/**
 * RetryChain —— 生命周期内核第二块：会话级自动重试链（契约 522）。
 *
 * 为什么要有它：现在重试链的状态机手写在 `SessionManager` 里（起链 / 再失败 / 耗尽 /
 * 用户取消 / 会话关闭 / 引擎自行恢复 六个出口各自清字段与定时器）。kimi `6836ecee`
 * 「停止后队列卡死」就是漏了一个出口。把状态机收进一个纯类、把所有出口收敛到
 * `cancel(reason)` / `fail()` 两条路径，才能保证「任一终态都结清」。
 *
 * 设计边界：
 *   · 内核**只**负责「链的状态与定时器」：何时该 fire、是否耗尽、是否该撤销；
 *   · 真正的 prompt / 事件发送 / 会话存活判断由调用方通过 hooks 注入（SessionManager
 *     的 `prompt('继续')`、`emitRetryEvent`、shutdown 检查都留在原处）；
 *   · 时钟可注入（`now` / `setTimeout` / `clearTimeout`），单测不依赖墙钟。
 *
 * 语义（与现有 SessionManager 实现逐条对齐，回归锚点见 retryChain.test.ts）：
 *   1. 一个会话同时只有一条链；重复 `start` 先以 `superseded` 撤销旧链；
 *   2. `cancel` 之后任何迟到的 fire 不再触发（retryId 代际校验）；
 *   3. `fail` 达到 `maxAttempts`（或不可重试）必须发 `exhausted` 并清状态；
 *   4. 退避基准 `baseDelayMs` 在后续失败不会被全局初始值覆盖。
 */
import { retryDelayMs } from '../turnRetry';

export type RetryPhase = 'waiting' | 'running';

/** 撤销原因（与渲染层既有 `turn.retry.cancelled.reason` 词表一致）。 */
export type RetryCancelReason = 'user-cancel' | 'superseded' | 'closed' | 'engine-resumed';

export interface RetryRecord {
  retryId: string;
  failedTurnId: number;
  attempt: number;
  maxAttempts: number;
  phase: RetryPhase;
  message: string;
  retryText?: string;
  retryDisplayText?: string;
  baseDelayMs?: number;
  /** 本轮上游显式要求的最小等待（Retry-After）：直设冷却下限，不乘指数退避、不向下抖动。 */
  explicitDelayMs?: number;
  /** 下一次 fire 的墙钟时刻（仅 waiting 有意义）。 */
  nextAt?: number;
  activeTurnId?: number;
  /** 定时器句柄（由注入的 setTimeout 返回）。 */
  timer?: unknown;
  /** 起链快照：原失败回合是否属无人值守 Cron（重放期间保持不变，防止借 retry 绕过合规禁令）。 */
  unattendedAuto?: boolean;
  /** 重试起因分类（区分普通瞬时错误与 429 限流冷却）。 */
  reason?: 'rate-limit' | 'transient';
}

export interface RetryChainConfig {
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export interface RetryStartInput {
  retryId: string;
  failedTurnId: number;
  maxAttempts: number;
  message: string;
  retryText?: string;
  retryDisplayText?: string;
  baseDelayMs?: number;
  explicitDelayMs?: number;
  unattendedAuto?: boolean;
  reason?: 'rate-limit' | 'transient';
  config: RetryChainConfig;
}

export interface RetryFailInput {
  message: string;
  retryable: boolean;
  retryText?: string;
  retryDisplayText?: string;
  retryMaxAttempts?: number;
  retryDelayMs?: number;
  explicitDelayMs?: number;
  reason?: 'rate-limit' | 'transient';
  config: RetryChainConfig;
}

export interface RetryChainHooks {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** 起链或再失败后已排期（调用方发 `turn.retry.scheduled`；cause 区分两处日志）。 */
  onScheduled?(record: RetryRecord, delayMs: number, cause: 'start' | 'fail'): void;
  /** 定时器到点且链仍新鲜（调用方发 `turn.retry.started` 并真正 prompt）。 */
  onFire?(record: RetryRecord): void;
  /** 达到上限或不可重试（调用方发 `turn.retry.exhausted`）。 */
  onExhausted?(record: RetryRecord, message: string): void;
  /** 任一撤销出口（调用方发 `turn.retry.cancelled`；notify=false 时只留痕不发事件）。 */
  onCancelled?(record: RetryRecord, reason: RetryCancelReason, notify: boolean): void;
  /** 引擎自行恢复（调用方发 `turn.retry.recovered`，**不走 cancelled 出口**）。 */
  onRecovered?(record: RetryRecord): void;
}

export class RetryChain {
  private record: RetryRecord | undefined;
  /** 每次清定时器/重排期递增：已入队的旧回调即使 clearTimeout 救不回来也失效。 */
  private timerEpoch = 0;

  constructor(private readonly hooks: RetryChainHooks) {}

  /** 起链：已有链先按 `superseded` 撤销（不允许两条链共享一个会话）。 */
  start(input: RetryStartInput): RetryRecord {
    if (this.record) this.cancel('superseded');
    const record: RetryRecord = {
      retryId: input.retryId,
      failedTurnId: input.failedTurnId,
      attempt: 1,
      maxAttempts: Math.max(1, input.maxAttempts),
      phase: 'waiting',
      message: input.message,
      ...(input.retryText === undefined ? {} : { retryText: input.retryText }),
      ...(input.retryDisplayText === undefined ? {} : { retryDisplayText: input.retryDisplayText }),
      ...(input.baseDelayMs === undefined ? {} : { baseDelayMs: input.baseDelayMs }),
      ...(input.explicitDelayMs === undefined ? {} : { explicitDelayMs: input.explicitDelayMs }),
      ...(input.unattendedAuto ? { unattendedAuto: true } : {}),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    };
    this.record = record;
    this.schedule(record, input.config, 'start');
    return record;
  }

  /** 再失败：耗尽则 emit exhausted 并清状态，否则递增退避后重新排期。 */
  fail(input: RetryFailInput): 'scheduled' | 'exhausted' | 'unknown' {
    const record = this.record;
    if (!record) return 'unknown';
    // 先收紧上限再判耗尽：产出点可能在**后续失败**才报告「这条错误只值得再试一次」
    // （如 omp 伪工具转录）。若先按旧上限判，会把已用完收紧后额度的链再多排一次，
    // 且 scheduled 事件会出现 attempt > maxAttempts 的自相矛盾。
    if (input.retryMaxAttempts !== undefined) {
      record.maxAttempts = Math.max(1, Math.min(record.maxAttempts, input.retryMaxAttempts));
    }
    if (!input.retryable || record.attempt >= record.maxAttempts) {
      this.clearTimer(record);
      this.record = undefined;
      this.hooks.onExhausted?.(record, input.message);
      return 'exhausted';
    }
    record.attempt += 1;
    record.phase = 'waiting';
    record.activeTurnId = undefined;
    record.message = input.message;
    // 后续失败没带纠正提示时保留触发本链的提示（不把纠正文案洗成空）。
    if (input.retryText !== undefined) record.retryText = input.retryText;
    if (input.retryDisplayText !== undefined) record.retryDisplayText = input.retryDisplayText;
    // 新失败自带基准延迟则更新；否则沿用本链基准（不退回全局 5s）。
    if (input.retryDelayMs !== undefined) record.baseDelayMs = input.retryDelayMs;
    record.explicitDelayMs = input.explicitDelayMs;
    if (input.reason !== undefined) record.reason = input.reason;
    this.clearTimer(record);
    this.schedule(record, input.config, 'fail');
    return 'scheduled';
  }

  /**
   * 定时器到点：只有「链仍是同一条 && phase=waiting」才放行（代际校验）。
   * 调用方在 onFire 里负责发 `turn.retry.started` 并真正 prompt。
   */
  begin(retryId: string): boolean {
    const record = this.record;
    if (!record || record.retryId !== retryId || record.phase !== 'waiting') return false;
    this.clearTimer(record);
    record.phase = 'running';
    record.nextAt = undefined;
    return true;
  }

  /** 统一撤销出口：清定时器 + 清登记 + 回调（所有终态都走这里）。 */
  cancel(reason: RetryCancelReason, opts: { notify?: boolean } = {}): void {
    const record = this.record;
    if (!record) return;
    this.clearTimer(record);
    this.record = undefined;
    this.hooks.onCancelled?.(record, reason, opts.notify !== false);
  }

  /** `turn.ended` 等终态出口的别名义（语义与 cancel 完全相同，仅为可读性）。 */
  settle(reason: RetryCancelReason, opts: { notify?: boolean } = {}): void {
    this.cancel(reason, opts);
  }

  /**
   * 引擎自行恢复（重试回合以 end_turn/background 正常收尾）：清定时器 + 清状态后
   * 发 `onRecovered`。**刻意不走 `cancel`** —— 渲染层的 recovered 与 cancelled
   * 是两种语义，把恢复当取消会多发一条取消事件。
   */
  recover(): void {
    const record = this.detach();
    if (record) this.hooks.onRecovered?.(record);
  }

  /** 进程退出等「不发任何事件」的终态出口：只清定时器与状态，不回调。 */
  dispose(): void {
    this.detach();
  }

  get(): RetryRecord | undefined {
    return this.record;
  }

  private detach(): RetryRecord | undefined {
    const record = this.record;
    if (!record) return undefined;
    this.clearTimer(record);
    this.record = undefined;
    return record;
  }

  private schedule(record: RetryRecord, config: RetryChainConfig, cause: 'start' | 'fail'): void {
    let delayMs: number;
    if (record.explicitDelayMs !== undefined) {
      // 上游显式给出的 Retry-After 只做轻微正向防惊群抖动，绝不向下穿破下限、绝不叠加 2^n 放大。
      const floorMs = Math.max(1_000, Math.round(record.explicitDelayMs));
      const upJitter = Math.min(0.1, Math.max(0, Number.isFinite(config.jitterRatio) ? config.jitterRatio : 0.1));
      delayMs = Math.round(floorMs * (1 + Math.random() * upJitter));
      record.explicitDelayMs = undefined;
    } else {
      const baseDelayMs = record.baseDelayMs ?? config.initialDelayMs;
      delayMs = retryDelayMs(
        record.attempt,
        baseDelayMs,
        Math.max(config.maxDelayMs, baseDelayMs),
        config.jitterRatio,
      );
    }
    const nextAt = this.hooks.now() + delayMs;
    const epoch = ++this.timerEpoch;
    record.nextAt = nextAt;
    record.timer = this.hooks.setTimeout(() => {
      // 代际校验：撤销/替换后旧定时器即使已入队也不得触发；`epoch` 还覆盖
      // 「同一链 fail 重排期」——旧回调已入队（clearTimeout 无效）时不得提前 fire。
      if (this.record !== record || this.timerEpoch !== epoch || record.phase !== 'waiting') return;
      this.hooks.onFire?.(record);
    }, delayMs);
    this.hooks.onScheduled?.(record, delayMs, cause);
  }

  private clearTimer(record: RetryRecord): void {
    if (record.timer !== undefined) {
      this.hooks.clearTimeout(record.timer);
      record.timer = undefined;
    }
    // 即使 clearTimeout 无法撤回已入队的回调，也让旧代回调在 token 校验处失效。
    this.timerEpoch += 1;
  }
}

export type StepRetryPhase = 'scheduled' | 'started' | 'recovered' | 'cancelled' | 'exhausted';

export interface StepRetryRecord {
  retryId: string;
  stepId: string;
  wireTurnId: string;
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  message?: string;
  source?: 'client' | 'engine' | 'provider';
  phase: StepRetryPhase;
  emitted: Set<StepRetryPhase>;
}

export interface StepRetryScheduleInput {
  retryId: string;
  stepId: string;
  wireTurnId: string;
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  message?: string;
  source?: 'client' | 'engine' | 'provider';
}

export interface StepRetryRecoverTurnResult {
  /** 本波中应向外广播 `recovered` 的首条现役链；已被新链替代的旧链静默置态。 */
  notified?: StepRetryRecord;
  settledCount: number;
}

/**
 * 步级多链重试台账（由 Kimi KAP 等步级重试引擎与共享生命周期内核复用）：
 *  - 同 `retryId` 幂等去重；
 *  - 支持同 `stepId` 多代链并行登记，但 `byStep` 指向最新现役链；
 *  - 按回合聚合 `recoverTurn` / `cancel` 时每波至多通知一条（防渲染层重复出队）。
 */
export class StepRetryLedger {
  private readonly records = new Map<string, StepRetryRecord>();
  private readonly byStep = new Map<string, string>();

  schedule(input: StepRetryScheduleInput): StepRetryRecord | undefined {
    if (this.records.has(input.retryId)) return undefined;
    const record: StepRetryRecord = {
      retryId: input.retryId,
      stepId: input.stepId,
      wireTurnId: input.wireTurnId,
      attempt: input.attempt,
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
      ...(input.message === undefined ? {} : { message: input.message }),
      ...(input.source === undefined ? {} : { source: input.source }),
      phase: 'scheduled',
      emitted: new Set<StepRetryPhase>(['scheduled']),
    };
    this.records.set(input.retryId, record);
    this.byStep.set(input.stepId, input.retryId);
    return record;
  }

  start(stepId: string): StepRetryRecord | undefined {
    const record = this.getByStep(stepId);
    if (!record || record.phase !== 'scheduled') return undefined;
    record.phase = 'started';
    record.emitted.add('started');
    return record;
  }

  recoverStep(stepId: string): StepRetryRecord | undefined {
    const record = this.getByStep(stepId);
    if (!record || record.phase === 'recovered' || record.phase === 'exhausted') return undefined;
    record.phase = 'recovered';
    record.emitted.add('recovered');
    if (this.byStep.get(record.stepId) === record.retryId) {
      this.byStep.delete(record.stepId);
    }
    return record;
  }

  recoverTurn(wireTurnId: string): StepRetryRecoverTurnResult {
    let notified: StepRetryRecord | undefined;
    let settledCount = 0;
    for (const record of this.records.values()) {
      if (record.wireTurnId !== wireTurnId) continue;
      if (record.phase !== 'scheduled' && record.phase !== 'started') continue;
      const isCurrent = this.byStep.get(record.stepId) === record.retryId;
      record.phase = 'recovered';
      record.emitted.add('recovered');
      settledCount += 1;
      if (isCurrent) this.byStep.delete(record.stepId);
      if (!notified && isCurrent) {
        notified = record;
      }
    }
    return { ...(notified === undefined ? {} : { notified }), settledCount };
  }

  cancel(wireTurnId?: string): StepRetryRecord | undefined {
    let notified: StepRetryRecord | undefined;
    const settled = new Set<string>();
    for (const record of this.records.values()) {
      if (wireTurnId !== undefined && record.wireTurnId !== wireTurnId) continue;
      if (record.phase !== 'scheduled' && record.phase !== 'started') continue;
      record.phase = 'cancelled';
      record.emitted.add('cancelled');
      settled.add(record.retryId);
      if (!notified) notified = record;
    }
    for (const [stepId, retryId] of [...this.byStep]) {
      if (settled.has(retryId)) this.byStep.delete(stepId);
    }
    return notified;
  }

  exhaustTurn(wireTurnId: string): StepRetryRecord[] {
    const exhausted: StepRetryRecord[] = [];
    for (const record of this.records.values()) {
      if (record.wireTurnId !== wireTurnId) continue;
      if (record.phase === 'recovered' || record.phase === 'exhausted') continue;
      record.phase = 'exhausted';
      record.emitted.add('exhausted');
      if (this.byStep.get(record.stepId) === record.retryId) {
        this.byStep.delete(record.stepId);
      }
      exhausted.push(record);
    }
    return exhausted;
  }

  get(retryId: string): StepRetryRecord | undefined {
    return this.records.get(retryId);
  }

  getByStep(stepId: string): StepRetryRecord | undefined {
    const retryId = this.byStep.get(stepId);
    return retryId ? this.records.get(retryId) : undefined;
  }

  hasStep(stepId: string): boolean {
    return this.byStep.has(stepId);
  }

  values(): IterableIterator<StepRetryRecord> {
    return this.records.values();
  }

  clear(): void {
    this.records.clear();
    this.byStep.clear();
  }
}
