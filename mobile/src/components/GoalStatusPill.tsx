/**
 * GoalStatusPill — 手机端输入卡上方的 Goal 状态横条（桌面 Composer GoalBar 同构）。
 * 数据源 = session.runtime 投影的引擎真实 goal 状态（goal.update 事件喂值，
 * 无客户端伪造）；计时在两次引擎结算推送间本地墙钟外推，台账放模块级——
 * 切会话回来组件重挂载时 ref 归零会把基线重置成旧快照值，长回合计时回跳。
 * 控制面（暂停/继续、编辑、清除）经 session.goalControl / session.cancel RPC
 * 直达桌面主进程，与桌面 GoalBar 同语义；编辑经 onEdit 回调回填输入框并进目标模式。
 */
import { useEffect, useState } from 'react';
import { Check, CircleAlert, Pause, Pencil, Play, Target, Trash2 } from 'lucide-react';
import { advanceGoalClock, type GoalClock } from '@shared/goalDuration';
import { cleanGoalObjective } from '@shared/goal';
import { engineSupportsGoalLiveEdit } from '@shared/engineCapabilities';
import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { ConfirmDialog } from './ConfirmDialog';

/** 计时锚点台账（模块级，按 sessionId）：换目标/快照值变化 → 重置外推基线；
 *  shown 单调不回跳；goal 清掉（complete/clear）后回收条目。 */
const clockLedger = new Map<string, { objective: string; src: number; at: number; shown: number; clock?: GoalClock }>();

function fmtElapsedSec(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

const STATUS_KEY: Record<string, MobileMsgKey> = {
  active: 'goalPillActive',
  paused: 'goalPillPaused',
  blocked: 'goalPillBlocked',
  usageLimited: 'goalPillUsageLimited',
  budgetLimited: 'goalPillBudgetLimited',
};

type GoalAction = 'pause' | 'resume' | 'clear';

export default function GoalStatusPill({
  sessionId,
  separator = false,
  onEdit,
}: {
  sessionId: string;
  separator?: boolean;
  /** 编辑 = 回填目标到输入框并进入目标模式（桌面 GoalBar onEdit 同语义）。 */
  onEdit?: (objective: string) => void;
}): JSX.Element | null {
  const t = useT();
  const goal = useRemoteStore((s) => s.runtimeBySession[sessionId]?.goal ?? null);
  const session = useRemoteStore((s) => s.sessions.find((x) => x.id === sessionId));
  const dispatching = useRemoteStore((s) => !!s.dispatching[sessionId]);
  const showToast = useRemoteStore((s) => s.showToast);
  const liveEditCap = useRemoteStore((s) => s.runtimeBySession[sessionId]?.capabilities?.goalLiveEdit);
  const active = goal?.status === 'active';
  const [, tick] = useState(0);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [alsoStop, setAlsoStop] = useState(true);
  // 在途控制动作（按钮防重 + 就地位 BrandSpinner）；桌面 controlGoal 同语义。
  const [pendingAction, setPendingAction] = useState<GoalAction | null>(null);
  // 本地走表：引擎只在结算点（回合边界/goal 工具调用）推 timeUsedSeconds，
  // 两次推送间按墙钟外推（桌面 GoalBar 同法）。
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  // goal 清掉后回收台账条目（pill 消失）。
  useEffect(() => {
    if (!goal) clockLedger.delete(sessionId);
  }, [sessionId, goal]);

  if (!goal) return null;
  const cleanObjective = cleanGoalObjective(goal.objective);

  let entry = clockLedger.get(sessionId);
  if (!entry || entry.objective !== goal.objective) {
    entry = { objective: goal.objective, src: goal.timeUsedSeconds, at: Date.now(), shown: 0, clock: undefined };
  } else if (entry.src !== goal.timeUsedSeconds) {
    entry = { ...entry, src: goal.timeUsedSeconds, at: Date.now() };
  }
  // dsh 走**绝对时刻 + 暂停感知**：手机端重进会话时组件重挂载，若只靠墙钟外推会从 0
  // 重计时（用户实测「重新进来就又从 0 显示时间」）；且「暂停→继续」不得把暂停时长
  // 算进读数（见 @shared/goalDuration）。其余引擎无这些字段，维持原外推。
  const adv = advanceGoalClock(entry.clock, goal);
  if (adv.seconds !== null) {
    // 绝对锚点轨：advanceGoalClock 自带换 goal 重置与单调保护，直接采信。
    entry.clock = adv.clock ?? undefined;
    entry.shown = adv.seconds;
  } else {
    const extrapolated = active
      ? entry.src + Math.floor((Date.now() - entry.at) / 1000)
      : goal.timeUsedSeconds;
    entry.shown = Math.max(entry.shown, extrapolated);
  }
  clockLedger.set(sessionId, entry);

  // 执行中（含投递在途）时删除确认弹窗给「同时停止当前回合」选项（桌面同口径）。
  const busy = session?.status === 'running' || session?.status === 'awaiting' || dispatching;
  // 仅 Claude 的 blocked 是「Stop hook 结构性失效」且其 resume 只改本地状态、
  // 不会真正重启引擎 —— 只保留编辑/清除（桌面 GoalBar 同规则）。
  const claudeBlockedTerminal = session?.engine === 'claude' && goal.status === 'blocked';
  // 中途替换能力（codex）：busy 时 goal 提交直发替换原 goal；不支持的引擎
  //（kimi busy cancel 连坐 / claude 等待式）busy 时隐藏编辑入口，桌面 GoalBar 同规则。
  const goalLiveEdit = liveEditCap ?? engineSupportsGoalLiveEdit(session?.engine);

  const control = async (action: GoalAction): Promise<void> => {
    if (pendingAction) return;
    haptics.impact('light');
    setPendingAction(action);
    try {
      await client.call('session.goalControl', { sessionId, action }, 30_000);
    } catch {
      // 失败显性化（桌面 announceSystem 同语义）——静默吞掉「点了没反应」无从排查。
      showToast(t('goalOpFailed'));
    } finally {
      setPendingAction(null);
    }
  };

  const confirmDelete = (): void => {
    if (pendingAction) return;
    haptics.impact('heavy');
    setPendingAction('clear');
    void (async () => {
      try {
        // 先停回合再清 goal（桌面 GoalDeleteDialog 同顺序）：反过来先清的话
        // cancel 内部暂停 goal 会扑空。停止只看真实可停状态 —— 勾选时回合
        // 可能刚好已结束，按最新快照重查。
        const st = useRemoteStore.getState();
        const m = st.sessions.find((x) => x.id === sessionId);
        const stillBusy = m?.status === 'running' || m?.status === 'awaiting' || !!st.dispatching[sessionId];
        if (alsoStop && stillBusy) {
          await client.call('session.cancel', { sessionId }, 30_000);
        }
        await client.call('session.goalControl', { sessionId, action: 'clear' }, 30_000);
        setDeleteOpen(false);
      } catch {
        showToast(t('goalOpFailed'));
      } finally {
        setPendingAction(null);
      }
    })();
  };

  const actionBtn = (
    action: GoalAction | 'edit',
    label: string,
    icon: JSX.Element,
    onPress: () => void,
    danger = false,
  ): JSX.Element => (
    <button
      type="button"
      aria-label={label}
      disabled={pendingAction !== null}
      onClick={onPress}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover disabled:opacity-40"
      style={{ color: danger ? 'var(--err)' : 'var(--ink-faint)' }}
    >
      {pendingAction === action ? <BrandSpinner size={12} /> : icon}
    </button>
  );

  return (
    <div
      className="bg-transparent"
      style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
    >
      <div className="flex min-h-[34px] items-center gap-1.5 px-3 py-1.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <span className="flex h-5 w-5 shrink-0 items-center justify-center">
          <Target size={12} style={{ color: active ? 'var(--accent)' : 'var(--ink-faint)' }} />
        </span>
        <span className="shrink-0 font-medium leading-[20px]" style={{ color: 'var(--ink)' }}>
          {t(STATUS_KEY[goal.status] ?? 'goalPillActive')}
        </span>
        {/* 轮次进度（dsh / claude）：引擎侧自动续跑的唯一进度语义，紧随状态呈现。
            总轮次上限为引擎内部 cap，不占主行空间，仅显示当前轮次。
            使用 font-sans tabular-nums 避免 monospace 对中文字形的基线偏移失真。 */}
        {(goal.roundsStarted !== undefined || goal.maxGoalRounds !== undefined) && (
          <span className="shrink-0 font-sans text-[11px] tabular-nums leading-[20px]" style={{ color: 'var(--ink-soft)' }}>
            {t('goalPillRoundCurrent', { n: goal.roundsStarted ?? 0 })}
          </span>
        )}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            setDetailOpen(true);
          }}
          className="min-w-0 flex-1 truncate text-left leading-[20px] transition active:opacity-60"
          style={{ color: 'var(--ink-soft)' }}
          aria-label={cleanObjective}
        >
          {cleanObjective}
        </button>
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums leading-[20px]" style={{ color: 'var(--ink-faint)' }}>
          {fmtElapsedSec(entry.shown)}
        </span>
        {!claudeBlockedTerminal &&
          (goal.status === 'paused'
            ? actionBtn('resume', t('goalResume'), <Play size={12} />, () => void control('resume'))
            : actionBtn('pause', t('goalPause'), <Pause size={12} />, () => void control('pause')))}
        {onEdit && (!busy || goalLiveEdit) &&
          actionBtn('edit', t('goalEdit'), <Pencil size={12} />, () => {
            haptics.impact('light');
            onEdit(cleanObjective);
          })}
        {actionBtn('clear', t('goalDelete'), <Trash2 size={12} />, () => {
          haptics.impact('light');
          setDeleteOpen(true);
        }, true)}
      </div>
      {/* 引擎自报的「上次评估未通过」原因（claude active_goal.last_reason）：
          只在 active 时存在，是「还在推进」的状态说明而非终态；单行截断，
          完整原因进目标详情弹框（点目标正文）。 */}
      {goal.lastReason && (
        <div className="flex items-center gap-1 px-3 pb-1.5 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
          <CircleAlert size={11} className="shrink-0" />
          <span className="shrink-0">{t('goalPillLastReason')}</span>
          <span className="min-w-0 flex-1 truncate">{goal.lastReason}</span>
        </div>
      )}
      {/* 目标内容弹框：**只读展示**（无「复制正文」按钮）—— 目标正文已在 rail 与弹框
          里完整可见，复制入口属冗余；弹框只需「关闭」一个动作；纯查看禁用背景毛玻璃模糊（保持底层对话清晰可见）。 */}
      <ConfirmDialog
        open={detailOpen}
        title={t('goalDetailTitle')}
        message={
          goal.lastReason
            ? `${cleanObjective}\n\n${t('goalPillLastReason')}${goal.lastReason}`
            : cleanObjective
        }
        cancelLabel={t('close')}
        portal
        backdropBlur={false}
        onClose={() => setDetailOpen(false)}
      />
      <ConfirmDialog
        open={deleteOpen}
        title={t('goalDeleteTitle')}
        message={t('goalDeleteBody')}
        confirmLabel={t('goalDeleteConfirm')}
        danger
        busy={pendingAction === 'clear'}
        portal
        onConfirm={confirmDelete}
        onClose={() => setDeleteOpen(false)}
      >
        {busy && (
          <button
            type="button"
            role="checkbox"
            aria-checked={alsoStop}
            onClick={() => setAlsoStop(!alsoStop)}
            className="mt-3 flex items-center gap-2 text-[12.5px] active:opacity-70"
            style={{ color: 'var(--ink-soft)' }}
          >
            <span
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-md text-white"
              style={{
                background: alsoStop ? 'var(--accent)' : 'var(--bg-panel)',
                border: alsoStop ? 'none' : '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
              }}
            >
              {alsoStop && <Check size={11} />}
            </span>
            {t('goalDeleteStopAlso')}
          </button>
        )}
      </ConfirmDialog>
    </div>
  );
}
