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

export interface TurnInvariantMonitorOptions {
  /** dev 构建的控制台高亮；缺省按 NODE_ENV==='development'（测试/生产默认关）。 */
  consoleHighlight?: boolean;
}

export class TurnInvariantMonitor {
  private readonly ledger: TurnInvariantLedger;
  private readonly consoleHighlight: boolean;

  constructor(options: TurnInvariantMonitorOptions = {}) {
    this.consoleHighlight = options.consoleHighlight ?? process.env.NODE_ENV === 'development';
    this.ledger = createInvariantLedger({
      retainViolations: false,
      dedupeByCode: true,
      checkUnknownEngineStructure: false,
      onViolation: (violation, context) => {
        this.surface(context.sessionId, context.engine, violation);
      },
    });
  }

  observe(sessionId: string, engine: EngineId | undefined, event: EngineEvent): void {
    this.ledger.observe(sessionId, event, engine);
  }

  /** 会话关闭/换引擎：清状态与违例，不留 tombstone；新代 pre-turn 帧可正常建 state。 */
  reset(sessionId: string): void {
    this.ledger.reset(sessionId);
  }

  /** 拆除会话（delete/dispose）：留短 TTL tombstone，期间迟到帧记 `event.after-close`。 */
  forget(sessionId: string): void {
    this.ledger.forget(sessionId);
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
