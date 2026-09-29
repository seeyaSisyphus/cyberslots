/**
 * raceNotice — 首页赛马提示条（手机端 HomePage 顶部「赛马进行中 / 待处理 / 需要处理」）
 * 的**关闭签名**与可见性判定（纯函数，跨端唯一真源）。
 *
 * 提示条表达的是一条**赛马级状态通知**：某场赛马正在跑、等你决策，或已经异常
 * 终结（error / interrupted / done 且未交付）。它此前常驻在首页顶部，用户对
 * 「已经知道、不想再看」的提示没有任何出口 —— 本模块给它一条与其他行条
 * （ChangesStatusPill / ShadowGitPill / PlanWidget）完全一致的关闭心智：
 *
 *   左滑隐藏 → 记录**关闭那一刻的提示签名** → 签名不变就一直隐藏 →
 *   赛马换代（换了 id）、阶段流转、或又有新进展（updatedAt 推进，含重试后
 *   再次失败）→ 签名变化 → 行条带新内容原地浮现。
 *
 * 为什么签名里带 updatedAt：赛马的 updatedAt 只在真实状态写入时推进
 *（RaceOrchestrator.touch：阶段切换 / 产物落定 / 采纳 / 重试 / 失败落账…），
 * 与「有新通知」同义；**不含**它则「重试后同样文案再次失败」会被旧关闭记忆
 * 吞掉，用户永远看不到第二次失败通知。
 *
 * 桌面 RaceGroup 与手机端 RemoteRaceGroup 字段名相同，故此处只声明两端共有的
 * 最小结构子集，不把任一端协议类型带进 shared（同 changesVisibility 口径）。
 */

/** 赛马提示条的最小结构（两端协议类型的共有字段子集）。 */
export interface RaceNoticeLike {
  id: string;
  stage: string;
  /** 引擎回合被应用重启/失败打断，等待用户「继续赛马」。 */
  interrupted?: boolean;
  /** 阶段执行失败摘要（非空即「需要处理」）。 */
  error?: string;
  /** 是否已作为成果交付；false = 意外终结未交付。 */
  delivered?: boolean;
  /** 终局性质（见 @shared/race 的 RaceOutcome）；缺省 = 旧数据，签名按
   *  `delivered === false` 回落（与 raceOutcome 的回落分支同口径）。 */
  outcome?: 'delivered' | 'overridden' | 'undelivered' | 'aborted';
  /** 最近一次审计结论 / 修复轮次：仅用于 outcome 缺省时的回落派生。 */
  audit?: { passed: boolean };
  repairRound?: number;
  maxRepairRounds?: number;
  /** 赛马自身最后活动时刻（仅真实状态写入推进，见模块头注释）。 */
  updatedAt: number;
}

/**
 * 提示签名 = 「这一条通知」的身份。同一条赛马在**同一状态下**签名恒定
 *（关闭后保持隐藏）；换代 / 流转 / 新进展都会换签名（重新浮现）。
 *
 * 未交付位取 {@link raceOutcome}（终局性质的唯一真源）而不是裸
 * `delivered === false`：这样「用户中止」（aborted）与「修复预算耗尽」
 * （undelivered）拿到不同签名，且与手机端「是否需要处理」的判据同源。
 */
export function raceNoticeSignature(race: RaceNoticeLike): string {
  // 未交付位：优先终局性质；旧数据（无 outcome）回落 delivered === false。
  // 用 'u' 作为「未交付」位的历史编码（保持已关闭签名的稳定性），
  // aborted 与 undelivered 在此位不同值 —— 两者本就不该互相吞掉关闭记忆。
  const over = race.outcome;
  const undeliveredMark =
    over === 'undelivered' ? 'u' : over === 'aborted' ? 'a' : over ? '' : race.delivered === false ? 'u' : '';
  return [
    race.id,
    race.stage,
    race.interrupted ? 'i' : '',
    undeliveredMark,
    race.error ?? '',
    race.updatedAt,
  ].join('|');
}

/**
 * 返回当前应展示的提示对象；不应展示时返回 null。规则：
 * - 无赛马 → null（首页不占位）。
 * - 手动关闭（dismissed === 当前签名）→ 保持隐藏，直至赛马状态真变化。
 */
export function resolveVisibleRaceNotice<T extends RaceNoticeLike>(
  race: T | undefined | null,
  dismissed: string | undefined,
): T | null {
  if (!race) return null;
  if (dismissed && dismissed === raceNoticeSignature(race)) return null;
  return race;
}