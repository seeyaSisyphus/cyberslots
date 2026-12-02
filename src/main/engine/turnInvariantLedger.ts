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
 *   · steer：每会话有界在途台账（受理登记 + confirmed/cancelled + user.echo），
 *     只存 id/回合号/状态；迟到确认豁免只对「同代引擎取消墓碑」开放；
 *   · 回合顺序：保留有界「更高回合收尾时仍打开的低回合」证据，真并发后台不误报；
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
  ENGINE_CAPABILITIES,
  toolTerminalCarriesStructure,
  type ToolTerminalSemantics,
} from '@shared/engineCapabilities';
import {
  interactionPersistenceOf,
  isBlockingInteraction,
  survivesTurnEnd,
  type InteractionPersistence,
  type TurnEndCtx,
} from '@shared/interactionPolicy';
import { readInteractionResolution } from '@shared/interactionResolution';
import { ASK_BACK_OPTION_ID, type EngineEvent, type EngineId, type SessionStatus } from '@shared/types';
import { isAbortingTurnStopReason } from '@shared/steerPolicy';
import { isTerminalToolStatus } from '@shared/workflowSettle';
import type { UsageTimingProfile } from './ir';
import {
  createTurnTimingState,
  evaluateTurnTimingConservation,
  isPerCallTimingEngine,
  recordTurnToolTiming,
  type TurnTimingState,
} from './turnTimingConservation';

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
export const INVARIANT_MAX_OPEN_INTERACTIONS = 128;
export const INVARIANT_MAX_RETAINED_VIOLATIONS = 2_000;
export const INVARIANT_RETIRED_TTL_MS = 5 * 60_000;
/** 每会话 steer 台账上限（只存 id/状态/回合号，不存正文）。 */
export const INVARIANT_MAX_STEER_ENTRIES = 64;
/** 顺序倒置判定保留的「更高回合收尾时仍打开的低回合」上限。 */
export const INVARIANT_MAX_CONCURRENT_TURNS = 64;

/** `ProtocolProfile.steer` 的结构子集：台账只读这两个语义位（不出现引擎 id 分支）。 */
export interface SteerInvariantProfile {
  readonly ackMode: 'confirmable' | 'boundary-emulated' | 'unsupported';
  readonly turnTopology: 'in-turn' | 'turn-splitting' | 'hybrid';
  readonly handoffTimeoutMs?: number;
}

/** 登记一条已被引擎受理的 steer（messageId 与宿主队列项同 id）。 */
export interface SteerAcceptInput {
  readonly messageId: string;
  /** 受理时的活跃回合号；缺省用最近一次 turn.started。 */
  readonly turnId?: number;
  /** 适配器代次；用于区分同代迟到确认与跨代陈旧确认。 */
  readonly epoch?: number;
  /** 适配器直连回放没有宿主编排，缺省 true 表示可评估宿主未结清。 */
  readonly hostManaged?: boolean;
}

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
  | 'permission.tombstone-replay-conflict'
  | 'permission.blocking-mismatch'
  | 'permission.premature-cancel-on-turn-end'
  | 'permission.foreground-unsettled-at-turn-end'
  | 'background.status.negative'
  | 'background.task.settled-duplicate'
  | 'background.status.active-at-finalize'
  | 'background.task.open-at-finalize'
  | 'steer.echo-duplicate'
  | 'steer.confirmed-unknown-or-stale-epoch'
  | 'steer.echo-after-own-turn-end'
  | 'steer.unsettled-at-turn-end'
  | 'turn.ended-order-inversion'
  | 'usage.timing-conservation'
  | 'session.status.activity-after-idle'
  | 'session.status.running-at-finalize'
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
  'permission.tombstone-replay-conflict': 'runtime',
  'permission.blocking-mismatch': 'runtime',
  'permission.premature-cancel-on-turn-end': 'runtime',
  'permission.foreground-unsettled-at-turn-end': 'ci-only',
  'background.status.negative': 'runtime',
  'background.task.settled-duplicate': 'ci-only',
  'background.status.active-at-finalize': 'ci-only',
  'background.task.open-at-finalize': 'ci-only',
  // steer 四条事件时规则只读宿主已合成的结构化状态（受理登记 / confirmed /
  // cancelled / user.echo），跨引擎语义一致，可在生产 surface。
  'steer.echo-duplicate': 'runtime',
  'steer.confirmed-unknown-or-stale-epoch': 'runtime',
  'steer.echo-after-own-turn-end': 'runtime',
  'steer.unsettled-at-turn-end': 'ci-only',
  'turn.ended-order-inversion': 'runtime',
  'usage.timing-conservation': 'runtime',
  'session.status.activity-after-idle': 'runtime',
  'session.status.running-at-finalize': 'ci-only',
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
  /** 尚未结算的 steer（confirmed / cancelled / echo 任一到达即结算）。 */
  unsettledSteers: readonly { messageId: string; turnId?: number }[];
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
  openInteractions: number;
  reported: number;
  /** `reported` 里各 code 的累计出现次数（去重模式下首条之后也计数）。 */
  reportedOccurrences: number;
  settledTaskIds: number;
  openTaskIds: number;
  steerEntries: number;
  endedTurnStops: number;
  concurrentLowerTurns: number;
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
  /** 静态 steer 画像（测试/单引擎监控用）；优先于 `steerProfileOf`。 */
  steerProfile?: SteerInvariantProfile;
  /** 按会话解析 `ProtocolProfile.steer`（生产由 SessionManager 从插件档注入）。
   *  缺省按引擎能力面推断 `ackMode`；拓扑无法从能力面推断，只有注入了真实
   *  profile 才启用 hybrid/turn-splitting 的交接窗口语义。 */
  steerProfileOf?: (sessionId: string, engine?: EngineId) => SteerInvariantProfile | undefined;
  /** 静态用量计时画像（测试/单引擎监控用）；优先于 `usageTimingProfileOf`。 */
  usageTimingProfile?: UsageTimingProfile;
  /** 按会话解析 `ProtocolProfile.usage.timing`（生产由 SessionManager 从插件档注入）。 */
  usageTimingProfileOf?: (sessionId: string, engine?: EngineId) => UsageTimingProfile | undefined;
  /** 是否检查 `usage.timing-conservation`（默认 true；无虚拟时钟的录播线回放可关）。 */
  checkTimingConservation?: boolean;
  /** 是否检查 `wall - (api + busy) > tolerance` 下界亏空（默认 true；生产运行时仅检物理超界，合法 `otherMs` 不误报）。 */
  checkTimingDeficit?: boolean;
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

/** 已观测、尚未结算的交互卡（审批 / 提问）。只存判据与 id，不存标题/正文。 */
interface OpenInteractionState {
  requestId: string;
  turnId: number;
  isQuestion: boolean;
  background: boolean;
  blocking: boolean;
  persistence: InteractionPersistence;
  /** 最近一次正常回合收尾（end_turn / background 且非显式中止）时是否按共享策略存活。
   *  显式中止会把它清回 false：随后被裸 resolved 取消属合法收口。 */
  survivedTurnEnd: boolean;
  /** 最近一次让该卡「存活」的回合收尾原因（只用于 violation detail）。 */
  survivedStopReason?: string;
}

/** steer 在途台账条目：只存判据，不存 steer 正文。 */
interface SteerEntryState {
  messageId: string;
  turnId?: number;
  epoch?: number;
  hostManaged?: boolean;
  status: 'pending' | 'confirmed' | 'cancelled-engine' | 'cancelled-user';
  /** 最近一次确认携带的真实消费回合号（显式证据优先，其次为下一命令回合）。 */
  confirmedTurnId?: number;
  /** 引擎协议层取消后的同代迟到确认透传位（契约 504）。 */
  lateConfirmAllowed: boolean;
  /** 本次确认确实走了「引擎取消后的迟到确认」通道。 */
  lateConfirmed: boolean;
  echoCount: number;
  duplicateConfirmReported: boolean;
  echoDuplicateReported: boolean;
  unsettledReported: boolean;
}

interface SteerSessionState {
  entries: Map<string, SteerEntryState>;
  /** 当前适配器代次（宿主通过 noteSteerEpoch 同步；缺省 = 未声明）。 */
  epoch?: number;
  /** 宿主是否已启用受理登记（未启用前 confirmed 的「未知 id」不可判定，fail-open）。 */
  wired: boolean;
  /** 最近一次 turn.started 的回合号（受理登记的缺省归属）。 */
  lastStartedTurnId?: number;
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
  openInteractions: Map<string, OpenInteractionState>;
  steer: SteerSessionState;
  /** 已收尾回合的 stopReason（有界；用于豁免真并发后台的倒置）。 */
  endedTurnStops: Map<number, string>;
  /** 更高回合收尾时仍打开的低回合（真并发后台的合法倒置证据）。 */
  concurrentLowerTurns: Set<number>;
  /** 最近一次 session.status（缺省 = 尚未观测）。 */
  sessionStatus?: SessionStatus;
  /** 最近一次观测携带的引擎 id（finalize 的 steer 画像解析用）。 */
  lastEngine?: EngineId;
  /** 当前生效的 blocking-mismatch 原因；同一原因重复事件不重复报（幂等）。 */
  blockingMismatch?: 'awaiting-with-non-blocking' | 'idle-with-blocking';
  settledTaskIds: Set<string>;
  openTaskIds: Set<string>;
  hostTaskIds: Set<string>;
  backgroundAlive: number;
  backgroundPending: number;
  idle: boolean;
  /** 正常回合收尾闭合全部 openTurns 时仍为 running，期待后续 idle（closed('disposed') 刻意保留，防 Pi 拆壳掩盖漏 idle）。 */
  pendingIdleAfterNormalTurn: boolean;
  reported: Map<TurnInvariantCode, number>;
  turnTimings: Map<number, TurnTimingState>;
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
    openInteractions: new Map(),
    settledTaskIds: new Set(),
    openTaskIds: new Set(),
    hostTaskIds: new Set(),
    steer: { entries: new Map(), wired: false },
    endedTurnStops: new Map(),
    concurrentLowerTurns: new Set(),
    backgroundAlive: 0,
    backgroundPending: 0,
    idle: false,
    pendingIdleAfterNormalTurn: false,
    reported: new Map(),
    turnTimings: new Map(),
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
  private readonly steerProfile?: SteerInvariantProfile;
  private readonly steerProfileOf?: TurnInvariantLedgerOptions['steerProfileOf'];
  private readonly usageTimingProfile?: UsageTimingProfile;
  private readonly usageTimingProfileOf?: TurnInvariantLedgerOptions['usageTimingProfileOf'];
  private readonly checkTimingConservation: boolean;
  private readonly checkTimingDeficit: boolean;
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
    this.steerProfile = options.steerProfile;
    this.steerProfileOf = options.steerProfileOf;
    this.usageTimingProfile = options.usageTimingProfile;
    this.usageTimingProfileOf = options.usageTimingProfileOf;
    this.checkTimingConservation = options.checkTimingConservation ?? true;
    this.checkTimingDeficit = options.checkTimingDeficit ?? true;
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
    if (engine !== undefined) state.lastEngine = engine;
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
      case 'session.status': {
        state.sessionStatus = event.status;
        state.idle = event.status === 'idle';
        if (
          event.status === 'idle' ||
          event.status === 'awaiting' ||
          event.status === 'error' ||
          (event.status === 'closed' && event.detail !== 'disposed')
        ) {
          state.pendingIdleAfterNormalTurn = false;
        }
        this.evaluateBlockingMismatch(sessionId, engine, state, eventIndex, event.type);
        return;
      }

      case 'turn.started': {
        state.idle = false;
        state.pendingIdleAfterNormalTurn = false;
        state.steer.lastStartedTurnId = event.turnId;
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
        touchBounded(
          state.turnTimings,
          event.turnId,
          createTurnTimingState(this.now()),
          INVARIANT_MAX_OPEN_TURNS,
        );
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
        // 顺序倒置：更高回合已收尾，本回合现在才收尾。真并发后台（更高回合收尾时
        // 本回合仍打开）合法：收尾高回合时把仍打开的低回合记入并发证据，随后豁免一次。
        const higherEnded =
          knownStarted &&
          state.endedHighWater !== null &&
          event.turnId < state.endedHighWater;
        if (higherEnded && !state.concurrentLowerTurns.has(event.turnId)) {
          const higherStop = state.endedTurnStops.get(state.endedHighWater as number);
          if (event.stopReason !== 'background' && higherStop !== 'background') {
            this.record(sessionId, engine, 'turn.ended-order-inversion', eventIndex, event.type, {
              turnId: event.turnId,
              endedHighWater: state.endedHighWater,
              stopReason: event.stopReason,
            });
          }
        }
        state.concurrentLowerTurns.delete(event.turnId);
        // 记录「本次收尾时仍打开的低回合」，供它们随后收尾时豁免真并发倒置。
        // 必须在删除 event.turnId 之前取快照。
        for (const openTurnId of state.openTurns.keys()) {
          if (openTurnId >= event.turnId) continue;
          addBounded(
            state.concurrentLowerTurns,
            openTurnId,
            INVARIANT_MAX_CONCURRENT_TURNS,
          );
        }
        if (state.endedHighWater === null || event.turnId >= state.endedHighWater) {
          touchBounded(
            state.endedTurnStops,
            event.turnId,
            event.stopReason ?? 'unknown',
            INVARIANT_TURN_WINDOW,
          );
        }
        state.endedHighWater =
          state.endedHighWater === null
            ? event.turnId
            : Math.max(state.endedHighWater, event.turnId);
        addBounded(state.recentEnded, event.turnId, INVARIANT_TURN_WINDOW);
        state.openTurns.delete(event.turnId);
        if (
          state.openTurns.size === 0 &&
          (event.stopReason === 'end_turn' || event.stopReason === 'background') &&
          state.sessionStatus === 'running'
        ) {
          state.pendingIdleAfterNormalTurn = true;
        }
        // 回合收尾先结清交互卡的存活判定：正常 end_turn/background 下会话级卡可跨回合
        // 等待作答；显式中止则把存活位清掉（随后被裸 resolved 取消属合法收口）。
        this.applyTurnEndToInteractions(sessionId, engine, state, event, eventIndex);
        // steer 结算按 ProtocolProfile.steer：in-turn 必须收尾前取消；split/hybrid
        // 允许交接窗口，但下一回合收尾仍未结算即缺口；中止一律要求取消。
        this.evaluateSteerAtTurnEnd(sessionId, engine, state, event, eventIndex);
        // 收尾后仍开着的卡也参与 status 一致性重评（存活会话卡 + awaiting 可能已错配）。
        this.evaluateBlockingMismatch(sessionId, engine, state, eventIndex, event.type);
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
        this.evaluateTimingConservation(sessionId, engine, state, event, eventIndex);
        return;
      }

      case 'steer.confirmed': {
        this.observeSteerConfirmed(sessionId, engine, state, event, eventIndex);
        return;
      }

      case 'steer.cancelled': {
        this.observeSteerCancelled(state, event);
        return;
      }

      case 'user.echo': {
        this.observeSteerEcho(sessionId, engine, state, event, eventIndex);
        return;
      }

      case 'turn.retry.scheduled':
      case 'turn.retry.started': {
        const turnTiming = state.turnTimings.get(event.turnId);
        if (turnTiming !== undefined) turnTiming.hasRetry = true;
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
        const shape = {
          requestId: event.requestId,
          background: event.background,
          blocking: event.blocking,
          persistence: event.persistence,
        };
        const existing = state.openInteractions.get(event.requestId);
        touchBounded(
          state.openInteractions,
          event.requestId,
          {
            requestId: event.requestId,
            turnId: event.turnId,
            isQuestion: event.isQuestion,
            background: existing?.background === true || event.background === true,
            blocking:
              existing === undefined
                ? isBlockingInteraction(shape)
                : isBlockingInteraction(existing) && isBlockingInteraction(shape),
            persistence:
              (existing !== undefined && interactionPersistenceOf(existing) === 'session') ||
              interactionPersistenceOf(shape) === 'session'
                ? 'session'
                : 'turn',
            // 同一 requestId 的 pending 重放只刷新寿命，不抹掉已判定的跨回合存活位。
            survivedTurnEnd: existing?.survivedTurnEnd ?? false,
            ...(existing?.survivedStopReason === undefined
              ? {}
              : { survivedStopReason: existing.survivedStopReason }),
          },
          INVARIANT_MAX_OPEN_INTERACTIONS,
        );
        // 新卡可能即时改变前台/后台混合态（awaiting 新增非阻塞卡、idle 新增阻塞卡）：
        // 不等下一帧 session.status，立即按当前 status 重评。
        if (
          !event.toolCallId &&
          isBlockingInteraction(shape) &&
          interactionPersistenceOf(shape) !== 'session'
        ) {
          const turnTiming = state.turnTimings.get(event.turnId);
          if (turnTiming !== undefined && !turnTiming.openWaits.has(event.requestId)) {
            touchBounded(
              turnTiming.openWaits,
              event.requestId,
              this.now(),
              INVARIANT_MAX_OPEN_INTERACTIONS,
            );
          }
        }
        this.evaluateBlockingMismatch(sessionId, engine, state, eventIndex, event.type);
        return;
      }

      case 'permission.resolved': {
        const interaction = state.openInteractions.get(event.requestId);
        if (interaction !== undefined) {
          // 裸 resolved = 无 optionId 也无 note：只能表达「取消」。若这张会话级卡刚刚
          // 在正常回合收尾时被判存活，它本应等用户作答，此刻被静默取消就是提前取消。
          // 只豁免明确的合法来源；本地 turn-end 不得借 authoritative-ended 或新来源逃逸。
          const bare = event.optionId === undefined && event.note === undefined;
          const resolutionSource = readInteractionResolution(event);
          const exempt =
            resolutionSource === 'authoritative-ended' ||
            resolutionSource === 'local-cancel' ||
            resolutionSource === 'reconcile-absent' ||
            resolutionSource === 'navigation';
          if (bare && interaction.survivedTurnEnd && !exempt) {
            this.record(
              sessionId,
              engine,
              'permission.premature-cancel-on-turn-end',
              eventIndex,
              event.type,
              {
                requestId: event.requestId,
                turnId: interaction.turnId,
                isQuestion: interaction.isQuestion,
                persistence: interaction.persistence,
                ...(interaction.survivedStopReason === undefined
                  ? {}
                  : { stopReason: interaction.survivedStopReason }),
              },
            );
          }
          state.openInteractions.delete(event.requestId);
          const turnTiming = state.turnTimings.get(interaction.turnId);
          const waitStartedAt = turnTiming?.openWaits.get(event.requestId);
          if (turnTiming !== undefined && waitStartedAt !== undefined) {
            turnTiming.openWaits.delete(event.requestId);
            turnTiming.waitIntervals.push({
              start: waitStartedAt,
              end: Math.max(waitStartedAt, this.now()),
            });
          }
        }
        // 结清后重评；awaiting 只剩非阻塞卡的收卡过渡留给下一状态帧 / finalize。
        this.evaluateBlockingMismatch(sessionId, engine, state, eventIndex, event.type);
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
        recordTurnToolTiming(
          state.turnTimings.get(event.turnId),
          event,
          terminal,
          previous?.background === true,
          this.now(),
          INVARIANT_MAX_ACTIVE_TOOLS,
        );
        return;
      }

      case 'system.notice': {
        const turnTiming = state.turnTimings.get(event.turnId);
        if (turnTiming !== undefined && /compact|压缩/iu.test(event.text)) {
          turnTiming.hasCompactionNotice = true;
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

  /** 只读查询会话当前是否仍有未闭合回合（不建新状态，不改 LRU 顺序）。 */
  hasOpenTurns(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    if (state !== undefined) return state.openTurns.size > 0;
    const evicted = this.evicted.get(sessionId);
    return evicted !== undefined && evicted.openTurns.size > 0;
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

  /**
   * 登记一条已被引擎受理的 steer。生产由 `SessionManager.steerInner` 在
   * `adapter.steer(...) === true` 后调用（与 `steer.confirmed` 同一 messageId）。
   *
   * 没有登记时，`steer.confirmed` 仍按「未知 id」记违例；登记是「可区分 steer 回显
   * 与普通 prompt 双通道回显（同 id 幂等）」的唯一依据，故边界/混合引擎必须登记。
   */
  noteSteerAccepted(
    sessionId: string,
    messageId: string,
    input: Omit<SteerAcceptInput, 'messageId'> = {},
  ): void {
    try {
      if (!messageId || this.isSealed(sessionId)) return;
      const state = this.ensureState(sessionId);
      state.steer.wired = true;
      const existing = state.steer.entries.get(messageId);
      const entry: SteerEntryState = existing ?? {
        messageId,
        ...(input.hostManaged === undefined ? {} : { hostManaged: input.hostManaged }),
        status: 'pending',
        lateConfirmAllowed: false,
        lateConfirmed: false,
        echoCount: 0,
        duplicateConfirmReported: false,
        echoDuplicateReported: false,
        unsettledReported: false,
      };
      if (existing !== undefined) {
        existing.status = 'pending';
        existing.lateConfirmed = false;
        existing.echoCount = 0;
        existing.duplicateConfirmReported = false;
        existing.echoDuplicateReported = false;
        existing.unsettledReported = false;
      }
      if (input.hostManaged !== undefined) entry.hostManaged = input.hostManaged;
      const turnId = input.turnId ?? state.steer.lastStartedTurnId;
      const epoch = input.epoch ?? state.steer.epoch;
      if (turnId !== undefined) entry.turnId = turnId;
      if (epoch !== undefined) entry.epoch = epoch;
      touchBounded(
        state.steer.entries,
        messageId,
        entry,
        INVARIANT_MAX_STEER_ENTRIES,
      );
    } catch {
      /* fail-open：登记失败不得影响 steer 投递。 */
    }
  }

  /** steer 派发被拒或抛错时回滚预登记条目（仅清理尚未确认/未回显的 pending 条目）。 */
  rollbackSteerAccepted(sessionId: string, messageId: string): void {
    try {
      if (!messageId || this.isSealed(sessionId)) return;
      const state = this.states.get(sessionId);
      const entry = state?.steer.entries.get(messageId);
      if (entry !== undefined && entry.status === 'pending' && entry.echoCount === 0) {
        state!.steer.entries.delete(messageId);
      }
    } catch {
      /* fail-open */
    }
  }

  /** 同步适配器代次（换代/重启后旧代确认与回显按 stale 处理）。 */
  noteSteerEpoch(sessionId: string, epoch: number): void {
    try {
      if (!Number.isFinite(epoch) || this.isSealed(sessionId)) return;
      const state = this.ensureState(sessionId);
      state.steer.epoch = epoch;
      state.steer.wired = true;
    } catch {
      /* fail-open */
    }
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

  /**
   * KAP `interaction-tombstone-replay-conflict` 的运行时入口。
   *
   * 该冲突只存在于 compatAudit 审计通道（tombstone 是 ingress 私有状态，不会变成
   * `EngineEvent`），生产由 `TurnInvariantMonitor` 订阅审计后按 sessionId 路由到这里。
   * 只记一次 per session+code 交给上层 `dedupeByCode`；detail 只收 id/来源/计数，
   * **绝不收 payload/正文**。观测故障 fail-open。
   */
  observeInteractionTombstoneReplayConflict(
    sessionId: string,
    engine?: EngineId,
    detail: InvariantDetail = {},
  ): void {
    try {
      const retired = this.retired.get(sessionId);
      if (retired !== undefined) {
        if (this.now() - retired.at <= INVARIANT_RETIRED_TTL_MS) return;
        this.retired.delete(sessionId);
      }
      const state = this.ensureState(sessionId);
      if (state.sealed !== undefined) return;
      this.record(
        sessionId,
        engine,
        'permission.tombstone-replay-conflict',
        null,
        null,
        detail,
      );
    } catch {
      this.monitorErrors += 1;
    }
  }

  private steerProfileContextFor(
    sessionId: string,
    engine: EngineId | undefined,
  ): { profile?: SteerInvariantProfile; explicit: boolean } {
    if (this.steerProfile !== undefined) return { profile: this.steerProfile, explicit: true };
    if (this.steerProfileOf !== undefined) {
      try {
        const resolved = this.steerProfileOf(sessionId, engine);
        if (resolved !== undefined) return { profile: resolved, explicit: true };
      } catch {
        /* fail-open：画像解析失败按未知处理，不误报。 */
      }
    }
    return { profile: this.inferSteerProfile(engine), explicit: false };
  }

  private steerProfileFor(
    sessionId: string,
    engine: EngineId | undefined,
  ): SteerInvariantProfile | undefined {
    return this.steerProfileContextFor(sessionId, engine).profile;
  }

  /** 能力面只能可靠推断 ackMode；拓扑缺省 in-turn（生产须注入 ProtocolProfile.steer）。 */
  private inferSteerProfile(engine: EngineId | undefined): SteerInvariantProfile | undefined {
    if (engine === undefined) return undefined;
    const capabilities = ENGINE_CAPABILITIES[engine];
    if (capabilities === undefined) return undefined;
    if (capabilities.steer.state === 'unsupported') return undefined;
    const ack = capabilities.steerAck.state;
    return {
      ackMode:
        ack === 'native' ? 'confirmable' : ack === 'emulated' ? 'boundary-emulated' : 'unsupported',
      turnTopology: 'in-turn',
    };
  }

  /** 该回合在台账看来是否已经收尾（含窗口外高水位）。 */
  private turnAlreadyEnded(state: SessionState, turnId: number): boolean {
    if (turnId <= 0) return false;
    return (
      state.recentEnded.has(turnId) ||
      (state.endedHighWater !== null && turnId <= state.endedHighWater)
    );
  }

  private steerEntryOf(
    state: SessionState,
    messageId: string,
  ): SteerEntryState | undefined {
    return state.steer.entries.get(messageId);
  }

  private createSteerTombstone(
    state: SessionState,
    messageId: string,
    status: 'cancelled-engine' | 'cancelled-user',
    turnId: number | undefined,
    lateConfirmAllowed: boolean,
  ): SteerEntryState {
    const entry: SteerEntryState = {
      messageId,
      ...(turnId === undefined ? {} : { turnId }),
      ...(state.steer.epoch === undefined ? {} : { epoch: state.steer.epoch }),
      status,
      lateConfirmAllowed,
      lateConfirmed: false,
      echoCount: 0,
      duplicateConfirmReported: false,
      echoDuplicateReported: false,
      unsettledReported: false,
    };
    touchBounded(state.steer.entries, messageId, entry, INVARIANT_MAX_STEER_ENTRIES);
    return entry;
  }

  private sameSteerEpoch(state: SessionState, entry: SteerEntryState | undefined): boolean {
    if (entry?.epoch === undefined || state.steer.epoch === undefined) return true;
    return entry.epoch === state.steer.epoch;
  }

  /** `steer.confirmed` 的唯一归口：确认幂等、未知/陈旧与「同代引擎取消后迟到确认」豁免。 */
  private observeSteerConfirmed(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    event: Extract<EngineEvent, { type: 'steer.confirmed' }>,
    eventIndex: number,
  ): void {
    const messageId = typeof event.messageId === 'string' ? event.messageId : '';
    const turnId = typeof event.turnId === 'number' && Number.isFinite(event.turnId) ? event.turnId : 0;
    // 畸形/缺 id 的帧无法归户（历史录制里存在只有 type 的确认帧）：fail-open 跳过。
    if (!messageId) return;
    const entry = this.steerEntryOf(state, messageId);
    if (entry === undefined) {
      // 宿主尚未接入受理登记（wired=false）时，「未知 id」不可判定：合法确认与
      // 适配器 bug 在事件流上同形。fail-open，等宿主 noteSteerAccepted/noteSteerEpoch
      // 标记接线后才启用这条运行时规则。
      if (!state.steer.wired) return;
      this.record(
        sessionId,
        engine,
        'steer.confirmed-unknown-or-stale-epoch',
        eventIndex,
        event.type,
        { messageId, turnId, reason: 'unregistered' },
      );
      return;
    }
    if (entry.status === 'cancelled-user') {
      this.record(
        sessionId,
        engine,
        'steer.confirmed-unknown-or-stale-epoch',
        eventIndex,
        event.type,
        { messageId, turnId, reason: 'withdrawn' },
      );
      return;
    }
    if (entry.status === 'cancelled-engine') {
      if (entry.lateConfirmAllowed && this.sameSteerEpoch(state, entry)) {
        entry.status = 'confirmed';
        entry.confirmedTurnId = turnId;
        entry.lateConfirmed = true;
        return;
      }
      this.record(
        sessionId,
        engine,
        'steer.confirmed-unknown-or-stale-epoch',
        eventIndex,
        event.type,
        {
          messageId,
          turnId,
          reason: this.sameSteerEpoch(state, entry) ? 'cancelled' : 'stale-epoch',
        },
      );
      return;
    }
    if (entry.status === 'confirmed') {
      if (!entry.duplicateConfirmReported) {
        entry.duplicateConfirmReported = true;
        this.record(
          sessionId,
          engine,
          'steer.confirmed-unknown-or-stale-epoch',
          eventIndex,
          event.type,
          { messageId, turnId, reason: 'duplicate' },
        );
      }
      return;
    }
    if (entry.epoch !== undefined && state.steer.epoch !== undefined && entry.epoch !== state.steer.epoch) {
      this.record(
        sessionId,
        engine,
        'steer.confirmed-unknown-or-stale-epoch',
        eventIndex,
        event.type,
        { messageId, turnId, reason: 'stale-epoch' },
      );
      return;
    }
    // 确认携带的回合已收尾、且此前没有引擎取消墓碑：迟到的「凭空确认」不能复活旧回合
    // （契约 504 只豁免引擎取消后的真实迟到确认，即上面的 cancelled-engine 分支）。
    if (turnId > 0 && this.turnAlreadyEnded(state, turnId)) {
      this.record(
        sessionId,
        engine,
        'steer.confirmed-unknown-or-stale-epoch',
        eventIndex,
        event.type,
        { messageId, turnId, reason: 'turn-ended' },
      );
      return;
    }
    entry.status = 'confirmed';
    entry.confirmedTurnId = turnId;
    if (entry.turnId === undefined && turnId > 0) entry.turnId = turnId;
  }

  /** `steer.cancelled`：只登记墓碑（同代引擎取消允许一次迟到确认透传）。 */
  private observeSteerCancelled(
    state: SessionState,
    event: Extract<EngineEvent, { type: 'steer.cancelled' }>,
  ): void {
    const messageId = typeof event.messageId === 'string' ? event.messageId : '';
    if (!messageId) return;
    const reason = event.reason === 'user' ? 'user' : 'engine';
    const entry = this.steerEntryOf(state, messageId);
    const lateConfirmAllowed = reason === 'engine' && this.sameSteerEpoch(state, entry);
    if (entry !== undefined) {
      entry.status = reason === 'user' ? 'cancelled-user' : 'cancelled-engine';
      entry.lateConfirmAllowed = lateConfirmAllowed;
      entry.lateConfirmed = false;
      return;
    }
    this.createSteerTombstone(
      state,
      messageId,
      reason === 'user' ? 'cancelled-user' : 'cancelled-engine',
      state.steer.lastStartedTurnId,
      lateConfirmAllowed,
    );
  }

  /** `user.echo` 的 steer 侧判据：重复回显 / 回显进已收尾的自有回合。 */
  private observeSteerEcho(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    event: Extract<EngineEvent, { type: 'user.echo' }>,
    eventIndex: number,
  ): void {
    const messageId = typeof event.messageId === 'string' ? event.messageId : '';
    if (!messageId) return;
    const entry = this.steerEntryOf(state, messageId);
    if (entry === undefined) return;
    entry.echoCount += 1;
    if (entry.echoCount > 1 && !entry.echoDuplicateReported) {
      entry.echoDuplicateReported = true;
      this.record(sessionId, engine, 'steer.echo-duplicate', eventIndex, event.type, {
        messageId,
        echoCount: entry.echoCount,
        turnId: event.turnId,
      });
    }
    const echoTurnId = typeof event.turnId === 'number' ? event.turnId : 0;
    // 契约 504 的边界兜底回显固定 turnId:0（并登记下一回合 owner）；
    // 引擎取消后的真实迟到确认（lateConfirmed）允许保留确认回合号回显。
    if (echoTurnId <= 0) return;
    if (!this.turnAlreadyEnded(state, echoTurnId)) return;
    if (entry.lateConfirmed && entry.lateConfirmAllowed) return;
    this.record(sessionId, engine, 'steer.echo-after-own-turn-end', eventIndex, event.type, {
      messageId,
      turnId: echoTurnId,
      confirmedTurnId: entry.confirmedTurnId ?? null,
    });
  }

  /**
   * 回合收尾时的 steer 结算（ci-only）。
   *
   * 口径来自 `ProtocolProfile.steer`：
   *   · 中止（aborting）→ 所有拓扑都必须先取消未消费项；
   *   · confirmable + in-turn → 未消费项必须在 turn.ended 前取消；
   *   · confirmable + turn-splitting/hybrid → 正常收尾允许进入交接窗口，但下一回合
   *     收尾仍未结算即视为交接未闭环；
   *   · boundary-emulated → 回显由宿主在回合后合成，finalize 前仍未结算才算缺口。
   */
  private evaluateSteerAtTurnEnd(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    event: Extract<EngineEvent, { type: 'turn.ended' }>,
    eventIndex: number,
  ): void {
    const steerContext = this.steerProfileContextFor(sessionId, engine);
    // 拓扑相关规则只信宿主显式注入的 ProtocolProfile.steer：能力面只能推 ackMode，
    // 推不出 in-turn / turn-splitting / hybrid。未注入时 ci-only 规则 fail-open。
    if (!steerContext.explicit) return;
    const profile = steerContext.profile;
    if (profile === undefined || profile.ackMode === 'unsupported') return;
    const aborting = isAbortingTurnStopReason(event.stopReason, event.userStopped === true);
    for (const entry of state.steer.entries.values()) {
      if (entry.hostManaged === false) continue;
      if (entry.status !== 'pending' || entry.echoCount > 0) continue;
      if (entry.turnId !== undefined && entry.turnId > event.turnId) continue;
      if (entry.turnId !== undefined && entry.turnId < event.turnId) {
        // 交接窗口早已越过（后一回合都收尾了）仍未确认/取消/回显 → 闭环缺口。
        this.reportUnsettledSteer(sessionId, engine, state, entry, eventIndex, event.type, {
          reason: 'handoff-unsettled',
          turnId: event.turnId,
          acceptedTurnId: entry.turnId,
          ackMode: profile.ackMode,
          topology: profile.turnTopology,
        });
        continue;
      }
      if (aborting) {
        this.reportUnsettledSteer(sessionId, engine, state, entry, eventIndex, event.type, {
          reason: 'aborted',
          turnId: event.turnId,
          ackMode: profile.ackMode,
          topology: profile.turnTopology,
        });
        continue;
      }
      if (profile.ackMode === 'boundary-emulated') continue;
      if (profile.turnTopology !== 'in-turn') continue;
      this.reportUnsettledSteer(sessionId, engine, state, entry, eventIndex, event.type, {
        reason: 'in-turn-unsettled',
        turnId: event.turnId,
        ackMode: profile.ackMode,
        topology: profile.turnTopology,
      });
    }
  }

  private reportUnsettledSteer(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    entry: SteerEntryState,
    eventIndex: number | null,
    eventType: EngineEvent['type'] | null,
    detail: InvariantDetail,
  ): void {
    if (entry.unsettledReported) return;
    entry.unsettledReported = true;
    this.record(
      sessionId,
      engine,
      'steer.unsettled-at-turn-end',
      eventIndex,
      eventType,
      detail,
    );
  }

  /**
   * `session.status` 与开放交互卡的一致性检查。
   *
   * 两向都算错配：
   *   · `awaiting` 但只开着**非阻塞**卡 —— 后台提问绝不能把会话切进 awaiting；
   *   · `idle` 却仍开着**阻塞**卡 —— 会话已宣称空闲，前台卡却永远等不到收口。
   *
   * 只按「当前生效原因」latch 一次：重复 status 帧幂等；条件消失/原因切换后重新评估。
   * 同一状态里既有阻塞又有非阻塞卡属正常混合态（awaiting 由阻塞卡解释），不报。
   */
  private blockingMismatchOf(state: SessionState): {
    reason: NonNullable<SessionState['blockingMismatch']>;
    blockingOpen: number;
    nonBlockingOpen: number;
    sampleId?: string;
  } | undefined {
    let blockingOpen = 0;
    let nonBlockingOpen = 0;
    let sampleId: string | undefined;
    for (const interaction of state.openInteractions.values()) {
      if (interaction.blocking) blockingOpen += 1;
      else {
        nonBlockingOpen += 1;
        sampleId ??= interaction.requestId;
      }
    }
    if (state.sessionStatus === 'awaiting' && nonBlockingOpen > 0 && blockingOpen === 0) {
      return { reason: 'awaiting-with-non-blocking', blockingOpen, nonBlockingOpen, sampleId };
    }
    if (state.sessionStatus === 'idle' && blockingOpen > 0) {
      return { reason: 'idle-with-blocking', blockingOpen, nonBlockingOpen };
    }
    return undefined;
  }

  private evaluateBlockingMismatch(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    eventIndex: number,
    eventType: EngineEvent['type'],
  ): void {
    const mismatch = this.blockingMismatchOf(state);
    // 合法的 resolved → session.status 收卡序列中，前台卡消失后可能只剩后台卡；
    // 等状态帧到位再判，若状态帧始终没来则由 finalize 捕捉稳定错配。
    if (eventType === 'permission.resolved' && mismatch?.reason === 'awaiting-with-non-blocking') return;
    if (mismatch === undefined) {
      state.blockingMismatch = undefined;
      return;
    }
    const { reason, blockingOpen, nonBlockingOpen, sampleId } = mismatch;
    if (state.blockingMismatch === reason) return;
    state.blockingMismatch = reason;
    this.record(sessionId, engine, 'permission.blocking-mismatch', eventIndex, eventType, {
      reason,
      status: state.sessionStatus ?? null,
      blockingOpen,
      nonBlockingOpen,
      ...(reason === 'awaiting-with-non-blocking' && sampleId !== undefined
        ? { requestId: sampleId }
        : {}),
    });
  }

  /**
   * `turn.ended` 对交互卡的两条判定（都只消费共享 `interactionPolicy`）：
   *   · 存活判定：正常 end_turn/background 下 `survivesTurnEnd` 为真 → 记存活位；
   *     显式中止（userStopped / cancelled 等）一律清位，随后裸 resolved 不算提前取消；
   *   · ci-only 取证：本回合的**普通前台**卡（blocking 且回合级）在正常收尾时仍未结清。
   *
   * 提前取消不在这里报，而是在随后那张卡的裸 `permission.resolved` 上判定 —— 只有
   * 真正被取消才算，避免「回合结束瞬间还没结算」被误判。
   */
  private applyTurnEndToInteractions(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    event: Extract<EngineEvent, { type: 'turn.ended' }>,
    eventIndex: number,
  ): void {
    const ctx: TurnEndCtx = {
      stopReason: event.stopReason,
      userStopped: event.userStopped === true,
    };
    const ordinary =
      event.userStopped !== true &&
      (event.stopReason === 'end_turn' || event.stopReason === 'background');
    for (const interaction of state.openInteractions.values()) {
      // 并发回合：较新回合的卡不属于本次收尾，保持原判定。
      if (interaction.turnId > event.turnId) continue;
      const survives = survivesTurnEnd(
        {
          requestId: interaction.requestId,
          background: interaction.background,
          blocking: interaction.blocking,
          persistence: interaction.persistence,
        },
        ctx,
      );
      interaction.survivedTurnEnd = survives;
      if (survives) interaction.survivedStopReason = event.stopReason;
      else delete interaction.survivedStopReason;
    }
    if (!ordinary) return;
    for (const interaction of state.openInteractions.values()) {
      if (interaction.turnId !== event.turnId) continue;
      if (!interaction.blocking || interaction.persistence !== 'turn') continue;
      this.record(
        sessionId,
        engine,
        'permission.foreground-unsettled-at-turn-end',
        eventIndex,
        event.type,
        {
          requestId: interaction.requestId,
          turnId: interaction.turnId,
          isQuestion: interaction.isQuestion,
        },
      );
    }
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
    const steerProfileContext = this.steerProfileContextFor(
      sessionId,
      state.lastEngine ?? this.staticEngine,
    );
    const unsettledSteers = [...state.steer.entries.values()]
      .filter((entry) => entry.hostManaged !== false)
      .filter((entry) => entry.status === 'pending' && entry.echoCount === 0)
      .filter(
        () =>
          steerProfileContext.explicit &&
          steerProfileContext.profile !== undefined &&
          steerProfileContext.profile.ackMode !== 'unsupported',
      )
      .map((entry) => ({
        messageId: entry.messageId,
        ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
      }))
      .sort((a, b) => a.messageId.localeCompare(b.messageId));

    const finalizeViolations: TurnInvariantViolation[] = [];
    const blockingMismatch = this.blockingMismatchOf(state);
    if (blockingMismatch !== undefined && state.blockingMismatch !== blockingMismatch.reason) {
      finalizeViolations.push(
        this.finalizeViolation('permission.blocking-mismatch', {
          reason: blockingMismatch.reason,
          status: state.sessionStatus ?? null,
          blockingOpen: blockingMismatch.blockingOpen,
          nonBlockingOpen: blockingMismatch.nonBlockingOpen,
          ...(blockingMismatch.sampleId === undefined ? {} : { requestId: blockingMismatch.sampleId }),
        }),
      );
    }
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
    if (
      openTurns.length === 0 &&
      activeRetries.length === 0 &&
      state.recentEnded.size > 0 &&
      ((state.sessionStatus === 'running' && state.sealed?.reason !== 'disposed') ||
        state.pendingIdleAfterNormalTurn)
    ) {
      finalizeViolations.push(
        this.finalizeViolation('session.status.running-at-finalize', {
          status: state.sessionStatus ?? null,
          pendingIdleAfterNormalTurn: state.pendingIdleAfterNormalTurn,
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
    for (const steer of unsettledSteers) {
      finalizeViolations.push(
        this.finalizeViolation('steer.unsettled-at-turn-end', {
          messageId: steer.messageId,
          turnId: steer.turnId ?? null,
          reason: 'finalize',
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
      unsettledSteers,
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
      openInteractions: 0,
      reported: 0,
      reportedOccurrences: 0,
      settledTaskIds: 0,
      openTaskIds: 0,
      steerEntries: 0,
      endedTurnStops: 0,
      concurrentLowerTurns: 0,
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
      total.openInteractions += state.openInteractions.size;
      total.reported += state.reported.size;
      for (const count of state.reported.values()) total.reportedOccurrences += count;
      total.settledTaskIds += state.settledTaskIds.size;
      total.openTaskIds += state.openTaskIds.size;
      total.steerEntries += state.steer.entries.size;
      total.endedTurnStops += state.endedTurnStops.size;
      total.concurrentLowerTurns += state.concurrentLowerTurns.size;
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

  private evaluateTimingConservation(
    sessionId: string,
    engine: EngineId | undefined,
    state: SessionState,
    event: Extract<EngineEvent, { type: 'turn.ended' }>,
    eventIndex: number,
  ): void {
    const turnTiming = state.turnTimings.get(event.turnId);
    state.turnTimings.delete(event.turnId);
    if (!this.checkTimingConservation) return;
    const perCall = isPerCallTimingEngine(
      {
        staticEngine: this.staticEngine,
        usageTimingProfile: this.usageTimingProfile,
        usageTimingProfileOf: this.usageTimingProfileOf,
      },
      sessionId,
      engine,
    );
    const violation = evaluateTurnTimingConservation(turnTiming, event, this.now(), perCall, {
      checkDeficit: this.checkTimingDeficit,
    });
    if (violation) {
      this.record(sessionId, engine, 'usage.timing-conservation', eventIndex, event.type, violation);
    }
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
      state.activeRetries.size === 0 &&
      state.steer.entries.size === 0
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
