import { useEffect, useRef, useState, type RefObject } from 'react';
import { CalendarClock, FileDown, GitBranch, Lock, Pin, RefreshCw } from 'lucide-react';
import { fmtTurnElapsed } from '@shared/format';
import { useT } from '../../i18n';
import type { ClientState } from '../../rpc/client';
import type { SessionRuntimeView, SessionSummary } from '../../rpc/protocol';
import { haptics } from '../../services/haptics';
import { BrandSpinner } from '../../components/BrandSpinner';
import { EngineIcon } from '../../components/EngineIcon';
import { StatusBadge } from '../../components/StatusBadge';
import { Ic } from '../../components/TurnParts';

/** 顶栏「执行中」胶囊的时长位（替代该阶段的「执行中」文字）。
 *  锚点 = 主进程投影的已流逝毫秒（收帧对表），显示值按本地时钟外推；同回合只前进不后退。 */
export function TurnElapsedLabel({
  elapsedMs,
  turnId,
  stale,
  fallback,
}: {
  elapsedMs: number | undefined;
  turnId: string | undefined;
  stale: boolean;
  fallback: string;
}): JSX.Element {
  const [, tick] = useState(0);
  // 渲染期重锚（React 官方「派生 state」模式）：新帧到达即重新对表。
  const anchorRef = useRef<{ id: string | undefined; src: number | undefined; at: number }>({
    id: turnId,
    src: elapsedMs,
    at: Date.now(),
  });
  const a = anchorRef.current;
  if (turnId !== a.id) {
    anchorRef.current = { id: turnId, src: elapsedMs, at: Date.now() };
  } else if (elapsedMs !== undefined && (a.src === undefined || elapsedMs > a.src)) {
    anchorRef.current = { id: turnId, src: elapsedMs, at: Date.now() };
  }
  const anchor = anchorRef.current;
  useEffect(() => {
    if (anchor.src === undefined) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [anchor.src, anchor.id]);
  if (anchor.src === undefined) return <>{fallback}</>;
  return (
    <span className={`font-mono tabular-nums${stale ? ' opacity-60' : ''}`}>
      {fmtTurnElapsed(anchor.src + (Date.now() - anchor.at))}
    </span>
  );
}

export interface SessionHeaderProps {
  session: SessionSummary;
  dshModeLabel: string;
  wtBadgeTone: 'conflict' | 'pending' | null;
  sessionCronsCount: number;
  busy: boolean;
  sending: boolean;
  enqueuing: boolean;
  engineStarting: boolean;
  busyLabel: string;
  runtime: SessionRuntimeView | undefined;
  connState: ClientState;
  effectiveArchivedView: boolean;
  manualSyncing: boolean;
  syncState: 'idle' | 'syncing' | 'error';
  isZh: boolean;
  titleBtnRef: RefObject<HTMLButtonElement>;
  onReturn: () => void;
  onOpenTitleMenu: () => void;
  onOpenMerge: () => void;
  onOpenCron: () => void;
  onOpenExport: () => void;
  onManualRefresh: () => void;
}

export function SessionHeader({
  session,
  dshModeLabel,
  wtBadgeTone,
  sessionCronsCount,
  busy,
  sending,
  enqueuing,
  engineStarting,
  busyLabel,
  runtime,
  connState,
  effectiveArchivedView,
  manualSyncing,
  syncState,
  isZh,
  titleBtnRef,
  onReturn,
  onOpenTitleMenu,
  onOpenMerge,
  onOpenCron,
  onOpenExport,
  onManualRefresh,
}: SessionHeaderProps): JSX.Element {
  const t = useT();
  return (
    <div
      className="relative z-20 flex shrink-0 items-center gap-2 px-3.5 py-2.5"
      style={{
        background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
        backdropFilter: 'blur(20px)',
        WebkitBackdropFilter: 'blur(20px)',
      }}
    >
      <button
        onClick={() => {
          haptics.impact('light');
          onReturn();
        }}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        aria-label={t('backToHomePage')}
      >
        <Ic name="chevL" size={18} />
      </button>
      {/* 执行态不在左侧重复显示（右侧已有「启动中/执行中」胶囊）；
          awaiting/interrupted/error/idle 等纯状态仍保留在此。 */}
      {session.status !== 'starting' && session.status !== 'running' && (
        <StatusBadge status={session.status} interrupted={!!session.interrupted} />
      )}
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <button
          ref={titleBtnRef}
          onClick={() => {
            haptics.impact('light');
            onOpenTitleMenu();
          }}
          aria-label={t('chatActions')}
          className="min-w-0 truncate rounded-lg px-1 py-1 text-left text-[14px] font-medium transition-opacity active:opacity-60"
        >
          {session.title}
        </button>
        {session.pinned && <Pin size={12} className="shrink-0 self-center text-ink-faint" />}
        {session.locked && <Lock size={12} className="shrink-0 self-center text-ink-faint" />}
        {/* 隔离 worktree 徽标：点按打开合流抽屉（手机端已支持合流/清理）。 */}
        {session.worktreeBranch && (
          <button
            aria-label={`${t('worktreeIsolate')}: ${session.worktreeBranch}${
              wtBadgeTone === 'conflict'
                ? ` · ${t('worktreeTipConflict')}`
                : wtBadgeTone === 'pending'
                  ? ` · ${t('worktreeTipPending')}`
                  : ''
            }`}
            onClick={() => {
              haptics.impact('light');
              onOpenMerge();
            }}
            className="flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] transition active:scale-95"
            style={
              wtBadgeTone === 'conflict'
                ? { background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }
                : wtBadgeTone === 'pending'
                  ? { background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)' }
                  : { background: 'var(--bg-active)', color: 'var(--ink-soft)' }
            }
          >
            <GitBranch size={12} className="shrink-0 self-center" />
          </button>
        )}
        {/* dsh 模式徽标（只读）：模式是会话身份、事后改不了，手机端没有 hover 可用 —— 模式名必须外显。 */}
        {dshModeLabel && (
          <span
            aria-label={`${t('agentPreset')}: ${dshModeLabel}`}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px]"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
          >
            <EngineIcon engine="dsh" size={12} className="shrink-0 self-center" />
            <span className="max-w-[68px] truncate">{dshModeLabel}</span>
          </span>
        )}
        {sessionCronsCount > 0 && (
          <button
            onClick={() => {
              haptics.impact('light');
              onOpenCron();
            }}
            aria-label={t('viewChatCrons')}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition active:scale-95"
            style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
          >
            <CalendarClock size={12} className="shrink-0 self-center" />
            <span className="font-mono text-[10.5px] leading-none">{sessionCronsCount}</span>
          </button>
        )}
      </div>
      {busy && (
        <span
          className="flex shrink-0 items-center gap-1.5 text-[11px]"
          style={{ color: 'var(--ink-soft)' }}
          aria-label={busyLabel}
          title={busyLabel}
        >
          <BrandSpinner size={12} color="var(--accent)" />{' '}
          {sending ? (
            isZh ? '派发中' : 'Sending'
          ) : enqueuing ? (
            isZh ? '排队中' : 'Queued'
          ) : engineStarting ? (
            isZh ? '启动中' : 'Starting'
          ) : (
            <TurnElapsedLabel
              elapsedMs={runtime?.turnElapsedMs}
              turnId={runtime?.turnClockId}
              stale={connState !== 'ready'}
              fallback={isZh ? '执行中' : 'Running'}
            />
          )}
        </span>
      )}

      {effectiveArchivedView && (
        <button
          onClick={() => {
            haptics.impact('light');
            onOpenExport();
          }}
          aria-label={t('exportChat')}
          title={t('exportChat')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <FileDown size={15} />
        </button>
      )}

      {/* 右上角刷新按钮：点击主动增量对账尾部消息与运行状态，并滑出同步胶囊 */}
      <button
        onClick={onManualRefresh}
        disabled={manualSyncing}
        aria-label={t('refresh')}
        title={t('refresh')}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
      >
        {manualSyncing || syncState === 'syncing' ? (
          <BrandSpinner size={13} color="var(--accent)" />
        ) : (
          <RefreshCw size={14} className="transition-transform duration-200" />
        )}
      </button>
    </div>
  );
}
