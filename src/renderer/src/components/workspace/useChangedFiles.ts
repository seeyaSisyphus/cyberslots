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

import { useEffect, useMemo, useRef, useState } from 'react';

import type { SessionChangeEntry } from '@shared/ipc';
import { CHANGES_SETTLE_DELAYS_MS, isEditTool } from '@shared/changesVisibility';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import {
  clearAllCachedChangesForTest,
  deleteCachedChanges,
  ensureSessionCoordination,
  getCachedChanges,
  isSessionMemoryDeleted,
  onRightPanelSessionDisposed,
  peekSessionCoordination,
  setCachedChanges,
} from '../../store/rightPanelMemoryStore';

/**
 * ChangesFlightCoordinator — 会话变更清单并发请求单飞去重器（脱离纯内存持久化中心，避免 store 持有 Promise）。
 * 会话销毁或 tombstoned 时拒绝新请求并立即清理在途登记表。
 */
class ChangesFlightCoordinator {
  private readonly flightsBySession = new Map<string, Map<string, Promise<SessionChangeEntry[]>>>();

  clearSession(sessionId: string): void {
    this.flightsBySession.delete(sessionId);
  }

  clearAll(): void {
    this.flightsBySession.clear();
  }

  fetchDeduped(
    sessionId: string,
    inflightKey: string,
    fetcher: () => Promise<SessionChangeEntry[]>,
  ): Promise<SessionChangeEntry[]> {
    if (isSessionMemoryDeleted(sessionId)) {
      return Promise.resolve([]);
    }
    let bucket = this.flightsBySession.get(sessionId);
    const existing = bucket?.get(inflightKey);
    if (existing) return existing;
    if (!bucket) {
      bucket = new Map();
      this.flightsBySession.set(sessionId, bucket);
    }
    const promise = fetcher().finally(() => {
      const cur = this.flightsBySession.get(sessionId);
      if (cur?.get(inflightKey) === promise) {
        cur.delete(inflightKey);
        if (cur.size === 0) this.flightsBySession.delete(sessionId);
      }
    });
    bucket.set(inflightKey, promise);
    return promise;
  }
}

const changesFlights = new ChangesFlightCoordinator();
onRightPanelSessionDisposed((sessionId) => {
  if (sessionId === null) changesFlights.clearAll();
  else changesFlights.clearSession(sessionId);
});

/** Tier B 兼容门面（由 rightPanelMemoryStore 持有 LRU + 墓碑拦截；EditCard 与测试同步读写）。 */
export const changesCache = {
  get(sessionId: string): SessionChangeEntry[] | undefined {
    return getCachedChanges(sessionId)?.changes;
  },
  has(sessionId: string): boolean {
    return getCachedChanges(sessionId) !== undefined;
  },
  set(sessionId: string, entries: SessionChangeEntry[]): void {
    const curGen = peekSessionCoordination(sessionId)?.changes.settledGen ?? 0;
    setCachedChanges(sessionId, { changes: entries, settledGen: curGen });
  },
  delete(sessionId: string): boolean {
    const existed = getCachedChanges(sessionId) !== undefined;
    deleteCachedChanges(sessionId);
    return existed;
  },
  clear(): void {
    clearAllCachedChangesForTest();
  },
};

const EXTERNAL_REFRESH_COOLDOWN_MS = 400;

export function fetchChangesDeduped(
  sessionId: string,
  inflightKey: string,
  fetcher: () => Promise<SessionChangeEntry[]>,
): Promise<SessionChangeEntry[]> {
  return changesFlights.fetchDeduped(sessionId, inflightKey, fetcher);
}

function fetchChangesShared(sessionId: string, inflightKey = sessionId): Promise<SessionChangeEntry[]> {
  return fetchChangesDeduped(sessionId, inflightKey, () => window.cyberslots.sessionChangesList(sessionId));
}

function triggerExternalRefresh(sessionId: string): void {
  const coord = ensureSessionCoordination(sessionId);
  if (!coord) return;
  const now = Date.now();
  if (now - coord.changes.lastExternalRefreshAt < EXTERNAL_REFRESH_COOLDOWN_MS) return;
  coord.changes.lastExternalRefreshAt = now;
  useChatStore.getState().refreshSessionChanges(sessionId);
}

export interface ChangedFilesResult {
  entries: SessionChangeEntry[];
  loading: boolean;
  /** 单调递增的刷新就绪代次：每次清单请求落地（成功或失败）均 +1，供外部编辑卡打开门禁判断本次刷新是否已返回。 */
  settledSeq: number;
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
  // 初始值优先用 Tier B 缓存 + Tier C settledGen，避免面板切换 / 重挂载闪空。
  const [entries, setEntries] = useState<SessionChangeEntry[]>(() => getCachedChanges(sessionId)?.changes ?? []);
  const [loading, setLoading] = useState(() => !getCachedChanges(sessionId));
  const [settledSeq, setSettledSeq] = useState(() => peekSessionCoordination(sessionId)?.changes.settledGen ?? 0);
  const lastSessionRef = useRef(sessionId);
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId;
    const cached = getCachedChanges(sessionId);
    setEntries(cached?.changes ?? []);
    setLoading(!cached);
    setSettledSeq(peekSessionCoordination(sessionId)?.changes.settledGen ?? 0);
  }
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
  // 隔离工作区程序化快速提交 / 合流动作完成后也同步重取，及时切入已提交态。
  const worktreeDirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  // 切到右侧「变更」tab 时触发一次新鲜查询，及时感知外部 git commit / reset（离开不重复拉取）。
  const changesTabActive = useChatStore((s) => {
    const rp = s.rightPanels[sessionId];
    return !!rp?.open && rp.activeTab === 'changes';
  });
  const prevChangesTabRef = useRef({ sessionId, active: changesTabActive });
  useEffect(() => {
    const prev = prevChangesTabRef.current;
    prevChangesTabRef.current = { sessionId, active: changesTabActive };
    if (prev.sessionId === sessionId && !prev.active && changesTabActive) {
      triggerExternalRefresh(sessionId);
    }
  }, [sessionId, changesTabActive]);

  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  // 双 effect 共享单调请求序号，防止旧慢请求（如 settle 补拉）晚于新外部刷新 resolve 时倒灌覆写。
  const reqSeqRef = useRef(0);
  const refreshKeyRef = useRef(`${sessionId}|${refreshTick}|${worktreeDirtyNonce}`);
  refreshKeyRef.current = `${sessionId}|${refreshTick}|${worktreeDirtyNonce}`;

  useEffect(() => {
    let alive = true;
    // 依赖变化时仅在无缓存时标记 loading（有缓存则静默刷新，不闪屏）。
    if (!getCachedChanges(sessionId)) setLoading(true);
    const fetchNow = (): void => {
      const seq = ++reqSeqRef.current;
      const coord = ensureSessionCoordination(sessionId);
      if (coord) coord.changes.fetchGen += 1;
      void fetchChangesShared(sessionId, refreshKeyRef.current)
        .then((e) => {
          if (
            alive &&
            aliveRef.current &&
            activeSessionRef.current === sessionId &&
            seq === reqSeqRef.current &&
            !isSessionMemoryDeleted(sessionId)
          ) {
            const c = ensureSessionCoordination(sessionId);
            const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
            setCachedChanges(sessionId, { changes: e, settledGen: nextGen });
            setEntries(e);
            setLoading(false);
            setSettledSeq(nextGen);
          }
        })
        .catch(() => {
          if (
            alive &&
            aliveRef.current &&
            activeSessionRef.current === sessionId &&
            seq === reqSeqRef.current &&
            !isSessionMemoryDeleted(sessionId)
          ) {
            const c = ensureSessionCoordination(sessionId);
            const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
            setLoading(false);
            setSettledSeq(nextGen);
          }
        });
    };
    fetchNow();
    const timers = CHANGES_SETTLE_DELAYS_MS.map((delay) => setTimeout(fetchNow, delay));
    return () => {
      alive = false;
      reqSeqRef.current += 1;
      timers.forEach(clearTimeout);
    };
  }, [sessionId, editTick, settledFileToolTick, status, raceTick, raceBuilderStatus]);

  // 外部刷新（接受/回退、窗口 focus、终端离焦、切进变更 Tab、Worktree 快捷提交）：
  // 磁盘与台账均已落定，按新代次 key 发起单拍现查（不复用操作前的旧 inflight，同代次多实例仍共享一次 IPC）。
  const prevExternalRef = useRef({ sessionId, refreshTick, worktreeDirtyNonce });
  useEffect(() => {
    const prev = prevExternalRef.current;
    prevExternalRef.current = { sessionId, refreshTick, worktreeDirtyNonce };
    if (
      prev.sessionId !== sessionId ||
      (prev.refreshTick === refreshTick && prev.worktreeDirtyNonce === worktreeDirtyNonce)
    ) {
      return;
    }
    let alive = true;
    const seq = ++reqSeqRef.current;
    const inflightKey = `${sessionId}|${refreshTick}|${worktreeDirtyNonce}`;
    void fetchChangesShared(sessionId, inflightKey)
      .then((e) => {
        if (
          alive &&
          aliveRef.current &&
          activeSessionRef.current === sessionId &&
          seq === reqSeqRef.current &&
          !isSessionMemoryDeleted(sessionId)
        ) {
          const c = ensureSessionCoordination(sessionId);
          const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
          setCachedChanges(sessionId, { changes: e, settledGen: nextGen });
          setEntries(e);
          setLoading(false);
          setSettledSeq(nextGen);
        }
      })
      .catch(() => {
        if (
          alive &&
          aliveRef.current &&
          activeSessionRef.current === sessionId &&
          seq === reqSeqRef.current &&
          !isSessionMemoryDeleted(sessionId)
        ) {
          const c = ensureSessionCoordination(sessionId);
          const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
          setLoading(false);
          setSettledSeq(nextGen);
        }
      });
    return () => {
      alive = false;
    };
  }, [sessionId, refreshTick, worktreeDirtyNonce]);

  // 仅在当前会话确有变更条目时监听窗口重获焦点 / 离开内置终端，及时同步外部 git commit / reset。
  const hasEntries = entries.length > 0;
  useEffect(() => {
    if (!hasEntries || typeof window === 'undefined' || typeof document === 'undefined') return;
    const onFocus = (): void => triggerExternalRefresh(sessionId);
    const onFocusOut = (ev: FocusEvent): void => {
      if (ev.target instanceof Element && ev.target.closest('.xterm')) {
        triggerExternalRefresh(sessionId);
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [hasEntries, sessionId]);

  return { entries, loading, settledSeq };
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
