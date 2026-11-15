import { useMemo } from 'react';

import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import { useChatStore } from '../store/chatStore';
import { useXAgentStore } from '../store/xagentStore';

/**
 * 「后台运行中」会话 id 集（`bgPending`、`backgroundTasks` 与 XAgent 宿主活跃信号并集）。
 *
 * 订阅走**签名串**而不是 `ui` 对象：`ui` 随流式消息每帧换引用，直接订阅会把
 * 总控台 / 侧栏组头整树重渲染；签名只在活跃集合变化时才变，zustand 的 Object.is
 * 比较因此真正生效。状态门槛由调用点用 `@shared/boardSessions` 的
 * `isBackgroundRunning` 叠加（本 hook 只投影「后台工作活跃」这一事实）。
 */
export function useBackgroundRunningIds(): ReadonlySet<string> {
  const chatSignature = useChatStore((s) => {
    const ids: string[] = [];
    for (const session of s.sessions) {
      const ui = s.ui[session.id];
      if (hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks)) {
        ids.push(session.id);
      }
    }
    return ids.join(',');
  });
  const xagentSignature = useXAgentStore((s) => {
    const ids: string[] = [];
    for (const [id, sig] of Object.entries(s.parentSignals)) {
      if (sig.active) ids.push(id);
    }
    return ids.sort().join(',');
  });
  return useMemo(() => {
    const ids = new Set<string>();
    if (chatSignature) {
      for (const id of chatSignature.split(',')) {
        if (id) ids.add(id);
      }
    }
    if (xagentSignature) {
      for (const id of xagentSignature.split(',')) {
        if (id) ids.add(id);
      }
    }
    return ids;
  }, [chatSignature, xagentSignature]);
}
