import { useMemo } from 'react';

import { useRemoteStore } from '../store/remoteStore';
import { useMobileXAgentStore } from '../store/xagentRemoteActions';

/**
 * 「后台运行中」会话 id 集（`digest.bg`、`digest.bgActive` 与 XAgent 实时信号并集）。
 *
 * 订阅走**签名串**：digest 随「正在做什么」行流式刷新高频换引用，直接订阅
 * `digests` 会把首页整树每拍重渲染。签名只在活跃集合变化时才变。
 * 状态门槛由调用点用 `@shared/boardSessions` 的 `isBackgroundRunning` 叠加
 * （本 hook 只投影「后台工作活跃」这一事实）。
 */
export function useBackgroundRunningIds(): ReadonlySet<string> {
  const digestSignature = useRemoteStore((s) => {
    const ids: string[] = [];
    for (const [id, digest] of Object.entries(s.digests)) {
      const bg = digest.bg;
      if ((bg && bg.alive + bg.pending > 0) || digest.bgActive) ids.push(id);
    }
    return ids.join(',');
  });
  const xagentSignature = useMobileXAgentStore((s) => {
    const ids: string[] = [];
    for (const [id, sig] of Object.entries(s.parentSignals)) {
      if (sig.active) ids.push(id);
    }
    return ids.sort().join(',');
  });
  return useMemo(() => {
    const ids = new Set<string>();
    if (digestSignature) {
      for (const id of digestSignature.split(',')) {
        if (id) ids.add(id);
      }
    }
    if (xagentSignature) {
      for (const id of xagentSignature.split(',')) {
        if (id) ids.add(id);
      }
    }
    return ids;
  }, [digestSignature, xagentSignature]);
}
