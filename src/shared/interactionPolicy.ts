/**
 * interactionPolicy — 交互（审批 / 提问卡）生命周期的唯一纯策略层。
 *
 * 为什么需要它：同一条「后台提问算不算未决、能不能跨回合/重启存活、要不要挡住
 * 适配器休眠、是不是同一张卡的重放」此前在折叠层、两个生命周期内核、远程审批
 * 投影、通知器、会话休眠与历史恢复里各写一份，判据彼此漂移（例如折叠层只看
 * `background`，远程层自己手写 stopReason 中止表）。
 *
 * 零 react / electron / zustand / Node / DOM 依赖：shared、主进程、移动端共用。
 */

/**
 * 用户主动空答 / 生命周期取消共用的唯一哨兵选项 id。
 *
 * 语义：交互**没有被作答**，但已不可再答（折叠层收到裸 `permission.resolved`、
 * 回合中止收口、重启 / 交接恢复）。它同时是「用户主动跳过」与「生命周期取消」
 * 的同一结论 —— 生产代码只许引用本常量，不得再手写字符串字面量（G6 静态门禁）。
 */
export const CANCELLED_INTERACTION_OPTION_ID = '__cancelled__';

/** 交互存活维度（二维模型）：回合末还是会话末。 */
export type InteractionPersistence = 'turn' | 'session';

/** 交互判据的最小结构：引擎帧、消息卡、远程审批快照都映射到它。 */
export interface InteractionShape {
  /** 同一交互的稳定标识；重放 / 原位升级共用它。 */
  requestId?: string;
  /** 旧字段：后台非阻塞提问。保留兼容，等价于 `blocking === false`。 */
  background?: boolean;
  /** 是否阻塞前台回合（会话切 awaiting、参与提问卡排序）。缺省 true。 */
  blocking?: boolean;
  /** 显式存活维度；缺省由 background / blocking 推导。 */
  persistence?: InteractionPersistence;
  /** 消息卡的已答哨兵；存在即已 settle。 */
  answeredOptionId?: string;
  /** 消息卡的作答时刻；存在即已 settle。 */
  resolvedAt?: number;
  /** 非消息形态（远程审批快照等）的显式结算位。 */
  settled?: boolean;
  /** 显式「返回上一题」的新一代卡（合法 reopen）：同一 requestId 也不得按重放去重。 */
  reopen?: boolean;
}

/** 桌面壳只读查询返回的未决交互。 */
export interface OpenInteraction extends InteractionShape {
  kind: 'permission' | 'ask_user';
  requestId: string;
}

/** 回合收尾上下文：与 `buildFoldCtx` 的 `aborted` 同口径。 */
export interface TurnEndCtx {
  stopReason?: string;
  userStopped?: boolean;
  /** 引擎侧上下文已不可信（`session.contextLost`）：任何交互都不可再答。 */
  contextLost?: boolean;
  /** 适配器/会话销毁：无条件收口。 */
  dispose?: boolean;
}

/** 进程恢复上下文：只有 live（进程仍在、适配器仍活、服务端核验 pending）才可能存活。 */
export type InteractionRecoveryMode = 'restart' | 'handover' | 'live';

export interface RecoveryCtx {
  mode: InteractionRecoveryMode;
  /** live 模式下当前会话是否仍持有活适配器。 */
  adapterAlive?: boolean;
  /** live 模式下是否已用服务端权威 pending 列表核验该交互仍然存在。 */
  serverPendingVerified?: boolean;
}

/** 是否仍处于未决（未答 / 未 settle）状态。 */
export function isOpenInteraction(interaction: InteractionShape | undefined | null): boolean {
  if (!interaction) return false;
  return (
    interaction.settled !== true &&
    interaction.answeredOptionId === undefined &&
    interaction.resolvedAt === undefined
  );
}

/**
 * 是否阻塞前台回合。
 *
 * `background === true` 或 `blocking === false` 恒不阻塞（显式 `blocking === true`
 * 也不能翻案，兼容旧字段语义）；其余缺省阻塞。驱动 awaiting 状态、消息排序与看门狗。
 */
export function isBlockingInteraction(interaction: InteractionShape | undefined | null): boolean {
  if (!interaction) return false;
  if (interaction.background === true) return false;
  if (interaction.blocking === false) return false;
  return true;
}

/** 二维模型的持久维度：显式声明优先；否则后台/非阻塞归会话级，前台归回合级。 */
export function interactionPersistenceOf(
  interaction: InteractionShape | undefined | null,
): InteractionPersistence {
  if (interaction?.persistence !== undefined) return interaction.persistence;
  return interaction?.background === true || interaction?.blocking === false ? 'session' : 'turn';
}

/**
 * 回合结束后是否仍存活。
 *
 * 中止口径与 `buildFoldCtx` 完全一致：只有 `end_turn` / `background` 是非中止收尾；
 * 显式 userStopped / contextLost / dispose 以及其余 stopReason 一律 false。
 * 非中止时**只有会话级交互存活** —— blocking 与 persistence 是两个正交维度，
 * 不能把「后台」直接当成「存活」，也不能把「前台」直接当成「取消」以外的东西。
 */
export function survivesTurnEnd(
  interaction: InteractionShape | undefined | null,
  ctx?: TurnEndCtx,
): boolean {
  if (!interaction) return false;
  if (ctx?.userStopped === true || ctx?.contextLost === true || ctx?.dispose === true) return false;
  if (ctx?.stopReason !== 'end_turn' && ctx?.stopReason !== 'background') return false;
  return interactionPersistenceOf(interaction) === 'session';
}

/**
 * 进程重启 / 会话交接后是否仍存活。
 *
 * restart 与 handover 都**没有可回传回答的通道**：无论前台/后台一律 false，由调用方
 * 继续用 `__cancelled__` 诚实收口，绝不保留可点击的后台死卡。只有 live 模式（进程
 * 仍在、适配器仍活、服务端权威 pending 核验通过）才允许会话级交互存活。
 */
export function survivesAppRestart(
  interaction: InteractionShape | undefined | null,
  ctx: RecoveryCtx | undefined,
): boolean {
  if (!interaction) return false;
  if (!ctx || ctx.mode !== 'live') return false;
  if (ctx.adapterAlive !== true || ctx.serverPendingVerified !== true) return false;
  return interactionPersistenceOf(interaction) === 'session';
}

/**
 * 未决交互是否必须让适配器保持常驻（阻止 idle 挂起）。
 *
 * 任何仍 open 的交互 —— 前台或后台 —— 都算：后台提问跨回合等待用户作答，挂起适配器
 * 就等于把它变成永远答不了的死卡。已答 / 已 settle 不在此列。
 * 与 `canSuspendAdapter` 既有的未答卡保护同口径。
 */
export function keepsAdapterResident(
  openInteractions: readonly InteractionShape[] | undefined | null,
): boolean {
  if (!openInteractions?.length) return false;
  return openInteractions.some((interaction) => isOpenInteraction(interaction));
}

/**
 * 新到的交互是否与既有 surface 重复。
 *
 * 同一 `requestId` 的重放、以及同卡原位升级 blocking / background（例如普通提问后
 * 续帧声明 `background: true`）都是同一 surface；已答旧卡的重放仍是 duplicate ——
 * 通知与远程审批据此去重，不重复弹卡。唯一例外是显式 `reopen: true`（多问「返回
 * 上一题」的新一代卡）：它不是重放，必须重新通知/重新收录。空 existing 一律 false。
 */
export function isDuplicateInteractionSurface(
  existing: InteractionShape | undefined | null,
  incoming: InteractionShape | undefined | null,
): boolean {
  if (!existing || !incoming) return false;
  if (existing.requestId === undefined || incoming.requestId === undefined) return false;
  if (incoming.reopen === true) return false;
  return existing.requestId === incoming.requestId;
}
