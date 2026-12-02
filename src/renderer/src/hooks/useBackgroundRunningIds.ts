import { useSignatureIdSet } from '@shared-ui/hooks/useSignatureIdSet';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import type { SessionMeta } from '@shared/types';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import { useXAgentStore } from '../store/xagentStore';

let cachedSessionsRef: readonly SessionMeta[] | undefined;
let cachedSessionIdSet: ReadonlySet<string> = new Set();

function sessionIdSetFor(sessions: readonly SessionMeta[]): ReadonlySet<string> {
  if (sessions === cachedSessionsRef) return cachedSessionIdSet;
  const set = new Set<string>();
  for (const s of sessions) set.add(s.id);
  cachedSessionsRef = sessions;
  cachedSessionIdSet = set;
  return set;
}

let cachedBgSessionsRef: readonly SessionMeta[] | undefined;
let cachedBgUiRef: Readonly<Record<string, SessionUiState>> | undefined;
let cachedBgChatSig = '';

/**
 * 按 `(sessions, ui)` 引用缓存后台工作活跃签名：全树 30+ 处 `useSessionActivityMap()`
 * 调用方共享同一份计算，且每次 `ui` 变更只扫 `Object.keys(ui)`（活跃集）而非全量
 * `sessions`（500–1000+ 条），消除流式高频 `set()` 下的 O(callers × sessions) 风暴。
 */
export function selectBackgroundRunningChatSignature(
  sessions: readonly SessionMeta[],
  ui: Readonly<Record<string, SessionUiState>>,
): string {
  if (sessions === cachedBgSessionsRef && ui === cachedBgUiRef) return cachedBgChatSig;
  const validIds = sessionIdSetFor(sessions);
  const ids: string[] = [];
  for (const id of Object.keys(ui)) {
    if (!validIds.has(id)) continue;
    const entry = ui[id];
    if (entry && hasActiveBackgroundWork(entry.bgPending, entry.backgroundTasks?.tasks)) {
      ids.push(id);
    }
  }
  ids.sort();
  const sig = ids.join(',');
  cachedBgSessionsRef = sessions;
  cachedBgUiRef = ui;
  cachedBgChatSig = sig;
  return sig;
}

let cachedXAgentSignalsRef: Readonly<Record<string, { active: boolean }>> | undefined;
let cachedXAgentSig = '';

function selectXAgentActiveSignature(signals: Readonly<Record<string, { active: boolean }>>): string {
  if (signals === cachedXAgentSignalsRef) return cachedXAgentSig;
  const ids: string[] = [];
  for (const [id, sig] of Object.entries(signals)) {
    if (sig.active) ids.push(id);
  }
  ids.sort();
  const sig = ids.join(',');
  cachedXAgentSignalsRef = signals;
  cachedXAgentSig = sig;
  return sig;
}

/**
 * 「后台运行中」会话 id 集（`bgPending`、`backgroundTasks` 与 XAgent 宿主活跃信号并集）。
 *
 * 订阅走**签名串**而不是 `ui` 对象：`ui` 随流式消息每帧换引用，直接订阅会把
 * 总控台 / 侧栏组头整树重渲染；签名只在活跃集合变化时才变，zustand 的 Object.is
 * 比较因此真正生效。状态门槛由调用点用 `@shared/boardSessions` 的
 * `isBackgroundRunning` 叠加（本 hook 只投影「后台工作活跃」这一事实）。
 */
export function useBackgroundRunningIds(): ReadonlySet<string> {
  const chatSignature = useChatStore((s) => selectBackgroundRunningChatSignature(s.sessions, s.ui));
  const xagentSignature = useXAgentStore((s) => selectXAgentActiveSignature(s.parentSignals));
  return useSignatureIdSet(chatSignature, xagentSignature);
}
