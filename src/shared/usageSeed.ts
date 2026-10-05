import type { UnifiedMessage } from './types';

/**
 * 上下文水位合法性判据（**引擎定点 + 双条件**，非通用物理闸）。
 *
 * 背景：opencode v2 回归期（提交 60f389c37）把「会话生命周期累计计费量」当上下文
 * 水位写进了 `turn_end.contextUsed`，实测污染值 15.5M / 16.9M / 19.9M / 24.5M /
 * 27.5M / 45.1M（窗口仅 1M）。累计量是「会话至今所有 LLM 调用的 prompt 之和」，
 * 与「当前上下文大小」相差数量级。
 *
 * 本机全量实测（693 份消息文件 + 4 份用量台账）：
 *  · 非 opencode 引擎的**合法**最大 contextUsed = 893,822（codex）/ 882,691（omp）；
 *  · 合法的「模型切换瞬态」有 omp 一行 283,753 / 200,000 = 1.42×（切到小窗口模型的
 *    短暂过渡，不是坏值）。
 *
 * 故判据取**两条同时成立**才判坏：
 *  ① 绝对值 > `CONTEXT_USED_ABS_MAX`（3,000,000）—— 覆盖 893k 合法上限的 3.4 倍余量；
 *  ② 有已知窗口时 `used > size × CONTEXT_USED_MAX_RATIO`（3）—— 真上下文不可能
 *     3 倍于窗口（1.42× 的合法瞬态因此被放行）。
 *
 * **刻意不用「单一绝对值闸」**：实测坏值最小 15.5M，若阈值定得过高（如 20M）会漏清；
 * **刻意不用「单用 used>size」**：会误伤上面那类合法瞬态。
 */
export const CONTEXT_USED_ABS_MAX = 3_000_000;
export const CONTEXT_USED_MAX_RATIO = 3;

/** 见上方常量注释。缺失/非法值一律 false（不猜）。 */
export function isImplausibleContextUsed(used: number | undefined | null, size?: number | null): boolean {
  if (typeof used !== 'number' || !Number.isFinite(used)) return false;
  if (used <= CONTEXT_USED_ABS_MAX) return false;
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    return used > size * CONTEXT_USED_MAX_RATIO;
  }
  return true;
}

/** 恢复会话后免跑回合即点亮上下文环的种子值（单一实现，双端共用）：
 *  从消息库尾部找最后一条带 contextUsed 的 turn_end（回合收尾时引擎实报的
 *  「最后一次请求的上下文占用」），窗口取会话已落盘的 contextWindow（可能
 *  缺省 → size 0，由主进程窗口补齐管线异步解析后补发）。
 *
 *  消费点（严禁各端再写第二份尾扫）：
 *  - SessionManager.startRuntimeInner：引擎懒启动完成后无在册快照时播种；
 *  - SessionManager.usageSnapshotFor：远端 buildRuntimeView 的 usage 回落；
 *  - chatStore.hydrateSession：渲染层重载/冷启动而引擎已在跑（无启动种子）时。
 *
 *  `branchSeedTokens`（切引擎交接分支专用，见 SessionMeta 该字段注释）：分支新会话
 *  的消息库 = 父历史，尾扫会取到**父会话最后一次 contextUsed**（旧引擎旧窗口的读数）。
 *  切引擎（尤其 keep-prose 档裁过历史）时它可能远大于新窗口 → 假超窗。故当该值存在
 *  （fork 时写入、首个 turn.ended 清除）时**短路**，直接用交接量当 used，不尾扫父历史。 */
export function usageSeedFromMessages(
  messages: ReadonlyArray<UnifiedMessage>,
  contextWindow: number | undefined,
  branchSeedTokens?: number,
): { used: number; size: number } | null {
  const size = contextWindow && contextWindow > 0 ? contextWindow : 0;
  if (branchSeedTokens && branchSeedTokens > 0) return { used: branchSeedTokens, size };
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m: UnifiedMessage | undefined = messages[i];
    if (m && m.kind === 'turn_end' && m.usage?.contextUsed && m.usage.contextUsed > 0) {
      // 防御性跳过回归期落盘的坏值（加载期收敛已清，但搜索面/未收敛路径仍可能读到）——
      // 宁可返回 null（环暂缺），也不把 45M 贴回环上。
      if (isImplausibleContextUsed(m.usage.contextUsed, m.usage.contextMax)) continue;
      used = m.usage.contextUsed;
      break;
    }
  }
  if (used <= 0) return null;
  return { used, size };
}
