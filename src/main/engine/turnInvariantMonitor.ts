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
 *
 * 审计指纹只按 `code`（同一会话同一个 code 只记一次，后续同码计数汇总），id/字段
 * 进 log data；台账与去重集合在 ledger 内全部有界。刻意不做的事：不 finalize、
 * 不抛错、不改变任何事件 —— 判定错误的代价必须只是一条可观测记录。
 */
import type { EngineEvent, EngineId } from '@shared/types';

import { log } from '../log/logger';
import { compatAudit } from './compatAudit';
import {
  createInvariantLedger,
  isRuntimeInvariantCode,
  type TurnInvariantLedger,
  type TurnInvariantViolation as LedgerViolation,
} from './turnInvariantLedger';

export type { TurnInvariantCode } from './turnInvariantLedger';
export type TurnInvariantViolation = LedgerViolation;

export type TurnInvariantViolationHandler = (
  sessionId: string,
  engine: EngineId | undefined,
  violation: TurnInvariantViolation,
) => void;

export interface TurnInvariantMonitorOptions {
  /** dev 构建的控制台高亮；缺省按 NODE_ENV==='development'（测试/生产默认关）。 */
  consoleHighlight?: boolean;
  onRuntimeViolation?: TurnInvariantViolationHandler;
  onSilentInvariant?: TurnInvariantViolationHandler;
}

export class TurnInvariantMonitor {
  private readonly ledger: TurnInvariantLedger;
  private readonly consoleHighlight: boolean;
  private onRuntimeViolation: TurnInvariantViolationHandler | undefined;
  private onSilentInvariant: TurnInvariantViolationHandler | undefined;
  private readonly silentFinalizeReported = new Set<string>();

  constructor(options: TurnInvariantMonitorOptions = {}) {
    this.consoleHighlight = options.consoleHighlight ?? process.env.NODE_ENV === 'development';
    this.onRuntimeViolation = options.onRuntimeViolation;
    this.onSilentInvariant = options.onSilentInvariant;
    this.ledger = createInvariantLedger({
      retainViolations: false,
      dedupeByCode: true,
      checkUnknownEngineStructure: false,
      onViolation: (violation, context) => {
        if (isRuntimeInvariantCode(violation.code)) {
          this.surface(context.sessionId, context.engine, violation);
          this.onRuntimeViolation?.(context.sessionId, context.engine, violation);
        } else {
          this.onSilentInvariant?.(context.sessionId, context.engine, violation);
        }
      },
    });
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
