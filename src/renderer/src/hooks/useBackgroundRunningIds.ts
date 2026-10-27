import { useMemo } from 'react';

import { useChatStore } from '../store/chatStore';

/**
 * 「后台运行中」会话 id 集（`ui[sid].bgPending.alive + pending > 0`）。
 *
 * 订阅走**签名串**而不是 `ui` 对象：`ui` 随流式消息每帧换引用，直接订阅会把
 * 总控台 / 侧栏组头整树重渲染；签名只在计数集合变化时才变，zustand 的 Object.is
 * 比较因此真正生效。状态门槛由调用点用 `@shared/boardSessions` 的
 * `isBackgroundRunning` 叠加（本 hook 只投影「计数非零」这一事实）。
 */
export function useBackgroundRunningIds(): ReadonlySet<string> {
  const signature = useChatStore((s) => {
    const ids: string[] = [];
    for (const session of s.sessions) {
      const bg = s.ui[session.id]?.bgPending;
      if (bg && bg.alive + bg.pending > 0) ids.push(session.id);
    }
    return ids.join(',');
  });
  return useMemo(() => new Set(signature ? signature.split(',') : []), [signature]);
}
