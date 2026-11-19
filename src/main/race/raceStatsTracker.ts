/**
 * RaceStatsTracker — 赛马计时/用量记账叶子模块（契约 448：状态所有权唯一）。
 *
 * 它是 `RaceGroup.stageAt`、`RaceGroup.roleAt` 与 `RaceGroup.stats` 的**唯一写入者**：编排器只保留
 * 同名的单行委托，服务内不得再出现 `g.stageAt =` / `g.roleAt =` / `g.stats =` 赋值（门面测试
 * 有静态断言）。叶子纪律：只依赖 `@shared` 类型与纯工具，不 import electron /
 * SessionManager / 具体引擎适配器 —— 宿主能力经 {@link RaceStatsHost} 注入。
 *
 * **计时口径**：赛马用时只算 AI 在跑的时间。等用户选策略/写批注/审核、阶段
 * 间隙、故障待处理（执行者拒绝全部意见、审计未交卷、重试耗尽）期间没有在飞
 * 回合 → 计时停表（口径见 @shared/race 的 RaceStageStats）。
 *
 * **并集语义**：同阶段多选手并发跑时，重叠的墙钟只算一次（否则双人赛马的用时
 * 会被算成两倍）。做法是「忙区间」而非逐窗累加：第一个窗开启时记下忙区间起点，
 * 最后一个窗关闭时才把整段区间结转进 stats。
 */

import type { RaceEvent, RaceGroup, RaceRole, RaceStageStats, RaceWorkStage } from '@shared/race';
import { RACE_ROLES, isWorkStage } from '@shared/race';
import type { UsageInfo } from '@shared/types';

function mergeRoleDurations(
  prev?: Partial<Record<RaceRole, number>>,
  delta?: Partial<Record<RaceRole, number>>,
): Partial<Record<RaceRole, number>> | undefined {
  if (!prev && !delta) return undefined;
  const merged: Partial<Record<RaceRole, number>> = { ...prev };
  if (delta) {
    for (const [role, ms] of Object.entries(delta) as [RaceRole, number | undefined][]) {
      if (ms !== undefined && ms > 0) merged[role] = (merged[role] ?? 0) + ms;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function roleForSession(g: RaceGroup, sessionId: string): RaceRole | undefined {
  if (g.sessions.preJudge === sessionId) return 'preJudge';
  for (const role of RACE_ROLES) {
    if (g.sessions[role] === sessionId) return role;
  }
  return undefined;
}

/** tracker 需要的宿主能力（编排器注入；叶子模块不反向依赖编排器）。 */
export interface RaceStatsHost {
  emit(raceId: string, event: RaceEvent): void;
  touch(g: RaceGroup): void;
}

export class RaceStatsTracker {
  /** 当前阶段**在飞的角色回合**（raceId → 窗口 id → 该回合的运行窗）。
   *  计时只认这些窗的并集 —— 等用户决策/批注/审核、阶段间隙、故障待处理
   *  期间没有在飞回合，计时停表。仅内存态：重启后无在飞回合，停机时段天然
   *  不计。用自增窗口 id 而非 sessionId 作键：同一会话的重试/续跑会先后开窗，
   *  id 唯一可彻底避免键碰撞导致的「窗口关错」。 */
  private readonly turnWindows = new Map<string, Map<number, { startedAt: number; stage: RaceWorkStage }>>();
  /** 当前**忙区间**起点（raceId → ms）：本阶段从「无 AI 在跑」进入「AI 在跑」
   *  的时刻。并集语义的关键 —— 并发窗各自关窗时不能各记一段，必须等最后
   *  一个窗关闭、用这个统一起点结算（否则双人赛马会少算重叠部分）。 */
  private readonly busySince = new Map<string, { at: number; stage: RaceWorkStage }>();
  /** 当前阶段在飞的角色级运行时窗（raceId → 窗口 id → { startedAt, stage, role }）。
   *  仅负责结转每个角色在本阶段内的累计耗时 `roleDurations`，不干扰阶段墙钟并集。 */
  private readonly roleWindows = new Map<string, Map<number, { startedAt: number; stage: RaceWorkStage; role: RaceRole }>>();
  private windowSeq = 0;
  private readonly now: () => number;

  constructor(private readonly host: RaceStatsHost, options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  /** 恢复/重建时清空全部内存计时窗并落空 stageAt（原构造器的清 stageAt 循环）。
   *  持久化的 stageAt 属于上一进程的计时窗：重启后没有在飞回合（本进程
   *  turnWindows 为空），留着会让界面按「AI 在跑」走针并停不下来。
   *  口径是「只算 AI 跑的时间」，停机时段与人工处理时段都不计 → 一律清空。 */
  resetAll(groups: Iterable<RaceGroup>): void {
    for (const g of groups) {
      this.turnWindows.delete(g.id);
      this.roleWindows.delete(g.id);
      this.busySince.delete(g.id);
      g.stageAt = undefined;
      delete g.roleAt;
    }
  }

  /** 开一个角色回合运行窗（回合真正发出前调用）。返回关窗句柄。 */
  openTurn(g: RaceGroup): () => void {
    const stage = g.stage;
    if (!isWorkStage(stage)) return () => undefined;
    const id = ++this.windowSeq;
    let windows = this.turnWindows.get(g.id);
    if (!windows) {
      windows = new Map();
      this.turnWindows.set(g.id, windows);
    }
    const startedAt = this.now();
    windows.set(id, { startedAt, stage });
    // 首窗开启 = 本阶段从「无 AI 在跑」进入「AI 在跑」：记忙区间起点、置
    // stageAt 起表并广播（态势条/审计卡的走针据此起停）。并发的后续窗
    // 不重复记起点，只在同一忙区间里挂靠。
    if (windows.size === 1) {
      this.busySince.set(g.id, { at: startedAt, stage });
      g.stageAt = startedAt;
      this.host.touch(g);
      this.host.emit(g.id, { type: 'race.timer', stageAt: g.stageAt });
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const cur = this.turnWindows.get(g.id);
      const win = cur?.get(id);
      if (!cur || !win) return;
      cur.delete(id);
      // 还有别的窗在飞 → 忙区间继续，增量等最后一个窗关闭时统一结转。
      if (cur.size > 0) return;
      this.turnWindows.delete(g.id);
      // 忙区间起点在首窗开启时已记（并发窗共用），增量按整段区间结算一次。
      const busy = this.busySince.get(g.id);
      this.busySince.delete(g.id);
      const from = busy?.at ?? win.startedAt;
      // 增量只落进该忙区间所属阶段的桶（跨阶段兜底：阶段被推走时按窗自己的
      // 阶段记账，不污染新阶段）。非工作阶段不开窗，无需在此再判。
      this.bump(g, busy?.stage ?? win.stage, { durationMs: Math.max(0, this.now() - from) });
      // 最后一个窗关闭 = 本阶段回到「无 AI 在跑」：停表（stageAt 清空）。
      g.stageAt = undefined;
      this.host.touch(g);
      this.host.emit(g.id, { type: 'race.timer', stageAt: undefined });
    };
  }

  /** 开一个角色级回合耗时窗：在飞期间维护 `g.roleAt[role]` 供双端实时走针
   *  （覆盖后台挂起等 drain、接续子回合与防抖收口窗），回合结束/中止时将该角色
   *  在本阶段本次运行的时长累加进 `g.stats[stage].roleDurations[role]`（阶段并集 `durationMs` 不重复计）。 */
  openRoleTurn(g: RaceGroup, sessionId: string): () => void {
    const stage = g.stage;
    const role = roleForSession(g, sessionId);
    if (!role || !isWorkStage(stage)) return () => undefined;
    const id = ++this.windowSeq;
    let windows = this.roleWindows.get(g.id);
    if (!windows) {
      windows = new Map();
      this.roleWindows.set(g.id, windows);
    }
    windows.set(id, { startedAt: this.now(), stage, role });
    if (this.syncRoleAt(g)) {
      this.host.emit(g.id, { type: 'race.roleTimer', roleAt: g.roleAt });
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const cur = this.roleWindows.get(g.id);
      const win = cur?.get(id);
      if (!cur || !win) return;
      cur.delete(id);
      if (cur.size === 0) this.roleWindows.delete(g.id);
      const changed = this.syncRoleAt(g);
      const ms = Math.max(0, this.now() - win.startedAt);
      if (ms > 0) {
        this.bump(g, win.stage, { roleDurations: { [win.role]: ms } });
      } else if (changed) {
        this.host.emit(g.id, { type: 'race.roleTimer', roleAt: g.roleAt });
      }
    };
  }

  /** 结算某赛马全部在飞窗口并停表（赛马收官/中止/阶段切换/阶段链整体退场时
   *  调用）—— 防止残留窗让「无 AI 在跑」被误判成在跑（stageAt 不落空）。
   *  并发窗同样只按整段忙区间结算一次（起点取首窗开启时刻）。 */
  settleStage(g: RaceGroup): void {
    this.closeWindows(g);
    this.closeRoleWindows(g);
    if (!this.turnWindows.has(g.id) && g.stageAt !== undefined) g.stageAt = undefined;
    if (!this.roleWindows.has(g.id) && g.roleAt !== undefined) delete g.roleAt;
  }

  /** 进入新阶段：作废旧阶段的在飞窗口与忙区间，落空 stageAt —— 开新阶段时
   *  没有 AI 在跑，计时由随后开窗的角色回合起表。**忙区间标记必须一并清**：
   *  只清 turnWindows 会让下一个窗误判成「非首窗」而不记起点、不起表。 */
  beginStage(g: RaceGroup): void {
    this.turnWindows.delete(g.id);
    this.roleWindows.delete(g.id);
    this.busySince.delete(g.id);
    g.stageAt = undefined;
    delete g.roleAt;
  }

  /** 恢复续跑时清表针。**不动在飞窗口**：本进程正在跑的回合归窗口自己所有，
   *  外部清理若把 stageAt 抢写为空，界面会在 AI 真跑时停表。 */
  clearStageClock(g: RaceGroup): void {
    if (this.turnWindows.has(g.id)) return;
    g.stageAt = undefined;
  }

  /** 角色回合 token/费用记账。字符数估算（approx，kimi ACP 降级）不参与统计，
   *  与主进程用量统计同口径；kimi KAP 通道的真实 usage 照常计入。costUsd
   *  由 host 按费率表估算（undefined = 未匹配费率，不计）。
   *
   *  `stage` = **该回合起跑时所属的阶段**（`runTurn` 派发时快照后传入），不是
   *  结算时刻的 `g.stage`。**可达路径（实测 B1）**：preJudge 回合在 `judging`
   *  里飞着，用户点「重跑规划」—— `restartPlanning` 只唤醒选手
   *  （`pendingTurns` 里没有 preJudge），紧接着 `setStage(g, 'planning')`；
   *  该回合随后交卷时 `g.stage` 已是 `planning`，按结算时刻判定会把这一百万级
   *  token 记到 `planning` 头上，而它实际是裁判的预热消耗。起跑快照后记进
   *  `judging`。（`cancel()` / `overrideAudit()` 会**先唤醒**在途等待，回调里
   *  直接 `off()` 而不记账 —— 那条路的用量死在唤醒路径上，任何归属规则都到不了。）
   *
   *  **本修复的边界（勿扩大解读）**：它只对「回调仍在册」的回合生效。若
   *  `turn.ended` 到达时该会话已无监听者（上一回合被 stale replay 帧提前交卷、
   *  `off()` 已摘除订阅，而真回合的 result 几十分钟后才回来），用量在进入本函数
   *  **之前**就没了 —— race 3781f3cf 的 turn 9 正是这一类：2026-09-29
   *  21:13:14 → 22:16:50（`durationMs` 3,815,941 / 5770 万上行 / `stopReason:
   *  background`），同会话 turn 8 的 22ms 空帧在 21:13:13 提前交卷并推进
   *  `building → auditing`（21:13:15），审计打回 `repairing` 后链失败
   *  （21:19:22 `stage chain failed`），执行者直到 22:20:33 才被再次派发 ——
   *  turn 9 的 result 落在 22:16:50 这段**无监听者的空窗**里。统计侧证据：
   *  `building` = 0 / 0 / ¥0，`repairing` = 60,465,225 恰等于 turn 10 + turn 13
   *  （9,433,180 + 51,032,045），turn 9 一笔不在。根治那条要靠「stale replay 帧
   *  不得提前交卷」（RaceManager `isNoOpTurnEnd` + `SETTLE_VERIFY_MS`），不是本函数。
   *
   *  传 `undefined` 表示本回合起跑时就不在工作阶段（`isWorkStage` 为假），此时
   *  回落按**结算时刻**的 `g.stage` 记账 —— 这是刻意保留的兼容分支：宁可把这笔
   *  用量记在当下这个工作阶段头上，也不让它无声消失（`runTurn` 是唯一调用点，
   *  恒传 `ownerStage`，故该分支只在「起跑于非工作阶段」时生效）。 */
  recordUsage(
    g: RaceGroup,
    usage?: UsageInfo,
    costUsd?: number,
    stage?: RaceWorkStage,
    costPartial?: boolean,
  ): void {
    if (!usage || usage.approx) return;
    const target = stage ?? (isWorkStage(g.stage) ? g.stage : undefined);
    if (!target) return;
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    const cachedTokens = Math.min(usage.cachedInputTokens ?? 0, inputTokens);
    if (!inputTokens && !outputTokens) return;
    this.bump(g, target, { inputTokens, outputTokens, cachedTokens, costUsd, ...(costPartial ? { costPartial: true } : {}) });
  }

  /** 往某阶段的累计桶加增量，随后持久化并推 race.stats。 */
  bump(g: RaceGroup, stage: RaceWorkStage, delta: Partial<RaceStageStats>): void {
    const prev = g.stats?.[stage] ?? { durationMs: 0, inputTokens: 0, outputTokens: 0 };
    const roleDurations = mergeRoleDurations(prev.roleDurations, delta.roleDurations);
    const hasPrevTokens = prev.inputTokens + prev.outputTokens > 0;
    const hasDeltaTokens = (delta.inputTokens ?? 0) + (delta.outputTokens ?? 0) > 0;
    const prevHasCost = prev.costUsd !== undefined && (prev.costUsd > 0 || !hasPrevTokens);
    const deltaHasCost = delta.costUsd !== undefined;
    const costUsd = prevHasCost || deltaHasCost ? (prev.costUsd ?? 0) + (delta.costUsd ?? 0) : undefined;
    const costPartial =
      Boolean(prev.costPartial || delta.costPartial) ||
      (prevHasCost && hasDeltaTokens && !deltaHasCost) ||
      (deltaHasCost && hasPrevTokens && !prevHasCost);
    g.stats = {
      ...g.stats,
      [stage]: {
        durationMs: prev.durationMs + (delta.durationMs ?? 0),
        inputTokens: prev.inputTokens + (delta.inputTokens ?? 0),
        outputTokens: prev.outputTokens + (delta.outputTokens ?? 0),
        cachedTokens: (prev.cachedTokens ?? 0) + (delta.cachedTokens ?? 0),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(costPartial ? { costPartial: true } : {}),
        ...(roleDurations ? { roleDurations } : {}),
      },
    };
    this.host.touch(g);
    this.host.emit(g.id, { type: 'race.stats', stats: g.stats, roleAt: g.roleAt });
  }

  /** 根据当前在飞 roleWindows 重建 `g.roleAt`（返回是否发生变更）。 */
  private syncRoleAt(g: RaceGroup): boolean {
    const prev = g.roleAt;
    const windows = this.roleWindows.get(g.id);
    if (!windows || !isWorkStage(g.stage)) {
      delete g.roleAt;
      return prev !== undefined;
    }
    const next: Partial<Record<RaceRole, number>> = {};
    for (const win of windows.values()) {
      if (win.stage !== g.stage) continue;
      const cur = next[win.role];
      if (cur === undefined || win.startedAt < cur) next[win.role] = win.startedAt;
    }
    if (Object.keys(next).length > 0) {
      g.roleAt = next;
      return true;
    }
    delete g.roleAt;
    return prev !== undefined;
  }

  /** 关并结算所有在飞的角色耗时窗（settleStage 调用）。 */
  private closeRoleWindows(g: RaceGroup): void {
    const windows = this.roleWindows.get(g.id);
    if (!windows) return;
    this.roleWindows.delete(g.id);
    const hadRoleAt = g.roleAt !== undefined;
    delete g.roleAt;
    const now = this.now();
    const byStage = new Map<RaceWorkStage, Partial<Record<RaceRole, number>>>();
    for (const win of windows.values()) {
      const ms = Math.max(0, now - win.startedAt);
      if (ms <= 0) continue;
      let bucket = byStage.get(win.stage);
      if (!bucket) {
        bucket = {};
        byStage.set(win.stage, bucket);
      }
      bucket[win.role] = (bucket[win.role] ?? 0) + ms;
    }
    if (byStage.size === 0) {
      if (hadRoleAt) this.host.emit(g.id, { type: 'race.roleTimer', roleAt: undefined });
      return;
    }
    for (const [stage, roleDurations] of byStage) {
      this.bump(g, stage, { roleDurations });
    }
  }

  /** 关窗并结转整段忙区间（settleStage 的内部实现）。 */
  private closeWindows(g: RaceGroup): void {
    const windows = this.turnWindows.get(g.id);
    const busy = this.busySince.get(g.id);
    if (!windows && !busy) return;
    this.turnWindows.delete(g.id);
    this.busySince.delete(g.id);
    const all = windows ? [...windows.values()] : [];
    const from = busy?.at ?? all.reduce((min, w) => Math.min(min, w.startedAt), Number.POSITIVE_INFINITY);
    const ms = Number.isFinite(from) ? Math.max(0, this.now() - from) : 0;
    // 阶段归属：优先忙区间自己的阶段（正常路径：收尾发生在原阶段内）；
    // 缺省退回当前阶段，避免把增量丢进非工作阶段。
    const stage = busy?.stage ?? (isWorkStage(g.stage) ? g.stage : all[0]?.stage);
    if (ms > 0 && stage) this.bump(g, stage, { durationMs: ms });
    g.stageAt = undefined;
  }
}
