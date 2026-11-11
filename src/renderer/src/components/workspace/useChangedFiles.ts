/**
 * useChangedFiles — 会话文件变更清单的桌面取数 hook（唯一真源）。
 *
 * 变更清单来自主进程台账（ChangeTracker）：真实基线 diff + 可回退。
 * 编辑/写文件类工具「新增」与「终态」都会触发重取——AI 自己改完又回退时，
 * 工具卡先出现（in_progress）再完成（completed），仅按数量计算会漏掉后者，
 * 面板可能停留在回退前的旧清单。接受/回退后由 chatStore 刷新 nonce 触发重取，
 * 所有实例（右侧面板 / Composer 变更栏）同步刷新。
 * 返回 { entries, loading }：首次拉取完成前 loading=true，面板可
 * 据此展示加载指示器而非误导性的"无文件变更"。
 */

import { useEffect, useMemo, useState } from 'react';

import type { SessionChangeEntry } from '@shared/ipc';
import { CHANGES_SETTLE_DELAYS_MS, isEditTool } from '@shared/changesVisibility';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';

/** 模块级缓存：同 sessionId 切换 tab / 面板重挂载时直接命中，不闪空。 */
export const changesCache = new Map<string, SessionChangeEntry[]>();

export interface ChangedFilesResult {
  entries: SessionChangeEntry[];
  loading: boolean;
}

export function useChangedFiles(sessionId: string): ChangedFilesResult {
  const editTick = useChatStore((s) => {
    let n = 0;
    for (const m of s.ui[sessionId]?.messages ?? []) {
      if (m.kind === 'tool_call' && isEditish(m.toolKind, m.title)) n++;
    }
    return n;
  });
  // 终态文件类工具数：工具从 in_progress → completed 时数量不变、状态变，
  // 单独计数才能在编辑真正落盘后立即刷新（AI 自改自回的常见时序）。
  const settledFileToolTick = useChatStore((s) => {
    let n = 0;
    for (const m of s.ui[sessionId]?.messages ?? []) {
      if (m.kind !== 'tool_call' || !isFileCapableTool(m.toolKind, m.toolName, m.title)) continue;
      if (m.status === 'completed' || m.status === 'failed' || m.status === 'canceled') n++;
    }
    return n;
  });
  // 初始值优先用缓存，避免面板切换 / 重挂载闪空。
  const [entries, setEntries] = useState<SessionChangeEntry[]>(() => changesCache.get(sessionId) ?? []);
  const [loading, setLoading] = useState(() => !changesCache.has(sessionId));
  // 回合结束（status 变化）也要重取：shell 命令改动由主进程在 turn.ended
  // 后异步 git 扫尾登记，大仓库可能超过 900ms，故延迟两拍兜底。
  const status = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.status);
  // 赛马 Builder 的台账已由主进程挂接到主对话：观察本会话名下赛马的阶段
  // 快照与 Builder 会话状态，用户停在主对话时赛马后台改完文件也会刷新。
  const raceTick = useRaceStore((s) => {
    let sig = '';
    for (const [raceId, g] of Object.entries(s.races)) {
      if (g.parentSessionId !== sessionId) continue;
      sig += `${raceId}:${g.stage}:${g.updatedAt}:${g.sessions.builder ?? ''};`;
    }
    return sig;
  });
  const raceBuilderIds = useMemo(() => {
    const ids: string[] = [];
    for (const g of Object.values(useRaceStore.getState().races)) {
      if (g.parentSessionId === sessionId && g.sessions.builder) ids.push(g.sessions.builder);
    }
    return ids;
  }, [raceTick, sessionId]);
  const raceBuilderStatus = useChatStore((s) =>
    raceBuilderIds.map((id) => s.sessions.find((x) => x.id === id)?.status ?? '').join('|'),
  );
  // 手动刷新 nonce（接受/回退由右侧面板触发）：提升到 chatStore，
  // 本 hook 所有挂载实例（RightDock / Composer 变更栏）同步重取。
  const refreshTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  useEffect(() => {
    let alive = true;
    // 依赖变化时仅在无缓存时标记 loading（有缓存则静默刷新，不闪屏）。
    if (!changesCache.has(sessionId)) setLoading(true);
    const fetchNow = (): void =>
      void window.cyberslots.sessionChangesList(sessionId).then((e) => {
        if (alive) {
          changesCache.set(sessionId, e);
          setEntries(e);
          setLoading(false);
        }
      });
    fetchNow();
    const timers = CHANGES_SETTLE_DELAYS_MS.map((delay) => setTimeout(fetchNow, delay));
    return () => {
      alive = false;
      timers.forEach(clearTimeout);
    };
  }, [sessionId, editTick, settledFileToolTick, status, raceTick, raceBuilderStatus, refreshTick]);
  return { entries, loading };
}

/** 编辑类工具判定复用 @shared/changesVisibility 的 isEditTool（消除双份
 *  正则漂移；isEditish 标题兜底已包含在其中）。 */
function isEditish(toolKind: string, title: string): boolean {
  return isEditTool({ kind: 'tool_call', turnId: 1, toolKind, title });
}

/** 可能改工作区文件的工具（与主进程 fileMutationRisk 同口径的宽松子集）。
 *  终态刷新用：宁可多刷新一次，不能漏掉 shell 写文件后的自回退。 */
function isFileCapableTool(toolKind: string, toolName: string | undefined, title: string): boolean {
  if (['edit', 'write', 'delete', 'move', 'execute', 'shell', 'bash', 'command', 'task'].includes(toolKind)) return true;
  const name = (toolName ?? '').toLowerCase();
  if (/(?:^|[^\w])(?:bash|shell|sh|cmd|command|terminal|powershell|pwsh|exec|execute|python|node)(?:$|[^\w])/i.test(name)) return true;
  if (/(?:^|[^\w])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch)(?:$|[^\w])/i.test(name)) return true;
  return isEditish(toolKind, title);
}
