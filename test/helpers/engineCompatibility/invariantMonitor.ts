/**
 * 跨引擎 `EngineEvent` 不变量监视器（仅测试基建）。
 *
 * 状态机只有一份：`src/main/engine/turnInvariantLedger.ts`。本文件是测试门面，
 * 只补 `eventIndex` / `finalize` / background 快照 / `notePermissionAnswer` 这些
 * driver 需要的观测口；生产 `TurnInvariantMonitor` 包装的是同一个 ledger。
 *
 * 用法：
 *   const monitor = new EngineInvariantMonitor();
 *   monitor.notePermissionAnswer(requestId, optionId, note); // driver 调 adapter 前
 *   for (const event of events) monitor.observe(event);
 *   monitor.seal('dispose');              // 适配器销毁后，迟到旧代帧到此为止
 *   const report = monitor.finalize();
 *   expect(report.violations).toEqual([]);
 *
 * `seal` 是测试门面的**永久**封口（生产不用；生产 close/rehome 走 ledger.reset，
 * delete/dispose 走 ledger.forget）。`finalize()` 只读当前台账，不改变状态，可重复
 * 调用。默认不要求后台任务归零（后台任务可以合法跨回合存活）；需要严格静默场景时传
 * `{ requireBackgroundQuiescence: true }`。
 */
import type { ToolTerminalSemantics } from '@shared/engineCapabilities';
import type { EngineEvent, EngineId } from '@shared/types';
import type { UsageTimingProfile } from '../../../src/main/engine/ir';

import {
  createInvariantLedger,
  type TurnInvariantCode,
  type TurnInvariantLedger,
  type TurnInvariantReport,
  type TurnInvariantViolation,
} from '../../../src/main/engine/turnInvariantLedger';

export type {
  ActiveRetryRef,
  InvariantDetail,
  InvariantDetailValue,
  PermissionAnswerRef,
  PermissionOptionValue,
} from '../../../src/main/engine/turnInvariantLedger';

export type EngineInvariantCode = TurnInvariantCode;
export type InvariantViolation = TurnInvariantViolation;
export type EngineInvariantReport = TurnInvariantReport;

export interface EngineInvariantMonitorOptions {
  /** 默认 false：后台任务/待接续结果可以合法跨回合存活。true 时 finalize
   *  把存活计数或未结算任务记为违例（用于要求「完全静默」的场景）。 */
  requireBackgroundQuiescence?: boolean;
  /** 引擎 id：决定「终态必须自带开卡结构」是否适用。dsh/kimi/omp 已在适配器侧
   *  保证；claude 等依赖 messageFold 合并（终态只回纯文本），raw-event 判据会误报。
   *  缺省 = 全量检查（保持既有测试语义）。 */
  engine?: EngineId;
  /** 显式帧语义声明（优先于按 engine 查 `TOOL_TERMINAL_SEMANTICS`）。 */
  toolTerminalSemantics?: ToolTerminalSemantics;
  /** 用量计时画像覆盖（测试可注入）。 */
  usageTimingProfile?: UsageTimingProfile;
  /** 无虚拟时钟的录播线回放可跳过 `usage.timing-conservation`（录制 apiMs vs 瞬时 CPU 墙钟）。 */
  skipTimingConservation?: boolean;
}

const TEST_SESSION_ID = 'engine-invariant-monitor';

export class EngineInvariantMonitor {
  private readonly ledger: TurnInvariantLedger;
  private readonly engine?: EngineId;

  constructor(options: EngineInvariantMonitorOptions = {}) {
    this.engine = options.engine;
    this.ledger = createInvariantLedger({
      engine: options.engine,
      toolTerminalSemantics: options.toolTerminalSemantics,
      requireBackgroundQuiescence: options.requireBackgroundQuiescence ?? false,
      retainViolations: true,
      dedupeByCode: false,
      checkUnknownEngineStructure: options.engine === undefined,
      ...(options.usageTimingProfile === undefined ? {} : { usageTimingProfile: options.usageTimingProfile }),
      ...(options.skipTimingConservation === true ? { checkTimingConservation: false } : {}),
    });
  }

  get isSealed(): boolean {
    return this.ledger.isSealed(TEST_SESSION_ID);
  }

  /** driver 调 adapter.answerPermission 前先登记；resolved 必须回带同一 optionId/note。 */
  notePermissionAnswer(requestId: string, optionId?: string | string[], note?: string): void {
    this.ledger.notePermissionAnswer(TEST_SESSION_ID, requestId, optionId, note);
  }

  /** 登记已被引擎受理的 steer；生产与测试驱动共用同一 ledger。 */
  noteSteerAccepted(
    _sessionId: string,
    messageId: string,
    input: Parameters<TurnInvariantLedger['noteSteerAccepted']>[2] = {},
  ): void {
    this.ledger.noteSteerAccepted(TEST_SESSION_ID, messageId, input);
  }

  rollbackSteerAccepted(_sessionId: string, messageId: string): void {
    this.ledger.rollbackSteerAccepted(TEST_SESSION_ID, messageId);
  }

  noteSteerEpoch(_sessionId: string, epoch: number): void {
    this.ledger.noteSteerEpoch(TEST_SESSION_ID, epoch);
  }

  /** 逐帧观测。seal/dispose 之后只报 `event.after-seal`，不再改台账。 */
  observe(event: EngineEvent): void {
    this.ledger.observe(TEST_SESSION_ID, event, this.engine);
  }

  /** 适配器销毁/退役后调用：此后任何帧都记 `event.after-seal`。 */
  seal(reason = 'sealed'): void {
    this.ledger.seal(TEST_SESSION_ID, reason);
  }

  /** `seal('disposed')` 的别名，便于驱动按适配器生命周期命名。 */
  dispose(): void {
    this.seal('disposed');
  }

  /** 观测期违例（不含 finalize 现场检查产生的违例）。 */
  get violations(): readonly InvariantViolation[] {
    return this.ledger.violations(TEST_SESSION_ID);
  }

  /** 只读收尾报告；可重复调用，结果只取决于当前台账。 */
  finalize(): EngineInvariantReport {
    return this.ledger.finalize(TEST_SESSION_ID);
  }
}
