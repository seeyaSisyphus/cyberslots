/**
 * WorktreeMergeBar — 对话内合流条（Composer 顶部 TopRails 行条，与待办/变更/Goal 同区）。
 *
 * 会话级 worktree 隔离的常驻入口（取代侧栏悬浮动作钮）：
 * useWorktreeMergeBarState 由 TopRails 统一调用（precheck 只读探测隔离区状态，
 * 返回值同时参与 TopRails 的空壳守卫），本组件只负责行呈现——有待合流提交 /
 * 冲突解决中时浮现，点击开合流面板。
 * 数据时机：进入会话挂载时 + 回合收尾（busy → 其它）各懒跑一次；
 * IPC 失败静默隐藏（只落 rlog）。会话 busy 时左侧 BrandSpinner +
 * activity-text 流光接管「AI 正在处理」反馈（面板里 AI 派发即关面板，
 * 用户回到对话流看 AI 工作，本条持续呈现进度语义）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { GitMerge } from 'lucide-react';

import type { WorktreeMergePrecheck } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { BrandSpinner } from './brand';

const BUSY_STATUSES = new Set(['running', 'awaiting', 'starting']);

/** 合流条呈现态；null = 不渲染（无待合流提交且无进行中合并 / 非隔离会话 / precheck 失败）。 */
export interface WorktreeMergeBarState {
  busy: boolean;
  mergeInProgress: boolean;
  totalAhead: number;
}

/** 合流条状态源：precheck 懒拉 + 回合收尾（busy → 其它）重拉。挂在 TopRails
 *  上使其可见性参与容器空壳守卫（其它行条同手法）。 */
export function useWorktreeMergeBarState(sessionId: string): WorktreeMergeBarState | null {
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  // 程序化快速提交（合流面板「立即提交」）无回合事件可挂 —— nonce 驱动重拉。
  const dirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  const [data, setData] = useState<WorktreeMergePrecheck | null>(null);
  // 在途请求归属的会话：切会话后迟到的响应直接丢弃。
  const reqSession = useRef<string | null>(null);
  const prevStatus = useRef(meta?.status);

  const refresh = useCallback((sid: string): void => {
    reqSession.current = sid;
    window.cyberslots
      .worktreeMergePrecheck(sid)
      .then((r) => {
        if (reqSession.current === sid) setData(r);
      })
      .catch((err) => {
        if (reqSession.current === sid) setData(null);
        rlog.error('chat', 'worktreeMergeBar precheck failed', { sessionId: sid }, err);
      });
  }, []);

  // 进入会话挂载时懒跑一次（轻量只读）；非隔离会话组件本不该挂载，兜底跳过。
  const isWorktree = !!(meta?.worktree && !meta.archived);
  useEffect(() => {
    if (!isWorktree) return;
    setData(null);
    refresh(sessionId);
  }, [sessionId, isWorktree, refresh]);

  // 程序化快速提交后重拉（nonce 翻转；首次挂载由上面的 effect 覆盖，跳过初值）。
  const prevNonce = useRef(dirtyNonce);
  useEffect(() => {
    const prev = prevNonce.current;
    prevNonce.current = dirtyNonce;
    if (!isWorktree || prev === dirtyNonce) return;
    refresh(sessionId);
  }, [dirtyNonce, sessionId, isWorktree, refresh]);

  // 回合收尾（busy → 其它）重拉：AI 提交/解冲突完成后呈现最新 git 状态。
  const status = meta?.status;
  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = status;
    if (!isWorktree) return;
    if (prev && BUSY_STATUSES.has(prev) && !(status && BUSY_STATUSES.has(status))) refresh(sessionId);
  }, [status, sessionId, isWorktree, refresh]);

  if (!isWorktree) return null;
  const entries = data?.entries ?? [];
  const mergeInProgress = entries.some((e) => e.mergeInProgress);
  // 已并入基线（外部合并）的条目不算待合流
  const totalAhead = entries.reduce((n, e) => n + (e.alreadyMerged ? 0 : e.commitsAhead), 0);
  if (!mergeInProgress && totalAhead <= 0) return null;

  return { busy: !!(status && BUSY_STATUSES.has(status)), mergeInProgress, totalAhead };
}

export default function WorktreeMergeBar({
  sessionId,
  state,
}: {
  sessionId: string;
  state: WorktreeMergeBarState;
}): JSX.Element {
  const t = useT();
  const { busy, mergeInProgress, totalAhead } = state;
  const open = (): void => useChatStore.getState().openWorktreeMerge(sessionId);
  const label = mergeInProgress ? t('worktreeBarConflict') : t('worktreeBarPending', { n: totalAhead });

  return (
    <div className="border-b border-line bg-bg-panel">
      <div className="flex items-baseline gap-2 px-3 py-1.5 text-[12px]">
        <button onClick={open} className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 text-left">
          {busy ? (
            <>
              <BrandSpinner size={12} className="shrink-0 self-center" />
              <span className="activity-text shrink-0 font-medium leading-[19px]" data-text={t('worktreeBarAiWorking')}>
                {t('worktreeBarAiWorking')}
              </span>
            </>
          ) : (
            <GitMerge size={12} className={`shrink-0 self-center ${mergeInProgress ? 'text-warn' : 'text-ink-faint'}`} />
          )}
          <span className={`min-w-0 flex-1 truncate font-medium leading-[19px] ${mergeInProgress ? 'text-warn' : 'text-ink'}`}>
            {label}
          </span>
        </button>
        <button
          onClick={open}
          className="shrink-0 cursor-pointer self-center rounded-md px-1.5 text-[12px] font-medium leading-[19px] text-accent transition hover:bg-bg-active"
        >
          {t('worktreeMergeTitle')}
        </button>
      </div>
    </div>
  );
}
