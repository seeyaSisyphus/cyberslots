/**
 * TurnInvariantMonitor — 回合不变量的**运行时**门面（生产侧）。
 *
 * 状态机只有一份：`turnInvariantLedger.ts`（测试基建 `EngineInvariantMonitor`
 * 包装的是同一个类）。本模块只做两件事：
 *   · `observe/reset/forget` 转给 ledger；
 *   · 只 surfacing `RUNTIME_CODES`（事件时、跨引擎普适）—— `log.warn` +
 *     `compatAudit.record(engine, 'protocol-mismatch', code, …)`；finalize /
 *     background-close 类规则留在 CI，生产不刷审计。
 *
 * 会话生命周期：close / rehome 调 `reset`（清 state，留待新代 pre-turn 帧重建；
 * 不留 tombstone）；delete / dispose 调 `forget`（短 TTL tombstone，迟到旧代帧
 * 才记 `event.after-close`）。生产不调用 ledger 的 `seal`（那是测试门面的永久封口）。
 * `dispose()` 注销 compatAudit 订阅（KAP tombstone 冲突经审计通道路由进台账）。
 *
 * 审计指纹只按 `code`（同一会话同一个 code 只记一次，后续同码计数汇总），id/字段
 * 进 log data；台账与去重集合在 ledger 内全部有界。刻意不做的事：不 finalize、
 * 不抛错、不改变任何事件 —— 判定错误的代价必须只是一条可观测记录。
 */
import { engineManifest } from '@shared/engines';
import type { EngineEvent, EngineId } from '@shared/types';

import { log } from '../log/logger';
import { compatAudit, type CompatAuditNotification } from './compatAudit';
import type { UsageTimingProfile } from './ir';
import {
  createInvariantLedger,
  isRuntimeInvariantCode,
  type SteerAcceptInput,
  type SteerInvariantProfile,
  type TurnInvariantLedger,
  type TurnInvariantViolation as LedgerViolation,
} from './turnInvariantLedger';

export type { TurnInvariantCode } from './turnInvariantLedger';
export type { SteerAcceptInput, SteerInvariantProfile } from './turnInvariantLedger';
export type TurnInvariantViolation = LedgerViolation;

export type TurnInvariantViolationHandler = (
  sessionId: string,
  engine: EngineId | undefined,
  violation: TurnInvariantViolation,
) => void;

export interface TurnInvariantMonitorOptions {
  /** dev 构建的控制台高亮；缺省按 NODE_ENV==='development'（测试/生产默认关）。 */
  consoleHighlight?: boolean;
  /** 静态 steer 画像（单引擎/测试）；优先于 `steerProfileOf`。 */
  steerProfile?: SteerInvariantProfile;
  /** 按会话解析 `ProtocolProfile.steer`（生产由 SessionManager 接线）。 */
  steerProfileOf?: (sessionId: string, engine: EngineId | undefined) => SteerInvariantProfile | undefined;
  /** 静态用量计时画像（单引擎/测试）；优先于 `usageTimingProfileOf`。 */
  usageTimingProfile?: UsageTimingProfile;
  /** 按会话解析 `ProtocolProfile.usage.timing`（生产由 SessionManager 接线）。 */
  usageTimingProfileOf?: (sessionId: string, engine: EngineId | undefined) => UsageTimingProfile | undefined;
  /** 是否检查 `usage.timing-conservation`（默认 true）。 */
  checkTimingConservation?: boolean;
  /** 是否检查 `wall - (api + busy) > tolerance` 下界亏空（默认 true；生产运行时仅检物理超界）。 */
  checkTimingDeficit?: boolean;
  onRuntimeViolation?: TurnInvariantViolationHandler;
  onSilentInvariant?: TurnInvariantViolationHandler;
}

export class TurnInvariantMonitor {
  private readonly ledger: TurnInvariantLedger;
  private readonly consoleHighlight: boolean;
  private onRuntimeViolation: TurnInvariantViolationHandler | undefined;
  private onSilentInvariant: TurnInvariantViolationHandler | undefined;
  private readonly silentFinalizeReported = new Set<string>();
  private unsubscribeAudit: (() => void) | undefined;
  private disposed = false;

  constructor(options: TurnInvariantMonitorOptions = {}) {
    this.consoleHighlight = options.consoleHighlight ?? process.env.NODE_ENV === 'development';
    this.onRuntimeViolation = options.onRuntimeViolation;
    this.onSilentInvariant = options.onSilentInvariant;
    this.ledger = createInvariantLedger({
      retainViolations: false,
      dedupeByCode: true,
      checkUnknownEngineStructure: false,
      ...(options.steerProfile === undefined ? {} : { steerProfile: options.steerProfile }),
      ...(options.steerProfileOf === undefined ? {} : { steerProfileOf: options.steerProfileOf }),
      ...(options.usageTimingProfile === undefined ? {} : { usageTimingProfile: options.usageTimingProfile }),
      ...(options.usageTimingProfileOf === undefined ? {} : { usageTimingProfileOf: options.usageTimingProfileOf }),
      ...(options.checkTimingConservation === undefined
        ? {}
        : { checkTimingConservation: options.checkTimingConservation }),
      ...(options.checkTimingDeficit === undefined
        ? {}
        : { checkTimingDeficit: options.checkTimingDeficit }),
      onViolation: (violation, context) => {
        if (isRuntimeInvariantCode(violation.code)) {
          this.surface(context.sessionId, context.engine, violation);
          this.onRuntimeViolation?.(context.sessionId, context.engine, violation);
        } else {
          this.onSilentInvariant?.(context.sessionId, context.engine, violation);
        }
      },
    });
    // KAP 的 tombstone 冲突只走 compatAudit（不是 EngineEvent）：订阅审计通道，
    // 按 sessionId 路由到同一本台账，让「生产可达」不是一句注释。
    this.unsubscribeAudit = compatAudit.subscribe((entry) => this.onCompatAudit(entry));
  }

  /** 注销审计订阅（SessionManager.disposeAll 调用）；幂等，不影响已观测状态。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeAudit?.();
    this.unsubscribeAudit = undefined;
    this.silentFinalizeReported.clear();
  }

  private onCompatAudit(entry: CompatAuditNotification): void {
    try {
      if (this.disposed) return;
      // tombstone 冲突是 KAP 私有状态机的审计 kind：非 KAP 文档通道的引擎即使
      // 偶发同名 kind（或别处复用字符串）也无从解释，按能力面过滤而不是引擎 id 字面量。
      if (engineManifest(entry.engine)?.documentChannel !== 'kimiKap') return;
      if (entry.kind !== 'interaction-tombstone-replay-conflict') return;
      const summary = entry.raw;
      if (summary === null || typeof summary !== 'object') return;
      const fields = summary as Readonly<Record<string, unknown>>;
      const sessionId = typeof fields.sessionId === 'string' ? fields.sessionId : '';
      // 没有会话归属就无法路由（也绝不把正文当 id 猜）：静默丢弃，不误记到别的会话。
      if (sessionId === '') return;
      const detail: Record<string, string | number> = {};
      if (typeof fields.id === 'string') detail.requestId = fields.id;
      if (typeof fields.kind === 'string') detail.interactionKind = fields.kind;
      if (typeof fields.source === 'string') detail.source = fields.source;
      if (typeof fields.count === 'number') detail.count = fields.count;
      this.ledger.observeInteractionTombstoneReplayConflict(sessionId, entry.engine, detail);
    } catch {
      /* 审计消费者失败必须 fail-open：业务流与其它监听器不受影响。 */
    }
  }

  setViolationHandlers(handlers: {
    onRuntimeViolation?: TurnInvariantViolationHandler;
    onSilentInvariant?: TurnInvariantViolationHandler;
  }): void {
    this.onRuntimeViolation = handlers.onRuntimeViolation;
    this.onSilentInvariant = handlers.onSilentInvariant;
  }

  observe(sessionId: string, engine: EngineId | undefined, event: EngineEvent): void {
    this.ledger.observe(sessionId, event, engine);
  }

  /** 只读查询会话当前是否仍有未闭合回合（不建新状态，不改变 LRU 顺序）。 */
  hasOpenTurns(sessionId: string): boolean {
    return this.ledger.hasOpenTurns(sessionId);
  }

  /** 登记已被引擎受理的 steer（与 `steer.confirmed` 同一 messageId）。 */
  noteSteerAccepted(sessionId: string, messageId: string, input: Omit<SteerAcceptInput, 'messageId'> = {}): void {
    this.ledger.noteSteerAccepted(sessionId, messageId, input);
  }

  /** 派发被拒/异常时回滚未确认的预登记条目。 */
  rollbackSteerAccepted(sessionId: string, messageId: string): void {
    this.ledger.rollbackSteerAccepted(sessionId, messageId);
  }

  /** 同步适配器代次：换代后旧代确认/回显按 stale 处理。 */
  noteSteerEpoch(sessionId: string, epoch: number): void {
    this.ledger.noteSteerEpoch(sessionId, epoch);
  }

  /**
   * 9 条终局/闭环不变量在会话关闭或长静默时静默评估：只取证（onSilentInvariant），
   * 不进 compatAudit、不弹窗、不打扰用户。
   */
  evaluateSilentFinalize(sessionId: string, engine?: EngineId): readonly TurnInvariantViolation[] {
    const report = this.ledger.finalize(sessionId);
    for (const violation of report.violations) {
      const key = `${sessionId}\u0000${violation.code}`;
      if (this.silentFinalizeReported.has(key)) continue;
      this.silentFinalizeReported.add(key);
      while (this.silentFinalizeReported.size > 256) {
        const oldest = this.silentFinalizeReported.values().next().value;
        if (oldest === undefined) break;
        this.silentFinalizeReported.delete(oldest);
      }
      this.onSilentInvariant?.(sessionId, engine, violation);
    }
    return report.violations;
  }

  /** 会话关闭/换引擎：清状态与违例，不留 tombstone；新代 pre-turn 帧可正常建 state。 */
  reset(sessionId: string): void {
    this.clearSilentFinalizeDedupe(sessionId);
    this.ledger.reset(sessionId);
  }

  /** 拆除会话（delete/dispose）：留短 TTL tombstone，期间迟到帧记 `event.after-close`。 */
  forget(sessionId: string): void {
    this.clearSilentFinalizeDedupe(sessionId);
    this.ledger.forget(sessionId);
  }

  private clearSilentFinalizeDedupe(sessionId: string): void {
    for (const key of [...this.silentFinalizeReported]) {
      if (key.startsWith(`${sessionId}\u0000`)) this.silentFinalizeReported.delete(key);
    }
  }

  private surface(
    sessionId: string,
    engine: EngineId | undefined,
    violation: LedgerViolation,
  ): void {
    if (!isRuntimeInvariantCode(violation.code)) return;
    const data = { sessionId, engine, code: violation.code, ...violation.detail };
    log.warn('engine.invariant', 'turn invariant violated', data);
    if (this.consoleHighlight) {
      // dev 构建的显式高亮（生产只落 compat-audit 指纹；这里不落正文）。
      console.warn('[engine-invariant]', violation.code, data);
    }
    if (engine === undefined) return;
    compatAudit.record(engine, 'protocol-mismatch', violation.code, {
      sessionId,
      ...violation.detail,
    });
  }
}
