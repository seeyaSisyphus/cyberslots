import type { UnifiedMessage } from './types';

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
      used = m.usage.contextUsed;
      break;
    }
  }
  if (used <= 0) return null;
  return { used, size };
}
