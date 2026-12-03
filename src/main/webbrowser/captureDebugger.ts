/**
 * capture 初始化阶段序列（从 `WebBrowserService.ensureDebugger` 搬出的减法模块，契约 209①/§5.6）。
 *
 * 为什么单独成文件：`WebBrowserService.ts` 是 arch-budget 零余量的热文件（契约 452），
 * 而这段序列只依赖 Debugger 的四条接口（isAttached / attach / detach / sendCommand），
 * 零 electron 运行时依赖 —— 放成叶子模块既能让热文件净减，又能用假 debugger 直测
 * 阶段顺序、失败续跑与阶段超时（不必起真 Electron）。
 *
 * 阶段语义（与迁移前逐条等价，除 frame 阶段新增 3s 上限）：
 *  - attach：未挂 → attach('1.3') + 绑定 message/detach 监听；失败抛错（renderer 未就绪）。
 *  - net：Page/Runtime/DOM enable（失败抛错）+ Network.enable / Target.setAutoAttach（**静默降级**，
 *    现状如此：旧版无这些域时批注/采集主链路仍要能用）；结束后置 captureReady。
 *  - frame：Page.getFrameTree（**带阶段超时**）→ mainFrameId + frameReady + onFrameReady；
 *    超时/抛错 → frameReady 假、保留 dbg、下次续跑（不 detach、不重复 attach）。
 *  - layer：批注 binding + 注入脚本（失败抛错）+ 通知层（静默降级）。
 *
 * `captureReady` 的置真点必须在 net 阶段结束（**不是** attach 之后）：它代表「Network 域已尝试」，
 * 是首次导航前预热闸门的判据（契约 209①）。`frameReady` 才代表 frame tree 已落盘。
 *
 * 预算与代次纪律（多等待者修复）：
 *  - 每条命令的 deadline = `min(阶段上限, 剩余总预算)`；总预算必须 ≥ 串行阶段预算和
 *    （{@link CAPTURE_INIT_TOTAL_MS} 的构造保证），否则「每条都成功」的慢成功会被整代判死。
 *  - 旧代（超时换代 / detach / 销毁）在每个 await 边界抛 {@link CaptureInitAbortedError} 自行停住；
 *    等待者由 {@link ensureCaptureInit} 共享同一代，确定性失败拿同一错误、超时只由赢家换代。
 */

import type { WebNetworkEntry } from '../../shared/webBrowser';
import { withDeadline } from '../util/async';
import { L } from '../i18n';
import { ANNOTATION_LAYER_SRC } from './annotationLayer';
import { WEB_NOTIFY_LAYER_SRC } from './webNotifyLayer';

/** Debugger 最小面（Electron.Debugger 结构兼容；测试用假实现）。 */
export interface CaptureDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  detach(): void;
  sendCommand(method: string, commandParams?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
}

/** 采集阶段标志。**调用方持有并跨调用复用**：失败后下次只续跑未完成的阶段。 */
export interface CaptureFlags {
  dbgAttached: boolean;
  captureReady: boolean;
  frameReady: boolean;
  layerReady: boolean;
  mainFrameId: string | null;
}

export type CaptureStage = 'attach' | 'net' | 'frame' | 'layer';

export interface CaptureStageHooks {
  /** message / detach 监听绑定（调用方用 WeakSet 保证同一 debugger 只绑一次）。 */
  bindEvents(dbg: CaptureDebugger): void;
  /** frame tree 落盘后通知（桥要重 diff 广播 attachedToTarget）。 */
  onFrameReady(mainFrameId: string): void;
  /** 阶段失败诊断出口（不改变失败语义：该抛的仍然抛）。 */
  onStageError?(stage: CaptureStage, err: unknown): void;
  /** frame 阶段上限；<=0 时回落到 {@link CAPTURE_STAGE_TIMEOUT_MS}。 */
  stageTimeoutMs: number;
  /** 整代 init 的总预算；缺省 = {@link CAPTURE_INIT_TOTAL_MS}，`<=0` = 不限（每次 send 只受阶段上限约束）。
   *  生效后每条命令的 deadline 取 `min(阶段上限, 剩余总预算)`。 */
  totalTimeoutMs?: number;
}

/** frame 阶段默认上限（空 view 上 Page.getFrameTree 会永久挂起，契约 209① 实测 3s 超时）。 */
export const CAPTURE_STAGE_TIMEOUT_MS = 3_000;

/** 一次 init 最坏情况要**串行**发出的 CDP 命令数：net 6（Page/Runtime/DOM/Network/Log/Target）
 *  + frame 1（getFrameTree）+ layer 4（批注 binding/脚本 + 通知层 binding/脚本）。 */
const CAPTURE_INIT_SERIAL_COMMANDS = 11;

/** 串行阶段预算之和 = 每条命令都恰好用到自己的阶段上限的最坏总耗时。 */
export const CAPTURE_INIT_STAGE_BUDGET_MS = CAPTURE_STAGE_TIMEOUT_MS * CAPTURE_INIT_SERIAL_COMMANDS;

/**
 * 一次 capture init 的总预算。**必须 ≥ {@link CAPTURE_INIT_STAGE_BUDGET_MS}**：
 * 旧值 12s 小于串行阶段预算之和（30s），于是「每条命令 2.5s 都成功」的慢成功会被总预算
 * 判死 —— 整代 init 白跑、`ensureDebugger` 抛超时、等待者各自换代（本次修复的根因）。
 * 总预算只是**兜底**（正常路径每条命令都有自己的阶段上限，几毫秒就回来）；
 * 多出来的 6s 覆盖同步 attach/detach/bind 与事件循环抖动。
 */
export const CAPTURE_INIT_TOTAL_MS = CAPTURE_INIT_STAGE_BUDGET_MS + 6_000;

/** 等待一代 init 的外层兜底：比内部总预算再宽 2s，保证正常路径先由内部 deadline 失败
 *  （内部失败带方法名/预算，外层只有一句「初始化超时」）。 */
export const CAPTURE_INIT_WAIT_MS = CAPTURE_INIT_TOTAL_MS + 2_000;

/** 单次 `ensureCaptureInit` 最多经历几代（超时换代有界：只由 compare-and-invalidate
 *  的赢家换代，输家重读状态等新代，不会各起一代）。 */
const CAPTURE_INIT_MAX_GENERATIONS = 3;

/** 采集四真：attach / Network 已尝试 / frame tree / 注入层。 */
export function isCaptureReady(flags: CaptureFlags): boolean {
  return flags.dbgAttached && flags.captureReady && flags.frameReady && flags.layerReady;
}

/** agent 目标是否可暴露：**必须同时** frameReady 与 mainFrameId（只有 id 是陈旧残留）。 */
export function isTargetExposed(flags: CaptureFlags): boolean {
  return flags.frameReady && !!flags.mainFrameId;
}

/** detach / 销毁 view 后的采集状态收口：四标志 + mainFrameId 同清。
 *  变异点：只清 captureReady → frameReady 残留为真，目标继续被暴露。 */
export function clearedCaptureState(): Omit<CaptureFlags, "dbgAttached"> {
  return {
    captureReady: false,
    frameReady: false,
    layerReady: false,
    mainFrameId: null,
  };
}

/** 预热缓存清理的身份判据（C9）：只有当前缓存仍是本次 race 才清 ——
 *  旧 warm 迟到落定不得清掉新 warm（否则同 tab 会并发起第二条预热）。 */
export function isCurrentCaptureWarmup(
  current: unknown,
  raced: unknown,
): boolean {
  return current === raced;
}

/** layer 阶段幂等错误：重复注册 binding / 重复注入脚本在重试时必然出现，
 *  视为已生效（spec §5.6 / §7.3：真机确认前先按「already exists 即成功」防御）。 */
function isAlreadyExistsError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /already exists|duplicate|has already been added/i.test(message);
}

/** 旧代 init 被作废（超时换代 / detach / 销毁）后，在每个 await 边界抛出的取消信号。
 *  它不是「确定性失败」：等待者据此重读状态（新代可能已在跑），而不是把旧代错误当结论。 */
export class CaptureInitAbortedError extends Error {
  constructor() {
    super('capture init aborted: generation superseded');
    this.name = 'CaptureInitAbortedError';
  }
}

/** 是否「旧代被作废」的取消信号（不是确定性失败，等待者应重读状态而不是抛出）。 */
export function isCaptureInitAborted(err: unknown): boolean {
  return err instanceof CaptureInitAbortedError;
}

/** 整代总预算耗尽的确定性失败：**阶段内静默降级不得吞掉**（吞掉后每条后续命令都会
 *  立刻失败，最后只剩一句无信息量的「xxx timed out after 0ms」）。 */
class CaptureInitBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptureInitBudgetError';
  }
}

function isBudgetExhausted(err: unknown): boolean {
  return err instanceof CaptureInitBudgetError;
}

/**
 * 本次 init 的工作 flags（§5.6 续跑纪律，I12）：
 * - 已挂且监听已绑（tab.dbg === dbg）→ 保留已完成阶段，从失败阶段续跑
 *   （不 detach、不重复 attach/enable）；
 * - 已挂但监听未绑 = 真正的半初始化残留 → 必须重挂，**同时清零三标志**：
 *   新 debugger 会话上旧域的 enable 不成立，net 阶段必须重发四条 enable；
 * - 未挂 → 全新 init，同样清零（旧标志属于已作废的 debugger 会话）。
 * 变异点：强制 dbgAttached=false 却不清零 → attach 重跑而 net 被跳过，
 * Page/Network 域永久未 enable（capture.continuation 集成用例红）。
 */
export function deriveCaptureFlags(
  current: CaptureFlags,
  attached: boolean,
  eventsBound: boolean,
): CaptureFlags {
  if (attached && eventsBound) return { ...current, dbgAttached: true };
  return {
    ...current,
    dbgAttached: false,
    captureReady: false,
    frameReady: false,
    layerReady: false,
    mainFrameId: null,
  };
}

/** initDebugger 的 tab 最小面（`WebTab` 结构满足；测试可直造字面量）。 */
export interface CaptureTabState {
  dbg: CaptureDebugger | null;
  captureReady: boolean;
  frameReady: boolean;
  layerReady: boolean;
  mainFrameId: string | null;
}

export interface CaptureInitState extends CaptureTabState {
  captureEpoch: number;
  initPromise: Promise<void> | null;
  captureWarmup: Promise<void> | null;
}

/** 读时从 tab 派生 CaptureFlags（单一派生口径：driver 的 isReady 与宿主的状态查询共用）。 */
export function captureFlagsOf(tab: CaptureTabState): CaptureFlags {
  return {
    dbgAttached: !!tab.dbg?.isAttached(),
    captureReady: tab.captureReady,
    frameReady: tab.frameReady,
    layerReady: tab.layerReady,
    mainFrameId: tab.mainFrameId,
  };
}

/** 仅作废身份完全匹配的超时 init；旧 timeout 不得清掉后来者。 */
export function invalidateCaptureInit(
  tab: CaptureInitState,
  epoch: number,
  init: Promise<void>,
  detach: () => void,
): boolean {
  if (tab.captureEpoch !== epoch || tab.initPromise !== init) return false;
  tab.captureEpoch++;
  tab.initPromise = null;
  tab.dbg = null;
  Object.assign(tab, clearedCaptureState());
  tab.captureWarmup = null;
  try { detach(); } catch { /* best-effort：代次与 flags 已先行失效 */ }
  return true;
}

/** `ensureCaptureInit` 需要的 tab 最小面（`WebTab` 结构满足它）。 */
export interface CaptureInitSlot {
  captureEpoch: number;
  initPromise: Promise<void> | null;
}

/** `ensureCaptureInit` 的宿主接线（生产 = WebBrowserService.ensureDebugger 的三条实现）。 */
export interface CaptureInitDriver {
  /** 采集是否已就绪（四真 + debugger 仍 attached）。 */
  isReady(): boolean;
  /** 起一代 init（epoch 已自增；实现方不得再 await 后才写回 initPromise）。 */
  start(epoch: number): Promise<void>;
  /** 超时作废（必须 compare-and-invalidate：epoch/initPromise 不匹配时零副作用）。 */
  invalidate(epoch: number, pending: Promise<void>): void;
}

/**
 * `createCaptureInitDriver` 的宿主接线：只暴露真正的外部依赖（起一代 init / 取要摘的 debugger /
 * 作废后通知），**接线语义本身留在 {@link createCaptureInitDriver}**，测试不再手抄一份 driver。
 */
export interface CaptureInitHost {
  /** 当前采集标志视图（生产 = `captureFlagsOf(tab)`；即便宿主给的是缓存快照，
   *  也不得越过 isReady 的 attached 判据）。 */
  flags(): CaptureFlags;
  /** 起一代 init（生产 = `WebBrowserService.initDebugger`：真 `initCaptureForTab` + 总预算 + isCurrent）。 */
  init(epoch: number): Promise<void>;
  /** 作废时要摘的 debugger（生产 = `tab.dbg ?? tab.view?.webContents.debugger`）。 */
  debugger(): CaptureDebugger | null;
  /** 作废成功后的通知（生产 = agentTargetsNotify：桥侧摘目标）。 */
  onInvalidated?(): void;
}

/**
 * 把 tab 与宿主接线组装成 {@link CaptureInitDriver}（契约 203：测试驱动生产接线，不手抄 driver）。
 *
 * 三条接线语义（每条都有对应负例）：
 *  - **isReady = debugger 仍 attached && 四真**。只看 flags 会认下 detach 后的陈旧就绪态；
 *    只看 attached 会永久残废（frame 失败后不再续跑）。
 *  - **start 把 epoch 原样交给宿主**（生产 initDebugger 用 `tab.captureEpoch === epoch` 作 isCurrent，
 *    并把 `CAPTURE_INIT_TOTAL_MS` 交给 initCaptureForTab），返回同一条 promise（单飞闸门据此共享一代）。
 *  - **invalidate 走 compare-and-invalidate**：epoch/initPromise 不匹配时**零副作用**（不 detach、
 *    不通知）；匹配时先摘 debugger（仍 attached 才 detach）再通知桥重 diff。
 */
export function createCaptureInitDriver(
  tab: CaptureInitState,
  host: CaptureInitHost,
): CaptureInitDriver {
  return {
    isReady: () => !!tab.dbg?.isAttached() && isCaptureReady(host.flags()),
    start: (epoch) => host.init(epoch),
    invalidate: (epoch, pending) => {
      const dbg = host.debugger();
      const invalidated = invalidateCaptureInit(tab, epoch, pending, () => {
        if (dbg?.isAttached()) dbg.detach();
      });
      if (invalidated) host.onInvalidated?.();
    },
  };
}

/**
 * 多等待者单飞闸门（从 `WebBrowserService.ensureDebugger` 搬出的可测 seam）。
 *
 * 三条硬语义（旧实现每条都违反，N 个等待者会各起一代）：
 *  1. **共享一代**：判空 → 自增代次 → 写回 initPromise 之间没有 await，
 *     同一拍的其它等待者只会看到这条 promise（不会各自 start）。
 *  2. **共享拒绝同错**：一代 init 确定性失败时，同代所有等待者拿到**同一个错误对象**，
 *     不再把错误吞掉后各自重试；只有之后新来的调用才会起新代。
 *  3. **超时只由赢家换代**：超时走 `driver.invalidate`（compare-and-invalidate），
 *     输家重读状态等赢家起的新代；旧代由 `isCurrent` 在每个 await 后自行停住。
 *  detach / 销毁会让旧代在下个 await 边界抛 {@link CaptureInitAbortedError}，
 *  等待者据此重读状态（不会永远悬挂在一条死 promise 上）。
 */
export async function ensureCaptureInit(
  slot: CaptureInitSlot,
  driver: CaptureInitDriver,
  opts?: { waitTimeoutMs?: number; maxGenerations?: number },
): Promise<void> {
  const waitTimeoutMs = opts?.waitTimeoutMs && opts.waitTimeoutMs > 0
    ? opts.waitTimeoutMs
    : CAPTURE_INIT_WAIT_MS;
  const maxGenerations = opts?.maxGenerations && opts.maxGenerations > 0
    ? opts.maxGenerations
    : CAPTURE_INIT_MAX_GENERATIONS;
  for (let generation = 0; generation < maxGenerations; generation++) {
    if (driver.isReady()) return;
    let pending = slot.initPromise;
    if (!pending) {
      // 单飞（见上文语义 1）：这三步同步完成，中途没有 await。
      const epoch = ++slot.captureEpoch;
      const created = driver.start(epoch);
      slot.initPromise = created;
      const clear = (): void => {
        if (slot.initPromise === created) slot.initPromise = null;
      };
      void created.then(clear, clear);
      pending = created;
    }
    const pendingEpoch = slot.captureEpoch;
    let timedOut = false;
    try {
      await withDeadline(pending, waitTimeoutMs, () => {
        timedOut = true;
        try {
          driver.invalidate(pendingEpoch, pending);
        } catch { /* best-effort：作废失败也要让本等待者重读状态（不能把定时器回调抛炸） */ }
        return new Error(L('debugger 初始化超时', 'Debugger initialization timed out'));
      });
    } catch (err) {
      // 超时（本代已由赢家作废）或旧代被作废：重读状态（新代可能已在跑/已就绪）。
      if (timedOut || isCaptureInitAborted(err)) continue;
      // 共享 init 的确定性拒绝：同代等待者拿同一错误，不再各自起新代。
      throw err;
    }
  }
  if (!driver.isReady()) throw new Error(L('debugger 初始化失败', 'Debugger initialization failed'));
}

/**
 * agent 数据工具的 network 投影：**剔除正文 `body`**（正文走 `agentNetworkBodies` 按需取，
 * 避免整份快照把几十条 64KB 正文塞进工具输出），其余元数据原样保留（含 `bodyTruncated`）。
 * 调试抽屉的 `debugSnapshot` **不走这里**：那里是用户本机查看，正文原样给。
 */
export function agentNetworkEntries(netLog: readonly WebNetworkEntry[]): WebNetworkEntry[] {
  return netLog.map((entry) => {
    const copy: WebNetworkEntry = { ...entry };
    delete copy.body;
    return copy;
  });
}

/**
 * initDebugger 的可测 seam（契约 203 假绿修复）：派生 flags → 跑阶段序列 →
 * 按 debugger 身份回写。`WebBrowserService.initDebugger` 与
 * `capture.continuation` 集成用例**共用本函数**，测试不再手工复刻派生。
 *
 * 变异点：把第三参写死 false（或派生前置空 tab.dbg）→ 已挂且监听已绑的续跑
 * 被误判成新会话：detach+attach 重跑、net 阶段被跳过（continuation 用例红）。
 */
export async function initCaptureForTab(
  dbg: CaptureDebugger,
  tab: CaptureTabState,
  hooks: CaptureStageHooks,
  onFlags?: (flags: CaptureFlags) => void,
  isCurrent?: () => boolean,
): Promise<void> {
  const current = (): boolean => isCurrent?.() ?? true;
  const flags = deriveCaptureFlags(
    {
      dbgAttached: !!tab.dbg?.isAttached(),
      captureReady: tab.captureReady,
      frameReady: tab.frameReady,
      layerReady: tab.layerReady,
      mainFrameId: tab.mainFrameId,
    },
    dbg.isAttached(),
    tab.dbg === dbg,
  );
  const guardedHooks: CaptureStageHooks = {
    ...hooks,
    bindEvents: (bound) => {
      if (current()) hooks.bindEvents(bound);
    },
    onFrameReady: (mainFrameId) => {
      if (current()) hooks.onFrameReady(mainFrameId);
    },
  };
  try {
    await runCaptureInit(dbg, flags, guardedHooks, current);
  } catch (err) {
    // 旧代被作废（超时换代 / detach / 销毁）不是失败：本代静默结算 —— 不写 flags、
    // 不触发钩子，由等待者（ensureCaptureInit）重读状态决定是否起新代。
    if (!isCaptureInitAborted(err)) throw err;
  } finally {
    if (current()) onFlags?.(flags);
    if (tab.dbg === dbg && current()) {
      tab.captureReady = flags.captureReady;
      tab.frameReady = flags.frameReady;
      tab.layerReady = flags.layerReady;
      tab.mainFrameId = flags.mainFrameId;
    }
  }
}

/**
 * 阶段序列（调用方已做单飞与早退判定）。`isCurrent` 是代次活性判据：每个 `await` 之后
 * 都重读 —— 旧代（超时换代 / detach / 销毁）必须在下一个边界停住，不得继续发后续阶段
 * 命令，也不得再写 flags / 触发钩子。
 */
export async function runCaptureInit(
  dbg: CaptureDebugger,
  flags: CaptureFlags,
  hooks: CaptureStageHooks,
  isCurrent?: () => boolean,
): Promise<void> {
  const current = (): boolean => isCurrent?.() ?? true;
  const assertCurrent = (): void => {
    if (!current()) throw new CaptureInitAbortedError();
  };
  /** 静默降级（Network/Target 域缺失）只吞「域能力失败」；旧代作废与总预算耗尽必须上抛。 */
  const degradable = (err: unknown): boolean => !isCaptureInitAborted(err) && !isBudgetExhausted(err);
  const timeoutMs = hooks.stageTimeoutMs > 0 ? hooks.stageTimeoutMs : CAPTURE_STAGE_TIMEOUT_MS;
  /** 总预算 deadline：每条命令的 deadline 取 min(阶段上限, 剩余总预算)，
   *  这样「每条都成功」的慢成功不会被总预算判死，而总预算仍然真的封顶。
   *  缺省即 {@link CAPTURE_INIT_TOTAL_MS}；显式传 `<=0` 表示不限（仅测试/诊断用）。 */
  const totalMs = hooks.totalTimeoutMs === undefined ? CAPTURE_INIT_TOTAL_MS : hooks.totalTimeoutMs;
  const deadlineAt = totalMs > 0 ? Date.now() + totalMs : 0;
  const remainingMs = (): number =>
    (deadlineAt > 0 ? Math.max(0, deadlineAt - Date.now()) : Number.POSITIVE_INFINITY);
  /** 每条 CDP 命令都带阶段 deadline：net/layer 不能只靠外层 initPromise 预算，
   *  单条命令悬挂会占住共享 debugger 队列并拖死后续所有阶段。 */
  const send = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    assertCurrent();
    const remaining = remainingMs();
    if (remaining <= 0) {
      throw new CaptureInitBudgetError(`${method} not sent: capture init total budget (${totalMs}ms) exhausted`);
    }
    const budget = Math.min(timeoutMs, remaining);
    let result: T;
    try {
      result = await withDeadline(
        dbg.sendCommand(method, params) as Promise<T>,
        budget,
        () => (budget < timeoutMs
          ? new CaptureInitBudgetError(`${method} timed out: capture init total budget (${totalMs}ms) exhausted`)
          : new Error(`${method} timed out after ${timeoutMs}ms`)),
      );
    } catch (err) {
      // 本代已被作废（detach/销毁/超时换代）：命令失败不再归因到域能力，
      // 交等待者重读状态（起新代），而不是把旧代超时当确定性失败抛给所有人。
      if (!current()) throw new CaptureInitAbortedError();
      throw err;
    }
    assertCurrent();
    return result;
  };

  if (!flags.dbgAttached) {
    try {
      // 半初始化残留：flags 说没挂但 debugger 仍 attached（上次 init 在 attach 后抛错）。
      // 先摘再挂，与迁移前 ensureDebugger 的「摘掉重来」同口径（detach 失败不阻断重挂）。
      if (dbg.isAttached()) {
        try { dbg.detach(); } catch { /* noop */ }
      }
      dbg.attach('1.3');
      flags.dbgAttached = true;
      hooks.bindEvents(dbg);
    } catch (err) {
      hooks.onStageError?.('attach', err);
      throw err;
    }
  }

  if (!flags.captureReady) {
    try {
      await send('Page.enable');
      await send('Runtime.enable');
      // iframe 深度穿透需要 DOM.getFrameOwner/getBoxModel/describeNode。
      await send('DOM.enable');
      // Network / Log 捕获（调试抽屉与 Console 完整兜底）：与批注共用同一 debugger；失败静默，不影响批注链路。
      try { await send('Network.enable'); } catch (err) { if (!degradable(err)) throw err; }
      try { await send('Log.enable'); } catch (err) { if (!degradable(err)) throw err; }
      // 子 target 自动挂载（OOPIF / Worker）：它们各自是独立 target，不挂进来就采不到其内部请求。
      // `waitForDebuggerOnStart: true` 让子 target 在跑第一个脚本前暂停，先把它的 Network 域
      // enable 再放行（放行在 onAttachedToTarget 的 finally，不可省）。
      try {
        await send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        });
      } catch (err) {
        // 不支持该域（旧版）：子 target 采集降级为不采，不影响页面侧；
        // 但旧代作废 / 总预算耗尽不能被降级吞掉（否则会继续发注定失败的后续阶段）。
        if (!degradable(err)) throw err;
      }
      // 走到这里 Network 域已尝试生效：首次导航的闸门此后不再拦（见 warmUpCapture）。
      flags.captureReady = true;
    } catch (err) {
      // 旧代被作废 / 总预算耗尽都不是阶段失败：不报诊断、不归因到域能力。
      if (!current()) throw new CaptureInitAbortedError();
      if (isCaptureInitAborted(err) || isBudgetExhausted(err)) throw err;
      hooks.onStageError?.('net', err);
      throw err;
    }
  }

  if (!flags.frameReady) {
    try {
      const tree = await send<{ frameTree?: { frame?: { id?: string } } } | undefined>('Page.getFrameTree');
      const mainFrameId = tree?.frameTree?.frame?.id;
      if (!mainFrameId) throw new Error('Page.getFrameTree returned no main frame');
      flags.mainFrameId = mainFrameId;
      flags.frameReady = true;
      hooks.onFrameReady(mainFrameId);
    } catch (err) {
      // 保留 dbg：下次调用从 frame 阶段续跑（不重复 attach / enable）。
      flags.frameReady = false;
      // 本代已作废（detach/销毁/超时换代）：交等待者重读状态，不归因到 frame 阶段。
      if (!current()) throw new CaptureInitAbortedError();
      if (isCaptureInitAborted(err) || isBudgetExhausted(err)) throw err;
      hooks.onStageError?.('frame', err);
      throw err;
    }
  }

  if (!flags.layerReady) {
    try {
      try {
        await send('Runtime.addBinding', {
          name: '__cyberAnnotateSend',
          executionContextName: 'cyber-annotate',
        });
      } catch (err) {
        // 重复注册是幂等的（上次 layer 半途失败后重试 / 同会话重入）：不算失败。
        if (!isAlreadyExistsError(err)) throw err;
      }
      try {
        await send('Page.addScriptToEvaluateOnNewDocument', {
          source: ANNOTATION_LAYER_SRC,
          worldName: 'cyber-annotate',
        });
      } catch (err) {
        if (!isAlreadyExistsError(err)) throw err;
      }
      flags.layerReady = true;
    } catch (err) {
      flags.layerReady = false;
      if (!current()) throw new CaptureInitAbortedError();
      if (isCaptureInitAborted(err) || isBudgetExhausted(err)) throw err;
      hooks.onStageError?.('layer', err);
      throw err;
    }
    // 网页通知层：**主世界**注入（不带 worldName）—— 要 hook 页面的 window.Notification
    // 与 navigator.setAppBadge，isolated world 改不动页面全局。binding 也不带
    // executionContextName（覆盖主世界），与批注的 __cyberAnnotateSend 并存互不影响。
    // 失败静默：通知层缺席只等于「网页通知看不到」，不影响批注/采集/导航主链路。
    try {
      await send('Runtime.addBinding', { name: '__cyberNotifySend' });
      await send('Page.addScriptToEvaluateOnNewDocument', { source: WEB_NOTIFY_LAYER_SRC });
    } catch (err) { if (isCaptureInitAborted(err) || isBudgetExhausted(err)) throw err; /* 通知层降级：无网页通知 */ }
  }
}
