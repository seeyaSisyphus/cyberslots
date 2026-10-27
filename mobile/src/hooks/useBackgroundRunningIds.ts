import { useMemo } from 'react';

import { useRemoteStore } from '../store/remoteStore';

/**
 * 「后台运行中」会话 id 集（`digest.bg.alive + pending > 0`）。
 *
 * 订阅走**签名串**：digest 随「正在做什么」行流式刷新高频换引用，直接订阅
 * `digests` 会把首页整树每拍重渲染。签名只在计数集合变化时才变。
 * 状态门槛由调用点用 `@shared/boardSessions` 的 `isBackgroundRunning` 叠加
 * （本 hook 只投影「计数非零」这一事实）。
 */
export function useBackgroundRunningIds(): ReadonlySet<string> {
  const signature = useRemoteStore((s) => {
    const ids: string[] = [];
    for (const [id, digest] of Object.entries(s.digests)) {
      const bg = digest.bg;
      if (bg && bg.alive + bg.pending > 0) ids.push(id);
    }
    return ids.join(',');
  });
  return useMemo(() => new Set(signature ? signature.split(',') : []), [signature]);
}
