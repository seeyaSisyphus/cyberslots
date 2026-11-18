/**
 * TurnInvariantLedger — 回合不变量的唯一状态机（生产运行时 + 兼容性测试共用）。
 *
 * 这里只消费适配器对外的 `EngineEvent`，不读取适配器私有状态，也不做 IO：
 *   · 生产 `TurnInvariantMonitor` 把 `observe/reset/forget` 转给本台账，只 surfacing
 *     事件时、跨引擎普适的 `RUNTIME_CODES`；
 *   · `test/helpers/engineCompatibility/invariantMonitor.ts` 是它的测试门面，额外暴露
 *     `eventIndex` / `finalize` / background 快照 / `notePermissionAnswer`。
 *
 * 会话生命周期只有两条路：`reset`（close/rehome，清状态且**不留 tombstone**）与
 * `forget`（delete/dispose，清状态并留短 TTL tombstone，迟到帧记 `event.after-close`）。
 * `seal` 只给测试门面做永久封口，生产不使用。
 *
 * 状态一律有界（长时间运行的主进程不能按会话寿命积累）：
 *   · turn：活跃 `openTurns` + 最近 `INVARIANT_TURN_WINDOW` 个 started/ended 环 +
 *     `endedHighWater`；窗口外的迟到终态记 `turn.ended.stale`，不误判 `before-start`；
 *   · tool：活跃卡最多 `INVARIANT_MAX_ACTIVE_TOOLS`（LRU），终态进 LRU
 *     （`previous` 保留给结构检查）；`turn.ended` 会清掉该回合非后台的 in_progress 卡；
 *   · `offeredOptions` / `reported` / 权限应答 / 后台任务集合 / 会话状态均为有界 Map/Set；
 *   · 会话 LRU 驱逐时保留紧凑 tombstone（open turns + started/ended 高水位 + 活跃
 *     工具 id），迟到 `turn.ended` 归类为 stale/duplicate，不误判 `before-start`；
 *   · `forget` 后留短 TTL tombstone，迟到帧仍能记 `event.after-close`。
 *
 * `observe` 对内部处理全程 fail-open：畸形帧只累加 `monitor.error` 计数，绝不把异常
 * 反抛给会话链路。
 *
 * 终态判据统一走 `@shared/workflowSettle.isTerminalToolStatus`；「终态必须自带开卡结构」
 * 从能力/帧语义真源 `@shared/engineCapabilities.toolTerminalCarriesStructure` 或显式
 * `toolTerminalSemantics` 声明读取（阶段 3 全引擎迁入 Canonical IR 后将彻底退场）。
 */
import { isActiveBackgroundTask } from '@shared/backgroundTask';
import {
  toolTerminalCarriesStructure,
  type ToolTerminalSemantics,
} from '@shared/engineCapabilities';
import { ASK_BACK_OPTION_ID, type EngineEvent, type EngineId } from '@shared/types';
import { isTerminalToolStatus } from '@shared/workflowSettle';

export const INVARIANT_TURN_WINDOW = 64;
export const INVARIANT_MAX_OPEN_TURNS = 128;
export const INVARIANT_MAX_ACTIVE_TOOLS = 512;
export const INVARIANT_MAX_TERMINAL_TOOLS = 256;
export const INVARIANT_MAX_ACTIVE_RETRIES = 64;
export const INVARIANT_MAX_OFFERED_OPTIONS = 64;
export const INVARIANT_MAX_PERMISSION_ANSWERS = 64;
export const INVARIANT_MAX_REPORTED = 128;
export const INVARIANT_MAX_SESSIONS = 64;
export const INVARIANT_MAX_RETIRED_SESSIONS = 64;
/** 会话被 LRU 驱逐后保留的紧凑 tombstone 数（> 会话上限，覆盖轮换窗口）。 */
export const INVARIANT_MAX_EVICTED_SESSIONS = 256;
/** 每个驱逐 tombstone 记录的活跃工具 id 数（只用于抑制迟到终态的误判）。 */
export const INVARIANT_MAX_EVICTED_TOOL_IDS = 64;
export const INVARIANT_MAX_BACKGROUND_TASKS = 512;
export const INVARIANT_MAX_RETAINED_VIOLATIONS = 2_000;
export const INVARIANT_RETIRED_TTL_MS = 5 * 60_000;

export type TurnInvariantCode =
  | 'turn.started.duplicate'
  | 'turn.ended.before-start'
  | 'turn.ended.duplicate'
  | 'turn.ended.stale'
  | 'turn.retry.unsettled-at-turn-end'
  | 'turn.retry.settled-after-turn-end'
  | 'turn.retry.active-at-finalize'
  | 'turn.open-at-finalize'
  | 'tool.structure-lost'
  | 'tool.in-progress-at-turn-end'
  | 'permission.option-not-offered'
  | 'permission.resolved.answer-mismatch'
  | 'permission.answer.unresolved-at-finalize'
  | 'background.status.negative'
  | 'background.task.settled-duplicate'
  | 'background.status.active-at-finalize'
  | 'background.task.open-at-finalize'
  | 'session.status.activity-after-idle'
  | 'event.after-close'
  | 'event.after-seal';

export type InvariantCodeDisposition = 'runtime' | 'ci-only';

/** 全量规则码/处置表：新增规则必须先在这里登记，`RUNTIME_CODES` / `CI_ONLY_CODES`
 *  由它派生，避免三处名单漂移。`runtime` = 事件时、跨引擎普适（生产 surfacing）；
 *  `ci-only` = finalize / background-close / 封口类，生产只留在测试与 CI。 */
export const INVARIANT_CODE_DISPOSITION: Readonly<
  Record<TurnInvariantCode, InvariantCodeDisposition>
> = {
  'turn.started.duplicate': 'runtime',
  'turn.ended.before-start': 'runtime',
  'turn.ended.duplicate': 'runtime',
  'turn.ended.stale': 'runtime',
  'turn.retry.unsettled-at-turn-end': 'runtime',
  'turn.retry.settled-after-turn-end': 'runtime',
  'turn.retry.active-at-finalize': 'ci-only',
  'turn.open-at-finalize': 'ci-only',
  'tool.structure-lost': 'runtime',
  'tool.in-progress-at-turn-end': 'runtime',
  'permission.option-not-offered': 'runtime',
  'permission.resolved.answer-mismatch': 'ci-only',
  'permission.answer.unresolved-at-finalize': 'ci-only',
  'background.status.negative': 'runtime',
  'background.task.settled-duplicate': 'ci-only',
  'background.status.active-at-finalize': 'ci-only',
  'background.task.open-at-finalize': 'ci-only',
  'session.status.activity-after-idle': 'runtime',
  'event.after-close': 'ci-only',
  'event.after-seal': 'ci-only',
};

/** 全量规则码（处置表的键；测试据此断言 RUNTIME ∪ CI_ONLY 完整且互斥）。 */
const ALL_CODE_LIST: readonly TurnInvariantCode[] = Object.keys(
  INVARIANT_CODE_DISPOSITION,
) as TurnInvariantCode[];
export const ALL_INVARIANT_CODES: ReadonlySet<TurnInvariantCode> = new Set(ALL_CODE_LIST);

function codesWithDisposition(disposition: InvariantCodeDisposition): ReadonlySet<TurnInvariantCode> {
  return new Set(
    ALL_CODE_LIST.filter((code) => INVARIANT_CODE_DISPOSITION[code] === disposition),
  );
}

/** 事件时、跨引擎普适的规则：生产运行时 surfacing（log.warn + compatAudit）。 */
export const RUNTIME_CODES: ReadonlySet<TurnInvariantCode> = codesWithDisposition('runtime');

/** finalize / background-close / 测试专用规则：只留在 CI，生产不 surfacing。 */
export const CI_ONLY_CODES: ReadonlySet<TurnInvariantCode> = codesWithDisposition('ci-only');

export function isRuntimeInvariantCode(code: TurnInvariantCode): boolean {
  return RUNTIME_CODES.has(code);
}

export type InvariantDetailValue =
  | string
  | number
  | boolean
  | null
  | readonly (string | number | boolean | null)[];

export type InvariantDetail = Readonly<Record<string, InvariantDetailValue>>;

export interface TurnInvariantViolation {
  code: TurnInvariantCode;
  /** 0 基观测序号；finalize 时产生的违例为 null。 */
  eventIndex: number | null;
  /** 触发帧的类型；finalize 时产生的违例为 null。 */
  eventType: EngineEvent['type'] | null;
  detail: InvariantDetail;
}

export interface ActiveRetryRef {
  turnId: number;
  retryId: string;
}

export type PermissionOptionValue = string | readonly string[] | null;

export interface PermissionAnswerRef {
  requestId: string;
  optionId: PermissionOptionValue;
  note: string | null;
}

export interface TurnInvariantReport {
  ok: boolean;
  violations: readonly TurnInvariantViolation[];
  openTurns: readonly number[];
  activeRetries: readonly ActiveRetryRef[];
  unsettledPermissions: readonly PermissionAnswerRef[];
  background: {
    alive: number;
    pending: number;
    openTaskIds: readonly string[];
  };
}

export interface TurnInvariantLedgerStats {
  sessions: number;
  retired: number;
  evictedSessions: number;
  openTurns: number;
  recentStarted: number;
  recentEnded: number;
  activeTools: number;
  terminalTools: number;
  activeRetries: number;
  offeredOptions: number;
  permissionAnswers: number;
  reported: number;
  /** `reported` 里各 code 的累计出现次数（去重模式下首条之后也计数）。 */
  reportedOccurrences: number;
  settledTaskIds: number;
  openTaskIds: number;
  retainedViolations: number;
  droppedViolations: number;
  /** `monitor.error` 内部计数：observe 内部处理异常次数（不 surface 运行时）。 */
  monitorErrors: number;
}

export interface InvariantViolationContext {
  sessionId: string;
  engine?: EngineId;
}

export interface TurnInvariantLedgerOptions {
  /** 静态引擎（测试门面用）：决定结构检查是否适用。缺省按 `observe` 的 engine 判定。 */
  engine?: EngineId;
  /** 显式帧语义声明：`'snapshot'` 强制要求终态携带开卡结构；`'fold-merged'` 交给
   *  `messageFold` 保活。指定后优先于按引擎名查找的能力表。 */
  toolTerminalSemantics?: ToolTerminalSemantics;
  /** 仅 `finalize()` 使用：后台存活/未结算任务也记违例（严格静默场景）。 */
  requireBackgroundQuiescence?: boolean;
  /** 是否保留逐帧违例供测试断言。生产传 false（只走 `onViolation`）。默认 true。 */
  retainViolations?: boolean;
  /** 同一会话内同一个 code 只产出一次，后续同码只累加计数（生产审计指纹按 code）。
   *  默认 false（测试看逐帧）。 */
  dedupeByCode?: boolean;
  /** 引擎未知时是否仍做结构检查（测试门面默认 true，生产默认 false）。 */
  checkUnknownEngineStructure?: boolean;
  onViolation?: (violation: TurnInvariantViolation, context: InvariantViolationContext) => void;
  now?: () => number;
}

interface ToolCardState {
  turnId: number;
  open: boolean;
  background: boolean;
  locations?: readonly string[];
  hasDiff: boolean;
}

interface SessionState {
  openTurns: Map<number, true>;
  recentStarted: Set<number>;
  recentEnded: Set<number>;
  startedHighWater: number | null;
  endedHighWater: number | null;
  activeRetries: Map<string, ActiveRetryRef>;
  activeTools: Map<string, ToolCardState>;
  terminalTools: Map<string, ToolCardState>;
  offeredOptions: Map<string, ReadonlySet<string>>;
  permissionAnswers: Map<string, PermissionAnswerRef>;
  settledTaskIds: Set<string>;
  openTaskIds: Set<string>;
  hostTaskIds: Set<string>;
  backgroundAlive: number;
  backgroundPending: number;
  idle: boolean;
  reported: Map<TurnInvariantCode, number>;
  sealed?: { reason: string; at: number };
}

/** 会话 LRU 驱逐后的紧凑 tombstone：只保留判断迟到终态所需的最小证据。 */
interface EvictedSessionState {
  openTurns: Set<number>;
  recentEnded: Set<number>;
  startedHighWater: number | null;
  endedHighWater: number | null;
  activeToolIds: Set<string>;
  reported: Map<TurnInvariantCode, number>;
}

interface RetiredSession {
  at: number;
  reason: string;
}

const retryKey = (turnId: number, retryId: string): string => `${turnId}\u0000${retryId}`;

function normalizePermissionOptionId(value: string | string[] | undefined): PermissionOptionValue {
  if (value === undefined) return null;
  return Array.isArray(value) ? [...value] : value;
}

function clonePermissionOptionId(value: PermissionOptionValue): PermissionOptionValue {
  return Array.isArray(value) ? [...value] : value;
}

/** 多选按元素值（含顺序）比较。 */
function samePermissionOption(a: PermissionOptionValue, b: PermissionOptionValue): boolean {
  if (a === null || b === null) return a === b;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function touchBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function addBounded<T>(set: Set<T>, value: T, limit: number): void {
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next();
    if (oldest.done) break;
    set.delete(oldest.value);
  }
}

function emptySessionState(): SessionState {
  return {
    openTurns: new Map(),
    recentStarted: new Set(),
    recentEnded: new Set(),
    startedHighWater: null,
    endedHighWater: null,
    activeRetries: new Map(),
    activeTools: new Map(),
    terminalTools: new Map(),
    offeredOptions: new Map(),
    permissionAnswers: new Map(),
    settledTaskIds: new Set(),
    openTaskIds: new Set(),
    hostTaskIds: new Set(),
    backgroundAlive: 0,
    backgroundPending: 0,
    idle: false,
    reported: new Map(),
  };
}

/** `__back__` 是导航、`skip` 是提问卡保留的跳过值：都不是引擎选项，不参与选项校验。 */
const PERMISSION_NAVIGATION_OPTION_IDS: ReadonlySet<string> = new Set([
  ASK_BACK_OPTION_ID,
  'skip',
]);

function compactSessionState(state: SessionState): EvictedSessionState {
  const openTurns = new Set<number>();
  for (const turnId of state.openTurns.keys()) {
    addBounded(openTurns, turnId, INVARIANT_MAX_OPEN_TURNS);
  }
  const activeToolIds = new Set<string>();
  for (const [toolCallId, card] of state.activeTools) {
    if (!card.open) continue;
    addBounded(activeToolIds, toolCallId, INVARIANT_MAX_EVICTED_TOOL_IDS);
  }
  return {
    openTurns,
    recentEnded: new Set(state.recentEnded),
    startedHighWater: state.startedHighWater,
    endedHighWater: state.endedHighWater,
    activeToolIds,
    reported: new Map(state.reported),
  };
}

export class TurnInvariantLedger {
  private readonly states = new Map<string, SessionState>();
  private readonly retired = new Map<string, RetiredSession>();
  private readonly evicted = new Map<string, EvictedSessionState>();
  private readonly retained = new Map<string, TurnInvariantViolation[]>();
  private readonly staticEngine?: EngineId;
  private readonly toolTerminalSemantics?: ToolTerminalSemantics;
  private readonly requireBackgroundQuiescence: boolean;
  private readonly retainViolations: boolean;
  private readonly dedupeByCode: boolean;
  private readonly checkUnknownEngineStructure: boolean;
  private readonly onViolation?: TurnInvariantLedgerOptions['onViolation'];
  private readonly now: () => number;
  private eventCount = 0;
  private retainedCount = 0;
  private droppedViolations = 0;
  private monitorErrors = 0;

  constructor(options: TurnInvariantLedgerOptions = {}) {
    this.staticEngine = options.engine;
    this.toolTerminalSemantics = options.toolTerminalSemantics;
    this.requireBackgroundQuiescence = options.requireBackgroundQuiescence ?? false;
    this.retainViolations = options.retainViolations ?? true;
    this.dedupeByCode = options.dedupeByCode ?? false;
    this.checkUnknownEngineStructure = options.checkUnknownEngineStructure ?? true;
    this.onViolation = options.onViolation;
    this.now = options.now ?? Date.now;
  }

  /** 观测一帧。内部处理全程 fail-open：畸形帧只累加 `monitor.error`，绝不反抛。 */
  observe(sessionId: string, event: EngineEvent, engine?: EngineId): void {
    const eventIndex = this.eventCount++;
    try {
      this.observeEvent(sessionId, event, engine, eventIndex);
    } catch {
      this.monitorErrors += 1;
    }
  }

  private observeEvent(
    sessionId: string,
    event: EngineEvent,
    engine: EngineId | undefined,
    eventIndex: number,
  ): void {
    const retired = this.retired.get(sessionId);
    if (retired !== undefined) {
      if (this.now() - retired.at > INVARIANT_RETIRED_TTL_MS) {
        this.retired.delete(sessionId);
      } else if (event.type !== 'turn.started') {
        this.record(
          sessionId,
          engine,
          'event.after-close',
          eventIndex,
          event.type,
          { reason: retired.reason },
        );
        return;
      } else {
        this.retired.delete(sessionId);
      }
    }

    if (
      !this.states.has(sessionId) &&
      this.observeEvictedEvent(sessionId, event, engine, eventIndex)
    ) {
      return;
    }

    const state = this.ensureState(sessionId);
    if (state.sealed !== undefined) {
      this.record(sessionId, engine, 'event.after-seal', eventIndex, event.type, {
        reason: state.sealed.reason,
      });
      return;
    }

    if (state.idle) {
      const inPlaceToolUpdate =
        event.type === 'tool.upsert' && state.activeTools.has(event.toolCallId);
      const newWork =
        (event.type === 'text.delta' || event.type === 'thinking.delta' ||
          (event.type === 'tool.upsert' && event.status === 'in_progress')) &&
        event.turnId >= 0 &&
        (state.openTurns.has(event.turnId) ||
          (!inPlaceToolUpdate &&
            (state.startedHighWater === null
              ? event.type !== 'tool.upsert'
              : event.turnId > state.startedHighWater)));
      if (newWork) {
        this.record(sessionId, engine, 'session.status.activity-after-idle', eventIndex, event.type, {
          turnId: event.turnId,
          startedHighWater: state.startedHighWater,
        });
        state.idle = false;
        return;
      }
    }

    switch (event.type) {
      case 'session.status':
        state.idle = event.status === 'idle';
        return;

      case 'turn.started': {
        state.idle = false;
        if (state.openTurns.has(event.turnId) || state.recentStarted.has(event.turnId)) {
          this.record(sessionId, engine, 'turn.started.duplicate', eventIndex, event.type, {
            turnId: event.turnId,
          });
          return;
        }
        addBounded(state.recentStarted, event.turnId, INVARIANT_TURN_WINDOW);
        touchBounded(state.openTurns, event.turnId, true, INVARIANT_MAX_OPEN_TURNS);
        state.startedHighWater =
          state.startedHighWater === null
            ? event.turnId
            : Math.max(state.startedHighWater, event.turnId);
        return;
      }

      case 'turn.ended': {
        if (state.recentEnded.has(event.turnId)) {
          this.record(sessionId, engine, 'turn.ended.duplicate', eventIndex, event.type, {
            turnId: event.turnId,
          });
          return;
        }
        const knownStarted =
          state.openTurns.has(event.turnId) || state.recentStarted.has(event.turnId);
        if (!knownStarted) {
          const endedOutOfWindow =
            state.endedHighWater !== null && event.turnId <= state.endedHighWater;
          const startedOutOfWindow =
            state.startedHighWater !== null && event.turnId <= state.startedHighWater;
          if (endedOutOfWindow || startedOutOfWindow) {
            state.endedHighWater =
              state.endedHighWater === null
                ? event.turnId
                : Math.max(state.endedHighWater, event.turnId);
            addBounded(state.recentEnded, event.turnId, INVARIANT_TURN_WINDOW);
            this.record(sessionId, engine, 'turn.ended.stale', eventIndex, event.type, {
              turnId: event.turnId,
            });
            return;
          }
          this.record(sessionId, engine, 'turn.ended.before-start', eventIndex, event.type, {
            turnId: event.turnId,
          });
        }
        state.endedHighWater =
          state.endedHighWater === null
            ? event.turnId
            : Math.max(state.endedHighWater, event.turnId);
        addBounded(state.recentEnded, event.turnId, INVARIANT_TURN_WINDOW);
        state.openTurns.delete(event.turnId);
        for (const retry of state.activeRetries.values()) {
          if (retry.turnId !== event.turnId) continue;
          this.record(
            sessionId,
            engine,
            'turn.retry.unsettled-at-turn-end',
            eventIndex,
            event.type,
            { turnId: retry.turnId, retryId: retry.retryId },
          );
        }
        const endedTools: string[] = [];
        for (const [toolCallId, card] of state.activeTools) {
          if (!card.open || card.background || card.turnId !== event.turnId) continue;
          endedTools.push(toolCallId);
          this.record(
            sessionId,
            engine,
            'tool.in-progress-at-turn-end',
            eventIndex,
            event.type,
            { turnId: event.turnId, toolCallId },
          );
        }
        // 回合已结束：非后台 in_progress 卡不会再有合法终态，移出活跃表，
        // 避免跨回合积累把真正在跑的工具挤出 LRU。
        for (const toolCallId of endedTools) state.activeTools.delete(toolCallId);
        return;
      }

      case 'turn.retry.scheduled':
      case 'turn.retry.started': {
        touchBounded(
          state.activeRetries,
          retryKey(event.turnId, event.retryId),
          { turnId: event.turnId, retryId: event.retryId },
          INVARIANT_MAX_ACTIVE_RETRIES,
        );
        return;
      }

      case 'turn.retry.recovered':
      case 'turn.retry.exhausted':
      case 'turn.retry.cancelled': {
        if (state.recentEnded.has(event.turnId)) {
          this.record(
            sessionId,
            engine,
            'turn.retry.settled-after-turn-end',
            eventIndex,
            event.type,
            {
              turnId: event.turnId,
              retryId: event.retryId,
              settlement: event.type.slice('turn.retry.'.length),
            },
          );
        }
        state.activeRetries.delete(retryKey(event.turnId, event.retryId));
        return;
      }

      case 'permission.request': {
        const offered = new Set(event.options.map((option) => option.optionId));
        touchBounded(
          state.offeredOptions,
          event.requestId,
          offered,
          INVARIANT_MAX_OFFERED_OPTIONS,
        );
        return;
      }

      case 'permission.resolved': {
        const offered = state.offeredOptions.get(event.requestId);
        if (offered !== undefined && offered.size > 0 && event.optionId !== undefined) {
          const selected = Array.isArray(event.optionId) ? event.optionId : [event.optionId];
          for (const optionId of selected) {
            if (PERMISSION_NAVIGATION_OPTION_IDS.has(optionId) || offered.has(optionId)) continue;
            this.record(
              sessionId,
              engine,
              'permission.option-not-offered',
              eventIndex,
              event.type,
              { requestId: event.requestId, optionId },
            );
          }
        }
        state.offeredOptions.delete(event.requestId);

        const answer = state.permissionAnswers.get(event.requestId);
        if (answer === undefined) return;
        const actualOptionId = normalizePermissionOptionId(event.optionId);
        const actualNote = event.note ?? null;
        if (!samePermissionOption(answer.optionId, actualOptionId) || answer.note !== actualNote) {
          // 裸 resolved 不得把已作答卡当取消：保留台账，finalize 仍报未结清。
          this.record(
            sessionId,
            engine,
            'permission.resolved.answer-mismatch',
            eventIndex,
            event.type,
            {
              requestId: event.requestId,
              expectedOptionId: answer.optionId,
              actualOptionId,
              expectedNote: answer.note,
              actualNote,
            },
          );
          return;
        }
        state.permissionAnswers.delete(event.requestId);
        return;
      }

      case 'tool.upsert': {
        const previous =
          state.activeTools.get(event.toolCallId) ?? state.terminalTools.get(event.toolCallId);
        const terminal = isTerminalToolStatus(event.status);
        if (terminal && previous !== undefined && this.shouldCheckStructure(engine)) {
          if (
            previous.locations !== undefined &&
            previous.locations.length > 0 &&
            !event.locations?.length
          ) {
            this.record(sessionId, engine, 'tool.structure-lost', eventIndex, event.type, {
              toolCallId: event.toolCallId,
              field: 'locations',
            });
          }
          if (previous.hasDiff && event.content?.diff === undefined) {
            this.record(sessionId, engine, 'tool.structure-lost', eventIndex, event.type, {
              toolCallId: event.toolCallId,
              field: 'diff',
            });
          }
        }
        const card: ToolCardState = {
          turnId: event.turnId,
          open: !terminal,
          background: event.content?.background ?? previous?.background ?? false,
          locations: event.locations ?? previous?.locations,
          hasDiff: event.content?.diff !== undefined || previous?.hasDiff === true,
        };
        if (terminal) {
          state.activeTools.delete(event.toolCallId);
          touchBounded(
            state.terminalTools,
            event.toolCallId,
            card,
            INVARIANT_MAX_TERMINAL_TOOLS,
          );
        } else {
          state.terminalTools.delete(event.toolCallId);
          touchBounded(
            state.activeTools,
            event.toolCallId,
            card,
            INVARIANT_MAX_ACTIVE_TOOLS,
          );
        }
        return;
      }

      case 'background.status': {
        state.backgroundAlive = event.alive;
        state.backgroundPending = event.pending;
        if (event.alive < 0) {
          this.record(sessionId, engine, 'background.status.negative', eventIndex, event.type, {
            field: 'alive',
            alive: event.alive,
            pending: event.pending,
          });
        }
        if (event.pending < 0) {
          this.record(sessionId, engine, 'background.status.negative', eventIndex, event.type, {
            field: 'pending',
            alive: event.alive,
            pending: event.pending,
          });
        }
        return;
      }

      case 'background.task.settled': {
        if (state.settledTaskIds.has(event.taskId)) {
          this.record(
            sessionId,
            engine,
            'background.task.settled-duplicate',
            eventIndex,
            event.type,
            { taskId: event.taskId, status: event.status },
          );
        }
        addBounded(state.settledTaskIds, event.taskId, INVARIANT_MAX_BACKGROUND_TASKS);
        state.openTaskIds.delete(event.taskId);
        state.hostTaskIds.delete(event.taskId);
        return;
      }

      case 'background.task.reset': {
        state.settledTaskIds.clear();
        // 引擎代际 reset 只清引擎拥有任务，保留 owner === 'host'（如 XAgent）活跃台账（对齐 BackgroundTaskRegistry.reset({ keepHost: true })）。
        for (const id of [...state.openTaskIds]) {
          if (!state.hostTaskIds.has(id)) state.openTaskIds.delete(id);
        }
        return;
      }

      case 'background.task.lost': {
        for (const id of [...state.openTaskIds]) {
          if (!state.hostTaskIds.has(id)) state.openTaskIds.delete(id);
        }
        return;
      }

      case 'background.task.upsert': {
        if (isActiveBackgroundTask(event.task)) {
          addBounded(state.openTaskIds, event.task.id, INVARIANT_MAX_BACKGROUND_TASKS);
          if (event.task.owner === 'host') state.hostTaskIds.add(event.task.id);
          else state.hostTaskIds.delete(event.task.id);
        } else {
          state.openTaskIds.delete(event.task.id);
          state.hostTaskIds.delete(event.task.id);
        }
        return;
      }

      case 'background.tasks': {
        // 先解析成新集合再替换：畸形快照不得把已有台账清空（fail-open 由 observe 兜底）。
        const nextOpenTaskIds = new Set<string>();
        const nextHostTaskIds = new Set<string>();
        for (const task of event.snapshot.tasks) {
          if (isActiveBackgroundTask(task)) {
            addBounded(nextOpenTaskIds, task.id, INVARIANT_MAX_BACKGROUND_TASKS);
            if (task.owner === 'host') nextHostTaskIds.add(task.id);
          }
        }
        state.openTaskIds.clear();
        state.hostTaskIds.clear();
        for (const taskId of nextOpenTaskIds) state.openTaskIds.add(taskId);
        for (const taskId of nextHostTaskIds) state.hostTaskIds.add(taskId);
        return;
      }
    }
  }

  /** 已驱逐会话的迟到帧：只按紧凑 tombstone 归类，不重建正式 state。
   *  返回 true = 已消费；false = 交给正常路径（`turn.started` 或真正的未知终态）。 */
  private observeEvictedEvent(
    sessionId: string,
    event: EngineEvent,
    engine: EngineId | undefined,
    eventIndex: number,
  ): boolean {
    const compact = this.evicted.get(sessionId);
    if (compact === undefined) return false;
    if (event.type === 'turn.started') {
      this.evicted.delete(sessionId);
      return false;
    }
    if (event.type === 'turn.ended') {
      return this.observeEvictedTurnEnded(sessionId, compact, event, engine, eventIndex);
    }
    if (event.type === 'tool.upsert' && isTerminalToolStatus(event.status)) {
      compact.activeToolIds.delete(event.toolCallId);
    }
    this.touchEvicted(sessionId, compact);
    return true;
  }

  private observeEvictedTurnEnded(
    sessionId: string,
    compact: EvictedSessionState,
    event: Extract<EngineEvent, { type: 'turn.ended' }>,
    engine: EngineId | undefined,
    eventIndex: number,
  ): boolean {
    if (compact.recentEnded.has(event.turnId)) {
      this.record(sessionId, engine, 'turn.ended.duplicate', eventIndex, event.type, {
        turnId: event.turnId,
      });
      this.touchEvicted(sessionId, compact);
      return true;
    }
    const wasOpen = compact.openTurns.delete(event.turnId);
    const endedOutOfWindow =
      compact.endedHighWater !== null && event.turnId <= compact.endedHighWater;
    const startedOutOfWindow =
      compact.startedHighWater !== null && event.turnId <= compact.startedHighWater;
    if (!wasOpen && !endedOutOfWindow && !startedOutOfWindow) {
      // 真正的未知终态：升级回正式 state，让既有 before-start 判据生效。
      this.evicted.delete(sessionId);
      return false;
    }
    compact.endedHighWater =
      compact.endedHighWater === null
        ? event.turnId
        : Math.max(compact.endedHighWater, event.turnId);
    addBounded(compact.recentEnded, event.turnId, INVARIANT_TURN_WINDOW);
    this.record(sessionId, engine, 'turn.ended.stale', eventIndex, event.type, {
      turnId: event.turnId,
    });
    this.touchEvicted(sessionId, compact);
    return true;
  }

  private touchEvicted(sessionId: string, compact: EvictedSessionState): void {
    touchBounded(this.evicted, sessionId, compact, INVARIANT_MAX_EVICTED_SESSIONS);
  }

  /** 会话重置（close / rehome）：清状态与违例，**不留 tombstone**。
   *  新代随后的 `session.status starting` / `models.update` / `permission.request`
   *  必须能正常建 state，不能被误记成 `event.after-close`。 */
  reset(sessionId: string): void {
    this.states.delete(sessionId);
    this.retired.delete(sessionId);
    this.evicted.delete(sessionId);
    this.dropRetained(sessionId);
  }

  /** 测试语义的永久封口：此后任何帧只记 `event.after-seal`，且不再改台账。
   *  生产不使用（生产会话生命周期走 `reset` / `forget`）。 */
  seal(sessionId: string, reason = 'sealed'): void {
    const state = this.ensureState(sessionId);
    if (state.sealed !== undefined) return;
    state.sealed = { reason, at: this.now() };
  }

  isSealed(sessionId: string): boolean {
    return this.states.get(sessionId)?.sealed !== undefined;
  }

  /** 拆除会话（delete / dispose）：留短 TTL tombstone，迟到帧仍按 `event.after-close` 留证。 */
  forget(sessionId: string): void {
    this.states.delete(sessionId);
    this.evicted.delete(sessionId);
    touchBounded(
      this.retired,
      sessionId,
      { at: this.now(), reason: 'deleted' },
      INVARIANT_MAX_RETIRED_SESSIONS,
    );
  }

  /** driver 调 adapter.answerPermission 前先登记；resolved 必须回带同一 optionId/note。 */
  notePermissionAnswer(
    sessionId: string,
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): void {
    if (this.isSealed(sessionId) || optionId === ASK_BACK_OPTION_ID) return;
    const state = this.ensureState(sessionId);
    touchBounded(
      state.permissionAnswers,
      requestId,
      {
        requestId,
        optionId: normalizePermissionOptionId(optionId),
        note: note ?? null,
      },
      INVARIANT_MAX_PERMISSION_ANSWERS,
    );
  }

  violations(sessionId?: string): readonly TurnInvariantViolation[] {
    if (sessionId !== undefined) return this.retained.get(sessionId) ?? [];
    return [...this.retained.values()].flat();
  }

  /** 只读收尾报告；可重复调用，结果只取决于当前台账。 */
  finalize(sessionId: string): TurnInvariantReport {
    const state = this.states.get(sessionId) ?? emptySessionState();
    const openTurns = [...state.openTurns.keys()].sort((a, b) => a - b);
    const activeRetries = [...state.activeRetries.values()].sort(
      (a, b) => a.turnId - b.turnId || a.retryId.localeCompare(b.retryId),
    );
    const unsettledPermissions = [...state.permissionAnswers.values()]
      .map((answer) => ({
        requestId: answer.requestId,
        optionId: clonePermissionOptionId(answer.optionId),
        note: answer.note,
      }))
      .sort((a, b) => a.requestId.localeCompare(b.requestId));

    const finalizeViolations: TurnInvariantViolation[] = [];
    for (const turnId of openTurns) {
      finalizeViolations.push(this.finalizeViolation('turn.open-at-finalize', { turnId }));
    }
    for (const retry of activeRetries) {
      finalizeViolations.push(
        this.finalizeViolation('turn.retry.active-at-finalize', {
          turnId: retry.turnId,
          retryId: retry.retryId,
        }),
      );
    }
    for (const answer of unsettledPermissions) {
      finalizeViolations.push(
        this.finalizeViolation('permission.answer.unresolved-at-finalize', {
          requestId: answer.requestId,
          optionId: answer.optionId,
          note: answer.note,
        }),
      );
    }
    if (this.requireBackgroundQuiescence) {
      if (state.backgroundAlive > 0 || state.backgroundPending > 0) {
        finalizeViolations.push(
          this.finalizeViolation('background.status.active-at-finalize', {
            alive: state.backgroundAlive,
            pending: state.backgroundPending,
          }),
        );
      }
      for (const taskId of [...state.openTaskIds].sort()) {
        finalizeViolations.push(
          this.finalizeViolation('background.task.open-at-finalize', { taskId }),
        );
      }
    }

    const violations = [...(this.retained.get(sessionId) ?? []), ...finalizeViolations];
    return {
      ok: violations.length === 0,
      violations,
      openTurns,
      activeRetries,
      unsettledPermissions,
      background: {
        alive: state.backgroundAlive,
        pending: state.backgroundPending,
        openTaskIds: [...state.openTaskIds].sort(),
      },
    };
  }

  stats(sessionId?: string): TurnInvariantLedgerStats {
    const states =
      sessionId === undefined
        ? [...this.states.values()]
        : this.states.has(sessionId)
          ? [this.states.get(sessionId) as SessionState]
          : [];
    const total: TurnInvariantLedgerStats = {
      sessions: states.length,
      retired: sessionId === undefined ? this.retired.size : 0,
      evictedSessions: sessionId === undefined ? this.evicted.size : 0,
      openTurns: 0,
      recentStarted: 0,
      recentEnded: 0,
      activeTools: 0,
      terminalTools: 0,
      activeRetries: 0,
      offeredOptions: 0,
      permissionAnswers: 0,
      reported: 0,
      reportedOccurrences: 0,
      settledTaskIds: 0,
      openTaskIds: 0,
      retainedViolations:
        sessionId === undefined
          ? this.retainedCount
          : (this.retained.get(sessionId)?.length ?? 0),
      droppedViolations: this.droppedViolations,
      monitorErrors: this.monitorErrors,
    };
    for (const state of states) {
      total.openTurns += state.openTurns.size;
      total.recentStarted += state.recentStarted.size;
      total.recentEnded += state.recentEnded.size;
      total.activeTools += state.activeTools.size;
      total.terminalTools += state.terminalTools.size;
      total.activeRetries += state.activeRetries.size;
      total.offeredOptions += state.offeredOptions.size;
      total.permissionAnswers += state.permissionAnswers.size;
      total.reported += state.reported.size;
      for (const count of state.reported.values()) total.reportedOccurrences += count;
      total.settledTaskIds += state.settledTaskIds.size;
      total.openTaskIds += state.openTaskIds.size;
    }
    if (sessionId === undefined) {
      for (const compact of this.evicted.values()) {
        total.reported += compact.reported.size;
        for (const count of compact.reported.values()) total.reportedOccurrences += count;
      }
    } else {
      const compact = this.evicted.get(sessionId);
      if (compact !== undefined) {
        total.reported += compact.reported.size;
        for (const count of compact.reported.values()) total.reportedOccurrences += count;
      }
    }
    return total;
  }

  private shouldCheckStructure(engine: EngineId | undefined): boolean {
    if (this.toolTerminalSemantics !== undefined) {
      return this.toolTerminalSemantics === 'snapshot';
    }
    if (this.staticEngine !== undefined) {
      return toolTerminalCarriesStructure(this.staticEngine);
    }
    if (engine !== undefined) return toolTerminalCarriesStructure(engine);
    return this.checkUnknownEngineStructure;
  }

  private ensureState(sessionId: string): SessionState {
    const existing = this.states.get(sessionId);
    if (existing !== undefined) {
      this.states.delete(sessionId);
      this.states.set(sessionId, existing);
      return existing;
    }
    // 先腾位再加新 state：避免把刚创建的空 state 自己选成逐出对象。
    while (this.states.size >= INVARIANT_MAX_SESSIONS) this.evictOne();
    const state = emptySessionState();
    this.states.set(sessionId, state);
    return state;
  }

  /** 会话 LRU 驱逐：优先已闭合/封口的静默会话；驱逐活跃会话时留紧凑 tombstone。 */
  private evictOne(): void {
    let victim: string | undefined;
    for (const [key, candidate] of this.states) {
      if (candidate.sealed !== undefined || this.isQuiescent(candidate)) {
        victim = key;
        break;
      }
    }
    if (victim === undefined) victim = this.states.keys().next().value;
    if (victim === undefined) return;
    const state = this.states.get(victim);
    this.states.delete(victim);
    this.dropRetained(victim);
    if (state === undefined) return;
    const compact = compactSessionState(state);
    const hasEvidence =
      compact.openTurns.size > 0 ||
      compact.recentEnded.size > 0 ||
      compact.startedHighWater !== null ||
      compact.endedHighWater !== null ||
      compact.activeToolIds.size > 0 ||
      compact.reported.size > 0;
    if (!hasEvidence) return;
    this.evicted.delete(victim);
    this.touchEvicted(victim, compact);
  }

  private isQuiescent(state: SessionState): boolean {
    return (
      state.openTurns.size === 0 &&
      state.activeTools.size === 0 &&
      state.activeRetries.size === 0
    );
  }

  private dropRetained(sessionId: string): void {
    const list = this.retained.get(sessionId);
    if (list === undefined) return;
    this.retainedCount -= list.length;
    this.retained.delete(sessionId);
  }

  private record(
    sessionId: string,
    engine: EngineId | undefined,
    code: TurnInvariantCode,
    eventIndex: number | null,
    eventType: EngineEvent['type'] | null,
    detail: InvariantDetail,
  ): void {
    const state = this.states.get(sessionId);
    const reported = state?.reported ?? this.evicted.get(sessionId)?.reported;
    if (this.dedupeByCode && reported !== undefined) {
      const prior = reported.get(code);
      if (prior !== undefined) {
        // 首条已 surface；后续同码只累加计数，不逐条刷日志/审计。
        reported.set(code, prior + 1);
        return;
      }
      touchBounded(reported, code, 1, INVARIANT_MAX_REPORTED);
    }
    const violation: TurnInvariantViolation = { code, eventIndex, eventType, detail };
    if (this.retainViolations) {
      if (this.retainedCount >= INVARIANT_MAX_RETAINED_VIOLATIONS) {
        this.droppedViolations += 1;
      } else {
        let list = this.retained.get(sessionId);
        if (list === undefined) {
          list = [];
          this.retained.set(sessionId, list);
        }
        list.push(violation);
        this.retainedCount += 1;
      }
    }
    try {
      this.onViolation?.(violation, engine === undefined ? { sessionId } : { sessionId, engine });
    } catch {
      /* 观测故障不得反过来弄崩会话链路；计数供内部诊断。 */
      this.monitorErrors += 1;
    }
  }

  private finalizeViolation(
    code: TurnInvariantCode,
    detail: InvariantDetail,
  ): TurnInvariantViolation {
    return { code, eventIndex: null, eventType: null, detail };
  }
}

export function createInvariantLedger(
  options: TurnInvariantLedgerOptions = {},
): TurnInvariantLedger {
  return new TurnInvariantLedger(options);
}
