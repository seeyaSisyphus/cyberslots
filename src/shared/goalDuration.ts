/**
 * Goal 耗时的**暂停感知**推进（桌面 GoalBar / 手机 GoalStatusPill 共用同一份，
 * 严禁两端各抄一遍）。
 *
 * 背景：dsh 不给 `timeUsedSeconds`（恒 0），耗时只能由渲染层自己算。它给两个
 * **绝对时刻**（都缺一不可）：
 *   - `createdAtMs`：goal 创建时刻 —— 跨重载的**稳定锚点**（否则组件重挂载后
 *     从 0 重计时，用户实测「手机端重新进来就又从 0 显示时间」）。
 *   - `updatedAtMs`：**最近一次 mutation 时刻**（create/edit/pause/resume/complete/block）
 *     —— 唯一能定位「暂停/继续」边界的字段（暂停期不产生 mutation）。
 *
 * **为什么不能简单用 `now − createdAt`**：该式把**暂停期间**也算成耗时。跑 3 分钟、
 * 暂停 1 小时、再继续 → 它给 1:03:00，实际活跃仅 3 分钟。
 *
 * **引擎给不出真值**：dsh 的 goal 投影只有 `createdAt`/`updatedAt`，**没有累计活跃时长**，
 * 故「纯活跃秒数」无法从引擎数据还原。本模块的做法是**封闭式累计**：
 *   - 活跃：`baseSec + (now − baseAt)`（baseAt = 本活跃区间起点）
 *   - 暂停：冻结 = `baseSec + (updatedAtMs − baseAt)`（不随墙钟增长）
 *   - 继续：把上一段活跃的秒数并进 `baseSec`，`baseAt` 前移到 resume 时刻
 *   → 连续挂载期间**暂停不计入、继续不回跳**，且读数单调（`shownSec` 防回跳）。
 *
 * **诚实的降级**：`baseSec` 是**进程内**观测量。若在「已发生过暂停」之后重载/重进，
 * 新进程拿不到 `baseSec`，只能退回 `now − createdAt`（含历史暂停时长）。此降级
 * **不会把读数清零**（这正是本模块要修的缺陷），但长时间暂停后会偏大。要彻底消除，
 * 需引擎侧提供累计活跃时长（当前 dsh 未提供）。
 */

/** 单个会话的计时台账（组件持有；纯函数式推进，便于单测）。 */
export interface GoalClock {
  /** 身份 = goal 绝对创建时刻（换 goal 即重置）。 */
  created: number;
  /** 本活跃区间起点（ms）。 */
  baseAt: number;
  /** 之前各活跃区间累计的秒数（封闭式累计，不含暂停）。 */
  baseSec: number;
  /** 已显示的最大秒数（单调，防读数回跳）。 */
  shownSec: number;
  /** 上一帧是否活跃（用于识别 pause↔resume 边界）。 */
  wasActive: boolean;
}

/** 计时需要的最小 input 面（两端 GoalInfo 结构同构）。 */
export interface GoalTimingInput {
  status: string;
  createdAtMs?: number;
  updatedAtMs?: number;
}

const secs = (ms: number): number => Math.max(0, Math.floor(ms / 1000));
const ACTIVE = 'active';

/**
 * 推进计时台账并返回本帧应显示的秒数。
 * @param prev 上一帧台账（首帧传 undefined）。
 * @param goal 当前 goal 快照。
 * @param nowMs 当前墙钟（测试可注入）。
 * @returns `seconds` 为 null = 该引擎无绝对锚点（调用方维持原自走表逻辑）；
 *          `clock` 为 null = 同上（无需记账）。非 null 时必须回写台账。
 */
export function advanceGoalClock(
  prev: GoalClock | undefined,
  goal: GoalTimingInput,
  nowMs: number = Date.now(),
): { clock: GoalClock | null; seconds: number | null } {
  const created = goal.createdAtMs;
  if (created === undefined) return { clock: null, seconds: null };
  const updated = goal.updatedAtMs;
  const isActive = goal.status === ACTIVE;

  // 换 goal（含：同名目标删后重建 → createdAt 必不同）即重置台账。
  const fresh = prev === undefined || prev.created !== created;
  let baseAt = fresh ? created : prev.baseAt;
  let baseSec = fresh ? 0 : prev.baseSec;
  if (fresh && !isActive && updated !== undefined) {
    // 首帧即暂停/阻塞（含**重进会话**）：`updatedAt` = 进入该状态那一刻，它与
    // `createdAt` 之差即暂停前的活跃时长 —— 引擎未给累计活跃时长，若此前还有过
    // 其他暂停则该值偏大（已知降级），但**绝不为 0**（正是本模块要修的缺陷）。
    baseSec = secs(updated - created);
    baseAt = updated;
  }

  // 状态边界（用**帧前**的 wasActive 判定，故必须在本帧算完后再翻转）：
  //   · 进入暂停：把刚结束的活跃段**并入累计**，区间端点冻结在暂停那一刻；
  //   · 暂停→继续：只把区间起点前移到 resume 时刻（baseSec 不动）。
  // 这两步必须分开做 —— 若在暂停时只算不并入，resume 时 `updated − baseAt` 会把
  // 整段暂停时长当成活跃段并进去（实测 3780s 而非 180s）。
  const justPaused = !fresh && prev.wasActive && !isActive;
  const justResumed = !fresh && !prev.wasActive && isActive;
  if (justPaused) {
    baseSec += secs((updated ?? nowMs) - baseAt);
    baseAt = updated ?? nowMs;
  }
  if (justResumed) {
    baseAt = updated ?? nowMs;
  }

  // 活跃：当前段已走 + 历史累计 / 暂停、阻塞：冻结在 baseSec（不随墙钟走）。
  const raw = isActive ? baseSec + secs(nowMs - baseAt) : baseSec;
  const shownSec = Math.max(fresh ? 0 : prev.shownSec, raw);
  return { clock: { created, baseAt, baseSec, shownSec, wasActive: isActive }, seconds: shownSec };
}
