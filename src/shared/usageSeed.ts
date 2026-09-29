import type { UnifiedMessage } from './types';

/** 恢复会话后免跑回合即点亮上下文环的种子值（单一实现，双端共用）：
 *  从消息库尾部找最后一条带 contextUsed 的 turn_end（回合收尾时引擎实报的
 *  「最后一次请求的上下文占用」），窗口取会话已落盘的 contextWindow（可能
 *  缺省 → size 0，由主进程窗口补齐管线异步解析后补发）。
 *
 *  消费点（严禁各端再写第二份尾扫）：
 *  - SessionManager.startRuntimeInner：引擎懒启动完成后无在册快照时播种；
 *  - SessionManager.usageSnapshotFor：远端 buildRuntimeView 的 usage 回落；
 *  - chatStore.hydrateSession：渲染层重载/冷启动而引擎已在跑（无启动种子）时。 */
export function usageSeedFromMessages(
  messages: ReadonlyArray<UnifiedMessage>,
  contextWindow: number | undefined,
): { used: number; size: number } | null {
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m: UnifiedMessage | undefined = messages[i];
    if (m && m.kind === 'turn_end' && m.usage?.contextUsed && m.usage.contextUsed > 0) {
      used = m.usage.contextUsed;
      break;
    }
  }
  if (used <= 0) return null;
  return { used, size: contextWindow && contextWindow > 0 ? contextWindow : 0 };
}
